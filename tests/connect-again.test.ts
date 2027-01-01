import { afterEach, beforeEach, expect, test } from 'bun:test';
import { RequestTimeoutError } from '../src/errors';
import { loop } from '../src/index';
import type { Provider } from '../src/provider';

const LOCAL = 'http://localhost:8080';
const TESTNET = 'https://testnet.cantonloop.com';
const SESSION = {
  sessionId: 'session-1', ticketId: 'ticket-0', ticketAuthToken: 'token-0', authToken: 'token-0', partyId: 'alice::1220', publicKey: 'key',
};

const page = globalThis as any;
const names = ['document', 'fetch', 'localStorage', 'setInterval', 'setTimeout', 'WebSocket', 'window'];
const originals = Object.fromEntries(names.map(name => [name, page[name]]));
const timers: Timer[] = [];

type Request = { url: string; token?: string; keepalive?: boolean; signal?: AbortSignal | null; answer: (body: object, status?: number) => Promise<void>; fail: () => Promise<void> };
let requests: Request[];
let sockets: FakeSocket[];
let accepted: Provider[];
let rejected: number;
let links: string[];
let stored: string | null;
let isRefusing: boolean;

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = 0;
  sent: any[] = [];
  onopen!: () => void;
  onerror!: () => void;
  onclose!: () => void;
  onmessage!: (event: { data: string }) => void;
  constructor(public url: string) {
    sockets.push(this);
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = isRefusing ? 3 : 1;
      if (isRefusing) { this.onerror(); this.onclose(); } else this.onopen();
    });
  }
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 2; }
  drop() { this.readyState = 3; this.onclose(); }
  // A browser drops what comes after close().
  receive(message: object) { if (this.readyState === 1) this.onmessage({ data: JSON.stringify(message) }); }
  approve() { this.receive({ type: 'handshake_accept', payload: { partyId: SESSION.partyId, publicKey: SESSION.publicKey } }); }
}

const settle = () => Bun.sleep(1);
const soon = <T>(promise: Promise<T>) => Promise.race([promise, Bun.sleep(500).then((): never => { throw new Error('Still waiting'); })]);

beforeEach(() => {
  requests = [];
  sockets = [];
  accepted = [];
  rejected = 0;
  links = [];
  stored = null;
  isRefusing = false;
  Object.assign(globalThis, {
    document: {},
    fetch: (url: string, options?: RequestInit) => new Promise<Response>((resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal!.reason));
      requests.push({
        url,
        token: (options?.headers as any)?.Authorization?.slice('Bearer '.length),
        keepalive: options?.keepalive,
        signal: options?.signal,
        answer: (body, status = 200) => { resolve(Response.json(body, { status })); return settle(); },
        fail: () => { reject(new TypeError('Failed to fetch')); return settle(); },
      });
    }),
    localStorage: {
      getItem: () => stored,
      setItem: (_: string, value: string) => { stored = value; },
      removeItem: () => { stored = null; },
    },
    setInterval: (run: () => void, ms: number) => { const timer = originals.setInterval(run, ms); timers.push(timer); return timer; },
    setTimeout: (run: () => void, ms: number) => { const timer = originals.setTimeout(run, ms); timers.push(timer); return timer; },
    WebSocket: FakeSocket,
    window: Object.assign(new EventTarget(), { open: () => null }),
  });
});

afterEach(() => {
  timers.splice(0).forEach(clearInterval);
  Object.assign(globalThis, originals);
});

function init(sdk: typeof loop, network: 'local' | 'testnet' = 'local', walletUrl?: string) {
  sdk.init({ appName: 'Shop', network, walletUrl, onAccept: provider => { accepted.push(provider); }, onReject: () => { rejected++; } });
}

function openPage(session?: object) {
  if (session) stored = JSON.stringify(session);
  const sdk = new (loop.constructor as new () => typeof loop)();
  Object.assign(sdk, { showQrCode: (urls: string[]) => { links = urls; }, hideQrCode: () => { links = []; } });
  init(sdk);
  return sdk;
}

const asked = (path: string) => requests.filter(({ url }) => url.endsWith(path));
const last = (path: string) => asked(path).at(-1)!;
const ticket = (n: number) => ({ ticket_id: `ticket-${n}`, auth_token: `token-${n}` });
const storedTicket = (n: number) => ({ ticketId: `ticket-${n}`, ticketAuthToken: `token-${n}` });
const account = { party_id: SESSION.partyId, public_key: SESSION.publicKey };

async function showLink(sdk: typeof loop, n = 1) {
  const connecting = sdk.connect();
  await settle();
  await last('/pair/tickets').answer(ticket(n));
  await soon(connecting);
}

async function sign(provider: Provider, socket: FakeSocket) {
  const signing = provider.signMessage('hello');
  await settle();
  socket.receive({ request_id: socket.sent[0]?.request_id, type: 'sign_raw_message', payload: 'signature' });
  return soon(signing);
}

test('connect() during the check of the stored session uses its answer', async () => {
  const sdk = openPage(SESSION);
  const restoring = sdk.autoConnect();
  const connecting = sdk.connect();
  await settle();
  expect(asked('/pair/tickets')).toBeEmpty();
  await last('/pair/account').answer(account);
  await soon(Promise.all([restoring, connecting]));
  expect(asked('/pair/account')).toHaveLength(1);
  expect(asked('/pair/tickets')).toBeEmpty();
  expect(accepted).toHaveLength(1);
  expect(sockets.map(({ url }) => url.split('/').at(-1))).toEqual(['ticket-0']);
  expect(JSON.parse(stored!)).toMatchObject(SESSION);
});

test('connect() during the check that the CIP-103 provider started uses its answer', async () => {
  const sdk = openPage(SESSION);
  void sdk.getCip103Provider().request({ method: 'status' });
  const connecting = sdk.connect();
  await settle();
  expect(asked('/pair/account')).toHaveLength(1);
  await last('/pair/account').answer(account);
  await soon(connecting);
  expect(asked('/pair/tickets')).toBeEmpty();
  expect(accepted).toHaveLength(1);
});

test('connect() during the check goes on to a new link after a no', async () => {
  const sdk = openPage(SESSION);
  const restoring = sdk.autoConnect();
  const connecting = sdk.connect();
  await settle();
  await last('/pair/account').answer({}, 401);
  await last('/pair/tickets').answer(ticket(1));
  await soon(Promise.all([restoring, connecting]));
  expect(links[0]).toContain('ticket-1');
  sockets[0]!.approve();
  expect(accepted).toHaveLength(1);
});

test('connect() right after onAccept calls the next onAccept', async () => {
  const sdk = openPage(SESSION);
  const restored = new Promise(resolve => sdk.init({ appName: 'Shop', network: 'local', onAccept: resolve }));
  void sdk.autoConnect();
  const connecting = restored.then(() => { init(sdk); return sdk.connect(); });
  await settle();
  await last('/pair/account').answer(account);
  await soon(connecting);
  expect(accepted).toHaveLength(1);
});

test('a stored account with the ticket of another link is not used', async () => {
  const sdk = openPage({ ...SESSION, ticketId: 'ticket-9', ticketAuthToken: 'token-9' });
  await soon(sdk.autoConnect());
  expect(requests).toBeEmpty();
  expect(stored).toBeNull();
  await showLink(sdk);
  sockets[0]!.approve();
  expect(accepted).toHaveLength(1);
  expect(JSON.parse(stored!)).toMatchObject({ ...storedTicket(1), partyId: SESSION.partyId });
});

test('a stored session from before ticket tokens still ends at the wallet too', async () => {
  const sdk = openPage({ ...SESSION, ticketAuthToken: undefined });
  const restoring = sdk.autoConnect();
  await settle();
  await last('/pair/account').answer(account);
  await soon(restoring);
  expect(last('/disconnect').token).toBe('token-0');
  expect(accepted).toBeEmpty();
});

test.each([
  ['of another account', { ...SESSION, partyId: 'bob::1220' }],
  ['from before ticket tokens', { ...SESSION, ticketAuthToken: undefined }],
])('connect() shows a link when the stored session is one %s', async (_, session) => {
  const sdk = openPage(session);
  const connecting = sdk.connect();
  await settle();
  await last('/pair/account').answer(account);
  await last('/pair/tickets').answer(ticket(1));
  await soon(connecting);
  expect(links[0]).toContain('ticket-1');
});

test('a link that nobody approved is not a session after a reload', async () => {
  const sdk = openPage({ ...SESSION, publicKey: undefined });
  await showLink(sdk);
  expect(JSON.parse(stored!).authToken).toBeUndefined();
  const restoring = openPage().autoConnect();
  await settle();
  expect(last('/pair/account').token).toBe('token-1');
  await last('/pair/account').answer({}, 401);
  await soon(restoring);
  expect([accepted.length, rejected]).toEqual([0, 0]);
  expect(JSON.parse(stored!)).toMatchObject(storedTicket(1));
});

test.each([['an earlier visit', Date.now() - 11 * 60_000], ['a release before this one', undefined]])('a page forgets a link from %s', async (_, linkSavedAt) => {
  await showLink(openPage());
  stored = JSON.stringify({ ...JSON.parse(stored!), linkSavedAt });
  await soon(openPage().autoConnect());
  expect(asked('/pair/account')).toBeEmpty();
  expect(stored).toBeNull();
});

test('a page looks only for a link from before it was loaded', async () => {
  const sdk = openPage();
  await showLink(sdk);
  await showLink(sdk, 2);
  expect(asked('/pair/account')).toBeEmpty();
  expect(links[0]).toContain('ticket-2');
});

test.each([
  ['cannot be looked up', () => last('/pair/account').fail()],
  ['is looked up for ten seconds', async (waits: ReturnType<typeof holdTimers>) => {
    expect(waits.map(([, ms]) => ms)).toEqual([10_000]);
    waits[0]![0]();
    await settle();
    expect(last('/pair/account').signal!.aborted).toBeTrue();
  }],
])('connect() shows a link when the stored one %s', async (_, step) => {
  await showLink(openPage());
  const sdk = openPage();
  const waits = holdTimers();
  const connecting = sdk.connect();
  await settle();
  await step(waits);
  await last('/pair/tickets').answer(ticket(2));
  await soon(connecting);
  expect(links[0]).toContain('ticket-2');
  sockets.at(-1)!.approve();
  expect(accepted).toHaveLength(1);
});

test('a late yes to the stored link does not count for another network', async () => {
  await showLink(openPage());
  const sdk = openPage();
  const restoring = sdk.autoConnect();
  await settle();
  const lookup = last('/pair/account');
  init(sdk, 'testnet');
  const connecting = sdk.connect();
  await settle();
  await last('/pair/account').answer({}, 401);
  await last('/pair/tickets').answer(ticket(2));
  await soon(connecting);
  await lookup.answer(account);
  await soon(restoring);
  expect(accepted).toBeEmpty();
  expect(JSON.parse(stored!)).toMatchObject(storedTicket(2));
  expect(links[0]).toContain('ticket-2');
});

test('requests of a page that was away during the approval open the wallet of the user', async () => {
  const opened: string[] = [];
  page.window.open = (url: string) => { opened.push(url); return {}; };
  await showLink(openPage());
  for (const isFirst of [true, false]) {
    const restoring = openPage().autoConnect();
    await settle();
    await last('/pair/account').answer({ ...account, email: 'alice@example.com' });
    await soon(restoring);
    await settle();
    expect(accepted.at(-1)!.email).toBe('alice@example.com');
    if (isFirst) sockets.at(-1)!.receive({ type: 'handshake_accept', payload: { ...SESSION, isFromOldDomain: true } });
    void accepted.at(-1)!.signMessage('hello').catch(() => {});
    await settle();
  }
  expect(accepted).toHaveLength(2);
  expect(opened).toEqual(['http://localhost:3000', 'http://localhost:3000']);
});

test('the first link still connects while a second connect() waits for its own', async () => {
  const sdk = openPage();
  await showLink(sdk);
  const connecting = sdk.connect();
  await settle();
  expect(sdk.getConnectUrl()).toContain('ticket-1');
  sockets[0]!.approve();
  await last('/pair/tickets').answer(ticket(2));
  await soon(connecting);
  expect(accepted).toHaveLength(1);
  expect(links).toBeEmpty();
  expect(sockets).toHaveLength(1);
  expect(JSON.parse(stored!)).toMatchObject(storedTicket(1));
});

test('the first link still connects when a second connect() fails', async () => {
  const sdk = openPage();
  await showLink(sdk);
  const connecting = sdk.connect().catch(error => error);
  await settle();
  await last('/pair/tickets').answer({}, 500);
  expect(await soon(connecting)).toBeInstanceOf(Error);
  expect(links[0]).toContain('ticket-1');
  sockets[0]!.approve();
  expect(accepted).toHaveLength(1);
});

test('init() with the same network keeps the link that waits', async () => {
  const sdk = openPage();
  await showLink(sdk);
  init(sdk, 'local', 'http://localhost:3005');
  expect(sdk.getConnectUrl()).toBe('http://localhost:3005/.connect/?ticketId=ticket-1');
  sockets[0]!.approve();
  expect(accepted).toHaveLength(1);
  expect(await sign(accepted[0]!, sockets[0]!)).toBe('signature');
});

test('init() with the same network keeps the session', async () => {
  const sdk = openPage(SESSION);
  const restoring = sdk.autoConnect();
  init(sdk);
  const restoringAgain = sdk.autoConnect();
  await settle();
  await last('/pair/account').answer(account);
  await soon(Promise.all([restoring, restoringAgain]));
  expect(accepted).toHaveLength(1);
  init(sdk);
  await soon(sdk.connect());
  expect(accepted).toHaveLength(2);
  expect(sockets).toHaveLength(1);
  expect(await sign(accepted[1]!, sockets[0]!)).toBe('signature');
});

test('init() with another network ends the link that waits', async () => {
  const sdk = openPage();
  await showLink(sdk);
  init(sdk, 'testnet');
  expect(links).toBeEmpty();
  sockets[0]!.approve();
  expect(accepted).toBeEmpty();
  await showLink(sdk, 2);
  expect(links[0]).toContain('ticket-2');
  expect(last('/pair/tickets').url).toStartWith(TESTNET);
  sockets[1]!.approve();
  expect(accepted).toHaveLength(1);
});

test('init() with another network ends the session', async () => {
  const sdk = openPage();
  await showLink(sdk);
  sockets[0]!.approve();
  init(sdk, 'testnet');
  expect(last('/disconnect').url).toStartWith(LOCAL);
  await showLink(sdk, 2);
  expect(links[0]).toContain('ticket-2');
  sockets[1]!.approve();
  expect(accepted).toHaveLength(2);
});

test.each([
  ['logout()', (sdk: typeof loop) => sdk.logout()],
  ['init() with another network', (sdk: typeof loop) => init(sdk, 'testnet')],
])('a socket that is still open after %s does not end the next link', async (_, end) => {
  const sdk = openPage();
  await showLink(sdk);
  sockets[0]!.approve();
  sockets[0]!.readyState = 2;
  void accepted[0]!.signMessage('a request while the socket closes').catch(() => {});
  expect(sockets).toHaveLength(2);
  end(sdk);
  await showLink(sdk, 2);
  sockets[0]!.readyState = 1;
  sockets[0]!.receive({ type: 'ticket_revoked', payload: { status: 'disconnected' } });
  expect(rejected).toBe(0);
  sockets[2]!.approve();
  expect(accepted).toHaveLength(2);
});

test('a provider of the old network does not end the link of the new one', async () => {
  const sdk = openPage();
  await showLink(sdk);
  sockets[0]!.approve();
  init(sdk, 'testnet');
  await showLink(sdk, 2);
  const reading = accepted[0]!.getAccount().catch(error => error);
  await settle();
  await last('/pair/account').answer({}, 401);
  expect(await soon(reading)).toBeInstanceOf(Error);
  const signing = accepted[0]!.signMessage('hello').catch(error => error.message);
  await settle();
  await last('/pair/account').answer({}, 404);
  expect(await soon(signing)).toBe('Cannot reconnect without a known ticket.');
  expect(sockets).toHaveLength(2);
  expect(rejected).toBe(0);
  sockets[1]!.approve();
  expect(accepted).toHaveLength(2);
});

test('a CIP-103 disconnect of the old network does not end the link of the new one', async () => {
  const sdk = openPage();
  await showLink(sdk);
  sockets[0]!.approve();
  const disconnecting = sdk.getCip103Provider().request({ method: 'disconnect' }).catch(error => error);
  await settle();
  init(sdk, 'testnet');
  await showLink(sdk, 2);
  await asked('/disconnect')[0]!.answer({});
  await soon(disconnecting);
  expect(links[0]).toContain('ticket-2');
  sockets[1]!.approve();
  expect(accepted).toHaveLength(2);
});

test('a provider of the old network does not end the session of the new one', async () => {
  const sdk = openPage();
  await showLink(sdk);
  sockets[0]!.approve();
  init(sdk, 'testnet');
  await showLink(sdk, 2);
  sockets[1]!.approve();
  const signing = accepted[0]!.signMessage('hello').catch(error => error.message);
  await settle();
  await last('/pair/account').answer({}, 404);
  expect(await soon(signing)).toBe('Cannot reconnect without a known ticket.');
  expect(rejected).toBe(0);
  expect(await sign(accepted[1]!, sockets[1]!)).toBe('signature');
});

test.each([
  ['a yes', (check: Request) => check.answer(account)],
  ['a no', (check: Request) => check.answer({}, 401)],
  ['no answer', (check: Request) => check.fail()],
])('%s from the old network says nothing about a stored session after init()', async (_, answer) => {
  const sdk = openPage(SESSION);
  const restoring = sdk.autoConnect();
  await settle();
  init(sdk, 'testnet');
  const restoringHere = sdk.autoConnect();
  await settle();
  const [before, now] = asked('/pair/account');
  expect(now).toMatchObject({ url: `${TESTNET}/api/v1/.connect/pair/account`, token: 'token-0' });
  await answer(before!);
  await soon(restoring);
  expect(accepted).toBeEmpty();
  expect(JSON.parse(stored!)).toMatchObject(SESSION);
  const connecting = sdk.connect();
  await settle();
  expect(asked('/pair/account')).toHaveLength(2);
  await now!.answer(account);
  await soon(Promise.all([restoringHere, connecting]));
  expect(asked('/pair/tickets')).toBeEmpty();
  expect(accepted).toHaveLength(1);
});

test('a yes from the old network does not count when the new one gives no answer', async () => {
  const sdk = openPage(SESSION);
  const restoring = sdk.autoConnect();
  await settle();
  init(sdk, 'testnet');
  const restoringHere = sdk.autoConnect().catch(error => error);
  await settle();
  const [before, now] = asked('/pair/account');
  await before!.answer(account);
  await now!.fail();
  await soon(Promise.all([restoring, restoringHere]));
  expect(accepted).toBeEmpty();
  const connecting = sdk.connect();
  await settle();
  await last('/pair/account').answer({}, 401);
  await last('/pair/tickets').answer(ticket(1));
  await soon(connecting);
  expect(links[0]).toContain('ticket-1');
});

test('connect() goes on with the new network when init() comes during the check', async () => {
  const sdk = openPage(SESSION);
  const connecting = sdk.connect();
  await settle();
  init(sdk, 'testnet');
  await asked('/pair/account')[0]!.answer(account);
  await last('/pair/account').answer({}, 401);
  await last('/pair/tickets').answer(ticket(1));
  await soon(connecting);
  expect(requests.slice(1).every(({ url }) => url.startsWith(TESTNET))).toBeTrue();
  expect(accepted).toBeEmpty();
  expect(links[0]).toContain('ticket-1');
});

test('connect() goes on with the new network when init() comes before its link', async () => {
  const sdk = openPage();
  const connecting = sdk.connect();
  await settle();
  init(sdk, 'testnet');
  await last('/pair/tickets').answer(ticket(1));
  expect(last('/pair/tickets').url).toStartWith(TESTNET);
  await last('/pair/tickets').answer(ticket(2));
  await soon(connecting);
  expect(links[0]).toStartWith('https://wallet.testnet.looptech.io/.connect/?ticketId=ticket-2');
  expect(sockets).toHaveLength(1);
});

test.each([
  ['the check', SESSION, '/pair/account'],
  ['the request for the link', undefined, '/pair/tickets'],
])('logout() stops a connect() that went on with the new network after init() during %s', async (_, session, path) => {
  const sdk = openPage(session);
  const connecting = sdk.connect();
  await settle();
  init(sdk, 'testnet');
  await last(path).answer(session ? account : ticket(1));
  sdk.logout();
  await (session ? last(path).answer({}, 401) : last(path).answer(ticket(2)));
  await soon(connecting);
  expect(links).toBeEmpty();
});

async function openSession() {
  const sdk = openPage(SESSION);
  const restoring = sdk.autoConnect();
  await settle();
  await last('/pair/account').answer(account);
  await soon(restoring);
  return sdk;
}

/** A request while no socket opens. */
function ask(provider: Provider) {
  isRefusing = true;
  sockets.at(-1)!.drop();
  return provider.signMessage('hello').catch(error => error.message);
}

test.each([
  ['there is no network', (check: Request) => check.fail()],
  ['the backend has a problem', (check: Request) => check.answer({}, 503)],
  ['the session goes on', (check: Request) => check.answer(account)],
])('a request that cannot open the socket keeps the session when %s', async (_, answer) => {
  await openSession();
  const asking = ask(accepted[0]!);
  await settle();
  expect(last('/pair/account').token).toBe('token-0');
  await answer(last('/pair/account'));
  expect(await soon(asking)).toBe('Failed to reconnect to ticket server.');
  expect(rejected).toBe(0);
  expect(JSON.parse(stored!)).toMatchObject(SESSION);

  isRefusing = false;
  const signing = accepted[0]!.signMessage('hello');
  await settle();
  const socket = sockets.at(-1)!;
  expect(socket.url).toEndWith('/ticket-0');
  socket.receive({ request_id: socket.sent[0].request_id, type: 'sign_raw_message', payload: 'signature' });
  expect(await soon(signing)).toBe('signature');
});

test.each([400, 401, 403, 404])('a request that cannot open the socket ends a session that the backend refuses with %i', async (status) => {
  const sdk = await openSession();
  const asking = ask(accepted[0]!).then(message => [message, rejected, stored]);
  await settle();
  await last('/pair/account').answer({}, status);
  expect(await soon(asking)).toEqual(['Failed to reconnect to ticket server.', 1, null]);
  isRefusing = false;
  await showLink(sdk);
  expect(links[0]).toContain('ticket-1');
});

test('a request tells the page about a session that the wallet ended', async () => {
  await openSession();
  sockets[0]!.receive({ type: 'unauthorized', code: 'SESSION_EXPIRED' });
  expect([rejected, stored]).toEqual([0, null]);
  const asking = ask(accepted[0]!);
  await settle();
  await last('/pair/account').answer({}, 401);
  await soon(asking);
  expect(rejected).toBe(1);
});

const answerAll = (socket: FakeSocket) => {
  for (const { request_id, payload } of socket.sent) socket.receive({ request_id, type: 'sign_raw_message', payload: `${payload} signed` });
};

test('requests in the onAccept of a stored session wait for its socket', async () => {
  const sdk = openPage(SESSION);
  let signing!: Promise<any>;
  sdk.init({
    appName: 'Shop', network: 'local', onReject: () => { rejected++; },
    onAccept: provider => { signing = Promise.all(['a', 'b'].map(message => provider.signMessage(message))); },
  });
  const restoring = sdk.autoConnect();
  await settle();
  await last('/pair/account').answer(account);
  await soon(restoring);
  await settle();
  expect(sockets).toHaveLength(1);
  answerAll(sockets[0]!);
  expect(await soon(signing)).toEqual(['a signed', 'b signed']);
  expect(rejected).toBe(0);
  expect(JSON.parse(stored!)).toMatchObject(SESSION);
});

test('requests at the same time open the socket again once', async () => {
  await openSession();
  sockets[0]!.drop();
  const signing = Promise.all(['a', 'b'].map(message => accepted[0]!.signMessage(message)));
  await settle();
  expect(sockets).toHaveLength(2);
  answerAll(sockets[1]!);
  expect(await soon(signing)).toEqual(['a signed', 'b signed']);

  isRefusing = true;
  sockets[1]!.drop();
  const failing = Promise.all(['c', 'd'].map(message => accepted[0]!.signMessage(message).catch(error => error.message)));
  await settle();
  expect(sockets).toHaveLength(3);
  for (const check of asked('/pair/account').slice(1)) await check.fail();
  expect(await soon(failing)).toEqual(Array(2).fill('Failed to reconnect to ticket server.'));
  expect(rejected).toBe(0);
});

/** The timers of the SDK, which run when the test says so. */
function holdTimers() {
  const waits: [() => void, number][] = [];
  page.setTimeout = (run: () => void, ms: number) => { waits.push([run, ms]); };
  return waits;
}

test('a request that cannot open the socket waits five seconds for the backend', async () => {
  await openSession();
  const waits = holdTimers();
  const asking = ask(accepted[0]!);
  await settle();
  expect(waits.map(([, ms]) => ms)).toEqual([5000]);
  waits[0]![0]();
  expect(await soon(asking)).toBe('Failed to reconnect to ticket server.');
  expect(rejected).toBe(0);
  expect(JSON.parse(stored!)).toMatchObject(SESSION);
});

test.each([
  ['the check of the stored session', SESSION, '/pair/account'],
  ['the request for the link', undefined, '/pair/tickets'],
])('connect() waits ten seconds for %s and can be called again', async (_, session, path) => {
  const sdk = openPage(session);
  const waits = holdTimers();
  const connecting = sdk.connect().catch(error => error);
  await settle();
  expect(waits.map(([, ms]) => ms)).toEqual([10_000]);
  waits[0]![0]();
  expect(await soon(connecting)).toBeInstanceOf(RequestTimeoutError);
  expect(last(path).signal!.aborted).toBeTrue();
  expect(stored).toBe(session ? JSON.stringify(session) : null);
  const again = sdk.connect();
  await settle();
  await last(path).answer(session ? account : ticket(1));
  await soon(again);
  expect(accepted).toHaveLength(session ? 1 : 0);
  if (!session) expect(links[0]).toContain('ticket-1');
});

test('the CIP-103 calls wait ten seconds for the account and keep the session', async () => {
  const sdk = await openSession();
  const waits = holdTimers();
  const asking = sdk.getCip103Provider().request({ method: 'status' }).catch(error => error);
  await settle();
  expect(asked('/pair/account')).toHaveLength(2);
  expect(waits.map(([, ms]) => ms)).toEqual([10_000]);
  waits[0]![0]();
  expect(await soon(asking)).toMatchObject({ code: -32002 });
  expect(last('/pair/account').signal!.aborted).toBeTrue();
  expect(rejected).toBe(0);
  expect(JSON.parse(stored!)).toMatchObject(SESSION);
});

test.each([
  ['logout()', async (sdk: typeof loop) => sdk.logout()],
  ['a CIP-103 disconnect', async (sdk: typeof loop) => {
    const ending = sdk.getCip103Provider().request({ method: 'disconnect' });
    await settle();
    await last('/disconnect').answer({});
    await last('/provider/status').answer({ network_id: 'canton:local' });
    await soon(ending);
  }],
])('a request from before %s does not end the next CIP-103 connect', async (_, end) => {
  const sdk = await openSession();
  const asking = ask(accepted[0]!);
  await settle();
  const check = last('/pair/account');
  isRefusing = false;
  await end(sdk);
  const connecting = sdk.getCip103Provider().request({ method: 'connect' });
  await settle();
  await check.answer({}, 404);
  await soon(asking);
  await last('/pair/tickets').answer(ticket(1));
  expect(links[0]).toContain('ticket-1');
  expect(await Promise.race([connecting, Bun.sleep(5).then(() => 'waits')])).toBe('waits');
  expect(rejected).toBe(0);
});

test('a CIP-103 disconnect that fails keeps the session, and the page still hears of its end', async () => {
  const sdk = await openSession();
  const ending = sdk.getCip103Provider().request({ method: 'disconnect' }).catch(error => error.message);
  await settle();
  await last('/disconnect').fail();
  expect(await soon(ending)).toBe('Failed to fetch');
  expect(JSON.parse(stored!)).toMatchObject(SESSION);
  const asking = ask(accepted[0]!);
  await settle();
  await last('/pair/account').answer({}, 404);
  await soon(asking);
  expect([rejected, stored]).toEqual([1, null]);
});

test('a request of the old network says nothing after init() with another one', async () => {
  const sdk = await openSession();
  const asking = ask(accepted[0]!);
  await settle();
  const check = last('/pair/account');
  init(sdk, 'testnet');
  await check.answer({}, 404);
  await soon(asking);
  expect(rejected).toBe(0);
});

test.each([
  ['the page', (sdk: typeof loop) => sdk.logout()],
  ['the wallet', () => sockets[0]!.receive({ type: 'unauthorized', code: 'SESSION_EXPIRED' })],
])('a session that %s ended does not end the next link', async (_, end) => {
  const sdk = await openSession();
  end(sdk);
  const asking = ask(accepted[0]!);
  await settle();
  const check = last('/pair/account');
  isRefusing = false;
  await showLink(sdk);
  await check.answer({}, 404);
  await soon(asking);
  expect(rejected).toBe(0);
  sockets.at(-1)!.approve();
  expect(accepted).toHaveLength(2);
  expect(JSON.parse(stored!)).toMatchObject(storedTicket(1));
});

test.each([
  ['there is no network', (check: Request) => check.fail()],
  ['the backend has a problem', (check: Request) => check.answer({}, 503)],
])('connect() writes no link over a stored session that it cannot check when %s', async (_, answer) => {
  const sdk = openPage(SESSION);
  for (const call of ['autoConnect', 'connect', 'connect', 'autoConnect'] as const) {
    const calling = sdk[call]().catch(error => error);
    await settle();
    await answer(last('/pair/account'));
    expect(await soon(calling)).toBeInstanceOf(Error);
  }
  expect(asked('/pair/account')).toHaveLength(4);
  expect(asked('/pair/tickets')).toBeEmpty();
  expect(JSON.parse(stored!)).toMatchObject(SESSION);
  expect(rejected).toBe(0);
});

test.each([
  ['connect()', (sdk: typeof loop) => sdk.connect()],
  ['autoConnect()', (sdk: typeof loop) => sdk.autoConnect()],
  ['the CIP-103 provider', (sdk: typeof loop) => sdk.getCip103Provider().request({ method: 'status' })],
])('%s checks a stored session again after a check without an answer', async (_, call) => {
  const sdk = openPage(SESSION);
  const restoring = sdk.autoConnect().catch(error => error);
  await settle();
  await last('/pair/account').fail();
  expect(await soon(restoring)).toBeInstanceOf(TypeError);
  void call(sdk);
  await settle();
  expect(asked('/pair/account')).toHaveLength(2);
  await last('/pair/account').answer(account);
  expect(accepted).toHaveLength(1);
  expect(asked('/pair/tickets')).toBeEmpty();
  expect(await sign(accepted[0]!, sockets[0]!)).toBe('signature');
});

test('a second check uses what another tab has stored since', async () => {
  const sdk = openPage(SESSION);
  const restoring = sdk.autoConnect().catch(() => {});
  await settle();
  await last('/pair/account').fail();
  await soon(restoring);
  stored = JSON.stringify({ ...SESSION, ...storedTicket(1), authToken: 'token-1' });
  const connecting = sdk.connect();
  await settle();
  expect(last('/pair/account').token).toBe('token-1');
  await last('/pair/account').answer(account);
  await soon(connecting);
  expect(sockets.map(({ url }) => url.split('/').at(-1))).toEqual(['ticket-1']);
});

test.each([
  ['before autoConnect()', async () => {}],
  ['after a check without an answer', async (sdk: typeof loop) => {
    const restoring = sdk.autoConnect().catch(() => {});
    await settle();
    await last('/pair/account').fail();
    await soon(restoring);
  }],
])('logout() %s ends the stored session', async (_, before) => {
  const sdk = openPage(SESSION);
  await before(sdk);
  sdk.logout();
  expect(last('/disconnect')).toMatchObject({ url: `${LOCAL}/api/v1/.connect/tickets/ticket-0/disconnect`, token: 'token-0', keepalive: true });
  expect(stored).toBeNull();
  requests = [];
  await soon(sdk.autoConnect());
  expect(requests).toBeEmpty();
  expect([accepted.length, rejected]).toEqual([0, 0]);
});

test('logout() without a stored session asks for nothing', () => {
  openPage().logout();
  expect(requests).toBeEmpty();
});

test('logout() before init() does nothing', () => {
  const sdk = new (loop.constructor as new () => typeof loop)();
  stored = JSON.stringify(SESSION);
  sdk.logout();
  delete page.localStorage;
  sdk.logout();
  expect(JSON.parse(stored!)).toMatchObject(SESSION);
});
