import { describe, expect, it } from "vitest";
import { deriveKeys, type KeyRing } from "../../src/config.ts";
import {
  idHashFromHandle,
  isSessionToken,
  newSessionToken,
  open,
  openingKeys,
  seal,
  sessionHandle,
  sessionIdHash,
  sha256,
} from "../../src/crypto.ts";

const key = (fill: number) => Buffer.alloc(32, fill);

describe("session tokens", () => {
  it("are 32 random bytes in base64url", () => {
    const tokens = new Set(Array.from({ length: 50 }, () => newSessionToken()));
    expect(tokens.size).toBe(50);
    for (const token of tokens) {
      expect(isSessionToken(token)).toBe(true);
      expect(Buffer.from(token, "base64url")).toHaveLength(32);
    }
  });

  it("reject anything not shaped like a token", () => {
    for (const value of [undefined, null, 42, "", "short", `${newSessionToken()}x`, "a".repeat(42) + "!"]) {
      expect(isSessionToken(value)).toBe(false);
    }
  });

  it("are stored as SHA-256 and named by a handle that maps back to the hash", () => {
    const token = newSessionToken();
    const hash = sessionIdHash(token);
    expect(hash).toEqual(sha256(token));
    expect(hash).toHaveLength(32);
    const handle = sessionHandle(hash);
    expect(handle).not.toContain(token);
    expect(idHashFromHandle(handle)).toEqual(hash);
    expect(idHashFromHandle("not-a-handle")).toBeNull();
  });
});

describe("seal and open", () => {
  it("round-trips and binds the context", () => {
    const sealed = seal(key(1), "secret value", "join-code:c_1");
    expect(sealed.toString("utf8")).not.toContain("secret value");
    expect(open([key(1)], sealed, "join-code:c_1")).toBe("secret value");
    expect(open([key(1)], sealed, "join-code:c_2")).toBeNull();
    expect(open([key(2)], sealed, "join-code:c_1")).toBeNull();
  });

  it("uses a fresh IV every time", () => {
    expect(seal(key(1), "same", "ctx").equals(seal(key(1), "same", "ctx"))).toBe(false);
  });

  it("detects tampering and unknown formats", () => {
    const sealed = seal(key(1), "value", "ctx");
    const flipped = Buffer.from(sealed);
    flipped[flipped.length - 1]! ^= 1;
    expect(open([key(1)], flipped, "ctx")).toBeNull();
    const wrongVersion = Buffer.from(sealed);
    wrongVersion[0] = 2;
    expect(open([key(1)], wrongVersion, "ctx")).toBeNull();
    expect(open([key(1)], Buffer.alloc(10), "ctx")).toBeNull();
  });

  it("opens values sealed under the previous secret during a rotation", () => {
    const before: KeyRing = { current: deriveKeys(key(1)), previous: null };
    const during: KeyRing = { current: deriveKeys(key(2)), previous: deriveKeys(key(1)) };
    const after: KeyRing = { current: deriveKeys(key(2)), previous: null };
    const sealed = seal(before.current.codeEnc, "value", "ctx");
    const pick = (k: KeyRing["current"]) => k.codeEnc;
    expect(open(openingKeys(during, pick), sealed, "ctx")).toBe("value");
    expect(open(openingKeys(after, pick), sealed, "ctx")).toBeNull();
    expect(openingKeys(during, pick)[0]).toEqual(during.current.codeEnc);
  });
});
