import type { Connection } from './connection';
import type {
  Holding,
  ActiveContract,
  TransferRequest,
  PreparedTransferPayload,
  TransferOptions,
  InstrumentSpec,
  RunTransactionResponse,
  TransactionPayload,
  EstimatedGasResponse,
  DeduplicationPeriodInput,
} from './types';
import { MessageType, keySchemeOfPublicKey, type Account, type KeyScheme } from './types';
import { PopupClosedError, RejectRequestError, RequestTimeoutError, UnauthorizedError, extractErrorCode, isUnauthCode } from './errors';
import { describeError, describeMessage } from './log';

export const DEFAULT_REQUEST_TIMEOUT_MS = 300000; // 5 minutes
export type RequestFinishStatus = 'success' | 'rejected' | 'timeout' | 'error';
export type RequestFinishArgs = {
  status: RequestFinishStatus;
  messageType: MessageType;
  requestLabel?: string;
  requestContext?: unknown;
  errorCode?: string;
};
export type ProviderHooks = {
  onRequestStart?: (messageType: MessageType, requestLabel?: string) => unknown | Promise<unknown>;
  onRequestFinish?: (args: RequestFinishArgs) => void;
  onTransactionUpdate?: (payload: RunTransactionResponse, message: any) => void;
  onSessionInvalid?: () => void;
};

export type TransactionProgressListener = (payload: any) => boolean;

type SubmitOptions = {
  requestTimeout?: number;
  message?: string;
  requestLabel?: string;
  estimateTraffic?: boolean;
  executionMode?: 'async' | 'wait';
  deduplicationPeriod?: DeduplicationPeriodInput;
};

// Generate a UUID when crypto.randomUUID is unavailable.
function generateUUID(): string {
  return '10000000-1000-4000-8000-100000000000'.replace(
    /[018]/g,
    (c) => {
      const gCrypto = globalThis.crypto as Crypto | undefined;

      if (!gCrypto?.getRandomValues) { // Fallback when crypto is unavailable.
        const n = Number(c);
        return ((n ^ (Math.random() * 16) >> (n / 4))).toString(16);
      }

      const arr = gCrypto.getRandomValues(new Uint8Array(1));
      const byte = arr[0]!;
      const n = Number(c);

      return ((n ^ ((byte & 15) >> (n / 4)))).toString(16);
    },
  );
}

export function generateRequestId(): string {
  const gCrypto = globalThis.crypto as Crypto | undefined;

  if (gCrypto?.randomUUID) {
    return gCrypto.randomUUID();
  }

  return generateUUID();
}

export class Provider {
    public connection: Connection;
    public party_id: string;
    public public_key: string;
    /**
     * How public_key signs, told by its size: "ed25519" (32 bytes) or "ml-dsa-65" (1952 bytes, a quantum-resistant
     * account). Verify the user's message signatures with this scheme.
     */
    public key_scheme?: KeyScheme;
    public email?: string;
    private auth_token: string;
    private requests: Map<string, any> = new Map();
    private signedRequests = new Set<string>();
    private requestTimeout: number = DEFAULT_REQUEST_TIMEOUT_MS;
    private hooks?: ProviderHooks;
    // Keep listening after a timeout for late transaction results.
    private transactionObservers = new Map<string, { listener: TransactionProgressListener; expires: number }>();


    constructor({ connection, party_id, public_key, auth_token, email, hooks }: { connection: Connection, party_id: string, public_key: string, auth_token: string, email?: string, hooks?: ProviderHooks }) {
        if (!connection) {
            throw new Error('Provider requires a connection object.');
        }
        this.connection = connection;
        this.party_id = party_id;
        this.public_key = public_key;
        this.key_scheme = keySchemeOfPublicKey(public_key);
        this.email = email;
        this.auth_token = auth_token; 
        this.hooks = hooks;
    }

    public getAuthToken(): string {
        return this.auth_token;
    }

    // Handle websocket responses. The SDK handles connection approval and rejection.
    public handleResponse(message: any) {
        // Progress keeps the request ID inside the payload so older SDKs do not finish early.
        const progress = message?.type === 'transaction_progress';
        const observedId = progress ? message?.payload?.request_id : message?.request_id;
        for (const [id, observer] of this.transactionObservers) {
            if (observer.expires <= Date.now()) this.transactionObservers.delete(id);
        }
        // Closing the popup cannot cancel a transaction already signed by the wallet.
        if (progress && message.payload?.status === 'signed' && this.requests.has(observedId)) {
            this.signedRequests.add(observedId);
        }
        const observer = this.transactionObservers.get(observedId);
        if (observer && (progress || message?.type === MessageType.TRANSACTION_COMPLETED)) {
            if (observer.listener(message.payload)) this.transactionObservers.delete(observedId);
        }
        if (progress) return;
        console.log('Received response:', describeMessage(message));

        if (
            message?.type === MessageType.TRANSACTION_COMPLETED &&
            (message?.payload?.update_id || message?.payload?.update_data || message?.payload?.status)
        ) {
            if (message?.payload?.error_message) {
                message.payload.error = { error_message: message.payload.error_message };
                delete message.payload.error_message;
            }
            this.hooks?.onTransactionUpdate?.(message.payload as RunTransactionResponse, message);
        }

        if (message.request_id && this.requests.has(message.request_id)) {
            this.requests.set(message.request_id, message);
        }
    }

    public rejectPendingRequests(code: string, message: string): void {
        this.transactionObservers.clear();
        this.signedRequests.clear();
        for (const requestId of this.requests.keys()) {
            this.requests.set(requestId, {
                request_id: requestId,
                type: MessageType.REJECT_REQUEST,
                payload: {
                    code,
                    message,
                },
            });
        }
    }

    getHolding(): Promise<Holding[]> {
        return this.connection.getHolding(this.auth_token);
    }

    // Get the connected account and its preapproval and merge delegation details.
    getAccount(): Promise<Account> {
        return this.connection.verifySession(this.auth_token);
    }

    getActiveContracts(params?: { templateId?: string; interfaceId?: string }): Promise<ActiveContract[]> {
        return this.connection.getActiveContracts(this.auth_token, params);
    }

    async estimateGas(payload: TransactionPayload): Promise<EstimatedGasResponse> {
        return this.connection.estimateGasForConnect(this.auth_token, payload);
    }

    // Send a transaction to the wallet for approval and signing.
    async submitTransaction(
      payload: TransactionPayload, 
      options?: SubmitOptions
    ): Promise<any> {
        const requestPayload: Record<string, unknown> = {
          ...payload,
          ...(options?.deduplicationPeriod ? { deduplicationPeriod: toLedgerDeduplicationPeriod(options.deduplicationPeriod) } : {}),
        };
        const requestPayloadWithTraffic = options?.estimateTraffic ? { ...requestPayload, estimate_traffic: true } : requestPayload;
        const executionMode = options?.executionMode;
        const finalPayload = executionMode === 'wait'
          ? { ...requestPayloadWithTraffic, execution_mode: 'wait' }
          : requestPayloadWithTraffic;
        return this.sendRequest(MessageType.RUN_TRANSACTION, finalPayload, options);
    }

    async submitAndWaitForTransaction(
      payload: TransactionPayload,
      options?: SubmitOptions
    ): Promise<any> {
        const requestPayload: Record<string, unknown> = {
          ...payload,
          ...(options?.deduplicationPeriod ? { deduplicationPeriod: toLedgerDeduplicationPeriod(options.deduplicationPeriod) } : {}),
        };
        const requestPayloadWithTraffic = options?.estimateTraffic ? { ...requestPayload, estimate_traffic: true } : requestPayload;
        return this.sendRequest(
          MessageType.RUN_TRANSACTION,
          { ...requestPayloadWithTraffic, execution_mode: 'wait' },
          options,
        );
    }

    // Use the wallet approval flow and wait for ledger confirmation.
    submitCip103Transaction(payload: TransactionPayload, onProgress: TransactionProgressListener, requestTimeout: number): Promise<any> {
        for (const [id, observer] of this.transactionObservers) {
            if (observer.expires <= Date.now()) this.transactionObservers.delete(id);
        }
        return this.sendRequest(MessageType.RUN_TRANSACTION, { ...payload, execution_mode: 'wait' }, {
            requestTimeout, onTransactionProgress: onProgress,
        });
    }

    async transfer(
      recipient: string,
      amount: string | number,
      instrument?: InstrumentSpec,
      options?: TransferOptions & { executionMode?: 'async' | 'wait' },
    ): Promise<any> {
        const amountStr = typeof amount === 'number' ? amount.toString() : amount;
        const { requestedAt, executeBefore, requestTimeout, estimateTraffic, memo } = options || {};
        const message = options?.message;
        const resolveDate = (value?: string | Date, fallbackMs?: number) => {
          if (value instanceof Date) {
            return value.toISOString();
          }
          if (typeof value === 'string' && value.length > 0) {
            return value;
          }
          if (fallbackMs) {
            return new Date(Date.now() + fallbackMs).toISOString();
          }
          return new Date().toISOString();
        };

        const requestedAtIso = resolveDate(requestedAt);
        const executeBeforeIso = resolveDate(executeBefore, 24 * 60 * 60 * 1000);

        const transferRequest: TransferRequest = {
          recipient,
          amount: amountStr,
          instrument: {
            instrument_admin: instrument?.instrument_admin,
            instrument_id: instrument?.instrument_id || 'Amulet',
          },
          requested_at: requestedAtIso,
          execute_before: executeBeforeIso,
        };
        if (memo) {
          transferRequest.memo = memo;
        }

        const preparedPayload: PreparedTransferPayload = await this.connection.prepareTransfer(this.auth_token, transferRequest);

        const submitFn = options?.executionMode === 'wait'
          ? this.submitAndWaitForTransaction.bind(this)
          : this.submitTransaction.bind(this);

        return submitFn({
            commands: preparedPayload.commands,
            disclosedContracts: preparedPayload.disclosedContracts,
            packageIdSelectionPreference: preparedPayload.packageIdSelectionPreference,
            actAs: preparedPayload.actAs,
            readAs: preparedPayload.readAs,
            synchronizerId: preparedPayload.synchronizerId,
        }, {
            requestTimeout,
            message,
            estimateTraffic,
            deduplicationPeriod: options?.deduplicationPeriod,
        });
    }

    // Send a message to the wallet for signing.
    async signMessage(message: string): Promise<any> {
        return this.sendRequest(MessageType.SIGN_RAW_MESSAGE, message);
    }

    private async ensureConnected(): Promise<void> {
        if (this.connection.ws && this.connection.ws.readyState === WebSocket.OPEN) {
            return Promise.resolve();
        }

        try {
            await this.connection.reconnect();
        } catch (error) {
            if (await this.isSessionOver()) this.hooks?.onSessionInvalid?.();
            throw error;
        }
        if (this.connection.ws && this.connection.ws.readyState === WebSocket.OPEN) {
            return;
        }

        throw new Error('Not connected.');
    }

    // A socket also fails without a network, and then this can hang too.
    private isSessionOver(): Promise<boolean> {
        const request = new AbortController();
        setTimeout(() => request.abort(), 5_000);
        return this.connection.verifySession(this.auth_token, request.signal)
            .then(() => false, error => error instanceof UnauthorizedError);
    }

    private sendRequest(
      messageType: MessageType, 
      params: any = {}, 
      options?: { requestTimeout?: number; message?: string; requestLabel?: string; onTransactionProgress?: TransactionProgressListener }
    ): Promise<any> {
        return new Promise((resolve, reject) => {
            const requestId = generateRequestId();
            let requestContext: unknown;

            const ensure = async () => {
                try {
                    await this.ensureConnected();

                    requestContext = await this.hooks?.onRequestStart?.(messageType, options?.requestLabel);
                } catch (error) {
                    console.error('[LoopSDK] error when checking connection status', describeError(error));
                    this.hooks?.onRequestFinish?.({
                        status: 'error',
                        messageType,
                        requestLabel: options?.requestLabel,
                        requestContext,
                    });
                    reject(error);
                    return;
                }

                const requestBody: any = {
                    request_id: requestId,
                    type: messageType,
                    payload: params,
                };

                if (options?.message) {
                    requestBody.ticket = { message: options.message };

                    if (typeof params === 'object' && params !== null && !Array.isArray(params)) {
                        requestBody.payload = {
                            ...params,
                            ticket: { message: options.message },
                        };
                    }
                }

                this.requests.set(requestId, null);
                if (options?.onTransactionProgress) {
                    this.transactionObservers.set(requestId, {
                        listener: options.onTransactionProgress,
                        expires: Date.now() + (options.requestTimeout ?? this.requestTimeout) + 600_000,
                    });
                }
                try {
                  this.connection.ws!.send(JSON.stringify(requestBody));
                } catch (error) {
                  this.requests.delete(requestId);
                  this.signedRequests.delete(requestId);
                  this.transactionObservers.delete(requestId);
                  console.error('[LoopSDK] error when sending request', describeError(error));
                  this.hooks?.onRequestFinish?.({
                    status: 'error', messageType, requestLabel: options?.requestLabel, requestContext,
                  });
                  reject(error);
                  return;
                }

                const intervalTime = 300; // 300ms
                let elapsedTime = 0;
                const timeoutMs = options?.requestTimeout ?? this.requestTimeout;

                const intervalId = setInterval(() => {
                    const response = this.requests.get(requestId);
                    if (response) {
                        clearInterval(intervalId);
                        this.requests.delete(requestId);
                        this.signedRequests.delete(requestId);
                        const code = extractErrorCode(response);
                        if (isUnauthCode(code)) {
                            this.hooks?.onRequestFinish?.({
                                status: 'error',
                                messageType,
                                requestLabel: options?.requestLabel,
                                requestContext,
                                errorCode: code,
                            });
                            reject(new UnauthorizedError(code));
                            return;
                        }
                        if (response.type === MessageType.REJECT_REQUEST) {
                            this.transactionObservers.delete(requestId);
                            const rejectMessage = response?.payload?.message;
                            const rejectCode = response?.payload?.code;
                            this.hooks?.onRequestFinish?.({
                                status: 'rejected',
                                messageType,
                                requestLabel: options?.requestLabel,
                                requestContext,
                                errorCode: rejectCode,
                            });
                            reject(new RejectRequestError(rejectMessage, rejectCode));
                        } else {
                            this.hooks?.onRequestFinish?.({
                                status: 'success',
                                messageType,
                                requestLabel: options?.requestLabel,
                                requestContext,
                            });
                            resolve(response.payload);
                        }
                    } else {
                        if (isClosedWindow(requestContext) && !this.signedRequests.has(requestId)) {
                            clearInterval(intervalId);
                            this.requests.delete(requestId);
                            this.signedRequests.delete(requestId);
                            this.rejectPendingRequest(requestId, 'POPUP_CLOSED', 'Wallet popup was closed before the request completed.');
                            this.hooks?.onRequestFinish?.({
                                status: 'error',
                                messageType,
                                requestLabel: options?.requestLabel,
                                requestContext,
                                errorCode: 'POPUP_CLOSED',
                            });
                            reject(new PopupClosedError());
                            return;
                        }

                        elapsedTime += intervalTime;
                        if (elapsedTime >= timeoutMs) {
                            clearInterval(intervalId);
                            this.requests.delete(requestId);
                            this.signedRequests.delete(requestId);
                            this.hooks?.onRequestFinish?.({
                                status: 'timeout',
                                messageType,
                                requestLabel: options?.requestLabel,
                                requestContext,
                            });
                            reject(new RequestTimeoutError(timeoutMs));
                        }
                    }
                }, intervalTime);
            };

            void ensure();
        });
    }

    private rejectPendingRequest(requestId: string, code: string, message: string): void {
        if (!this.connection.ws || this.connection.ws.readyState !== WebSocket.OPEN) {
            return;
        }

        try {
            this.connection.ws.send(JSON.stringify({
                request_id: requestId,
                type: MessageType.REJECT_REQUEST,
                payload: {
                    code,
                    message,
                },
            }));
        } catch (error) {
            console.warn('[LoopSDK] failed to reject pending request', describeError(error));
        }
    }
}

function isClosedWindow(value: unknown): boolean {
    if (!value || typeof value !== 'object') {
        return false;
    }

    return 'closed' in value && value.closed === true;
}

export function toLedgerDeduplicationPeriod(input: DeduplicationPeriodInput) {
    if ('DeduplicationDuration' in input || 'Empty' in input) {
        return input;
    }

    if ('empty' in input) {
        // Only `{ empty: true }` is part of DeduplicationPeriodInput. A present but
        // falsy `empty` must not become ledger Empty.
        if ((input as { empty?: unknown }).empty !== true) {
            throw new Error('Deduplication period must be { seconds, nanos? } or { empty: true }');
        }
        return { Empty: {} };
    }

    if (!Number.isInteger(input.seconds) || input.seconds < 0) {
        throw new Error('Deduplication period must be { seconds, nanos? } or { empty: true }');
    }
    if (input.nanos !== undefined && (!Number.isInteger(input.nanos) || input.nanos < 0)) {
        throw new Error('Deduplication period must be { seconds, nanos? } or { empty: true }');
    }

    return {
        DeduplicationDuration: {
            value: {
                seconds: input.seconds,
                nanos: input.nanos ?? 0,
            },
        },
    };
}
