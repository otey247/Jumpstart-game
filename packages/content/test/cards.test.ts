import { describe, expect, it } from "vitest";
import { ACTIONS, GAME, LENSES } from "@gt/content";
import { CARD_CSS, CARDS, CHALLENGE_FIT_STEPS, FONT_CSS, GLYPHS, measureOverflow } from "@gt/content/cards";
import * as reference from "./support/reference.mjs";
import { exists, packagePath, readText } from "./support/node.mjs";

const SPECIAL_KEYS = [
  "lens-key",
  "back",
  "challenge-front",
  "challenge-back",
  "challenge-front-named",
  "challenge-back-named",
  "table-front",
  "table-back",
];

describe("generated card faces", () => {
  it("have a face for every numbered card", () => {
    for (const lens of LENSES) {
      for (const card of lens.cards) {
        const face = CARDS[`${lens.code}${card.n}`];
        expect(face, `${lens.code}${card.n}`).toBeTypeOf("string");
        expect(face).toContain('class="gt-card');
      }
    }
    expect(reference.allCardCodes(GAME).every((code) => typeof CARDS[code] === "string")).toBe(true);
  });

  it("have a face for every action card and special card", () => {
    for (const key of [...ACTIONS.map((a) => a.id), ...SPECIAL_KEYS]) {
      expect(CARDS[key], key).toBeTypeOf("string");
      expect(CARDS[key]).toContain('class="gt-card');
    }
  });

  it("hold nothing else", () => {
    expect(Object.keys(CARDS).length).toBe(LENSES.length * 10 + ACTIONS.length + SPECIAL_KEYS.length);
  });

  it("match the map the offline companion embeds, face for face", () => {
    expect(CARDS).toEqual(reference.renderCardMap(GAME));
  });

  it("are frozen", () => {
    expect(Object.isFrozen(CARDS)).toBe(true);
    expect(Object.isFrozen(GLYPHS)).toBe(true);
  });
});

describe("generated glyphs", () => {
  it("match the companion's glyph map", () => {
    expect(Object.keys(GLYPHS)).toEqual([...reference.GLYPH_IDS]);
    expect(GLYPHS).toEqual(reference.renderGlyphMap());
  });

  it("cover every lens and action glyph", () => {
    for (const glyph of [...LENSES.map((l) => l.glyph), ...ACTIONS.map((a) => a.glyph)]) {
      expect(GLYPHS[glyph], glyph).toContain("<svg");
    }
  });
});

describe("generated CSS", () => {
  const urls = (css: string) => [...css.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1]!);

  it("links brand images under /brand/ and fonts under /fonts/, embedding nothing", () => {
    expect(urls(CARD_CSS).length).toBeGreaterThan(0);
    for (const url of urls(CARD_CSS)) expect(url).toMatch(/^\/brand\/[\w.-]+$/);
    expect(urls(FONT_CSS).length).toBeGreaterThan(0);
    for (const url of urls(FONT_CSS)) expect(url).toMatch(/^\/fonts\/Ubuntu-[\w]+\.woff2$/);
    expect(CARD_CSS + FONT_CSS).not.toMatch(/data:|base64/);
  });

  it("include the Challenge text-fit steps", () => {
    expect(CHALLENGE_FIT_STEPS).toBe(reference.CHALLENGE_FIT_STEPS);
    expect(CARD_CSS).toContain(reference.challengeFitCss);
    expect(CARD_CSS).toContain(`.gt-fill-${CHALLENGE_FIT_STEPS} `);
    expect(CARD_CSS).not.toContain(`.gt-fill-${CHALLENGE_FIT_STEPS + 1} `);
  });

  it("are the same text as the generated stylesheets", () => {
    expect(readText(packagePath("generated", "card.css"))).toContain(CARD_CSS);
    expect(readText(packagePath("generated", "fonts.css"))).toContain(FONT_CSS);
  });

  it("only link assets the package can serve", () => {
    const manifest = JSON.parse(readText(packagePath("generated", "assets.json"))) as Record<
      string,
      Array<{ url: string; file: string }>
    >;
    const listed = new Set(Object.values(manifest).flatMap((list) => list.map((a) => a.url)));
    for (const url of [...urls(CARD_CSS), ...urls(FONT_CSS)]) expect(listed.has(url), url).toBe(true);
    for (const asset of Object.values(manifest).flat()) {
      expect(asset.file.startsWith("vendor/ground-truth/assets/"), asset.file).toBe(true);
      expect(exists(packagePath(asset.file)), asset.file).toBe(true);
    }
    expect(manifest.licenses!.map((a) => a.url)).toContain("/fonts/UFL.txt");
  });
});

describe("measureOverflow", () => {
  it("is the shared renderer's probe", () => {
    expect(measureOverflow.toString()).toBe(reference.measureOverflow.toString());
  });

  it("reports boxes whose content overflows", () => {
    // A stand-in for the DOM: one fitting box and one overflowing box on a card.
    const rect = (bottom: number, right: number, height = 10) => ({ bottom, right, height });
    const box = (over: boolean) => ({
      scrollHeight: over ? 120 : 100,
      clientHeight: 100,
      scrollWidth: 50,
      clientWidth: 50,
      className: "gt-fit gt-body",
      closest: () => ({ getAttribute: () => "W4" }),
      getAttribute: (name: string) => (name === "data-part" ? "body" : null),
      getBoundingClientRect: () => rect(100, 50),
      querySelectorAll: () => [{ getBoundingClientRect: () => rect(90, 40) }],
    });
    const root = { querySelectorAll: () => [box(false), box(true)] };
    expect(measureOverflow(root as unknown as ParentNode)).toEqual([
      { card: "W4", part: "body", overflowX: 0, overflowY: 20 },
    ]);
  });
});
