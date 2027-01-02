import { Connection } from "./connection";
import { ConnectLinks } from "./connect-links";
import { openConnectModal, type ConnectModalHandle } from "./connect-modal";
import { extractErrorCode, isUnauthCode, RequestTimeoutError, UnauthorizedError } from "./errors";
import type { ProviderHooks } from "./provider";
import { generateRequestId, Provider } from "./provider";
import { describeError, describeMessage } from "./log";
import { SessionInfo } from "./session";
import type {
	Account,
	InstrumentSpec,
	Network,
	TransferOptions,
	Wallet,
	RunTransactionResponse,
} from "./types";
import { MessageType } from "./types";
import { LoopWallet } from "./wallet";
import { createLoopCip103Provider, type LoopCip103Options } from "./cip103/loop-adapter";
import { Cip103Provider } from "./cip103/provider";
import { Cip103ProviderRpcError } from "./cip103/errors";

const ANSWER_LIMIT_MS = 10_000;

/** The backend can take a request and never answer. */
function inTime<T>(ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const request = new AbortController();
	const limit = new Promise<never>((_, reject) => setTimeout(() => {
		reject(new RequestTimeoutError(ANSWER_LIMIT_MS));
		// The browser can hold the next one back until this one is over.
		request.abort();
	}, ANSWER_LIMIT_MS));
	return Promise.race([ask(request.signal), limit]);
}

class LoopSDK {
	private version: string = "0.19.0";

	private appName: string = "Unknown";
	private connection: Connection | null = null;
	private session: SessionInfo | null = null;
	private provider: Provider | null = null;
	private restoring: Promise<void> | null = null;
	private openMode: "popup" | "tab" = "popup";
	private requestSigningMode: "popup" | "tab" = "popup";
	private popupWindow: Window | null = null;
	private redirectUrl?: string;

	private onAccept: ((provider: Provider) => void) | null = null;
	private onReject: (() => void) | null = null;
	private onTransactionUpdate: ((payload: RunTransactionResponse, message: any) => void) | null = null;
	private onConnectUrls: ((urls: string[]) => void) | null = null;
	private links: ConnectLinks | null = null;
	// Until then a stored link is from another page.
	private hasOwnLink = false;
	private connectModal: ConnectModalHandle | null = null;
	private cip103Provider: Cip103Provider | null = null;
	private cip103SessionListeners = new Set<() => void>();
	private cip103RejectConnect: ((error: Error) => void) | null = null;
	private cip103Epoch = 0;
	// The page's own ones and closed modals. An old session that the SDK ends isn't a logout.
	private logouts = 0;
	// A logout ends the stored session also when it's another tab's.
	private isLoggingOut = false;
	public wallet: Wallet;

	constructor() {
		this.wallet = new LoopWallet(() => this.provider);
	}

	init({
		appName,
		network,
		walletUrl,
		secondaryWalletUrl,
		apiUrl,
		onAccept,
		onReject,
		onTransactionUpdate,
		onConnectUrls,
		options,
	}: {
		appName: string;
		network?: Network;
		walletUrl?: string;
		secondaryWalletUrl?: string;
		apiUrl?: string;
		onAccept?: (provider: Provider) => void;
		onReject?: () => void;
		onTransactionUpdate?: (payload: RunTransactionResponse, message: any) => void;
		/** For a page with its own connect window. Called with what `getConnectUrls()` returns each time there is a new link. */
		onConnectUrls?: (urls: string[]) => void;
		options?: {
			openMode?: "popup" | "tab";
			requestSigningMode?: "popup" | "tab";
			redirectUrl?: string;
		};
	}) {
		if (
			typeof window === "undefined" ||
			typeof document === "undefined" ||
			typeof localStorage === "undefined"
		) {
			throw new Error(
				"LoopSDK can only be initialized in a browser environment with localStorage support.",
			);
		}

		this.appName = appName;
		this.onAccept = onAccept || null;
		this.onReject = onReject || null;
		this.onTransactionUpdate = onTransactionUpdate || null;
		this.onConnectUrls = onConnectUrls || null;

		const resolvedOptions = {
			openMode: "popup" as "popup" | "tab",
			requestSigningMode: "popup" as "popup" | "tab",
			redirectUrl: undefined as string | undefined,
			...(options ?? {}),
		};

		this.openMode = resolvedOptions.openMode;
		this.requestSigningMode = resolvedOptions.requestSigningMode;
		this.redirectUrl = resolvedOptions.redirectUrl;

		const connection = new Connection({ network, walletUrl, secondaryWalletUrl, apiUrl });
		if (this.connection?.apiUrl === connection.apiUrl) {
			// The same network again, so its link or session goes on.
			this.connection.walletUrl = connection.walletUrl;
			this.connection.secondaryWalletUrl = connection.secondaryWalletUrl;
			return;
		}
		if (this.connection) {
			// What is only stored can belong to the new network.
			if (!this.provider) this.session = null;
			this.endSession();
			this.connection.forgetTicket();
			this.restoring = null;
		}
		this.connection = connection;
	}

	getCip103Provider(options: LoopCip103Options = {}): Cip103Provider {
		if (this.cip103Provider) return this.cip103Provider;
		if (!this.connection) throw new Error("SDK not initialized. Call init() first.");
		const connection = this.connection;
		const checkConnection = () => {
			if (this.connection !== connection) throw new Cip103ProviderRpcError(4900, "Loop was reinitialized; reload before using this provider");
		};
		this.cip103Provider = createLoopCip103Provider({
			walletUrl: connection.walletUrl,
			restore: async () => {
				checkConnection();
				if (!this.provider) await this.autoConnect();
			},
			connect: async (timeout) => { checkConnection(); await this.connectForCip103(timeout); },
			disconnect: async () => {
				checkConnection();
				// Restore only the stored ticket, without opening UI or authorizing it.
				this.session ??= SessionInfo.fromStorage();
				this.cip103Epoch++;
				this.cip103RejectConnect?.(new Cip103ProviderRpcError(4100, "Connection canceled by disconnect"));
				const ticketId = this.session.ticketId;
				const token = this.session.authToken ?? this.session.ticketAuthToken;
				this.isLoggingOut = true;
				try {
					// A link that still waits ends below, also without a connection.
					if (ticketId && token && !this.links) await connection.disconnect(ticketId, token);
					if (connection !== this.connection) return;
					this.logouts++;
					this.clearLocalSession();
				} finally {
					this.isLoggingOut = false;
				}
			},
			account: async () => {
				checkConnection();
				const provider = this.provider;
				if (!provider || !this.session?.isAuthorized()) return null;
				try {
					const account = await inTime((signal) => connection.verifySession(provider.getAuthToken(), signal));
					if (provider !== this.provider) throw new Cip103ProviderRpcError(4100, "Session changed during account verification");
					if (account.party_id !== provider.party_id || account.public_key !== provider.public_key) {
						this.clearLocalSession();
						throw new Cip103ProviderRpcError(4100, "Account identity changed; reconnect required");
					}
					return account;
				} catch (error) {
					if (error instanceof UnauthorizedError && provider === this.provider) {
						this.invalidateLocalSession();
						return null;
					}
					throw error;
				}
			},
            submitTransaction: (payload, onProgress, timeout) => {
                checkConnection();
                const provider = this.requireProvider();
                return provider.submitCip103Transaction(payload, data => {
                    if (provider !== this.provider) return true;
                    return onProgress(data);
                }, timeout);
            },
			providerStatus: async () => { checkConnection(); return connection.getProviderStatus(); },
			ledgerApi: async request => {
				checkConnection();
				const provider = this.requireProvider();
				return connection.ledgerApi(provider.getAuthToken(), request);
			},
			signMessage: async (message) => { checkConnection(); return this.requireProvider().signMessage(message); },
			onSessionChanged: listener => { this.cip103SessionListeners.add(listener); },
		}, options);
		return this.cip103Provider;
	}

	private notifyCip103Session() {
		for (const listener of this.cip103SessionListeners) listener();
	}

	private connectForCip103(timeout: number): Promise<void> {
		return new Promise((resolve, reject) => {
			let links: ConnectLinks | null = null;
			let isOver = false;
			const cleanup = () => {
				clearTimeout(timer);
				this.cip103SessionListeners.delete(accepted);
				if (this.cip103RejectConnect === failed) this.cip103RejectConnect = null;
			};
			const failed = (error: Error) => { cleanup(); reject(error); };
			const accepted = () => {
				if (this.provider && this.session?.isAuthorized()) { cleanup(); resolve(); }
			};
			const timer = setTimeout(() => {
				failed(new Cip103ProviderRpcError(-32002, "Connection approval timed out"));
				isOver = true;
				// The page gave up on this link only, another connect() can have its own by now.
				if (!links || links !== this.links) return;
				this.closeConnect();
				this.session!.reset();
			}, timeout);
			this.cip103SessionListeners.add(accepted);
			this.cip103RejectConnect = failed;
			void this.startConnect(() => isOver).then((started) => {
				links = started;
				accepted();
			}, failed);
		});
	}

	// attempt to load a session from storage if it exists, parse it and validate it
	// if the session is valid, set the session object and return it
	// otherwise, clear the session storage and initialize a new session
	private async loadSessionInfo(connection: Connection): Promise<void> {
		if (this.session && !this.session.isPreAuthorized()) {
			// session already loaded, no need to reload again
			return;
		}

		this.session = SessionInfo.fromStorage();

		// At this stage, session is initialize fresh or from storage with existing preauth information
		// If we had preauth information, we will proeed to verify it, if not, we will return early
		if (!this.session.isPreAuthorized()) {
			if (!this.hasOwnLink) await this.claimLink(connection, this.session);
			return;
		}

		try {
			// when authorized, authToken is always defined
			const verifiedAccount = await inTime((signal) => connection.verifySession(this.session!.authToken!, signal));
			if (connection !== this.connection) return;
			if (
				!verifiedAccount ||
				verifiedAccount?.party_id !== this.session.partyId
			) {
				console.warn(
					"[LoopSDK] Stored partyId does not match verified account. Clearing cached session.",
				);
				this.endSession();
				return;
			}

			this.session.authorized();
		} catch (err) {
			if (connection !== this.connection) return;
			if (err instanceof UnauthorizedError) {
				console.error("Unauthorized error when verifying session.", describeError(err));
				this.session.reset();
				return;
			}
			// This could be a network error or a server outage, we will not clear out the session
			console.error("[LoopSDK] Failed to verify session.", describeError(err));
			// re-raise the error to let upstream layer handle it
			throw err;
		}
	}

	// The user can have approved the link while the page was away.
	private async claimLink(connection: Connection, session: SessionInfo): Promise<void> {
		const { sessionId, ticketId, ticketAuthToken } = session;
		if (!ticketId || !ticketAuthToken || session.authToken) return;

		const isOver = () => connection !== this.connection || session.ticketId !== ticketId;
		try {
			const { party_id: partyId, public_key: publicKey, email } = await inTime((signal) => connection.verifySession(ticketAuthToken, signal));
			if (isOver()) return;
			this.session = new SessionInfo({ sessionId, ticketId, ticketAuthToken, authToken: ticketAuthToken, partyId, publicKey, email });
			this.session.authorized();
			this.session.save();
		} catch (error) {
			// A link that still waits is refused too.
			if (!(error instanceof UnauthorizedError)) console.warn("[LoopSDK] Failed to look up the stored link.", describeError(error));
		}
	}

	// auto connect attempts to establish a connection without user interaction if detected a valid session aleady exists
	async autoConnect(): Promise<void> {
		if (!this.connection) {
			throw new Error("SDK not initialized. Call init() first.");
		}

		// connect() can come during the check of the stored session and needs its answer.
		this.restoring ??= this.restoreSession(this.connection);
		return this.restoring;
	}

	private async restoreSession(connection: Connection): Promise<void> {
		try {
			await this.loadSessionInfo(connection);
		} finally {
			// onAccept can already lead to the next connect().
			if (connection === this.connection) this.restoring = null;
		}
		if (connection !== this.connection) return;
		if (!this.session) {
			throw new Error(
				"No valid session found. The network connection maynot available or the backend is not reachable.",
			);
		}

		if (this.session.isAuthorized()) {
			if (!this.session.ticketAuthToken) {
				console.warn(
					"[LoopSDK] Stored session is missing ticket auth. Reconnect required.",
				);
				this.endSession();
				return Promise.resolve();
			}

			this.provider = new Provider({
				connection: this.connection,
				party_id: this.session!.partyId!,
				auth_token: this.session!.authToken!,
				public_key: this.session!.publicKey!,
				email: this.session!.email!,
				hooks: this.createProviderHooks(),
			});
			// onAccept can already send a request.
			this.connection.connectWebSocket(
				this.session!.ticketId!,
				this.session!.ticketAuthToken,
				this.handleWebSocketMessage.bind(this, this.session!.ticketId!),
			);
			this.notifyCip103Session();
			this.onAccept?.(this.provider);
			return Promise.resolve();
		}
	}

	async connect(): Promise<void> {
		const { logouts } = this;
		await this.startConnect(() => logouts !== this.logouts);
	}

	// Goes on with the new network after an init(), unless the page gave up.
	private async startConnect(isOver: () => boolean, looksLeft = 3): Promise<ConnectLinks | null> {
		if (!this.connection) {
			throw new Error("SDK not initialized. Call init() first.");
		}

		const { connection } = this;
		const epoch = this.cip103Epoch;
		// The user can have approved the stored link since.
		if (this.session?.ticketId && !this.session.isAuthorized() && !this.hasOwnLink && !this.restoring) this.session = null;
		await this.autoConnect();
		if (this.cip103Provider && epoch !== this.cip103Epoch) throw new Cip103ProviderRpcError(4100, "Session changed during connection");
		if (isOver()) return null;
		if (connection !== this.connection) return this.startConnect(isOver);

		if (!this.session) {
			throw new Error("No valid session found. The network connection maynot available or the backend is not reachable.");
		}

		if (this.session.isAuthorized()) {
			// if successfully connected from autoConnect, return early nothing we need to do
			// if the auto connect attempt failed, we will proceed to the connect flow with qr code
			return null;
		}

		// Another tab can have connected since. A session that can't be removed isn't looked at forever.
		if (looksLeft > 0 && SessionInfo.fromStorage().isPreAuthorized()) {
			// A second connect() can be checking that session already.
			if (!this.restoring) {
				this.closeConnect();
				this.session = null;
			}
			return this.startConnect(isOver, looksLeft - 1);
		}

		try {
			if (!this.session.sessionId) {
				throw new Error("Session ID is required to create a connect ticket.");
			}
			const getTicket = (signal?: AbortSignal) => connection.getTicket(this.appName, this.session!.sessionId!, this.version, signal);
			const since = Date.now();
			const ticket = await inTime(getTicket);
			const { ticket_id: ticketId, auth_token: ticketAuthToken } = ticket;
			if (this.cip103Provider && epoch !== this.cip103Epoch) {
				// A disconnect may finish while ticket creation is still in flight.
				await connection.withdrawTicket(ticketId, ticketAuthToken);
				throw new Cip103ProviderRpcError(4100, "Session changed during connection");
			}
			// The wallet can approve the first link in the meantime.
			if (isOver() || connection !== this.connection || this.session.isAuthorized()) {
				void connection.withdrawTicket(ticketId, ticketAuthToken);
				if (connection !== this.connection) return this.startConnect(isOver);
				return null;
			}
			if (this.restoring || (looksLeft > 0 && SessionInfo.fromStorage().isPreAuthorized())) {
				void connection.withdrawTicket(ticketId, ticketAuthToken);
				return this.startConnect(isOver, looksLeft);
			}
			this.session.setTicketId(ticketId, ticketAuthToken);
			this.hasOwnLink = true;

			this.links?.end();
			connection.closeWebSocket();
			this.links = new ConnectLinks(connection, {
				getTicket,
				onMessage: (id, event) => this.handleWebSocketMessage(id, event),
				onRenew: (link) => {
					this.session!.renewTicket(link.ticketId, link.authToken);
					this.connectModal?.show(this.getConnectUrls());
					this.tellConnectUrls();
				},
				onNoLink: (reason) => this.connectModal?.expire(reason),
				// Some pages close their own window by taking our element out.
				isSeen: () => !document.hidden && (!!this.onConnectUrls || !!this.connectModal?.isInPage()),
			});
			this.links.add(ticket, since);

			this.showQrCode(this.getConnectUrls());
		} catch (error) {
			console.error("[LoopSDK] Failed to connect.", describeError(error));
			throw error;
		}
		this.tellConnectUrls();
		return this.links;
	}

	private tellConnectUrls() {
		try {
			this.onConnectUrls?.(this.getConnectUrls());
		} catch (error) {
			console.error("[LoopSDK] onConnectUrls failed.", describeError(error));
		}
	}

	private handleWebSocketMessage(ticketId: string, event: MessageEvent) {
		const isWaiting = !!this.links?.has(ticketId);
		// A second socket of a link that ended can still be open.
		if (!isWaiting && ticketId !== this.session?.ticketId) return;

		const message = JSON.parse(event.data);
		const isYes = message.type === MessageType.HANDSHAKE_ACCEPT;
		const isNo = message.type === MessageType.HANDSHAKE_REJECT || message.payload?.status === "rejected";
		// A link that waits takes only its answer, and a session has had its own.
		if (isWaiting ? !isYes && !isNo : isYes) {
			// After a page load it's the only one to say which wallet the user has.
			if (!isWaiting && !this.session!.walletUrl) this.storeWallet(message.payload?.isFromOldDomain);
			return;
		}

		const errCode = extractErrorCode(message);

		if (isUnauthCode(errCode)) {
			console.warn("[LoopSDK] Detected session invalidation:", describeMessage(message));
			this.endSession();
			return;
		}

		console.log("[LoopSDK] WS message received:", describeMessage(message));
		if (message.type === MessageType.HANDSHAKE_ACCEPT) {
			console.log("[LoopSDK] Entering HANDSHAKE_ACCEPT flow");
			const { partyId, publicKey, email, isFromOldDomain } = message.payload || {};

			if (partyId && publicKey) this.useLink(ticketId);
			const authToken = this.session?.ticketAuthToken;
			if (authToken && partyId && publicKey) {
				this.provider = new Provider({
					connection: this.connection!,
					party_id: partyId,
					auth_token: authToken,
					public_key: publicKey,
					email,
					hooks: this.createProviderHooks(),
				});

				try {
					// By the time this code hit, session is already set
					this.session!.authToken = authToken;
					this.session!.partyId = partyId;
					this.session!.publicKey = publicKey;
					this.session!.email = email;
					this.session!.authorized();
					this.storeWallet(isFromOldDomain);

					this.notifyCip103Session();
					try {
						this.onAccept?.(this.provider);
					} finally {
						this.hideQrCode();
					}

					console.log("[LoopSDK] HANDSHAKE_ACCEPT: closing popup (if exists)");
					this.popupWindow = null;
				} catch (error) {
					console.error(
						"Failed to update local storage with auth token.",
						describeError(error),
					);
				}
			}
		} else if (message.type === MessageType.HANDSHAKE_REJECT) {
			console.log("[LoopSDK] Entering HANDSHAKE_REJECT flow");
			this.cip103RejectConnect?.(new Cip103ProviderRpcError(4001, "Connection rejected by user"));
			this.clearLocalSession();
			this.onReject?.();

			console.log("[LoopSDK] HANDSHAKE_REJECT: closing popup (if exists)");
			this.popupWindow = null;
		} else if (message.type === MessageType.TICKET_REVOKED) {
			console.log("[LoopSDK] Entering TICKET_REVOKED flow");
			const status = message?.payload?.status || "invalid";
			this.provider?.rejectPendingRequests(
				"SESSION_EXPIRED",
				`Connect ticket is ${status}. Please reconnect.`,
			);
			this.clearLocalSession();
			this.onReject?.();
		} else if (this.provider) {
			this.provider.handleResponse(message);
		}
	}

	private storeWallet(isFromOldDomain?: boolean) {
		const { walletUrl, secondaryWalletUrl } = this.connection!;
		this.session!.walletUrl = isFromOldDomain && secondaryWalletUrl ? secondaryWalletUrl : walletUrl;
		this.session!.save();
	}

	// The user can approve a link that isn't the one on screen any more.
	private useLink(ticketId: string) {
		const link = this.links?.take(ticketId);
		if (link) {
			this.session!.ticketId = ticketId;
			this.session!.ticketAuthToken = link.authToken;
			this.connection!.useWebSocket(link.ws, ticketId, link.authToken, link.onMessage);
		}
		this.endLinks();
	}

	private endLinks() {
		this.links?.end();
		this.links = null;
	}

	public getConnectUrl(isOldDomain?: boolean): string {
		if (!this.session?.ticketId) {
			throw new Error("No ticket ID found. Please call connect() first.");
		}
		const baseUrl = isOldDomain && this.connection?.secondaryWalletUrl
			? this.connection.secondaryWalletUrl
			: this.connection!.walletUrl;
		return this.buildConnectUrl(this.session!.ticketId!, baseUrl);
	}

	public getConnectUrls(): string[] {
		if (!this.session?.ticketId) {
			throw new Error("No ticket ID found. Please call connect() first.");
		}
		return this.buildConnectUrls(this.session!.ticketId!);
	}

	private buildConnectUrl(ticketId: string, baseUrl: string): string {
		const url = new URL("/.connect/", baseUrl);
		url.searchParams.set("ticketId", ticketId);
		if (this.redirectUrl) {
			url.searchParams.set("redirectUrl", this.redirectUrl);
		}
		return url.toString();
	}

	private buildConnectUrls(ticketId: string): string[] {
		const urls = [this.buildConnectUrl(ticketId, this.connection!.walletUrl)];
		if (this.connection?.secondaryWalletUrl) {
			urls.push(this.buildConnectUrl(ticketId, this.connection.secondaryWalletUrl));
		}
		return urls;
	}

	private resolveWalletUrl(): string {
		const stored = this.session?.walletUrl;
		const configured = [
			this.connection!.walletUrl,
			this.connection!.secondaryWalletUrl,
		].filter((u): u is string => !!u);
		if (stored && configured.includes(stored)) {
			return stored;
		}
		return this.connection!.walletUrl;
	}

	private openRequestUi(): Window | null {
		if (typeof window === "undefined") {
			return null;
		}
		if (!this.session?.ticketId) {
			console.warn(
				"[LoopSDK] Cannot open wallet UI for request: no active ticket.",
			);
			return null;
		}

		const targetMode = this.requestSigningMode === "tab" ? "tab" : "popup";
		const opened = this.openWallet(this.resolveWalletUrl(), targetMode);
		if (opened) {
			this.popupWindow = opened;
			return opened;
		}
		return null;
	}

	private openWallet(url: string, mode?: "popup" | "tab"): Window | null {
		if (typeof window === "undefined") {
			return null;
		}

		const targetMode = mode || this.openMode;

		if (targetMode === "popup") {
			const width = 480;
			const height = 720;

			const left = (window.innerWidth - width) / 2 + window.screenX;
			const top = (window.innerHeight - height) / 2 + window.screenY;

			const features =
				`width=${width},height=${height},` +
				`left=${left},top=${top},` +
				"menubar=no,toolbar=no,location=no," +
				"resizable=yes,scrollbars=yes,status=no";

			const popup = window.open(url, "loop-wallet", features);

			if (!popup) {
				return window.open(url, "_blank", "noopener,noreferrer");
			}

			this.popupWindow = popup;

			try {
				popup.focus();
			} catch {
				// focus errors
			}

			return popup;
		}

		return window.open(url, "_blank", "noopener,noreferrer");
	}
	private showQrCode(urls: string[]) {
		this.connectModal?.close();
		this.connectModal = openConnectModal({
			urls,
			onContinueInBrowser: (url) => this.openWallet(url),
			onRefresh: () => this.links?.refresh(),
			onDismiss: () => {
				this.connectModal = null;
				this.logouts++;
				// Closing the modal cancels the connection, the same as a rejection in the wallet.
				this.cip103RejectConnect?.(new Cip103ProviderRpcError(4001, "Connection canceled by user"));
				this.clearLocalSession();
				this.onReject?.();
			},
		});
	}

	private hideQrCode() {
		this.connectModal?.close();
		this.connectModal = null;
	}

	private closeConnect() {
		this.connection?.closeWebSocket();
		this.endLinks();
		this.hideQrCode();
	}

	private clearLocalSession() {
		this.cip103Epoch++;
		this.cip103RejectConnect?.(new Cip103ProviderRpcError(4100, "Wallet session ended"));
		if (this.cip103Provider) this.provider?.rejectPendingRequests("SESSION_EXPIRED", "Wallet session ended");
		this.session?.reset(this.isLoggingOut);
		this.provider = null;
		this.closeConnect();
		this.notifyCip103Session();
	}

	private invalidateLocalSession() {
		this.clearLocalSession();
		this.onReject?.();
	}

	logout() {
		this.logouts++;
		// Before the first connect the session is only stored.
		if (this.connection) this.session ??= SessionInfo.fromStorage();
		this.isLoggingOut = true;
		this.endSession();
		this.isLoggingOut = false;
	}

	private endSession() {
		const ticketId = this.session?.ticketId;
		// A link that waits here ends below.
		const token = this.session?.authToken ?? (this.links ? undefined : this.session?.ticketAuthToken);
		if (ticketId && token) {
			this.connection?.disconnect(ticketId, token).catch((error) => {
				console.warn("[LoopSDK] Failed to disconnect connect ticket.", describeError(error));
			});
		}

		this.clearLocalSession();
	}

	private requireProvider(): Provider {
		if (!this.provider) {
			throw new Error(
				"SDK not connected. Call connect() and wait for acceptance first.",
			);
		}
		return this.provider;
	}

	private createProviderHooks(): ProviderHooks {
		const { connection, logouts } = this;
		const ticketId = this.session?.ticketId;
		const pendingWindows = new Map<Window, number>();
		return {
			onRequestStart: () => {
				const popup = this.openRequestUi();
				if (popup) pendingWindows.set(popup, (pendingWindows.get(popup) ?? 0) + 1);
				return popup;
			},
			onRequestFinish: ({ requestContext, errorCode }) => {
				const popup = requestContext as Window | null;
				if (!popup || !pendingWindows.has(popup)) return;
				const remaining = pendingWindows.get(popup)! - 1;
				if (remaining > 0) {
					pendingWindows.set(popup, remaining);
					return;
				}
				pendingWindows.delete(popup);
				if (errorCode === 'APPROVAL_UNAVAILABLE') {
					try { popup.close(); } catch { /* The browser may restrict window access. */ }
					if (this.popupWindow === popup) this.popupWindow = null;
				}
			},
			onTransactionUpdate: this.onTransactionUpdate ?? undefined,
			onSessionInvalid: () => {
				// The page can still hold a provider of the old network or from before a logout(), or have a new link by now.
				if (connection !== this.connection || logouts !== this.logouts) return;
				if ((this.session?.ticketId ?? ticketId) === ticketId) this.invalidateLocalSession();
			},
		};
	}
}

export const loop = new LoopSDK();
export * from "./extensions/usdc/types";
export * from "./errors";
export * from "./types";
export * from "./cip103";
export { ReadOnlyLoopSDK } from './read-only';
