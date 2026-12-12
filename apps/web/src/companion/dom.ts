// DOM helpers, escaping, formatting, icons (basics.ts), and the game's tiles and card faces, as the companion has
// them. Every value that reaches markup goes through esc(); attributes are always quoted.

import { LENS, ZONES, type Lens, type ZoneId } from "@gt/content";
import { CARDS, GLYPHS } from "@gt/content/cards";
import { actionIdOf, isActionKey } from "@gt/content";

export * from "./basics.ts";

// ---------------------------------------------------------------- the game's tiles and card faces

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
export const glyph = (id: string): string => (has(GLYPHS, id) ? GLYPHS[id]! : (GLYPHS.dashsquare ?? ""));

/** A solid lens tile: the lens color with its glyph. Colors come from the game content, never from a document. */
export function lensTile(lens: Lens, px: number): string {
  return `<span class="tile" style="width:${px}px;height:${px}px;background:${lens.color};color:${lens.ink}">${glyph(lens.glyph)}</span>`;
}
export const darkTile = (gid: string, px: number): string =>
  `<span class="tile tile--dark" style="width:${px}px;height:${px}px">${glyph(gid)}</span>`;

const zoneOfId = (id: string) => (has(ZONES, id) ? ZONES[id as ZoneId] : undefined);
export function zoneTile(zoneId: string, px: number): string {
  const lens = LENS[zoneId];
  if (lens) return lensTile(lens, px);
  return darkTile(zoneOfId(zoneId)?.glyph ?? "dashsquare", px);
}
export const zoneName = (zoneId: string): string => LENS[zoneId]?.name ?? zoneOfId(zoneId)?.name ?? "";

/** A pre-rendered card face by card code, action id or copy ("park-it#2"), or the back. */
export function cardFace(key: string): string {
  const k = isActionKey(key) ? actionIdOf(key) : key;
  return has(CARDS, k) ? CARDS[k]! : (CARDS.back ?? "");
}
export function cardHtml(key: string, zoom: number, flat = false): string {
  return `<div class="cardzoom${flat ? " cardzoom--flat" : ""}" style="zoom:${Number(zoom) || 1}">${cardFace(key)}</div>`;
}

/** Whether a key names a pre-rendered face. */
export const hasCardFace = (key: string): boolean => has(CARDS, key);
