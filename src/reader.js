const manilaDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
});
const shortDate = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC', month: 'short', day: 'numeric',
});

export function currentWeek(now = new Date()) {
  const sunday = new Date(manilaDate.format(now) + 'T00:00:00Z');
  sunday.setUTCDate(sunday.getUTCDate() - sunday.getUTCDay());
  const saturday = new Date(sunday);
  saturday.setUTCDate(sunday.getUTCDate() + 6);
  const start = shortDate.format(sunday);
  const end = sunday.getUTCMonth() === saturday.getUTCMonth()
    ? saturday.getUTCDate()
    : shortDate.format(saturday);
  const startYear = sunday.getUTCFullYear() === saturday.getUTCFullYear() ? '' : ', ' + sunday.getUTCFullYear();
  return start + startYear + ' – ' + end + ', ' + saturday.getUTCFullYear();
}
