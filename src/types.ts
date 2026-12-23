import type { Cip103Wallet } from './cip103/types';
import type { UsdcBridgeExtension } from './extensions/usdc/types';

export type Network = 'devnet' | 'testnet' | 'mainnet' | 'local' | 'dev' | 'test' | 'main';

export type UsdcBridgeAccessType = 'not_requested' | 'pending' | 'granted';

/** The scheme of the wallet's key: Ed25519, or ML-DSA-65 for a quantum-resistant account. */
export type KeyScheme = 'ed25519' | 'ml-dsa-65';

/** key_scheme as the wallet answers it, or undefined from a wallet that does not say (an Ed25519 key then). */
export const toKeyScheme = (value: unknown): KeyScheme | undefined => (
  value === 'ed25519' || value === 'ml-dsa-65' ? value : undefined
);

/** The scheme of a hex public key by its size: 32 bytes Ed25519, 1952 bytes ML-DSA-65; undefined otherwise. */
export const keySchemeOfPublicKey = (publicKeyHex: string | undefined): KeyScheme | undefined => {
  if (!publicKeyHex || !/^[0-9a-fA-F]+$/.test(publicKeyHex)) return undefined;
  if (publicKeyHex.length === 64) return 'ed25519';
  if (publicKeyHex.length === 3904) return 'ml-dsa-65';

  return undefined;
};

export type Account = {
  party_id: string;
  auth_token: string;
  public_key: string;
  /** How public_key signs: verify the user's message signatures with this scheme. */
  key_scheme?: KeyScheme;
  email?: string;
  cip103?: Cip103Wallet;

  has_preapproval?: boolean;
  utility_preapproval_admins?: string[];
  has_merge_delegation?: boolean;
  usdc_bridge_access?: UsdcBridgeAccessType;
};

export enum MessageType {
  HANDSHAKE_ACCEPT = 'handshake_accept',
  HANDSHAKE_REJECT = 'handshake_reject',
  TICKET_REVOKED = 'ticket_revoked',

  RUN_TRANSACTION = 'run_transaction',
  TRANSACTION_COMPLETED = 'transaction_completed',

  SIGN_RAW_MESSAGE = 'sign_raw_message',
  SIGN_RAW_MESSAGE_RESPONSE = 'sign_raw_message_response',
  REJECT_REQUEST = 'reject_request',
}

export type InstrumentId = {
  admin: string;
  id: string;
};

export type Holding = {
  instrument_id: InstrumentId;
  decimals: number;
  symbol: string;
  org_name: string;
  total_unlocked_coin: string;
  total_locked_coin: string;
  image: string;
};

export type ActiveContract = {
  template_id: string;
  contract_id: string;
  // Place other known properties here...
  [key: string]: any; // Allow other properties
};

export type Instrument = {
  instrument_admin?: string;
  instrument_id: string;
};

export type TransferRequest = {
  recipient: string;
  amount: string;
  instrument?: Instrument;
  requested_at?: string;
  execute_before?: string;
  memo?: string;
};

export type TransactionPayload = {
  commandId?: string;
  commands: any[];
  disclosedContracts: any[];
  packageIdSelectionPreference?: string[];
  actAs?: string[];
  readAs?: string[];
  synchronizerId?: string;
  deduplicationPeriod?: DeduplicationPeriodInput;
};

export type DeduplicationPeriodInput =
  | { empty: true }
  | {
      seconds: number;
      nanos?: number;
    };

export type PreparedTransferPayload = {
  actAs: string[];
  readAs: string[];
  synchronizerId: string;
  commands: any[];
  disclosedContracts: any[];
  packageIdSelectionPreference: string[];
};

export type ConnectTransferResponse = {
  payload: PreparedTransferPayload;
};

export type RunTransactionResponse = {
  command_id: string;
  submission_id?: string;
  estimated_traffic?: unknown;
  update_data?: unknown;
  update_id?: string;
  // 'unknown' means execution could not be confirmed. Check the outcome before retrying.
  status?: 'succeeded' | 'failed' | 'unknown';
  error?: SubmissionError;
};

export type SubmissionError = {
  error_message: string;
};

export type TransferOptions = {
  requestedAt?: string | Date;
  executeBefore?: string | Date;
  requestTimeout?: number;
  memo?: string;
  message?: string; // custom message to include in the request ticket
  executionMode?: 'async' | 'wait';
  estimateTraffic?: boolean;
  deduplicationPeriod?: DeduplicationPeriodInput;
};

export type InstrumentSpec = Instrument;

export interface Wallet {
  transfer(recipient: string, amount: string | number, instrument?: InstrumentSpec, options?: TransferOptions): Promise<any>;
  extension: {
    usdcBridge: UsdcBridgeExtension;
  };
}

export type ExchangeApiKeyResponse = {
  // api key is the jwt token to send request similar to how front-end send 
  api_key: string;
  // auth token is the token to send request and authenticate through the connect ticket system
  auth_token: string;
  email?: string;
  ticket_id: string;
};

export type TrafficCostEstimation = {
    estimationTimestamp?: string;
    confirmationRequestTrafficCostEstimation?: number;
    confirmationResponseTrafficCostEstimation?: number;
    totalTrafficCostEstimation?: number;
};

export type PreparedSubmissionResponse = {
  command_id: string;
  transaction_hash: string;
  transaction_data: string;
  estimated_traffic_units?: number;
  estimated_traffic?: TrafficCostEstimation;
  estimated_network_fee_amount?: string;
  estimated_network_fee_asset?: string;
  estimated_gas_amount?: string;
  estimated_gas_asset?: string;
};

export type ExecuteSubmissionRequest = {
  command_id: string;
  transaction_data: string;
  signature: string;
  deduplication_period?: DeduplicationPeriodInput;
}

export type ExecuteSubmissionResquest = ExecuteSubmissionRequest;

export type ExecuteSubmissionResponse = {
  status?: string;
  command_id?: string;
  submission_id: string;
  estimated_traffic?: TrafficCostEstimation;
};

export type PendingGasResponse = {
  pending: boolean;
  tracking_id?: string;
  gas_amount?: string;
  status?: string;
  origin?: string;
  expires_at?: string;
  request_id?: string;
};

export type EstimatedGasResponse = {
  requires_gas: boolean;
  can_execute: boolean;
  estimated_gas_amount?: string;
  estimated_gas_asset?: string;
};

export type TrafficAccountStatus = 'healthy' | 'warning' | 'critical' | 'negative';

export type TrafficAccountResponse = {
  account_id: string;
  balance: number;
  balance_cc?: string;
  balance_usd?: string;
  status?: TrafficAccountStatus;
};

export type FeeBalanceResponse = TrafficAccountResponse;

export type EnsureFeeBalanceOptions = {
  requiredCC: string | number;
  reserveCC?: string | number;
  topUpAmountCC?: string | number;
};

export type EnsureFeeBalanceResponse = {
  topped_up: boolean;
  required_cc: string;
  reserve_cc: string;
  top_up_amount_cc: string;
  balance_before: FeeBalanceResponse;
  balance_after?: FeeBalanceResponse;
  top_up_result?: FeeBalanceTopUpExecuteResponse;
};

export type TrafficTopUpPrepareResponse = {
  hash: string;
  amount_cc: string;
  payment_amount_cc?: string;
  balance_delta: number;
};

export type TrafficTopUpExecuteResponse = {
  status: string;
  account_id: string;
  balance: number;
  balance_cc?: string;
  balance_usd?: string;
  balance_delta: number;
  amount_cc: string;
  payment_amount_cc?: string;
  deduplication_id: string;
};

export type FeeBalanceTopUpExecuteResponse = TrafficTopUpExecuteResponse;

export type ConnectProviderStatus = {
  network_id: string;
  signing_provider_id: string;
  is_network_connected: boolean;
  network_reason?: string;
};
