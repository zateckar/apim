import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  AUDIT_EXPORT_MAX_ROWS,
  auditCsv,
  decodeAuditPosition,
  encodeAuditPosition,
} from "../control-plane/src/audit.ts";
import { makeCp, type TestCp } from "./helpers.ts";

/**
 * The audit trail's filters, paging and export (platform-administration, *Make audit events easy to
 * scan*). The fixtures go straight into the table with their own timestamps, in January 2020, so
 * each test names a window that holds exactly the events it means and nothing the seed wrote today.
 * The table is append-only by trigger, so every fixture is an insert and no test deletes anything.
 */

let cp: TestCp;
let admin: string;
let member: string;

interface Fixture {
  id: string;
  at: string;
  actor: string;
  action: string;
  subject: string;
  outcome?: string;
  detail?: string | null;
}

function insert(row: Fixture): void {
  cp.app.db.run(
    "INSERT INTO audit (id, at, actor, action, subject, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [row.id, row.at, row.actor, row.action, row.subject, row.outcome ?? "ok", row.detail ?? null],
  );
}

/** The window the fixtures live in, and nothing the seed wrote. */
const IN_JANUARY = "from=2020-01-01&to=2020-01-31";

async function list(query: string, cookie = admin) {
  const response = await cp.call("GET", `/api/audit?${query}`, { cookie });
  return {
    status: response.status,
    body: (await response.json()) as {
      items: Array<{ id: string; actorName: string; subjectName: string | null; detail: string | null }>;
      nextCursor: string | null;
      detail?: string;
    },
  };
}

async function idsOf(query: string): Promise<string[]> {
  const { status, body } = await list(query);
  expect(status).toBe(200);
  return body.items.map((row) => row.id);
}

/** Every page of a query, one page at a time, as a reader that follows `nextCursor` would take them. */
async function everyPage(query: string, limit: number): Promise<string[]> {
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 50; pages++) {
    const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    const { status, body } = await list(`${query}&limit=${limit}${suffix}`);
    expect(status).toBe(200);
    seen.push(...body.items.map((row) => row.id));
    cursor = body.nextCursor;
    if (!cursor) return seen;
  }
  throw new Error("the paging did not end");
}

function displayNameOf(id: string): string {
  return cp.app.db
    .query<{ display_name: string }, [string]>("SELECT display_name FROM principal WHERE id = ?")
    .get(id)!.display_name;
}

beforeEach(async () => {
  cp = makeCp();
  admin = await cp.login("alice");
  member = await cp.login("pavel");
  insert({ id: "aud_a", at: "2020-01-01T10:00:00.000Z", actor: "alice", action: "subscription.create", subject: "subscription:s1" });
  insert({ id: "aud_b", at: "2020-01-02T10:00:00.000Z", actor: "pavel", action: "subscription.revoke", subject: "subscription:s1" });
  insert({
    id: "aud_c",
    at: "2020-01-03T10:00:00.000Z",
    actor: "alice",
    action: "user.create",
    subject: "user:pavel",
    outcome: "denied",
    detail: '{"role":"member"}',
  });
  insert({ id: "aud_d", at: "2020-01-04T10:00:00.000Z", actor: "alice", action: "subscription.create", subject: "subscription:s2", outcome: "failed" });
});

afterEach(() => {
  cp.close();
});

describe("filters", () => {
  test("an action is matched exactly, or as a prefix when it ends in a dot", async () => {
    expect(await idsOf(`${IN_JANUARY}&action=subscription.create`)).toEqual(["aud_d", "aud_a"]);
    expect(await idsOf(`${IN_JANUARY}&action=subscription.`)).toEqual(["aud_d", "aud_b", "aud_a"]);
    // No dot, no prefix: `subscription` is not an action, so it matches none of them.
    expect(await idsOf(`${IN_JANUARY}&action=subscription`)).toEqual([]);
  });

  test("an actor, a subject and a date range narrow it, and a bare date takes in its whole day", async () => {
    expect(await idsOf(`${IN_JANUARY}&actor=pavel`)).toEqual(["aud_b"]);
    expect(await idsOf(`${IN_JANUARY}&subject=subscription:s1`)).toEqual(["aud_b", "aud_a"]);
    // `to` is the end of its day, so an event at 10:00 on the 2nd is inside `to=2020-01-02`.
    expect(await idsOf("from=2020-01-02&to=2020-01-02")).toEqual(["aud_b"]);
    expect(await idsOf("from=2020-01-03T00:00:00Z&to=2020-01-31")).toEqual(["aud_d", "aud_c"]);
  });

  test("free text matches the action, the actor, the outcome and the names behind the ids, without case", async () => {
    expect(await idsOf(`${IN_JANUARY}&q=DENIED`)).toEqual(["aud_c"]);
    expect(await idsOf(`${IN_JANUARY}&q=alice`)).toEqual(["aud_d", "aud_c", "aud_a"]);
    // "Publisher" is in pavel's display name: that is the actor of `aud_b`, and the subject of `aud_c`.
    expect(displayNameOf("pavel")).toContain("Publisher");
    expect(await idsOf(`${IN_JANUARY}&q=Publisher`)).toEqual(["aud_c", "aud_b"]);
  });

  test("the wildcards in free text are searched for, not obeyed", async () => {
    expect(await idsOf(`${IN_JANUARY}&q=%25`)).toEqual([]);
    expect(await idsOf(`${IN_JANUARY}&q=_`)).toEqual([]);
  });

  test("filters combine", async () => {
    expect(await idsOf("action=subscription.&actor=alice&from=2020-01-02&to=2020-01-31")).toEqual(["aud_d"]);
  });

  test("each event carries the names of its actor and subject, or nothing where there is no name", async () => {
    const { body } = await list(`${IN_JANUARY}&action=user.create`);
    expect(body.items[0]!.actorName).toBe(displayNameOf("alice"));
    expect(body.items[0]!.subjectName).toBe(displayNameOf("pavel"));
    expect(body.items[0]!.detail).toBe('{"role":"member"}');
    const subscription = await list(`${IN_JANUARY}&action=subscription.revoke`);
    expect(subscription.body.items[0]!.subjectName).toBeNull();
  });
});

describe("paging", () => {
  test("following nextCursor visits every event once, newest first", async () => {
    expect(await everyPage(IN_JANUARY, 1)).toEqual(["aud_d", "aud_c", "aud_b", "aud_a"]);
    expect(await everyPage(IN_JANUARY, 3)).toEqual(["aud_d", "aud_c", "aud_b", "aud_a"]);
  });

  test("a page with no further events has no nextCursor", async () => {
    const { body } = await list(`${IN_JANUARY}&limit=4`);
    expect(body.items).toHaveLength(4);
    expect(body.nextCursor).toBeNull();
  });

  test("events that share a timestamp are each shown once, in insertion order", async () => {
    insert({ id: "aud_g", at: "2020-01-01T10:00:00.000Z", actor: "alice", action: "subscription.create", subject: "subscription:s3" });
    insert({ id: "aud_h", at: "2020-01-01T10:00:00.000Z", actor: "alice", action: "subscription.create", subject: "subscription:s4" });
    expect(await everyPage("from=2020-01-01&to=2020-01-01", 1)).toEqual(["aud_h", "aud_g", "aud_a"]);
  });

  test("an event recorded between two pages moves nothing the reader has not yet seen", async () => {
    const first = await list(`${IN_JANUARY}&limit=2`);
    expect(first.body.items.map((row) => row.id)).toEqual(["aud_d", "aud_c"]);
    expect(first.body.nextCursor).not.toBeNull();

    // A newer event, and one that ties with `aud_c` but was recorded after it. Neither was on the
    // first page, and neither is repeated on the second.
    insert({ id: "aud_new", at: "2020-01-05T10:00:00.000Z", actor: "alice", action: "user.create", subject: "user:pavel" });
    insert({ id: "aud_tie", at: "2020-01-03T10:00:00.000Z", actor: "alice", action: "user.create", subject: "user:pavel" });

    const second = await list(`${IN_JANUARY}&limit=2&cursor=${encodeURIComponent(first.body.nextCursor!)}`);
    expect(second.body.items.map((row) => row.id)).toEqual(["aud_b", "aud_a"]);
  });
});

describe("validation", () => {
  test("a value the server cannot read is refused with a 400 that names it", async () => {
    const refused: Array<[string, string]> = [
      ["limit=0", "limit"],
      ["limit=501", "limit"],
      ["limit=many", "limit"],
      ["cursor=%25%25%25", "cursor"],
      [`cursor=${Buffer.from("nope").toString("base64url")}`, "cursor"],
      ["action=Bad!Code", "action"],
      [`action=${"a".repeat(81)}`, "action"],
      ["subject=nocolon", "subject"],
      ["from=not-a-date", "from"],
      ["to=2020-13-45", "to"],
      ["from=2020-02-02&to=2020-01-01", "from"],
      [`q=${"x".repeat(201)}`, "q"],
      [`actor=${"x".repeat(201)}`, "actor"],
    ];
    for (const [query, field] of refused) {
      const { status, body } = await list(query);
      expect(status, query).toBe(400);
      expect(body.detail, query).toContain(field);
    }
  });

  test("the cursor is checked, and a position is a time and a whole number and nothing else", () => {
    const position = { at: "2020-01-01T10:00:00.000Z", seq: 42 };
    expect(decodeAuditPosition(encodeAuditPosition(position))).toEqual(position);
    expect(decodeAuditPosition("nope")).toBeNull();
    expect(decodeAuditPosition(Buffer.from("not-a-time|3").toString("base64url"))).toBeNull();
    expect(decodeAuditPosition(Buffer.from("2020-01-01T00:00:00.000Z|-1").toString("base64url"))).toBeNull();
  });
});

describe("export", () => {
  test("the export is the filtered log as CSV, with the names beside the ids", async () => {
    const response = await cp.call("GET", `/api/audit/export?${IN_JANUARY}&action=subscription.`, { cookie: admin });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/csv");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="audit-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(response.headers.get("cache-control")).toBe("no-store");

    const lines = (await response.text()).split("\r\n").filter(Boolean);
    expect(lines[0]).toBe("at,actor,actorName,action,subject,subjectName,outcome,detail");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain("2020-01-04T10:00:00.000Z,alice,");
    expect(lines[1]).toContain(",subscription.create,subscription:s2,");
    expect(lines[1]).toContain(displayNameOf("alice"));
  });

  test("a cell that a spreadsheet would run as a formula is made text, and a quoted cell is escaped", async () => {
    insert({
      id: "aud_csv",
      at: "2020-01-10T10:00:00.000Z",
      actor: "alice",
      action: "csv.test",
      subject: '=HYPERLINK("http://example.test","x")',
    });
    const body = await (await cp.call("GET", `/api/audit/export?action=csv.test&${IN_JANUARY}`, { cookie: admin })).text();
    expect(body).toContain('"\'=HYPERLINK(""http://example.test"",""x"")"');
    expect(body).not.toMatch(/(^|\r\n|,)=HYPERLINK/);
  });

  test("an export is refused above its bound rather than cut short, and a narrower one goes through", async () => {
    cp.app.db.transaction(() => {
      for (let i = 0; i < AUDIT_EXPORT_MAX_ROWS; i++) {
        insert({ id: `aud_bulk_${i}`, at: "2020-02-01T00:00:00.000Z", actor: "alice", action: "bulk.test", subject: "bulk:x" });
      }
    })();
    insert({ id: "aud_bulk_last", at: "2020-02-02T10:00:00.000Z", actor: "alice", action: "bulk.test", subject: "bulk:x" });

    const refused = await cp.call("GET", "/api/audit/export?action=bulk.test", { cookie: admin });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { detail: string }).detail).toContain(String(AUDIT_EXPORT_MAX_ROWS));

    const exact = await cp.call("GET", "/api/audit/export?action=bulk.test&to=2020-02-01", { cookie: admin });
    expect(exact.status).toBe(200);
    const lines = (await exact.text()).split("\r\n").filter(Boolean);
    expect(lines).toHaveLength(AUDIT_EXPORT_MAX_ROWS + 1);
  });

  test("the CSV writer quotes only what must be quoted, and keeps a formula inert", () => {
    const csv = auditCsv([
      {
        at: "t",
        actor: "a",
        actorName: "A, B",
        action: "x",
        subject: "+1",
        subjectName: null,
        outcome: "ok",
        detail: 'say "hi"',
      },
    ]);
    expect(csv).toBe(
      "at,actor,actorName,action,subject,subjectName,outcome,detail\r\nt,a,\"A, B\",x,'+1,,ok,\"say \"\"hi\"\"\"\r\n",
    );
  });
});

describe("access", () => {
  test("the audit list and its export are administrator-only", async () => {
    expect((await cp.call("GET", `/api/audit?${IN_JANUARY}`, { cookie: member })).status).toBe(403);
    expect((await cp.call("GET", `/api/audit/export?${IN_JANUARY}`, { cookie: member })).status).toBe(403);
  });
});
