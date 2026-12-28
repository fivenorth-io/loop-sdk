import { afterEach, beforeEach, expect, test } from 'bun:test';
import { loop } from '../src/index';
import type { Provider } from '../src/provider';

const SESSION = {
  sessionId: 'session-1', ticketId: 'ticket-0', ticketAuthToken: 'token-0', authToken: 'token-0', partyId: 'alice::1220', publicKey: 'key',
};

const page = globalThis as any;
const names = ['document', 'fetch', 'localStorage', 'WebSocket', 'window'];
const originals = Object.fromEntries(names.map(name => [name, page[name]]));

type Request = { url: string; token?: string; answer: (body: object, status?: number) => Promise<void>; fail: () => Promise<void> };
let requests: Request[];
let sockets: FakeSocket[];
let accepted: Provider[];
let links: string[];
let stored: string | null;

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = 1;
  onopen!: () => void;
  onmessage!: (event: { data: string }) => void;
  constructor(public url: string) { sockets.push(this); queueMicrotask(() => this.onopen()); }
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
    WebSocket: FakeSocket,
    window: Object.assign(new EventTarget(), { open: () => null }),
  });
});

afterEach(() => { Object.assign(globalThis, originals); });

function init(sdk: typeof loop) {
  sdk.init({ appName: 'Shop', network: 'local', onAccept: provider => { accepted.push(provider); } });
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
