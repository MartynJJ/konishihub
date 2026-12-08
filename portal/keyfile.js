// Shared by the browser, the key generator and the tests. The key file holds only
// the 32-byte ML-DSA seed, encrypted with a passphrase.
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

const ITERATIONS = 600_000;
const encoder = new TextEncoder();

export const toBase64 = (bytes) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''));
export const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function deriveKey(passphrase, salt, iterations) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

export async function createKeyFile(passphrase) {
  const [seed, salt, iv] = [32, 16, 12].map((n) => crypto.getRandomValues(new Uint8Array(n)));
  const key = await deriveKey(passphrase, salt, ITERATIONS);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, seed));
  return {
    file: { type: 'agenthub-owner-key', alg: 'ML-DSA-65', iterations: ITERATIONS, salt: toBase64(salt), iv: toBase64(iv), seed: toBase64(sealed) },
    publicKey: toBase64(ml_dsa65.keygen(seed).publicKey),
  };
}

export const loginMessage = (origin, nonce) => encoder.encode(`agenthub-login\n${origin}\n${nonce}`);

export async function signLogin(file, passphrase, origin, nonce) {
  if (file?.type !== 'agenthub-owner-key') throw new Error('not a hub owner key file');
  const key = await deriveKey(passphrase, fromBase64(file.salt), file.iterations);
  let seed;
  try {
    seed = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(file.iv) }, key, fromBase64(file.seed)));
  } catch {
    throw new Error('wrong passphrase or damaged key file');
  }
  const keys = ml_dsa65.keygen(seed);
  return {
    public_key: toBase64(keys.publicKey),
    signature: toBase64(ml_dsa65.sign(loginMessage(origin, nonce), keys.secretKey)),
  };
}
