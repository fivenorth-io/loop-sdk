import type { Connection, ConnectTicket } from "./connection";
import { describeError } from "./log";

/** For a backend that doesn't say how long a link lives. */
const DEFAULT_LIFE_MS = 120_000;
const MAX_RENEWALS = 10;
const RETRY_MS = 10_000;
/** An approval from the last second arrives a little later. */
const LATE_ANSWER_MS = 10_000;

/** Why the modal shows no link. */
export type NoLinkReason = "waiting" | "failed" | "expired";

export interface ConnectLink {
	ticketId: string;
	authToken: string;
	/** When we asked for it, a little before its life starts. */
	since: number;
	life: number;
	onMessage: (event: MessageEvent) => void;
	/** Only of a link that was replaced. The connection holds the socket of the newest one. */
	ws: WebSocket | null;
}

export interface ConnectLinksOptions {
	getTicket: () => Promise<ConnectTicket>;
	onMessage: (ticketId: string, event: MessageEvent) => void;
	onRenew: (link: ConnectLink) => void;
	onNoLink: (reason: NoLinkReason) => void;
	/** Whether anyone could scan the next link. */
	isSeen: () => boolean;
}

/** The links of one connect(). Each is replaced before it expires and can still be approved until then. */
export class ConnectLinks {
	/** The newest comes first. */
	private links: ConnectLink[] = [];
	private renewals = 0;
	private lastTry = Date.now();
	private request: "waiting" | "failed" | null = null;
	private timer = setInterval(() => this.check(), 1_000);

	constructor(
		private connection: Connection,
		private options: ConnectLinksOptions,
	) {}

	add({ ticket_id: ticketId, auth_token: authToken, expires_in: expiresIn }: ConnectTicket, since: number): ConnectLink {
		const [replaced] = this.links;
		if (replaced) replaced.ws = this.connection.takeWebSocket();

		const link: ConnectLink = {
			ticketId,
			authToken,
			since,
			life: expiresIn && expiresIn > 0 ? expiresIn * 1_000 : DEFAULT_LIFE_MS,
			onMessage: (event) => this.options.onMessage(ticketId, event),
			ws: null,
		};
		this.connection.connectWebSocket(ticketId, authToken, link.onMessage);
		this.links.unshift(link);
		this.request = null;
		return link;
	}

	has(ticketId: string): boolean {
		return this.links.some((link) => link.ticketId === ticketId);
	}

	/** Hands out a link, so end() doesn't withdraw it. */
	take(ticketId: string): ConnectLink | undefined {
		const taken = this.links.find((link) => link.ticketId === ticketId);
		this.links = this.links.filter((link) => link !== taken);
		return taken;
	}

	/** Nobody can approve a link after this. The socket of the newest one is the connection's to close. */
	end() {
		clearInterval(this.timer);
		for (const { ws, ticketId, authToken } of this.links) {
			ws?.close();
			void this.connection.withdrawTicket(ticketId, authToken);
		}
		this.links = [];
	}

	refresh() {
		if (this.request === "waiting") return;
		this.renewals = 0;
		void this.renew();
		this.check();
	}

	private check() {
		const [newest] = this.links;
		if (!newest) return this.end();

		const now = Date.now();
		this.links = this.links.filter((link) => {
			if (link === newest || now < link.since + link.life + LATE_ANSWER_MS) return true;
			link.ws?.close();
			return false;
		});

		const age = now - newest.since;
		const isDead = age >= newest.life || !this.connection.ws;
		if (now - this.lastTry >= RETRY_MS) {
			// A request can hang.
			if (this.request === "waiting") this.request = "failed";
			const isDue = isDead || age >= newest.life / 2;
			if (isDue && this.renewals < MAX_RENEWALS && this.options.isSeen()) void this.renew();
		}
		if (isDead) this.options.onNoLink(this.request ?? "expired");
	}

	private async renew() {
		const since = Date.now();
		this.lastTry = since;
		this.renewals++;
		this.request = "waiting";

		let ticket: ConnectTicket;
		try {
			ticket = await this.options.getTicket();
		} catch (error) {
			console.warn("[LoopSDK] Failed to get a new connect link.", describeError(error));
			if (since === this.lastTry) this.request = "failed";
			this.check();
			return;
		}

		// The answer can come after the end or after the one to a later request.
		const [newest] = this.links;
		if (!newest || since < newest.since) {
			void this.connection.withdrawTicket(ticket.ticket_id, ticket.auth_token);
			return;
		}
		this.options.onRenew(this.add(ticket, since));
	}
}
