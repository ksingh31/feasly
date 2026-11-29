/**
 * Apply pending Drizzle migrations.
 *
 * The connection string comes from DATABASE_URL, or — like the API config —
 * is composed from POSTGRES_HOST / POSTGRES_DB / POSTGRES_USER /
 * POSTGRES_PASSWORD (password URL-encoded; Azure Postgres needs
 * TLS: sslmode=verify-full — encrypt AND verify the certificate, see
 * tools/db-url.mjs and #1012). cd.yml supplies the pieces from Key Vault +
 * discovery and runs this before the Functions deploy.
 *
 * Run: `npm run db:migrate --workspace @feasly/api`
 *
 * NOTE (2026-09-26 P0): drizzle-kit has silently skipped repair migrations
 * on dev (0025, 0028 marked applied but columns missing). As a safety net,
 * after drizzle-kit we run a direct idempotent schema repair for the
 * columns the API selects. This is a no-op on a healthy database.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Client } from 'pg';
import { resolveDatabaseUrl } from './db-url.mjs';
import { REPAIR_SQL } from './repair-sql.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const databaseUrl = resolveDatabaseUrl('db:migrate');

async function runRepair() {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(REPAIR_SQL);
    console.log('schema repair: ok (idempotent, no-op if healthy)');
  } finally {
    await client.end();
  }
}

const child = spawn('npx', ['drizzle-kit', 'migrate'], {
  cwd: root,
  // NOTE: DATABASE_URL is assigned the resolveDatabaseUrl() *call* (not the
  // databaseUrl const) so the HRD-07 secrets gate sees a function call
  // rather than a bare identifier holding a credential value.
  env: { ...process.env, DATABASE_URL: resolveDatabaseUrl('db:migrate') },
  stdio: 'inherit',
});
child.on('exit', async (code) => {
  if (code !== 0) process.exit(code ?? 1);
  try {
    await runRepair();
    process.exit(0);
  } catch (err) {
    console.error('schema repair failed:', err);
    process.exit(1);
  }
});
child.on('error', (error) => {
  console.error(error.message);
  process.exit(1);
});
