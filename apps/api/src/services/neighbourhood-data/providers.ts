/**
 * Neighbourhood data providers (#773, Community Match epic).
 *
 * Every outside neighbourhood source sits behind one of six provider
 * interfaces. Each has a free implementation today; `config.neighbourhoodData
 * .providers` picks which one runs, so a paid source can replace a free one
 * with a config change and no UI change.
 *
 * Providers are called ONLY by the monthly refresh job
 * (`neighbourhood-refresh.service.ts`). Request paths read our tables through
 * `neighbourhood-read.service.ts`, which has no access to providers
 * (test/neighbourhood-data.read.test.ts asserts zero provider calls).
 *
 * Free implementations:
 * - `free-public` (#774) — school directory merged from City Schools, the
 *   Alberta school authority list and OpenStreetMap (`school-directory.ts`).
 * - `calgary-open-data` — City of Calgary open data (Socrata): Schools (+
 *   authority list, no OSM call), and for amenities one dataset per configured
 *   category (parks, playgrounds, pathways, rec centres, pools, libraries,
 *   off-leash areas — #777) plus per-community public-tree cover.
 * - `straight-line` — straight-line distance from each established community
 *   (#690 rule, Community Points dataset) to a configured destination.
 *   A distance, never a travel time.
 * - `board-published` (#775) — CBE + CCSD designations per community and
 *   grade band, transcribed from the boards' published notices
 *   (`school-designations.data.ts`; no open boundary file exists).
 * - `published-reports` (#776) — Fraser Institute score (behind its own
 *   flag), Alberta Education provincial results and CBE enrolment vs
 *   capacity, transcribed from the published reports (`school-ratings.data.ts`).
 * - `maps-link` (#776 reviews) — a Google Maps search link built at read
 *   time; no API call, nothing stored (`storesNothing`: the refresh skips it).
 * - `none` — no source chosen yet: the refresh skips it and writes nothing.
 *
 * Records carry public open data only — no personal data.
 */
import type {
  AmenityCategoryConfig,
  AmenitiesImpl,
  CommuteImpl,
  NeighbourhoodDataConfig,
  ReviewsImpl,
  SchoolDesignationImpl,
  SchoolDirectoryImpl,
  SchoolRatingsImpl,
} from '../../config';
import type { SchoolType } from '@feasly/contracts';
import {
  haversineMeters,
  lineRepresentativePoint,
  parcelInteriorPoint,
  polygonAreaM2,
} from '../../lib/geo';
import { toSlug } from '../community-stats/socrata-aggregates';
import { TREE_COVER_CATEGORY } from './categories';
import { buildSchoolDirectory, type OsmElement } from './school-directory';
import { buildDesignationRecords, type CuratedDesignation } from './school-designations';
import { BOARD_PUBLISHED_DESIGNATIONS } from './school-designations.data';
import { buildRatingRecords, type CuratedSchoolRating } from './school-ratings';
import { PUBLISHED_SCHOOL_RATINGS } from './school-ratings.data';

/** Provider interface keys — also the admin path segment and state key. */
export const NEIGHBOURHOOD_PROVIDER_NAMES = [
  'school-directory',
  'school-designation',
  'school-ratings',
  'reviews',
  'amenities',
  'commute',
] as const;

export type NeighbourhoodProviderName = (typeof NEIGHBOURHOOD_PROVIDER_NAMES)[number];

export function isNeighbourhoodProviderName(value: unknown): value is NeighbourhoodProviderName {
  return (
    typeof value === 'string' &&
    (NEIGHBOURHOOD_PROVIDER_NAMES as readonly string[]).includes(value)
  );
}

/** Fields every provider record carries. */
export interface NeighbourhoodRecordBase {
  /** Stable id within the source. */
  readonly externalId: string;
  readonly communityCode?: string | null;
  readonly lat?: number | null;
  readonly lng?: number | null;
  /** Remaining public source fields. */
  readonly data: Readonly<Record<string, unknown>>;
}

export interface SchoolRecord extends NeighbourhoodRecordBase {
  readonly name: string;
  readonly board: string | null;
  readonly grades: string | null;
  /** #774: every directory school has a type. */
  readonly schoolType: SchoolType;
}

export interface SchoolDesignationRecord extends NeighbourhoodRecordBase {
  readonly schoolRef: string | null;
  readonly gradeBand: string | null;
}

export interface SchoolRatingRecord extends NeighbourhoodRecordBase {
  readonly schoolRef: string | null;
  readonly rating: number | null;
  readonly period: string | null;
}

export interface AmenityRecord extends NeighbourhoodRecordBase {
  readonly category: string;
  readonly name: string;
}

/** Per-community metric (commute, reviews). */
export interface CommunityMetricRecord extends NeighbourhoodRecordBase {
  readonly communityCode: string;
}

/**
 * A provider returns a full snapshot of its source. Throwing (or, for a real
 * source, returning nothing) is a failed refresh: the job keeps the data it
 * already has.
 */
export interface NeighbourhoodProvider<TRecord, TImpl extends string = string> {
  /** Implementation name, e.g. 'calgary-open-data' — also the row `source`. */
  readonly implementation: TImpl;
  /**
   * #776: true for an implementation served entirely at read time (e.g. the
   * reviews `maps-link`): the refresh skips it and writes nothing.
   */
  readonly storesNothing?: boolean;
  fetchAll(): Promise<readonly TRecord[]>;
}

export type SchoolDirectoryProvider = NeighbourhoodProvider<SchoolRecord, SchoolDirectoryImpl>;
export type SchoolDesignationProvider = NeighbourhoodProvider<
  SchoolDesignationRecord,
  SchoolDesignationImpl
>;
export type SchoolRatingsProvider = NeighbourhoodProvider<SchoolRatingRecord, SchoolRatingsImpl>;
export type ReviewsProvider = NeighbourhoodProvider<CommunityMetricRecord, ReviewsImpl>;
export type AmenitiesProvider = NeighbourhoodProvider<AmenityRecord, AmenitiesImpl>;
export type CommuteProvider = NeighbourhoodProvider<CommunityMetricRecord, CommuteImpl>;

export interface NeighbourhoodProviders {
  readonly schoolDirectory: SchoolDirectoryProvider;
  readonly schoolDesignation: SchoolDesignationProvider;
  readonly schoolRatings: SchoolRatingsProvider;
  readonly reviews: ReviewsProvider;
  readonly amenities: AmenitiesProvider;
  readonly commute: CommuteProvider;
}

/** Implementation name that means "no source chosen": skipped, no writes. */
export const NO_PROVIDER = 'none';

function noneProvider<TRecord>(): NeighbourhoodProvider<TRecord, 'none'> {
  return { implementation: NO_PROVIDER, fetchAll: async () => [] };
}

// ── Socrata transport ────────────────────────────────────────────────────

export type FetchLike = (
  url: string,
  init: {
    signal: AbortSignal;
    headers: Record<string, string>;
    /** Omitted → GET. */
    method?: 'GET' | 'POST';
    body?: string;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const USER_AGENT = 'feasly-neighbourhood-refresh/1.0';

/**
 * #1020: an outside source call failed. The message names the source and
 * dataset plus the HTTP status / timeout — never a URL (no query strings or
 * keys) and never row data — so the refresh can log and store it.
 */
export class NeighbourhoodSourceError extends Error {
  /** #1023: the HTTP status when the source answered non-2xx. */
  readonly status: number | undefined;
  constructor(message: string, options?: { cause?: unknown; status?: number }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'NeighbourhoodSourceError';
    this.status = options?.status;
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/**
 * Runs one request with a timeout; any transport failure becomes a
 * NeighbourhoodSourceError labelled with `source` (e.g. "Socrata kami-qbfh").
 */
async function requestJson(
  fetchImpl: FetchLike,
  source: string,
  url: string,
  timeoutMs: number,
  init: { headers: Record<string, string>; method?: 'GET' | 'POST'; body?: string },
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error) {
      if (isAbort(error) || controller.signal.aborted) {
        throw new NeighbourhoodSourceError(`${source}: timed out after ${timeoutMs} ms`, { cause: error });
      }
      const kind = error instanceof Error ? error.name || 'Error' : 'UnknownError';
      const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
      const suffix = typeof code === 'string' && /^[A-Z_]{2,40}$/.test(code) ? ` ${code}` : '';
      throw new NeighbourhoodSourceError(`${source}: network error (${kind}${suffix})`, { cause: error });
    }
    if (!res.ok) {
      throw new NeighbourhoodSourceError(`${source}: request failed: HTTP ${res.status}`, { status: res.status });
    }
    try {
      return await res.json();
    } catch (error) {
      if (isAbort(error) || controller.signal.aborted) {
        throw new NeighbourhoodSourceError(`${source}: timed out after ${timeoutMs} ms`, { cause: error });
      }
      throw new NeighbourhoodSourceError(`${source}: response was not valid JSON`, { cause: error });
    }
  } finally {
    clearTimeout(timer);
  }
}

export interface SocrataClientDeps {
  readonly socrataBaseUrl: string;
  readonly httpTimeoutMs: number;
  readonly maxRows: number;
  readonly fetchImpl?: FetchLike;
}

/** Optional SoQL clauses (#777). */
export interface SocrataQuery {
  readonly select?: string;
  readonly where?: string;
  readonly group?: string;
}

/** Fetches every row of a dataset (one request, capped at `maxRows`). */
export type SocrataRowsFetcher = (
  datasetId: string,
  query?: SocrataQuery,
) => Promise<readonly Record<string, unknown>[]>;

export function createSocrataRowsFetcher(deps: SocrataClientDeps): SocrataRowsFetcher {
  const { socrataBaseUrl, httpTimeoutMs, maxRows } = deps;
  const fetchImpl: FetchLike = deps.fetchImpl ?? (fetch as unknown as FetchLike);
  return async (datasetId, query = {}) => {
    let url = `${socrataBaseUrl}/resource/${encodeURIComponent(datasetId)}.json?$limit=${maxRows}`;
    if (query.select) url += `&$select=${encodeURIComponent(query.select)}`;
    if (query.where) url += `&$where=${encodeURIComponent(query.where)}`;
    if (query.group) url += `&$group=${encodeURIComponent(query.group)}`;
    const source = `Socrata ${datasetId}`;
    const body = await requestJson(fetchImpl, source, url, httpTimeoutMs, {
      headers: { Accept: 'application/json', 'user-agent': USER_AGENT },
    });
    if (!Array.isArray(body)) throw new NeighbourhoodSourceError(`${source}: response was not an array`);
    return body.filter(
      (row): row is Record<string, unknown> => typeof row === 'object' && row !== null,
    );
  };
}

// ── Row parsing helpers ──────────────────────────────────────────────────

function str(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function num(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** GeoJSON point `{ coordinates: [lng, lat] }` or separate lat/lng fields. */
function pointOf(row: Record<string, unknown>): { lat: number; lng: number } | null {
  const point = row['point'];
  if (typeof point === 'object' && point !== null) {
    const coords = (point as { coordinates?: unknown }).coordinates;
    if (Array.isArray(coords) && coords.length >= 2) {
      const lng = num(coords[0]);
      const lat = num(coords[1]);
      if (lat !== null && lng !== null) return { lat, lng };
    }
  }
  const lat = num(row['latitude']);
  const lng = num(row['longitude']);
  return lat !== null && lng !== null ? { lat, lng } : null;
}

// ── Free implementations ─────────────────────────────────────────────────

/** Fetches OSM elements for an Overpass QL query. */
export type OverpassFetcher = (query: string) => Promise<readonly OsmElement[]>;

export interface OverpassClientDeps {
  readonly overpassUrl: string;
  /** #1023: mirrors tried in order once the primary is exhausted. */
  readonly fallbackUrls?: readonly string[];
  readonly httpTimeoutMs: number;
  /** #1023: attempts per endpoint for 429/502/503/504 (default 1 = no retry). */
  readonly retryAttempts?: number;
  /** #1023: first backoff delay; doubles per retry, with jitter. */
  readonly retryBaseDelayMs?: number;
  readonly fetchImpl?: FetchLike;
  /** Injectable for tests (no real sleeps). */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests; returns [0, 1). */
  readonly random?: () => number;
}

/** #1023: statuses an overloaded Overpass instance answers; worth a retry. */
const OVERPASS_RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * #1023: exponential backoff with jitter — retry n (0-based) waits between
 * 50% and 100% of `base * 2^n`.
 */
export function overpassBackoffMs(retry: number, baseDelayMs: number, random: number): number {
  const ceiling = baseDelayMs * 2 ** retry;
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

function parseOverpassElements(body: unknown): readonly OsmElement[] {
  const b = body as { elements?: unknown } | null;
  if (typeof b !== 'object' || b === null || !Array.isArray(b.elements)) {
    throw new NeighbourhoodSourceError('Overpass: response had no elements array');
  }
  return b.elements.filter(
    (el): el is OsmElement =>
      typeof el === 'object' &&
      el !== null &&
      typeof (el as OsmElement).type === 'string' &&
      typeof (el as OsmElement).id === 'number',
  );
}

export function createOverpassFetcher(deps: OverpassClientDeps): OverpassFetcher {
  const fetchImpl: FetchLike = deps.fetchImpl ?? (fetch as unknown as FetchLike);
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const attempts = Math.max(1, Math.floor(deps.retryAttempts ?? 1));
  const baseDelayMs = Math.max(0, deps.retryBaseDelayMs ?? 0);
  const endpoints = [deps.overpassUrl, ...(deps.fallbackUrls ?? [])];
  return async (query) => {
    // #1020: POST the query as a form body. The public Overpass instances
    // reject the long GET `?data=` form (406/502/504); POST answers 200.
    const init = {
      method: 'POST' as const,
      headers: {
        Accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': USER_AGENT,
      },
      body: new URLSearchParams({ data: query }).toString(),
    };
    // #1023: the public instance answers 502 "at capacity" when overloaded.
    // Retry those statuses with backoff on each endpoint, then move on to
    // the next (fallback) endpoint. Timeouts / other failures are not
    // retried on the same endpoint (bounded tick time) but do fall back.
    let lastError: unknown;
    let tries = 0;
    for (const url of endpoints) {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt > 0) await sleep(overpassBackoffMs(attempt - 1, baseDelayMs, random()));
        tries++;
        try {
          return parseOverpassElements(await requestJson(fetchImpl, 'Overpass', url, deps.httpTimeoutMs, init));
        } catch (error) {
          lastError = error;
          const retryable =
            error instanceof NeighbourhoodSourceError &&
            error.status !== undefined &&
            OVERPASS_RETRYABLE_STATUSES.has(error.status);
          if (!retryable) break;
        }
      }
    }
    if (tries === 1) throw lastError;
    const message = lastError instanceof Error ? lastError.message : 'Overpass: request failed';
    const status = lastError instanceof NeighbourhoodSourceError ? lastError.status : undefined;
    // Never a URL in the message (see NeighbourhoodSourceError).
    throw new NeighbourhoodSourceError(
      `${message} (after ${tries} attempts across ${endpoints.length} endpoint${endpoints.length === 1 ? '' : 's'})`,
      { cause: lastError, ...(status === undefined ? {} : { status }) },
    );
  };
}

/** Overpass QL: every amenity=school in the bbox (south,west,north,east). */
export function osmSchoolsQuery(bbox: string, timeoutS: number): string {
  return `[out:json][timeout:${timeoutS}];nwr["amenity"="school"](${bbox});out center tags;`;
}

export interface SchoolDirectoryProviderDeps {
  readonly fetchRows: SocrataRowsFetcher;
  readonly schoolsDatasetId: string;
  readonly communityBoundariesDatasetId: string;
  readonly dedupeRadiusM: number;
  /** Absent → City + authority list only (no OSM call). */
  readonly osm?: { readonly fetch: OverpassFetcher; readonly query: string };
}

/**
 * #774 school directory: City Schools + Alberta authority list (+ OSM when
 * configured), merged by `buildSchoolDirectory`. Any source failing fails
 * the refresh (the job keeps the previous directory) — a partial merge
 * would silently drop or retype schools.
 */
export function createSchoolDirectoryProvider<TImpl extends 'free-public' | 'calgary-open-data'>(
  implementation: TImpl,
  deps: SchoolDirectoryProviderDeps,
): NeighbourhoodProvider<SchoolRecord, TImpl> {
  return {
    implementation,
    async fetchAll() {
      const [cityRows, boundaries, osmElements] = await Promise.all([
        deps.fetchRows(deps.schoolsDatasetId),
        deps.fetchRows(deps.communityBoundariesDatasetId),
        deps.osm ? deps.osm.fetch(deps.osm.query) : Promise.resolve([] as readonly OsmElement[]),
      ]);
      if (cityRows.length === 0) throw new Error('City Schools dataset returned no rows');
      return buildSchoolDirectory({
        cityRows,
        osmElements,
        boundaries,
        dedupeRadiusM: deps.dedupeRadiusM,
      });
    },
  };
}

/**
 * #775 school designations from the boards' published notices (curated
 * list). No outside call. An invalid entry throws and an empty list is an
 * empty snapshot — either way the refresh keeps the stored designations.
 */
export function createBoardPublishedDesignationProvider(
  entries: readonly CuratedDesignation[] = BOARD_PUBLISHED_DESIGNATIONS,
): NeighbourhoodProvider<SchoolDesignationRecord, 'board-published'> {
  return {
    implementation: 'board-published',
    fetchAll: async () => buildDesignationRecords(entries),
  };
}

/**
 * #776 school ratings from the published reports (curated list). No outside
 * call. Fraser entries are kept only when `fraserEnabled`. An invalid entry
 * throws and an empty list is an empty snapshot — either way the refresh
 * keeps the stored ratings.
 */
export function createPublishedReportsRatingsProvider(
  options: { readonly fraserEnabled: boolean },
  entries: readonly CuratedSchoolRating[] = PUBLISHED_SCHOOL_RATINGS,
): SchoolRatingsProvider {
  return {
    implementation: 'published-reports',
    fetchAll: async () => buildRatingRecords(entries, options),
  };
}

/**
 * #776 free reviews: the link is built per school at read time
 * (`lib/school-ratings.ts` createMapsReviewsLinker) — nothing to fetch or store.
 */
export function createMapsLinkReviewsProvider(): ReviewsProvider {
  return { implementation: 'maps-link', storesNothing: true, fetchAll: async () => [] };
}

/** First GeoJSON geometry value in a row (`point`, `multipolygon`, `the_geom`, ...). */
function geometryOf(row: Record<string, unknown>): { type: string } | null {
  for (const value of Object.values(row)) {
    if (typeof value !== 'object' || value === null) continue;
    const type = (value as { type?: unknown }).type;
    if (typeof type === 'string' && Array.isArray((value as { coordinates?: unknown }).coordinates)) {
      return value as { type: string };
    }
  }
  return null;
}

/**
 * One representative point for any row (#777): a Point / lat-lng fields as
 * is, a polygon's interior point, a line's middle vertex.
 */
export function representativePoint(row: Record<string, unknown>): { lat: number; lng: number } | null {
  const point = pointOf(row);
  if (point) return point;
  const geometry = geometryOf(row);
  if (!geometry) return null;
  const p =
    geometry.type === 'Polygon' || geometry.type === 'MultiPolygon'
      ? parcelInteriorPoint(geometry)
      : geometry.type === 'LineString' || geometry.type === 'MultiLineString'
        ? lineRepresentativePoint(geometry)
        : null;
  return p ? { lat: p.lat, lng: p.lon } : null;
}

/** One configured category's rows → amenity records (de-duplicated by id). */
export function mapCategoryRows(
  category: AmenityCategoryConfig,
  rows: readonly Record<string, unknown>[],
): AmenityRecord[] {
  const seen = new Set<string>();
  const out: AmenityRecord[] = [];
  for (const row of rows) {
    const point = representativePoint(row);
    if (!point) continue;
    const name = (category.nameField ? str(row[category.nameField]) : null) ?? category.label;
    const sourceId = category.idField ? str(row[category.idField]) : null;
    // No stable id field: name + rounded location identify a row.
    const externalId = (
      sourceId
        ? `${category.key}|${sourceId}`
        : `${category.key}|${name}|${point.lat.toFixed(5)},${point.lng.toFixed(5)}`
    ).toLowerCase();
    if (seen.has(externalId)) continue;
    seen.add(externalId);
    out.push({
      externalId,
      category: category.key,
      name,
      communityCode: str(row['comm_code']),
      lat: point.lat,
      lng: point.lng,
      data: { address: str(row['address']) ?? str(row['parcel_location']) },
    });
  }
  return out;
}

/** A configured category returned nothing — fail the refresh (keep old data). */
export class EmptyAmenityCategoryError extends Error {
  constructor(category: string) {
    super(`amenity category ${category} returned no usable rows`);
    this.name = 'EmptyAmenityCategoryError';
  }
}

/** #690 rule: residential class + established community structure. */
function isEstablished(
  row: Record<string, unknown>,
  communityClass: string,
  structures: ReadonlySet<string>,
): boolean {
  return (
    str(row['class'])?.toUpperCase() === communityClass.toUpperCase() &&
    structures.has(str(row['comm_structure'])?.toUpperCase() ?? '')
  );
}

export interface CalgaryAmenitiesDeps {
  readonly fetchRows: SocrataRowsFetcher;
  readonly categories: readonly AmenityCategoryConfig[];
  readonly communityPointsDatasetId: string;
  readonly communityBoundariesDatasetId: string;
  readonly publicTreesDatasetId: string;
  readonly communityClass: string;
  readonly communityStructures: readonly string[];
}

/**
 * Per established community: City public trees per hectare of community
 * area, as one `tree-cover` record located at the community centre. It is a
 * count of City-maintained trees, not a measured canopy.
 */
async function fetchTreeCover(deps: CalgaryAmenitiesDeps): Promise<AmenityRecord[]> {
  const structures = new Set(deps.communityStructures.map((s) => s.toUpperCase()));
  const [points, boundaries, treeCounts] = await Promise.all([
    deps.fetchRows(deps.communityPointsDatasetId),
    deps.fetchRows(deps.communityBoundariesDatasetId),
    deps.fetchRows(deps.publicTreesDatasetId, {
      select: 'comm_code, count(*) AS trees',
      group: 'comm_code',
    }),
  ]);
  const areaByCode = new Map<string, number>();
  for (const row of boundaries) {
    const code = str(row['comm_code'])?.toUpperCase();
    const area = polygonAreaM2(geometryOf(row));
    if (code && area > 0) areaByCode.set(code, area);
  }
  const treesByCode = new Map<string, number>();
  for (const row of treeCounts) {
    const code = str(row['comm_code'])?.toUpperCase();
    const trees = num(row['trees']);
    if (code && trees !== null) treesByCode.set(code, trees);
  }
  const out: AmenityRecord[] = [];
  for (const row of points) {
    const code = str(row['comm_code'])?.toUpperCase();
    const name = str(row['name']);
    if (!code || !name || !isEstablished(row, deps.communityClass, structures)) continue;
    const point = pointOf(row);
    const areaM2 = areaByCode.get(code);
    if (!point || !areaM2) continue;
    const publicTrees = treesByCode.get(code) ?? 0;
    const areaHa = areaM2 / 10_000;
    out.push({
      externalId: `${TREE_COVER_CATEGORY}|${code}`.toLowerCase(),
      category: TREE_COVER_CATEGORY,
      name,
      communityCode: code,
      lat: point.lat,
      lng: point.lng,
      data: {
        slug: toSlug(name),
        publicTrees,
        areaHa: Math.round(areaHa * 10) / 10,
        treesPerHa: Math.round((publicTrees / areaHa) * 10) / 10,
      },
    });
  }
  return out;
}

/**
 * City of Calgary open data → amenities (#777): one dataset (+ optional SoQL
 * filter) per configured category, plus per-community public-tree cover.
 * Any category coming back empty fails the whole refresh, so a broken
 * dataset never prunes that category's existing rows.
 */
export function createCalgaryAmenitiesProvider(deps: CalgaryAmenitiesDeps): AmenitiesProvider {
  return {
    implementation: 'calgary-open-data',
    async fetchAll() {
      const out: AmenityRecord[] = [];
      for (const category of deps.categories) {
        const rows = await deps.fetchRows(
          category.datasetId,
          category.where ? { where: category.where } : {},
        );
        const records = mapCategoryRows(category, rows);
        if (records.length === 0) throw new EmptyAmenityCategoryError(category.key);
        out.push(...records);
      }
      const treeCover = await fetchTreeCover(deps);
      if (treeCover.length === 0) throw new EmptyAmenityCategoryError(TREE_COVER_CATEGORY);
      out.push(...treeCover);
      return out;
    },
  };
}

export interface StraightLineCommuteDeps {
  readonly fetchRows: SocrataRowsFetcher;
  readonly communityPointsDatasetId: string;
  readonly communityClass: string;
  readonly communityStructures: readonly string[];
  readonly destination: { readonly name: string; readonly lat: number; readonly lng: number };
}

/**
 * Straight-line distance from each established community's centre (City
 * "Community Points") to the configured destination. Established infill
 * communities only (#690 rule: residential + configured structures).
 */
export function createStraightLineCommuteProvider(deps: StraightLineCommuteDeps): CommuteProvider {
  const structures = new Set(deps.communityStructures.map((s) => s.toUpperCase()));
  return {
    implementation: 'straight-line',
    async fetchAll() {
      const rows = await deps.fetchRows(deps.communityPointsDatasetId);
      const out: CommunityMetricRecord[] = [];
      for (const row of rows) {
        const code = str(row['comm_code']);
        if (!code) continue;
        if (str(row['class'])?.toUpperCase() !== deps.communityClass.toUpperCase()) continue;
        if (!structures.has(str(row['comm_structure'])?.toUpperCase() ?? '')) continue;
        const point = pointOf(row);
        if (!point) continue;
        const meters = haversineMeters(
          { lat: point.lat, lon: point.lng },
          { lat: deps.destination.lat, lon: deps.destination.lng },
        );
        out.push({
          externalId: code,
          communityCode: code,
          lat: point.lat,
          lng: point.lng,
          data: {
            communityName: str(row['name']),
            destination: deps.destination.name,
            straightLineKm: Math.round(meters / 100) / 10,
          },
        });
      }
      return out;
    },
  };
}

export interface NeighbourhoodProviderFactoryDeps {
  /** Injectable transport (tests); defaults to global fetch. */
  readonly fetchImpl?: FetchLike;
}

/**
 * Builds the six providers from config. The ONLY place an implementation is
 * chosen — switching one is a config change (test/neighbourhood-data
 * .providers.test.ts).
 */
export function createNeighbourhoodProviders(
  config: NeighbourhoodDataConfig,
  deps: NeighbourhoodProviderFactoryDeps = {},
): NeighbourhoodProviders {
  const fetchRows = createSocrataRowsFetcher({
    socrataBaseUrl: config.socrataBaseUrl,
    httpTimeoutMs: config.httpTimeoutMs,
    maxRows: config.maxRows,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  // #1020: the amenity datasets carry large geometries; their own timeout.
  const amenityFetchRows = createSocrataRowsFetcher({
    socrataBaseUrl: config.socrataBaseUrl,
    httpTimeoutMs: config.amenitiesHttpTimeoutMs,
    maxRows: config.maxRows,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const p = config.providers;
  const schoolDeps: SchoolDirectoryProviderDeps = {
    fetchRows,
    schoolsDatasetId: config.schoolsDatasetId,
    communityBoundariesDatasetId: config.communityBoundariesDatasetId,
    dedupeRadiusM: config.schoolDedupeRadiusM,
  };
  const overpass = createOverpassFetcher({
    overpassUrl: config.osmOverpassUrl,
    fallbackUrls: config.osmOverpassFallbackUrls,
    httpTimeoutMs: config.osmHttpTimeoutMs,
    retryAttempts: config.osmRetryAttempts,
    retryBaseDelayMs: config.osmRetryBaseDelayMs,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  return {
    schoolDirectory:
      p.schoolDirectory === 'free-public'
        ? createSchoolDirectoryProvider('free-public', {
            ...schoolDeps,
            osm: {
              fetch: overpass,
              query: osmSchoolsQuery(config.osmBbox, Math.ceil(config.osmHttpTimeoutMs / 1000)),
            },
          })
        : p.schoolDirectory === 'calgary-open-data'
          ? createSchoolDirectoryProvider('calgary-open-data', schoolDeps)
          : noneProvider(),
    schoolDesignation:
      p.schoolDesignation === 'board-published'
        ? createBoardPublishedDesignationProvider()
        : noneProvider(),
    schoolRatings:
      p.schoolRatings === 'published-reports'
        ? createPublishedReportsRatingsProvider({ fraserEnabled: config.schoolRatingsFraserEnabled })
        : noneProvider(),
    reviews: p.reviews === 'maps-link' ? createMapsLinkReviewsProvider() : noneProvider(),
    amenities:
      p.amenities === 'calgary-open-data'
        ? createCalgaryAmenitiesProvider({
            fetchRows: amenityFetchRows,
            categories: config.amenityCategories,
            communityPointsDatasetId: config.communityPointsDatasetId,
            communityBoundariesDatasetId: config.communityBoundariesDatasetId,
            publicTreesDatasetId: config.publicTreesDatasetId,
            communityClass: config.communityClass,
            communityStructures: config.communityStructures,
          })
        : noneProvider(),
    commute:
      p.commute === 'straight-line'
        ? createStraightLineCommuteProvider({
            fetchRows,
            communityPointsDatasetId: config.communityPointsDatasetId,
            communityClass: config.communityClass,
            communityStructures: config.communityStructures,
            destination: config.commuteDestination,
          })
        : noneProvider(),
  };
}
