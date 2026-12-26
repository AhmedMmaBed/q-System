import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { sentence } from '../src/web/voice/words.ts';

const clips = JSON.parse(readFileSync('src/web/voice/ar.json', 'utf8')) as Record<string, [number, number]>;
const say = (code: string, counter: string) => sentence({ code, counter }).map((p) => p.join(' ')).join(' / ');

test('numbers are read the way Arabic says them', () => {
  expect(say('A001', '1')).toBe('customer A 1 / counter 1');
  expect(say('B012', '20')).toBe('customer B 12 / counter 20');
  expect(say('C025', '٣')).toBe('customer C 5 w20 / counter 3');
  expect(say('Z100', 'A2')).toBe('customer Z 100 / counter A 2');
  expect(say('A307', '115')).toBe('customer A 300 w7 / counter 100 w15');
  expect(say('A999', '40')).toBe('customer A 900 w9 w90 / counter 40');
  expect(say('A1204', '0')).toBe('customer A 1 2 0 4 / counter 0');
  expect(say('A002', 'الاستقبال')).toBe('customer A 2');
});

test('every clip that a sentence can need was recorded', () => {
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') expect(clips).toHaveProperty(letter);
  for (let n = 0; n <= 1000; n++) for (const c of sentence({ code: 'A' + n, counter: String(n) }).flat()) expect(clips, c).toHaveProperty(c);
});
