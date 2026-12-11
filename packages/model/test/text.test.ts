import { afterEach, describe, expect, it } from "vitest";
import {
  LIMITS,
  cleanLine,
  cleanText,
  dict,
  int,
  isoDate,
  isoTime,
  nowIso,
  num,
  own,
  plural,
  setTimeSource,
  shortText,
  str,
  timeNow,
  todayIso,
} from "@gt/model";
import { rng } from "./helpers.ts";

afterEach(() => setTimeSource(null));

describe("num", () => {
  it("reads finite numbers and numeric strings", () => {
    expect(num(4, 0)).toBe(4);
    expect(num(-2.5, 0)).toBe(-2.5);
    expect(num(" 15 ", 0)).toBe(15);
    expect(num("1e3", 0)).toBe(1000);
  });

  it("falls back for everything else, including values Number() would read", () => {
    for (const v of [
      NaN,
      Infinity,
      -Infinity,
      "",
      "  ",
      "abc",
      "15px",
      null,
      undefined,
      true,
      false,
      [5],
      {},
      Symbol("x"),
      10n,
    ]) {
      expect(num(v, 7)).toBe(7);
    }
  });

  it("clamps integers", () => {
    expect(int("4.9", 0)).toBe(4);
    expect(int(-3.7, 0)).toBe(-3);
    expect(int(500, 0, 0, 300)).toBe(300);
    expect(int(-1, 0, 0)).toBe(0);
    expect(int("x", 9)).toBe(9);
  });
});

describe("dates and times", () => {
  it("accepts real calendar dates only", () => {
    expect(isoDate("2026-12-11")).toBe("2026-12-11");
    expect(isoDate(" 2024-02-29 ")).toBe("2024-02-29");
    for (const v of [
      "2025-02-29",
      "2026-13-01",
      "2026-00-10",
      "2026-12-32",
      "2026-1-1",
      "26-12-11",
      "2026/12/11",
      "",
      null,
      20261211,
      "2026-12-11T00:00:00Z",
    ]) {
      expect(isoDate(v), String(v)).toBe("");
    }
  });

  it("canonicalizes ISO timestamps and rejects anything else", () => {
    expect(isoTime("2026-12-11T09:00:00Z")).toBe("2026-12-11T09:00:00.000Z");
    expect(isoTime("2026-12-11T10:00:00.5+01:00")).toBe("2026-12-11T09:00:00.500Z");
    expect(isoTime("2026-12-11T09:00:00.000Z")).toBe("2026-12-11T09:00:00.000Z");
    for (const v of [
      "2026-12-11",
      "1",
      "December 11, 2026",
      "2026-12-11T09:00:00",
      "2026-12-11T09:00:00Z<script>",
      "x".repeat(100),
      0,
      null,
      {},
    ]) {
      expect(isoTime(v), String(v)).toBe("");
    }
  });

  it("reads an impossible date or time as no time, rather than rolling it over as some engines do", () => {
    for (const v of [
      "2026-02-30T10:00:00Z",
      "2026-02-29T10:00:00Z",
      "2100-02-29T00:00:00Z",
      "2026-04-31T00:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-01-00T00:00:00Z",
      "2026-01-01T24:00:00Z",
      "2026-01-01T23:60:00Z",
      "2026-01-01T23:59:60Z",
      "2026-01-01T00:00:00+24:00",
      "2026-01-01T00:00:00+05:60",
    ]) {
      expect(isoTime(v), v).toBe("");
    }
    expect(isoTime("2024-02-29T10:00:00Z")).toBe("2024-02-29T10:00:00.000Z");
    expect(isoTime("2000-02-29T23:59:59Z")).toBe("2000-02-29T23:59:59.000Z");
  });

  it("reads offsets without a colon and long fractions as Date.parse does valid ones", () => {
    expect(isoTime("2026-12-11T10:30:00+0130")).toBe("2026-12-11T09:00:00.000Z");
    expect(isoTime("2026-12-11T04:00-05:00")).toBe("2026-12-11T09:00:00.000Z");
    expect(isoTime("2026-12-11T09:00:00.123456789Z")).toBe("2026-12-11T09:00:00.123Z");
    expect(isoTime("2026-12-31T23:30:00-01:00")).toBe("2027-01-01T00:30:00.000Z");
    expect(isoTime("0050-06-01T12:00:00Z")).toBe("0050-06-01T12:00:00.000Z");
  });

  it("reads its own output back unchanged, so a time outside four-digit years is no time", () => {
    expect(isoTime("9999-12-31T23:59:59-01:00")).toBe("");
    expect(isoTime("0000-01-01T00:00:00+01:00")).toBe("");
    expect(isoTime("9999-12-31T23:59:59.999Z")).toBe("9999-12-31T23:59:59.999Z");
    for (const v of ["2026-12-11T10:00:00.5+01:00", "0000-01-01T00:59:00+00:59", "2026-06-15T00:00-12:00"]) {
      const once = isoTime(v);
      expect(once, v).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(isoTime(once)).toBe(once);
    }
  });

  it("uses the injected time source for now and today", () => {
    setTimeSource(() => Date.parse("2026-03-04T05:06:07.890Z"));
    expect(timeNow()).toBe(Date.parse("2026-03-04T05:06:07.890Z"));
    expect(nowIso()).toBe("2026-03-04T05:06:07.890Z");
    expect(todayIso(new Date(2026, 6, 9, 12).getTime())).toBe("2026-07-09");
    setTimeSource(null);
    expect(Math.abs(timeNow() - Date.now())).toBeLessThan(1000);
  });
});

describe("text cleanup", () => {
  it("coerces like the companion's str", () => {
    expect(str("  x ")).toBe("x");
    expect(str(3)).toBe("3");
    expect(str({})).toBe("");
  });

  it("makes one clean line", () => {
    expect(cleanLine("  Ana \n  Lee\t ", 120)).toBe("Ana Lee");
    expect(cleanLine("a\u0000b\u0007c\u007fd\u009be", 120)).toBe("abcde");
    expect(cleanLine("x".repeat(500), 120)).toHaveLength(120);
    expect(cleanLine(["not", "text"], 120)).toBe("");
  });

  it("keeps line breaks in multi-line text", () => {
    expect(cleanText("  first\r\nsecond\rthird\n\tindented  ", 4000)).toBe("first\nsecond\nthird\n\tindented");
    expect(cleanText("bell\u0007 and null\u0000", 4000)).toBe("bell and null");
  });

  it("caps by characters without splitting a surrogate pair", () => {
    const smile = String.fromCodePoint(0x1f600);
    const capped = cleanLine(smile.repeat(10), 4);
    expect([...capped]).toHaveLength(4);
    expect(capped).toBe(smile.repeat(4));
  });

  it("replaces lone surrogates", () => {
    const lone = `a${String.fromCharCode(0xd800)}b`;
    expect(cleanLine(lone, 10)).toBe(`a${String.fromCodePoint(0xfffd)}b`);
    expect(cleanText(`${String.fromCharCode(0xdc00)}`, 10)).toBe(String.fromCodePoint(0xfffd));
  });

  it("is idempotent", () => {
    const samples = ["  a  b ", "x\n\n y \r\n", "\u0001z", "word ".repeat(1000), `${String.fromCharCode(0xd83d)} tail`];
    for (const s of samples) {
      expect(cleanLine(cleanLine(s, 50), 50)).toBe(cleanLine(s, 50));
      expect(cleanText(cleanText(s, LIMITS.text), LIMITS.text)).toBe(cleanText(s, LIMITS.text));
    }
  });

  it("drops a control between spaces in one pass", () => {
    expect(cleanLine("a \u0001 b", 120)).toBe("a b");
    expect(cleanLine("Ana\u0085 \u001f Lee", 120)).toBe("Ana Lee");
  });

  it("is idempotent for any mix of controls, spaces, and surrogates", () => {
    const parts = ["a", "b", " ", "  ", "\t", "\n", "\r", "\r\n", "\u000b", "\u0001", "\u0085", "\u001f", "\u007f"];
    parts.push("\u00a0", "\u2028", "\ufeff", "\u200b", "\ud83d", "\ude00", "\ud83d\ude00", "\u0301");
    const r = rng(7);
    for (let i = 0; i < 3000; i++) {
      const s = Array.from({ length: r.int(12) }, () => parts[r.int(parts.length)]).join("");
      const max = 1 + r.int(8);
      const line = cleanLine(s, max);
      const text = cleanText(s, max);
      expect(cleanLine(line, max), JSON.stringify(s)).toBe(line);
      expect(cleanText(text, max), JSON.stringify(s)).toBe(text);
    }
  });

  it("shortens text with an ellipsis, as the companion's shortText", () => {
    expect(shortText("one  two\nthree", 64)).toBe("one two three");
    expect(shortText("abcdefghij", 5)).toBe("abcd…");
    expect(shortText("abcde", 5)).toBe("abcde");
  });

  it("pluralizes", () => {
    expect(plural(1, "note")).toBe("1 note");
    expect(plural(0, "note")).toBe("0 notes");
    expect(plural(2, "entry", "entries")).toBe("2 entries");
  });
});

describe("records keyed by outside ids", () => {
  it("do not inherit", () => {
    const rec = dict<number>();
    const [proto, ctor] = ["__proto__", "constructor"] as string[];
    rec[proto!] = 1;
    rec[ctor!] = 2;
    expect(Object.keys(rec).sort()).toEqual(["__proto__", "constructor"]);
    expect(own(rec, "__proto__")).toBe(1);
    expect(own({}, "constructor")).toBeUndefined();
    expect(own({}, "toString")).toBeUndefined();
    expect(own(null, "x")).toBeUndefined();
  });
});
