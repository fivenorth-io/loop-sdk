import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

// Browsers get this build of qrcode, it draws on a canvas.
const qrcode = require('qrcode/lib/browser');
mock.module('qrcode', () => ({ default: qrcode }));
// connect-modal.test.ts replaces the modal for the rest of the run.
const { openConnectModal } = await import('../src/connect-modal?real' as string);

const LINK = 'https://wallet.test/.connect/?ticketId=ticket-1';
const page = globalThis as any;
const originals = { document: page.document, getComputedStyle: page.getComputedStyle };
let style: Record<string, string>;
let animations: Record<string, unknown>[];
let copied: string | undefined;

class FakeElement extends EventTarget {
  children: FakeElement[] = [];
  style: Record<string, string> = {};
  shadow?: FakeElement;
  src?: string;
  open = false;
  private drawn?: Uint8ClampedArray;

  constructor(public tag: string) { super(); }

  append(...nodes: FakeElement[]) { this.children.push(...nodes); }
  appendChild(node: FakeElement) { this.append(node); }
  replaceChildren(...nodes: FakeElement[]) { this.children = nodes; }
  querySelector(tag: string) { return this.children.find(child => child.tag === tag); }
  setAttribute() {}
  attachShadow() { return (this.shadow = new FakeElement('shadow')); }
  getAnimations() { return animations; }
  showModal() { this.open = true; }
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

async function connect() {
  openConnectModal({ urls: [LINK, 'https://old-wallet.test/'], onContinueInBrowser() {}, onDismiss() {} });
  await Promise.resolve();
  const host = page.document.body.children[0] as FakeElement;
  return { host, isOpen: host.shadow!.querySelector('dialog')!.open };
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
