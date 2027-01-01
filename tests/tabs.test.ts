import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

type ModalOptions = { onDismiss: () => void };
/** The one that opened last. */
let modal: ModalOptions | null;
mock.module('../src/connect-modal', () => ({
  openConnectModal: (options: ModalOptions) => {
    modal = options;
    return { close() { if (modal === options) modal = null; }, show() {}, expire() {}, isInPage: () => true };
  },
}));
const { loop } = await import('../src/index');
type SDK = typeof loop;

const ACCOUNT = { partyId: 'alice::1220', publicKey: 'key' };
const CIP103 = { ...ACCOUNT, primary: true, hint: 'alice', namespace: '1220', status: 'allocated', networkId: 'canton:local', signingProviderId: 'loop' };
const page = globalThis as any;
const names = ['document', 'fetch', 'localStorage', 'setInterval', 'WebSocket', 'window'];
const originals = Object.fromEntries(names.map(name => [name, page[name]]));
const timers: Timer[] = [];

let tickets: ('waits' | 'approved' | 'over')[];
let sockets: FakeSocket[];
let stored: string | null;
/** What happens before the backend's next answer to this path. */
let before: Record<string, () => unknown>;

const settle = () => Bun.sleep(1);
const numberOf = (text: string) => Number(text.split('-').at(-1));

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = 0;
  n: number;
  onopen!: () => void;
  onerror!: () => void;
  onclose!: () => void;
  onmessage!: (event: { data: string }) => void;
  constructor(url: string) {
    this.n = numberOf(url);
    sockets.push(this);
    queueMicrotask(() => {
      const isOver = tickets[this.n - 1] === 'over';
      this.readyState = isOver ? 3 : 1;
      if (isOver) { this.onerror(); this.onclose(); } else this.onopen();
    });
  }
  send() {}
  close() { this.readyState = 3; }
}

class Tab {
  sdk = new (loop.constructor as new () => SDK)();
  provider: any = null;
  accepts = 0;
  rejects = 0;
  onReject = () => {};

  constructor() {
    this.sdk.init({
      appName: 'Shop', network: 'local',
      onAccept: provider => { this.provider = provider; this.accepts++; },
      onReject: () => { this.provider = null; this.rejects++; this.onReject(); },
    });
  }

  /** The number of the link that it connected with. */
  get session(): number | null { return this.provider && numberOf(this.provider.auth_token); }
}

async function open() {
  const tab = new Tab();
  await tab.sdk.autoConnect().catch(() => {});
  return tab;
}

async function receive(n: number, message: object) {
  const socket = sockets.findLast(socket => socket.n === n)!;
  if (socket.readyState === 1) socket.onmessage({ data: JSON.stringify(message) });
  await settle();
}

async function approve(n: number) {
  tickets[n - 1] = 'approved';
  await receive(n, { type: 'handshake_accept', payload: ACCOUNT });
}

async function connect(tab: Tab) {
  await tab.sdk.connect();
  await settle();
  await approve(tickets.length);
}

/** Both had asked before the first yes, so each has its own session. The second one's is stored. */
async function openTwoSessions() {
  const tabs = [await open(), await open()] as const;
  for (const { sdk } of tabs) await sdk.connect();
  await settle();
  await approve(1);
  await approve(2);
  expect(tabs.map(({ session }) => session)).toEqual([1, 2]);
  return tabs;
}

/** What a new tab starts with. */
const storedSession = () => stored && numberOf(JSON.parse(stored).authToken ?? '');

beforeEach(() => {
  tickets = [];
  sockets = [];
  stored = null;
  modal = null;
  before = {};
  Object.assign(globalThis, {
    document: { hidden: false },
    fetch: async (url: string, options: any) => {
      const path = url.split('/').at(-1)!;
      const isKnown = tickets[numberOf(options.headers?.Authorization ?? '') - 1] === 'approved';
      if (path === 'disconnect') tickets[numberOf(options.headers.Authorization) - 1] = 'over';
      const step = before[path];
      delete before[path];
      await step?.();
      switch (path) {
        case 'tickets': {
          const n = tickets.push('waits');
          return Response.json({ ticket_id: `ticket-${n}`, auth_token: `token-${n}` });
        }
        case 'account': return isKnown
          ? Response.json({ party_id: ACCOUNT.partyId, public_key: ACCOUNT.publicKey, cip103: CIP103 })
          : new Response(null, { status: 401 });
        case 'disconnect': return new Response(null, { status: 204 });
        default: return Response.json({ network_id: 'canton:local', signing_provider_id: 'loop', is_network_connected: true });
      }
    },
    localStorage: {
      getItem: () => stored,
      setItem: (_: string, value: string) => { stored = value; },
      removeItem: () => { stored = null; },
    },
    setInterval: (run: () => void, ms: number) => { const timer = originals.setInterval(run, ms); timers.push(timer); return timer; },
    WebSocket: FakeSocket,
    window: Object.assign(new EventTarget(), { open: () => null }),
  });
});

afterEach(() => {
  timers.splice(0).forEach(clearInterval);
  Object.assign(globalThis, originals);
});

const cip103 = (tab: Tab, method: string) => tab.sdk.getCip103Provider({ connectTimeoutMs: 500 }).request({ method });

const isOffline = () => { throw new TypeError('Failed to fetch'); };

test.each([
  ['connect()', (tab: Tab) => tab.sdk.connect()],
  ['a double connect()', (tab: Tab) => Promise.all([tab.sdk.connect(), tab.sdk.connect()])],
  ['a CIP-103 connect', (tab: Tab) => cip103(tab, 'connect')],
])('%s uses the session that another tab has stored since', async (_, press) => {
  const a = await open(), b = await open();
  await connect(a);
  await press(b);
  expect([b.session, b.accepts, b.rejects]).toEqual([1, 1, 0]);
  expect(tickets).toEqual(['approved']);
  expect(modal).toBeNull();
  expect(storedSession()).toBe(1);
});

test('connect() ends its own link when another tab has connected since', async () => {
  const a = await open(), b = await open();
  await b.sdk.connect();
  await connect(a);
  await b.sdk.connect();
  expect([b.session, b.accepts, b.rejects]).toEqual([2, 1, 0]);
  expect(tickets).toEqual(['over', 'approved']);
  expect(modal).toBeNull();
});

test.each([
  ['connect()', (tab: Tab) => tab.sdk.connect()],
  ['a CIP-103 connect', (tab: Tab) => cip103(tab, 'connect')],
])('%s shows no link when another tab connects before it has one', async (_, press) => {
  const a = await open(), b = await open();
  before.tickets = () => connect(a);
  await press(b);
  expect([b.session, b.accepts, b.rejects]).toEqual([1, 1, 0]);
  expect(tickets).toEqual(['approved', 'over']);
  expect(modal).toBeNull();
  expect(storedSession()).toBe(1);
});

test.each([
  ['', () => {}],
  [' and that logs out', (a: Tab) => a.sdk.logout()],
])('connect() withdraws a late link while a second one checks the session of another tab%s', async (_, step) => {
  const a = await open(), b = await open();
  let answer!: () => void;
  let second!: Promise<void>;
  before.tickets = async () => {
    await connect(a);
    before.account = () => new Promise<void>(resolve => { answer = resolve; });
    second = b.sdk.connect();
    await settle();
    step(a);
  };
  const first = b.sdk.connect();
  while (tickets.length < 2) await settle();
  const session = storedSession();
  answer();
  await Promise.all([first, second]);
  expect([b.session, b.accepts, b.rejects]).toEqual([1, 1, 0]);
  expect(tickets[1]).toBe('over');
  expect(modal).toBeNull();
  expect(storedSession()).toBe(session);
});

test('connect() shows a link when a session that is over cannot be removed', async () => {
  const a = await open(), b = await open();
  await connect(a);
  tickets[0] = 'over';
  let reads = 0;
  Object.assign(page.localStorage, { getItem: () => (++reads < 100 ? stored : null), removeItem() {} });
  await b.sdk.connect();
  expect(reads).toBeLessThan(100);
  expect(tickets).toEqual(['over', 'waits']);
  expect(modal).not.toBeNull();
});

test('connect() uses a newer session when the one that it checks is over', async () => {
  const a = await open(), c = await open();
  await connect(a);
  tickets[0] = 'over';
  before.account = () => connect(c);
  const b = new Tab();
  await b.sdk.connect();
  expect([b.session, c.session]).toEqual([2, 2]);
  expect(tickets).toEqual(['over', 'approved']);
});

test('connect() shows a link when the session of the other tab is over', async () => {
  const a = await open(), b = await open();
  await connect(a);
  tickets[0] = 'over';
  await connect(b);
  expect(b.session).toBe(2);
  expect(storedSession()).toBe(2);
});

test('connect() shows no link when the session of the other tab cannot be checked', async () => {
  const a = await open(), b = await open();
  await connect(a);
  before.account = isOffline;
  expect(await b.sdk.connect().catch(error => error)).toBeInstanceOf(TypeError);
  expect(tickets).toEqual(['approved']);
  expect(storedSession()).toBe(1);
  await b.sdk.connect();
  expect(b.session).toBe(1);
});

test('logout() while connect() checks the session of the other tab ends it', async () => {
  const a = await open(), b = await open();
  await connect(a);
  before.account = () => b.sdk.logout();
  await b.sdk.connect();
  expect([b.session, stored, modal]).toEqual([null, null, null]);
  expect(tickets).toEqual(['over']);
});

const presses: [string, (tab: Tab) => unknown][] = [
  ['autoConnect()', tab => tab.sdk.autoConnect()],
  ['connect()', tab => tab.sdk.connect()],
  ['a CIP-103 connect', tab => cip103(tab, 'connect')],
];

test.each(presses)('%s connects a page that loads again after the approval', async (_, press) => {
  await (await open()).sdk.connect();
  tickets[0] = 'approved';
  modal = null;
  const again = new Tab();
  await press(again);
  expect([again.session, again.accepts, again.rejects]).toEqual([1, 1, 0]);
  expect(modal).toBeNull();
  expect(tickets).toEqual(['approved']);
  expect(storedSession()).toBe(1);
  await receive(1, { type: 'handshake_accept', payload: ACCOUNT });
  expect(again.accepts).toBe(1);
  expect((await open()).session).toBe(1);
});

test.each<[string, (tab: Tab) => Promise<Tab>]>([
  ['the next page that loads', () => open()],
  ['connect()', async tab => { await tab.sdk.connect(); return tab; }],
])('%s finds an approval that came after a page had loaded, or that it could not ask for', async (_, look) => {
  for (const step of [() => {}, () => { before.account = isOffline; }]) {
    tickets = [];
    await (await open()).sdk.connect();
    step();
    const again = await open();
    expect(again.session).toBeNull();
    tickets[0] = 'approved';
    const tab = await look(again);
    expect([tab.session, tab.accepts]).toEqual([1, 1]);
    expect(tickets).toEqual(['approved']);
    stored = null;
  }
});

test('logout() while a page that loads again looks for its approval keeps it out', async () => {
  await (await open()).sdk.connect();
  tickets[0] = 'approved';
  const again = new Tab();
  before.account = () => again.sdk.logout();
  await again.sdk.autoConnect();
  expect([again.accepts, stored]).toEqual([0, null]);
  expect(tickets).toEqual(['over']);
});

const ends: [string, (tab: Tab, n: number) => unknown][] = [
  ['the wallet ends it', (_, n) => receive(n, { type: 'ticket_revoked', payload: { status: 'revoked' } })],
  ['a message says that it expired', (_, n) => receive(n, { type: 'unauthorized', code: 'SESSION_EXPIRED' })],
  ['a request finds that it is over', ({ provider }, n) => {
    tickets[n - 1] = 'over';
    sockets.findLast(socket => socket.n === n)!.close();
    return provider.signMessage('hello').catch(() => {});
  }],
];

test.each(ends)('a session leaves the stored one of another tab when %s', async (_, end) => {
  const [a] = await openTwoSessions();
  await end(a, 1);
  expect(storedSession()).toBe(2);
  expect((await open()).session).toBe(2);
});

test.each(ends)('a session is not stored any more when %s', async (_, end) => {
  const a = await open();
  await connect(a);
  await end(a, 1);
  expect(stored).toBeNull();
});

test('a session ends also when the stored record is broken', async () => {
  const a = await open();
  await connect(a);
  stored = '{';
  await receive(1, { type: 'ticket_revoked', payload: { status: 'revoked' } });
  expect([a.session, a.rejects]).toEqual([null, 1]);
});

test.each([
  ['closing the window', () => modal!.onDismiss()],
  ['a no in the wallet', () => receive(2, { type: 'handshake_reject' })],
])('%s ends only the link', async (_, giveUp) => {
  const a = await open(), b = await open();
  await a.sdk.connect();
  await b.sdk.connect();
  await settle();
  await approve(1);
  await giveUp();
  expect(b.rejects).toBe(1);
  expect(storedSession()).toBe(1);
  expect((await open()).session).toBe(1);
});

const logouts: [string, (tab: Tab) => unknown][] = [
  ['logout()', tab => tab.sdk.logout()],
  ['a CIP-103 disconnect', tab => cip103(tab, 'disconnect')],
];

test.each(logouts)('%s logs the whole site out', async (_, logout) => {
  const [a] = await openTwoSessions();
  await logout(a);
  expect(tickets[0]).toBe('over');
  expect(stored).toBeNull();
  expect((await open()).session).toBeNull();
});

test.each(logouts)('%s before a page looked for its approval ends the link', async (_, logout) => {
  await (await open()).sdk.connect();
  tickets[0] = 'approved';
  await logout(new Tab());
  expect(tickets).toEqual(['over']);
  expect(stored).toBeNull();
});

test.each(logouts)('%s in a tab whose link waits logs the whole site out', async (_, logout) => {
  const a = await open(), b = await open();
  await b.sdk.connect();
  await connect(a);
  await logout(b);
  expect(tickets[0]).toBe('over');
  expect(stored).toBeNull();
});

test('a page that loads again in the onReject of a CIP-103 disconnect is logged out', async () => {
  const [a] = await openTwoSessions();
  let reloaded: Promise<Tab>;
  a.onReject = () => { reloaded = open(); };
  before.disconnect = () => receive(1, { type: 'ticket_revoked', payload: { status: 'disconnected' } });
  await cip103(a, 'disconnect');
  expect((await reloaded!).session).toBeNull();
});

test('a session leaves the stored one of another tab after a CIP-103 disconnect that failed', async () => {
  const [a] = await openTwoSessions();
  before.disconnect = isOffline;
  expect(await cip103(a, 'disconnect').catch(error => error.message)).toBe('Failed to fetch');
  await receive(1, { type: 'ticket_revoked', payload: { status: 'revoked' } });
  expect(a.rejects).toBe(1);
  expect(storedSession()).toBe(2);
});

test('closing a window leaves the stored link of another tab', async () => {
  const a = await open(), b = await open();
  await a.sdk.connect();
  const { onDismiss } = modal!;
  await b.sdk.connect();
  onDismiss();
  tickets[1] = 'approved';
  expect((await open()).session).toBe(2);
});

test.each(logouts)('closing a window after %s ends only its link', async (_, logout) => {
  const a = await open(), b = await open();
  await connect(a);
  await logout(a);
  await a.sdk.connect();
  const { onDismiss } = modal!;
  await connect(b);
  onDismiss();
  expect(storedSession()).toBe(3);
});
