// The Challenge card as printed: the pre-rendered face with the client's name and the filled-in blanks, at the
// largest of the print build's text sizes at which nothing overflows. Setup's preview and the participant view
// both draw it.

import { str, typeset } from "@gt/content";
import { CARDS, CHALLENGE_FIT_STEPS, measureOverflow } from "@gt/content/cards";
import { bdi } from "./basics.ts";

/**
 * The card's face with the blanks filled in. Every value from the workshop goes in escaped and in its own
 * direction: nothing from the workshop is parsed as HTML, or turns the card's printed words around.
 */
export function challengeCardHtml(
  side: "front" | "back",
  values: readonly string[][],
  client: string,
  fitStep = 0,
): string {
  const key = `challenge-${side}${client ? "-named" : ""}`;
  const box = document.createElement("div");
  box.innerHTML = Object.prototype.hasOwnProperty.call(CARDS, key) ? CARDS[key]! : "";
  if (client) {
    const eb = box.querySelector(".gt-jeyebrow");
    if (eb) eb.innerHTML = bdi(client);
  }
  if (fitStep) box.querySelector(".gt-card")?.classList.add(`gt-fill-${fitStep}`);
  box.querySelectorAll(".gt-wline").forEach((li, i) => {
    const vals = values[i] ?? [];
    let any = false;
    li.querySelectorAll(".gt-blank").forEach((b, k) => {
      const v = str(vals[k]);
      b.innerHTML = v ? bdi(typeset(v)) : "";
      if (v) any = true;
    });
    if (any) {
      li.classList.add("gt-wline--filled");
      li.querySelector(".gt-hint")?.remove();
    }
  });
  return box.innerHTML;
}

/** The Challenge card's printed width in CSS pixels at zoom 1 (127 mm). */
export const CHALLENGE_CARD_WIDTH = 480;

/**
 * Draw the card into `host` at `width` pixels wide, at the largest text size that fits. Returns the text-size step
 * it took (0 is full size) and whether some text still overflows at the smallest size.
 */
export function fitChallengeCard(
  host: HTMLElement,
  side: "front" | "back",
  values: readonly string[][],
  client: string,
  width: number,
): { step: number; over: boolean } {
  const zoom = Number((width / CHALLENGE_CARD_WIDTH).toFixed(3));
  let over: unknown[] = [];
  let step = 0;
  for (; step <= CHALLENGE_FIT_STEPS; step++) {
    host.innerHTML = `<div class="cardzoom" style="zoom:${zoom}">${challengeCardHtml(side, values, client, step)}</div>`;
    over = measureOverflow(host);
    if (!over.length || step === CHALLENGE_FIT_STEPS) break;
  }
  return { step, over: over.length > 0 };
}
