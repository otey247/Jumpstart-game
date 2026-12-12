// DOM helpers, escaping, formatting, icons (basics.ts), and the game's tiles and card faces, as the companion has
// them. Every value that reaches markup goes through esc(); attributes are always quoted.

import { ACTION, LENS, ZONES, cardOf, type Lens, type ZoneId } from "@gt/content";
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

/** The back of a card, where no card is picked or drawn: decoration, so screen readers skip its tagline. */
export function cardBackHtml(zoom: number): string {
  return `<div class="cardzoom" aria-hidden="true" style="zoom:${Number(zoom) || 1}">${cardFace("back")}</div>`;
}

/** Things in a sentence: "a", "a and b", "a, b, and c". */
const inWords = (items: readonly string[]): string =>
  items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;

/**
 * What a card says, in a few words, as it is read out when it comes up: a numbered card's code, title and question
 * ("D7, Sensitive data: What here is confidential …?"); an action card's name and what it does.
 */
export function cardSaid(key: string): string {
  if (isActionKey(key)) {
    const a = ACTION[actionIdOf(key)]!;
    return `${a.name}: ${a.effect}`;
  }
  const c = cardOf(key);
  return c ? `${c.code}, ${c.card.title}: ${c.card.prompt}` : "";
}

/**
 * Everything a card face says, as plain words for screen readers: the face itself is a picture of them. A numbered
 * card adds its lens and what an answer must name; an action card, the move.
 */
export function cardWords(key: string): string {
  if (isActionKey(key)) return `${cardSaid(key)} ${ACTION[actionIdOf(key)]!.move}`;
  const c = cardOf(key);
  if (!c) return "";
  const name = c.card.mustName.length ? ` Name ${inWords(c.card.mustName)}.` : "";
  return `${c.code}, ${c.lens.name}: ${c.card.title}. ${c.card.prompt}${name}`;
}

/** Whether a key names a pre-rendered face. */
export const hasCardFace = (key: string): boolean => has(CARDS, key);
