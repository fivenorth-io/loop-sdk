import { afterEach, expect, test } from 'bun:test';
import { ReadOnlyLoopSDK } from '../src/read-only';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test('reads holdings and filtered ACS with only a read-only key', async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, options?: RequestInit) => {
    calls.push(String(url));
    expect(options?.method).toBe('GET');
    expect(options?.headers).toEqual({ Authorization: 'Bearer loop_ro_test' });
    expect(options?.credentials).toBe('omit');
    expect(options?.redirect).toBe('error');
    return Response.json([{ amount: '12' }]);
  }) as typeof fetch;
  const client = new ReadOnlyLoopSDK({ apiKey: 'loop_ro_test', apiUrl: 'https://loop.test/' });
  expect(await client.getHolding()).toEqual([{ amount: '12' }]);
  await client.getActiveContracts({ interfaceId: '#token:Holding' });
  expect(calls).toEqual([
    'https://loop.test/api/v1/.connect/pair/account/holding',
    'https://loop.test/api/v1/.connect/pair/account/active-contracts?interfaceId=%23token%3AHolding',
  ]);
});

test('rejects missing filters and propagates revoked-key errors', async () => {
  expect(() => new ReadOnlyLoopSDK({ apiKey: 'ordinary-session-token' })).toThrow();
  const client = new ReadOnlyLoopSDK({ apiKey: 'loop_ro_revoked' });
  expect(() => client.getActiveContracts({})).toThrow('templateId or interfaceId is required');
  globalThis.fetch = (async () => new Response('', { status: 401 })) as typeof fetch;
  await expect(client.getHolding()).rejects.toThrow('Loop read failed (401)');
});

test('reads pruned offsets and ledger end through the ledger proxy', async () => {
  const requests: unknown[] = [];
  globalThis.fetch = (async (url: string | URL | Request, options?: RequestInit) => {
    expect(String(url)).toBe('https://loop.test/api/v1/.connect/ledger-api');
    expect(options?.method).toBe('POST');
    expect(options?.headers).toEqual({ Authorization: 'Bearer loop_ro_test', 'Content-Type': 'application/json' });
    expect(options?.credentials).toBe('omit');
    expect(options?.redirect).toBe('error');
    expect(options?.cache).toBe('no-store');
    requests.push(JSON.parse(String(options?.body)));
    return Response.json({ offset: 42 });
  }) as typeof fetch;
  const client = new ReadOnlyLoopSDK({ apiKey: 'loop_ro_test', apiUrl: 'https://loop.test/' });
  await client.getLatestPrunedOffsets();
  expect(await client.getLedgerEnd()).toEqual({ offset: 42 });
  expect(requests).toEqual([
    { requestMethod: 'get', resource: '/v2/state/latest-pruned-offsets' },
    { requestMethod: 'get', resource: '/v2/state/ledger-end' },
  ]);
});

test('requests update pages for the given party with optional fields only when set', async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, options?: RequestInit) => {
    const request = JSON.parse(String(options?.body));
    expect(request.requestMethod).toBe('post');
    expect(request.resource).toBe('/v2/updates/get-updates-page');
    bodies.push(request.body);
    return Response.json({ updates: [{ update: {} }], nextPageToken: 'next' });
  }) as typeof fetch;
  const client = new ReadOnlyLoopSDK({ apiKey: 'loop_ro_test', apiUrl: 'https://loop.test' });
  const page = await client.getUpdatesPage({ partyId: 'alice::1220', endOffsetInclusive: 90 });
  expect(page).toEqual({ updates: [{ update: {} }], nextPageToken: 'next' });
  await client.getUpdatesPage({
    partyId: 'alice::1220',
    transactionShape: 'acs-delta',
    beginOffsetExclusive: 0,
    endOffsetInclusive: 90,
    descendingOrder: false,
    pageToken: 'next',
  });
  await client.getUpdatesPage({ partyId: 'alice::1220', endOffsetInclusive: 90, pageSize: 1, pageToken: null });
  const updateFormat = (transactionShape: string) => ({
    includeTransactions: {
      transactionShape,
      eventFormat: {
        filtersByParty: {
          'alice::1220': {
            cumulative: [{ identifierFilter: { WildcardFilter: { value: { includeCreatedEventBlob: false } } } }],
          },
        },
        verbose: false,
      },
    },
  });
  expect(bodies).toEqual([
    { endOffsetInclusive: 90, maxPageSize: 500, updateFormat: updateFormat('TRANSACTION_SHAPE_LEDGER_EFFECTS') },
    {
      maxPageSize: 2000,
      updateFormat: updateFormat('TRANSACTION_SHAPE_ACS_DELTA'),
      beginOffsetExclusive: 0,
      endOffsetInclusive: 90,
      descendingOrder: false,
      pageToken: 'next',
    },
    { endOffsetInclusive: 90, maxPageSize: 1, updateFormat: updateFormat('TRANSACTION_SHAPE_LEDGER_EFFECTS') },
  ]);
});

test('rejects a missing party or out-of-range page size and propagates 403', async () => {
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    return Response.json({ error: { code: 4100, message: 'Create a new read-only key' } }, { status: 403 });
  }) as typeof fetch;
  const client = new ReadOnlyLoopSDK({ apiKey: 'loop_ro_old' });
  const request = { partyId: 'alice::1220', endOffsetInclusive: 90 };
  expect(() => client.getUpdatesPage({} as typeof request)).toThrow('partyId is required');
  expect(() => client.getUpdatesPage({ ...request, pageSize: 501 }))
    .toThrow('pageSize must be an integer from 1 to 500');
  expect(() => client.getUpdatesPage({ ...request, pageSize: 0 })).toThrow('from 1 to 500');
  expect(() => client.getUpdatesPage({ ...request, pageSize: 2.5 })).toThrow('from 1 to 500');
  expect(() => client.getUpdatesPage({ ...request, transactionShape: 'acs-delta', pageSize: 2001 }))
    .toThrow('from 1 to 2000');
  expect(() => client.getUpdatesPage({ ...request, transactionShape: 'ACS_DELTA' as 'acs-delta' }))
    .toThrow('transactionShape must be ledger-effects or acs-delta');
  expect(() => client.getUpdatesPage({ ...request, transactionShape: 'toString' as 'acs-delta' }))
    .toThrow('transactionShape must be ledger-effects or acs-delta');
  expect(requests).toBe(0);
  await expect(client.getUpdatesPage(request)).rejects.toThrow('Loop read failed (403)');
  expect(requests).toBe(1);
});

test('throws before sending when an offset is missing or not a non-negative integer', () => {
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    return Response.json({ updates: [] });
  }) as typeof fetch;
  const client = new ReadOnlyLoopSDK({ apiKey: 'loop_ro_test' });
  const partyId = 'alice::1220';
  expect(() => client.getUpdatesPage({ partyId } as { partyId: string; endOffsetInclusive: number }))
    .toThrow('endOffsetInclusive is required');
  for (const offset of [-1, 1.5, NaN, 2 ** 53, null, '90'] as unknown as number[]) {
    expect(() => client.getUpdatesPage({ partyId, endOffsetInclusive: offset }))
      .toThrow('endOffsetInclusive must be a non-negative integer');
    expect(() => client.getUpdatesPage({ partyId, beginOffsetExclusive: offset, endOffsetInclusive: 90 }))
      .toThrow('beginOffsetExclusive must be a non-negative integer');
  }
  expect(requests).toBe(0);
});
