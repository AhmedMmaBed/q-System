import { buildApp } from './app.ts';

const env = process.env;
if (!env.DATABASE_URL) {
  console.error('Set DATABASE_URL, for example postgres://user:password@localhost:5432/queue');
  process.exit(1);
}
const app = await buildApp({
  databaseUrl: env.DATABASE_URL, ownerPassword: env.OWNER_PASSWORD, timezone: env.TIMEZONE || 'Asia/Kuwait',
  poolSize: Number(env.DATABASE_POOL) || 10, trustProxy: Number(env.TRUST_PROXY) || 0, log: true,
});
console.log('Queue system on', await app.listen({ port: Number(env.PORT) || 3000, host: '0.0.0.0' }));
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => app.close().then(() => process.exit(0)));
