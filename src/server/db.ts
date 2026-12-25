import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import path from 'node:path';
import pg from 'pg';
import * as schema from './schema.ts';

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Queryable = Db | Tx;

export function connect(url: string, max = 10) {
  const pool = new pg.Pool({ connectionString: url, max });
  pool.on('error', (e) => console.error('Idle database connection failed:', e.message));
  return { pool, db: drizzle(pool, { schema }) as Db };
}

/** Applies pending migrations, then runs `setup`. A lock makes this safe when several servers start together. */
export async function prepare(url: string, setup: (db: Db) => Promise<void>) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock(726354)');
    const db = drizzle(client, { schema }) as unknown as Db;
    await migrate(db, { migrationsFolder: path.join(import.meta.dirname, '../../migrations') });
    await setup(db);
  } finally {
    await client.end(); // also releases the lock
  }
}

export async function rows<T>(q: Queryable, query: ReturnType<typeof sql>) {
  return (await q.execute(query)).rows as T[];
}

/** The name of the unique constraint an error broke, if that is what it is. */
export function brokenUnique(e: unknown): string | undefined {
  const cause = (e as { cause?: unknown }).cause ?? e;
  const { code, constraint } = cause as { code?: string; constraint?: string };
  return code === '23505' ? constraint : undefined;
}
