// Primitive operations only. Randomness, storage and HTTP use Apps Script services.
import { p256 } from '@noble/curves/nist.js';
import { gcm } from '@noble/ciphers/aes.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const isValidPrivateKey = key => p256.utils.isValidSecretKey(key);
export const publicKey = key => p256.getPublicKey(key, false);
export const sharedSecret = (key, peer) => p256.getSharedSecret(key, peer, false).slice(1, 33);
export const sign = (message, key) => p256.sign(message, key, { prehash: true, lowS: true, format: 'compact' });
export const hmacSha256 = (key, message) => hmac(sha256, key, message);
export const encrypt = (key, nonce, message) => gcm(key, nonce).encrypt(message);
