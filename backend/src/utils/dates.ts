import { BadRequestError } from './errors.js';

const SOUTH_FLORIDA_TZ = 'America/New_York';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Returns today's calendar date (YYYY-MM-DD) in America/New_York timezone.
 */
export function getSouthFloridaToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: SOUTH_FLORIDA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
}

/**
 * Parses a YYYY-MM-DD string into a UTC midnight Date without DST drift.
 */
export function parseCalendarDate(dateStr: string): Date {
  if (!DATE_RE.test(dateStr)) {
    throw new BadRequestError('Use a calendar date in YYYY-MM-DD format.');
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw new BadRequestError('Select an existing calendar date.');
  }
  return dt;
}

export function formatCalendarDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Integer calendar days between startDate and endDate (end - start).
 */
export function calculateCalendarDays(startDateStr: string, endDateStr: string): number {
  const s = parseCalendarDate(startDateStr);
  const e = parseCalendarDate(endDateStr);
  return Math.round((e.getTime() - s.getTime()) / (1000 * 60 * 60 * 24));
}

/**
 * Enumerates each calendar day [startDate, endDate) in UTC (YYYY-MM-DD and dayOfWeek 0=Sun..6=Sat).
 */
export function enumerateCharterDays(
  startDateStr: string,
  endDateStr: string
): Array<{ dateStr: string; date: Date; dayOfWeek: number }> {
  const s = parseCalendarDate(startDateStr);
  const e = parseCalendarDate(endDateStr);
  const days: Array<{ dateStr: string; date: Date; dayOfWeek: number }> = [];
  const cursor = new Date(s.getTime());
  while (cursor < e) {
    days.push({
      dateStr: formatCalendarDate(cursor),
      date: new Date(cursor.getTime()),
      dayOfWeek: cursor.getUTCDay()
    });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

/**
 * Checks whether two half-open intervals [aStart, aEnd) and [bStart, bEnd) overlap.
 */
export function dateRangesOverlap(
  aStart: Date,
  aEnd: Date,
  bStart: Date,
  bEnd: Date
): boolean {
  return aStart < bEnd && bStart < aEnd;
}
