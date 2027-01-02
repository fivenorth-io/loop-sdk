# API Reference

This section lists public SDK APIs for dApps and server integrations.

---

## `ReadOnlyLoopSDK`

Available since 0.17.0 from `@fivenorth/loop-sdk` and `@fivenorth/loop-sdk/server`.
See the [read-only guide](read-only.md) for setup and examples.

```ts
new ReadOnlyLoopSDK({ apiKey, network?, apiUrl? })
```

| Option | Type | Description |
| --- | --- | --- |
| `apiKey` | `string` | Your read-only API key. |
| `network` | `Network` | Defaults to `main`. Supports `local`, `dev`/`devnet`, `test`/`testnet`, and `main`/`mainnet`. |
| `apiUrl` | `string` | Optional API base URL, without `/api/v1`. |

### `getHolding(): Promise<Holding[]>`

Returns the wallet's token balances, including locked/unlocked amounts and instrument identifiers.

### `getActiveContracts(filter): Promise<unknown[]>`

Returns active contracts matching the supplied filter.
`filter` accepts `templateId?: string` and `interfaceId?: string`. At least one
nonempty filter is required. If both are supplied, `templateId` takes precedence.
Consumers must inspect/narrow the returned contract structures.

### `getLatestPrunedOffsets(): Promise<{ participantPrunedUpToInclusive, allDivulgedContractsPrunedUpToInclusive }>`

Available since 0.18.0. Returns the latest pruned ledger offsets as numbers.
Updates at or before `participantPrunedUpToInclusive` can no longer be read.

### `getLedgerEnd(): Promise<{ offset }>`

Available since 0.18.0. Returns the current ledger end offset as a number.

### `getUpdatesPage(request): Promise<{ updates, nextPageToken?, lowestPageOffsetExclusive?, highestPageOffsetInclusive? }>`

Available since 0.18.0. Returns one page of the wallet's ledger updates.
`request` accepts `partyId: string`, `endOffsetInclusive: number`,
`beginOffsetExclusive?: number`, `pageSize?: number`,
`transactionShape?: 'ledger-effects' | 'acs-delta'`, `descendingOrder?: boolean`,
and `pageToken?: string | null`. `partyId` is required and must be the key's own wallet
party. `endOffsetInclusive` is required; without it there is no last page. Leave
`beginOffsetExclusive` out to start at the oldest update the node keeps; `0` or an
offset before `participantPrunedUpToInclusive` is refused. `transactionShape` defaults
to `'ledger-effects'`, which carries every event of a transaction, exercises included;
`'acs-delta'` carries only the contracts the transaction created or archived.
`pageSize` defaults to the largest allowed page: 500 for `'ledger-effects'` and 2000
for `'acs-delta'`.
To get the next page, pass `nextPageToken` as `pageToken` with the same other fields,
including `pageSize`. `nextPageToken` is null or missing on the last page. The page
covers offsets after `lowestPageOffsetExclusive` up to `highestPageOffsetInclusive`.
`updates` is an array; consumers must inspect/narrow the returned update structures.

The client has no signing, submission, connection, or key-management methods.
Unsuccessful HTTP responses throw `Error("Loop read failed (<status>)")`.
Missing filters, a missing `partyId` or `endOffsetInclusive`, an offset that is not a
non-negative integer, an invalid `pageSize` or `transactionShape`, and credentials
without the required prefix throw synchronously.
There is no built-in timeout, retry, or automatic credential renewal.

---

## `loop.getCip103Provider(options?)`

Returns the cached CIP-103 provider after initialization. Supports `request`, `on`, and `removeListener`. Optional `connectTimeoutMs` and `transactionTimeoutMs` default to 300,000 milliseconds. See the [complete provider API and examples](cip103.md).

## `loop` Object API

The main entry point of the SDK.

### `loop.init(config)`

Initializes the SDK. Must be called once during the app startup.

#### Parameters

```ts
loop.init({
    appName: string,
    network: 'local' | 'devnet' | 'mainnet',
    walletUrl?: string,
    apiUrl?: string,
    options?: {
        openMode?: 'popup' | 'tab';
        requestSigningMode?: 'popup' | 'tab'; // default: 'popup'
        redirectUrl?: string;
    },
    onAccept: (provider: Provider) => void,
    onReject: () => void,
    onTransactionUpdate?: (payload: RunTransactionResponse, message: any) => void,
    onConnectUrls?: (urls: string[]) => void,
});
```

#### Notes
- A second `init()` with the same network keeps the link or session. With another network it ends them, and the user connects again.
- `onAccept(provider)` is called when user approves via wallet.
- `onReject()` is called when user rejects, in the wallet or by closing the connect modal. It is also called when the wallet ends the session, or when a request finds that it is over.
- `onTransactionUpdate(payload)` reports transaction results with `command_id` and, when available, `submission_id`. On success it also includes `update_id` and `update_data` (ledger transaction tree); on failure it includes `status: "failed"` and `error.error_message`.
- `onConnectUrls(urls)` is for a site with its [own connect window](usage.md#your-own-connect-window). It is called with what `loop.getConnectUrls()` returns, each time there is a new link.
- `openMode` and `redirectUrl` configure connection UI behavior.
- `requestSigningMode` controls whether signing/transaction requests open the wallet dashboard automatically after you are connected (`'popup'` default or `'tab'`).

---

### `loop.connect()`

Starts the Loop Connect flow.

This will:
1. Validate or clear cached session, also one that another tab of the site has stored since. If the backend gives no answer within ten seconds, `connect()` rejects and keeps the session.
2. Request a connection ticket from backend, with the same limit.
3. Open the wallet UI (popup/tab).
4. Open a websocket waiting for approval or rejection.
5. Replace the ticket before it expires, for about ten minutes.
6. Trigger `onAccept(provider)` or `onReject()`.

---

### `loop.getConnectUrls()`

Returns the links that open the current ticket, first the one for the wallet and then the one for the old wallet when the network has it. Call it once `connect()` has resolved. Before that it throws or returns an old link.

---

### `loop.autoConnect()`

Automatically connect to the wallet and sign user in if an previous sessionis still valid. This flow will happen sitenly and won't show the QR code if user has not login yet. Therefore, this is ideal to run on pageload without disruping the dapp UI/UX.

If the backend gives no answer within ten seconds, or there is no network, it rejects and keeps the session. The next `autoConnect()` or `connect()` checks it again.

It also connects a user who approved the link while the page was away.

---

### `loop.logout()`

Disconnects the active Connect ticket when possible, also one that nobody has approved yet, clears the cached session of the whole site (localStorage), and resets internal state. It works any time after `init()`, also before `autoConnect()`.

---

## Provider API

When the user approves, the SDK returns a Provider instance.

### Properties

| Property | Type | Description |
|----------|------|-------------|
| `party_id` | `string` | The user's Canton party ID |
| `public_key` | `string` | Public key of the wallet |
| `key_scheme` | `'ed25519' \| 'ml-dsa-65' \| undefined` | How the public key signs: Ed25519, or ML-DSA-65 for a quantum-resistant account; undefined for a public key of neither size |
| `email` | `string` | User email |

---

### Methods

#### `provider.getAuthToken(): string`

Returns the auth token used for authenticated backend calls.

---

#### `provider.getAccount(): Promise<Account>`

Fetches the latest account status for the connected wallet, including utility preapproval admin IDs, merge delegation, and USDC bridge access.

---

#### `provider.getHolding(): Promise<Holding[]>`

Fetches the user's token holdings.

---

#### `provider.getActiveContracts({ templateId?, interfaceId? }): Promise<ActiveContract[]>`

```ts
provider.getActiveContracts({
    templateId?: string;
    interfaceId?: string;
});
```

Fetches DAML active contracts filtered by template or interface.

---

#### `provider.estimateGas(payload): Promise<EstimatedGasResponse>`

Returns the existing browser / WalletConnect network fee estimate before submission. Server SDK Fee Balance estimates are returned from `loop.prepareSubmission(...)`.

---

#### `provider.submitTransaction(command, options?): Promise<any>`

Submits a DAML ExcerciseCommand or multi-command transaction. This is the default async path (no `execution_mode`). It returns the submission result first (including `command_id` and `submission_id`), then the ledger update arrives later via `onTransactionUpdate` with `update_id` and `update_data`. Use `estimateTraffic: true` in the options to return estimated traffic in the submission response. Use `deduplicationPeriod` to override the default 1800 second deduplication window.

---

#### `provider.submitAndWaitForTransaction(command, options?): Promise<any>`

Submits a DAML ExcerciseCommand or multi-command transaction and waits for the result. This is opt-in and sends `execution_mode: "wait"` so the wallet uses the execute-and-wait endpoint. The final result arrives as a single `onTransactionUpdate` payload (command/submission IDs plus update data or failure status). Use `deduplicationPeriod` to override the default 1800 second deduplication window.

Note: errors from the wait endpoint do not always mean the transaction failed. A 4xx error (e.g., 400) is a definite failure. A 5xx/timeout can mean the ledger is slow; the transaction may still be committed later, so clients should keep listening for updates rather than assume failure.

Deduplication: both async execute and execute-and-wait use a 30 minute deduplication window by default. For ambiguous outcomes (for example timeout, disconnect, or 5xx where the previous submission may already have reached Canton), retry within that window with the same payload `commandId` so the request is idempotent. You can override the window with `deduplicationPeriod`.

---

#### `provider.transfer(recipient, amount, instrument?, options?): Promise<any>`

Prepares and submits a token transfer transaction to be signed by the wallet.

```ts
await provider.transfer(
  recipient: string,
  amount: string | number,
  instrument?: {
    instrument_admin?: string;
    instrument_id?: string; // default: 'Amulet'
  },
  options?: {
    requestedAt?: string | Date;
    executeBefore?: string | Date;
    requestTimeout?: number;
    memo?: string;
    message?: string;
    executionMode?: 'async' | 'wait';
    estimateTraffic?: boolean;
    deduplicationPeriod?: { seconds: number; nanos?: number } | { empty: true };
  }
);
```

Closing the wallet popup or tab before signing rejects the request with `PopupClosedError`. For transactions, once the SDK receives `signed`, closing the window does not cancel the request: it keeps waiting for the result or the existing `requestTimeout`. A `pending` preparation update does not count as signing.

A backend rejection with `APPROVAL_UNAVAILABLE` rejects the request with `RejectRequestError` carrying that code and closes its signing popup/tab if no other request is pending in the same window. Other completion/close behavior remains controlled by the wallet UI.

---

## Server SDK API

These methods are available from `import { loop } from '@fivenorth/loop-sdk/server'`.

### Transfer preparation

`loop.getProvider().transfer(recipient, amount, instrument?, options?)` returns a prepared transaction payload for `loop.executeTransaction(payload)`. It accepts `requestedAt`, `executeBefore`, and `memo` in `options`. The server provider forwards `memo` to the transfer preparation request. See the [server transfer example](server.md#providertransferrecipient-amount-instrument-options).

### Fee Balance Methods

Loop supports two server SDK fee flows: Fee Balance, where users maintain a prepaid balance and Canton deducts transaction costs from that balance, and pending network fees, where a transaction can create a separate fee payment that must be paid before the next transaction.

Existing server SDK integrations can keep using `loop.executeTransaction(...)` for the simple `prepare -> sign -> execute` path. Use `prepareSubmission -> ensureFeeBalance -> sign -> executeSubmission` when you want to check and top up Fee Balance before execution.

Browser / WalletConnect dApps do not manage Fee Balance directly. Users maintain their Fee Balance in the Loop wallet, and the wallet handles Fee Balance prompts during browser signing/submission flows.

#### `loop.prepareSubmission(payload): Promise<PreparedSubmissionResponse>`

Prepares a server-side transaction for signing and returns Fee Balance estimate fields in the same response when Canton returns traffic estimation.

Fee Balance fields:
- `estimated_traffic_units`
- `estimated_traffic`
- `estimated_network_fee_amount`
- `estimated_network_fee_asset`

The `estimated_network_fee_*` fields are the Fee Balance cost converted to CC for display and balance checks.

#### `loop.getFeeBalance(): Promise<FeeBalanceResponse>`

Returns the current Fee Balance for the authenticated party.

#### `loop.topUpFeeBalance(amountCC): Promise<FeeBalanceTopUpExecuteResponse>`

Tops up the authenticated party's Fee Balance by preparing a CC payment, signing it with the server signer, and executing the top-up. This only credits the authenticated party; it does not top up arbitrary accounts.

The response includes `amount_cc` for the CC-equivalent Fee Balance credited and `payment_amount_cc` for the CC paid after any Loop service charge.

#### `loop.ensureFeeBalance(options): Promise<EnsureFeeBalanceResponse>`

Checks the authenticated party's Fee Balance and tops up only when the current balance is below `requiredCC + reserveCC`.

Required option:
- `requiredCC`: expected Fee Balance cost in CC, usually from `prepared.estimated_network_fee_amount`

Optional options:
- `reserveCC`: extra Fee Balance to keep available after the transaction; defaults to `10`
- `topUpAmountCC`: minimum amount to top up when the balance is too low; defaults to `25`. Larger shortfalls are topped up with an extra reserve cushion for the network fee for the top-up transaction.

### Pending Network Fee Methods

These methods support the pending network fee flow.

#### `loop.estimateGas(payload): Promise<EstimatedGasResponse>`

Returns the server-side network fee estimate before submission. For Server SDK Fee Balance handling, use `loop.prepareSubmission(...)`.

#### `loop.checkDueGas(trackingId?): Promise<PendingGasResponse>`

Returns the current pending network fee for the authenticated party. Pass `trackingId` to inspect a specific pending charge.

#### `loop.payGas(trackingId): Promise<any>`

Prepares, signs, and executes the pending network fee payment for the specified tracking ID.

`PaymentRequiredError` can represent either a pending network fee or a Fee Balance failure. Only call `checkDueGas(...)` / `payGas(...)` when the error includes `trackingId`; otherwise inspect `message` / `code`, top up Fee Balance if needed, and retry the original transaction.

---

#### `provider.signMessage(message: string): Promise<any>`

Requests the wallet to sign an arbitrary message. It resolves to `{ signature }`: the hex of an Ed25519 or ML-DSA-65 signature over the message's UTF-8 bytes, by `provider.key_scheme`.

---

## Request lifecycle hooks

Internal request lifecycle hooks allow the SDK core to react to signing and transaction requests. These hooks are internal and not exposed to dApps.

### `ProviderHooks`

```ts
type ProviderHooks = {
  onRequestStart?: (messageType: MessageType, requestLabel?: string) => unknown;
  onRequestFinish?: (args: {
    status: 'success' | 'rejected' | 'timeout' | 'error';
    messageType: MessageType;
    requestLabel?: string;
    requestContext?: unknown;
  }) => void;
  onTransactionUpdate?: (payload: RunTransactionResponse, message: any) => void;
  onSessionInvalid?: () => void;
};
```

`onSessionInvalid` is used internally to clear cached Connect state when a request can't open the WebSocket again and the backend says that the session is over. It is not passed through `loop.init()`.

---

## Public Types

### Network

```ts
type Network =
    | 'local'
    | 'devnet'
    | 'mainnet';
```

### Account

```ts
type Account = {
    party_id: string;
    auth_token: string;
    public_key: string;
    email?: string;
    has_preapproval?: boolean;
    utility_preapproval_admins?: string[];
    has_merge_delegation?: boolean;
    usdc_bridge_access?: 'not_requested' | 'pending' | 'granted';
};
```

### InstrumentId

```ts
type InstrumentId = {
    admin: string;
    id: string;
};
```

### Holding

```ts
type Holding = {
    instrument_id: InstrumentId;
    decimals: number;
    symbol: string;
    org_name: string;
    total_unlocked_coin: string;
    total_locked_coin: string;
    image: string;
};
```

### ActiveContract

```ts
type ActiveContract = {
    template_id: string;
    contract_id: string;
    [key: string]: any;
};
```

---

## Internal Code Path 

### 1. Init

- Saves config
- Resolves wallet/api URL from network or overrides
- Set up session cache

### 2. Connect Flow

1. Validates or clears cached session
2. Requests a ticket (`POST /api/v1/.connect/pair/tickets`)
3. Opens wallet using:
    ```
    /.connect/?ticketId=xxxx
    ```
4. Opens websocket:
    ```
    wss://.../api/v1/.connect/pair/ws/:ticketId
    ```
5. Opens the websocket again when it drops or the page was asleep, as long as the ticket can be approved
6. Requests the next ticket before this one expires, and listens to both until it does

### 3. Approval / Rejection

- On approve -> backend sends a `handshake_accept` event
  Provider is constructed.

### 4. Session Validation

Before reconnecting, SDK verifies session via:

```
GET /api/v1/.connect/pair/account
```

If invalid, -> session cache is cleared automatically. Without an answer it stays.

---

## Unconfirmed transaction outcomes

Transaction results and `onTransactionUpdate` can report `status: "unknown"`, including legacy wait-mode transfers. Preserve transaction identifiers, check the outcome before retrying, and do not treat this status as success or a definite failure. See the [CIP-103 compatibility notes](cip103.md#existing-loop-integrations).
