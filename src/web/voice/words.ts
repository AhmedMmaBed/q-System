import type { Call } from '../../shared/types.ts';

/** The recorded clips for a number, in the order Arabic says them. Clips starting with "w" begin with "and" (و). */
function number(digits: string): string[] {
  const n = Number(digits);
  if (n === 0 || n > 999) return [...digits];
  const out: string[] = [];
  const add = (v: number) => { if (v) out.push((out.length ? 'w' : '') + v); };
  add(n - (n % 100));
  const rest = n % 100;
  if (rest < 20) add(rest);
  else { add(rest % 10); add(rest - (rest % 10)); }
  return out;
}

/** Clips for text made of A-Z and digits, such as "B12"; undefined when it holds anything else. */
function spell(text: string) {
  const plain = text.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660)).toUpperCase();
  if (!/^[A-Z\d\s-]*[A-Z\d][A-Z\d\s-]*$/.test(plain)) return;
  return plain.match(/[A-Z]|\d+/g)!.flatMap((p) => (/\d/.test(p) ? number(p) : [p]));
}

/** The two halves of an announcement. A counter with a written name is only shown on the screen. */
export function sentence(call: Pick<Call, 'code' | 'counter'>): string[][] {
  const counter = spell(call.counter);
  return [['customer', ...(spell(call.code) ?? [])], ...(counter ? [['counter', ...counter]] : [])];
}
