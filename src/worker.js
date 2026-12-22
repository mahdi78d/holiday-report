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
const HTML = `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<title>تقویم تعطیلات</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Vazirmatn:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root{
  --bg:#f2efe7;
  --surface:#fbfaf7;
  --surface-2:#f7f4ee;
  --ink:#1c1b19;
  --ink-2:#57534c;
  --ink-3:#6f6a61;
  --line:#e3ded4;
  --line-2:#d6d0c4;
  --accent:#b4472c;
  --accent-soft:#f4dfd6;
  --accent-ink:#7a2d19;
  --holiday:#f6d9d2;
  --holiday-ink:#7a2b1d;
  --weekend:#ece7db;
  --weekend-ink:#5f5a50;
  --leave:#f7e3b0;
  --leave-ink:#6b4a12;
  --today-bg:#1c1b19;
  --today-ink:#fbfaf7;
  --radius:18px;
  --radius-sm:11px;
  --shadow:0 1px 2px rgba(28,27,25,.05),0 8px 28px -14px rgba(28,27,25,.18);
  --font:'Vazirmatn',Tahoma,"Iran Sans",Arial,sans-serif;
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{
  margin:0;
  background:var(--bg);
  color:var(--ink);
  font-family:var(--font);
  font-size:15px;
  line-height:1.7;
  direction:rtl;
  padding:34px 22px 56px;
}
#app{max-width:960px;margin:0 auto;width:100%}
button{font-family:inherit}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}

/* ---------- Opening ---------- */
.page-head{
  display:flex;
  align-items:flex-end;
  justify-content:space-between;
  gap:18px;
  flex-wrap:wrap;
  margin-bottom:26px;
  padding:0 2px;
}
.brand{display:flex;align-items:center;gap:12px;min-width:0}
.brand-mark{
  width:38px;height:38px;flex:0 0 38px;
  border-radius:11px;
  background:var(--ink);
  display:grid;place-items:center;
}
.brand-mark svg{display:block}
.brand h1{
  margin:0;
  font-size:clamp(22px,3.2vw,30px);
  font-weight:700;
  line-height:1.25;
  letter-spacing:-.015em;
}
.brand .sub{
  margin-top:2px;
  color:var(--ink-3);
  font-size:12.5px;
  line-height:1.6;
}
.head-meta{
  display:flex;align-items:center;gap:8px;
  color:var(--ink-3);font-size:12.5px;
  white-space:nowrap;
  padding-bottom:3px;
}
.head-meta .pulse{
  width:7px;height:7px;border-radius:50%;
  background:var(--accent);
  box-shadow:0 0 0 3px var(--accent-soft);
}

/* ---------- Countdown band ---------- */
.band{
  display:grid;
  grid-template-columns:1.35fr 1fr;
  gap:14px;
  margin-bottom:18px;
}
.stat{
  position:relative;
  background:var(--surface);
  border:1px solid var(--line);
  border-radius:var(--radius);
  padding:22px 24px;
  box-shadow:var(--shadow);
  min-width:0;
}
.stat--primary{
  background:var(--ink);
  color:#f7f4ee;
  border-color:var(--ink);
  overflow:hidden;
}
.stat--primary::after{
  content:"";position:absolute;
  inset-inline-start:-70px;bottom:-90px;
  width:230px;height:230px;border-radius:50%;
  background:radial-gradient(circle,rgba(180,71,44,.55),transparent 68%);
  pointer-events:none;
}
.stat-label{
  display:flex;align-items:center;gap:7px;
  font-size:12px;font-weight:500;
  color:var(--ink-3);
  margin-bottom:2px;
}
.stat--primary .stat-label{color:#c9c4ba}
.stat-label .tick{width:6px;height:6px;border-radius:50%;background:var(--accent);flex:0 0 6px}
.stat--friday .stat-label .tick{background:#8c6fd8}
.stat-num{
  position:relative;
  font-size:clamp(40px,5.6vw,56px);
  font-weight:700;
  line-height:1.1;
  letter-spacing:-.02em;
  font-variant-numeric:tabular-nums;
}
.stat-num small{
  font-size:15px;font-weight:500;
  color:var(--ink-3);
  margin-inline-start:5px;
  letter-spacing:0;
}
.stat--primary .stat-num small{color:#c9c4ba}
.stat-aux{
  position:relative;
  margin-top:10px;
  font-size:13px;
  color:var(--ink-2);
  line-height:1.6;
}
.stat--primary .stat-aux{color:#d9d4ca}
.stat-aux .dot-sep{color:var(--ink-3);margin:0 6px}
.stat-aux .holiday-name{color:var(--ink);font-weight:600}
.stat--primary .stat-aux .holiday-name{color:#fbfaf7}
.stat-aux .empty{color:var(--ink-3)}
.stat-num .placeholder{color:var(--ink-3)}
.stat--primary .stat-num .placeholder{color:#6f6a61}

/* ---------- Calendar panel ---------- */
.panel{
  background:var(--surface);
  border:1px solid var(--line);
  border-radius:var(--radius);
  box-shadow:var(--shadow);
  padding:22px 24px 20px;
  overflow:hidden;
}
.panel-head{
  display:flex;
  align-items:baseline;
  justify-content:space-between;
  gap:14px;
  flex-wrap:wrap;
  margin-bottom:14px;
}
.panel-title{
  font-size:17px;
  font-weight:700;
  letter-spacing:-.01em;
}
.panel-title .year{
  color:var(--accent);
  margin-inline-start:6px;
}
.panel-note{font-size:12px;color:var(--ink-3)}

.leg{
  display:flex;
  flex-wrap:wrap;
  gap:7px;
  margin-bottom:18px;
}
.leg-item{
  display:inline-flex;
  align-items:center;
  gap:6px;
  padding:5px 11px;
  border-radius:999px;
  background:var(--surface-2);
  border:1px solid var(--line);
  font-size:12px;
  color:var(--ink-2);
  line-height:1.5;
}
.swatch{width:9px;height:9px;border-radius:3px;flex:0 0 9px;display:inline-block}
.swatch.holiday{background:var(--holiday);box-shadow:inset 0 0 0 1px rgba(122,43,29,.35)}
.swatch.weekend{background:var(--weekend);box-shadow:inset 0 0 0 1px rgba(107,101,89,.35)}
.swatch.leave{background:var(--leave);box-shadow:inset 0 0 0 1px rgba(107,74,18,.4)}
.swatch.today{background:var(--today-bg)}

.cal-wrap{width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch}
.cal-grid{
  width:100%;
  min-width:640px;
  border-collapse:separate;
  border-spacing:0;
  table-layout:fixed;
}
.cal-grid thead th{
  padding:0 0 10px;
  font-size:11.5px;
  font-weight:500;
  color:var(--ink-3);
  text-align:start;
  padding-inline-start:10px;
  border-bottom:1px solid var(--line);
}
.cal-row{border-bottom:1px solid var(--line-2)}
.cal-row:last-child{border-bottom:0}
.cal-cell{
  vertical-align:top;
  height:98px;
  padding:9px 10px 8px;
  border-inline-start:1px solid var(--line-2);
  border-radius:12px;
  position:relative;
  transition:background-color .18s ease, box-shadow .18s ease;
}
.cal-row .cal-cell:first-child{border-inline-start:0}
.cal-cell.is-empty{background:transparent}
.cal-cell.today{background:var(--today-bg);color:var(--today-ink);box-shadow:0 6px 18px -8px rgba(28,27,25,.55)}
.cal-cell.holiday{background:var(--holiday);color:var(--holiday-ink)}
.cal-cell.weekend{background:var(--weekend);color:var(--weekend-ink)}
.cal-cell.leave{background:var(--leave);color:var(--leave-ink)}
.cal-cell.holiday.weekend{background:color-mix(in srgb,var(--holiday) 68%,var(--weekend));color:var(--holiday-ink)}
.cal-cell.leave.holiday{background:color-mix(in srgb,var(--leave) 70%,var(--holiday));color:var(--leave-ink)}
.cal-cell.leave.weekend{background:color-mix(in srgb,var(--leave) 52%,var(--weekend));color:var(--leave-ink)}
.cal-cell.today.holiday{background:var(--today-bg);color:var(--today-ink)}
.cal-head{display:flex;align-items:center;justify-content:space-between;gap:4px}
.cal-day{
  font-size:17px;
  font-weight:600;
  line-height:1.25;
  font-variant-numeric:tabular-nums;
}
.cal-jalali{
  font-size:10.5px;
  color:var(--ink-3);
  font-weight:400;
  white-space:nowrap;
}
.cal-cell.today .cal-jalali{color:#c9c4ba}
.cal-cell.holiday .cal-jalali{color:var(--holiday-ink);opacity:.72}
.cal-cell.leave .cal-jalali{color:var(--leave-ink);opacity:.78}
.cal-title{
  display:block;
  margin-top:5px;
  font-size:11px;
  font-weight:500;
  line-height:1.45;
  color:var(--holiday-ink);
}
.cal-cell.today .cal-title{color:#f7f4ee}
.cal-cell.leave .cal-title{color:var(--leave-ink)}
.cal-tag{
  display:inline-block;
  margin-top:5px;
  font-size:9.5px;
  font-weight:600;
  padding:1px 6px;
  border-radius:999px;
  background:rgba(107,74,18,.14);
  color:var(--leave-ink);
  line-height:1.8;
}
.cal-cell.today .cal-tag{background:rgba(251,250,247,.18);color:#f7f4ee}

.panel-foot{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  flex-wrap:wrap;
  margin-top:14px;
  padding-top:14px;
  border-top:1px solid var(--line);
  font-size:12px;
  color:var(--ink-3);
}
.panel-foot b{color:var(--ink-2);font-weight:500}

.err{
  max-width:560px;margin:40px auto;
  background:#fbe9e4;border:1px solid #e8b8a9;color:var(--accent-ink);
  padding:16px 18px;border-radius:var(--radius-sm);
  font-size:13px;line-height:1.8;
}

/* ---------- Responsive ---------- */
@media (max-width:720px){
  body{padding:20px 14px 36px}
  .band{grid-template-columns:1fr;gap:10px}
  .stat{padding:18px 18px}
  .panel{padding:16px 14px 14px;border-radius:var(--radius-sm)}
  .page-head{margin-bottom:18px}
  .leg{gap:6px;margin-bottom:14px}
  .leg-item{font-size:11px;padding:4px 9px}
  .cal-grid{min-width:560px}
  .cal-cell{height:88px;padding:7px 8px 6px}
  .cal-day{font-size:15px}
  .cal-title{font-size:10.5px}
}
@media (max-width:480px){
  body{padding:14px 10px 28px;font-size:14px}
  .page-head{margin-bottom:14px}
  .brand-mark{width:32px;height:32px;flex-basis:32px;border-radius:9px}
  .brand h1{font-size:20px}
  .head-meta{display:none}
  .stat-num{font-size:36px}
  .stat--primary::after{display:none}
  .panel{padding:14px 10px 12px}
  .panel-title{font-size:15px}
  .cal-grid{min-width:480px}
  .cal-cell{height:76px;padding:6px 6px 5px;border-radius:9px}
  .cal-day{font-size:14px}
  .cal-jalali{font-size:9px;display:none}
  .cal-title{font-size:9.5px;margin-top:4px}
  .cal-tag{display:none}
  .panel-foot{font-size:11px}
}
@media (prefers-reduced-motion:reduce){
  .cal-cell{transition:none}
}
</style>
</head>
<body data-state="loading">
<div id="app">
  <header class="page-head">
    <div class="brand">
      <span class="brand-mark" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
          <rect x="3" y="5" width="18" height="16" rx="4" fill="#fbfaf7"/>
          <rect x="3" y="5" width="18" height="6" rx="3" fill="#b4472c"/>
          <rect x="7.2" y="2.5" width="2" height="4.5" rx="1" fill="#fbfaf7"/>
          <rect x="14.8" y="2.5" width="2" height="4.5" rx="1" fill="#fbfaf7"/>
          <circle cx="12" cy="16" r="2.6" fill="#b4472c"/>
        </svg>
      </span>
      <div>
        <h1>تقویم تعطیلات ایران</h1>
        <div class="sub">تعطیلات رسمی، جمعه‌ها و پیشنهاد مرخصی‌های هوشمند تا پایان سال</div>
      </div>
    </div>
    <div class="head-meta"><span class="pulse" aria-hidden="true"></span>به‌روزرسانی ماهانه از time.ir</div>
  </header>

  <section class="band" aria-label="شمارش معکوس">
    <div class="stat stat--primary">
      <div class="stat-label"><span class="tick" aria-hidden="true"></span><span id="countdown-label">تعطیلی بعدی</span></div>
      <div class="stat-num" id="countdown">--</div>
      <div class="stat-aux" id="next-date"></div>
    </div>
    <div class="stat stat--friday">
      <div class="stat-label"><span class="tick" aria-hidden="true"></span><span>جمعه بعدی</span></div>
      <div class="stat-num" id="countdown-friday">--</div>
      <div class="stat-aux" id="friday-date"></div>
    </div>
  </section>

  <section class="panel" aria-label="تقویم">
    <div class="panel-head">
      <h2 class="panel-title" id="cal-title">تقویم سال جاری</h2>
      <span class="panel-note" id="cal-note">روزهای تعطیل، جمعه‌ها و فرصت‌های مرخصی</span>
    </div>
    <div class="leg" aria-label="راهنمای رنگ‌ها">
      <span class="leg-item"><span class="swatch today"></span>امروز</span>
      <span class="leg-item"><span class="swatch holiday"></span>تعطیل رسمی</span>
      <span class="leg-item"><span class="swatch weekend"></span>جمعه</span>
      <span class="leg-item"><span class="swatch leave"></span>پیشنهاد مرخصی</span>
    </div>
    <div class="cal-wrap"><table class="cal-grid" id="cal-grid"></table></div>
    <div class="panel-foot">
      <span>آخرین به‌روزرسانی داده‌ها: <b id="updated">--</b></span>
      <span>منبع: <b>time.ir</b></span>
    </div>
  </section>
</div>
<script>
const PMONTHS=` + PM + `;
const PWEEKDAYS=` + PW + `;
const PD=(s)=>String(s==null?'':s).replace(/[0-9]/g,d=>'۰۱۲۳۴۵۶۷۸۹'[+d]);

function setText(id, html){const el=document.getElementById(id); if(el) el.innerHTML=html;}

function renderCountdowns(d){
  const nh=d.nextHoliday, nf=d.nextFriday;
  if(nh){
    const days=PD(nh.countdownDays);
    setText('countdown', days+' <small>روز</small>');
    setText('next-date',
      '<span class="holiday-name">'+nh.titles.join('، ')+'</span><span class="dot-sep">·</span>'+
      PD(nh.jd)+' '+PMONTHS[nh.jm-1]+' '+PD(nh.jy)+
      '<span class="dot-sep">·</span>'+PD(nh.greg));
  }else{
    setText('countdown','<span class="placeholder">—</span>');
    setText('next-date','<span class="empty">تعطیلی رسمی تا پایان سال ثبت نشده است</span>');
  }
  if(nf){
    setText('countdown-friday', PD(nf.countdownDays)+' <small>روز</small>');
    setText('friday-date', PD(nf.jd)+' '+PMONTHS[nf.jm-1]+' '+PD(nf.jy)+'<span class="dot-sep">·</span>'+PD(nf.greg));
  }else{
    setText('countdown-friday','<span class="placeholder">—</span>');
    setText('friday-date','');
  }
}

function renderCalendar(d){
  const cal=d.calendar||[];
  const wdNames=['شنبه','یکشنبه','دوشنبه','سه‌شنبه','چهارشنبه','پنج‌شنبه','جمعه'];
  let head='<thead><tr>';
  wdNames.forEach(w=>head+='<th>'+w+'</th>');
  head+='</tr></thead>';
  let rows='', week=Array(7).fill(null);
  const flush=()=>{
    let tr='<tr class="cal-row">';
    for(let c=0;c<7;c++){
      const cell=week[c];
      if(!cell){ tr+='<td class="cal-cell is-empty"></td>'; continue; }
      const cls=['cal-cell'];
      if(cell.today) cls.push('today');
      if(cell.holiday) cls.push('holiday');
      if(cell.weekend) cls.push('weekend');
      if(cell.leave) cls.push('leave');
      const titles=(cell.titles||[]).join('، ');
      let html='<div class="cal-head"><span class="cal-day">'+PD(cell.jd)+'</span>';
      html+='<span class="cal-jalali">'+PMONTHS[cell.jm-1].slice(0,4)+'</span></div>';
      if(titles) html+='<span class="cal-title">'+titles+'</span>';
      if(cell.leave) html+='<span class="cal-tag">مرخصی پیشنهادی</span>';
      tr+='<td class="'+cls.join(' ')+'">'+html+'</td>';
    }
    tr+='</tr>';
    rows+=tr;
    week=Array(7).fill(null);
  };
  for(let k=0;k<cal.length;k++){
    const cell=cal[k];
    const col=(cell.wd+1)%7;
    week[col]=cell;
    if(cell.wd===5) flush();
  }
  if(week.some(Boolean)) flush();
  document.getElementById('cal-grid').innerHTML=head+'<tbody>'+rows+'</tbody>';
  setText('cal-title','تقویم سال <span class="year">'+PD(d.year)+'</span>');
}

async function load(){
  try{
    const r=await fetch('/api/holidays');
    if(!r.ok) throw new Error('خطای سرور');
    const d=await r.json();
    if(d.error){
      document.body.innerHTML='<div class="err">'+d.error+(d.detail?' : '+PD(d.detail):'')+'</div>';
      return;
    }
    renderCountdowns(d);
    renderCalendar(d);
    setText('updated', PD(new Date(d.scrapedAt).toLocaleString('fa-IR',{timeZone:'Asia/Tehran'})));
    document.body.setAttribute('data-state','ready');
  }catch(e){
    document.body.innerHTML='<div class="err">خطا در بارگذاری تقویم: '+PD(e.message)+'</div>';
  }
}
load();
</script>
</body>
</html>`;

async function handlePage() {
  return new Response(HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

const FAVICON_SVG = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 32 32\"><rect x=\"3\" y=\"6\" width=\"26\" height=\"23\" rx=\"4\" fill=\"#1f2937\"/><rect x=\"3\" y=\"6\" width=\"26\" height=\"8\" rx=\"4\" fill=\"#ef4444\"/><rect x=\"8\" y=\"2\" width=\"3\" height=\"7\" rx=\"1.5\" fill=\"#d1d5db\"/><rect x=\"21\" y=\"2\" width=\"3\" height=\"7\" rx=\"1.5\" fill=\"#d1d5db\"/><circle cx=\"16\" cy=\"21\" r=\"4.5\" fill=\"#86efac\"/></svg>";

export default { async fetch(request, env) { const url = new URL(request.url); if (url.pathname === '/api/holidays') return handleApi(request, env); if (url.pathname === '/favicon.svg' || url.pathname === '/favicon.ico') return new Response(FAVICON_SVG, { headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' } }); return handlePage(); } };
