/** A plain id token: safe inside HTML attributes, document names, and URLs. */
export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type IdPrefix = "ws" | "t" | "e" | "sg" | "c";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/** `length` characters of base-36 randomness from the platform CSPRNG, without modulo bias. */
export function randomToken(length = 16): string {
  let out = "";
  while (out.length < length) {
    const bytes = new Uint8Array(length * 2);
    globalThis.crypto.getRandomValues(bytes);
    for (const b of bytes) {
      if (b >= 252) continue; // 252 = 7 * 36: reject the tail so every character is equally likely
      out += ALPHABET[b % 36];
      if (out.length === length) break;
    }
  }
  return out;
}

/** A new id: the prefix, an underscore, and 16 random base-36 characters (about 82 bits). */
export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomToken(16)}`;
}

export const isId = (v: unknown): v is string => typeof v === "string" && ID_RE.test(v);
