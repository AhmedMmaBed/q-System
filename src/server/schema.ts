import { sql } from 'drizzle-orm';
import { bigint, boolean, check, customType, date, foreignKey, index, integer, pgTable, primaryKey, text, timestamp, unique, uniqueIndex } from 'drizzle-orm/pg-core';

// Tenancy is enforced by the database as well as the code: the composite foreign keys below make it
// impossible to link a service, employee or ticket to a branch of another company.

const id = () => integer().primaryKey().generatedAlwaysAsIdentity();
const at = (name: string) => timestamp(name, { withTimezone: true });

/** One row of platform-wide settings. */
export const settings = pgTable('settings', {
  id: integer().primaryKey().default(1),
  currency: text().notNull().default('د.ك'),
  graceDays: integer('grace_days').notNull().default(3),
}, (t) => [check('settings_single_row', sql`${t.id} = 1`)]);

export const companies = pgTable('companies', {
  id: id(),
  name: text().notNull(),
  phone: text().notNull().default(''),
  /** Monthly price in thousandths of the currency unit. */
  price: bigint({ mode: 'number' }).notNull().default(0),
  /** Last day covered by the subscription or trial, inclusive. */
  paidUntil: date('paid_until', { mode: 'string' }).notNull(),
  timezone: text().notNull(),
  active: boolean().notNull().default(true),
  /** Background of the public screens, #rrggbb. Null means the standard colour. */
  color: text(),
  /** Changes with every new logo, so browsers can cache each one forever. Null means no logo. */
  logoVersion: text('logo_version'),
  createdAt: at('created_at').notNull().defaultNow(),
});

const bytes = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
/** Kept apart from companies so that everyday queries never load the images. */
export const companyLogos = pgTable('company_logos', {
  companyId: integer('company_id').primaryKey().references(() => companies.id),
  type: text().notNull(),
  data: bytes().notNull(),
});

export const payments = pgTable('payments', {
  id: id(),
  companyId: integer('company_id').notNull().references(() => companies.id),
  amount: bigint({ mode: 'number' }).notNull(),
  months: integer().notNull(),
  method: text().notNull(),
  note: text().notNull().default(''),
  fromDay: date('from_day', { mode: 'string' }).notNull(),
  toDay: date('to_day', { mode: 'string' }).notNull(),
  /** The company's paid_until before this payment, restored when it is voided. */
  prevUntil: date('prev_until', { mode: 'string' }).notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
  voidedAt: at('voided_at'),
}, (t) => [index().on(t.companyId, t.id), index().on(t.createdAt), check('payments_amount_positive', sql`${t.amount} > 0`)]);

export const branches = pgTable('branches', {
  id: id(),
  companyId: integer('company_id').notNull().references(() => companies.id),
  name: text().notNull(),
  /** Random public key used in the kiosk and display links. */
  key: text().notNull().unique(),
  print: boolean().notNull().default(true),
  active: boolean().notNull().default(true),
}, (t) => [unique().on(t.id, t.companyId), index().on(t.companyId)]);

export const services = pgTable('services', {
  id: id(),
  branchId: integer('branch_id').notNull().references(() => branches.id),
  name: text().notNull(),
  prefix: text().notNull(),
  active: boolean().notNull().default(true),
}, (t) => [unique('services_branch_prefix').on(t.branchId, t.prefix), unique().on(t.id, t.branchId)]);

export const users = pgTable('users', {
  id: id(),
  role: text({ enum: ['owner', 'admin', 'staff'] }).notNull(),
  companyId: integer('company_id').references(() => companies.id),
  branchId: integer('branch_id'),
  name: text().notNull(),
  username: text().notNull().unique('users_username'),
  passwordHash: text('password_hash').notNull(),
  counter: text().notNull().default(''),
  active: boolean().notNull().default(true),
}, (t) => [
  unique().on(t.id, t.branchId),
  index().on(t.companyId),
  foreignKey({ columns: [t.branchId, t.companyId], foreignColumns: [branches.id, branches.companyId] }),
  check('users_scope', sql`(${t.role} = 'owner' AND ${t.companyId} IS NULL AND ${t.branchId} IS NULL)
    OR (${t.role} = 'admin' AND ${t.companyId} IS NOT NULL AND ${t.branchId} IS NULL)
    OR (${t.role} = 'staff' AND ${t.companyId} IS NOT NULL AND ${t.branchId} IS NOT NULL)`),
]);

export const staffServices = pgTable('staff_services', {
  staffId: integer('staff_id').notNull(),
  serviceId: integer('service_id').notNull(),
  branchId: integer('branch_id').notNull(),
}, (t) => [
  primaryKey({ columns: [t.staffId, t.serviceId] }),
  index().on(t.serviceId),
  foreignKey({ columns: [t.staffId, t.branchId], foreignColumns: [users.id, users.branchId] }),
  foreignKey({ columns: [t.serviceId, t.branchId], foreignColumns: [services.id, services.branchId] }),
]);

/** Last number given out per branch, day and prefix. */
export const ticketCounters = pgTable('ticket_counters', {
  branchId: integer('branch_id').notNull().references(() => branches.id),
  day: date({ mode: 'string' }).notNull(),
  prefix: text().notNull(),
  last: integer().notNull(),
}, (t) => [primaryKey({ columns: [t.branchId, t.day, t.prefix] })]);

export const tickets = pgTable('tickets', {
  id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  branchId: integer('branch_id').notNull(),
  serviceId: integer('service_id').notNull(),
  /** Calendar day in the company's own time zone. */
  day: date({ mode: 'string' }).notNull(),
  code: text().notNull(),
  status: text({ enum: ['waiting', 'serving', 'done', 'noshow'] }).notNull().default('waiting'),
  staffId: integer('staff_id').references(() => users.id),
  counter: text(),
  createdAt: at('created_at').notNull().defaultNow(),
  calledAt: at('called_at'),
  endedAt: at('ended_at'),
}, (t) => [
  unique().on(t.branchId, t.day, t.code),
  index('tickets_queue').on(t.branchId, t.day, t.status, t.serviceId, t.id),
  uniqueIndex('tickets_one_per_staff').on(t.staffId, t.day).where(sql`${t.status} = 'serving'`),
  foreignKey({ columns: [t.serviceId, t.branchId], foreignColumns: [services.id, services.branchId] }),
]);

export const sessions = pgTable('sessions', {
  /** SHA-256 of the cookie value, so a leaked table cannot be used to sign in. */
  tokenHash: text('token_hash').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: at('expires_at').notNull(),
}, (t) => [index().on(t.userId)]);

export const rateLimits = pgTable('rate_limits', {
  key: text().primaryKey(),
  count: integer().notNull(),
  resetsAt: at('resets_at').notNull(),
});
