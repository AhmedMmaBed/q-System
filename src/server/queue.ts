import { and, asc, count, desc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { BranchState, Call, NewTicket, StaffDesk } from '../shared/types.ts';
import { limit, requireRole } from './auth.ts';
import { rows, type Db, type Queryable, type Tx } from './db.ts';
import { Fail, parse } from './errors.ts';
import { notify } from './live.ts';
import { logoUrl } from './branding.ts';
import { branches, companies, services, settings, staffServices, tickets, users } from './schema.ts';
import { isOpen, statusOf, todayIn } from './subscriptions.ts';

const BAD_LINK = 'رابط الفرع غير صحيح. انسخه من لوحة المدير';
const PAUSED = 'الخدمة متوقفة مؤقتاً. راجع الاستقبال';

/** A branch with everything needed to know whether it may work right now. */
export async function openBranch(q: Queryable, where: { id: number } | { key: string }) {
  const [r] = await q.select({ branch: branches, company: companies, graceDays: settings.graceDays })
    .from(branches).innerJoin(companies, eq(companies.id, branches.companyId)).innerJoin(settings, eq(settings.id, 1))
    .where('id' in where ? eq(branches.id, where.id) : eq(branches.key, where.key));
  if (!r) return;
  const status = statusOf(r.company, r.graceDays);
  return { ...r.branch, company: r.company, day: todayIn(r.company.timezone), open: r.branch.active && isOpen(status) };
}
type OpenBranch = NonNullable<Awaited<ReturnType<typeof openBranch>>>;

export async function branchState(db: Db, b: OpenBranch | undefined): Promise<BranchState> {
  if (!b) return { blocked: BAD_LINK };
  const head = { org: b.company.name, branch: b.name, color: b.company.color, logo: logoUrl(b.key, b.company.logoVersion) };
  if (!b.open) return { ...head, blocked: PAUSED };
  const today = and(eq(tickets.branchId, b.id), eq(tickets.day, b.day));
  const [list, staff, waiting, serving] = await Promise.all([
    db.select().from(services).where(and(eq(services.branchId, b.id), services.active)).orderBy(services.prefix),
    db.select({ serviceId: staffServices.serviceId, name: users.name }).from(staffServices).innerJoin(users, eq(users.id, staffServices.staffId))
      .where(and(eq(staffServices.branchId, b.id), users.active)).orderBy(users.counter, users.id),
    db.select({ serviceId: tickets.serviceId, n: count() }).from(tickets).where(and(today, eq(tickets.status, 'waiting'))).groupBy(tickets.serviceId),
    db.select({ serviceId: tickets.serviceId, code: tickets.code, counter: tickets.counter, staff: users.name, calledAt: tickets.calledAt })
      .from(tickets).innerJoin(users, eq(users.id, tickets.staffId)).where(and(today, eq(tickets.status, 'serving'))).orderBy(desc(tickets.calledAt)),
  ]);
  return {
    ...head, print: b.print, timezone: b.company.timezone, day: b.day,
    services: list.map((v) => ({
      id: v.id, name: v.name, prefix: v.prefix,
      waiting: waiting.find((w) => w.serviceId === v.id)?.n ?? 0,
      staff: staff.filter((s) => s.serviceId === v.id).map((s) => s.name),
      serving: serving.filter((s) => s.serviceId === v.id)
        .map((s) => ({ code: s.code, counter: s.counter!, staff: s.staff, calledAt: s.calledAt!.toISOString() })),
    })),
  };
}

async function takeTicket(tx: Tx, key: string, serviceId: number): Promise<NewTicket> {
  const b = await openBranch(tx, { key });
  if (!b) throw new Fail(404, BAD_LINK);
  if (!b.open) throw new Fail(402, PAUSED);
  // The share locks stop a manager from closing the branch or service while a ticket is being issued.
  await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, b.id)).for('share');
  const [v] = await tx.select().from(services).where(and(eq(services.id, serviceId), eq(services.branchId, b.id), services.active)).for('share');
  if (!v) throw new Fail(404, 'الخدمة غير متاحة حالياً');
  const [n] = await rows<{ last: number }>(tx, sql`
    INSERT INTO ticket_counters (branch_id, day, prefix, last) VALUES (${b.id}, ${b.day}, ${v.prefix}, 1)
    ON CONFLICT (branch_id, day, prefix) DO UPDATE SET last = ticket_counters.last + 1 RETURNING last`);
  const [w] = await tx.select({ ahead: count() }).from(tickets)
    .where(and(eq(tickets.branchId, b.id), eq(tickets.day, b.day), eq(tickets.serviceId, v.id), eq(tickets.status, 'waiting')));
  const code = v.prefix + String(n!.last).padStart(3, '0');
  const [t] = await tx.insert(tickets).values({ branchId: b.id, serviceId: v.id, day: b.day, code }).returning({ createdAt: tickets.createdAt });
  await notify(tx, b);
  return { code, prefix: v.prefix, service: v.name, ahead: w!.ahead, createdAt: t!.createdAt.toISOString(), timezone: b.company.timezone };
}

const servingBy = (staffId: number, day: string) => and(eq(tickets.staffId, staffId), eq(tickets.day, day), eq(tickets.status, 'serving'));

async function currentOf(q: Queryable, staffId: number, day: string): Promise<Call | null> {
  const [t] = await q.select({ code: tickets.code, prefix: services.prefix, service: services.name, counter: tickets.counter })
    .from(tickets).innerJoin(services, eq(services.id, tickets.serviceId)).where(servingBy(staffId, day));
  return t ? { ...t, counter: t.counter! } : null;
}
const endCurrent = (tx: Tx, staffId: number, day: string, status: 'done' | 'noshow') =>
  tx.update(tickets).set({ status, endedAt: sql`now()` }).where(servingBy(staffId, day)).returning({ id: tickets.id });

/** Locks the employee's row, so double clicks and manager edits happen one after the other. */
async function atDesk(tx: Tx, staffId: number) {
  const [staff] = await tx.select().from(users).where(and(eq(users.id, staffId), users.active)).for('update');
  const b = staff && (await openBranch(tx, { id: staff.branchId! }));
  if (!staff || !b?.open) throw new Fail(402, 'الفرع أو اشتراك الشركة متوقف. راجع مدير الشركة');
  return { staff, b };
}

async function callNext(tx: Tx, staffId: number) {
  const { staff, b } = await atDesk(tx, staffId);
  // SKIP LOCKED: two employees calling at the same moment get two different customers.
  const [next] = await tx.select({ id: tickets.id }).from(tickets)
    .where(and(eq(tickets.branchId, b.id), eq(tickets.day, b.day), eq(tickets.status, 'waiting'),
      sql`${tickets.serviceId} IN (SELECT service_id FROM staff_services WHERE staff_id = ${staffId})`))
    .orderBy(asc(tickets.id)).limit(1).for('update', { skipLocked: true });
  if (!next) throw new Fail(409, 'لا يوجد أحد في الانتظار');
  await endCurrent(tx, staffId, b.day, 'done');
  await tx.update(tickets).set({ status: 'serving', staffId, counter: staff.counter, calledAt: sql`now()` }).where(eq(tickets.id, next.id));
  const call = (await currentOf(tx, staffId, b.day))!;
  await notify(tx, b, call);
  return call;
}

/** Puts back whoever this employee is serving, at their original place in the queue. */
export const returnToQueue = (tx: Tx, staffId: number) =>
  tx.update(tickets).set({ status: 'waiting', staffId: null, counter: null, calledAt: null }).where(and(eq(tickets.staffId, staffId), eq(tickets.status, 'serving')));

export function queueRoutes(app: FastifyInstance, db: Db) {
  app.post('/api/tickets', async (req) => {
    const b = parse(z.object({ branch: z.string().max(40), serviceId: z.number().int() }), req.body);
    await limit(db, `ticket:${b.branch}:${req.ip}`, 60, 60);
    return db.transaction((tx) => takeTicket(tx, b.branch, b.serviceId));
  });

  app.register(async (r) => {
    r.addHook('preHandler', requireRole(db, 'staff'));

    r.get('/', async (req): Promise<StaffDesk> => {
      const u = req.user;
      const b = await openBranch(db, { id: u.branchId! });
      if (!b?.open) throw new Fail(402, 'الفرع أو اشتراك الشركة متوقف. راجع مدير الشركة');
      const mine = and(eq(staffServices.serviceId, services.id), eq(staffServices.staffId, u.id));
      const [names, current, waiting] = await Promise.all([
        db.select({ name: services.name }).from(services).innerJoin(staffServices, mine).orderBy(services.prefix),
        currentOf(db, u.id, b.day),
        db.select({ code: tickets.code, prefix: services.prefix, service: services.name, createdAt: tickets.createdAt })
          .from(tickets).innerJoin(services, eq(services.id, tickets.serviceId)).innerJoin(staffServices, mine)
          .where(and(eq(tickets.branchId, b.id), eq(tickets.day, b.day), eq(tickets.status, 'waiting'))).orderBy(tickets.id),
      ]);
      return {
        name: u.name, counter: u.counter, branch: b.name, branchKey: b.key, timezone: b.company.timezone, services: names.map((s) => s.name), current,
        waiting: waiting.map((t) => ({ ...t, createdAt: t.createdAt.toISOString() })),
      };
    });

    r.post('/next', (req) => db.transaction((tx) => callNext(tx, req.user.id)));

    r.post('/recall', (req) => db.transaction(async (tx) => {
      const { b } = await atDesk(tx, req.user.id);
      const call = await currentOf(tx, req.user.id, b.day);
      if (!call) throw new Fail(409, 'لا يوجد رقم حالي لإعادة ندائه');
      await notify(tx, b, call);
      return call;
    }));

    for (const status of ['done', 'noshow'] as const) {
      r.post('/' + status, (req) => db.transaction(async (tx) => {
        const { b } = await atDesk(tx, req.user.id);
        if (!(await endCurrent(tx, req.user.id, b.day, status)).length) throw new Fail(409, 'لا يوجد رقم حالي');
        await notify(tx, b);
        return {};
      }));
    }
  }, { prefix: '/api/desk' });
}
