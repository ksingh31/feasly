/**
 * Neighbourhood providers (#773): free implementations parse City open data,
 * and switching an implementation is config-only (AC2).
 */
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import {
  createNeighbourhoodProviders,
  createOverpassFetcher,
  createSocrataRowsFetcher,
  isNeighbourhoodProviderName,
  NeighbourhoodSourceError,
  osmSchoolsQuery,
  type FetchLike,
} from '../src/services/neighbourhood-data/providers';

const BASE_ENV = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/feasly',
} as NodeJS.ProcessEnv;

const SCHOOL_ROWS = [
  {
    board: 'The Calgary School Division',
    name: 'Altadore School',
    address_ab: '4506 16 ST SW',
    postal_cod: 'T2T4H9',
    phone_no: '(403) 000-0000',
    email: 'school@example.org',
    grades: 'Elementary',
    elem: 'Y',
    junior_h: 'N',
    senior_h: 'N',
    postsecond: 'N',
    global_id: '{A1}',
    point: { type: 'Point', coordinates: [-114.098, 51.012] },
  },
  { name: 'No id school' },
];

/** Community Services rows (the fake ignores $where; the parser keeps every row). */
const AMENITY_ROWS = [
  {
    type: 'Library',
    name: 'Memorial Park Library',
    address: '2nd St SW',
    comm_code: 'BLN',
    point: { type: 'Point', coordinates: [-114.069, 51.041] },
  },
  // Exact duplicate — kept once.
  {
    type: 'Library',
    name: 'Memorial Park Library',
    address: '2nd St SW',
    comm_code: 'BLN',
    point: { type: 'Point', coordinates: [-114.069, 51.041] },
  },
  // No geometry — dropped.
  { type: 'Library', name: 'Nowhere Library' },
];

const COMMUNITY_ROWS = [
  {
    class: 'Residential',
    comm_code: 'ALT',
    name: 'ALTADORE',
    comm_structure: '1950s',
    latitude: '51.0137',
    longitude: '-114.0983',
  },
  // Newer community → excluded by the #690 rule.
  {
    class: 'Residential',
    comm_code: 'CRA',
    name: 'CRANSTON',
    comm_structure: 'BUILDING OUT',
    latitude: '50.88',
    longitude: '-113.96',
  },
  // Industrial → excluded.
  {
    class: 'Industrial',
    comm_code: 'FAI',
    name: 'FAIRVIEW INDUSTRIAL',
    comm_structure: 'INNER CITY',
    latitude: '50.98',
    longitude: '-114.05',
  },
];

const OVERPASS = { elements: [] };

function fakeFetch(byDataset: Record<string, unknown>): { fetchImpl: FetchLike; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    urls.push(url);
    const dataset = Object.keys(byDataset).find(
      (id) => url.includes(`/resource/${id}.json`) || (id === 'overpass' && url.includes('overpass')),
    );
    return {
      ok: dataset !== undefined,
      status: dataset ? 200 : 404,
      json: async () => (dataset ? byDataset[dataset] : {}),
    };
  };
  return { fetchImpl, urls };
}

/** ~1 km (lng) x ~1.11 km (lat) box around Altadore's centre. */
const ALT_BOUNDARY = {
  type: 'MultiPolygon',
  coordinates: [[[[-114.1055, 51.0087], [-114.0911, 51.0087], [-114.0911, 51.0187], [-114.1055, 51.0187], [-114.1055, 51.0087]]]],
};

const DATASETS = {
  'fd9t-tdn2': SCHOOL_ROWS,
  'x34e-bcjz': AMENITY_ROWS,
  'j9ps-fyst': COMMUNITY_ROWS,
  'kami-qbfh': [
    {
      asset_cd: 'P1',
      site_name: 'RIVER PARK',
      the_geom: {
        type: 'MultiPolygon',
        coordinates: [[[[-114.1, 51.01], [-114.098, 51.01], [-114.098, 51.012], [-114.1, 51.012], [-114.1, 51.01]]]],
      },
    },
    { asset_cd: 'P2', site_name: 'NO GEOMETRY' },
  ],
  'bdu9-amk8': [{ asset_cd: 'PG1', point: { type: 'Point', coordinates: [-114.097, 51.013] } }],
  'qndb-27qm': [
    {
      asset_cd: 'W1',
      the_geom: { type: 'MultiLineString', coordinates: [[[-114.11, 51.01], [-114.1, 51.02], [-114.09, 51.03]]] },
    },
  ],
  'hxfu-6d96': [
    { complex_name: 'Repsol Sport Centre', point: { type: 'Point', coordinates: [-114.062, 51.037] } },
  ],
  'enr4-crti': [
    {
      off_leash_area_id: 'ALT-001',
      description: 'ALTADORE',
      multipolygon: {
        type: 'MultiPolygon',
        coordinates: [[[[-114.1, 51.015], [-114.099, 51.015], [-114.099, 51.016], [-114.1, 51.016], [-114.1, 51.015]]]],
      },
    },
  ],
  'surr-xmvs': [
    { comm_code: 'ALT', name: 'ALTADORE', multipolygon: ALT_BOUNDARY },
    { comm_code: 'CRA', name: 'CRANSTON', multipolygon: ALT_BOUNDARY },
  ],
  'tfs4-3wwa': [{ comm_code: 'ALT', trees: '4000' }, { comm_code: 'CRA', trees: '10' }, { trees: '5' }],
  overpass: OVERPASS,
};

describe('neighbourhood providers — free implementations (#773)', () => {
  it('school directory: maps City Schools rows, drops rows without an id, keeps no contact details', async () => {
    // #774: the default 'free-public' directory also types each school and
    // finds its community.
    const { fetchImpl, urls } = fakeFetch(DATASETS);
    const providers = createNeighbourhoodProviders(loadConfig(BASE_ENV).neighbourhoodData, { fetchImpl });
    const rows = await providers.schoolDirectory.fetchAll();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      externalId: 'city-a1',
      name: 'Altadore School',
      board: 'Calgary Board of Education',
      grades: 'Elementary',
      schoolType: 'public_cbe',
      communityCode: 'ALT',
      lat: 51.012,
      lng: -114.098,
      data: { address: '4506 16 ST SW', elementary: true, juniorHigh: false },
    });
    expect(JSON.stringify(rows)).not.toMatch(/@|403\)/);
    expect(urls[0]).toBe('https://data.calgary.ca/resource/fd9t-tdn2.json?$limit=50000');
    expect(urls[1]).toBe('https://data.calgary.ca/resource/surr-xmvs.json?$limit=50000');
    // #1020: the query goes in a POST body, not the URL.
    expect(urls[2]).toBe('https://overpass-api.de/api/interpreter');
  });

  it('amenities: every configured category plus per-community tree cover (#777)', async () => {
    const { fetchImpl, urls } = fakeFetch(DATASETS);
    const providers = createNeighbourhoodProviders(loadConfig(BASE_ENV).neighbourhoodData, { fetchImpl });
    const rows = await providers.amenities.fetchAll();

    const byCategory = (c: string) => rows.filter((r) => r.category === c);
    // Polygon park → interior point; name from site_name; id from asset_cd.
    expect(byCategory('parks')).toEqual([
      expect.objectContaining({ externalId: 'parks|p1', name: 'RIVER PARK', communityCode: null }),
    ]);
    const park = byCategory('parks')[0]!;
    expect(park.lat).toBeGreaterThan(51.01);
    expect(park.lat).toBeLessThan(51.012);
    // Line pathway → middle vertex.
    expect(byCategory('pathways')[0]).toMatchObject({ lat: 51.02, lng: -114.1 });
    // Playground without a name field → the category label.
    expect(byCategory('playgrounds')[0]).toMatchObject({ name: 'Playgrounds' });
    // Library from Community Services, de-duplicated, id from name + location.
    expect(byCategory('libraries')).toEqual([
      {
        externalId: 'libraries|memorial park library|51.04100,-114.06900',
        category: 'libraries',
        name: 'Memorial Park Library',
        communityCode: 'BLN',
        lat: 51.041,
        lng: -114.069,
        data: { address: '2nd St SW' },
      },
    ]);
    expect(byCategory('off-leash')[0]).toMatchObject({ externalId: 'off-leash|alt-001', name: 'ALTADORE' });
    expect(byCategory('rec-centres')).toHaveLength(1);
    expect(byCategory('pools')).toHaveLength(1);

    // Tree cover: established communities only (#690), trees / area.
    const cover = byCategory('tree-cover');
    expect(cover.map((r) => r.communityCode)).toEqual(['ALT']);
    expect(cover[0]).toMatchObject({ name: 'ALTADORE', lat: 51.0137, lng: -114.0983 });
    const data = cover[0]!.data as { slug: string; publicTrees: number; areaHa: number; treesPerHa: number };
    expect(data.slug).toBe('altadore');
    expect(data.publicTrees).toBe(4000);
    // ~1 km x ~1.11 km box ≈ 111 ha.
    expect(data.areaHa).toBeGreaterThan(100);
    expect(data.areaHa).toBeLessThan(125);
    expect(data.treesPerHa).toBeCloseTo(4000 / data.areaHa, 0);

    // SoQL filters and the grouped tree count come from config.
    expect(urls).toContain(
      `https://data.calgary.ca/resource/x34e-bcjz.json?$limit=50000&$where=${encodeURIComponent("type='Library'")}`,
    );
    expect(urls.some((u) => u.includes('/tfs4-3wwa.json') && u.includes('$group=comm_code'))).toBe(true);
  });

  it('amenities: categories are config-driven — add/remove one with env only (#777 AC3)', async () => {
    const env = {
      ...BASE_ENV,
      NEIGHBOURHOOD_AMENITY_CATEGORIES: JSON.stringify([
        { key: 'golf', label: 'Golf courses', datasetId: 'gggg-0000', nameField: 'name' },
      ]),
    } as NodeJS.ProcessEnv;
    const { fetchImpl, urls } = fakeFetch({
      ...DATASETS,
      'gggg-0000': [{ name: 'Shaganappi', point: { type: 'Point', coordinates: [-114.13, 51.04] } }],
    });
    const rows = await createNeighbourhoodProviders(loadConfig(env).neighbourhoodData, { fetchImpl })
      .amenities.fetchAll();
    expect([...new Set(rows.map((r) => r.category))]).toEqual(['golf', 'tree-cover']);
    expect(urls.some((u) => u.includes('kami-qbfh'))).toBe(false);
  });

  it('amenities: an empty category fails the refresh so old rows are kept', async () => {
    const { fetchImpl } = fakeFetch({ ...DATASETS, 'enr4-crti': [] });
    const providers = createNeighbourhoodProviders(loadConfig(BASE_ENV).neighbourhoodData, { fetchImpl });
    await expect(providers.amenities.fetchAll()).rejects.toThrow(/off-leash/);
  });

  it('rejects malformed amenity category config at startup', () => {
    const bad = (value: string) =>
      () => loadConfig({ ...BASE_ENV, NEIGHBOURHOOD_AMENITY_CATEGORIES: value } as NodeJS.ProcessEnv);
    expect(bad('not json')).toThrow(/NEIGHBOURHOOD_AMENITY_CATEGORIES/);
    expect(bad('[]')).toThrow(/NEIGHBOURHOOD_AMENITY_CATEGORIES/);
    expect(bad(JSON.stringify([{ key: 'Bad Key', label: 'x', datasetId: 'abcd-1234' }]))).toThrow(/kebab/);
    expect(bad(JSON.stringify([{ key: 'tree-cover', label: 'x', datasetId: 'abcd-1234' }]))).toThrow(/reserved/);
    expect(() =>
      loadConfig({ ...BASE_ENV, NEIGHBOURHOOD_TREE_COVER_THRESHOLDS: '20,10' } as NodeJS.ProcessEnv),
    ).toThrow(/NEIGHBOURHOOD_TREE_COVER_THRESHOLDS/);
  });

  it('commute: straight-line km from established residential communities only (#690)', async () => {
    const { fetchImpl } = fakeFetch(DATASETS);
    const providers = createNeighbourhoodProviders(loadConfig(BASE_ENV).neighbourhoodData, { fetchImpl });
    const rows = await providers.commute.fetchAll();
    expect(rows.map((r) => r.communityCode)).toEqual(['ALT']);
    const data = rows[0]!.data as { straightLineKm: number; destination: string };
    expect(data.destination).toBe('Downtown');
    // Altadore centre → City Hall is roughly 5 km in a straight line.
    expect(data.straightLineKm).toBeGreaterThan(4);
    expect(data.straightLineKm).toBeLessThan(6);
  });

  it('a Socrata error or non-array body throws (the job then keeps old data)', async () => {
    const failing = createSocrataRowsFetcher({
      socrataBaseUrl: 'https://data.example',
      httpTimeoutMs: 1_000,
      maxRows: 10,
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => [] }),
    });
    await expect(failing('abcd-1234')).rejects.toThrow(/503/);
    const notArray = createSocrataRowsFetcher({
      socrataBaseUrl: 'https://data.example',
      httpTimeoutMs: 1_000,
      maxRows: 10,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ error: true }) }),
    });
    await expect(notArray('abcd-1234')).rejects.toThrow(/not an array/);
  });

  it('#1020: Socrata failures name the dataset and the HTTP status or timeout, never the URL', async () => {
    const http = createSocrataRowsFetcher({
      socrataBaseUrl: 'https://data.example',
      httpTimeoutMs: 1_000,
      maxRows: 10,
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => [] }),
    });
    const httpError = await http('abcd-1234', { where: "x='secret'" }).catch((e: unknown) => e);
    expect(httpError).toBeInstanceOf(NeighbourhoodSourceError);
    expect((httpError as Error).message).toBe('Socrata abcd-1234: request failed: HTTP 503');

    // A fetch that only settles when aborted: the timeout fires and is reported as such.
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const abort = new Error('This operation was aborted');
          abort.name = 'AbortError';
          reject(abort);
        });
      });
    const slow = createSocrataRowsFetcher({
      socrataBaseUrl: 'https://data.example',
      httpTimeoutMs: 5,
      maxRows: 10,
      fetchImpl: hanging,
    });
    const timeout = (await slow('kami-qbfh').catch((e: unknown) => e)) as Error;
    expect(timeout.name).toBe('NeighbourhoodSourceError');
    expect(timeout.message).toBe('Socrata kami-qbfh: timed out after 5 ms');

    const network = createSocrataRowsFetcher({
      socrataBaseUrl: 'https://data.example',
      httpTimeoutMs: 1_000,
      maxRows: 10,
      fetchImpl: async () => {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      },
    });
    const netError = (await network('abcd-1234').catch((e: unknown) => e)) as Error;
    expect(netError.message).toBe('Socrata abcd-1234: network error (TypeError ECONNRESET)');
    for (const e of [httpError as Error, timeout, netError]) {
      expect(e.message).not.toMatch(/https?:|data\.example|secret/);
    }
  });

  it('#1020: Overpass query is POSTed as a form body, keeping the UA and timeout', async () => {
    const calls: Array<{ url: string; init: Parameters<FetchLike>[1] }> = [];
    const query = osmSchoolsQuery('50.84,-114.32,51.22,-113.85', 90);
    const fetchOsm = createOverpassFetcher({
      overpassUrl: 'https://overpass.example/api/interpreter',
      httpTimeoutMs: 1_000,
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, json: async () => ({ elements: [{ type: 'node', id: 1 }] }) };
      },
    });
    expect(await fetchOsm(query)).toEqual([{ type: 'node', id: 1 }]);
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe('https://overpass.example/api/interpreter');
    expect(init.method).toBe('POST');
    expect(init.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(init.headers['user-agent']).toBe('feasly-neighbourhood-refresh/1.0');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(new URLSearchParams(init.body).get('data')).toBe(query);

    const rejected = createOverpassFetcher({
      overpassUrl: 'https://overpass.example/api/interpreter',
      httpTimeoutMs: 1_000,
      fetchImpl: async () => ({ ok: false, status: 406, json: async () => ({}) }),
    });
    await expect(rejected(query)).rejects.toThrow('Overpass: request failed: HTTP 406');
  });

  describe('#1023: Overpass retry with backoff + fallback endpoints', () => {
    const PRIMARY = 'https://overpass.example/api/interpreter';
    const MIRROR = 'https://mirror.example/api/interpreter';
    const query = osmSchoolsQuery('50.84,-114.32,51.22,-113.85', 90);
    const ok = { ok: true, status: 200, json: async () => ({ elements: [{ type: 'node', id: 7 }] }) };
    const status = (code: number) => ({ ok: false, status: code, json: async () => ({}) });
    /** Scripted transport: answers in order, records each URL. */
    function scripted(responses: Array<ReturnType<typeof status> | typeof ok>) {
      const urls: string[] = [];
      const fetchImpl: FetchLike = async (url) => {
        urls.push(url);
        const next = responses.shift();
        if (!next) throw new Error('unexpected extra call');
        return next;
      };
      return { urls, fetchImpl };
    }

    it('502, 502, 200 → succeeds after backing off twice (exponential, jittered)', async () => {
      const { urls, fetchImpl } = scripted([status(502), status(502), ok]);
      const delays: number[] = [];
      const fetchOsm = createOverpassFetcher({
        overpassUrl: PRIMARY,
        httpTimeoutMs: 1_000,
        retryAttempts: 3,
        retryBaseDelayMs: 1_000,
        fetchImpl,
        sleep: async (ms) => {
          delays.push(ms);
        },
        random: () => 0.5,
      });
      expect(await fetchOsm(query)).toEqual([{ type: 'node', id: 7 }]);
      expect(urls).toEqual([PRIMARY, PRIMARY, PRIMARY]);
      // retry 0: 50–100% of 1000 → 750 at random=0.5; retry 1: of 2000 → 1500.
      expect(delays).toEqual([750, 1_500]);
    });

    it('all 502 → NeighbourhoodSourceError after N attempts, with the status kept', async () => {
      const { urls, fetchImpl } = scripted([status(502), status(503), status(502)]);
      const fetchOsm = createOverpassFetcher({
        overpassUrl: PRIMARY,
        httpTimeoutMs: 1_000,
        retryAttempts: 3,
        retryBaseDelayMs: 10,
        fetchImpl,
        sleep: async () => undefined,
      });
      const error = await fetchOsm(query).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NeighbourhoodSourceError);
      expect((error as NeighbourhoodSourceError).message).toBe(
        'Overpass: request failed: HTTP 502 (after 3 attempts across 1 endpoint)',
      );
      expect((error as NeighbourhoodSourceError).status).toBe(502);
      expect((error as Error).message).not.toMatch(/https?:/);
      expect(urls).toHaveLength(3);
    });

    it('primary exhausted → fallback answers', async () => {
      const { urls, fetchImpl } = scripted([status(502), status(429), ok]);
      const fetchOsm = createOverpassFetcher({
        overpassUrl: PRIMARY,
        fallbackUrls: [MIRROR],
        httpTimeoutMs: 1_000,
        retryAttempts: 2,
        retryBaseDelayMs: 10,
        fetchImpl,
        sleep: async () => undefined,
      });
      expect(await fetchOsm(query)).toEqual([{ type: 'node', id: 7 }]);
      expect(urls).toEqual([PRIMARY, PRIMARY, MIRROR]);
    });

    it('non-retryable failure (406 / timeout) is not retried on the same endpoint but does fall back', async () => {
      const { urls, fetchImpl } = scripted([status(406), status(400)]);
      const fetchOsm = createOverpassFetcher({
        overpassUrl: PRIMARY,
        fallbackUrls: [MIRROR],
        httpTimeoutMs: 1_000,
        retryAttempts: 3,
        retryBaseDelayMs: 10,
        fetchImpl,
        sleep: async () => {
          throw new Error('must not back off on a non-retryable status');
        },
      });
      await expect(fetchOsm(query)).rejects.toThrow(
        'Overpass: request failed: HTTP 400 (after 2 attempts across 2 endpoints)',
      );
      expect(urls).toEqual([PRIMARY, MIRROR]);
    });

    it('config drives the factory: fallback URLs, attempts and base delay', async () => {
      const env = {
        ...BASE_ENV,
        NEIGHBOURHOOD_OSM_OVERPASS_URL: 'https://overpass-primary.example/api/interpreter',
        NEIGHBOURHOOD_OSM_OVERPASS_FALLBACK_URLS: ' https://overpass-a.example/api/interpreter , https://overpass-b.example/api/interpreter',
        NEIGHBOURHOOD_OSM_RETRY_ATTEMPTS: '1',
        NEIGHBOURHOOD_OSM_RETRY_BASE_DELAY_MS: '0',
      } as NodeJS.ProcessEnv;
      const config = loadConfig(env).neighbourhoodData;
      expect(config.osmOverpassFallbackUrls).toEqual([
        'https://overpass-a.example/api/interpreter',
        'https://overpass-b.example/api/interpreter',
      ]);
      expect(loadConfig({ ...BASE_ENV, NEIGHBOURHOOD_OSM_OVERPASS_FALLBACK_URLS: 'none' } as NodeJS.ProcessEnv)
        .neighbourhoodData.osmOverpassFallbackUrls).toEqual([]);
      expect(() => loadConfig({ ...BASE_ENV, NEIGHBOURHOOD_OSM_RETRY_ATTEMPTS: '50' } as NodeJS.ProcessEnv)).toThrow();
      const overpassUrls: string[] = [];
      const fetchImpl: FetchLike = async (url) => {
        const key = Object.keys(DATASETS).find((id) => url.includes(`/resource/${id}.json`));
        if (key) return { ok: true, status: 200, json: async () => (DATASETS as Record<string, unknown>)[key] };
        overpassUrls.push(url);
        return url.includes('overpass-b')
          ? { ok: true, status: 200, json: async () => OVERPASS }
          : { ok: false, status: 502, json: async () => ({}) };
      };
      const providers = createNeighbourhoodProviders(config, { fetchImpl });
      await providers.schoolDirectory.fetchAll();
      expect(overpassUrls).toEqual([
        'https://overpass-primary.example/api/interpreter',
        'https://overpass-a.example/api/interpreter',
        'https://overpass-b.example/api/interpreter',
      ]);
    });
  });

  it('#1020: amenities requests use their own timeout (NEIGHBOURHOOD_AMENITIES_HTTP_TIMEOUT_MS)', async () => {
    const env = {
      ...BASE_ENV,
      NEIGHBOURHOOD_HTTP_TIMEOUT_MS: '60000',
      NEIGHBOURHOOD_AMENITIES_HTTP_TIMEOUT_MS: '5',
    } as NodeJS.ProcessEnv;
    const config = loadConfig(env).neighbourhoodData;
    expect(config.amenitiesHttpTimeoutMs).toBe(5);
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    const providers = createNeighbourhoodProviders(config, { fetchImpl: hanging });
    await expect(providers.amenities.fetchAll()).rejects.toThrow(
      /^Socrata kami-qbfh: timed out after 5 ms$/,
    );
  });

  it('isNeighbourhoodProviderName accepts only the six provider keys', () => {
    expect(isNeighbourhoodProviderName('school-directory')).toBe(true);
    expect(isNeighbourhoodProviderName('commute')).toBe(true);
    expect(isNeighbourhoodProviderName('schools')).toBe(false);
    expect(isNeighbourhoodProviderName(undefined)).toBe(false);
  });
});

describe('neighbourhood providers — config-only switch (#773 AC2)', () => {
  it('defaults: free implementations for directory, amenities, commute, reviews (#776 maps-link); none for the rest', () => {
    const providers = createNeighbourhoodProviders(loadConfig(BASE_ENV).neighbourhoodData);
    expect(providers.schoolDirectory.implementation).toBe('free-public');
    expect(providers.amenities.implementation).toBe('calgary-open-data');
    expect(providers.commute.implementation).toBe('straight-line');
    expect(providers.schoolDesignation.implementation).toBe('none');
    expect(providers.schoolRatings.implementation).toBe('none');
    expect(providers.reviews.implementation).toBe('maps-link');
  });

  it('changing only env/config switches the implementation — and "none" makes no outside call', async () => {
    const env = {
      ...BASE_ENV,
      NEIGHBOURHOOD_SCHOOL_DIRECTORY_PROVIDER: 'none',
      NEIGHBOURHOOD_AMENITIES_PROVIDER: 'none',
      NEIGHBOURHOOD_COMMUTE_PROVIDER: 'none',
    } as NodeJS.ProcessEnv;
    const { fetchImpl, urls } = fakeFetch(DATASETS);
    const providers = createNeighbourhoodProviders(loadConfig(env).neighbourhoodData, { fetchImpl });
    expect(providers.schoolDirectory.implementation).toBe('none');
    expect(providers.amenities.implementation).toBe('none');
    expect(providers.commute.implementation).toBe('none');
    expect(await providers.schoolDirectory.fetchAll()).toEqual([]);
    expect(urls).toHaveLength(0);
  });

  it('dataset ids come from config, not code', async () => {
    const env = { ...BASE_ENV, NEIGHBOURHOOD_SCHOOLS_DATASET_ID: 'zzzz-0000' } as NodeJS.ProcessEnv;
    const { fetchImpl, urls } = fakeFetch({ ...DATASETS, 'zzzz-0000': SCHOOL_ROWS });
    const providers = createNeighbourhoodProviders(loadConfig(env).neighbourhoodData, { fetchImpl });
    expect(await providers.schoolDirectory.fetchAll()).toHaveLength(1);
    expect(urls[0]).toContain('/resource/zzzz-0000.json');
  });

  it('rejects an unknown implementation name at startup', () => {
    const env = { ...BASE_ENV, NEIGHBOURHOOD_SCHOOL_RATINGS_PROVIDER: 'paid-vendor' } as NodeJS.ProcessEnv;
    expect(() => loadConfig(env)).toThrow(/NEIGHBOURHOOD_SCHOOL_RATINGS_PROVIDER/);
  });
});
