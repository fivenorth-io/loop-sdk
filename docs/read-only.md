# Read-only API keys

Use `ReadOnlyLoopSDK` to read wallet balances, active contracts, and ledger
history with a read-only API key. No signing key, wallet popup, or `connect()`
call is needed.

Available from SDK 0.17.0. Read-only keys must be enabled for the Loop environment
you use.

## Get a key

Create the key in the Loop wallet under Settings > Wallet > Read-only API key.
The key is shown only once, so copy it into your service's secret configuration.
The same card shows when the key expires and lets you replace or revoke it.

A regular SDK key or a read-only key cannot create or revoke keys. The wallet
calls these endpoints with your signed-in session:

| Action | Request |
| --- | --- |
| Check whether a key exists | `GET /api/v1/profile/read-only-api-key` |
| Create or replace a key | `POST /api/v1/profile/read-only-api-key` |
| Revoke a key | `DELETE /api/v1/profile/read-only-api-key` |

Creating a key returns `api_key`, `party_id`, and `expires_at`. You cannot
retrieve the key later.

## Read balances and contracts

```ts
import { ReadOnlyLoopSDK } from '@fivenorth/loop-sdk/server';

const apiKey = process.env.LOOP_READ_ONLY_API_KEY;
if (!apiKey) throw new Error('LOOP_READ_ONLY_API_KEY is required');

const client = new ReadOnlyLoopSDK({
  apiKey,
  network: 'devnet', // or 'mainnet', 'testnet', 'local'
});

const balances = await client.getHolding();
const contracts = await client.getActiveContracts({
  interfaceId: '#splice-api-token-holding-v1:Splice.Api.Token.HoldingV1:Holding',
});
```

The client is also exported from `@fivenorth/loop-sdk`. You can supply `apiUrl`
to use a custom API address. Active-contract queries require a `templateId` or
`interfaceId`. See the [API reference](api-reference.md#readonlyloopsdk).

The key can read only its wallet's holdings, active contracts, and ledger history.
It cannot sign messages, submit transactions, or access another wallet.

## Read ledger history

Available from SDK 0.18.0.

Pass your wallet's party ID as `partyId`; the wallet shows it under Receive as Your
Party ID. Call `getLatestPrunedOffsets()` first and start after
`participantPrunedUpToInclusive`. Earlier updates have been pruned, and requests
that start before that offset are refused. Use `getLedgerEnd()` for the required
end offset, then request pages until `nextPageToken` is null or missing.

```ts
const partyId = process.env.LOOP_PARTY_ID;
if (!partyId) throw new Error('LOOP_PARTY_ID is required');

const { participantPrunedUpToInclusive } = await client.getLatestPrunedOffsets();
const { offset } = await client.getLedgerEnd();
const updates: unknown[] = [];
let pageToken: string | null = null;

do {
  const page = await client.getUpdatesPage({
    partyId,
    beginOffsetExclusive: participantPrunedUpToInclusive,
    endOffsetInclusive: offset,
    pageToken,
  });
  updates.push(...page.updates);
  pageToken = page.nextPageToken ?? null;
  if (pageToken) await new Promise((resolve) => setTimeout(resolve, 3000));
} while (pageToken);
```

Send the same party, offsets, `pageSize`, `transactionShape`, and `descendingOrder`
with each `pageToken`. A page over 8 MiB fails with `400`. Ask again without
`pageToken` and with a smaller `pageSize`, starting after the previous page's
`highestPageOffsetInclusive` (or at the original start). In descending order, end
at the previous page's `lowestPageOffsetExclusive` instead.

A later run can start after the end offset it used last time. Ledger requests are
limited to three in a row, then one every three seconds. For a long history, store
each page as it arrives instead of keeping every update in memory.

On mainnet, Loop's participant node keeps about the last 30 days of updates. Older
updates cannot be read, and there is no backfill.

Keys created before ledger history was added get `403` from these methods. Create a
new key to read ledger history.

## Replace or revoke a key

- Each user has one active read-only key, valid for 90 days.
- Replace it before the returned `expires_at` timestamp.
- A replacement immediately invalidates the old key. Update your service's secret
  and create a new client with the replacement.
- Revoke the key when access is no longer needed.
- These actions do not affect your regular SDK credentials.

The SDK does not renew keys automatically.

## Handle errors

Failed API requests throw `Error("Loop read failed (<status>)")`.

| Status | What to do |
| --- | --- |
| `400` | Check for a start before the pruned offset, another party's ID, or a page over 8 MiB. Ledger errors also come back as `400`, so retry later when the request is right. |
| `401` | Check whether the key expired, was replaced, or was revoked. |
| `403` | Check that you are requesting an allowed read operation. For ledger history, create a new key. |
| `429` | Slow down requests and retry later. |
| `5xx` | Retry later or contact support if the problem continues. |

Handle failures in your polling job. The client does not automatically retry or
set a request timeout. Space active-contract requests at least three seconds apart.

## Compare balances

Use the instrument admin and ID to identify a token; symbols alone may not be
unique. Keep locked and unlocked amounts separate. Separate requests may reflect
different points in time.

Before relying on results for reconciliation, verify the tokens you need and
compare with known holdings. For large wallets, confirm that the results include
all holdings; a successful response alone does not establish completeness.
