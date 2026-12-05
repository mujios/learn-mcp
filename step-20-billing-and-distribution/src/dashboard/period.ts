/**
 * The dashboard's time periods. The model names one ("last_quarter") or
 * gives exact dates; either way the server works out the dates, plus the
 * period just before it of the same length, for "up or down?" comparisons.
 * Pure functions: `today` is passed in, so tests can fix it.
 */
export const PERIOD_PRESETS = [
  "this_month",
  "last_month",
  "this_quarter",
  "last_quarter",
  "this_year",
  "last_year",
  "last_90_days",
  "last_12_months",
] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];

export type Period = {
  from: string;
  to: string;
  label: string;
  /** The same number of days, ending the day before `from`. */
  previous: { from: string; to: string };
};

const DAY_MS = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function withPrevious(from: Date, to: Date, label: string): Period {
  const days = Math.round((to.getTime() - from.getTime()) / DAY_MS) + 1;
  const prevTo = new Date(from.getTime() - DAY_MS);
  const prevFrom = new Date(prevTo.getTime() - (days - 1) * DAY_MS);
  return { from: iso(from), to: iso(to), label, previous: { from: iso(prevFrom), to: iso(prevTo) } };
}

/** A preset's dates, relative to `today` (UTC). */
export function presetPeriod(preset: PeriodPreset, now: Date): Period {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  // Whole days only: a time of day would make "so far" periods a day long or short.
  const today = utc(y, m, now.getUTCDate());
  const q = Math.floor(m / 3);
  switch (preset) {
    case "this_month":
      return withPrevious(utc(y, m, 1), today, `${MONTHS[m]} ${y} so far`);
    case "last_month": {
      const start = utc(y, m - 1, 1);
      return withPrevious(start, utc(y, m, 0), `${MONTHS[start.getUTCMonth()]} ${start.getUTCFullYear()}`);
    }
    case "this_quarter":
      return withPrevious(utc(y, q * 3, 1), today, `Q${q + 1} ${y} so far`);
    case "last_quarter": {
      const start = utc(y, q * 3 - 3, 1);
      const label = `Q${Math.floor(start.getUTCMonth() / 3) + 1} ${start.getUTCFullYear()}`;
      return withPrevious(start, utc(y, q * 3, 0), label);
    }
    case "this_year":
      return withPrevious(utc(y, 0, 1), today, `${y} so far`);
    case "last_year":
      return withPrevious(utc(y - 1, 0, 1), utc(y - 1, 11, 31), String(y - 1));
    case "last_90_days":
      return withPrevious(new Date(today.getTime() - 89 * DAY_MS), today, "the last 90 days");
    case "last_12_months":
      return withPrevious(utc(y, m - 11, 1), today, "the last 12 months");
  }
}

/** Exact dates from the model; the caller has already validated the format. */
export function customPeriod(from: string, to: string): Period | { error: string } {
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return { error: "Dates must be real YYYY-MM-DD dates." };
  if (end < start) return { error: `The period ends (${to}) before it starts (${from}). Swap the dates.` };
  if (end.getTime() - start.getTime() > 3 * 366 * DAY_MS) return { error: "Choose a period of three years or less." };
  return withPrevious(start, end, `${from} to ${to}`);
}

/** "YYYY-MM" for the month after `month`. */
export function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return iso(utc(y, m, 1)).slice(0, 7);
}
