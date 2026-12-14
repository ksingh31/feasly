/**
 * Lead route + pipeline tests (BE3-003).
 *
 * Covers: route delegation to the service interface, end-to-end capture
 * through the dedicated lead pipeline (PGlite-backed stores, real SQL),
 * RFC 7807 400s for invalid bodies, and the tight lead rate limiter
 * (429 with RATE_LIMITED once the window budget is spent).
 */
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import { createComposition, type AppComposition } from '../src/composition';
import { createLeadRoute } from '../src/routes/lead.route';
import { createLeadService } from '../src/services/lead.service';
import { createDrizzleEstimateStore } from '../src/services/estimate.store';
import { createDrizzleLeadStore } from '../src/services/lead.store';
import { createDrizzleMagicLinkStore } from '../src/services/magic-link.store';
import { createDrizzlePrivacyStore } from '../src/services/privacy.store';
import { createDrizzleRateLimitStore } from '../src/services/rate-limit.store';
import { createDrizzleCityDataCacheStore } from '../src/services/city-data-cache.store';
import { createDrizzleNeighbourhoodDataStore } from '../src/services/neighbourhood-data/neighbourhood-data.store';
import { isProblemDetails } from '../src/middleware/errors';
import { createTestDb, type TestDb } from './pglite-db';
import { eq } from 'drizzle-orm';
import { leads } from '../src/db/schema';
import { API_LEAD_CONSENT_VERSION } from '../src/lib/legal-copy';
import { createUnsubscribeService } from '../src/services/unsubscribe.service';

const TEST_ENV = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://test:test@localhost:5432/feasly_test',
  // Tight budget so the rate-limit test doesn't need hundreds of requests.
  LEAD_RATE_LIMIT_MAX_REQUESTS: '2',
} as NodeJS.ProcessEnv;

describe('lead route', () => {
  it('delegates to the service interface', async () => {
    const estimateStore = {
      save: async () => {},
      findById: async () => null,
      setNarrative: async () => false,
      findByAddressKey: async () => [],
    };
    const leadStore = {
      findRecentByEmailAndAddress: async () => null,
    listLeads: async () => [],
      insert: async (lead: {
        id: string;
        estimateId: string;
        addressKey: string;
        email: string;
        name: string;
        timeline: string;
        marketingConsent: boolean;
        consentTs: Date;
        source: string;
      }) => ({
        ...lead,
        phone: null,
        tenantKey: null,
        quarantined: false,
        sandbox: false,
        leadScore: 0,
        status: 'new',
        builderId: null,
        unsubscribedAt: null,
        contactOptOutAt: null,
        consentUpdatedAt: new Date(),
        nudgeSentAt: null,
        sheetsSyncedAt: null,
        updatedAt: new Date(),
        createdAt: new Date(),
      }),
      findById: async () => null,
      findByIdAndBuilderId: async () => null,
      existsById: async () => false,
      findByEstimateId: async () => null,
      setUnsubscribedAt: async () => null,
      findNudgeCandidates: async () => [],
      setNudgeSentAt: async () => null,
      findAllByEmail: async () => [],
      deleteByEmail: async () => 0,
      updateOnRepeat: async () => {
        throw new Error('not implemented');
      },
      findNewestEstimateIdByEmailAndAddress: async () => null,
      appendNote: async () => {},
      getNotes: async () => [],
      appendStatusHistory: async () => {},
      getStatusHistory: async () => [],
      findSheetsSyncCandidates: async () => [],
      setSheetsSyncedAt: async () => null,
      countNeverSynced: async () => 0,
      listByTenantKey: async () => [],
      listByBuilderId: async () => [],
      updateStatus: async () => null,
      updateStatusForBuilder: async () => null,
      updateConsentPreferences: async () => null,
    };
    const service = createLeadService({
      store: leadStore,
      estimateStore,
      magicLinks: {
        issue: async () => ({
          id: 'mlink-1',
          token: 'raw-token',
          expiresAt: new Date(),
        }),
        findByToken: async () => null,
        findByLeadIds: async () => [],
        revokeByLeadIds: async () => 0,
        markUsed: async () => true,
      },
      email: {
        sendMagicLink: async () => ({ sent: true as const, provider: 'log' as const }),
        sendInvitation: async () => ({ sent: true as const, provider: 'log' as const }),
        sendPartnerShare: async () => ({ sent: true as const, provider: 'log' as const }),
        sendCallbackConfirmation: async () => ({ sent: true as const, provider: 'log' as const }),
        sendNudge: async () => ({ sent: true as const, provider: 'log' as const }),
        sendFollowUp: async () => ({ sent: true as const, provider: 'log' as const }),
        sendOpsAlert: async () => ({ sent: true as const, provider: 'log' as const }),
        sendCommissionInvoiceReady: async () => ({ sent: true as const, provider: 'log' as const }),
        sendCommissionPaymentReceived: async () => ({ sent: true as const, provider: 'log' as const }),
        sendCommissionPaymentFailed: async () => ({ sent: true as const, provider: 'log' as const }),
        sendCommissionPaymentActionRequired: async () => ({ sent: true as const, provider: 'log' as const }),
        sendCommissionInvoiceOverdue: async () => ({ sent: true as const, provider: 'log' as const }),
        sendCardExpiryReminder: async () => ({ sent: true as const, provider: 'log' as const }),
        sendContractNeedsRecording: async () => ({ sent: true as const, provider: 'log' as const }),
        sendBuilderNewLead: async () => ({ sent: true as const, provider: 'log' as const }),
        sendBuilderNeedsYouDigest: async () => ({ sent: true as const, provider: 'log' as const }),
        sendErasureConfirmation: async () => ({ sent: true as const, provider: 'log' as const }),
      },
      unsubscribe: createUnsubscribeService({
        leads: leadStore,
        unsubscribeUrlBase: 'https://feasly.example',
        tokenSecret: 'route-test-secret',
        tokenTtlSeconds: 30 * 86_400,
      }),
      appBaseUrl: 'https://feasly.example',
      dedupWindowDays: 90,
      magicLinkTtlSeconds: 900,
    });
    const route = createLeadRoute({ leads: service });
    // Unknown estimate → the service's 400, proving delegation. (Timeline is
    // included so the 400 comes from the estimate lookup, not validation.)
    const error = await route
      .handle({
        email: 'sam@example.com',
        name: 'Sam',
        timeline: 'exploring',
        marketingConsent: false,
        estimateId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      })
      .catch((e) => e);
    expect(error.status).toBe(400);
  });
});

describe('leads through the lead pipeline (PGlite-backed stores)', () => {
  let testDb: TestDb;
  let app: AppComposition;
  let estimateId: string;

  beforeAll(async () => {
    // Hermetic: no test here may reach the live City API. A refused fetch is
    // the City-unavailable path, which the email degrades around.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network disabled in lead.route.test');
      }),
    );
    testDb = await createTestDb();
    app = createComposition(TEST_ENV, {
      estimateStore: createDrizzleEstimateStore({ db: testDb.db }),
      leadStore: createDrizzleLeadStore({ db: testDb.db }),
      // Back every store by the same PGlite DB — the magic-link FK points
      // at leads, so the default (real-pool) store would see a different
      // database and every issuance would fail the FK check.
      magicLinkStore: createDrizzleMagicLinkStore({ db: testDb.db }),
      privacyStore: createDrizzlePrivacyStore({ db: testDb.db }),
      // The rate limiter and the stores behind the magic-link email's
      // "Schools / Living near this lot" section too. Left on the default
      // real pool, those reads fail, and the property lookup then fell through
      // to the live City API, a real network call that flakily exceeded the
      // 5s test timeout in CI (PR #1030).
      rateLimitStore: createDrizzleRateLimitStore({ db: testDb.db }),
      cityDataCacheStore: createDrizzleCityDataCacheStore({ db: testDb.db }),
      neighbourhoodDataStore: createDrizzleNeighbourhoodDataStore({ db: testDb.db }),
    });
    // Seed one estimate for the lead to attach to (real store path).
    const estimate = await app.estimateRoute.handle({
      property: {
        addressKey: 'calgary-789-fake-blvd-nw',
        assessedLandValue: 400_000,
        lotSizeSqft: 4_500,
        zoning: 'R-C2',
      },
      scope: { buildSqft: 2_000, tier: 'standard' },
    });
    estimateId = estimate.estimateId;
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    await app.db.close();
    await testDb.close();
  });

  const validBody = () => ({
    email: 'sam@example.com',
    name: 'Sam',
    // Timeline is REQUIRED (Karan 2026-09-27) — no silent 'exploring'
    // default; the API rejects a missing value.
    timeline: 'exploring' as const,
    marketingConsent: true,
    estimateId,
  });

  it('captures a lead end to end', async () => {
    const outcome = await app.leadPipeline.run(
      { headers: {}, clientIp: '10.0.0.1' },
      () => app.leadRoute.handle(validBody()),
    );
    if (isProblemDetails(outcome)) throw new Error(`unexpected problem: ${outcome.title}`);
    expect(outcome.leadId).toBeDefined();
    // consumer/02: capture emails the magic link (log provider in tests).
    expect(outcome.magicLinkSent).toBe(true);
    expect(outcome.expiresInDays).toBe(7); // 7-day magic-link TTL (Karan decision 2026-09-24)
  });

  it('API-key lead (#738): stores the consent attestation and lands in quarantine', async () => {
    const keyId = '0b6f2b0e-5b7a-4c1e-9d8a-3f1c2e4d5a6b';
    const outcome = await app.leadPipeline.run(
      { headers: {}, clientIp: '10.0.7.38' },
      () =>
        app.leadRoute.handle(
          {
            ...validBody(),
            email: 'agent-lead@example.com',
            consent: true,
            consentVersion: API_LEAD_CONSENT_VERSION,
          },
          { keyId, sandbox: false },
        ),
    );
    if (isProblemDetails(outcome)) throw new Error(`unexpected problem: ${outcome.title}`);
    expect(outcome.magicLinkSent).toBe(false);
    expect(outcome.reportToken).toBeUndefined();
    const rows = await testDb.db.select().from(leads).where(eq(leads.id, outcome.leadId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.quarantined).toBe(true);
    expect(rows[0]!.source).toBe('api');
    expect(rows[0]!.consentVersion).toBe(API_LEAD_CONSENT_VERSION);
    expect(rows[0]!.consentAttestedByApiKeyId).toBe(keyId);
    expect(rows[0]!.consentAttestedAt).toBeInstanceOf(Date);
  });

  it('API-key lead without an attestation (#738) → 400 CONSENT_REQUIRED, nothing stored', async () => {
    const outcome = await app.leadPipeline.run(
      { headers: {}, clientIp: '10.0.7.39' },
      () =>
        app.leadRoute.handle(
          { ...validBody(), email: 'no-attestation@example.com' },
          { keyId: '0b6f2b0e-5b7a-4c1e-9d8a-3f1c2e4d5a6c', sandbox: false },
        ),
    );
    expect(isProblemDetails(outcome) && outcome.status).toBe(400);
    expect(isProblemDetails(outcome) && outcome.code).toBe('CONSENT_REQUIRED');
    const rows = await testDb.db
      .select()
      .from(leads)
      .where(eq(leads.email, 'no-attestation@example.com'));
    expect(rows).toHaveLength(0);
  });

  it('dedups a repeat POST inside the window (same lead id)', async () => {
    const first = await app.leadPipeline.run(
      { headers: {}, clientIp: '10.0.0.2' },
      () => app.leadRoute.handle({ ...validBody(), email: 'repeat@example.com' }),
    );
    const second = await app.leadPipeline.run(
      { headers: {}, clientIp: '10.0.0.2' },
      () => app.leadRoute.handle({ ...validBody(), email: 'repeat@example.com' }),
    );
    if (isProblemDetails(first) || isProblemDetails(second)) {
      throw new Error('unexpected problem on dedup path');
    }
    expect(second.leadId).toBe(first.leadId);
  });

  it('dedups across a fresh estimate for the same address (no duplicate lead)', async () => {
    const email = 'fresh-estimate@example.com';
    const first = await app.leadPipeline.run(
      { headers: {}, clientIp: '10.0.0.4' },
      () => app.leadRoute.handle({ email, name: 'Sam', timeline: 'exploring', marketingConsent: false, estimateId }),
    );
    if (isProblemDetails(first)) throw new Error('unexpected problem on first capture');
    // Same property, brand-new estimate record.
    const fresh = await app.estimateRoute.handle({
      property: {
        addressKey: 'calgary-789-fake-blvd-nw',
        assessedLandValue: 410_000,
        lotSizeSqft: 4_600,
        zoning: 'R-C2',
      },
      scope: { buildSqft: 2_100, tier: 'standard' },
    });
    expect(fresh.estimateId).not.toBe(estimateId);
    const second = await app.leadPipeline.run(
      { headers: {}, clientIp: '10.0.0.4' },
      () =>
        app.leadRoute.handle({
          email,
          name: 'Sam',
          timeline: 'exploring',
          marketingConsent: false,
          estimateId: fresh.estimateId,
        }),
    );
    if (isProblemDetails(second)) throw new Error('unexpected problem on dedup path');
    expect(second.leadId).toBe(first.leadId);
  });

  it('returns RFC 7807 problem details (400) for an invalid body', async () => {
    const outcome = await app.leadPipeline.run(
      { headers: {}, clientIp: '10.0.0.3' },
      () => app.leadRoute.handle({ email: 'zz-not-an-email-zz', estimateId }),
    );
    expect(isProblemDetails(outcome)).toBe(true);
    if (isProblemDetails(outcome)) {
      expect(outcome.status).toBe(400);
      expect(outcome.code).toBe('VALIDATION_FAILED');
      expect(outcome.correlationId).toMatch(/^[0-9a-f-]{36}$/);
      // PII must not leak into the problem body.
      expect(JSON.stringify(outcome)).not.toContain('zz-not-an-email-zz');
    }
  });

  it('rejects a missing timeline — it is required (Karan 2026-09-27)', async () => {
    const { timeline: _omitted, ...noTimeline } = validBody();
    void _omitted;
    const outcome = await app.leadPipeline.run(
      { headers: {}, clientIp: '10.0.0.5' },
      () => app.leadRoute.handle(noTimeline),
    );
    expect(isProblemDetails(outcome)).toBe(true);
    if (isProblemDetails(outcome)) {
      expect(outcome.status).toBe(400);
      expect(outcome.code).toBe('VALIDATION_FAILED');
    }
  });

  it('rate-limits the gate: 429 after the tight budget is spent', async () => {    const ip = '10.0.0.99';
    const post = () =>
      app.leadPipeline.run({ headers: {}, clientIp: ip }, () =>
        app.leadRoute.handle({ ...validBody(), email: `rl-${Math.random()}@example.com` }),
      );
    // Budget is 2 (TEST_ENV); the first two go through…
    const r1 = await post();
    const r2 = await post();
    expect(isProblemDetails(r1)).toBe(false);
    expect(isProblemDetails(r2)).toBe(false);
    // …the third is rejected.
    const r3 = await post();
    expect(isProblemDetails(r3)).toBe(true);
    if (isProblemDetails(r3)) {
      expect(r3.status).toBe(429);
      expect(r3.code).toBe('RATE_LIMITED');
      expect(r3.retryAfterMs).toBeGreaterThan(0);
    }
  });
});
