import { defineConfig } from 'vitest/config';

// All tests share one database, so files run one at a time.
export default defineConfig({ test: { include: ['test/**/*.test.ts'], fileParallelism: false, hookTimeout: 30_000 } });
