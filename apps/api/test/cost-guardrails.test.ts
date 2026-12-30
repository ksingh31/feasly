/**
 * #733 — go-live cost guardrails. Static, no-auth drift guards over the IaC
 * and host.json (the live values are read back with `az` per
 * docs/ops/cost.md):
 *  1. Flex Consumption scale-out is capped (owner decision 2026-11-15: 10).
 *  2. The Log Analytics workspace has a daily cap (owner decision: 0.1 GB)
 *     and an alert fires when it is reached.
 *  3. host.json trims AppTraces volume (no per-invocation Information lines,
 *     no host chatter) while keeping requests, exceptions, error/warn traces
 *     (correlation IDs ride on the pipeline's warn/error lines) and the timer
 *     summaries that prove timers ran.
 *  4. The subscription budget module carries the 50/80/100 % actual and
 *     100 % forecast thresholds.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = join(__dirname, '..', '..', '..');
const read = (...p: string[]) => readFileSync(join(repo, ...p), 'utf8');
const bicep = (p: string) => read('infra', 'bicep', p);

describe('#733 Function App instance cap', () => {
  it('module scale-out uses a bounded param defaulting to 10 (no hardcoded 100)', () => {
    const mod = bicep('modules/function-app.bicep');
    expect(mod).toMatch(/^param maximumInstanceCount int = 10$/m);
    expect(mod).toMatch(/maximumInstanceCount: maximumInstanceCount\b/);
    expect(mod).not.toMatch(/maximumInstanceCount: 100\b/);
  });

  it('main.bicep passes the cap through and no environment raises it above 10', () => {
    const main = bicep('main.bicep');
    expect(main).toMatch(/^param functionMaximumInstanceCount int = 10$/m);
    expect(main).toMatch(/maximumInstanceCount: functionMaximumInstanceCount/);
    for (const env of ['dev', 'staging', 'prod']) {
      const src = bicep(`environments/${env}.bicepparam`);
      const m = src.match(/^param functionMaximumInstanceCount = (\d+)/m);
      if (m) expect(Number(m[1])).toBeLessThanOrEqual(10);
    }
  });
});

describe('#733 Log Analytics daily cap', () => {
  it('workspace declares workspaceCapping.dailyQuotaGb from a 0.1 GB default', () => {
    const mon = bicep('modules/monitoring.bicep');
    expect(mon).toMatch(/^param dailyQuotaGb string = '0\.1'$/m);
    expect(mon).toMatch(/workspaceCapping: \{\s*dailyQuotaGb: json\(dailyQuotaGb\)\s*\}/);
    const main = bicep('main.bicep');
    expect(main).toMatch(/^param logAnalyticsDailyQuotaGb string = '0\.1'$/m);
    expect(main).toMatch(/dailyQuotaGb: logAnalyticsDailyQuotaGb/);
  });

  it('adds no paid scheduled-query alert for the daily cap (free-tier rule)', () => {
    const alerts = bicep('modules/alerts.bicep');
    expect(alerts).not.toMatch(/resource dailyCapAlert /);
    expect(alerts).not.toContain('-law-daily-cap');
  });
});

describe('#733 host.json trims trace volume without losing signal', () => {
  const host = JSON.parse(read('apps', 'api', 'host.json')) as {
    version: string;
    logging: {
      logLevel: Record<string, string>;
      applicationInsights: {
        samplingSettings: { isEnabled: boolean; excludedTypes: string };
      };
    };
  };
  const levels = host.logging.logLevel;

  it('drops host chatter and per-invocation start/finish lines', () => {
    expect(host.version).toBe('2.0');
    expect(levels.default).toBe('Warning');
    expect(levels.Function).toBe('Warning');
  });

  it('keeps requests (5xx alert source) and metrics', () => {
    expect(levels['Host.Results']).toBe('Information');
    expect(levels['Host.Aggregator']).toBe('Information');
  });

  it('keeps every timer summary line (proof a timer ran)', () => {
    const apiDir = join(repo, 'apps', 'api');
    const timers = readdirSync(apiDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(apiDir, d.name, 'function.json')))
      .map((d) => d.name)
      .filter((name) => read('apps', 'api', name, 'function.json').includes('"timerTrigger"'));
    expect(timers.length).toBeGreaterThanOrEqual(7);
    for (const t of timers) {
      expect(levels[`Function.${t}.User`]).toBe('Information');
    }
  });

  it('keeps the real-user monitoring traces (#830 — console.info per beacon item)', () => {
    expect(levels['Function.telemetry.User']).toBe('Information');
  });

  it('never samples requests, exceptions or traces (alerts count them)', () => {
    const s = host.logging.applicationInsights.samplingSettings;
    expect(s.isEnabled).toBe(true);
    const excluded = s.excludedTypes.split(';');
    expect(excluded).toEqual(expect.arrayContaining(['Request', 'Exception', 'Trace']));
  });
});

describe('#733 budget thresholds', () => {
  it('subscription budget module notifies at 50/80/100 % actual and 100 % forecast', () => {
    const mod = bicep('modules/subscription-budget.bicep');
    expect(mod).toMatch(/^targetScope = 'subscription'$/m);
    expect(mod).toMatch(/^param name string = 'feasly-monthly-cap'$/m);
    expect(mod).toMatch(/^param amount int = 10$/m);
    for (const [key, threshold, type] of [
      ['actual50', 50, 'Actual'],
      ['actual80', 80, 'Actual'],
      ['actual100', 100, 'Actual'],
      ['forecast100', 100, 'Forecasted'],
    ] as const) {
      const block = mod.match(new RegExp(`${key}: \\{([\\s\\S]*?)\\}`));
      expect(block, key).toBeTruthy();
      expect(block![1]).toContain(`threshold: ${threshold}\n`);
      expect(block![1]).toContain(`thresholdType: '${type}'`);
      expect(block![1]).toContain('enabled: true');
      expect(block![1]).toContain('contactEmails: contactEmails');
    }
  });

  it('is applied out of band (not wired into the RG-scoped CD template, #637)', () => {
    expect(bicep('main.bicep')).not.toContain('subscription-budget.bicep');
  });
});

describe('#1042 cost doc matches the billed alert rules and storage diagnosis', () => {
  const doc = read('docs', 'ops', 'cost.md');

  it('alert-rule line counts the same 5-min / 15-min rules alerts.bicep declares', () => {
    const alerts = bicep('modules/alerts.bicep');
    const freqs = [...alerts.matchAll(/evaluationFrequency: '(PT\d+M)'/g)].map((m) => m[1]);
    const n5 = freqs.filter((f) => f === 'PT5M').length;
    const n15 = freqs.filter((f) => f === 'PT15M').length;
    expect(n5 + n15).toBe(freqs.length); // a new frequency needs its own cost line
    expect(n5).toBe(1);
    expect(alerts).toMatch(/name: '\$\{namePrefix\}-http5xx'[\s\S]*?evaluationFrequency: 'PT5M'/);
    expect(doc).toContain(`\`http5xx\` (5-min) + ${n15} × 15-min`);
    const monthly = n5 * 2.0 + n15 * 0.68;
    expect(doc).toContain(`= **~${monthly.toFixed(1)}**`);
  });

  it('documents the read-only storage breakdown and the script stays read-only', () => {
    expect(doc).toContain('bash tools/storage-transactions.sh');
    const script = read('tools', 'storage-transactions.sh')
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('#'))
      .join('\n');
    const azCalls = [...script.matchAll(/\baz\s+([a-z]+(?:\s+[a-z]+)*)/g)].map((m) => m[1]);
    expect(azCalls.length).toBeGreaterThan(0);
    for (const call of azCalls) expect(call).toMatch(/\b(list|show)$/);
  });
});

describe('#1046 storage-transactions.sh queries the whole window', () => {
  // Stub `az`: records each metrics call and returns 2 hourly points per call.
  const runWithStubAz = (hours: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'feasly-az-'));
    try {
      const log = join(dir, 'calls');
      writeFileSync(
        join(dir, 'az'),
        [
          '#!/usr/bin/env bash',
          'if [ "$1 $2" = "storage account" ]; then echo /subscriptions/s/rg/x/storageAccounts/sa; exit 0; fi',
          `printf '%s\\n' "$*" >> '${log}'`,
          'echo \'{"value":[{"timeseries":[{"metadatavalues":[{"name":{"value":"apiname"},"value":"GetBlob"}],"data":[{"total":30},{"total":10}]}]}]}\'',
        ].join('\n'),
      );
      chmodSync(join(dir, 'az'), 0o755);
      const out = execFileSync('bash', [join(repo, 'tools', 'storage-transactions.sh'), hours], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        encoding: 'utf8',
      });
      return { out, calls: readFileSync(log, 'utf8').trim().split('\n') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it.each(['24', '168'])('passes --start-time and --end-time %sh apart on every metrics call', (hours) => {
    const { out, calls } = runWithStubAz(hours);
    expect(calls).toHaveLength(4); // blob, queue, table, file
    for (const call of calls) {
      const start = call.match(/--start-time (\S+)/)?.[1];
      const end = call.match(/--end-time (\S+)/)?.[1];
      expect(start, call).toBeDefined();
      expect(end, call).toBeDefined();
      expect(Date.parse(end!) - Date.parse(start!)).toBe(Number(hours) * 3600_000);
    }
    expect(out).toMatch(/GetBlob\s+40\s/);
    expect(out).toMatch(/TOTAL\s+40\s/);
  });
});
