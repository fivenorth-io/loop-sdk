import type {
    Network,
    Account,
    ConnectProviderStatus,
    Holding,
    TransferRequest,
    PreparedTransferPayload,
    ConnectTransferResponse,
    ExchangeApiKeyResponse,
    TransactionPayload,
    PreparedSubmissionResponse,
    ExecuteSubmissionRequest,
    PendingGasResponse,
    EstimatedGasResponse,
    TrafficAccountResponse,
    TrafficTopUpExecuteResponse,
    TrafficTopUpPrepareResponse,
    ExecuteSubmissionResponse,
} from './types';
import { PaymentRequiredError, UnauthorizedError } from './errors';
import { toKeyScheme } from './types';
import { SessionInfo } from './session';
import { generateRequestId, toLedgerDeduplicationPeriod } from './provider';
import type { Cip103LedgerApiRequest, Cip103LedgerApiResult } from './cip103/types';
import { Cip103ProviderRpcError } from './cip103/errors';
import { describeError } from './log';

export interface ConnectTicket {
    ticket_id: string;
    auth_token: string;
    /** Seconds until nobody can approve it. Some backends leave it out. */
    expires_in?: number;
}

export class Connection {
    async ledgerApi(authToken: string, request: Cip103LedgerApiRequest): Promise<Cip103LedgerApiResult> {
        let response: Response;
        try {
            response = await fetch(`${this.apiUrl}/api/v1/.connect/ledger-api`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(request),
                signal: AbortSignal.timeout(25_000),
                redirect: 'error',
            });
            const body = await response.json();
            if (!response.ok) {
                const error = body?.error;
                if (Number.isInteger(error?.code) && typeof error?.message === 'string') {
                    throw new Cip103ProviderRpcError(error.code, error.message);
                }
                throw new Cip103ProviderRpcError(response.status === 429 ? -32005 : -32002, 'Ledger access unavailable');
            }
            if (!body || typeof body !== 'object') throw new Cip103ProviderRpcError(-32603, 'Invalid ledger response');
            return body;
        } catch (error) {
            if (error instanceof Cip103ProviderRpcError) throw error;
            throw new Cip103ProviderRpcError(-32002, 'Ledger request failed or timed out');
        }
    }

    public walletUrl: string = 'https://cantonloop.com';
    public secondaryWalletUrl: string | null = null;
    public apiUrl: string = 'https://cantonloop.com';
    public ws: WebSocket | null = null;
    private network: Network = 'main';
    private ticketId: string | null = null;
    private ticketAuthToken: string | null = null;
    private onMessageHandler: ((event: MessageEvent) => void) | null = null;
    private reconnectPromise: Promise<void> | null = null;
    private status: 'connected' | 'disconnected' | 'connecting' = 'disconnected';

    constructor({ network, walletUrl, secondaryWalletUrl, apiUrl }: { network?: Network, walletUrl?: string, secondaryWalletUrl?: string, apiUrl?: string }) {
        this.network = network || 'main';

        // Set default common value based on network
        switch (this.network) {
            case 'local':
                this.walletUrl = 'http://localhost:3001';
                this.secondaryWalletUrl = 'http://localhost:3000';
                this.apiUrl = 'http://localhost:8080';
                break;
            case 'devnet':
            case 'dev':
                this.walletUrl = 'https://wallet.devnet.looptech.io';
                this.secondaryWalletUrl = 'https://devnet.cantonloop.com';
                this.apiUrl = 'https://devnet.cantonloop.com';
                break;
            case 'testnet':
            case 'test':
                this.walletUrl = 'https://wallet.testnet.looptech.io';
                this.secondaryWalletUrl = 'https://testnet.cantonloop.com';
                this.apiUrl = 'https://testnet.cantonloop.com';
                break;
            case 'mainnet':
            case 'main':
                this.walletUrl = 'https://wallet.looptech.io';
                this.secondaryWalletUrl = 'https://cantonloop.com';
                this.apiUrl = 'https://cantonloop.com';
                break;
        }

        // More useful when developing locally
        if (walletUrl) {
            this.walletUrl = walletUrl;
        }
        if (secondaryWalletUrl) {
            this.secondaryWalletUrl = secondaryWalletUrl;
        }
        if (apiUrl) {
            this.apiUrl = apiUrl;
        }
    }

    connectInProgress(): boolean {
        return this.status === 'connecting' || this.status === 'connected';
    }

    // closeWebSocket resets the state right away, so a new connect doesn't wait for the old socket's onclose
    closeWebSocket() {
        this.takeWebSocket()?.close();
    }

    // takeWebSocket leaves the socket open for whoever takes it and makes room for the next one
    takeWebSocket(): WebSocket | null {
        const ws = this.ws;
        this.ws = null;
        this.status = 'disconnected';
        return ws;
    }

    // useWebSocket goes on with a socket that takeWebSocket gave away
    useWebSocket(ws: WebSocket, ticketId: string, ticketAuthToken: string, onMessage: (event: MessageEvent) => void) {
        this.closeWebSocket();
        this.ws = ws;
        this.status = 'connected';
        this.onMessageHandler = onMessage;
        this.ticketId = ticketId;
        this.ticketAuthToken = ticketAuthToken;
    }

    // forgetTicket keeps a provider that the page still holds from opening the socket again
    forgetTicket() {
        this.ticketId = null;
        this.ticketAuthToken = null;
    }

    async getTicket(appName: string, sessionId: string, version: string): Promise<ConnectTicket> {
        const response = await fetch(`${this.apiUrl}/api/v1/.connect/pair/tickets`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                app_name: appName,
                session_id: sessionId,
                version: version,
            }),
        });

        if (!response.ok) {
            throw new Error('Failed to get ticket from server.');
        }

        const ticket: ConnectTicket = await response.json();
        if (!ticket?.ticket_id || !ticket.auth_token) throw new Error('The server sent no connect ticket.');
        return ticket;
    }

    async disconnect(ticketId: string, authToken: string): Promise<void> {
        const response = await fetch(`${this.apiUrl}/api/v1/.connect/tickets/${encodeURIComponent(ticketId)}/disconnect`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${authToken}`,
            },
        });

        if (!response.ok && response.status !== 404) {
            throw new Error(`Failed to disconnect ticket with status ${response.status}.`);
        }
    }

    async withdrawTicket(ticketId: string, authToken: string): Promise<void> {
        try {
            await this.disconnect(ticketId, authToken);
        } catch (error) {
            console.warn('[LoopSDK] Failed to withdraw a connect ticket.', describeError(error));
        }
    }

    async getHolding(authToken: string): Promise<Holding[]> {
        const response = await fetch(`${this.apiUrl}/api/v1/.connect/pair/account/holding`, {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${authToken}`,
            },
        });

        if (!response.ok) {
            throw new Error('Failed to get holdings. ' + await response.text());
        }

        return response.json();
    }

    async getActiveContracts(authToken: string, params?: { templateId?: string; interfaceId?: string }): Promise<any[]> {
        const url = new URL(`${this.apiUrl}/api/v1/.connect/pair/account/active-contracts`);
        if (params?.templateId) {
            url.searchParams.append('templateId', params.templateId);
        }
        if (params?.interfaceId) {
            url.searchParams.append('interfaceId', params.interfaceId);
        }

        const response = await fetch(url.toString(), {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${authToken}`,
            },
        });

        if (!response.ok) {
            throw new Error('Failed to get active contracts.');
        }

        return response.json();
    }

    async prepareTransfer(authToken: string, params: TransferRequest): Promise<PreparedTransferPayload> {
        const payload: Record<string, any> = {
            recipient: params.recipient,
            amount: params.amount,
        };

        if (params.instrument) {
            if (params.instrument.instrument_admin) {
                payload.instrument_admin = params.instrument.instrument_admin;
            }
            if (params.instrument.instrument_id) {
                payload.instrument_id = params.instrument.instrument_id;
            }
        }

        if (params.requested_at) {
            payload.requested_at = params.requested_at;
        }

        if (params.execute_before) {
            payload.execute_before = params.execute_before;
        }
        if (params.memo) {
            payload.memo = params.memo;
        }

        const response = await fetch(`${this.apiUrl}/api/v1/.connect/pair/transfer`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${authToken}`,
            },
            body: JSON.stringify(payload),
        });

        if (!response.ok) {
            const details = await this.parseErrorResponse(response);
            console.error('Failed to prepare transfer.', response.status, details?.code ?? '');
            throw new Error(this.errorMessage(details, `Failed to prepare transfer with status ${response.status}.`));
        }

        const data: ConnectTransferResponse = await response.json();
        return data.payload;
    }

    async getProviderStatus(): Promise<ConnectProviderStatus> {
        const response = await fetch(`${this.apiUrl}/api/v1/.connect/provider/status`, {
            signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) throw new Error('Provider status unavailable');
        const data = await response.json();
        if (!/^canton:[a-zA-Z0-9_-]{1,32}$/.test(data?.network_id)
            || typeof data?.signing_provider_id !== 'string' || !data.signing_provider_id.trim()
            || typeof data?.is_network_connected !== 'boolean'
            || (data.network_reason !== undefined && typeof data.network_reason !== 'string')) {
            throw new Error('Invalid provider status response');
        }
        return data;
    }

    async verifySession(authToken: string): Promise<Account> {
        const response = await fetch(`${this.apiUrl}/api/v1/.connect/pair/account`, {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${authToken}`,
            },
        });

        if (!response.ok) {
            if ([400, 401, 403, 404].includes(response.status)) {
                throw new UnauthorizedError(`Session verification failed with status ${response.status}.`);
            }
            throw new Error(`Session verification failed with status ${response.status}.`);
        }

        const data = await response.json();
        const email = data?.email;

        if (!data?.party_id || !data?.public_key) {
            throw new Error('Invalid session verification response.');
        }
        // Map fields from the response to the account object, handling camelCase and snake_case.
        const account: Account = {
            party_id: data?.party_id,
            auth_token: authToken,
            public_key: data?.public_key,
            key_scheme: toKeyScheme(data?.key_scheme),
            email,
            cip103: data?.cip103,
            has_preapproval: data?.has_preapproval,
            utility_preapproval_admins: Array.isArray(data?.utility_preapproval_admins) ? data.utility_preapproval_admins : [],
            has_merge_delegation: data?.has_merge_delegation,
            usdc_bridge_access: data?.usdc_bridge_access,
        };
        return account;
    }

    connectWebSocket(ticketId: string, ticketAuthToken: string, onMessage: (event: MessageEvent) => void) {
        if (
            this.ws &&
            (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) &&
            this.ticketId !== ticketId
        ) {
            // When connecting to a new ticket, we need to close the existing socket first
            this.ws.close();
            this.ws = null;
            this.status = 'disconnected';
        }

        // prevent opening multiple sockets for same ticket
        if (this.status === 'connecting' || this.status === 'connected') {
            return;
        }

        // set the message handler and ticket id to re-use for reconnecting
        this.onMessageHandler = onMessage;
        this.ticketId = ticketId;
        this.ticketAuthToken = ticketAuthToken;

        this.status = 'connecting';
        this.attachWebSocket(ticketId, ticketAuthToken, onMessage);
    }

    reconnect(): Promise<void> {
        if (!this.ticketId || !this.ticketAuthToken || !this.onMessageHandler) {
            return Promise.reject(new Error('Cannot reconnect without a known ticket.'));
        }

        return new Promise<void>((resolve, reject) => {
            let opened = false;
            this.attachWebSocket(
                this.ticketId!,
                this.ticketAuthToken!,
                this.onMessageHandler!,
                () => {
                    opened = true;
                    resolve();
                },
                () => {
                    if (opened) {
                        return;
                    }
                    reject(new Error('Failed to reconnect to ticket server.'));
                },
                () => {
                    if (opened) {
                        return;
                    }
                    reject(new Error('Failed to reconnect to ticket server.'));
                },
            );
        });
    }

    // exchangeApiKey is used to exchange the API key for the public key and signature to use in a server session
    async exchangeApiKey({ publicKey, signature, epoch }: { publicKey: string, signature: string, epoch: number }): Promise<ExchangeApiKeyResponse> {
        const response = await fetch(`${this.apiUrl}/api/v1/.connect/pair/apikey`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                public_key: publicKey,
                signature: signature,
                epoch: epoch,
            })
        });

        if (!response.ok) {
            const details = await this.parseErrorResponse(response);
            throw new Error(this.errorMessage(details, `Failed to get API key from server with status ${response.status}.`));
        }

        return response.json();
    }

    private async parseErrorResponse(response: Response): Promise<any> {
        const text = await response.text();
        if (!text) {
            return null;
        }
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    private errorMessage(details: any, fallback: string): string {
        if (typeof details === 'string' && details.length > 0) {
            return details;
        }
        if (typeof details?.message === 'string' && details.message.length > 0) {
            return details.message;
        }
        return fallback;
    }

    // send transaction to v2/interactive-submisison/prepare endpoint to get the prepared transaction
    async prepareTransaction(session: SessionInfo, params: TransactionPayload): Promise<PreparedSubmissionResponse> {
        const response = await fetch(`${this.apiUrl}/api/v1/.connect/tickets/prepare-transaction`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${session.userApiKey}`,
            },
            body: JSON.stringify({
                payload: params,
                ticket_id: session.ticketId!,
            })
        });

        if (response.status === 402) {
            throw new PaymentRequiredError(await this.parseErrorResponse(response));
        }
        if (!response.ok) {

            const details = await this.parseErrorResponse(response);
            throw new Error(this.errorMessage(details, `Failed to prepare transaction with status ${response.status}.`));
        }

        return response.json();
    }

    async estimateGas(session: SessionInfo, params: TransactionPayload): Promise<EstimatedGasResponse> {
        const response = await fetch(`${this.apiUrl}/api/v1/.connect/tickets/estimate-gas`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${session.userApiKey}`,
            },
            body: JSON.stringify({
                ticket_id: session.ticketId!,
                request_id: generateRequestId(),
                payload: {
                    commands: params.commands,
                    disclosedContracts: params.disclosedContracts,
                    packageIdSelectionPreference: params.packageIdSelectionPreference,
                    actAs: params.actAs,
                    readAs: params.readAs,
                    synchronizerId: params.synchronizerId,
                },
            }),
        });

        if (!response.ok) {
            const details = await this.parseErrorResponse(response);
            throw new Error(this.errorMessage(details, `Failed to estimate gas with status ${response.status}.`));
        }

        const data = await response.json();
        return {
            requires_gas: data?.requiresFee,
            can_execute: data?.canExecute,
            estimated_gas_amount: data?.estimatedFeeAmount,
            estimated_gas_asset: data?.estimatedFeeAsset,
        } as EstimatedGasResponse;
    }

    async estimateGasForConnect(authToken: string, params: TransactionPayload): Promise<EstimatedGasResponse> {
        const response = await fetch(`${this.apiUrl}/api/v1/.connect/tickets/transaction/estimate-gas`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${authToken}`,
            },
            body: JSON.stringify({
                request_id: generateRequestId(),
                tx: {
                    commands: params.commands,
                    disclosedContracts: params.disclosedContracts,
                    packageIdSelectionPreference: params.packageIdSelectionPreference,
                    actAs: params.actAs,
                    readAs: params.readAs,
                    synchronizerId: params.synchronizerId,
                },
            }),
        });

        if (!response.ok) {
            const details = await this.parseErrorResponse(response);
            throw new Error(this.errorMessage(details, `Failed to estimate gas with status ${response.status}.`));
        }

        const data = await response.json();
        return {
            requires_gas: data?.requiresFee,
            can_execute: data?.canExecute,
            estimated_gas_amount: data?.estimatedFeeAmount,
            estimated_gas_asset: data?.estimatedFeeAsset,
        } as EstimatedGasResponse;
    }

    // execute a signed transaction with v2/interactive-submisison/execute endpoint
    async executeTransaction(session: SessionInfo, params: ExecuteSubmissionRequest): Promise<ExecuteSubmissionResponse> {
        if (!session.ticketId) {
            throw new Error('Ticket ID is required');
        }

        const response = await fetch(`${this.apiUrl}/api/v1/.connect/tickets/execute-transaction`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${session.userApiKey}`,
            },
            body: JSON.stringify({
                ticket_id: session.ticketId!,
                request_id: generateRequestId(),
                command_id: params.command_id,
                signature: params.signature,
                transaction_data: params.transaction_data,
                deduplication_period: params.deduplication_period ? toLedgerDeduplicationPeriod(params.deduplication_period) : undefined,
            }),
        });

        if (response.status === 402) {
            throw new PaymentRequiredError(await this.parseErrorResponse(response));
        }
        if (!response.ok) {
            const details = await this.parseErrorResponse(response);
            throw new Error(this.errorMessage(details, `Failed to execute transaction with status ${response.status}.`));
        }

        return response.json();
    }

    async getPendingGas(userApiKey: string, trackingId?: string): Promise<PendingGasResponse> {
        const url = new URL(`${this.apiUrl}/api/v1/transfer/pending-fee`);
        if (trackingId) {
            url.searchParams.set('tracking_id', trackingId);
        }
        const response = await fetch(url.toString(), {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${userApiKey}`,
            },
        });

        if (!response.ok) {
            const details = await this.parseErrorResponse(response);
            throw new Error(this.errorMessage(details, 'Failed to get pending gas.'));
        }

        return await response.json() as PendingGasResponse;
    }

    async preparePendingGas(userApiKey: string, trackingId?: string): Promise<{ transaction_hash: string }> {
        const response = await fetch(`${this.apiUrl}/api/v1/transfer/pending-fee/prepare`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${userApiKey}`,
            },
            body: JSON.stringify(trackingId ? { tracking_id: trackingId } : {}),
        });

        if (!response.ok) {
            const details = await this.parseErrorResponse(response);
            throw new Error(this.errorMessage(details, 'Failed to prepare pending gas.'));
        }

        return response.json();
    }

    async executePendingGas(userApiKey: string, params: { transaction_hash: string; signature: string }): Promise<any> {
        const response = await fetch(`${this.apiUrl}/api/v1/transfer/pending-fee/execute`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${userApiKey}`,
            },
            body: JSON.stringify(params),
        });

        if (!response.ok) {
            const details = await this.parseErrorResponse(response);
            throw new Error(this.errorMessage(details, 'Failed to execute pending gas.'));
        }

        return response.json();
    }

    async getTrafficAccount(userApiKey: string): Promise<TrafficAccountResponse> {
        const response = await fetch(`${this.apiUrl}/api/v1/traffic/account`, {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${userApiKey}`,
            },
        });

        if (!response.ok) {
            const details = await this.parseErrorResponse(response);
            throw new Error(this.errorMessage(details, 'Failed to get Fee Balance.'));
        }

        return response.json();
    }

    async prepareTrafficTopUp(userApiKey: string, amountCC: string | number): Promise<TrafficTopUpPrepareResponse> {
        const response = await fetch(`${this.apiUrl}/api/v1/traffic/top-up/prepare`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${userApiKey}`,
            },
            body: JSON.stringify({ amount_cc: amountCC.toString() }),
        });

        if (response.status === 402) {
            throw new PaymentRequiredError(await this.parseErrorResponse(response));
        }
        if (!response.ok) {
            const details = await this.parseErrorResponse(response);
            throw new Error(this.errorMessage(details, 'Failed to prepare Fee Balance top-up.'));
        }

        return response.json();
    }

    async executeTrafficTopUp(userApiKey: string, params: { transaction_hash: string; signature: string }): Promise<TrafficTopUpExecuteResponse> {
        const response = await fetch(`${this.apiUrl}/api/v1/traffic/top-up/execute`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${userApiKey}`,
            },
            body: JSON.stringify(params),
        });

        if (response.status === 402) {
            throw new PaymentRequiredError(await this.parseErrorResponse(response));
        }
        if (!response.ok) {
            const details = await this.parseErrorResponse(response);
            throw new Error(this.errorMessage(details, 'Failed to execute Fee Balance top-up.'));
        }

        return response.json();
    }

    private websocketUrl(ticketId: string): string {
        return `${this.network === 'local' ? 'ws' : 'wss'}://${this.apiUrl.replace('https://', '').replace('http://', '')}/api/v1/.connect/pair/ws/${encodeURIComponent(ticketId)}`;
    }

    private websocketProtocols(ticketAuthToken: string): string[] {
        return ['loop-connect', `loop-ticket-auth.${ticketAuthToken}`];
    }

    // attachWebSocket is a helper function to setup even handler on a websocket object and assign to our ws 
    private attachWebSocket(
        ticketId: string,
        ticketAuthToken: string,
        onMessage: (event: MessageEvent) => void,
        onOpen?: () => void,
        onError?: (event: Event) => void,
        onClose?: (event: CloseEvent) => void,
    ) {
        const wsUrl = this.websocketUrl(ticketId);
        const ws = new WebSocket(wsUrl, this.websocketProtocols(ticketAuthToken));

        ws.onmessage = onMessage;
        ws.onopen = () => {
            this.status = 'connected';
            console.log('[LoopSDK] Connected to ticket server.');
            onOpen?.();
        };
        ws.onclose = (event: CloseEvent) => {
            if (this.ws === ws) {
                this.status = 'disconnected';
                this.ws = null;
            }
            console.log('[LoopSDK] Disconnected from ticket server.');
            onClose?.(event);
        };
        ws.onerror = (event) => {
            // if it's already close, another close is a no-op
            ws.close();

            if (this.ws === ws) {
                this.status = 'disconnected';
                this.ws = null;
            }
            onError?.(event);
        };

        this.ws = ws;
    }
}
