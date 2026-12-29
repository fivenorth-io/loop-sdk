import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

// Browsers get this build of qrcode, it draws on a canvas.
const qrcode = require('qrcode/lib/browser');
mock.module('qrcode', () => ({ default: qrcode }));
// connect-modal.test.ts replaces the modal for the rest of the run.
const { openConnectModal } = await import('../src/connect-modal?real' as string);

const LINK = 'https://wallet.test/.connect/?ticketId=ticket-1';
const OLD_WALLET = 'https://old-wallet.test/';
const NEXT = ['https://wallet.test/.connect/?ticketId=ticket-2', 'https://old-wallet.test/.connect/?ticketId=ticket-2'];
const page = globalThis as any;
const originals = { document: page.document, getComputedStyle: page.getComputedStyle };
let style: Record<string, string>;
let animations: Record<string, unknown>[];
let copied: string | undefined;
let refreshes: number;
let opened: string[];
let focused: FakeElement | null;

class FakeElement extends EventTarget {
  children: FakeElement[] = [];
  parentNode?: FakeElement;
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  shadow?: FakeElement;
  src?: string;
  texts = [''];
  hidden = false;
  disabled = false;
  tabIndex?: number;
  open = false;
  private drawn?: Uint8ClampedArray;

  constructor(public tag: string) { super(); }

  get textContent() { return this.texts.at(-1)!; }
  set textContent(text: string) { this.texts.push(text); }
  append(...nodes: FakeElement[]) {
    this.children.push(...nodes);
    for (const node of nodes) node.parentNode = this;
  }
  appendChild(node: FakeElement) { this.append(node); }
  replaceChildren(...nodes: FakeElement[]) {
    if (this.all.includes(focused!)) focused = null;
    for (const child of this.children) child.parentNode = undefined;
    this.children = [];
    this.append(...nodes);
  }
  querySelector(tag: string) { return this.children.find(child => child.tag === tag); }
  get all(): FakeElement[] { return this.children.flatMap(child => [child, ...child.all]); }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  attachShadow() { return (this.shadow = new FakeElement('shadow')); }
  getAnimations() { return animations; }
  showModal() { this.open = true; }
  focus() { if (this.tag === 'button' || this.tabIndex !== undefined) focused = this; }
  /** A browser takes the focus from a button that is disabled or taken out. */
  get activeElement() { return focused && !focused.disabled && this.all.includes(focused) ? focused : null; }
  getContext() {
    return {
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      clearRect() {},
      putImageData: ({ data }: { data: Uint8ClampedArray }) => { this.drawn = data; },
    };
  }
  toDataURL() { return `data:image/png,${Bun.hash(this.drawn!)}`; }
}

beforeEach(() => {
  style = { display: 'block', visibility: 'visible', opacity: '1' };
  animations = [];
  copied = undefined;
  refreshes = 0;
  opened = [];
  focused = null;
  const body = new FakeElement('body');
  // A page's MutationObserver runs right after the code that added the element.
  body.appendChild = host => { body.append(host); queueMicrotask(() => { copied = host.querySelector('img')?.src; }); };
  Object.assign(globalThis, {
    document: {
      body,
      createElement: (tag: string) => new FakeElement(tag),
      createElementNS: (_: string, tag: string) => new FakeElement(tag),
      getElementById: () => null,
    },
    getComputedStyle: () => style,
  });
});

afterEach(() => { Object.assign(globalThis, originals); });

async function connect(urls = [LINK, OLD_WALLET]) {
  const modal = openConnectModal({
    urls,
    onContinueInBrowser: (url: string) => { opened.push(url); },
    onRefresh: () => { refreshes++; },
    onDismiss() {},
  });
  await Promise.resolve();
  const host = page.document.body.children.at(-1) as FakeElement;
  const dialog = host.shadow!.querySelector('dialog')!;
  const find = (matches: (node: FakeElement) => boolean) => dialog.all.find(node => !node.hidden && matches(node));
  return {
    modal,
    host,
    isOpen: dialog.open,
    code: () => find(({ tag }) => tag === 'figure')!.all.find(({ tag }) => tag === 'path')?.attributes.d,
    shows: (text: string) => !!find(({ textContent }) => textContent === text),
    said: () => find(({ attributes }) => attributes.role === 'status')!.texts.filter(Boolean),
    button: () => find(({ tag }) => tag === 'figure')!.children.find(({ tag }) => tag === 'button')!,
    focus: (text: string) => find(({ textContent }) => textContent === text)!.focus(),
    hasFocus: () => (host.shadow!.activeElement?.tag === 'figure' ? 'the code' : host.shadow!.activeElement?.textContent),
    press: (text: string) => {
      const button = find(({ textContent }) => textContent === text)!;
      if (!button.disabled) button.dispatchEvent(new Event('click'));
    },
  };
}

/** An animation without an end: `finish()` throws, and without it the element looks the way the page's CSS says. */
const endless = (opacity: string) => ({
  effect: { getComputedTiming: () => ({ endTime: Infinity }) },
  finish() { throw new Error('InvalidStateError'); },
  cancel() { style.opacity = opacity; },
});

function qrCode(link: string) {
  let drawn: string | undefined;
  qrcode.toDataURL(link, { margin: 0 }, (_: unknown, url: string) => { drawn = url; });
  return drawn!;
}

test.each([
  ['display', 'none'],
  ['visibility', 'hidden'],
  ['opacity', '0'],
])('a page that hides the connect modal with %s: %s copies the QR code from it', async (property, value) => {
  style[property] = value;
  const { host, isOpen } = await connect();
  expect(isOpen).toBe(false);
  expect(copied).toBe(qrCode(LINK));
  expect(host.style.display).toBe('none');
});

test.each([
  ['a while', () => ({ finish() {} })],
  ['ever', () => endless('0')],
])('opacity still hides the modal when the page animates it for %s', async (_, animation) => {
  style.opacity = '0';
  animations = [animation()];
  expect((await connect()).isOpen).toBe(false);
  expect(copied).toBe(qrCode(LINK));
});

test.each([
  ['nothing', () => {}],
  ['a fade-in', () => { style.opacity = '0'; animations = [{ finish: () => { style.opacity = '1'; } }]; }],
  ['a fade without an end', () => { style.opacity = '0'; animations = [endless('1')]; }],
  ['an animation that can not be finished', () => { style.opacity = '0'; animations = [{ finish() { throw new Error('InvalidStateError'); } }]; }],
])('the modal opens over a page with %s', async (_, prepare) => {
  prepare();
  const { host, isOpen } = await connect();
  expect(isOpen).toBe(true);
  expect(copied).toBeUndefined();
  expect(host.children).toEqual([]);
});

test('a new link goes into the image that a page copies from', async () => {
  style.display = 'none';
  const { modal, host } = await connect();
  const [image] = host.children;
  modal.expire('expired');
  modal.show(NEXT);
  expect(host.children).toEqual([image!]);
  expect(image!.src).toBe(qrCode(NEXT[0]!));
  expect(page.document.body.children).toEqual([host]);
});

test('an open modal takes a new link and tells a screen reader nothing', async () => {
  const { modal, code, press, said } = await connect();
  const first = code();
  modal.show(NEXT);
  expect(code()).not.toBe(first);
  expect(code()).toBe((await connect(NEXT)).code());
  expect(said()).toEqual(['Scan the QR code to sign in from your phone.']);
  press('Continue in this browser');
  expect(opened).toEqual([NEXT[0]!]);
});

test('the modal keeps the old wallet when the link changes', async () => {
  const { modal, code, press, shows } = await connect();
  press('Using the old wallet?');
  modal.show(NEXT);
  expect(shows('old-wallet.test')).toBeTrue();
  expect(code()).toBe((await connect([NEXT[1]!])).code());
  press('Continue in this browser');
  press('Back to new wallet');
  press('Continue in this browser');
  expect(opened).toEqual([NEXT[1]!, NEXT[0]!]);
});

test('an expired link gives way to a button for a new one', async () => {
  const { modal, code, press, shows, button } = await connect();
  modal.expire('expired');
  modal.expire('expired');
  expect(button().texts.filter(Boolean)).toEqual(['Refresh QR code']);
  expect(code()).toBeUndefined();
  expect(shows('This QR code has expired.')).toBeTrue();
  press('Continue in this browser');
  press('Using the old wallet?');
  expect(code()).toBeUndefined();
  expect(opened).toBeEmpty();
  press('Refresh QR code');
  expect(refreshes).toBe(1);
  modal.expire('waiting');
  expect(shows('Refreshing...')).toBeTrue();
  modal.expire('failed');
  expect(shows("Couldn't load a new QR code. Try again.")).toBeTrue();
  expect(shows('Refresh QR code')).toBeTrue();
  modal.show(NEXT);
  expect(code()).toBe((await connect([NEXT[1]!])).code());
  expect(shows('Scan the QR code to sign in from your phone.')).toBeTrue();
});

test('the keyboard focus stays in the modal when its buttons change', async () => {
  const { modal, focus, hasFocus } = await connect();
  modal.expire('expired');
  modal.show(NEXT);
  expect(hasFocus()).toBeUndefined();
  focus('Continue in this browser');
  modal.show(NEXT);
  expect(hasFocus()).toBe('Continue in this browser');
  modal.expire('expired');
  expect(hasFocus()).toBe('Refresh QR code');
  modal.expire('waiting');
  expect(hasFocus()).toBe('Refreshing...');
  modal.show(NEXT);
  expect(hasFocus()).toBe('the code');
});
