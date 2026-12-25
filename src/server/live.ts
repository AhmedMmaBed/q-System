import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';
import pg from 'pg';
import type { Call } from '../shared/types.ts';
import { sessionUser } from './auth.ts';
import type { Db, Queryable } from './db.ts';
import { Fail } from './errors.ts';
import { branchState, openBranch } from './queue.ts';
import { branches, companies } from './schema.ts';
import { todayIn } from './subscriptions.ts';

// Changes travel through PostgreSQL NOTIFY, so any number of servers can run side by side: whichever
// one handles a request, the screens connected to all the others hear about it. A notification sent
// inside a transaction is delivered only when that transaction commits.

type Message = { branch: number; company: number; call?: Call };

export const notify = (q: Queryable, b: { id: number; companyId: number }, call?: Call) =>
  q.execute(sql`SELECT pg_notify('queue', ${JSON.stringify({ branch: b.id, company: b.companyId, call } satisfies Message)})`);

export async function notifyCompany(q: Queryable, companyId: number) {
  for (const b of await q.select({ id: branches.id, companyId: branches.companyId }).from(branches).where(eq(branches.companyId, companyId))) await notify(q, b);
}

type Channel = { screens: Set<ServerResponse>; timezone: string; day: string; busy: boolean; again: boolean };

export class Live {
  #db: Db;
  #url: string;
  #branches = new Map<number, Channel>();
  #companies = new Map<number, Channel>();
  #listener?: pg.Client;
  #timer?: NodeJS.Timeout;
  #closed = false;

  constructor(db: Db, url: string) {
    this.#db = db;
    this.#url = url;
  }

  async start() {
    await this.#listen();
    this.#timer = setInterval(() => this.#tick(), 20_000);
  }

  async close() {
    this.#closed = true;
    clearInterval(this.#timer);
    for (const c of [...this.#branches.values(), ...this.#companies.values()]) for (const s of c.screens) s.end();
    await this.#listener?.end();
  }

  async #listen() {
    const client = new pg.Client({ connectionString: this.#url, keepAlive: true });
    let lost = false;
    const retry = () => {
      if (lost || this.#closed) return;
      lost = true;
      client.end().catch(() => {});
      setTimeout(() => this.#closed || this.#listen().then(() => this.#refreshAll(), () => {}), 1000);
    };
    client.on('error', retry);
    client.on('end', retry);
    client.on('notification', (n) => this.#receive(JSON.parse(n.payload!) as Message));
    try {
      await client.connect();
      await client.query('LISTEN queue');
      this.#listener = client;
    } catch (e) {
      console.error('Live updates lost the database, retrying:', (e as Error).message);
      retry();
    }
  }

  #receive(m: Message) {
    const b = this.#branches.get(m.branch);
    if (b && m.call) send(b, 'call', m.call);
    if (b) void this.#push(m.branch, b);
    const c = this.#companies.get(m.company);
    if (c) send(c, 'state', {});
  }

  /** Sends the branch's current state; requests that arrive meanwhile are merged into one more round. */
  async #push(id: number, c: Channel) {
    if (c.busy) { c.again = true; return; }
    c.busy = true;
    try {
      do {
        c.again = false;
        send(c, 'state', await branchState(this.#db, await openBranch(this.#db, { id })));
      } while (c.again);
    } catch (e) {
      console.error('Could not refresh branch', id, e);
    } finally {
      c.busy = false;
    }
  }

  #refreshAll() {
    for (const [id, c] of this.#branches) void this.#push(id, c);
    for (const c of this.#companies.values()) send(c, 'state', {});
  }

  #tick() {
    for (const [map, isBranch] of [[this.#branches, true], [this.#companies, false]] as const) {
      for (const [id, c] of map) {
        for (const s of c.screens) s.write(': ping\n\n');
        const day = todayIn(c.timezone);
        if (day === c.day) continue;
        c.day = day; // midnight: numbering restarts and subscriptions may lapse
        if (isBranch) void this.#push(id, c);
        else send(c, 'state', {});
      }
    }
  }

  #join(map: Map<number, Channel>, id: number, timezone: string, res: ServerResponse) {
    let c = map.get(id);
    if (!c) map.set(id, (c = { screens: new Set(), timezone, day: todayIn(timezone), busy: false, again: false }));
    c.timezone = timezone;
    c.screens.add(res);
    res.on('close', () => { c.screens.delete(res); if (!c.screens.size && map.get(id) === c) map.delete(id); });
    return c;
  }

  routes(app: FastifyInstance) {
    app.get<{ Querystring: { b?: string } }>('/api/events', async (req, reply) => {
      const key = req.query.b;
      const branch = key ? await openBranch(this.#db, { key }) : undefined;
      const user = key ? undefined : await sessionUser(this.#db, req);
      if (!key && user?.role !== 'admin') throw new Fail(401, 'سجّل الدخول أولاً');
      const [company] = user ? await this.#db.select().from(companies).where(eq(companies.id, user.companyId!)) : [];

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      res.write('retry: 2000\n\n');
      if (branch) await this.#push(branch.id, this.#join(this.#branches, branch.id, branch.company.timezone, res));
      else if (company) { this.#join(this.#companies, company.id, company.timezone, res); write(res, 'state', {}); }
      else write(res, 'state', await branchState(this.#db, undefined));
    });
  }
}

const write = (res: ServerResponse, event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const send = (c: Channel, event: string, data: unknown) => { for (const s of c.screens) write(s, event, data); };
