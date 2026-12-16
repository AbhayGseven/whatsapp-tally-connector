// Plan dates: "YYYY-MM-DD" in the business time zone (India), as typed in the
// Firebase console (text) or picked there (a timestamp).
export const TIME_ZONE = 'Asia/Kolkata';
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function dateIn(ms, tz = TIME_ZONE) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

export function asDate(value, tz = TIME_ZONE) {
  if (typeof value === 'string') return DATE.test(value.trim()) ? value.trim() : null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : dateIn(value.getTime(), tz);
  return null;
}

function offsetMs(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(ms / 1000) * 1000;
}

// Unix time (s) when the date ends: a plan is valid through its whole end date.
export function endOfDay(date, tz = TIME_ZONE) {
  const [y, m, d] = date.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d + 1);
  let t = guess - offsetMs(guess, tz);
  t = guess - offsetMs(t, tz);
  return Math.floor(t / 1000);
}

// "YYYY-MM-DD" + n days.
export function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
