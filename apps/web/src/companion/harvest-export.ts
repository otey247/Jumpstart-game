// Harvest exports, built exactly as the companion builds them (buildMarkdown, mdToHtml, buildCsv). These are
// pure functions of a workshop and the export options, so the exports can be checked against the companion.

import {
  ACTION,
  CHALLENGE,
  FIND_GROUPS,
  GAME,
  LENS,
  LENSES,
  MAPPING,
  OUTCOME,
  SESSION,
  SESSIONS,
  TAG,
  TYPE,
  ZONES,
  cardOf,
  hostSignal,
  signalAdvice,
  str,
  typeset,
  type SessionId,
  type WriteOnLine,
} from "@gt/content";
import type { Entry, Table, Workshop } from "@gt/model";
import { esc, fmtDate, plural, zoneName } from "./dom.ts";
import { answersIn, entryCode, isLensNote, shortText, zoneOf } from "./entries.ts";
import { HARVEST_DEFAULTS, type HarvestOpts } from "./prefs.ts";

const tableIn = (w: Workshop, id: string): Table | null => w.tables.find((t) => t.id === id) ?? null;
const tableNameIn = (w: Workshop, id: string): string => tableIn(w, id)?.name ?? "Removed table";
const entryIn = (w: Workshop, id: string | null): Entry | null => (id && w.entries.find((e) => e.id === id)) || null;
const groupLabel = (id: string | null): string => FIND_GROUPS.find((g) => g.id === id)?.label ?? "";
const isSessionKey = (id: string): id is SessionId => Object.prototype.hasOwnProperty.call(SESSION, id);

/** Export options with anything that no longer applies put back to "all". */
export function harvestOptions(w: Workshop, o: Partial<HarvestOpts> | null | undefined): HarvestOpts {
  const out: HarvestOpts = { ...HARVEST_DEFAULTS, ...(o ?? {}) };
  if (out.session !== "all" && !isSessionKey(out.session)) out.session = "all";
  if (out.table !== "all" && !tableIn(w, out.table)) out.table = "all";
  out.conf = out.conf === true;
  return out;
}

export interface HarvestScope {
  o: HarvestOpts;
  /** Every note in scope, confidential ones included. */
  all: Entry[];
  /** The notes the export shows. */
  list: Entry[];
  /** Confidential notes left out. */
  hidden: number;
  sessions: SessionId[];
}

export function harvestScope(w: Workshop, opts: Partial<HarvestOpts> | null | undefined): HarvestScope {
  const o = harvestOptions(w, opts);
  const all = w.entries.filter(
    (e) => (o.session === "all" || e.session === o.session) && (o.table === "all" || e.table === o.table),
  );
  const list = o.conf ? all : all.filter((e) => !e.confidential);
  const sessions: SessionId[] =
    o.session === "all"
      ? SESSIONS.map((s) => s.id as SessionId).filter(
          (id) => id === w.session || w.entries.some((e) => e.session === id),
        )
      : [o.session as SessionId];
  return { o, all, list, hidden: all.length - list.length, sessions };
}

export function anchorStatus(
  sessionId: SessionId,
  entries: readonly Entry[],
): Array<{ code: string; title: string; n: number }> {
  return SESSION[sessionId]!.anchors.map((code) => {
    const n = entries.filter(
      (e) => e.card === code && e.session === sessionId && e.outcome === "answered" && e.type !== "find-out",
    ).length;
    const c = cardOf(code);
    return { code, title: c ? c.card.title : "", n };
  });
}

// ---------------------------------------------------------------- Markdown

export const mdEsc = (s: unknown): string =>
  str(s)
    .replace(/\s+/g, " ")
    .replace(/([\\`*_[\]|<>#])/g, "\\$1");

function mdChallenge(lines: readonly WriteOnLine[], values: readonly string[][]): string[] {
  return lines.map((line, i) => {
    const parts = line.text.split("___");
    const keepSpace = (p: string): string => {
      const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(p)!;
      return (m[1] ? " " : "") + mdEsc(typeset(m[2] ?? "")) + (m[3] ? " " : "");
    };
    return parts
      .map(
        (p, k) =>
          keepSpace(p) +
          (k < parts.length - 1 ? (str(values[i]?.[k]) ? `**${mdEsc(typeset(values[i]![k]!))}**` : "\\_\\_\\_") : ""),
      )
      .join("")
      .replace(/\s+/g, " ")
      .trim();
  });
}

const anyFilled = (values: readonly string[][]): boolean => values.some((l) => l.some((v) => str(v)));

export function buildMarkdown(w: Workshop, opts?: Partial<HarvestOpts> | null): string {
  const { o, all, list, hidden, sessions } = harvestScope(w, opts);
  const L: string[] = [];
  const tables = o.table === "all" ? w.tables : [tableIn(w, o.table)!];
  const who = (e: Entry): string =>
    [e.who, w.tables.length > 1 && o.table === "all" ? tableNameIn(w, e.table) : ""]
      .filter(Boolean)
      .map(mdEsc)
      .join(", ");
  // One parenthesis per note: number tag, confidential, who said it. No dashes.
  const meta = (e: Entry, lead = ""): string => {
    const bits = [
      lead,
      e.tag ? (TAG[e.tag]?.label ?? "").toLowerCase() : "",
      e.confidential ? "confidential" : "",
      who(e),
    ].filter(Boolean);
    return bits.length ? ` (${bits.join("; ")})` : "";
  };
  const line = (e: Entry, prefix = ""): string =>
    `${prefix}${e.card ? `**${e.card}** ` : ""}${mdEsc(e.text)}${meta(e)}`;
  L.push(`# ${mdEsc(`${GAME.game.name} harvest${w.client ? `: ${w.client}` : ""}`)}`, "");
  L.push(`**Workshop date:** ${mdEsc(fmtDate(w.date, true))}  `);
  L.push(`**Sessions:** ${sessions.map((id) => mdEsc(SESSION[id]!.name)).join(", ")}  `);
  L.push(`**Tables:** ${tables.map((t) => mdEsc(t.name)).join(", ")}  `);
  L.push(`**Notes:** ${list.length}${hidden ? ` (${plural(hidden, "confidential note")} left out)` : ""}`, "");
  L.push(`## ${mdEsc(CHALLENGE.title)}`, "");
  if (anyFilled(w.challenge.front))
    mdChallenge(CHALLENGE.lines, w.challenge.front).forEach((s, i, a) => L.push(s + (i < a.length - 1 ? "  " : "")));
  else L.push("_Not written yet._");
  L.push("");
  tables.forEach((t) => {
    if (!anyFilled(t.useCase)) return;
    L.push(`## ${mdEsc(`${CHALLENGE.back.title}: ${t.name}`)}`, "");
    mdChallenge(CHALLENGE.back.lines, t.useCase).forEach((s, i, a) => L.push(s + (i < a.length - 1 ? "  " : "")));
    L.push("");
  });
  const lensIds = LENSES.map((l) => l.id).filter(
    (id) =>
      sessions.some((s) => (SESSION[s]!.lenses as readonly string[]).includes(id)) ||
      all.some((e) => e.lens === id && isLensNote(e)),
  );
  lensIds.forEach((id) => {
    const lens = LENS[id]!;
    const m = MAPPING[id];
    L.push(`## ${mdEsc(lens.name)} (${lens.code}1 to ${lens.code}10)`, "", `_${mdEsc(lens.question)}_`, "");
    if (m) L.push(`**Feeds:** ${m.deliverables.map(mdEsc).join("; ")}`, "", `**How to use:** ${mdEsc(m.howToUse)}`, "");
    const answers = list.filter((e) => e.lens === id && e.type === "answer" && e.outcome === "answered");
    // Confidential answers count toward a thin lens even when the export leaves them out.
    const answeredAll = answersIn(all, id);
    const confLeftOut = answeredAll - answers.length;
    const causes = list.filter((e) => e.lens === id && e.type === "cause" && e.outcome === "answered");
    const kids = (a: Entry): Entry[] => causes.filter((c) => c.link === a.id);
    const cardN = (e: Entry): number => (e.card ? cardOf(e.card)?.card.n : undefined) ?? 99;
    const byCard = (a: Entry, b: Entry): number => cardN(a) - cardN(b) || (a.at < b.at ? -1 : 1);
    const emit = (arr: Entry[]): void =>
      arr.sort(byCard).forEach((a) => {
        L.push(line(a, "- "));
        kids(a).forEach((c) => L.push(line(c, `  - ${TYPE.cause!.label}: `)));
      });
    const starred = answers.filter((a) => a.starred);
    const rest = answers.filter((a) => !a.starred);
    if (starred.length) {
      L.push("### Best answers (starred)", "");
      emit(starred);
      L.push("");
    }
    if (rest.length) {
      L.push(starred.length ? "### Other answers" : "### Answers", "");
      emit(rest);
      L.push("");
    }
    const loose = causes.filter((c) => !answers.some((a) => a.id === c.link));
    if (loose.length) {
      L.push("### Causes", "");
      loose.forEach((c) => L.push(line(c, "- ")));
      L.push("");
    }
    if (confLeftOut) L.push(`_${plural(confLeftOut, "confidential answer")} left out._`, "");
    else if (!answers.length) L.push("_No answers logged._", "");
    const nameIt = list.filter((e) => e.lens === id && e.outcome === "name-it").length;
    if (nameIt) L.push(`**Sent back with Name it:** ${plural(nameIt, "attempt")}`, "");
    if (answeredAll < 2)
      L.push(
        `**Thin lens:** ${mdEsc(signalAdvice(hostSignal(/fewer than two answers/i)) || "Fewer than two answers.")}`,
        "",
      );
  });
  const section = (mapKey: string, title: string, entries: Entry[], render: (es: Entry[]) => void): void => {
    const m = MAPPING[mapKey];
    const zone = ZONES[mapKey as keyof typeof ZONES];
    L.push(`## ${mdEsc(title)}`, "");
    if (zone) L.push(`**Becomes:** ${mdEsc(zone.h.becomes)}`, "");
    if (m) L.push(`**Feeds:** ${m.deliverables.map(mdEsc).join("; ")}`, "", `**How to use:** ${mdEsc(m.howToUse)}`, "");
    if (entries.length) render(entries);
    else L.push("_None logged._");
    L.push("");
  };
  // A note left out as confidential is named by its code only, never quoted.
  const shown = new Set(list.map((x) => x.id));
  const ref = (e: Entry): string => {
    const t = entryIn(w, e.link);
    if (!t) return "";
    const what = t.card ? t.card : zoneName(zoneOf(t));
    return t.confidential && !shown.has(t.id)
      ? `responds to ${what}, a confidential note`
      : `responds to ${what}: “${mdEsc(shortText(t.text, 60))}”`;
  };
  const lensName = (e: Entry): string => (e.lens && LENS[e.lens] ? LENS[e.lens]!.name : "");
  section(
    "theirSide",
    `${TYPE["their-side"]!.label} notes`,
    list.filter((e) => e.type === "their-side" && e.outcome === "answered"),
    (es) => es.forEach((e) => L.push(`- **${mdEsc(lensName(e))}** ${mdEsc(e.text)}${meta(e, ref(e))}`)),
  );
  section(
    "newAngle",
    `${TYPE["new-angle"]!.label}s`,
    list.filter((e) => e.type === "new-angle" && e.outcome === "answered"),
    (es) => es.forEach((e) => L.push(`- **${mdEsc(lensName(e))}** ${mdEsc(e.text)}${meta(e)}`)),
  );
  section(
    "findOut",
    ZONES.findOut.name,
    list.filter((e) => e.type === "find-out"),
    (es) => {
      L.push(
        "| Card | Question | Who would know | Owner in the room | Group | How we’ll check | Due | Result |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
      );
      es.sort((a, b) => (a.at < b.at ? -1 : 1)).forEach((e) =>
        L.push(
          `| ${e.card || (e.action ? mdEsc(ACTION[e.action]?.name ?? "") : "")} | ${mdEsc(e.text)}${e.confidential ? " (confidential)" : ""} | ${mdEsc(e.askWho)} | ${mdEsc(e.owner)} | ${e.group ? mdEsc(groupLabel(e.group)) : ""} | ${mdEsc(e.how)} | ${mdEsc(e.due)} | ${mdEsc(e.result)} |`,
        ),
      );
    },
  );
  section(
    "parkingLot",
    ZONES.parkingLot.name,
    list.filter((e) => e.type === "parked" && e.outcome === "answered"),
    (es) => es.forEach((e) => L.push(line(e, "- "))),
  );
  section(
    "groundTruths",
    ZONES.groundTruths.name,
    list.filter((e) => e.type === "ground-truth" && e.outcome === "answered"),
    (es) =>
      es.forEach((e) =>
        L.push(`- ${mdEsc(e.text)}${e.how ? ` _How the table knows: ${mdEsc(e.how)}_` : ""}${meta(e)}`),
      ),
  );
  L.push("## Anchor cards", "");
  sessions.forEach((sid) => {
    L.push(`### ${mdEsc(SESSION[sid]!.name)}`, "");
    const pub = anchorStatus(sid, list);
    anchorStatus(sid, all).forEach((a, i) => {
      const shownN = pub[i]!.n;
      const conf = a.n - shownN;
      const count = [shownN ? plural(shownN, "note") : "", conf ? plural(conf, "confidential note") : ""]
        .filter(Boolean)
        .join(", ");
      L.push(`- [${a.n ? "x" : " "}] **${a.code}** ${mdEsc(a.title)}${a.n ? ` (${count})` : " (not answered)"}`);
    });
    L.push("");
  });
  return (
    L.join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim() + "\n"
  );
}

/** Small Markdown renderer for exactly what buildMarkdown writes (preview and print). Escapes everything. */
export function mdToHtml(md: string): string {
  const inline = (s: string): string => {
    const keep: string[] = [];
    let t = s.replace(/\\([\\`*_[\]|<>#-])/g, (_, c: string) => {
      keep.push(c);
      return `\u0000${keep.length - 1}\u0000`;
    });
    t = esc(t)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[\s(])_(.+?)_(?=$|[\s).,])/g, "$1<em>$2</em>");
    // eslint-disable-next-line no-control-regex -- the placeholders are NUL-delimited, as in the companion
    return t.replace(/\u0000(\d+)\u0000/g, (_, i: string) => esc(keep[Number(i)]));
  };
  const out: string[] = [];
  const lines = md.split("\n");
  let i = 0;
  while (i < lines.length) {
    const l = lines[i]!;
    if (!l.trim()) {
      i++;
      continue;
    }
    const m = /^(#{1,3}) (.*)$/.exec(l);
    if (m) {
      out.push(`<h${m[1]!.length}>${inline(m[2]!)}</h${m[1]!.length}>`);
      i++;
      continue;
    }
    if (l.startsWith("|")) {
      const rows: string[] = [];
      while (i < lines.length && lines[i]!.startsWith("|")) {
        rows.push(lines[i]!);
        i++;
      }
      const cells = (r: string): string[] =>
        r
          .replace(/^\|/, "")
          .replace(/\|\s*$/, "")
          .split(/(?<!\\)\|/)
          .map((c) => inline(c.trim()));
      const [head, , ...body] = rows;
      out.push(
        `<div class="table-wrap"><table><thead><tr>${cells(head ?? "")
          .map((c) => `<th>${c}</th>`)
          .join("")}</tr></thead><tbody>${body
          .map(
            (r) =>
              `<tr>${cells(r)
                .map((c) => `<td>${c}</td>`)
                .join("")}</tr>`,
          )
          .join("")}</tbody></table></div>`,
      );
      continue;
    }
    if (/^- /.test(l)) {
      let html = "<ul>";
      while (i < lines.length && /^(\s{2})?- /.test(lines[i]!)) {
        const item = inline(
          lines[i]!.replace(/^- /, "").replace(/^\[( |x)\] /, (_, x: string) => (x === "x" ? "✓ " : "□ ")),
        );
        i++;
        const sub: string[] = [];
        while (i < lines.length && /^\s{2}- /.test(lines[i]!)) {
          sub.push(`<li>${inline(lines[i]!.replace(/^\s{2}- /, ""))}</li>`);
          i++;
        }
        html += `<li>${item}${sub.length ? `<ul>${sub.join("")}</ul>` : ""}</li>`;
      }
      out.push(html + "</ul>");
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,3} |\||- )/.test(lines[i]!)) {
      para.push(inline(lines[i]!.replace(/\s{2}$/, "")));
      i++;
    }
    out.push(`<p>${para.join("<br>")}</p>`);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------- CSV

/** A CSV cell, quoted, with spreadsheet formulas neutralized. */
export function csvCell(v: unknown): string {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export const CSV_HEAD: readonly string[] = Object.freeze([
  "Entry ID",
  "Logged at",
  "Session",
  "Table",
  "Card",
  "Lens",
  "Zone",
  "Type",
  "Outcome",
  "Text",
  "Who",
  "Number",
  "Confidential",
  "Starred",
  "Action card",
  "Responds to",
  "Who would know",
  "Owner",
  "Group",
  "Due",
  "How we know or will check",
  "Result",
  "Source",
]);

export function buildCsv(w: Workshop, opts?: Partial<HarvestOpts> | null): string {
  const { o, list } = harvestScope(w, opts);
  // Never quote a confidential note in another note's row unless confidential notes are included.
  const linkText = (link: Entry): string =>
    link.confidential && !o.conf ? "confidential note" : shortText(link.text, 60);
  const rows = [...list]
    .sort((a, b) => (a.at < b.at ? -1 : 1))
    .map((e) => {
      const link = entryIn(w, e.link);
      return [
        e.id,
        e.at,
        SESSION[e.session]?.name ?? "",
        tableNameIn(w, e.table),
        e.card || "",
        e.lens && LENS[e.lens] ? LENS[e.lens]!.name : "",
        zoneName(zoneOf(e)),
        TYPE[e.type]?.label ?? "",
        OUTCOME[e.outcome]?.label ?? "",
        e.text,
        e.who,
        e.tag ? (TAG[e.tag]?.label ?? "") : "",
        e.confidential ? "Yes" : "",
        e.starred ? "Yes" : "",
        e.action ? (ACTION[e.action]?.name ?? "") : "",
        link ? `${entryCode(link)} ${linkText(link)}`.trim() : "",
        e.askWho,
        e.owner,
        e.group ? groupLabel(e.group) : "",
        e.due,
        e.how,
        e.result,
        e.source,
      ];
    });
  return [CSV_HEAD, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------- file names

export function slug(s: unknown): string {
  return (
    str(s)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "workshop"
  );
}

export const fileBase = (w: Workshop): string => `ground-truth-${slug(w.client)}-${w.date}`;
