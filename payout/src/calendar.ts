/** Periods and dates. Everything is UTC; a day is a whole number of days since 1970-01-01. */

export const DAY_SECONDS = 86_400;
export const PERIOD_DAYS = 14;

const FIRST_MONDAY = 4; // 1970-01-05 was a Monday.

export class Calendar {
  /** The first day of period 1, as a day number. */
  readonly firstDay: number;

  /** @param period1Start a date such as 2027-01-04; must be a Monday (spec §4, "Period 1"). */
  constructor(period1Start: string) {
    this.firstDay = parseDate(period1Start);
    if ((this.firstDay - FIRST_MONDAY) % 7 !== 0) {
      throw new Error(`period1Start ${period1Start} is not a Monday`);
    }
  }

  /** The first day of a period. */
  startDay(period: number): number {
    return this.firstDay + (period - 1) * PERIOD_DAYS;
  }

  /** The last day of a period (included in it). */
  lastDay(period: number): number {
    return this.startDay(period) + PERIOD_DAYS - 1;
  }

  /** The first second of a period, as a Unix time. */
  startTime(period: number): number {
    return this.startDay(period) * DAY_SECONDS;
  }

  /** The first second after a period. A block at exactly this time belongs to the next period. */
  endTime(period: number): number {
    return this.startTime(period + 1);
  }

  /** The period a day falls in: 0 or less if it is before period 1. */
  periodOfDay(day: number): number {
    return Math.floor((day - this.firstDay) / PERIOD_DAYS) + 1;
  }

  /** The period a block time falls in: 0 or less if it is before period 1. */
  periodOfTime(time: number): number {
    return this.periodOfDay(Math.floor(time / DAY_SECONDS));
  }
}

/** Reads a YYYY-MM-DD date and refuses anything else, including dates that don't exist. */
export function parseDate(text: string): number {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T00:00:00Z`) : NaN;
  if (Number.isNaN(time) || formatTime(time / 1000).slice(0, 10) !== text) {
    throw new Error(`"${text}" is not a date written as YYYY-MM-DD`);
  }
  return time / 1000 / DAY_SECONDS;
}

export function formatDay(day: number): string {
  return formatTime(day * DAY_SECONDS).slice(0, 10);
}

/** A Unix time as, for example, 2027-01-18 00:00:00 UTC. */
export function formatTime(time: number): string {
  return new Date(time * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
}
