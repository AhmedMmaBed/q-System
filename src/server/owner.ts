import { and, asc, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PAYMENT_METHODS, TIMEZONES, type OwnerData } from '../shared/types.ts';
import { hashPassword, requireRole, signOut } from './auth.ts';
import { friendly, newBranch, paymentJson } from './company.ts';
import { rows, type Db, type Tx } from './db.ts';
import { Fail, integer, line, maybePassword, money, newPassword, optionalLine, parse, username } from './errors.ts';
import { notifyCompany } from './live.ts';
import { companies, payments, settings, users } from './schema.ts';
import { addDays, nextPeriod, statusOf, todayIn } from './subscriptions.ts';

const companyBody = z.object({
  name: line('اسم الشركة'), phone: optionalLine(30), price: money('الاشتراك الشهري', 0), adminName: line('اسم المدير'), username,
  timezone: z.enum(Object.keys(TIMEZONES) as [keyof typeof TIMEZONES], { error: 'اختر الدولة' }),
});
const createBody = companyBody.extend({ branch: line('اسم الفرع الأول'), trial: integer('أيام التجربة', 0, 365), password: newPassword });
const updateBody = companyBody.extend({ active: z.boolean().default(true), password: maybePassword });
const paymentBody = z.object({
  amount: money('المبلغ', 1), months: integer('عدد الشهور', 1, 36), note: optionalLine(200), method: z.enum(PAYMENT_METHODS, { error: 'اختر طريقة الدفع' }),
});
const settingsBody = z.object({ currency: line('العملة', 10), graceDays: integer('أيام السماح', 0, 60) });
const params = z.object({ id: integer('الرقم', 1, 2 ** 31 - 1) });

async function lockCompany(tx: Tx, id: number) {
  const [c] = await tx.select().from(companies).where(eq(companies.id, id)).for('update');
  if (!c) throw new Fail(404, 'الشركة غير موجودة');
  return c;
}

async function ownerData(db: Db, timezone: string): Promise<OwnerData> {
  const [[set], list, counts, paid, [sum]] = await Promise.all([
    db.select().from(settings),
    db.select({ c: companies, adminName: users.name, username: users.username }).from(companies)
      .innerJoin(users, and(eq(users.companyId, companies.id), eq(users.role, 'admin'))).orderBy(asc(companies.paidUntil), asc(companies.id)),
    rows<{ id: number; branches: number; staff: number; tickets: number }>(db, sql`SELECT c.id,
      (SELECT count(*) FROM branches b WHERE b.company_id = c.id AND b.active)::int branches,
      (SELECT count(*) FROM users u WHERE u.company_id = c.id AND u.role = 'staff' AND u.active)::int staff,
      (SELECT count(*) FROM tickets t JOIN branches b ON b.id = t.branch_id WHERE b.company_id = c.id AND t.day = (now() AT TIME ZONE c.timezone)::date)::int tickets
      FROM companies c`),
    db.select({ p: payments, company: companies.name, latest: sql<boolean>`${payments.id} = (SELECT max(x.id) FROM payments x WHERE x.company_id = ${payments.companyId} AND x.voided_at IS NULL)` })
      .from(payments).innerJoin(companies, eq(companies.id, payments.companyId)).orderBy(desc(payments.id)).limit(300),
    rows<{ total: string }>(db, sql`SELECT coalesce(sum(amount), 0) total FROM payments
      WHERE voided_at IS NULL AND created_at >= date_trunc('month', now() AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone}`),
  ]);
  return {
    currency: set!.currency, graceDays: set!.graceDays, collected: Number(sum!.total),
    companies: list.map(({ c, adminName, username }) => {
      const { branches = 0, staff = 0, tickets = 0 } = counts.find((x) => x.id === c.id) ?? {};
      return { id: c.id, name: c.name, phone: c.phone, price: c.price, paidUntil: c.paidUntil, timezone: c.timezone, active: c.active, status: statusOf(c, set!.graceDays), adminName, username, branches, staff, tickets };
    }),
    payments: paid.map(({ p, company, latest }) => ({ ...paymentJson(p), company, voided: !!p.voidedAt, latest: !!latest })),
  };
}

export function ownerRoutes(app: FastifyInstance, db: Db, timezone: string) {
  app.register(async (r) => {
    r.addHook('preHandler', requireRole(db, 'owner'));
    r.get('/', () => ownerData(db, timezone));

    r.post('/companies', async (req) => {
      const b = parse(createBody, req.body), passwordHash = await hashPassword(b.password);
      return friendly(db.transaction(async (tx) => {
        const [c] = await tx.insert(companies).values({ name: b.name, phone: b.phone, price: b.price, timezone: b.timezone, paidUntil: addDays(todayIn(b.timezone), b.trial - 1) }).returning({ id: companies.id });
        await tx.insert(users).values({ role: 'admin', companyId: c!.id, name: b.adminName, username: b.username, passwordHash });
        await newBranch(tx, c!.id, b.branch);
        return { id: c!.id };
      }));
    });
    r.put('/companies/:id', async (req) => {
      const { id } = parse(params, req.params), b = parse(updateBody, req.body);
      const passwordHash = b.password && (await hashPassword(b.password));
      await friendly(db.transaction(async (tx) => {
        await lockCompany(tx, id);
        await tx.update(companies).set({ name: b.name, phone: b.phone, price: b.price, timezone: b.timezone, active: b.active }).where(eq(companies.id, id));
        const [admin] = await tx.update(users).set({ name: b.adminName, username: b.username, ...(passwordHash && { passwordHash }) })
          .where(and(eq(users.companyId, id), eq(users.role, 'admin'))).returning({ id: users.id });
        if (passwordHash) await signOut(tx, admin!.id);
        await notifyCompany(tx, id);
      }));
      return {};
    });

    r.post('/companies/:id/payments', async (req) => {
      const { id } = parse(params, req.params), b = parse(paymentBody, req.body);
      return db.transaction(async (tx) => {
        const c = await lockCompany(tx, id);
        const { from, to } = nextPeriod(c, b.months);
        await tx.insert(payments).values({ companyId: id, ...b, fromDay: from, toDay: to, prevUntil: c.paidUntil });
        await tx.update(companies).set({ paidUntil: to }).where(eq(companies.id, id));
        await notifyCompany(tx, id);
        return { paidUntil: to };
      });
    });
    r.post('/payments/:id/void', async (req) => {
      const { id } = parse(params, req.params);
      await db.transaction(async (tx) => {
        const [found] = await tx.select({ companyId: payments.companyId }).from(payments).where(eq(payments.id, id));
        if (!found) throw new Fail(404, 'الدفعة غير موجودة');
        await lockCompany(tx, found.companyId);
        const [p] = await tx.select().from(payments).where(and(eq(payments.id, id), isNull(payments.voidedAt)));
        if (!p) throw new Fail(409, 'الدفعة ملغاة من قبل');
        const [later] = await tx.select({ id: payments.id }).from(payments).where(and(eq(payments.companyId, p.companyId), isNull(payments.voidedAt), gt(payments.id, id))).limit(1);
        if (later) throw new Fail(409, 'ألغِ آخر دفعة للشركة أولاً');
        await tx.update(payments).set({ voidedAt: sql`now()` }).where(eq(payments.id, id));
        await tx.update(companies).set({ paidUntil: p.prevUntil }).where(eq(companies.id, p.companyId));
        await notifyCompany(tx, p.companyId);
      });
      return {};
    });

    r.put('/settings', async (req) => {
      const b = parse(settingsBody, req.body);
      await db.transaction(async (tx) => {
        await tx.update(settings).set(b);
        for (const c of await tx.select({ id: companies.id }).from(companies)) await notifyCompany(tx, c.id);
      });
      return {};
    });
  }, { prefix: '/api/owner' });
}
