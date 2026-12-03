/** Narrative failure categories (#1022) — pure classifier + formatter. */
import { describe, expect, it } from 'vitest';
import {
  classifyNarrativeError,
  emptyFailureCounts,
  formatFailureCounts,
} from '../src/services/narrative/narrative-failure';
import { NarrativeProviderError } from '../src/services/narrative/narrative.types';

describe('classifyNarrativeError (#1022)', () => {
  it.each([
    [new NarrativeProviderError('HTTP 429', { status: 429 }), 'quota_429'],
    [new NarrativeProviderError('x: RESOURCE_EXHAUSTED'), 'quota_429'],
    [new NarrativeProviderError('You exceeded your current quota', { status: 400 }), 'quota_429'],
    [new NarrativeProviderError('LLM API request timed out after 20000ms for model m'), 'timeout'],
    [new NarrativeProviderError('HTTP 408', { status: 408 }), 'timeout'],
    [new NarrativeProviderError('HTTP 503', { status: 503 }), 'provider_error'],
    [new NarrativeProviderError('LLM API request failed'), 'provider_error'],
    [new NarrativeProviderError('truncated', { fatal: true }), 'provider_error'],
    [new Error('db down'), 'internal_error'],
    ['boom', 'internal_error'],
  ])('%s → %s', (error, expected) => {
    expect(classifyNarrativeError(error)).toBe(expected);
  });
});

describe('formatFailureCounts (#1022)', () => {
  it('lists non-zero categories, or none', () => {
    expect(formatFailureCounts(emptyFailureCounts())).toBe('none');
    expect(
      formatFailureCounts({ ...emptyFailureCounts(), quota_429: 1, validation: 2 }),
    ).toBe('quota_429:1,validation:2');
  });
});
