import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import type { KeyRing } from "./config.ts";

// ---------------------------------------------------------------------------------------------------------------
// Session tokens
// ---------------------------------------------------------------------------------------------------------------

const SESSION_TOKEN_BYTES = 32;
const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** A new session token: 32 random bytes, base64url. Only the browser ever holds it. */
export function newSessionToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString("base64url");
}

/** Whether a cookie value has the shape of a session token, so garbage is rejected before any lookup. */
export const isSessionToken = (value: unknown): value is string =>
  typeof value === "string" && SESSION_TOKEN_RE.test(value);

export function sha256(input: string | Buffer): Buffer {
  return createHash("sha256").update(input).digest();
}

/** The database key of a session: the SHA-256 of its token. A database leak therefore yields no usable cookie. */
export const sessionIdHash = (token: string): Buffer => sha256(token);

/**
 * A session handle names a session without being able to authenticate as it. It is the base64url of the stored hash,
 * so the server can map it back to the session row, and the realtime server can close connections by handle.
 */
export const sessionHandle = (idHash: Buffer): string => idHash.toString("base64url");

export function idHashFromHandle(handle: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(handle)) return null;
  const bytes = Buffer.from(handle, "base64url");
  return bytes.length === 32 ? bytes : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Authenticated encryption (AES-256-GCM) with key rotation
// ---------------------------------------------------------------------------------------------------------------

const SEAL_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + IV_BYTES + TAG_BYTES;

/**
 * Encrypts with AES-256-GCM. Layout: version (1 byte) | IV (12) | tag (16) | ciphertext. `context` is bound as
 * additional authenticated data, so a ciphertext cannot be moved to another record or purpose.
 */
export function seal(key: Buffer, plaintext: string, context: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([SEAL_VERSION]), iv, cipher.getAuthTag(), body]);
}

/**
 * Decrypts a sealed value with the first key that authenticates it, or returns null. Trying each key in turn is what
 * makes APP_SECRET_PREVIOUS work: values sealed before a rotation still open.
 */
export function open(keys: readonly Buffer[], sealed: Buffer, context: string): string | null {
  if (sealed.length < HEADER_BYTES || sealed[0] !== SEAL_VERSION) return null;
  const iv = sealed.subarray(1, 1 + IV_BYTES);
  const tag = sealed.subarray(1 + IV_BYTES, HEADER_BYTES);
  const body = sealed.subarray(HEADER_BYTES);
  for (const key of keys) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(Buffer.from(context, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    } catch {
      // Wrong key or tampered value: try the next key.
    }
  }
  return null;
}

/** Keys to try when opening a value: the current one first, then the previous one during a rotation. */
export const openingKeys = (ring: KeyRing, pick: (keys: KeyRing["current"]) => Buffer): Buffer[] =>
  ring.previous ? [pick(ring.current), pick(ring.previous)] : [pick(ring.current)];

export function hmacSha256(key: Buffer, input: string): Buffer {
  return createHmac("sha256", key).update(input, "utf8").digest();
}

// ---------------------------------------------------------------------------------------------------------------
// Join codes
// ---------------------------------------------------------------------------------------------------------------

/** No 0, 1, I, L, O, or U: nothing that reads as another character when spoken, printed, or written on a board. */
export const JOIN_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
export const JOIN_CODE_LENGTH = 8;
const JOIN_CODE_RE = new RegExp(`^[${JOIN_CODE_ALPHABET}]{${JOIN_CODE_LENGTH}}$`);

/** A new join code in normalized form (eight characters, no dash). Uniform over the alphabet: about 39 bits. */
export function generateJoinCode(): string {
  let code = "";
  for (let i = 0; i < JOIN_CODE_LENGTH; i++) code += JOIN_CODE_ALPHABET[randomInt(JOIN_CODE_ALPHABET.length)];
  return code;
}

/** Normalizes typed input: case-insensitive, spaces and dashes ignored. Returns null for anything else. */
export function normalizeJoinCode(input: unknown): string | null {
  if (typeof input !== "string" || input.length > 64) return null;
  const code = input.replace(/[\s-]+/g, "").toUpperCase();
  return JOIN_CODE_RE.test(code) ? code : null;
}

/** The display form, XXXX-XXXX. */
export function formatJoinCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** The lookup key stored for a code, under the current secret. */
export const joinCodeHmac = (ring: KeyRing, normalized: string): Buffer =>
  hmacSha256(ring.current.codeHmac, normalized);

/** Every lookup key a code may be stored under: current secret first, then the previous one during a rotation. */
export const joinCodeLookupKeys = (ring: KeyRing, normalized: string): Buffer[] =>
  openingKeys(ring, (k) => k.codeHmac).map((key) => hmacSha256(key, normalized));

const codeContext = (codeId: string) => `join-code:${codeId}`;

export const sealJoinCode = (ring: KeyRing, codeId: string, normalized: string): Buffer =>
  seal(ring.current.codeEnc, normalized, codeContext(codeId));

export const openJoinCode = (ring: KeyRing, codeId: string, sealed: Buffer): string | null =>
  open(
    openingKeys(ring, (k) => k.codeEnc),
    sealed,
    codeContext(codeId),
  );
