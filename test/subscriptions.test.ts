import { expect, test } from 'vitest';
import { addDays, addMonths, nextPeriod, todayIn } from '../src/server/subscriptions.ts';

test('months end on real days', () => {
  expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
  expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
  expect(addMonths('2026-12-15', 2)).toBe('2027-02-15');
});
test('a new period follows the current one, or starts today after a lapse', () => {
  const c = { active: true, timezone: 'Asia/Kuwait' }, today = todayIn('Asia/Kuwait');
  expect(nextPeriod({ ...c, paidUntil: addDays(today, 5) }, 1).from).toBe(addDays(today, 6));
  expect(nextPeriod({ ...c, paidUntil: addDays(today, -5) }, 1).from).toBe(today);
});
