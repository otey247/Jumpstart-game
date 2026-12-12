// QR codes for join links: dark modules on white with the standard four-module quiet zone, drawn as an inline SVG
// built through the DOM (no inline script or markup strings). One path holds every dark module, so the code scales
// to any size without gaps, and crisp edges keep it readable from the back of the room.

import { correction, generate } from "lean-qr/nano";
import { plain } from "../../companion/basics.ts";

const SVG_NS = "http://www.w3.org/2000/svg";
/** Modules of white space around the code. */
export const QUIET_ZONE = 4;

/** The dark modules of a QR code for `text`, as rows of booleans (no quiet zone). */
export function qrModules(text: string): boolean[][] {
  const code = generate(text, { minCorrectionLevel: correction.M });
  const rows: boolean[][] = [];
  for (let y = 0; y < code.size; y++) {
    const row: boolean[] = [];
    for (let x = 0; x < code.size; x++) row.push(code.get(x, y));
    rows.push(row);
  }
  return rows;
}

/** An SVG path for the dark modules, one horizontal run at a time, offset by the quiet zone. */
export function qrPath(rows: readonly (readonly boolean[])[]): string {
  const parts: string[] = [];
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      let end = x;
      while (end < row.length && row[end]) end += 1;
      parts.push(`M${x + QUIET_ZONE} ${y + QUIET_ZONE}h${end - x}v1h${x - end}z`);
      x = end;
    }
  });
  return parts.join("");
}

/** An <svg> of the QR code for `text`, labeled for screen readers. Sized by CSS. */
export function qrSvg(text: string, label: string): SVGSVGElement {
  const rows = qrModules(text);
  const n = rows.length + QUIET_ZONE * 2;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${n} ${n}`);
  svg.setAttribute("class", "qr");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", plain(label));
  svg.setAttribute("shape-rendering", "crispEdges");
  const bg = document.createElementNS(SVG_NS, "rect");
  bg.setAttribute("width", String(n));
  bg.setAttribute("height", String(n));
  bg.setAttribute("fill", "#ffffff");
  const fg = document.createElementNS(SVG_NS, "path");
  fg.setAttribute("d", qrPath(rows));
  fg.setAttribute("fill", "#000000");
  svg.append(bg, fg);
  return svg;
}
