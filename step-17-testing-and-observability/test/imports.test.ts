/**
 * Background order imports on Queues: the CSV checks, the whole flow through
 * the local queue, and the consumer on its own (createMessageBatch): at-least-
 * once delivery, authority re-checked at run time, cross-company messages,
 * the dead-letter queue and retries.
 */
import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { batchRows, parseImportCsv } from "../src/imports/csv";
import type { ImportMessage } from "../src/imports/consumer";
import worker from "../src/index";
import { type JsonRpcResponse, mcpAs } from "./mcp-client";
import { type ConnectedUser, companyAdmin, connectUser, reconnect } from "./oauth";
import { asOwner, deleteCompanies, seedCompany } from "./sales-data";

const QUEUE = "learn-mcp-step-15-order-imports";
const content = (r: JsonRpcResponse) => r.result?.structuredContent ?? {};
const text = (r: JsonRpcResponse) => r.result?.content?.[0]?.text ?? "";
const HEADER = "order_ref,order_date,customer_email,product,quantity";

/** Runs the Worker's queue() handler on one batch, as the queue would. */
async function deliver(messages: ImportMessage[], queue = QUEUE, attempts = 1) {
  const batch = createMessageBatch<ImportMessage>(
    queue,
    messages.map((body, i) => ({ id: `msg-${crypto.randomUUID()}-${i}`, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await (worker.queue as ExportedHandlerQueueHandler<Env>)(batch as MessageBatch<unknown>, env, ctx);
  return getQueueResult(batch, ctx);
}

/** An import row in the database, as bulk_import_orders records it (as the owner, for tests). */
async function recordImport(orgId: string, userId: string, totalRows: number): Promise<string> {
  const importId = `imp_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
  await asOwner((query) =>
    query("INSERT INTO imports (org_id, import_id, started_by, total_rows) VALUES ($1, $2, $3, $4)", [
      orgId, importId, userId, totalRows,
    ]),
  );
  return importId;
}

const row = (row_no: number, order_ref: string, product = "Basmati Rice 5kg", quantity = "2") => ({
  row_no, order_ref, order_date: "2025-03-02", customer_email: "orders@lahoremart.pk", product, quantity,
});

describe("the CSV", () => {
  it("needs the exact header, rows with five fields, and stays within the limits", () => {
    expect(parseImportCsv("a,b,c\n1,2,3")).toMatchObject({ ok: false });
    expect(parseImportCsv(`${HEADER}\n`)).toMatchObject({ ok: false });
    expect(parseImportCsv(`${HEADER}\nX-1,2025-01-01,a@b.c,Rice`)).toMatchObject({ ok: false });
    expect(parseImportCsv("x".repeat(100_001))).toMatchObject({ ok: false });
    const ok = parseImportCsv(`${HEADER}\r\nX-1,2025-01-01,a@b.c,"Rice, 5kg ""best""",3\n`);
    expect(ok).toEqual({
      ok: true,
      rows: [{ row_no: 1, order_ref: "X-1", order_date: "2025-01-01", customer_email: "a@b.c", product: 'Rice, 5kg "best"', quantity: "3" }],
    });
  });

  it("packs whole orders into messages of at most 50 rows, never splitting an order", () => {
    const rows = Array.from({ length: 120 }, (_, i) => row(i + 1, `O-${Math.floor(i / 3)}`)); // 40 orders of 3
    const batches = batchRows(rows);

    expect(batches.every((b) => b.length <= 50)).toBe(true);
    expect(batches.flat()).toHaveLength(120);
    for (const batch of batches) {
      const refs = new Set(batch.map((r) => r.order_ref));
      for (const ref of refs) expect(batches.filter((b) => b.some((r) => r.order_ref === ref))).toHaveLength(1);
    }
  });
});

describe("an import from start to finish, through the queue", () => {
  let admin: ConnectedUser;
  let member: ConnectedUser;

  beforeAll(async () => {
    admin = await connectUser("Import Admin");
    const person = await connectUser("Import Member");
    await companyAdmin.addMember(admin.orgId, person.userId, "member");
    member = await reconnect(person, admin.orgId);
    await seedCompany(admin.orgId);
  });
  afterAll(async () => {
    await deleteCompanies([admin.orgId, member.orgId]);
  });

  it("queues the rows, answers at once, then imports the good orders and reports the bad rows", async () => {
    const csv = [
      HEADER,
      "HIST-1,2025-03-02,orders@lahoremart.pk,Basmati Rice 5kg,4",
      "HIST-1,2025-03-02,Orders@LahoreMart.pk,green tea 100g,10",
      "HIST-2,2025-03-05,buying@karachifoods.pk,Cooking Oil 3L,2",
      "HIST-3,2025-13-40,buying@karachifoods.pk,Cooking Oil 3L,2",
      "HIST-4,2025-03-06,nobody@nowhere.example,Cooking Oil 3L,2",
      "HIST-5,2025-03-07,buying@karachifoods.pk,Unicorn Food,1",
      "HIST-6,2025-03-07,buying@karachifoods.pk,Cooking Oil 3L,0",
    ].join("\n");
    const started = await mcpAs(admin.token).tool("bulk_import_orders", { csv });
    const importId = content(started).import_id as string;
    expect(started.result?.isError).not.toBe(true);
    expect(text(started)).toContain("running in the background");

    let status: Record<string, unknown> = {};
    for (let i = 0; i < 30 && !status.finished; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      status = content(await mcpAs(admin.token).tool("get_import_status", { import_id: importId }));
    }
    expect(status).toMatchObject({ status: "done", finished: true, total_rows: 7, rows_imported: 3, rows_failed: 4, rows_waiting: 0 });
    const reasons = (status.failures as { row: number; reason: string }[]).map((f) => `${f.row}: ${f.reason}`);
    expect(reasons).toEqual([
      expect.stringMatching(/^4: order_date/),
      "5: no customer with that email",
      '6: no product named "Unicorn Food"',
      expect.stringMatching(/^7: quantity must be/),
    ]);
    const hist1 = content(await mcpAs(admin.token).tool("get_order", { order_ref: "HIST-1" }));
    expect(hist1.lines).toHaveLength(2);
  });

  it("is admin only, and refuses a bad header before queuing anything", async () => {
    const [asMember, badHeader] = await Promise.all([
      mcpAs(member.token).tool("bulk_import_orders", { csv: `${HEADER}\nX-1,2025-01-01,a@b.c,Rice,1` }),
      mcpAs(admin.token).tool("bulk_import_orders", { csv: "ref,date\nX-1,2025-01-01" }),
    ]);

    expect(text(asMember)).toContain("Forbidden (403)");
    expect(text(badHeader)).toContain("first line must be exactly");
  });

  it("shows each user only their own imports", async () => {
    const theirs = await mcpAs(member.token).tool("get_import_status");

    expect(text(theirs)).toContain("haven't started any imports");
  });
});

describe("the consumer on its own", () => {
  let admin: ConnectedUser;
  let other: ConnectedUser; // another company

  beforeAll(async () => {
    [admin, other] = await Promise.all([connectUser("Consumer Admin"), connectUser("Consumer Other")]);
    await Promise.all([seedCompany(admin.orgId), seedCompany(other.orgId)]);
  });
  afterAll(async () => {
    await deleteCompanies([admin.orgId, other.orgId]);
  });

  const orderCount = (orgId: string, ref: string) =>
    asOwner((query) => query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_ref = $2", [orgId, ref]))
      .then(([r]) => r?.n);

  it("a message delivered twice creates its orders once (at-least-once delivery)", async () => {
    const importId = await recordImport(admin.orgId, admin.userId, 2);
    const message: ImportMessage = {
      envelope: { orgId: admin.orgId, userId: admin.userId, requestId: "req-twice" },
      importId,
      rows: [row(1, "TWICE-1"), row(2, "TWICE-1", "Green Tea 100g", "5")],
    };
    const first = await deliver([message]);
    await deliver([message]);
    // And a crash after the order but before import_rows can't happen: both are one transaction.

    expect(first.explicitAcks).toHaveLength(1);
    expect(await orderCount(admin.orgId, "TWICE-1")).toBe(1);
    const [counts] = await asOwner((query) =>
      query<{ n: number; status: string }>(
        `SELECT (SELECT count(*)::int FROM import_rows WHERE org_id = $1 AND import_id = $2) AS n,
                (SELECT status FROM imports WHERE org_id = $1 AND import_id = $2) AS status`,
        [admin.orgId, importId],
      ),
    );
    expect(counts).toEqual({ n: 2, status: "done" });
  });

  it("stops if the starter was demoted, or removed, after queuing: refused with a reason, nothing written", async () => {
    const helper = await connectUser("Consumer Helper");
    await companyAdmin.addMember(admin.orgId, helper.userId, "admin");
    const demotedImport = await recordImport(admin.orgId, helper.userId, 1);
    await companyAdmin.setRole(admin.orgId, helper.userId, "member");
    await deliver([{ envelope: { orgId: admin.orgId, userId: helper.userId, requestId: "req-demoted" }, importId: demotedImport, rows: [row(1, "DEMOTED-1")] }]);

    const removedImport = await recordImport(admin.orgId, helper.userId, 1);
    await companyAdmin.remove(admin.orgId, helper.userId);
    await deliver([{ envelope: { orgId: admin.orgId, userId: helper.userId, requestId: "req-removed" }, importId: removedImport, rows: [row(1, "REMOVED-1")] }]);

    const statuses = await asOwner((query) =>
      query<{ import_id: string; status: string; refused_reason: string }>(
        "SELECT import_id, status, refused_reason FROM imports WHERE org_id = $1 AND import_id = ANY($2)",
        [admin.orgId, [demotedImport, removedImport]],
      ),
    );
    const byId = new Map(statuses.map((s) => [s.import_id, s]));
    expect(byId.get(demotedImport)).toMatchObject({ status: "refused", refused_reason: expect.stringContaining("only admins") });
    expect(byId.get(removedImport)).toMatchObject({ status: "refused", refused_reason: expect.stringContaining("no longer a member") });
    expect(await orderCount(admin.orgId, "DEMOTED-1")).toBe(0);
    expect(await orderCount(admin.orgId, "REMOVED-1")).toBe(0);
    await deleteCompanies([helper.orgId]);
  });

  it("a message naming another company's import writes nothing to either company", async () => {
    const othersImport = await recordImport(other.orgId, other.userId, 1);
    // Envelope says company A (with A's admin); the import ID is B's.
    const result = await deliver([{ envelope: { orgId: admin.orgId, userId: admin.userId, requestId: "req-cross" }, importId: othersImport, rows: [row(1, "CROSS-1")] }]);
    // Envelope says company B, but with A's user, who never started B's import.
    await deliver([{ envelope: { orgId: other.orgId, userId: admin.userId, requestId: "req-cross-2" }, importId: othersImport, rows: [row(1, "CROSS-2")] }]);

    expect(result.explicitAcks).toHaveLength(1); // acknowledged, not retried forever
    expect(await orderCount(admin.orgId, "CROSS-1")).toBe(0);
    expect(await orderCount(other.orgId, "CROSS-1")).toBe(0);
    expect(await orderCount(other.orgId, "CROSS-2")).toBe(0);
  });

  it("a malformed message is dropped, not retried", async () => {
    const batch = createMessageBatch(QUEUE, [{ id: "bad-1", timestamp: new Date(), attempts: 1, body: { importId: "nope" } }]);
    const ctx = createExecutionContext();
    await (worker.queue as ExportedHandlerQueueHandler<Env>)(batch as MessageBatch<unknown>, env, ctx);
    const result = await getQueueResult(batch, ctx);

    expect(result.explicitAcks).toEqual(["bad-1"]);
    expect(result.retryMessages).toEqual([]);
  });

  it("a database failure is retried later (and after the last retry the message goes to the dead-letter queue)", async () => {
    const importId = await recordImport(admin.orgId, admin.userId, 1);
    // Point the company at a database binding that doesn't exist: the router fails closed.
    await asOwner((query) =>
      query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_MISSING')", [admin.orgId]),
    );
    await env.CACHE.delete(`org:${admin.orgId}:placement`);
    const result = await deliver([{ envelope: { orgId: admin.orgId, userId: admin.userId, requestId: "req-retry" }, importId, rows: [row(1, "RETRY-1")] }], QUEUE, 2);
    await asOwner((query) => query("DELETE FROM tenants WHERE org_id = $1", [admin.orgId]));
    await env.CACHE.delete(`org:${admin.orgId}:placement`);

    expect(result.retryMessages).toHaveLength(1); // retried (after 10 s × attempts), not acknowledged
    expect(result.explicitAcks).toEqual([]);
  });

  it("dead-lettered rows are recorded as failed, so the import still finishes", async () => {
    const importId = await recordImport(admin.orgId, admin.userId, 2);
    await deliver([row(1, "OK-1")].map((r) => ({ envelope: { orgId: admin.orgId, userId: admin.userId, requestId: "r1" }, importId, rows: [r] })));
    await deliver(
      [{ envelope: { orgId: admin.orgId, userId: admin.userId, requestId: "r2" }, importId, rows: [row(2, "DLQ-1")] }],
      `${QUEUE}-dlq`,
    );
    const status = content(await mcpAs(admin.token).tool("get_import_status", { import_id: importId }));

    expect(status).toMatchObject({ status: "done", rows_imported: 1, rows_failed: 1 });
    expect((status.failures as { reason: string }[])[0]?.reason).toContain("couldn't be processed");
    expect(await orderCount(admin.orgId, "DLQ-1")).toBe(0);
  });
});
