import forge from 'node-forge';
import { ml_dsa65 as mlDsa65 } from '@noble/post-quantum/ml-dsa.js';

import type { KeyScheme } from '../types';

/** The prefix of an ML-DSA-65 (quantum-resistant) wallet key backup: the 32-byte seed in hex follows it. */
export const MLDSA65_BACKUP_PREFIX = 'mldsa65:';

export const getSigner = (privateKeyHex: string, partyId: string): Signer => {
    return new Signer(privateKeyHex, partyId);
}

const MLDSA65_SEED_HEX = /^[0-9a-fA-F]{64}$/;

/**
 * Signs for a party with its wallet key: the Ed25519 private key in hex as Loop backs it up, or an ML-DSA-65 key
 * backup ("mldsa65:" and the 32-byte seed in hex). Signatures are 64 bytes (Ed25519) or 3309 bytes (ML-DSA-65).
 */
export class Signer {
    private privateKey: forge.Bytes;
    private publicKey: forge.Bytes;
    private publicKeyHex: string;
    private partyId: string;
    private scheme: KeyScheme = 'ed25519';
    // The expanded ML-DSA-65 secret key; empty for an Ed25519 key.
    private mldsaSecretKey: Uint8Array = new Uint8Array();

    constructor(privateKeyHex: string, partyId: string) {
        if (!privateKeyHex || !partyId) {
            throw new Error('Private key and party ID are required');
        }

        this.partyId = partyId;

        const backup = privateKeyHex.trim();
        if (backup.toLowerCase().startsWith(MLDSA65_BACKUP_PREFIX)) {
            const seedHex = backup.slice(MLDSA65_BACKUP_PREFIX.length);
            if (!MLDSA65_SEED_HEX.test(seedHex)) {
                throw new Error('An ML-DSA-65 key is mldsa65: and 64 hex characters');
            }

            const keys = mlDsa65.keygen(Uint8Array.from(Buffer.from(seedHex, 'hex')));
            this.scheme = 'ml-dsa-65';
            this.privateKey = '';
            this.mldsaSecretKey = keys.secretKey;
            this.publicKey = forge.util.binary.raw.encode(keys.publicKey);
            this.publicKeyHex = Buffer.from(keys.publicKey).toString('hex');

            return;
        }

        this.privateKey = forge.util.hexToBytes(privateKeyHex);
        const publicKey = forge.pki.ed25519.publicKeyFromPrivateKey({
            privateKey: this.privateKey,
        }) as unknown as forge.Bytes;
        this.publicKey = publicKey;
        this.publicKeyHex = forge.util.bytesToHex(publicKey);
    }

    public getPublicKey(): string {
        return this.publicKeyHex;
    }

    /** The scheme of the key: "ed25519" or "ml-dsa-65". */
    public getKeyScheme(): KeyScheme {
        return this.scheme;
    }

    // An ML-DSA-65 signature of the message's bytes, as a binary string (one character a byte) like forge's.
    private signMldsa65(bytes: Uint8Array): forge.Bytes {
        return forge.util.binary.raw.encode(mlDsa65.sign(bytes, this.mldsaSecretKey));
    }

    public signMessage(message: string): forge.Bytes {
        if (this.scheme === 'ml-dsa-65') {
            return this.signMldsa65(forge.util.binary.raw.decode(forge.util.encodeUtf8(message)));
        }

        return forge.pki.ed25519.sign({
            message: message,
            encoding: 'utf8',
            privateKey: this.privateKey,
        }) as unknown as forge.Bytes;
    }

    public signMessageAsHex(message: string): string {
        if (this.scheme === 'ml-dsa-65') {
            return forge.util.bytesToHex(this.signMldsa65(forge.util.binary.raw.decode(forge.util.encodeUtf8(message))));
        }

        const signature = forge.pki.ed25519.sign({
            message: message,
            encoding: 'utf8',
            privateKey: this.privateKey,
        }) as unknown as forge.Bytes;
        return forge.util.bytesToHex(signature);
    }

    public getPartyId(): string {
        return this.partyId;
    }

    // sign the transaction hash in base64 format and return the signature in hex format
    public signTransactionHash(transactionHash: string): string {
        if (!transactionHash) {
            throw new Error('Transaction hash is required');
        }

        // Prepared transaction hashes are 32 bytes (SHA-256)
        const hash = forge.util.decode64(transactionHash);
        if (hash.length !== 32) {
            throw new Error('Transaction hash must be 32 bytes');
        }

        if (this.scheme === 'ml-dsa-65') {
            return forge.util.bytesToHex(this.signMldsa65(forge.util.binary.raw.decode(hash)));
        }

        // Now we will sign the transaction hash
        const signedRequest = forge.pki.ed25519.sign({
            message: hash,
            encoding: 'binary',
            privateKey: this.privateKey,
        }) as unknown as forge.Bytes;
        return forge.util.bytesToHex(signedRequest);
    }
}
