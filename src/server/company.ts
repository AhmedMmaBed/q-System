import { and, asc, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { AdminBranch, AdminData, Payment } from '../shared/types.ts';
import { logoUrl } from './branding.ts';
import { hashPassword, requireRole, signOut, type User } from './auth.ts';
import { brokenUnique, rows, type Db, type Queryable, type Tx } from './db.ts';
import { Fail, integer, line, maybePassword, newPassword, parse, username } from './errors.ts';
import { notify } from './live.ts';
import { returnToQueue } from './queue.ts';
import { branches, companies, payments, services, settings, staffServices, tickets, users } from './schema.ts';
import { daysBetween, statusOf, todayIn } from './subscriptions.ts';

const flag = z.boolean().default(true);
const branchBody = z.object({ name: line('اسم الفرع'), print: flag, active: flag });
const prefix = z.string({ error: 'اكتب رمز الخدمة' }).trim().toUpperCase().regex(/^[A-Z]$/, 'رمز الخدمة حرف إنجليزي واحد من A إلى Z');
const serviceBody = z.object({ name: line('اسم الخدمة'), prefix, active: flag });
const staffBody = z.object({
  branchId: integer('الفرع', 1, 2 ** 31 - 1), name: line('اسم الموظف'), username, counter: line('رقم الشباك', 10), active: flag,
  password: maybePassword, services: z.array(z.number().int()).transform((a) => [...new Set(a)]),
}).refine((b) => !b.active || b.services.length, 'اختر خدمة واحدة على الأقل للموظف');
const params = z.object({ id: integer('الرقم', 1, 2 ** 31 - 1) });

export async function friendly<T>(work: Promise<T>): Promise<T> {
  try { return await work; } catch (e) {
    const broken = brokenUnique(e);
    if (broken === 'users_username') throw new Fail(409, 'اسم الدخول مستخدم. اختر اسماً آخر');
    if (broken === 'services_branch_prefix') throw new Fail(409, 'هذا الرمز مستخدم لخدمة أخرى');
    throw e;
  }
}
export const newBranch = (q: Queryable, companyId: number, name: string) =>
  q.insert(branches).values({ companyId, name, key: crypto.randomBytes(9).toString('base64url') }).returning({ id: branches.id, companyId: branches.companyId });

export const paymentJson = (p: typeof payments.$inferSelect): Payment => ({
  id: p.id, amount: p.amount, months: p.months, method: p.method, note: p.note, fromDay: p.fromDay, toDay: p.toDay, createdAt: p.createdAt.toISOString(),
});

// Every row an admin touches is loaded through these, filtered by the admin's own company and locked.
async function ownBranch(tx: Tx, user: User, id: number) {
  const [b] = await tx.select().from(branches).where(and(eq(branches.id, id), eq(branches.companyId, user.companyId!))).for('update');
  if (!b) throw new Fail(404, 'الفرع غير موجود');
  return b;
}
async function ownStaff(tx: Tx, user: User, id: number) {
  const [s] = await tx.select().from(users).where(and(eq(users.id, id), eq(users.companyId, user.companyId!), eq(users.role, 'staff'))).for('update');
  if (!s) throw new Fail(404, 'الموظف غير موجود');
  return s;
}
async function hasCustomers(tx: Tx, user: User, where: ReturnType<typeof eq>) {
  const [c] = await tx.select({ timezone: companies.timezone }).from(companies).where(eq(companies.id, user.companyId!));
  const [t] = await tx.select({ id: tickets.id }).from(tickets)
    .where(and(where, eq(tickets.day, todayIn(c!.timezone)), inArray(tickets.status, ['waiting', 'serving']))).limit(1);
  return !!t;
}

async function saveStaff(tx: Tx, user: User, id: number | null, b: z.output<typeof staffBody>, passwordHash?: string) {
  // Lock order is always employee, then branch, as in the queue.
  const old = id === null ? null : await ownStaff(tx, user, id);
  const branch = await ownBranch(tx, user, b.branchId);
  const found = b.services.length ? await tx.select({ id: services.id }).from(services).where(and(inArray(services.id, b.services), eq(services.branchId, branch.id))) : [];
  if (found.length !== b.services.length) throw new Fail(400, 'اختر خدمات من نفس الفرع');
  const values = { branchId: branch.id, name: b.name, username: b.username, counter: b.counter, active: b.active, ...(passwordHash && { passwordHash }) };
  let staffId = old?.id;
  if (old) {
    await tx.delete(staffServices).where(eq(staffServices.staffId, old.id));
    if (!b.active || old.branchId !== branch.id) await returnToQueue(tx, old.id);
    await tx.update(users).set(values).where(eq(users.id, old.id));
    if (passwordHash || !b.active) await signOut(tx, old.id);
  } else {
    const [s] = await tx.insert(users).values({ ...values, role: 'staff', companyId: user.companyId, passwordHash: passwordHash! }).returning({ id: users.id });
    staffId = s!.id;
  }
  if (b.services.length) await tx.insert(staffServices).values(b.services.map((serviceId) => ({ staffId: staffId!, serviceId, branchId: branch.id })));
  await notify(tx, branch);
  if (old && old.branchId !== branch.id) await notify(tx, { id: old.branchId!, companyId: branch.companyId });
}

async function adminData(db: Db, companyId: number): Promise<AdminData> {
  const [[c], [set]] = await Promise.all([db.select().from(companies).where(eq(companies.id, companyId)), db.select().from(settings)]);
  const day = todayIn(c!.timezone);
  const inCompany = sql`t.day = ${day} AND t.branch_id IN (SELECT id FROM branches WHERE company_id = ${companyId})`;
  const [list, svc, staff, links, paid, byBranch, byService, served] = await Promise.all([
    db.select().from(branches).where(eq(branches.companyId, companyId)).orderBy(desc(branches.active), asc(branches.id)),
    db.select({ s: services }).from(services).innerJoin(branches, eq(branches.id, services.branchId)).where(eq(branches.companyId, companyId)).orderBy(services.prefix),
    db.select().from(users).where(and(eq(users.companyId, companyId), eq(users.role, 'staff'))).orderBy(desc(users.active), asc(users.name)),
    db.select({ staffId: staffServices.staffId, serviceId: staffServices.serviceId }).from(staffServices).innerJoin(branches, eq(branches.id, staffServices.branchId)).where(eq(branches.companyId, companyId)),
    db.select().from(payments).where(and(eq(payments.companyId, companyId), isNull(payments.voidedAt))).orderBy(desc(payments.id)).limit(60),
    rows<AdminBranch['today'] & { id: number }>(db, sql`SELECT t.branch_id id, count(*)::int total, count(*) FILTER (WHERE status = 'waiting')::int waiting,
      count(*) FILTER (WHERE status = 'done')::int done, count(*) FILTER (WHERE status = 'noshow')::int noshow,
      round(extract(epoch FROM avg(called_at - created_at)) / 60)::int wait FROM tickets t WHERE ${inCompany} GROUP BY 1`),
    rows<{ id: number; waiting: number; serving: string[] }>(db, sql`SELECT t.service_id id, count(*) FILTER (WHERE status = 'waiting')::int waiting,
      coalesce(array_agg(code ORDER BY called_at) FILTER (WHERE status = 'serving'), '{}') serving FROM tickets t WHERE ${inCompany} GROUP BY 1`),
    db.select({ id: tickets.staffId, n: count() }).from(tickets).innerJoin(branches, eq(branches.id, tickets.branchId))
      .where(and(eq(branches.companyId, companyId), eq(tickets.day, day), eq(tickets.status, 'done'))).groupBy(tickets.staffId),
  ]);
  return {
    company: { name: c!.name, color: c!.color, logo: list[0] ? logoUrl(list[0].key, c!.logoVersion) : null, price: c!.price, paidUntil: c!.paidUntil, daysLeft: daysBetween(day, c!.paidUntil), status: statusOf(c!, set!.graceDays), payments: paid.map(paymentJson) },
    currency: set!.currency,
    branches: list.map((b) => {
      const { total = 0, waiting = 0, done = 0, noshow = 0, wait = null } = byBranch.find((x) => x.id === b.id) ?? {};
      return {
        id: b.id, name: b.name, key: b.key, print: b.print, active: b.active, today: { total, waiting, done, noshow, wait },
        services: svc.filter(({ s }) => s.branchId === b.id).map(({ s }) => {
          const n = byService.find((x) => x.id === s.id);
          return { id: s.id, name: s.name, prefix: s.prefix, active: s.active, waiting: n?.waiting ?? 0, serving: n?.serving ?? [] };
        }),
      };
    }),
    staff: staff.map((s) => ({
      id: s.id, branchId: s.branchId!, name: s.name, username: s.username, counter: s.counter, active: s.active,
      services: links.filter((l) => l.staffId === s.id).map((l) => l.serviceId), served: served.find((x) => x.id === s.id)?.n ?? 0,
    })),
  };
}

export function companyRoutes(app: FastifyInstance, db: Db) {
  app.register(async (r) => {
    r.addHook('preHandler', requireRole(db, 'admin'));
    r.get('/', (req) => adminData(db, req.user.companyId!));

    r.post('/branches', async (req) => {
      const b = parse(branchBody, req.body);
      return db.transaction(async (tx) => {
        const [row] = await newBranch(tx, req.user.companyId!, b.name);
        await notify(tx, row!);
        return { id: row!.id };
      });
    });
    r.put('/branches/:id', async (req) => {
      const { id } = parse(params, req.params), b = parse(branchBody, req.body);
      await db.transaction(async (tx) => {
        const old = await ownBranch(tx, req.user, id);
        if (!b.active && (await hasCustomers(tx, req.user, eq(tickets.branchId, id)))) throw new Fail(409, 'لا يمكن إيقاف الفرع وفيه عملاء الآن. أنهِ الدور أولاً');
        await tx.update(branches).set(b).where(eq(branches.id, id));
        await notify(tx, old);
      });
      return {};
    });

    r.post('/services', async (req) => {
      const b = parse(serviceBody.extend({ branchId: integer('الفرع', 1, 2 ** 31 - 1) }), req.body);
      await friendly(db.transaction(async (tx) => {
        const branch = await ownBranch(tx, req.user, b.branchId);
        await tx.insert(services).values({ branchId: branch.id, name: b.name, prefix: b.prefix });
        await notify(tx, branch);
      }));
      return {};
    });
    r.put('/services/:id', async (req) => {
      const { id } = parse(params, req.params), b = parse(serviceBody, req.body);
      await friendly(db.transaction(async (tx) => {
        const [v] = await tx.select({ branchId: services.branchId }).from(services).where(eq(services.id, id));
        const branch = v && (await ownBranch(tx, req.user, v.branchId).catch(() => null));
        if (!branch) throw new Fail(404, 'الخدمة غير موجودة');
        await tx.select({ id: services.id }).from(services).where(eq(services.id, id)).for('update');
        if (!b.active && (await hasCustomers(tx, req.user, eq(tickets.serviceId, id)))) throw new Fail(409, 'لا يمكن إيقاف الخدمة وفيها عملاء الآن. أنهِ الدور أولاً');
        await tx.update(services).set(b).where(eq(services.id, id));
        await notify(tx, branch);
      }));
      return {};
    });

    r.post('/staff', async (req) => {
      const b = parse(staffBody, req.body), hash = await hashPassword(parse(newPassword, b.password));
      await friendly(db.transaction((tx) => saveStaff(tx, req.user, null, b, hash)));
      return {};
    });
    r.put('/staff/:id', async (req) => {
      const { id } = parse(params, req.params), b = parse(staffBody, req.body);
      const hash = b.password ? await hashPassword(b.password) : undefined;
      await friendly(db.transaction((tx) => saveStaff(tx, req.user, id, b, hash)));
      return {};
    });
  }, { prefix: '/api/admin' });
}
