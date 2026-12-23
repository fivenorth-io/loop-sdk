import { expect, test } from 'bun:test';
import forge from 'node-forge';
import { createHash } from 'crypto';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { Connection } from '../src/connection';
import { Provider } from '../src/provider';
import { Signer } from '../src/server/signer';

const keys = forge.pki.ed25519.generateKeyPair({ seed: 'loop-sdk-signer-test-seed-32byte' });
const signer = new Signer(Buffer.from(keys.privateKey).toString('hex'), `alice::1220${'ab'.repeat(32)}`);
const base64 = (bytes: number[]) => Buffer.from(bytes).toString('base64');

test('signs a 32-byte transaction hash', () => {
  const hash = Array.from({ length: 32 }, (_, i) => i * 7);
  const signature = signer.signTransactionHash(base64(hash));
  expect(forge.pki.ed25519.verify({
    message: Buffer.from(hash),
    signature: Buffer.from(signature, 'hex'),
    publicKey: keys.publicKey,
  })).toBe(true);
});

test('throws when the transaction hash is not 32 bytes', () => {
  for (let length = 1; length <= 64; length++) {
    if (length === 32) continue;
    expect(() => signer.signTransactionHash(base64(Array(length).fill(1)))).toThrow('Transaction hash must be 32 bytes');
  }
});

// --- ML-DSA-65 (quantum-resistant) keys: the wallet's backup "mldsa65:" + the 32-byte seed in hex -------------

const mldsaSeed = 'ab'.repeat(32);
const mldsaSigner = new Signer(`mldsa65:${mldsaSeed}`, `pq::1220${'cd'.repeat(32)}`);
const mldsaPublicKey = ml_dsa65.keygen(Buffer.from(mldsaSeed, 'hex')).publicKey;

test('an ML-DSA-65 key backup signs with ML-DSA-65', () => {
  expect(mldsaSigner.getKeyScheme()).toBe('ml-dsa-65');
  expect(mldsaSigner.getPublicKey()).toBe(Buffer.from(mldsaPublicKey).toString('hex'));

  const hash = Array.from({ length: 32 }, (_, i) => i * 3);
  const signature = Buffer.from(mldsaSigner.signTransactionHash(base64(hash)), 'hex');
  expect(signature.length).toBe(3309);
  expect(ml_dsa65.verify(signature, Uint8Array.from(hash), mldsaPublicKey)).toBe(true);

  const text = 'Exchange API Key for pq::1220 ✓ ğüş';
  const textSignature = Buffer.from(mldsaSigner.signMessageAsHex(text), 'hex');
  expect(ml_dsa65.verify(textSignature, new TextEncoder().encode(text), mldsaPublicKey)).toBe(true);
  expect(ml_dsa65.verify(Buffer.from(mldsaSigner.signMessage(text), 'binary'), new TextEncoder().encode(text), mldsaPublicKey)).toBe(true);
});

test('an ML-DSA-65 seed gives the key the wallet and the backend derive from it (known answer)', () => {
  // Seed 32 x 0xab: the same answer is pinned in wallet-frontend (party-key test) and wallet-backend (partykey test).
  const known = new Signer(`mldsa65:${'ab'.repeat(32)}`, 'pq::1220');
  const digest = createHash('sha256').update(Buffer.from(known.getPublicKey(), 'hex')).digest('hex');
  expect(digest).toBe('aaffc8e0f5286c9ebf7f297b904c54e00f4807c84d32b3a77f59719beb5dd90b');
});

test('the provider and the session answer say the key scheme', async () => {
  const provider = new Provider({ connection: {} as Connection, party_id: 'pq::1220', public_key: mldsaSigner.getPublicKey(), auth_token: 't' });
  expect(provider.key_scheme).toBe('ml-dsa-65');
  expect(new Provider({ connection: {} as Connection, party_id: 'a::1220', public_key: 'ab'.repeat(32), auth_token: 't' }).key_scheme).toBe('ed25519');

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => Response.json({ party_id: 'pq::1220', public_key: 'k', key_scheme: 'ml-dsa-65' })) as unknown as typeof fetch;
    expect((await new Connection({ apiUrl: 'https://loop.test' }).verifySession('t')).key_scheme).toBe('ml-dsa-65');
    globalThis.fetch = (async () => Response.json({ party_id: 'a::1220', public_key: 'k', key_scheme: 'rsa' })) as unknown as typeof fetch;
    expect((await new Connection({ apiUrl: 'https://loop.test' }).verifySession('t')).key_scheme).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('an Ed25519 key is unchanged and a broken ML-DSA-65 backup is refused', () => {
  expect(signer.getKeyScheme()).toBe('ed25519');
  expect(signer.getPublicKey()).toBe(Buffer.from(keys.publicKey).toString('hex'));
  expect(() => new Signer(`mldsa65:${'ab'.repeat(31)}`, 'pq::1220')).toThrow('mldsa65: and 64 hex characters');
  expect(() => new Signer('mldsa65:zz', 'pq::1220')).toThrow();
  expect(new Signer(`  MLDSA65:${mldsaSeed}  `, 'pq::1220').getPublicKey()).toBe(mldsaSigner.getPublicKey());
});
