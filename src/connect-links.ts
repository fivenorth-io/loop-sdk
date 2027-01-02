import type { Connection, ConnectTicket } from "./connection";
import { describeError } from "./log";

/** For a backend that doesn't say how long a link lives. */
const DEFAULT_LIFE_MS = 120_000;
const MAX_RENEWALS = 10;
const RETRY_MS = 10_000;
/** The first tries to open a socket again come sooner. */
const REOPEN_MS = 3_000;
/** The timer runs every second unless the page sleeps. */
const SLEEP_MS = 5_000;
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
	ws: WebSocket;
	/** The ones from before can still bring the answer until the new one is open. */
	older: WebSocket[];
	/** How many sockets in a row haven't opened yet. */
	tries: number;
	triedAt: number;
}

export interface ConnectLinksOptions {
	getTicket: () => Promise<ConnectTicket>;
	onMessage: (ticketId: string, event: MessageEvent) => void;
	onRenew: (link: ConnectLink) => void;
	/** Without a reason the newest link works. */
	onNoLink: (reason: NoLinkReason | null) => void;
	/** Whether anyone could scan the next link. */
	isSeen: () => boolean;
}

/** The links of one connect(). Each is replaced before it expires and can still be approved until then. */
export class ConnectLinks {
	/** The newest comes first. */
	private links: ConnectLink[] = [];
	private renewals = 0;
	private lastTry = Date.now();
	private lastCheck = Date.now();
	private request: "waiting" | "failed" | null = null;
	private timer = setInterval(() => this.check(), 1_000);

	constructor(
		private connection: Connection,
		private options: ConnectLinksOptions,
	) {}

	add({ ticket_id: ticketId, auth_token: authToken, expires_in: expiresIn }: ConnectTicket, since: number): ConnectLink {
		const onMessage = (event: MessageEvent) => this.options.onMessage(ticketId, event);
		const link: ConnectLink = {
			ticketId,
			authToken,
			since,
			life: expiresIn && expiresIn > 0 ? expiresIn * 1_000 : DEFAULT_LIFE_MS,
			onMessage,
			ws: this.connection.openWebSocket(ticketId, authToken, onMessage),
			older: [],
			tries: 1,
			triedAt: Date.now(),
		};
		this.links.unshift(link);
		this.request = null;
		return link;
	}

	has(ticketId: string): boolean {
		return this.links.some((link) => link.ticketId === ticketId);
	}

	/** Hands out a link with one socket, so end() doesn't withdraw it. */
	take(ticketId: string): ConnectLink | undefined {
		const taken = this.links.find((link) => link.ticketId === ticketId);
		this.links = this.links.filter((link) => link !== taken);
		if (!taken) return;
		const sockets = [taken.ws, ...taken.older];
		taken.ws = sockets.find(isOpen) ?? taken.ws;
		sockets.forEach((ws) => ws !== taken.ws && ws.close());
		return taken;
	}

	/** Nobody can approve a link after this. */
	end() {
		clearInterval(this.timer);
		for (const link of this.links) {
			closeSockets(link);
			void this.connection.withdrawTicket(link.ticketId, link.authToken);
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
		const hasSlept = now - this.lastCheck > SLEEP_MS;
		this.lastCheck = now;
		this.links = this.links.filter((link) => {
			const isOver = now >= link.since + link.life;
			// Without a connection it is enough that the newest one tries.
			if (!isOver && (link === newest || hasSlept || isOpen(newest.ws))) this.keepOpen(link, hasSlept);
			// What came during a sleep is heard after this.
			if (link === newest || hasSlept || now < link.since + link.life + LATE_ANSWER_MS) return true;
			closeSockets(link);
			return false;
		});

		const age = now - newest.since;
		const isLost = !isOpen(newest.ws) && (newest.tries > 1 || isClosed(newest.ws));
		const isDead = age >= newest.life || isLost;
		if (now - this.lastTry >= RETRY_MS) {
			// A request can hang.
			if (this.request === "waiting") this.request = "failed";
			const isDue = isDead || age >= newest.life / 2;
			if (isDue && this.renewals < MAX_RENEWALS && this.options.isSeen()) void this.renew();
		}
		this.options.onNoLink(isDead ? (this.request ?? "expired") : null);
	}

	/** Opens the socket of a link again when it is lost. One that was lost during a sleep still looks open. */
	private keepOpen(link: ConnectLink, hasSlept: boolean) {
		const { ws } = link;
		if (isOpen(ws) || hasSlept) link.tries = 0;
		if (isOpen(ws) && !hasSlept) {
			link.older.splice(0).forEach((older) => older.close());
			return;
		}

		// A socket can hang while it opens, or only need long.
		const wait = isClosed(ws) ? Math.min(link.tries * REOPEN_MS, RETRY_MS) : link.tries * RETRY_MS;
		if (Date.now() - link.triedAt < wait) return;

		if (isOpen(ws)) link.older.unshift(ws);
		// The browser opens one at a time.
		else ws.close();
		link.ws = this.connection.openWebSocket(link.ticketId, link.authToken, link.onMessage);
		link.tries++;
		link.triedAt = Date.now();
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

function isOpen(ws: WebSocket): boolean {
	return ws.readyState === WebSocket.OPEN;
}

function isClosed(ws: WebSocket): boolean {
	return ws.readyState > WebSocket.OPEN;
}

function closeSockets({ ws, older }: ConnectLink) {
	for (const socket of [ws, ...older]) socket.close();
}
