import { Connection } from './connection';
import type { Holding, Network } from './types';

const UPDATE_SHAPES = {
  'ledger-effects': { name: 'TRANSACTION_SHAPE_LEDGER_EFFECTS', maxPageSize: 500 },
  'acs-delta': { name: 'TRANSACTION_SHAPE_ACS_DELTA', maxPageSize: 2000 },
};

/** A client for a separately issued Loop read-only key. No signer or wallet session is needed. */
export class ReadOnlyLoopSDK {
  readonly #apiKey: string;
  readonly #apiUrl: string;

  constructor({ apiKey, apiUrl, network }: { apiKey: string; apiUrl?: string; network?: Network }) {
    if (!apiKey.startsWith('loop_ro_')) throw new Error('A Loop read-only API key is required');
    this.#apiKey = apiKey;
    this.#apiUrl = new Connection({ apiUrl, network }).apiUrl.replace(/\/$/, '');
  }

  getHolding(): Promise<Holding[]> {
    return this.read('/holding');
  }

  getActiveContracts(filter: { templateId?: string; interfaceId?: string }): Promise<unknown[]> {
    if (!filter.templateId && !filter.interfaceId) throw new Error('templateId or interfaceId is required');
    const query = new URLSearchParams();
    if (filter.templateId) query.set('templateId', filter.templateId);
    if (filter.interfaceId) query.set('interfaceId', filter.interfaceId);
    return this.read(`/active-contracts?${query}`);
  }

  getLatestPrunedOffsets(): Promise<{
    participantPrunedUpToInclusive: number;
    allDivulgedContractsPrunedUpToInclusive: number;
  }> {
    return this.readLedger('get', '/v2/state/latest-pruned-offsets');
  }

  getLedgerEnd(): Promise<{ offset: number }> {
    return this.readLedger('get', '/v2/state/ledger-end');
  }

  getUpdatesPage({
    partyId,
    beginOffsetExclusive,
    endOffsetInclusive,
    pageSize,
    transactionShape = 'ledger-effects',
    descendingOrder,
    pageToken,
  }: {
    partyId: string;
    beginOffsetExclusive?: number;
    endOffsetInclusive: number;
    pageSize?: number;
    transactionShape?: 'ledger-effects' | 'acs-delta';
    descendingOrder?: boolean;
    pageToken?: string | null;
  }): Promise<{
    updates: unknown[];
    nextPageToken?: string | null;
    lowestPageOffsetExclusive?: number;
    highestPageOffsetInclusive?: number;
  }> {
    if (!partyId) throw new Error('partyId is required');
    if (endOffsetInclusive === undefined) throw new Error('endOffsetInclusive is required');
    if (!Number.isSafeInteger(endOffsetInclusive) || endOffsetInclusive < 0) {
      throw new Error('endOffsetInclusive must be a non-negative integer');
    }
    if (beginOffsetExclusive !== undefined
      && (!Number.isSafeInteger(beginOffsetExclusive) || beginOffsetExclusive < 0)) {
      throw new Error('beginOffsetExclusive must be a non-negative integer');
    }
    if (!Object.prototype.hasOwnProperty.call(UPDATE_SHAPES, transactionShape)) {
      throw new Error('transactionShape must be ledger-effects or acs-delta');
    }
    const shape = UPDATE_SHAPES[transactionShape];
    const size = pageSize ?? shape.maxPageSize;
    if (!Number.isInteger(size) || size < 1 || size > shape.maxPageSize) {
      throw new Error(`pageSize must be an integer from 1 to ${shape.maxPageSize}`);
    }
    const body: Record<string, unknown> = {
      endOffsetInclusive,
      maxPageSize: size,
      updateFormat: {
        includeTransactions: {
          transactionShape: shape.name,
          eventFormat: {
            filtersByParty: {
              [partyId]: {
                cumulative: [{ identifierFilter: { WildcardFilter: { value: { includeCreatedEventBlob: false } } } }],
              },
            },
            verbose: false,
          },
        },
      },
    };
    if (beginOffsetExclusive !== undefined) body.beginOffsetExclusive = beginOffsetExclusive;
    if (descendingOrder !== undefined) body.descendingOrder = descendingOrder;
    if (pageToken) body.pageToken = pageToken;
    return this.readLedger('post', '/v2/updates/get-updates-page', body);
  }

  private async read<T>(resource: string): Promise<T> {
    const response = await fetch(`${this.#apiUrl}/api/v1/.connect/pair/account${resource}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.#apiKey}` },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`Loop read failed (${response.status})`);
    return response.json();
  }

  private async readLedger<T>(
    requestMethod: 'get' | 'post',
    resource: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const response = await fetch(`${this.#apiUrl}/api/v1/.connect/ledger-api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.#apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestMethod, resource, body }),
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`Loop read failed (${response.status})`);
    return response.json();
  }
}
