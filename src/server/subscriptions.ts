import type { CompanyStatus } from '../shared/types.ts';

export const todayIn = (timezone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format();
export const addDays = (day: string, n: number) => new Date(Date.parse(day) + n * 864e5).toISOString().slice(0, 10);
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 864e5);
export function addMonths(day: string, n: number) {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
}

type Company = { active: boolean; paidUntil: string; timezone: string };

/** active -> grace (lapsed, still working) -> expired. "stopped" is the owner's own switch. */
export function statusOf(c: Company, graceDays: number): CompanyStatus {
  const today = todayIn(c.timezone);
  if (!c.active) return 'stopped';
  if (c.paidUntil >= today) return 'active';
  return addDays(c.paidUntil, graceDays) >= today ? 'grace' : 'expired';
}
export const isOpen = (s: CompanyStatus) => s === 'active' || s === 'grace';

/** The period a new payment covers: straight after the current one, or from today if that has lapsed. */
export function nextPeriod(c: Company, months: number) {
  const today = todayIn(c.timezone);
  const from = c.paidUntil >= today ? addDays(c.paidUntil, 1) : today;
  return { from, to: addDays(addMonths(from, months), -1) };
}
