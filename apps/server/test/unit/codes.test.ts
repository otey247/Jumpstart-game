import { describe, expect, it } from "vitest";
import { deriveKeys, type KeyRing } from "../../src/config.ts";
import {
  formatJoinCode,
  generateJoinCode,
  JOIN_CODE_ALPHABET,
  joinCodeHmac,
  joinCodeLookupKeys,
  normalizeJoinCode,
  openJoinCode,
  sealJoinCode,
} from "../../src/crypto.ts";
import { codeDto, codeState, joinUrl, roleForKind, type CodeRow } from "../../src/workshops/codes.ts";

const ring = (fill: number, previous?: number): KeyRing => ({
  current: deriveKeys(Buffer.alloc(32, fill)),
  previous: previous === undefined ? null : deriveKeys(Buffer.alloc(32, previous)),
});

describe("join code text", () => {
  it("has eight characters from the unambiguous alphabet", () => {
    expect(JOIN_CODE_ALPHABET).toBe("23456789ABCDEFGHJKMNPQRSTVWXYZ");
    for (const ambiguous of "01ILOU") expect(JOIN_CODE_ALPHABET).not.toContain(ambiguous);
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const code = generateJoinCode();
      expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/);
      for (const ch of code) seen.add(ch);
    }
    // 4,000 draws touch every one of the 30 characters.
    expect(seen.size).toBe(JOIN_CODE_ALPHABET.length);
  });

  it("normalizes input: any case, spaces and dashes ignored", () => {
    expect(normalizeJoinCode("abcd-2345")).toBe("ABCD2345");
    expect(normalizeJoinCode(" ab cd 23 45 ")).toBe("ABCD2345");
    expect(normalizeJoinCode("AB--CD\t2345")).toBe("ABCD2345");
  });

  it("refuses anything that is not a code", () => {
    for (const input of ["ABCD-234", "ABCD-23456", "ABCD-2O45", "ABCD-1234", "ABCD_2345", "", 12345678, null]) {
      expect(normalizeJoinCode(input)).toBeNull();
    }
    expect(normalizeJoinCode(`${"-".repeat(60)}ABCD2345`)).toBeNull();
  });

  it("is shown as XXXX-XXXX in a join link that keeps the code in the fragment", () => {
    expect(formatJoinCode("ABCD2345")).toBe("ABCD-2345");
    expect(joinUrl("https://gt.example.com", "ABCD2345")).toBe("https://gt.example.com/join#code=ABCD-2345");
  });
});

describe("join code storage", () => {
  it("looks codes up by HMAC under the current and previous secrets", () => {
    const old = ring(1);
    const rotating = ring(2, 1);
    const stored = joinCodeHmac(old, "ABCD2345");
    expect(stored).toHaveLength(32);
    expect(joinCodeHmac(old, "ABCD2346").equals(stored)).toBe(false);
    const keys = joinCodeLookupKeys(rotating, "ABCD2345");
    expect(keys).toHaveLength(2);
    expect(keys[1]).toEqual(stored);
    expect(keys[0]).toEqual(joinCodeHmac(rotating, "ABCD2345"));
  });

  it("encrypts the code bound to its code id", () => {
    const keys = ring(1);
    const sealed = sealJoinCode(keys, "c_1", "ABCD2345");
    expect(sealed.toString("latin1")).not.toContain("ABCD2345");
    expect(openJoinCode(keys, "c_1", sealed)).toBe("ABCD2345");
    expect(openJoinCode(keys, "c_2", sealed)).toBeNull();
    expect(openJoinCode(ring(2, 1), "c_1", sealed)).toBe("ABCD2345");
    expect(openJoinCode(ring(2), "c_1", sealed)).toBeNull();
  });
});

describe("code state", () => {
  const now = new Date("2026-06-01T12:00:00Z");
  const base = {
    revoked_at: null,
    expires_at: new Date("2026-06-02T00:00:00Z"),
    max_uses: null as number | null,
    uses: 0,
  };

  it("is active until revoked, expired, or used up, in that order", () => {
    expect(codeState(base, now)).toBe("active");
    expect(codeState({ ...base, max_uses: 3, uses: 2 }, now)).toBe("active");
    expect(codeState({ ...base, max_uses: 3, uses: 3 }, now)).toBe("used_up");
    expect(codeState({ ...base, expires_at: now }, now)).toBe("expired");
    expect(codeState({ ...base, expires_at: now, max_uses: 1, uses: 1 }, now)).toBe("expired");
    expect(codeState({ ...base, revoked_at: now, expires_at: now }, now)).toBe("revoked");
  });

  it("maps kinds to guest roles", () => {
    expect(roleForKind("room")).toBe("participant");
    expect(roleForKind("scribe")).toBe("scribe");
  });

  it("shows facilitators the plain code and its link", () => {
    const keys = ring(1);
    const row: CodeRow = {
      id: "c_1",
      workshop_id: "ws_1",
      kind: "scribe",
      table_id: "t_1",
      code_enc: sealJoinCode(keys, "c_1", "ABCD2345"),
      label: "Table one",
      expires_at: new Date("2026-06-02T00:00:00Z"),
      max_uses: 2,
      uses: 1,
      revoked_at: null,
      created_at: new Date("2026-06-01T00:00:00Z"),
    };
    expect(codeDto(row, keys, "https://gt.example.com", now)).toEqual({
      id: "c_1",
      kind: "scribe",
      tableId: "t_1",
      label: "Table one",
      code: "ABCD-2345",
      joinUrl: "https://gt.example.com/join#code=ABCD-2345",
      expiresAt: "2026-06-02T00:00:00.000Z",
      maxUses: 2,
      uses: 1,
      revokedAt: null,
      createdAt: "2026-06-01T00:00:00.000Z",
      state: "active",
    });
    const unreadable = codeDto(row, ring(3), "https://gt.example.com", now);
    expect(unreadable.code).toBeNull();
    expect(unreadable.joinUrl).toBeNull();
  });
});
