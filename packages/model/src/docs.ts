import { ID_RE } from "./ids.ts";

/**
 * The realtime documents of one workshop. Access is decided per document, so content with different
 * audiences lives in different documents. See docs/architecture.md, "Realtime documents".
 */
export type DocKind = "meta" | "tables" | "live" | "table" | "private" | "spotlight";

export interface DocRef {
  kind: DocKind;
  workshopId: string;
  /** Set for the per-table kinds: table, private, spotlight. */
  tableId?: string;
}

export const WORKSHOP_DOC_KINDS = ["meta", "tables", "live"] as const satisfies readonly DocKind[];
export const TABLE_DOC_KINDS = ["table", "private", "spotlight"] as const satisfies readonly DocKind[];

const TOKEN = "[A-Za-z0-9_-]{1,64}";
const DOC_RE = new RegExp(`^ws:(${TOKEN}):(?:(meta|tables|live)|t:(${TOKEN})(?::(p|sp))?)$`);
const TABLE_SUFFIX: Record<"table" | "private" | "spotlight", string> = { table: "", private: ":p", spotlight: ":sp" };

const isTableKind = (k: DocKind): k is "table" | "private" | "spotlight" =>
  k === "table" || k === "private" || k === "spotlight";

/** The document name for a reference. Throws on an invalid id, so a bad id can never address another document. */
export function docName(ref: DocRef): string {
  if (!ID_RE.test(ref.workshopId)) throw new Error(`Invalid workshop id: ${JSON.stringify(ref.workshopId)}`);
  if (isTableKind(ref.kind)) {
    if (!ref.tableId || !ID_RE.test(ref.tableId)) throw new Error(`Invalid table id: ${JSON.stringify(ref.tableId)}`);
    return `ws:${ref.workshopId}:t:${ref.tableId}${TABLE_SUFFIX[ref.kind]}`;
  }
  if (ref.tableId !== undefined) throw new Error(`A ${ref.kind} document has no table id`);
  return `ws:${ref.workshopId}:${ref.kind}`;
}

/** Parses a document name, or returns null for anything that is not exactly one of the known shapes. */
export function parseDocName(name: string): DocRef | null {
  if (typeof name !== "string" || name.length > 200) return null;
  const m = DOC_RE.exec(name);
  if (!m) return null;
  const [, workshopId, workshopKind, tableId, suffix] = m;
  if (workshopKind) return { kind: workshopKind as DocKind, workshopId: workshopId! };
  const kind: DocKind = suffix === "p" ? "private" : suffix === "sp" ? "spotlight" : "table";
  return { kind, workshopId: workshopId!, tableId: tableId! };
}

/** The three workshop-wide documents. */
export function workshopDocRefs(workshopId: string): DocRef[] {
  return WORKSHOP_DOC_KINDS.map((kind) => ({ kind, workshopId }));
}

/** The three documents of one table. */
export function tableDocRefs(workshopId: string, tableId: string): DocRef[] {
  return TABLE_DOC_KINDS.map((kind) => ({ kind, workshopId, tableId }));
}

/** Every document of a workshop with the given tables. */
export function allDocRefs(workshopId: string, tableIds: readonly string[]): DocRef[] {
  return [...workshopDocRefs(workshopId), ...tableIds.flatMap((tid) => tableDocRefs(workshopId, tid))];
}
