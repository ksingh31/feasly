/**
 * #1012: tools/db-url.mjs (used by db:migrate in cd.yml and the db-repair
 * workflow) must compose `sslmode=verify-full`, matching config.ts. Under
 * pg 8.x `require` is an alias for verify-full (with a SECURITY WARNING on
 * every pool); the next pg major gives it libpq semantics — encrypt only, no
 * certificate verification — so we pin the strict mode explicitly.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error: plain .mjs module without type declarations
import { resolveDatabaseUrl } from '../tools/db-url.mjs';

const KEYS = [
  'DATABASE_URL',
  'POSTGRES_HOST',
  'POSTGRES_DB',
  'POSTGRES_USER',
  'POSTGRES_PASSWORD',
] as const;

describe('tools/db-url.mjs resolveDatabaseUrl', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('composes the POSTGRES_* pieces with sslmode=verify-full and an encoded password', () => {
    process.env.POSTGRES_HOST = 'feasly-dev-pg-abc.postgres.database.azure.com';
    process.env.POSTGRES_DB = 'feasly';
    process.env.POSTGRES_USER = 'feaslyadmin';
    process.env.POSTGRES_PASSWORD = 'fake-p@ss:w/rd?';
    const url: string = resolveDatabaseUrl('test-tool');
    expect(url).toBe(
      'postgresql://feaslyadmin:fake-p%40ss%3Aw%2Frd%3F@feasly-dev-pg-abc.postgres.database.azure.com:5432/feasly?sslmode=verify-full',
    );
    expect(new URL(url).searchParams.get('sslmode')).toBe('verify-full');
    expect(url).not.toMatch(/sslmode=(require|prefer|verify-ca)\b/);
  });

  it('prefers an explicit DATABASE_URL untouched', () => {
    process.env.DATABASE_URL = 'postgresql://u:fake@localhost:5432/feasly';
    expect(resolveDatabaseUrl('test-tool')).toBe('postgresql://u:fake@localhost:5432/feasly');
  });

  it('names the missing pieces when neither form is set', () => {
    process.env.POSTGRES_HOST = 'h';
    expect(() => resolveDatabaseUrl('test-tool')).toThrow(
      /missing: POSTGRES_DB, POSTGRES_USER, POSTGRES_PASSWORD/,
    );
  });
});
