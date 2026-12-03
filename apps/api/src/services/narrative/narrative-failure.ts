/**
 * Narrative failure categories (#1022).
 *
 * The community-narrative job records each failure's sanitized reason on
 * its DB row, but telemetry needs a low-cardinality category so a tick's
 * `community_narrative.run` event / `tick complete` trace shows WHY rows
 * failed (quota vs provider outage vs validation) without a DB query.
 *
 * Pure: classifies a thrown value by its type/status/message only. Never
 * reads or returns narrative text, prompts, keys, or URLs.
 */
import { NarrativeProviderError } from './narrative.types';

export const NARRATIVE_FAILURE_REASONS = [
  'quota_429',
  'timeout',
  'provider_error',
  'validation',
  'synthetic',
  'internal_error',
] as const;

export type NarrativeFailureReason = (typeof NARRATIVE_FAILURE_REASONS)[number];

export type NarrativeFailureCounts = Record<NarrativeFailureReason, number>;

/** All categories at zero — stable keys for KQL. */
export function emptyFailureCounts(): NarrativeFailureCounts {
  return Object.fromEntries(NARRATIVE_FAILURE_REASONS.map((r) => [r, 0])) as NarrativeFailureCounts;
}

/** Google returns `RESOURCE_EXHAUSTED`; others say quota / rate limit. */
const QUOTA_MESSAGE = /RESOURCE_EXHAUSTED|\bquota\b|rate[ _-]?limit/i;
const TIMEOUT_MESSAGE = /timed out|timeout/i;

/**
 * Category for an error thrown by the provider chain (or the store).
 * `quota_429` means the chain ENDED on a quota/rate-limit response: the
 * provider only rethrows after every target (primary, then fallback when
 * its key is configured) has been tried, so the final error is the last
 * step's.
 */
export function classifyNarrativeError(error: unknown): NarrativeFailureReason {
  if (error instanceof NarrativeProviderError) {
    if (error.status === 429 || QUOTA_MESSAGE.test(error.message)) return 'quota_429';
    if (error.status === 408 || (error.status === undefined && TIMEOUT_MESSAGE.test(error.message))) {
      return 'timeout';
    }
    return 'provider_error';
  }
  return 'internal_error';
}

/** Compact `reason:n` list of the non-zero categories, or 'none'. */
export function formatFailureCounts(counts: Readonly<NarrativeFailureCounts>): string {
  const parts = NARRATIVE_FAILURE_REASONS.filter((r) => counts[r] > 0).map(
    (r) => `${r}:${counts[r]}`,
  );
  return parts.length > 0 ? parts.join(',') : 'none';
}
