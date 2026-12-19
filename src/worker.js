const TIME_URL = 'https://www.time.ir/event-year';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const PERSIAN_MONTHS = ['فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور', 'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند'];
const PERSIAN_WEEKDAYS_GREGORIAN = ['یکشنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنج‌شنبه', 'جمعه', 'شنبه'];
const KV_CAL_KEY = 'calendar-data';
const KV_META_KEY = 'scrape-meta';
const TEHRAN_OFFSET_MS = 3.5 * 3600 * 1000;
const ANCHOR_MS = Date.UTC(2026, 2, 21);

let memCache = { cal: null, meta: null };

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function jalaliLeap(jy) {
  return (((jy - (jy > 0 ? 474 : 473)) % 2820 + 474) % 2816) < 28;
}

function jalaliDaysInMonth(jy, jm) {
  if (jm <= 6) return 31;
  if (jm <= 11) return 30;
  return jalaliLeap(jy) ? 30 : 29;
}

function jalaliLengths(jy) { return [31, 31, 31, 31, 31, 31, 30, 30, 30, 30, 30, jalaliLeap(jy) ? 30 : 29]; }

function jalaliToGregorianMs(jy, jm, jd) {
  let days = 0;
  if (jy > 1405) { for (let y = 1405; y < jy; y++) days += jalaliLeap(y) ? 366 : 365; }
  else if (jy < 1405) { for (let y = jy; y < 1405; y++) days -= jalaliLeap(y) ? 366 : 365; }
  const before = jm <= 6 ? (jm - 1) * 31 : 186 + (jm - 7) * 30;
  days += before + (jd - 1);
  return ANCHOR_MS + days * 86400000;
}

function gregToJalaliMs(ms) {
  let diff = Math.round((ms - ANCHOR_MS) / 86400000);
  let jy = 1405;
  let lens = jalaliLengths(jy);
  let yearLen = lens.reduce((a, b) => a + b, 0);
  while (diff >= yearLen) { diff -= yearLen; jy++; lens = jalaliLengths(jy); yearLen = lens.reduce((a, b) => a + b, 0); }
  let jm = 1;
  while (jm <= 12 && diff >= lens[jm - 1]) { diff -= lens[jm - 1]; jm++; }
  return { y: jy, m: jm, d: diff + 1 };
}

function nowTehranMs() { return Date.now() + TEHRAN_OFFSET_MS; }

function isoMs(ms) {
  const d = new Date(ms);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}
function iso(y, m, dd) { return y + '-' + String(m).padStart(2, '0') + '-' + String(dd).padStart(2, '0'); }
function jkey(y, m, d) { return y + '/' + m + '/' + d; }

function extractArray(s, key) {
  const k = JSON.stringify(key);
  let i = s.indexOf(k + ':[');
  if (i < 0) i = s.indexOf(k + ' :[');
  if (i < 0) return null;
  i += k.length + 1;
  while (s[i] === ' ') i++;
  if (s[i] !== '[') return null;
  let depth = 0, p = i, inStr = false, esc = false;
  for (; p < s.length; p++) {
    const c = s[p];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === '[') depth++;
    else if (c === ']') { depth--; if (depth === 0) break; }
  }
  if (depth !== 0) return null;
  return s.slice(i, p + 1);
}

function extractObject(s, key) {
  const k = JSON.stringify(key);
  let i = s.indexOf(k + ':{');
  if (i < 0) i = s.indexOf(k + ' :{');
  if (i < 0) return null;
  i += k.length + 1;
  while (s[i] === ' ') i++;
  if (s[i] !== '{') return null;
  let depth = 0, p = i, inStr = false, esc = false;
  for (; p < s.length; p++) {
    const c = s[p];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) break; }
  }
  if (depth !== 0) return null;
  return s.slice(i, p + 1);
}

function extractFlight(html) {
  const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  let m, parts = [];
  while ((m = re.exec(html))) parts.push(m[1]);
  let flight = '';
  for (const p of parts) {
    try { flight += JSON.parse('"' + p + '"'); } catch (e) {}
  }
  return flight;
}

function parseScrape(html) {
  const flight = extractFlight(html);
  const todayRaw = extractObject(flight, 'today');
  const yearRaw = /"defaultYear":(\d+)/.exec(flight);
  const calRaw = extractArray(flight, 'defaultYearlyCalendar');
  if (!todayRaw || !yearRaw || !calRaw) throw new Error('time.ir payload parse failed');
  const today = JSON.parse(todayRaw);
  const calendar = JSON.parse(calRaw);
  const year = parseInt(yearRaw[1], 10);
  return { today, calendar, year };
}

async function fetchHtml() {
  const cache = caches.default;
  let cached = await cache.match(TIME_URL);
  if (cached) return await cached.text();
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(TIME_URL, { headers: { 'User-Agent': UA } });
      if (!res.ok) throw new Error('time.ir status ' + res.status);
      const text = await res.text();
      try {
        const ctrl = new Headers(res.headers);
        ctrl.set('cache-control', 'public, max-age=3600');
        await cache.put(TIME_URL, new Response(text, { headers: ctrl }));
      } catch (e) {}
      return text;
    } catch (e) { lastErr = e; await sleep(700 * (i + 1)); }
  }
  throw lastErr;
}

async function getCachedCalendar(env) {
  if (env && env.HOLIDAY_KV) {
    const cal = await env.HOLIDAY_KV.get(KV_CAL_KEY, { type: 'json' });
    const meta = await env.HOLIDAY_KV.get(KV_META_KEY, { type: 'json' });
    if (cal) return { cal, meta };
  }
  return { cal: memCache.cal, meta: memCache.meta };
}

async function storeCalendar(env, cal, meta) {
  const payload = { cal, meta };
  if (env && env.HOLIDAY_KV) {
    await env.HOLIDAY_KV.put(KV_CAL_KEY, JSON.stringify(cal));
    await env.HOLIDAY_KV.put(KV_META_KEY, JSON.stringify(meta));
  }
  memCache.cal = cal;
  memCache.meta = meta;
}

function needsRefresh(nowMs, meta) {
  if (!meta) return true;
  const jNow = gregToJalaliMs(nowMs);
  const curYM = jNow.y * 100 + jNow.m;
  const storedYM = meta.yearMonth || 0;
  return curYM > storedYM;
}

async function scrapeAndStore(env) {
  const html = await fetchHtml();
  const parsed = parseScrape(html);
  const nowMs = nowTehranMs();
  const j = gregToJalaliMs(nowMs);
  const meta = { yearMonth: j.y * 100 + j.m, scrapedAt: new Date(nowMs).toISOString() };
  await storeCalendar(env, { calendar: parsed.calendar, year: parsed.year }, meta);
  return { calendar: parsed.calendar, year: parsed.year, meta };
}

async function resolveCalendar(env, forceRefresh) {
  const nowMs = nowTehranMs();
  const cached = await getCachedCalendar(env);
  if (!forceRefresh && cached.cal && !needsRefresh(nowMs, cached.meta)) {
    return { calendar: cached.cal.calendar, year: cached.cal.year, meta: cached.meta };
  }
  return await scrapeAndStore(env);
}

function buildReport(todayStartMs, calendar, year) {
  const d = new Date(todayStartMs);
  const ty = d.getUTCFullYear(), tm = d.getUTCMonth() + 1, td = d.getUTCDate();
  const j = gregToJalaliMs(todayStartMs);
  const jy = j.y, jm = j.m, jd = j.d;

  const gregHoliday = {};
  const gregWeekend = {};
  const holidays = [];
  for (const entry of calendar) {
    if (entry.year !== year) continue;
    const titles = {};
    for (const ev of entry.event_list) {
      const k = jkey(ev.jalali_year, ev.jalali_month, ev.jalali_day);
      titles[k] = titles[k] || [];
      if (ev.is_holiday && ev.title) titles[k].push(ev.title);
    }
    for (const dd of entry.day_list) {
      if (!dd.enabled) continue;
      const k = jkey(entry.year, entry.month, dd.index_in_base1);
      const gMs = jalaliToGregorianMs(entry.year, entry.month, dd.index_in_base1);
      const g = isoMs(gMs);
      if (dd.is_weekend) gregWeekend[g] = true;
      if (dd.is_holiday) {
        if (!gregHoliday[g]) gregHoliday[g] = { key: k, jy: entry.year, jm: entry.month, jd: dd.index_in_base1, greg: g, titles: titles[k] || [] };
        holidays.push(gregHoliday[g]);
      }
    }
  }

  const yLast = jalaliDaysInMonth(year, 12);
  const yEndMs = jalaliToGregorianMs(year, 12, yLast);
  const yearEndMs = yEndMs;

  const totalDays = Math.round((yearEndMs - todayStartMs) / 86400000);
  const timeline = [];
  for (let i = 0; i <= totalDays; i++) {
    const ms = todayStartMs + i * 86400000;
    const g = isoMs(ms);
    const h = gregHoliday[g] || null;
    timeline.push({ i, ms, g, h, off: !!h || !!gregWeekend[g], wd: new Date(ms).getUTCDay() });
  }

  const runs = [];
  let runStart = null;
  for (let i = 0; i <= totalDays; i++) {
    if (timeline[i].off && runStart === null) runStart = i;
    if ((!timeline[i].off || i === totalDays) && runStart !== null) {
      const end = i === totalDays && timeline[i].off ? i : i - 1;
      runs.push({ startI: runStart, endI: end });
      runStart = null;
    }
  }

  const runInfo = runs.map(r => {
    let hc = 0, wc = 0;
    for (let i = r.startI; i <= r.endI; i++) { if (timeline[i].h) hc++; if (timeline[i].wd === 5) wc++; }
    const sj = gregToJalaliMs(timeline[r.startI].ms);
    const ej = gregToJalaliMs(timeline[r.endI].ms);
    return { startI: r.startI, endI: r.endI, start: timeline[r.startI].g, end: timeline[r.endI].g, len: r.endI - r.startI + 1, holidayCount: hc, weekendCount: wc, startJ: sj.y + '/' + String(sj.m).padStart(2, '0') + '/' + String(sj.d).padStart(2, '0'), endJ: ej.y + '/' + String(ej.m).padStart(2, '0') + '/' + String(ej.d).padStart(2, '0') };
  });

  const holidaysUpcoming = [];
  for (const h of holidays) {
    const p = h.greg.split('-').map(Number);
    const gMs = Date.UTC(p[0], p[1] - 1, p[2]);
    if (gMs < todayStartMs) continue;
    holidaysUpcoming.push({ key: h.key, jy: h.jy, jm: h.jm, jd: h.jd, greg: h.greg, titles: h.titles, countdownDays: Math.round((gMs - todayStartMs) / 86400000) });
  }
  const fridays = [];
  for (const entry of calendar) {
    if (entry.year !== year) continue;
    for (const dd of entry.day_list) {
      if (!dd.enabled || !dd.is_weekend) continue;
      const gMs = jalaliToGregorianMs(entry.year, entry.month, dd.index_in_base1);
      if (gMs < todayStartMs) continue;
      fridays.push({ greg: isoMs(gMs), titles: ['جمعه (انتهای هفته)'], countdownDays: Math.round((gMs - todayStartMs) / 86400000), weekend: true, jy: entry.year, jm: entry.month, jd: dd.index_in_base1 });
    }
  }
  holidaysUpcoming.push(...fridays.map(f => ({ greg: f.greg, titles: f.titles, countdownDays: f.countdownDays, weekend: true, jy: f.jy, jm: f.jm, jd: f.jd })));
  holidaysUpcoming.sort((a, b) => a.countdownDays - b.countdownDays);
  const nextHoliday = holidaysUpcoming.length ? holidaysUpcoming[0] : null;
  const nextFriday = fridays.length ? fridays[0] : null;

  const runByIdx = {};
  runInfo.forEach((ri, idx) => { for (let i = ri.startI; i <= ri.endI; i++) runByIdx[i] = idx; });

  const leaveSuggestions = [];
  for (let i = 0; i <= totalDays; i++) {
    if (timeline[i].off) continue;
    const leftRun = (i - 1 >= 0 && runByIdx[i - 1] !== undefined) ? runByIdx[i - 1] : null;
    const rightRun = (i + 1 <= totalDays && runByIdx[i + 1] !== undefined) ? runByIdx[i + 1] : null;
    if (leftRun === null || rightRun === null) continue;
    let mergedLen = 1;
    const runs = [];
    if (leftRun !== null) { mergedLen += runInfo[leftRun].len; runs.push(leftRun); }
    if (rightRun !== null && rightRun !== leftRun) { mergedLen += runInfo[rightRun].len; runs.push(rightRun); }
    const ls = gregToJalaliMs(timeline[i].ms);
    const ld = ls.y + '/' + String(ls.m).padStart(2, '0') + '/' + String(ls.d).padStart(2, '0');
    const startS = leftRun !== null ? runInfo[leftRun] : null;
    const endS = rightRun !== null ? runInfo[rightRun] : null;
    const startJ = startS ? startS.startJ : ld;
    const endJ = endS ? endS.endJ : ld;
    const startG = startS ? startS.start : timeline[i].g;
    const endG = endS ? endS.end : timeline[i].g;
    leaveSuggestions.push({ leaveDate: timeline[i].g, leaveDateJ: ld, mergedLen, start: startG, end: endG, startJ, endJ });
  }
  leaveSuggestions.sort((a, b) => b.mergedLen - a.mergedLen || a.leaveDate.localeCompare(b.leaveDate));
  const leaveSet = new Set(leaveSuggestions.map(s => s.leaveDate));

  let summary = holidaysUpcoming.length ? ('باقی‌مانده تا پایان سال: ' + holidaysUpcoming.length + ' روز (تعطیل رسمی + جمعه/انتهای هفته).') : 'تعطیلی تا پایان سال ثبت نشده است.';
  if (leaveSuggestions[0]) summary += ' بهترین پیشنهاد: مرخصی در ' + leaveSuggestions[0].leaveDateJ + ' ⇒ ' + leaveSuggestions[0].mergedLen + ' روز تعطیل متوالی (تا ' + leaveSuggestions[0].endJ + ').';

  const calView = timeline.map(t => {
    const sj = gregToJalaliMs(t.ms);
    return {
      greg: t.g,
      jy: sj.y, jm: sj.m, jd: sj.d,
      wd: t.wd,
      off: t.off,
      holiday: !!t.h,
      titles: t.h ? t.h.titles : [],
      weekend: !!gregWeekend[t.g],
      leave: leaveSet.has(t.g),
      today: t.i === 0
    };
  });

  return {
    today: { j: { y: jy, m: jm, d: jd, title: PERSIAN_MONTHS[jm - 1] + ' ' + String(jd).padStart(2, '0') }, g: iso(ty, tm, td), weekdayFa: PERSIAN_WEEKDAYS_GREGORIAN[new Date(todayStartMs).getUTCDay()] },
    year,
    yearEnd: isoMs(yEndMs),
    holidays: holidaysUpcoming,
    nextHoliday,
    nextFriday,
    runs: runInfo.map(ri => ({ start: ri.startJ, end: ri.endJ, len: ri.len, holidayCount: ri.holidayCount, weekendCount: ri.weekendCount })),
    suggestions: leaveSuggestions.slice(0, 6),
    summary,
    scrapedAt: new Date(todayStartMs).toISOString(),
    calendar: calView
  };
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const forceRefresh = url.searchParams.get('refresh') === '1';
  try {
    const resolved = await resolveCalendar(env, forceRefresh);
    const nowUtc = Date.now();
    const tehranDate = new Date(nowUtc + TEHRAN_OFFSET_MS);
    const todayStartMs = Date.UTC(tehranDate.getUTCFullYear(), tehranDate.getUTCMonth(), tehranDate.getUTCDate());
    const report = buildReport(todayStartMs, resolved.calendar, resolved.year);
    return new Response(JSON.stringify(report, null, 2), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=60' } });
  } catch (e) {
    return new Response(JSON.stringify({ error: 'امکان استخراج تقویم از time.ir وجود ندارد', detail: String(e.message || e) }, null, 2), { status: 502, headers: { 'content-type': 'application/json; charset=utf-8' } });
  }
}

const PM = JSON.stringify(PERSIAN_MONTHS);
const PW = JSON.stringify(PERSIAN_WEEKDAYS_GREGORIAN);
const HTML = `<!DOCTYPE html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><title>تقویم تعطیلات</title><style>@import url('https://fonts.googleapis.com/css2?family=Vazirmatn:wght@400;700&display=swap');*{box-sizing:border-box}body{font-family:'Vazirmatn',Tahoma,"Iran Sans",Arial,sans-serif;background:#f5f7fa;color:#222;margin:0;direction:rtl;padding:16px}#app{max-width:820px;margin:0 auto;width:100%}header{background:#1f2937;color:#fff;padding:20px;border-radius:12px;margin-bottom:16px}h1{margin:0 0 8px 0;font-size:20px;line-height:1.4}.sub{opacity:.9;font-size:13px;line-height:1.7}#countdown{font-size:28px;font-weight:bold;margin:12px 0;color:#ef4444;line-height:1.4}#countdown-friday{font-size:20px;color:#c4b5fd;margin-bottom:6px;line-height:1.4}#next-date{font-size:14px;color:#d1d5db;line-height:1.6}.card{background:#fff;border-radius:12px;padding:16px;margin-bottom:16px;border:1px solid #e5e7bb;overflow:hidden}h3{margin:0 0 12px 0;font-size:16px;border-bottom:2px solid #1f2937;padding-bottom:6px}.small{color:#6b7280;font-size:13px}.err{color:#dc2626;background:#fef2f2;padding:12px;border-radius:8px}.cal-wrap{width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch}.cal-grid{width:100%;min-width:420px;border-collapse:separate;border-spacing:3px;background:#fff;margin-top:8px;table-layout:fixed}.cal-grid th{background:#f3f4f6;color:#374151;font-size:12px;padding:6px 2px;text-align:center}.cal-cell{width:14.28%;height:56px;text-align:center;font-size:13px;padding:4px 2px;border-radius:6px;vertical-align:top;overflow:hidden}.cal-cell.today{background:#86efac;border:2px solid #15803d}.cal-cell.holiday{background:#fecaca;color:#991b1b}.cal-cell.weekend{background:#ede9fe;color:#5b21b6}.cal-cell.leave{background:#fef3c7;color:#92400e}.cal-cell.holiday.weekend{background:#fbcfe8;color:#9d174d}.cal-cell.leave.holiday{background:#fed7aa;color:#9a3412}.cal-cell.leave.weekend{background:#ccfbf1;color:#047857}.cal-day{font-weight:bold;font-size:14px;display:block;line-height:1.2}.cal-jalali{font-size:10px;color:#6b7280;margin-top:2px;display:block;line-height:1.2}.cal-title{font-size:9px;color:#6b7280;line-height:1.2;display:block;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.leg{display:flex;gap:8px 12px;flex-wrap:wrap;margin-top:4px}.leg span{display:flex;align-items:center;gap:4px;font-size:12px}.leg .dot{width:10px;height:10px;border-radius:50%;display:inline-block;flex:0 0 10px}.leg .dot.holiday{background:#fecaca;border:1px solid #991b1b}.leg .dot.weekend{background:#ede9fe;border:1px solid #7c3aed}.leg .dot.leave{background:#fef3c7;border:1px solid #92400e}.leg .dot.today{background:#86efac;border:2px solid #15803d}@media (max-width:600px){body{padding:10px}header{padding:16px}h1{font-size:18px}#countdown{font-size:22px}#countdown-friday{font-size:17px}#next-date{font-size:13px}.card{padding:12px}.cal-grid{min-width:360px;border-spacing:2px}.cal-grid th{font-size:10px;padding:4px 1px}.cal-cell{height:48px;padding:3px 1px}.cal-day{font-size:12px}.cal-jalali{font-size:9px}.cal-title{font-size:8px}.leg span{font-size:11px}}@media (max-width:420px){body{padding:8px}header{padding:14px;border-radius:10px}h1{font-size:17px}.sub{font-size:12px}#countdown{font-size:20px}#countdown-friday{font-size:15px}.card{padding:10px;border-radius:10px}.cal-grid{min-width:320px;border-spacing:2px}.cal-cell{height:44px;border-radius:4px}.cal-day{font-size:11px}.cal-jalali{font-size:8px}.cal-title{display:none}.leg{gap:6px 10px}}</style></head><body><div id="app"><header><h1>تقویم تعطیلات و تحلیل</h1><div class="sub">بک‌اند: تقویم از time.ir (ذخیره‌سازی در دیتابیس کلودفلر، بروز رسانی اول هر ماه)</div><div id="countdown">--</div><div id="countdown-friday">--</div><div id="next-date"></div></header><div class="card"><div class="leg"><span><span class="dot holiday"></span>تعطیل رسمی</span><span><span class="dot weekend"></span>جمعه/انتهای هفته</span><span><span class="dot leave"></span>پیشنهاد مرخصی</span><span><span class="dot today"></span>امروز</span></div><div id="cal-title"></div><div class="cal-wrap"><table class="cal-grid" id="cal-grid"></table></div></div><div class="card small">آخرین بروز رسانی بک‌اند: <span id="updated">--</span></div></div><script>const PMONTHS=` + PM + `;const PWEEKDAYS=` + PW + `;const PD=(s)=>String(s==null?'':s).replace(/[0-9]/g,d=>'۰۱۲۳۴۵۶۷۸۹'[+d]);const toPersian=PD;async function load(){try{const r=await fetch('/api/holidays');if(!r.ok)throw new Error('خطای سرور');const d=await r.json();if(d.error){document.body.innerHTML='<div class="err">'+d.error+(d.detail?' : '+PD(d.detail):'')+'</div>';return}const nh=d.nextHoliday;const nf=d.nextFriday;document.getElementById('countdown').innerHTML=nh?'روز شمار تا تعطیلات بعدی: '+PD(nh.countdownDays)+' روز ('+PD(nh.jd)+' '+PMONTHS[nh.jm-1]+' '+PD(nh.jy)+')':'تعطیلی تا پایان سال ثبت نشده است';document.getElementById('countdown-friday').innerHTML=nf?'تا جمعه بعدی: '+PD(nf.countdownDays)+' روز ('+PD(nf.jd)+' '+PMONTHS[nf.jm-1]+' '+PD(nf.jy)+')':'--';document.getElementById('next-date').innerHTML=nh?PD(nh.greg)+' - '+nh.titles.join('، '):'';let calHtml='<thead><tr>';const wdNames=['شنبه','یکشنبه','دوشنبه','سه‌شنبه','چهارشنبه','پنج‌شنبه','جمعه'];wdNames.forEach(w=>calHtml+='<th>'+w+'</th>');calHtml+='</tr></thead><tbody>';const cal=d.calendar;let weekCells=Array(7).fill('<td></td>');for(let k=0;k<cal.length;k++){const cell=cal[k];const col=(cell.wd+1)%7;weekCells[col]='<td class=\"'+(cell.today?'today ':'')+(cell.holiday?'holiday ':'')+(cell.weekend?'weekend ':'')+(cell.leave?'leave ':'')+'cal-cell\"><span class=\"cal-day\">'+PD(cell.jd)+'</span><span class=\"cal-jalali\">'+PMONTHS[cell.jm-1].slice(0,3)+' '+PD(cell.jy)+'</span>'+(cell.titles.join('، ')?'<span class=\"cal-title\">'+cell.titles.join('، ')+'</span>':'')+'</td>';if(cell.wd===5){calHtml+='<tr>'+weekCells.join('')+'</tr>';weekCells=Array(7).fill('<td></td>');}}if(weekCells.some(c=>c!=='<td></td>'))calHtml+='<tr>'+weekCells.join('')+'</tr>';document.getElementById('cal-grid').innerHTML=calHtml;document.getElementById('cal-title').innerHTML='تقویم سال '+PD(d.year)+' (تا پایان سال)';document.getElementById('updated').innerText=PD(new Date(d.scrapedAt).toLocaleString('fa-IR',{timeZone:'Asia/Tehran'}));if(nh||nf){const th=nh?new Date(nh.greg+'T00:00:00Z').getTime():Infinity;const tf=nf?new Date(nf.greg+'T00:00:00Z').getTime():Infinity;setInterval(()=>{const now=Date.now();const lh=Math.ceil((th-now)/86400000);const lf=Math.ceil((tf-now)/86400000);document.getElementById('countdown').innerHTML='تا تعطیلات بعدی: '+(lh>0?PD(lh):'۰')+' روز';document.getElementById('countdown-friday').innerHTML='تا جمعه بعدی: '+(lf>0?PD(lf):'۰')+' روز';},60000)}}catch(e){document.body.innerHTML='<div class="err">خطا در بارگذاری: '+PD(e.message)+'</div>'}}load();</script></body></html>`;

async function handlePage() {
  return new Response(HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

const FAVICON_SVG = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 32 32\"><rect x=\"3\" y=\"6\" width=\"26\" height=\"23\" rx=\"4\" fill=\"#1f2937\"/><rect x=\"3\" y=\"6\" width=\"26\" height=\"8\" rx=\"4\" fill=\"#ef4444\"/><rect x=\"8\" y=\"2\" width=\"3\" height=\"7\" rx=\"1.5\" fill=\"#d1d5db\"/><rect x=\"21\" y=\"2\" width=\"3\" height=\"7\" rx=\"1.5\" fill=\"#d1d5db\"/><circle cx=\"16\" cy=\"21\" r=\"4.5\" fill=\"#86efac\"/></svg>";

export default { async fetch(request, env) { const url = new URL(request.url); if (url.pathname === '/api/holidays') return handleApi(request, env); if (url.pathname === '/favicon.svg' || url.pathname === '/favicon.ico') return new Response(FAVICON_SVG, { headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' } }); return handlePage(); } };
