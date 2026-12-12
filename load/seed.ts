// Seeds rooms over the REST API, as facilitators set a workshop up: sign in, create the workshop with its tables,
// add the co-facilitators, and create a scribe code per table and a room code.
import { FACILITATOR_DEVICES, TABLES_PER_ROOM, type RoomSeed } from "./plan.ts";

/** A minimal API client with a cookie jar. */
export class ApiClient {
  private cookie = "";

  constructor(
    readonly base: string,
    readonly origin: string,
  ) {}

  /** The headers of a request from this client: its origin and its session. */
  headers(): Record<string, string> {
    const headers: Record<string, string> = { origin: this.origin };
    if (this.cookie) headers.cookie = this.cookie;
    return headers;
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers = this.headers();
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = res.headers.getSetCookie()[0];
    if (set) this.cookie = set.split(";")[0] ?? "";
    if (!res.ok) throw new Error(`${method} ${path.replace(/\/[A-Za-z0-9_-]{8,}/g, "/…")} answered ${res.status}`);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }
}

export async function seedRoom(base: string, origin: string, index: number): Promise<RoomSeed> {
  const facilitators = Array.from({ length: FACILITATOR_DEVICES }, (_, n) => ({
    email: `facilitator${n + 1}.room${index + 1}@example.com`,
    name: `Facilitator ${n + 1}`,
  }));
  const lead = new ApiClient(base, origin);
  await lead.call("POST", "/api/auth/dev", facilitators[0]);
  const { workshop } = await lead.call<{ workshop: { id: string; tables: Array<{ id: string }> } }>(
    "POST",
    "/api/workshops",
    {
      client: `Load room ${index + 1}`,
      tables: Array.from({ length: TABLES_PER_ROOM }, (_, n) => ({ name: `Table ${n + 1}` })),
    },
  );
  for (const f of facilitators.slice(1)) {
    await lead.call("POST", `/api/workshops/${workshop.id}/members`, {
      email: f.email,
      role: "facilitator",
      tableIds: [],
    });
  }
  const tableIds = workshop.tables.map((t) => t.id);
  const scribeCodes: string[] = [];
  for (const tableId of tableIds) {
    const { code } = await lead.call<{ code: { code: string } }>("POST", `/api/workshops/${workshop.id}/codes`, {
      kind: "scribe",
      tableId,
    });
    scribeCodes.push(code.code);
  }
  const { code: room } = await lead.call<{ code: { code: string } }>("POST", `/api/workshops/${workshop.id}/codes`, {
    kind: "room",
  });
  return { index, workshopId: workshop.id, tableIds, facilitators, scribeCodes, roomCode: room.code };
}
