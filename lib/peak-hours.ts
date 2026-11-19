// Server-side peak-hours detection (Europe/Copenhagen).
// Peak windows as agreed: 07:00-09:00 and 14:30-17:00.
// Used to decide whether a FINAL booking estimate should use Google's
// traffic-aware Distance Matrix instead of the free OSRM engine.

const PEAK_WINDOWS: { start: number; end: number }[] = [
  { start: 7, end: 9 }, // 07:00 - 08:59:59
  { start: 14.5, end: 17 } // 14:30 - 16:59:59
];

export function isPeakHour(date: Date = new Date()): boolean {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Copenhagen',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      weekday: 'short'
    }).formatToParts(date);

    const hour = Number(parts.find((p) => p.type === 'hour')?.value);
    const minute = Number(parts.find((p) => p.type === 'minute')?.value);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return false;

    const weekday = parts.find((p) => p.type === 'weekday')?.value || '';
    const weekdayOnly = process.env.PEAK_WEEKDAYS_ONLY === 'true';
    if (weekdayOnly && ['Sat', 'Sun'].includes(weekday)) return false;

    const t = hour + minute / 60;
    return PEAK_WINDOWS.some((w) => t >= w.start && t < w.end);
  } catch {
    return false;
  }
}
