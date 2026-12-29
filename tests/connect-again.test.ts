import { afterEach, beforeEach, expect, test } from 'bun:test';
import { loop } from '../src/index';
import type { Provider } from '../src/provider';

const LOCAL = 'http://localhost:8080';
const TESTNET = 'https://testnet.cantonloop.com';
const SESSION = {
  sessionId: 'session-1', ticketId: 'ticket-0', ticketAuthToken: 'token-0', authToken: 'token-0', partyId: 'alice::1220', publicKey: 'key',
};

const page = globalThis as any;
const names = ['document', 'fetch', 'localStorage', 'setInterval', 'WebSocket', 'window'];
const originals = Object.fromEntries(names.map(name => [name, page[name]]));
const timers: Timer[] = [];

type Request = { url: string; token?: string; answer: (body: object, status?: number) => Promise<void>; fail: () => Promise<void> };
let requests: Request[];
let sockets: FakeSocket[];
let accepted: Provider[];
let rejected: number;
let links: string[];
let stored: string | null;

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = 1;
  sent: any[] = [];
  onopen!: () => void;
  onmessage!: (event: { data: string }) => void;
  constructor(public url: string) { sockets.push(this); queueMicrotask(() => this.onopen()); }
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 2; }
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
  Object.assign(globalThis, {
    document: {},
    fetch: (url: string, options?: RequestInit) => new Promise<Response>((resolve, reject) => {
      requests.push({
        url,
        token: (options?.headers as any)?.Authorization?.slice('Bearer '.length),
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
  const sdk = openPage(SESSION);
  const restoring = sdk.autoConnect().catch(error => error);
  await settle();
  await last('/pair/account').fail();
  expect(await soon(restoring)).toBeInstanceOf(TypeError);
  await showLink(sdk);
  expect(JSON.parse(stored!).authToken).toBeUndefined();
  requests = [];
  await soon(openPage().autoConnect());
  expect(requests).toBeEmpty();
  expect(accepted).toBeEmpty();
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
  sockets[0]!.readyState = 0;
  void accepted[0]!.signMessage('a request before the socket is open').catch(() => {});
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
  expect(await soon(accepted[0]!.signMessage('hello').catch(error => error.message))).toBe('Cannot reconnect without a known ticket.');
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
  expect(await soon(accepted[0]!.signMessage('hello').catch(error => error.message))).toBe('Cannot reconnect without a known ticket.');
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
  await showLink(sdk);
  expect(accepted).toBeEmpty();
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
