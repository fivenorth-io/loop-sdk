import { afterEach, beforeEach, expect, test } from 'bun:test';
import { inspect } from 'node:util';
import { createLoopCip103Provider, type LoopCip103Bridge } from '../src/cip103/loop-adapter';
import { renderConnectQrSvg } from '../src/connect-qr';
import { loop } from '../src/index';
import { describeError } from '../src/log';
import type { Provider } from '../src/provider';

const TICKET = 'madeUpTicket';
const TOKEN = 'madeUpToken';
const EMAIL = 'madeUpEmail@example.com';
const PARTY = 'madeUpParty::1220aa';
const CONTENT = 'madeUpContent';
const SIGNATURE = 'madeUpSignature';

const page = globalThis as any;
const names = ['console', 'document', 'fetch', 'localStorage', 'setInterval', 'WebSocket', 'window'];
const originals = Object.fromEntries(names.map(name => [name, page[name]]));
const timers: Timer[] = [];
let printed: string[];
let answers: Record<string, () => Response>;
let socket: FakeSocket;

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = 1;
  sent: any[] = [];
  onopen!: () => void;
  onclose!: () => void;
  onmessage!: (event: { data: string }) => void;
  constructor(public url: string, public protocols: string[]) { socket = this; queueMicrotask(() => this.onopen()); }
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; this.onclose(); }
  receive(message: object) { this.onmessage({ data: JSON.stringify({ request_id: '', ticket: { ticket_id: TICKET }, ...message }) }); }
}

const refuse = (...quoted: unknown[]): never => { throw new TypeError(`Invalid value: ${quoted.join(' ')}`); };

beforeEach(() => {
  printed = [];
  answers = {
    tickets: () => Response.json({ ticket_id: TICKET, auth_token: TOKEN }),
    transfer: () => Response.json({ payload: { commands: [{ memo: CONTENT }] } }),
    disconnect: () => new Response(),
  };
  const stored = new Map<string, string>();
  Object.assign(globalThis, {
    console: new Proxy(console, { get: () => (...args: unknown[]) => {
      printed.push(args.map(arg => typeof arg === 'string' ? arg : inspect(arg, { depth: null })).join(' '));
    } }),
    document: {},
    fetch: async (url: string) => answers[url.split('/').at(-1)!]!(),
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
    setInterval: (run: () => void, ms: number) => { const timer = originals.setInterval(run, ms); timers.push(timer); return timer; },
    WebSocket: FakeSocket,
    window: Object.assign(new EventTarget(), { open: () => ({ closed: false, focus() {}, close() {} }) }),
  });
});

afterEach(() => {
  timers.splice(0).forEach(clearInterval);
  Object.assign(globalThis, originals);
});

function newLoop(onAccept?: (provider: Provider) => void) {
  const sdk = new (loop.constructor as new () => typeof loop)();
  Object.assign(sdk, { showQrCode() {} });
  sdk.init({ appName: 'Shop', network: 'local', onAccept });
  return sdk;
}

async function signIn(onAccept: (provider: Provider) => void = () => {}) {
  let provider!: Provider;
  const sdk = newLoop(accepted => { provider = accepted; onAccept(accepted); });
  await sdk.connect();
  socket.receive({ type: 'handshake_accept', payload: { partyId: PARTY, publicKey: 'madeUpKey', email: EMAIL, authToken: TOKEN } });
  return { sdk, provider };
}

async function until(condition: () => unknown) {
  for (const end = Date.now() + 2000; Date.now() < end; await Bun.sleep(2)) if (condition()) return;
  throw new Error(`never happened: ${condition}`);
}

function expectPrinted(...lines: string[]) {
  expect(printed.join('\n')).not.toContain('madeUp');
  const firstLines = printed.map(text => text.split('\n')[0]!);
  for (const line of lines) expect(firstLines).toContain(line);
}

test('the console shows the type, request ID, status and error code of each message', async () => {
  const { provider } = await signIn();
  const answered = Promise.allSettled([
    provider.signMessage(CONTENT),
    provider.signMessage(CONTENT),
    provider.transfer('madeUpRecipient', '1', undefined, { memo: CONTENT, message: CONTENT }),
    provider.transfer('madeUpRecipient', '2', undefined, { memo: CONTENT, message: CONTENT }),
  ]);
  await until(() => socket.sent.length === 4);
  const [signing, refused, transfer, failing] = socket.sent.map(request => request.request_id);

  socket.receive({ type: 'sign_raw_data_response', request_id: signing, payload: { signature: SIGNATURE } });
  socket.receive({ type: 'reject_request', request_id: refused, payload: { code: 'APPROVAL_UNAVAILABLE', message: CONTENT } });
  socket.receive({ type: 'transaction_progress', payload: { request_id: transfer, status: 'signed', signature: SIGNATURE, party: PARTY } });
  const receipt = { status: 'succeeded', update_id: 'madeUpUpdate', update_data: { events: [{ memo: CONTENT }] } };
  socket.receive({ type: 'transaction_completed', request_id: transfer, payload: receipt });
  socket.receive({ type: 'transaction_completed', request_id: failing, payload: { status: 'failed', error_message: CONTENT } });

  expect(await answered).toMatchObject([
    { value: { signature: SIGNATURE } },
    { reason: { code: 'APPROVAL_UNAVAILABLE', message: CONTENT } },
    { value: receipt },
    { value: { status: 'failed', error: { error_message: CONTENT } } },
  ]);
  expectPrinted(
    '[LoopSDK] Connected to ticket server.',
    '[LoopSDK] WS message received: handshake_accept',
    `[LoopSDK] WS message received: sign_raw_data_response ${signing}`,
    `[LoopSDK] WS message received: reject_request ${refused} APPROVAL_UNAVAILABLE`,
    `[LoopSDK] WS message received: transaction_progress ${transfer} signed`,
    `[LoopSDK] WS message received: transaction_completed ${transfer} succeeded`,
    `Received response: transaction_completed ${transfer} succeeded`,
    `[LoopSDK] WS message received: transaction_completed ${failing} failed`,
    `Received response: transaction_completed ${failing} failed`,
  );
});

test('the console shows the code that ended the session and the status of a failed disconnect', async () => {
  answers.disconnect = () => new Response(CONTENT, { status: 503 });
  await signIn();
  socket.receive({ type: 'unauthorized', code: 'SESSION_EXPIRED', message: CONTENT, payload: { email: EMAIL, authToken: TOKEN } });
  await until(() => printed.at(-1)!.includes('disconnect'));
  expectPrinted(
    '[LoopSDK] Detected session invalidation: unauthorized SESSION_EXPIRED',
    '[LoopSDK] Disconnected from ticket server.',
    '[LoopSDK] Failed to disconnect connect ticket. Error 503',
  );
});

test('the console shows how a refused and a revoked connect end', async () => {
  await newLoop().connect();
  socket.receive({ type: 'handshake_reject', payload: { email: EMAIL } });
  await newLoop().connect();
  socket.receive({ type: 'ticket_revoked', payload: { ticket_id: TICKET, status: 'rejected', email: EMAIL } });
  expectPrinted(
    '[LoopSDK] WS message received: handshake_reject',
    '[LoopSDK] Entering HANDSHAKE_REJECT flow',
    '[LoopSDK] WS message received: ticket_revoked rejected',
    '[LoopSDK] Entering TICKET_REVOKED flow',
  );
});

test('the console shows the kind of error when a connect fails, the page gets all of it', async () => {
  localStorage.setItem('loop_connect', `{"email":"${EMAIL}","authToken":${TOKEN}}`);
  page.WebSocket = class { constructor(url: string, protocols: string[]) { refuse(url, protocols); } };
  await expect(newLoop().connect()).rejects.toThrow(TOKEN);
  const link = `https://loop.test/.connect/?ticketId=${TICKET}&redirectUrl=${'a'.repeat(1300)}`;
  expect(renderConnectQrSvg(link, 198)).toBeNull();
  expectPrinted(
    'Failed to parse existing connection info, local storage is corrupted. SyntaxError',
    '[LoopSDK] Failed to connect. TypeError',
    `[LoopSDK] Failed to generate QR code for a connect link of ${link.length} characters. Error`,
  );
});

test('the console shows the status when a stored session fails its check', async () => {
  const check = (answer: () => Response) => {
    answers.account = answer;
    localStorage.setItem('loop_connect', JSON.stringify({
      sessionId: 'session', ticketId: TICKET, ticketAuthToken: TOKEN, authToken: TOKEN, partyId: PARTY, publicKey: 'madeUpKey', email: EMAIL,
    }));
    return newLoop().autoConnect();
  };
  await check(() => new Response(CONTENT, { status: 401 }));
  await expect(check(() => new Response(CONTENT, { status: 503 }))).rejects.toThrow('status 503');
  await expect(check(() => refuse('Bearer', TOKEN))).rejects.toThrow(TOKEN);
  await check(() => Response.json({ party_id: 'madeUpOther::1220bb', public_key: 'madeUpKey', email: EMAIL }));
  expectPrinted(
    'Unauthorized error when verifying session. Error Session verification failed with status 401.',
    '[LoopSDK] Failed to verify session. Error 503',
    '[LoopSDK] Failed to verify session. TypeError',
    '[LoopSDK] Stored partyId does not match verified account. Clearing cached session.',
  );
});

test('the console shows the kind of error when a request fails', async () => {
  const { provider } = await signIn();
  answers.transfer = () => Response.json({ code: 'TRANSFER_REFUSED', message: CONTENT }, { status: 400 });
  await expect(provider.transfer('madeUpRecipient', '1')).rejects.toThrow(CONTENT);
  answers.transfer = () => new Response(CONTENT, { status: 502 });
  await expect(provider.transfer('madeUpRecipient', '1')).rejects.toThrow(CONTENT);

  page.window.open = () => ({ closed: true });
  socket.send = raw => { if (raw.includes('POPUP_CLOSED')) refuse(raw, TOKEN); };
  await expect(provider.signMessage(CONTENT)).rejects.toThrow('popup was closed');
  socket.send = refuse;
  await expect(provider.signMessage(CONTENT)).rejects.toThrow(CONTENT);

  page.WebSocket = class { static OPEN = 1; constructor(url: string, protocols: string[]) { refuse(url, protocols); } };
  socket.close();
  await expect(provider.signMessage(CONTENT)).rejects.toThrow(TOKEN);
  expectPrinted(
    'Failed to prepare transfer. 400 TRANSFER_REFUSED',
    'Failed to prepare transfer. 502 ',
    '[LoopSDK] failed to reject pending request TypeError',
    '[LoopSDK] error when sending request TypeError',
    '[LoopSDK] error when checking connection status TypeError',
  );
});

test("the console shows where the page's own callback failed", async () => {
  await signIn(function welcome(provider) { refuse(provider.email); });

  const account = {
    party_id: PARTY, public_key: 'key', auth_token: TOKEN,
    cip103: { primary: true, partyId: PARTY, publicKey: 'key', hint: 'madeUpParty', namespace: '1220aa', status: 'allocated' as const, networkId: 'canton:test', signingProviderId: 'loop' },
  };
  const cip103 = createLoopCip103Provider({
    walletUrl: 'https://loop.test', restore: async () => {}, account: async () => account,
    providerStatus: async () => ({ network_id: 'canton:test', signing_provider_id: 'loop', is_network_connected: true }),
    signMessage: async () => SIGNATURE, onSessionChanged: () => {},
  } as unknown as LoopCip103Bridge);
  cip103.on('messageSignature', function showSignature(event) { if (event.status === 'signed') refuse(event.signature); });
  expect(await cip103.request({ method: 'signMessage', params: { message: CONTENT } })).toEqual({ signature: SIGNATURE });

  expectPrinted('Failed to update local storage with auth token. TypeError', '[LoopSDK] CIP-0103 listener failed TypeError');
  expect(printed.join('\n')).toMatch(/at welcome \(.*console\.test\.ts/);
  expect(printed.join('\n')).toMatch(/at showSignature \(.*console\.test\.ts/);
});

test('the console shows the kind of error when the ticket of a canceled connect is not released', async () => {
  const sdk = newLoop();
  const cip103 = sdk.getCip103Provider();
  let makeTicket: (() => void) | undefined;
  const answer = page.fetch;
  page.fetch = async (url: string) => {
    if (url.endsWith('/tickets')) await new Promise<void>(resolve => { makeTicket = resolve; });
    return answer(url);
  };
  answers.disconnect = () => refuse('Bearer', TOKEN);

  const connecting = cip103.request({ method: 'connect' }).catch(error => error);
  await until(() => makeTicket);
  await cip103.request({ method: 'disconnect' });
  makeTicket!();
  expect(await connecting).toMatchObject({ code: 4100 });
  await until(() => printed.length);
  expectPrinted('[LoopSDK] Failed to withdraw a connect ticket. TypeError');
});

test('an error is described by its name, code and stack frames in every browser', () => {
  const describe = (stack: string) => describeError({ name: 'TypeError', message: `${CONTENT}\n${EMAIL}`, code: 'FAILED', stack });
  const chrome = (shop: string) => `    at welcome (https://shop.test/app.js:10:5)\n    at async ${shop}:1:1`;
  const firefox = (shop: string) => `welcome@https://shop.test/app.js:10:5\n@${shop}:1:1`;
  for (const shop of [`https://shop.test/shop?time=10:20:30&token=${TOKEN}`, `https://shop.test/shop#${EMAIL}`]) {
    expect(describe(`TypeError: ${CONTENT}\n${EMAIL}\n${chrome(shop)}`)).toBe(`TypeError FAILED\n${chrome('https://shop.test/shop')}`);
    expect(describe(firefox(shop))).toBe(`TypeError FAILED\n${firefox('https://shop.test/shop')}`);
  }
  expect(describe(`TypeError: ${CONTENT}\n${EMAIL}`)).toBe('TypeError FAILED');
  expect(describeError(CONTENT)).toBe('');
  for (const code of [[CONTENT], Symbol(CONTENT), Object.create(null)]) expect(describeError({ name: 'Error', code })).toBe('Error');
});
