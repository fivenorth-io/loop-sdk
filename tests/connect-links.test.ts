import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';

type ModalOptions = { urls: string[]; onRefresh: () => void; onDismiss: () => void };
let modal: { urls: string[]; noLink: string | null; isInPage: boolean; options: ModalOptions } | null;
mock.module('../src/connect-modal', () => ({
  openConnectModal: (options: ModalOptions) => {
    const opened = { urls: options.urls, noLink: null as string | null, isInPage: true, options };
    modal = opened;
    return {
      close() { if (modal === opened) modal = null; },
      show(urls: string[]) { Object.assign(opened, { urls, noLink: null }); },
      expire(reason: string) { opened.noLink = reason; },
      isInPage: () => opened.isInPage,
    };
  },
}));
const { loop } = await import('../src/index');
type SDK = typeof loop;

const PARTY = { partyId: 'alice::1220', publicKey: 'key' };
const sessionOf = (n: number) => JSON.stringify({ ...PARTY, sessionId: 's', ticketId: `ticket-${n}`, ticketAuthToken: `token-${n}`, authToken: `token-${n}` });
const LATE = 11;
const MINUTE = 60;
const HOUR = 60 * MINUTE;

const page = globalThis as any;
const names = ['clearInterval', 'document', 'fetch', 'localStorage', 'setInterval', 'WebSocket', 'window'];
const originals = Object.fromEntries(names.map(name => [name, page[name]]));

type Ticket = { n: number; status: 'pending' | 'approved' | 'rejected' | 'withdrawn'; expires: number; host: string; keepsApproval?: boolean; approval?: object };
type Waiting = { answer: () => void; fail: () => void };
let backend: { life: number; isOld: boolean; knowsUser: boolean; answers: 'at once' | 'never' | 'later' | 'empty'; waiting: Waiting[]; asked: number };
let tickets: Ticket[];
let sockets: FakeSocket[];
/** For new sockets. */
let network: 'works' | 'fails' | 'hangs';
/** What a page that sleeps hasn't heard yet. */
let unheard: (() => void)[] | null;
let timers: { run: () => void }[];
let now: number;
let stored: string | null;
let accepted: any[];
let rejected: number;
let links: string[][];
let sdk: SDK;

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = 0;
  /** The page knows nothing of it. */
  isCut = false;
  sent: any[] = [];
  n: number;
  onopen!: () => void;
  onclose!: (event: object) => void;
  onmessage!: (event: { data: string }) => void;
  constructor(url: string, protocols: string[]) {
    this.n = Number(url.split('-').at(-1));
    expect(protocols).toContain(`loop-ticket-auth.token-${this.n}`);
    sockets.push(this);
    queueMicrotask(() => this.connect());
  }
  connect() {
    if (network === 'hangs' || this.readyState !== 0) return;
    const ticket = tickets[this.n - 1];
    if (network === 'fails' || (ticket && ticket.status !== 'approved' && !isLive(this.n))) return this.drop();
    // Only one socket waits for the answer to a link.
    if (ticket?.status === 'pending') sockets.filter(other => other.n === this.n && hears(other)).forEach(other => other.drop());
    this.readyState = 1;
    this.onopen();
    if (ticket?.approval && now < ticket.expires) this.receive(ticket.approval);
  }
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; }
  drop() { this.close(); this.onclose({}); }
  receive(message: object) {
    if (!hears(this)) return;
    const hear = () => { if (this.readyState === 1) this.onmessage({ data: JSON.stringify(message) }); };
    if (unheard) unheard.push(hear);
    else hear();
  }
}
const hears = ({ readyState, isCut }: FakeSocket) => readyState === 1 && !isCut;

const settle = async () => { for (let i = 0; i < 20; i++) await null; };

async function pass(seconds: number, check = () => {}) {
  for (let i = 0; i < seconds; i++) {
    setSystemTime(now += 1_000);
    for (const timer of [...timers]) timer.run();
    await settle();
    check();
  }
}

/** Nothing runs in the page, and when it wakes up its timers come first. */
async function sleep(seconds: number, meanwhile = () => {}) {
  unheard = [];
  setSystemTime(now += seconds * 500);
  meanwhile();
  setSystemTime(now += seconds * 500);
  const late = unheard;
  unheard = null;
  for (const timer of [...timers]) timer.run();
  for (const hear of late) hear();
  await settle();
}

const isLive = (n: number) => {
  const ticket = tickets[n - 1]!;
  return ticket.status === 'pending' && now < ticket.expires;
};
const listening = () => sockets.filter(hears).map(({ n }) => n);

/** The backend from before needs the site to listen, the one after it keeps an approval for it. */
function answer(n: number, type: 'handshake_accept' | 'handshake_reject') {
  if (!isLive(n)) return 404;
  const ticket = tickets[n - 1]!;
  const message = { type, payload: PARTY };
  const isKept = ticket.keepsApproval && type === 'handshake_accept';
  const isHeard = listening().includes(n);
  ticket.status = type === 'handshake_reject' ? 'rejected' : isHeard || isKept ? 'approved' : 'withdrawn';
  if (isKept) ticket.approval = message;
  sockets.findLast(socket => socket.n === n && hears(socket))?.receive(message);
  return isHeard || isKept ? 200 : 404;
}
const approve = (n: number) => answer(n, 'handshake_accept');

function request(url: string, options: RequestInit) {
  const { host, pathname } = new URL(url);
  if (pathname.endsWith('/pair/tickets')) {
    const keepsApproval = !backend.isOld && JSON.parse(options.body as string).reconnects === true;
    const n = tickets.push({ n: tickets.length + 1, status: 'pending', expires: now + backend.life * 1_000, host, keepsApproval });
    return Response.json({ ticket_id: `ticket-${n}`, auth_token: `token-${n}`, ...(backend.isOld ? {} : { expires_in: backend.life }) });
  }
  if (pathname.endsWith('/pair/account')) {
    return backend.knowsUser ? Response.json({ party_id: PARTY.partyId, public_key: PARTY.publicKey }) : new Response(null, { status: 401 });
  }
  const n = Number(/ticket-(\d+)\/disconnect$/.exec(pathname)![1]);
  const ticket = tickets[n - 1] ?? { status: 'approved', host };
  expect((options.headers as any).Authorization).toBe(`Bearer token-${n}`);
  expect(ticket.host).toBe(host);
  if (ticket.status === 'pending' ? backend.isOld || !isLive(n) : ticket.status !== 'approved') return new Response(null, { status: 404 });
  ticket.status = 'withdrawn';
  return new Response(null, { status: 204 });
}

beforeEach(() => {
  backend = { life: 120, isOld: false, knowsUser: false, answers: 'at once', waiting: [], asked: 0 };
  tickets = [];
  sockets = [];
  network = 'works';
  unheard = null;
  timers = [];
  stored = null;
  accepted = [];
  rejected = 0;
  links = [];
  modal = null;
  setSystemTime(now = Date.parse('2027-01-04T09:00:00Z'));
  Object.assign(globalThis, {
    clearInterval: (timer: { run: () => void }) => { timers = timers.filter(other => other !== timer); },
    document: { hidden: false },
    fetch: (url: string, options: RequestInit) => {
      if (url.endsWith('/pair/tickets')) backend.asked++;
      const lost = new TypeError('Failed to fetch');
      if (backend.answers === 'never') return Promise.reject(lost);
      if (backend.answers === 'empty') return Promise.resolve(Response.json({}));
      if (backend.answers === 'at once' || url.endsWith('/disconnect')) return Promise.resolve(request(url, options));
      return new Promise((resolve, reject) => {
        backend.waiting.push({ answer: () => resolve(request(url, options)), fail: () => reject(lost) });
      });
    },
    localStorage: {
      getItem: () => stored,
      setItem: (_: string, value: string) => { stored = value; },
      removeItem: () => { stored = null; },
    },
    setInterval: (run: () => void) => { const timer = { run }; timers.push(timer); return timer; },
    WebSocket: FakeSocket,
    window: Object.assign(new EventTarget(), { open: () => null }),
  });
  sdk = new (loop.constructor as new () => SDK)();
  init();
});

afterEach(() => {
  sdk.logout();
  setSystemTime();
  Object.assign(globalThis, originals);
});

function init(network: 'local' | 'testnet' = 'local', more = {}) {
  sdk.init({ appName: 'Shop', network, onAccept: provider => { accepted.push(provider); }, onReject: () => { rejected++; }, ...more });
}
const onConnectUrls = (urls: string[]) => { links.push(urls); };

const closeWindow = () => {
  const { onDismiss } = modal!.options;
  modal = null;
  onDismiss();
};
const linkOf = (n: number) => [`http://localhost:3001/.connect/?ticketId=ticket-${n}`, `http://localhost:3000/.connect/?ticketId=ticket-${n}`];
const shown = () => (modal && !modal.noLink ? Number(modal.urls[0]!.split('-').at(-1)) : null);
const backends = [['a backend that says how long a link lives', false], ['the backend from before', true]] as const;

async function sign() {
  const signing = accepted[0].signMessage('hello');
  await settle();
  const socket = sockets.findLast(({ sent }) => sent.length > 0)!;
  socket.receive({ request_id: socket.sent[0].request_id, type: 'sign_raw_message', payload: 'signature' });
  await pass(1);
  return { n: socket.n, signature: await signing };
}

test.each(backends)('an open window never shows a dead code, with %s', async (_, isOld) => {
  backend.isOld = isOld;
  await sdk.connect();
  await pass(3 * HOUR, () => {
    if (shown() !== null) expect(isLive(shown()!) && listening().includes(shown()!)).toBeTrue();
  });
  expect(modal!.noLink).toBe('expired');
  expect(tickets.length).toBe(11);
  expect(tickets.at(-1)!.expires).toBeGreaterThan(now - 3 * HOUR * 1_000 + 10 * MINUTE * 1_000);
  expect(listening()).toEqual([11]);
});

test('the window has a code at every moment of its first ten minutes', async () => {
  await sdk.connect();
  await pass(10 * MINUTE, () => { expect(shown()).not.toBeNull(); });
});

test('the code changes in time when the backend gives links less time', async () => {
  backend.life = 40;
  await sdk.connect();
  await pass(5 * MINUTE, () => { if (tickets.length < 11) expect(isLive(shown()!)).toBeTrue(); });
  expect(tickets.length).toBeGreaterThan(10);
});

test.each(backends)('someone who scanned the last code can still approve, with %s', async (_, isOld) => {
  backend.isOld = isOld;
  await sdk.connect();
  await pass(MINUTE);
  expect(shown()).toBe(2);
  await pass(59);
  expect(approve(1)).toBe(200);
  expect(accepted).toHaveLength(1);
  expect(modal).toBeNull();
  expect(JSON.parse(stored!)).toMatchObject({ ...PARTY, ticketId: 'ticket-1', ticketAuthToken: 'token-1', authToken: 'token-1' });
  expect(await sign()).toEqual({ n: 1, signature: 'signature' });
  sockets[0]!.drop();
  expect(await sign()).toEqual({ n: 1, signature: 'signature' });
  expect(sockets.at(-1)!.n).toBe(1);
  expect(tickets[1]!.status).toBe(isOld ? 'pending' : 'withdrawn');
  expect(approve(2)).toBe(404);
  await pass(HOUR);
  expect(tickets).toHaveLength(2);
  sdk.logout();
  expect(tickets[0]!.status).toBe('withdrawn');
});

test('a yes to a new code stores the session of that link', async () => {
  await sdk.connect();
  await pass(MINUTE);
  expect(approve(2)).toBe(200);
  expect(JSON.parse(stored!)).toMatchObject({ ...PARTY, ticketId: 'ticket-2', ticketAuthToken: 'token-2', authToken: 'token-2' });
});

test('an error in the onAccept of the page does not leave the window open', async () => {
  init('local', { onAccept: () => { throw new Error('the page broke'); } });
  await sdk.connect();
  expect(approve(1)).toBe(200);
  expect(modal).toBeNull();
});

test('an approval that arrives just after its link expired counts', async () => {
  await sdk.connect();
  await pass(2 * MINUTE + 5);
  sockets[0]!.receive({ type: 'handshake_accept', payload: PARTY });
  expect(accepted).toHaveLength(1);
});

test('an answer to a link that ended does not count', async () => {
  await sdk.connect();
  const { onmessage } = sockets[0]!;
  await sdk.connect();
  onmessage({ data: JSON.stringify({ type: 'handshake_accept', payload: PARTY }) });
  expect(accepted).toBeEmpty();
  expect(shown()).toBe(2);
});

test('a no to the last code ends the connect', async () => {
  await sdk.connect();
  await pass(MINUTE);
  expect(answer(1, 'handshake_reject')).toBe(200);
  await settle();
  expect(rejected).toBe(1);
  expect(modal).toBeNull();
  expect(tickets.map(({ status }) => status)).toEqual(['rejected', 'withdrawn']);
  expect(listening()).toBeEmpty();
});

test('an error on the socket of the last code does not end the connect', async () => {
  await sdk.connect();
  await pass(MINUTE);
  sockets[0]!.receive({ type: 'error', payload: { code: 'UNAUTHENTICATED' } });
  sockets[0]!.receive({ type: 'ticket_revoked', payload: { status: 'expired' } });
  expect(rejected).toBe(0);
  expect(shown()).toBe(2);
});

test('the button in the window starts over', async () => {
  await sdk.connect();
  await pass(HOUR);
  expect(shown()).toBeNull();
  modal!.options.onRefresh();
  expect(modal!.noLink).toBe('waiting');
  await settle();
  expect(shown()).toBe(12);
  await pass(10 * MINUTE, () => { expect(isLive(shown()!)).toBeTrue(); });
  expect(approve(shown()!)).toBe(200);
  expect(accepted).toHaveLength(1);
});

test('without a connection the window says so, tries a few times and goes on by itself', async () => {
  await sdk.connect();
  await pass(50);
  backend.answers = 'never';
  await pass(69);
  expect(shown()).toBe(1);
  await pass(1);
  expect(modal!.noLink).toBe('failed');
  expect(backend.asked).toBeLessThanOrEqual(1 + 7);
  backend.answers = 'at once';
  await pass(10);
  expect(isLive(shown()!)).toBeTrue();
  backend.answers = 'never';
  await pass(HOUR);
  expect(backend.asked).toBeLessThanOrEqual(1 + 10);
  modal!.options.onRefresh();
  await settle();
  expect(modal!.noLink).toBe('failed');
});

test('a request that hangs does not stop the next one', async () => {
  await sdk.connect();
  await pass(59);
  backend.answers = 'later';
  await pass(5);
  const [late] = backend.waiting;
  backend.answers = 'at once';
  await pass(10);
  expect(shown()).toBe(2);
  late!.answer();
  await settle();
  expect(shown()).toBe(2);
  expect(tickets[2]!.status).toBe('withdrawn');
});

test('a request that fails late does not count for the next one', async () => {
  await sdk.connect();
  backend.answers = 'later';
  await pass(2 * MINUTE + 5);
  expect(modal!.noLink).toBe('waiting');
  backend.waiting.at(-2)!.fail();
  await settle();
  expect(modal!.noLink).toBe('waiting');
  backend.waiting.at(-1)!.fail();
  await settle();
  expect(modal!.noLink).toBe('failed');
});

test('a press on the button waits for the answer, but not for ever', async () => {
  await sdk.connect();
  await pass(HOUR);
  backend.answers = 'later';
  const { asked } = backend;
  modal!.options.onRefresh();
  modal!.options.onRefresh();
  expect(backend.asked).toBe(asked + 1);
  await pass(HOUR);
  expect(modal!.noLink).toBe('failed');
  expect(backend.asked).toBe(asked + 10);
});

test.each(backends)('a code whose socket drops stays and can be approved, with %s', async (_, isOld) => {
  backend.isOld = isOld;
  await sdk.connect();
  for (const isHidden of [false, true]) {
    page.document.hidden = isHidden;
    await pass(5);
    sockets.at(-1)!.drop();
    await pass(1, () => { expect(shown()).toBe(1); });
    expect(listening()).toEqual([1]);
  }
  expect(approve(1)).toBe(200);
  expect(accepted).toHaveLength(1);
  expect(tickets).toHaveLength(1);
  expect(await sign()).toEqual({ n: 1, signature: 'signature' });
});

test.each(backends)('only a code whose socket cannot open again is replaced, with %s', async (_, isOld) => {
  backend.isOld = isOld;
  await sdk.connect();
  await pass(20);
  network = 'fails';
  sockets[0]!.drop();
  await pass(1);
  expect(shown()).toBe(1);
  expect(tickets).toHaveLength(1);
  await pass(1);
  expect(shown()).toBe(2);
  await pass(1);
  expect(modal!.noLink).toBe('expired');
  network = 'works';
  await pass(3);
  expect(shown()).toBe(2);
  expect(listening().sort()).toEqual([1, 2]);
  expect(tickets).toHaveLength(2);
  expect(approve(1)).toBe(200);
  expect(accepted).toHaveLength(1);
});

test('an approval that comes while the connection is gone counts', async () => {
  await sdk.connect();
  await pass(20);
  network = 'fails';
  backend.answers = 'never';
  sockets[0]!.drop();
  await pass(65);
  expect(modal!.noLink).toBe('failed');
  expect(approve(1)).toBe(200);
  network = 'works';
  await pass(10);
  expect(accepted).toHaveLength(1);
  expect(modal).toBeNull();
  expect(JSON.parse(stored!)).toMatchObject({ ...PARTY, ticketId: 'ticket-1', authToken: 'token-1' });
  expect(tickets).toHaveLength(1);
});

test('the window shows its code again when the connection is back', async () => {
  await sdk.connect();
  await pass(20);
  network = 'fails';
  backend.answers = 'never';
  sockets[0]!.drop();
  await pass(5);
  expect(modal!.noLink).toBe('failed');
  network = 'works';
  await pass(10);
  expect(shown()).toBe(1);
  expect(tickets).toHaveLength(1);
});

test.each([
  ['its connection is cut', () => { sockets[0]!.isCut = true; }, false],
  ['its connection is cut and nobody has noticed', () => { sockets[0]!.receive = () => {}; }, false],
  ['its connection holds', () => {}, true],
])('a page that sleeps during the approval is connected when it wakes up, also when %s', async (_, step, isOldToo) => {
  for (const isOld of isOldToo ? [false, true] : [false]) {
    backend.isOld = isOld;
    tickets = [];
    sockets = [];
    accepted = [];
    await sdk.connect();
    await pass(10);
    page.document.hidden = true;
    await sleep(60, () => {
      step();
      expect(approve(1)).toBe(200);
    });
    page.document.hidden = false;
    await pass(5);
    expect(accepted).toHaveLength(1);
    expect(rejected).toBe(0);
    expect(modal).toBeNull();
    expect(JSON.parse(stored!)).toMatchObject({ ...PARTY, ticketId: 'ticket-1', authToken: 'token-1' });
    expect(await sign()).toEqual({ n: 1, signature: 'signature' });
    expect(listening()).toEqual([1]);
    sdk.logout();
  }
});

test('a page that wakes up listens to each of its codes that still lives', async () => {
  await sdk.connect();
  await pass(70);
  expect(listening()).toEqual([1, 2]);
  sockets.forEach(socket => { socket.isCut = true; });
  await sleep(30);
  await pass(1);
  expect(listening().sort()).toEqual([1, 2]);
  expect(sockets.filter(({ readyState }) => readyState === 1)).toHaveLength(2);
  expect(approve(1)).toBe(200);
  expect(accepted).toHaveLength(1);
});

test('a yes to the last code counts when the page sleeps until after its end', async () => {
  await sdk.connect();
  await pass(70);
  await sleep(90, () => { expect(approve(1)).toBe(200); });
  expect(accepted).toHaveLength(1);
});

test('a page that falls asleep right after its code came keeps that code', async () => {
  await sdk.connect();
  await sleep(30, () => { sockets[0]!.drop(); });
  expect(shown()).toBe(1);
  await pass(5);
  expect(listening()).toEqual([1]);
  expect(tickets).toHaveLength(1);
});

test.each(['fails', 'hangs'] as const)('a page whose next socket %s when it wakes up goes on with the one it has', async (state) => {
  await sdk.connect();
  network = state;
  await sleep(30);
  expect(approve(1)).toBe(200);
  expect(accepted).toHaveLength(1);
  expect(await sign()).toEqual({ n: 1, signature: 'signature' });
  expect(sockets.filter(({ readyState }) => readyState < 2)).toHaveLength(1);
});

test('only a timer that is more than five seconds late means a sleep', async () => {
  await sdk.connect();
  await sleep(5);
  expect(sockets).toHaveLength(1);
  await sleep(6);
  expect(sockets).toHaveLength(2);
});

test('the sockets from before a sleep end with their link', async () => {
  await sdk.connect();
  await pass(70);
  network = 'fails';
  await sleep(10);
  expect(listening()).toEqual([1, 2]);
  await pass(120 + LATE - 80);
  expect(listening()).not.toContain(1);
  expect(listening()).toContain(2);
});

test('logout() also closes the sockets from before a sleep', async () => {
  await sdk.connect();
  network = 'fails';
  await sleep(30);
  expect(listening()).toEqual([1]);
  sdk.logout();
  expect(listening()).toBeEmpty();
});

test('a page that wakes up before its network tries again', async () => {
  await sdk.connect();
  network = 'fails';
  backend.answers = 'never';
  await sleep(30, () => {
    sockets[0]!.isCut = true;
    expect(approve(1)).toBe(200);
  });
  await pass(2);
  network = 'works';
  await pass(3);
  expect(accepted).toHaveLength(1);
});

test.each(backends)('a page that wakes up too late has a new code, with %s', async (_, isOld) => {
  backend.isOld = isOld;
  await sdk.connect();
  await sleep(HOUR, () => { expect(approve(1)).toBe(404); });
  expect(shown()).toBe(2);
  expect(accepted).toBeEmpty();
  await pass(LATE);
  expect(listening()).toEqual([2]);
  expect(sockets.filter(({ n }) => n === 1)).toHaveLength(1);
});

test('a socket that hangs gives way to another, which gets more time', async () => {
  const opening = () => sockets.filter(({ readyState }) => readyState === 0).map(({ n }) => n);
  network = 'hangs';
  await sdk.connect();
  await pass(9);
  expect(sockets).toHaveLength(1);
  expect(shown()).toBe(1);
  await pass(1);
  expect(sockets.map(({ n }) => n)).toEqual([1, 1, 2]);
  expect(opening()).toEqual([1, 2]);
  backend.answers = 'never';
  await pass(10);
  expect(sockets.map(({ n }) => n)).toEqual([1, 1, 2, 2]);
  await pass(19);
  expect(sockets).toHaveLength(4);
  network = 'works';
  sockets.forEach(socket => socket.connect());
  await pass(1);
  expect(listening()).toEqual([1, 2]);
  expect(shown()).toBe(2);
});

test('a page whose sockets are all refused gives up after a while', async () => {
  network = 'fails';
  await sdk.connect();
  await pass(HOUR);
  expect(tickets).toHaveLength(11);
  expect(sockets.length).toBeLessThan(60);
  expect(modal!.noLink).toBe('expired');
});

test('a session that hears its approval again leaves what another tab stored', async () => {
  await sdk.connect();
  expect(approve(1)).toBe(200);
  stored = sessionOf(9);
  sockets[0]!.receive({ type: 'handshake_accept', payload: PARTY });
  expect(accepted).toHaveLength(1);
  expect(stored).toBe(sessionOf(9));
});

test('only the answer ends a link that waits', async () => {
  await sdk.connect();
  sockets[0]!.receive({ type: 'ticket_revoked', payload: { status: 'expired' } });
  sockets[0]!.receive({ type: 'ticket_revoked', payload: { status: 'revoked' } });
  expect(rejected).toBe(0);
  expect(shown()).toBe(1);
  sockets[0]!.receive({ type: 'ticket_revoked', payload: { status: 'rejected' } });
  expect(rejected).toBe(1);
  expect(modal).toBeNull();
});

test('a page that cannot open a socket asks for no more links', async () => {
  page.WebSocket = class { constructor() { throw new Error('blocked'); } };
  init('local', { onConnectUrls });
  await expect(sdk.connect()).rejects.toThrow('blocked');
  await pass(HOUR);
  expect(tickets).toHaveLength(1);
  expect(timers).toBeEmpty();
});

test('an answer without a link counts as a failed one', async () => {
  await sdk.connect();
  await pass(59);
  backend.answers = 'empty';
  await expect(sdk.connect()).rejects.toThrow('The server sent no connect ticket.');
  expect(isLive(shown()!)).toBeTrue();
  await pass(MINUTE + 1);
  expect(modal!.noLink).toBe('failed');
  backend.answers = 'at once';
  await pass(10);
  expect(isLive(shown()!)).toBeTrue();
});

test('a page in the background asks for no links and has a new code when the user is back', async () => {
  await sdk.connect();
  page.document.hidden = true;
  await pass(HOUR);
  expect(tickets).toHaveLength(1);
  expect(modal!.noLink).toBe('expired');
  page.document.hidden = false;
  await pass(1);
  expect(shown()).toBe(2);
});

test.each([
  ['closing the window', closeWindow],
  ['logout()', () => sdk.logout()],
  ['init() with another network', () => init('testnet')],
  ['a CIP-103 disconnect', () => sdk.getCip103Provider().request({ method: 'disconnect' }).catch(() => {})],
])('after %s nobody can approve a link', async (_, end) => {
  for (const isOld of [false, true]) {
    backend.isOld = isOld;
    const first = tickets.length + 1;
    await sdk.connect();
    await pass(MINUTE);
    const asked = backend.asked;
    void end();
    await settle();
    expect(modal).toBeNull();
    expect(listening()).toBeEmpty();
    expect([approve(first), approve(first + 1)]).toEqual([404, 404]);
    if (!isOld) expect(tickets.slice(-2).map(({ status }) => status)).toEqual(['withdrawn', 'withdrawn']);
    await pass(HOUR);
    expect(backend.asked).toBe(asked);
    expect(accepted).toBeEmpty();
    init();
  }
});

test('a CIP-103 disconnect ends the link without a connection too', async () => {
  await sdk.connect();
  backend.answers = 'never';
  await sdk.getCip103Provider().request({ method: 'disconnect' });
  expect(modal).toBeNull();
  expect(listening()).toBeEmpty();
  approve(1);
  await pass(MINUTE);
  expect(accepted).toBeEmpty();
});

test('a CIP-103 connect that times out ends its link and closes the window', async () => {
  const provider = sdk.getCip103Provider({ connectTimeoutMs: 20 });
  const connect = () => provider.request({ method: 'connect' }).catch((error: unknown) => error);
  const connecting = connect();
  await settle();
  expect(shown()).toBe(1);
  expect(await connecting).toMatchObject({ code: -32002 });
  await settle();
  expect(modal).toBeNull();
  expect(() => sdk.getConnectUrl()).toThrow('Please call connect() first.');
  expect(approve(1)).toBe(404);
  expect(tickets[0]!.status).toBe('withdrawn');
  expect(stored).toBeNull();
  await pass(HOUR);
  expect(tickets).toHaveLength(1);

  backend.answers = 'later';
  expect(await connect()).toMatchObject({ code: -32002 });
  backend.waiting[0]!.answer();
  await settle();
  expect(modal).toBeNull();
  expect(tickets[1]!.status).toBe('withdrawn');
  expect([accepted.length, rejected]).toEqual([0, 0]);

  backend.answers = 'at once';
  void connect();
  await settle();
  expect(approve(3)).toBe(200);
  expect(accepted).toHaveLength(1);
});

test('a CIP-103 connect that times out leaves the session of another tab alone', async () => {
  const provider = sdk.getCip103Provider({ connectTimeoutMs: 20 });
  const connecting = provider.request({ method: 'connect' }).catch(() => {});
  await settle();
  tickets.push({ ...tickets[0]!, n: 2, status: 'approved' });
  stored = sessionOf(2);
  await connecting;
  await provider.request({ method: 'status' });
  expect(modal).toBeNull();
  expect(stored).toBe(sessionOf(2));
  await provider.request({ method: 'disconnect' });
  expect(tickets.map(({ status }) => status)).toEqual(['withdrawn', 'approved']);
});

test('a CIP-103 connect that times out leaves the link of another connect() alone', async () => {
  const provider = sdk.getCip103Provider({ connectTimeoutMs: 20 });
  const connect = () => provider.request({ method: 'connect' }).catch((error: unknown) => error);
  let timingOut = connect();
  await settle();
  await sdk.connect();
  expect(await timingOut).toMatchObject({ code: -32002 });
  expect(shown()).toBe(2);

  backend.answers = 'later';
  expect(await connect()).toMatchObject({ code: -32002 });
  backend.waiting.shift()!.answer();
  await settle();
  expect(shown()).toBe(2);

  backend.answers = 'at once';
  timingOut = connect();
  await settle();
  backend.answers = 'later';
  const connecting = sdk.connect();
  expect(await timingOut).toMatchObject({ code: -32002 });
  expect(modal).toBeNull();
  backend.waiting.shift()!.answer();
  await connecting;
  expect(shown()).toBe(5);
  expect(tickets.map(({ status }) => status)).toEqual(['withdrawn', 'withdrawn', 'withdrawn', 'withdrawn', 'pending']);
  expect(approve(5)).toBe(200);
  expect(accepted).toHaveLength(1);
});

test('a stored session comes back when its check takes longer than a CIP-103 connect', async () => {
  stored = sessionOf(0);
  Object.assign(backend, { answers: 'later', knowsUser: true });
  expect(await sdk.getCip103Provider({ connectTimeoutMs: 20 }).request({ method: 'connect' }).catch((error: unknown) => error)).toMatchObject({ code: -32002 });
  backend.waiting[0]!.answer();
  await settle();
  expect(accepted).toHaveLength(1);
});

test('an error in the onConnectUrls of the page does not stop the links', async () => {
  init('local', { onConnectUrls: (urls: string[]) => { links.push(urls); throw new Error('of the page'); } });
  await sdk.connect();
  await pass(2 * MINUTE);
  expect(links).toEqual([linkOf(1), linkOf(2), linkOf(3)]);
  expect(approve(3)).toBe(200);
});

test.each([
  ['closing the window', closeWindow],
  ['logout()', () => sdk.logout()],
])('%s ends a link that is still on its way', async (_, end) => {
  await sdk.connect();
  await pass(59);
  backend.answers = 'later';
  await pass(1);
  end();
  backend.answers = 'at once';
  backend.waiting[0]!.answer();
  await settle();
  expect(modal).toBeNull();
  expect(tickets.map(({ status }) => status)).toEqual(['withdrawn', 'withdrawn']);
});

test.each([
  ['the check of the stored session', sessionOf(0)],
  ['the request for the link', null],
])('logout() during %s stops connect()', async (_, session) => {
  stored = session;
  backend.answers = 'later';
  init('local', { onConnectUrls });
  const connecting = sdk.connect();
  await settle();
  sdk.logout();
  backend.answers = 'at once';
  for (const { answer: answerNow } of backend.waiting) answerNow();
  await connecting;
  await settle();
  expect(modal).toBeNull();
  expect(links).toBeEmpty();
  expect(tickets.map(({ status }) => status)).toEqual(session ? [] : ['withdrawn']);
  await sdk.connect();
  expect(shown()).toBe(tickets.length);
});

test('closing the first window also stops a second connect()', async () => {
  await sdk.connect();
  backend.answers = 'later';
  const connecting = sdk.connect();
  await settle();
  closeWindow();
  backend.answers = 'at once';
  backend.waiting[0]!.answer();
  await connecting;
  await settle();
  expect(modal).toBeNull();
  expect(rejected).toBe(1);
  expect(tickets.map(({ status }) => status)).toEqual(['withdrawn', 'withdrawn']);
});

test('a second connect() ends the links of the first', async () => {
  await sdk.connect();
  await pass(MINUTE);
  await sdk.connect();
  await settle();
  expect(shown()).toBe(3);
  expect(tickets.map(({ status }) => status)).toEqual(['withdrawn', 'withdrawn', 'pending']);
  await pass(MINUTE);
  expect(tickets).toHaveLength(4);
});

test('a link that nobody gets to see is withdrawn', async () => {
  await sdk.connect();
  backend.answers = 'later';
  const connecting = sdk.connect();
  await settle();
  approve(1);
  backend.answers = 'at once';
  backend.waiting[0]!.answer();
  await connecting;
  await settle();
  expect(accepted).toHaveLength(1);
  expect(tickets[1]!.status).toBe('withdrawn');
});

test('a page that takes the element out gets no new links and keeps the one it has', async () => {
  await sdk.connect();
  modal!.isInPage = false;
  await pass(119);
  expect(tickets).toHaveLength(1);
  expect(approve(1)).toBe(200);
  expect(accepted).toHaveLength(1);
});

test('a page with its own window hears of every link', async () => {
  init('local', { onConnectUrls });
  await sdk.connect();
  modal!.isInPage = false;
  expect(links).toEqual([linkOf(1)]);
  await pass(2 * MINUTE);
  expect(links).toEqual([linkOf(1), linkOf(2), linkOf(3)]);
  expect(sdk.getConnectUrls()).toEqual(linkOf(3));
});

test('a page that loads again finds the code that it showed last', async () => {
  await sdk.connect();
  await pass(MINUTE);
  expect(shown()).toBe(2);
  expect(JSON.parse(stored!)).toMatchObject({ ticketId: 'ticket-2', ticketAuthToken: 'token-2' });
});

test('a page whose stored code another tab took away stores its next one', async () => {
  await sdk.connect();
  stored = null;
  await pass(MINUTE);
  expect(JSON.parse(stored!)).toMatchObject({ ticketId: 'ticket-2', ticketAuthToken: 'token-2' });
});

test.each(['the session of another tab', sessionOf(1), sessionOf(9)])('a new code keeps the session that another tab stored: %s', async (session) => {
  await sdk.connect();
  stored = session;
  await pass(5 * MINUTE);
  expect(tickets.length).toBeGreaterThan(5);
  expect(stored).toBe(session);
});
