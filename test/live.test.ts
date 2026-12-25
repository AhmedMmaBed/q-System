import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { company, login, start } from './helpers.ts';

let apps: FastifyInstance[];
beforeAll(async () => { apps = await start(2); });
afterAll(() => Promise.all(apps.map((a) => a.close())));

/** Collects the events a screen receives. */
async function watch(app: FastifyInstance, key: string) {
  const res = await fetch(`${await app.listen({ port: 0 })}/api/events?b=${key}`);
  const events: { event: string; data: any }[] = [];
  void (async () => {
    let text = '';
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const parts = text.split('\n\n');
      text = parts.pop()!;
      for (const p of parts) {
        const m = /^event: (.*)\ndata: (.*)$/s.exec(p);
        if (m) events.push({ event: m[1]!, data: JSON.parse(m[2]!) });
      }
    }
  })().catch(() => {});
  return events;
}

test('a screen on one server follows what happens on another', async () => {
  const [one, two] = apps as [FastifyInstance, FastifyInstance];
  const owner = await login(one, 'owner', 'owner-pass');
  const c = await company(one, owner, 'live'), other = await company(one, owner, 'other');
  const s = await c.hire('ls', '4', [c.a]);
  const seen = await watch(two, c.key);
  const last = () => seen.filter((e) => e.event === 'state').at(-1)?.data;
  await expect.poll(() => last()?.org).toBe('live');

  await other.take(other.a);
  await c.take(c.a);
  await expect.poll(() => last().services[0].waiting).toBe(1);
  await s.desk('POST', '/api/desk/next');
  await expect.poll(() => last().services[0].serving[0]?.code).toBe('A001');
  expect(seen.filter((e) => e.event === 'call').map((e) => e.data)).toEqual([{ code: 'A001', counter: '4', prefix: 'A', service: 'خدمة A' }]);

  const info = { name: 'live', price: 1, adminName: 'م', username: 'boss-live', timezone: 'Asia/Kuwait' };
  await owner('PUT', '/api/owner/companies/' + c.id, { ...info, active: false });
  await expect.poll(() => last().blocked).toMatch('متوقفة');
  await owner('PUT', '/api/owner/companies/' + c.id, { ...info, active: true });
  await expect.poll(() => last().blocked).toBeUndefined();
});
