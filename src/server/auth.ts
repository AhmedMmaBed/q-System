import { and, eq, gt, ne, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Role } from '../shared/types.ts';
import { rows, type Db, type Queryable } from './db.ts';
import { Fail, newPassword, parse } from './errors.ts';
import { rateLimits, sessions, users } from './schema.ts';

export type User = typeof users.$inferSelect;
declare module 'fastify' {
  interface FastifyRequest { user: User }
}

const scrypt = promisify<string, Buffer, number, Buffer>(crypto.scrypt);
const SESSION_HOURS = 12;

export async function hashPassword(password: string) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}
async function verifyPassword(password: string, stored: string) {
  const [salt, key] = stored.split(':').map((x) => Buffer.from(x, 'hex')) as [Buffer, Buffer];
  return crypto.timingSafeEqual(await scrypt(password, salt, 32), key);
}
const DUMMY = await hashPassword(crypto.randomUUID()); // unknown usernames take as long as known ones
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export async function limit(db: Db, key: string, max: number, seconds: number) {
  const [r] = await rows<{ count: number }>(db, sql`
    INSERT INTO rate_limits (key, count, resets_at) VALUES (${key}, 1, now() + make_interval(secs => ${seconds}))
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN rate_limits.resets_at < now() THEN 1 ELSE rate_limits.count + 1 END,
      resets_at = CASE WHEN rate_limits.resets_at < now() THEN excluded.resets_at ELSE rate_limits.resets_at END
    RETURNING count`);
  if (r!.count > max) throw new Fail(429, 'محاولات كثيرة. انتظر قليلاً ثم حاول مرة أخرى');
}

export const signOut = (q: Queryable, userId: number) => q.delete(sessions).where(eq(sessions.userId, userId));

export async function sessionUser(db: Db, req: FastifyRequest): Promise<User | undefined> {
  const sid = req.cookies.sid;
  if (!sid) return;
  const [r] = await db.select({ user: users }).from(sessions).innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, sha(sid)), gt(sessions.expiresAt, sql`now()`), users.active));
  return r?.user;
}

/** preHandler that loads the signed-in user and checks the role. */
export const requireRole = (db: Db, role?: Role) => async (req: FastifyRequest) => {
  const user = await sessionUser(db, req);
  if (!user) throw new Fail(401, 'سجّل الدخول أولاً');
  if (role && user.role !== role) throw new Fail(403, 'هذا الحساب ليس له صلاحية لهذه الصفحة');
  req.user = user;
};

export async function purgeExpired(db: Db) {
  await db.delete(sessions).where(sql`${sessions.expiresAt} < now()`);
  await db.delete(rateLimits).where(sql`${rateLimits.resetsAt} < now()`);
}

const cookie = (req: FastifyRequest) => ({ httpOnly: true, sameSite: 'strict', path: '/', secure: req.protocol === 'https' }) as const;

export function authRoutes(app: FastifyInstance, db: Db) {
  app.post('/api/login', async (req, reply) => {
    const b = parse(z.object({ username: z.string().trim().toLowerCase().max(40), password: z.string().max(200) }), req.body);
    const key = 'login:' + b.username;
    await limit(db, key, 10, 300);
    const [user] = await db.select().from(users).where(and(eq(users.username, b.username), users.active));
    const ok = await verifyPassword(b.password, user?.passwordHash ?? DUMMY);
    if (!user || !ok) throw new Fail(401, 'اسم الدخول أو كلمة المرور غير صحيحة');
    await db.delete(rateLimits).where(eq(rateLimits.key, key));
    const token = crypto.randomBytes(32).toString('base64url');
    await db.insert(sessions).values({ tokenHash: sha(token), userId: user.id, expiresAt: new Date(Date.now() + SESSION_HOURS * 3600e3) });
    reply.setCookie('sid', token, { ...cookie(req), maxAge: SESSION_HOURS * 3600 });
    return { role: user.role };
  });

  app.post('/api/logout', async (req, reply) => {
    if (req.cookies.sid) await db.delete(sessions).where(eq(sessions.tokenHash, sha(req.cookies.sid)));
    reply.clearCookie('sid', cookie(req));
    return {};
  });

  app.get('/api/session', { preHandler: requireRole(db) }, async (req) => ({ role: req.user.role }));

  app.put('/api/password', { preHandler: requireRole(db) }, async (req) => {
    const b = parse(z.object({ current: z.string().max(200), password: newPassword }), req.body);
    await limit(db, 'password:' + req.user.id, 10, 300);
    if (!(await verifyPassword(b.current, req.user.passwordHash))) throw new Fail(400, 'كلمة المرور الحالية غير صحيحة');
    await db.update(users).set({ passwordHash: await hashPassword(b.password) }).where(eq(users.id, req.user.id));
    await db.delete(sessions).where(and(eq(sessions.userId, req.user.id), ne(sessions.tokenHash, sha(req.cookies.sid!))));
    return {};
  });
}
