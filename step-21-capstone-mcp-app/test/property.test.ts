/**
 * Step 21: the property product, end to end through the MCP tools. One
 * company with the demo portfolio (two Lahore properties, 12 units, 10
 * leases, six months of rent) and a member of its staff. Each describe block
 * is one acceptance test from CLIENT.md.
 *
 * The demo's facts the tests lean on (db/migrations/003_demo_portfolio.sql):
 *   A-104 and Shop 4 are vacant
 *   Sana Tariq (A-103, 115,000) hasn't paid the last two months
 *   Mahnoor Shah (B-204, 160,000) paid half of last month
 *   four tickets: two open, one in progress (urgent), one resolved
 */
import { createExecutionContext, createMessageBatch, env, getQueueResult, introspectWorkflowInstance } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import type { ImportMessage } from "../src/imports/consumer";
import { type ReminderParams, newReminderRunId } from "../src/reminders/workflow";
import { type JsonRpcResponse, mcpAs } from "./mcp-client";
import { type ConnectedUser, companyAdmin, connectUser, reconnect } from "./oauth";
import { asOwner, deleteCompanies, ownerQuery, seedCompany, setPlan } from "./property-data";

const text = (r: JsonRpcResponse) => r.result?.content?.[0]?.text ?? r.error?.message ?? "";
const content = (r: JsonRpcResponse) => (r.result?.structuredContent ?? {}) as Record<string, unknown>;
const monthsAgo = (n: number) => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, 1)).toISOString().slice(0, 7);
};

let admin: ConnectedUser;
let staff: ConnectedUser; // a member: the office staff

/** The open invoice of a tenant for a month (YYYY-MM), from the database. */
async function invoiceOf(tenant: string, month: string): Promise<{ id: number; balance: number }> {
  const [row] = await ownerQuery(
    `SELECT i.invoice_id::int AS id,
            (i.amount - coalesce((SELECT sum(p.amount) FROM payments p WHERE p.org_id = i.org_id AND p.invoice_id = i.invoice_id), 0))::float8 AS balance
     FROM rent_invoices i JOIN leases l USING (org_id, lease_id) JOIN renters r USING (org_id, renter_id)
     WHERE i.org_id = $1 AND r.full_name = $2 AND i.period = $3::date`,
    [admin.orgId, tenant, `${month}-01`],
  );
  if (row === undefined) throw new Error(`No ${month} invoice for ${tenant}`);
  return { id: Number(row.id), balance: Number(row.balance) };
}

beforeAll(async () => {
  admin = await connectUser("Lettings Admin");
  const person = await connectUser("Lettings Staff");
  await seedCompany(admin.orgId);
  // Agency: these tests do more than Starter allows; limits are billing.test.ts's job.
  await setPlan(admin.orgId, "business");
  await companyAdmin.addMember(admin.orgId, person.userId, "member");
  staff = await reconnect(person, admin.orgId);
});

afterAll(async () => {
  await deleteCompanies([admin.orgId, staff.orgId]);
});

describe("the portfolio", () => {
  it("lists properties with how many units are let", async () => {
    const r = await mcpAs(staff.token).tool("list_properties");
    expect(content(r).properties).toEqual([
      expect.objectContaining({ name: "Gulberg Heights", units: 8, occupied: 7 }),
      expect.objectContaining({ name: "Mall Road Plaza", units: 4, occupied: 3 }),
    ]);
  });

  it("finds the vacant units, with their asking rent", async () => {
    const r = await mcpAs(staff.token).tool("list_units", { vacant_only: true });
    const units = content(r).units as { label: string; asking_rent: number; tenant: string | null }[];
    expect(units.map((u) => u.label).sort()).toEqual(["A-104", "Shop 4"]);
    expect(units.every((u) => u.tenant === null)).toBe(true);
  });

  it("finds tenants by part of a name, and treats % and _ as plain characters", async () => {
    const found = content(await mcpAs(staff.token).tool("list_tenants", { search: "tariq" })).tenants as { full_name: string }[];
    const wildcard = content(await mcpAs(staff.token).tool("list_tenants", { search: "%" })).tenants as unknown[];
    expect(found.map((t) => t.full_name)).toEqual(["Sana Tariq"]);
    expect(wildcard).toEqual([]);
  });

  it("only managers add properties and units, and names stay unique", async () => {
    const byStaff = await mcpAs(staff.token).tool("add_property", { name: "DHA Villas", address: "Phase 6", city: "Lahore", kind: "residential" });
    const added = await mcpAs(admin.token).tool("add_property", { name: "DHA Villas", address: "Phase 6", city: "Lahore", kind: "residential" });
    const again = await mcpAs(admin.token).tool("add_property", { name: "DHA Villas", address: "Phase 6", city: "Lahore", kind: "residential" });
    const unit = await mcpAs(admin.token).tool("add_unit", { property: "DHA Villas", label: "V-1", bedrooms: 5, asking_rent: 300000 });

    expect(text(byStaff)).toMatch(/^Forbidden \(403\)/);
    expect(added.result?.isError).not.toBe(true);
    expect(text(again)).toMatch(/already has a property called DHA Villas/);
    expect(unit.result?.isError).not.toBe(true);
  });
});

describe("leases: one active lease per unit", () => {
  it("lets a vacant unit to a new tenant, and refuses a second lease on it", async () => {
    const tenant = await mcpAs(admin.token).tool("add_tenant", { full_name: "Ali Raza", email: "ali.raza@example.pk", phone: "+92 300 1234567" });
    const lease = await mcpAs(admin.token).tool("create_lease", {
      unit: "A-104",
      tenant: "Ali Raza",
      start_date: new Date().toISOString().slice(0, 10),
      monthly_rent: 115000,
      deposit: 230000,
    });
    const second = await mcpAs(admin.token).tool("create_lease", {
      unit: "A-104",
      tenant: "Sana Tariq",
      start_date: new Date().toISOString().slice(0, 10),
      monthly_rent: 100000,
    });

    expect(tenant.result?.isError).not.toBe(true);
    expect(content(lease).lease_id).toEqual(expect.any(Number));
    expect(text(second)).toMatch(/already let to Ali Raza/);
  });

  it("the database enforces it too, whatever the code does", async () => {
    const insertSecond = asOwner((q) =>
      q(
        `INSERT INTO leases (org_id, unit_id, renter_id, start_date, monthly_rent, deposit, due_day, created_by)
         SELECT l.org_id, l.unit_id, l.renter_id, current_date, 1, 0, 5, 'test' FROM leases l
         WHERE l.org_id = $1 AND l.status = 'active' LIMIT 1`,
        [admin.orgId],
      ),
    );
    await expect(insertSecond).rejects.toThrow(/duplicate key|unique/i);
  });

  it("shows a lease card with the balance and open invoices, and only managers can end it", async () => {
    const card = content(await mcpAs(staff.token).tool("get_lease", { unit: "A-103" }));
    expect(card).toMatchObject({ tenant: "Sana Tariq", status: "active", balance: expect.any(Number) });
    expect(card.balance as number).toBeGreaterThanOrEqual(230000); // two unpaid months at least
    expect((card.open_invoices as unknown[]).length).toBeGreaterThanOrEqual(2);

    const lease = card.lease_id as number;
    const byStaff = await mcpAs(staff.token).tool("end_lease", { lease_id: lease });
    expect(text(byStaff)).toMatch(/^Forbidden \(403\)/);
  });

  it("ending a lease (confirmed) leaves the unit vacant and keeps what's owed", async () => {
    const card = content(await mcpAs(admin.token).tool("get_lease", { unit: "Shop 3" }));
    const ended = await mcpAs(admin.token).tool("end_lease", { lease_id: card.lease_id as number, reason: "moved out" });
    const vacant = content(await mcpAs(admin.token).tool("list_units", { vacant_only: true })).units as { label: string }[];

    expect(text(ended)).toContain("ended");
    expect(vacant.map((u) => u.label)).toContain("Shop 3");
  });
});

describe("rent: the roll, payments and arrears", () => {
  it("last month's rent roll shows Sana overdue and Mahnoor part paid, overdue first", async () => {
    const roll = content(await mcpAs(staff.token).tool("rent_roll", { month: monthsAgo(1) }));
    const rows = roll.rows as { tenant: string; status: string; balance: number }[];

    expect(rows.find((r) => r.tenant === "Sana Tariq")).toMatchObject({ status: "overdue", balance: 115000 });
    expect(rows.find((r) => r.tenant === "Mahnoor Shah")).toMatchObject({ status: "overdue", balance: 80000 });
    expect(rows.filter((r) => r.status === "paid").length).toBeGreaterThanOrEqual(7);
    expect(rows[0]?.status).toBe("overdue");
  });

  it("records a payment, refuses more than the balance, and a bank reference only once", async () => {
    const invoice = await invoiceOf("Sana Tariq", monthsAgo(0)); // this month: unpaid
    const tooMuch = await mcpAs(staff.token).tool("record_payment", { invoice_id: invoice.id, amount: invoice.balance + 1, method: "bank" });
    const part = await mcpAs(staff.token).tool("record_payment", { invoice_id: invoice.id, amount: 15000, method: "bank", reference: "HBL-778812" });
    const twice = await mcpAs(staff.token).tool("record_payment", { invoice_id: invoice.id, amount: 15000, method: "bank", reference: "HBL-778812" });

    expect(text(tooMuch)).toMatch(/more than invoice/);
    expect(content(part)).toMatchObject({ invoice_id: invoice.id, balance: invoice.balance - 15000 });
    expect(text(twice)).toMatch(/already recorded/);
    expect((await invoiceOf("Sana Tariq", monthsAgo(0))).balance).toBe(invoice.balance - 15000);
  });

  it("issuing a month twice is safe: the second run issues nothing new", async () => {
    const month = monthsAgo(-3);
    const first = content(await mcpAs(admin.token).tool("issue_rent_invoices", { month }));
    const second = content(await mcpAs(admin.token).tool("issue_rent_invoices", { month }));

    expect(first.issued).toBeGreaterThan(0);
    expect(second).toMatchObject({ issued: 0, already_issued: first.issued, reminder_runs: 0 });
  });

  it("voids only an invoice without payments", async () => {
    const paid = await invoiceOf("Ayesha Khan", monthsAgo(2));
    const r = await mcpAs(admin.token).tool("void_invoice", { invoice_id: paid.id, reason: "test" });
    expect(text(r)).toMatch(/has payments/);
  });
});

describe("bank statement imports (Queues): matched, or reported, never guessed", () => {
  it("matches by INV-number and by name with the exact balance; reports the rest; records a reference once", async () => {
    const sana = await invoiceOf("Sana Tariq", monthsAgo(1));
    const mahnoor = await invoiceOf("Mahnoor Shah", monthsAgo(1));
    const importId = `imp_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    await asOwner((q) =>
      q("INSERT INTO imports (org_id, import_id, started_by, total_rows, plan_at_start) VALUES ($1, $2, $3, 5, 'business')", [admin.orgId, importId, admin.userId]),
    );
    const today = new Date().toISOString().slice(0, 10);
    const message: ImportMessage = {
      envelope: { orgId: admin.orgId, userId: admin.userId, requestId: "test" },
      importId,
      rows: [
        { row_no: 1, date: today, amount: String(sana.balance), reference: "MEEZAN-1001", description: `Rent INV-${sana.id}` },
        { row_no: 2, date: today, amount: String(sana.balance), reference: "MEEZAN-1001", description: `Rent INV-${sana.id}` },
        { row_no: 3, date: today, amount: String(mahnoor.balance), reference: "MEEZAN-1002", description: "MAHNOOR SHAH B-204 balance" },
        { row_no: 4, date: today, amount: "5000", reference: "MEEZAN-1003", description: "Rent INV-99999999" },
        { row_no: 5, date: today, amount: "777", reference: "MEEZAN-1004", description: "Unknown sender" },
      ],
    };
    const batch = createMessageBatch<ImportMessage>("learn-mcp-step-21-bank-imports", [{ id: "m1", timestamp: new Date(), attempts: 1, body: message }]);
    const ctx = createExecutionContext();
    await (worker.queue as ExportedHandlerQueueHandler<Env>)(batch as MessageBatch<unknown>, env, ctx);
    await getQueueResult(batch, ctx);

    const status = content(await mcpAs(admin.token).tool("get_import_status", { import_id: importId }));
    expect(status).toMatchObject({ matched: 2, duplicate: 1, unmatched: 2, failed: 0 });
    expect((await invoiceOf("Sana Tariq", monthsAgo(1))).balance).toBe(0);
    expect((await invoiceOf("Mahnoor Shah", monthsAgo(1))).balance).toBe(0);
    expect(await ownerQuery("SELECT count(*)::int AS n FROM payments WHERE org_id = $1 AND reference LIKE 'MEEZAN-%'", [admin.orgId])).toEqual([{ n: 2 }]);

    // Delivered again (queues deliver at least once): nothing is recorded twice.
    const again = createMessageBatch<ImportMessage>("learn-mcp-step-21-bank-imports", [{ id: "m2", timestamp: new Date(), attempts: 2, body: message }]);
    const ctx2 = createExecutionContext();
    await (worker.queue as ExportedHandlerQueueHandler<Env>)(again as MessageBatch<unknown>, env, ctx2);
    await getQueueResult(again, ctx2);
    expect(await ownerQuery("SELECT count(*)::int AS n FROM payments WHERE org_id = $1 AND reference LIKE 'MEEZAN-%'", [admin.orgId])).toEqual([{ n: 2 }]);
  });

  it.each([
    ["removed", (userId: string) => companyAdmin.remove(admin.orgId, userId), /no longer a member/],
    ["demoted to staff", (userId: string) => companyAdmin.setRole(admin.orgId, userId, "member"), /now a member, and only managers may import/],
  ] as const)("a manager %s after queuing: the import is refused with the reason, nothing recorded", async (_label, change, reason) => {
    const person = await connectUser(`Import manager ${_label}`);
    await companyAdmin.addMember(admin.orgId, person.userId, "admin");
    const invoice = await invoiceOf("Hina Malik", monthsAgo(0));
    const importId = `imp_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    const reference = `STALE-${importId.slice(4, 12)}`;
    await asOwner((q) =>
      q("INSERT INTO imports (org_id, import_id, started_by, total_rows, plan_at_start) VALUES ($1, $2, $3, 1, 'business')", [admin.orgId, importId, person.userId]),
    );
    // Queued while they were a manager; the change lands before the consumer runs.
    await change(person.userId);
    const message: ImportMessage = {
      envelope: { orgId: admin.orgId, userId: person.userId, requestId: "test" },
      importId,
      rows: [{ row_no: 1, date: new Date().toISOString().slice(0, 10), amount: String(invoice.balance), reference, description: `Rent INV-${invoice.id}` }],
    };
    const batch = createMessageBatch<ImportMessage>("learn-mcp-step-21-bank-imports", [{ id: "m1", timestamp: new Date(), attempts: 1, body: message }]);
    const ctx = createExecutionContext();
    await (worker.queue as ExportedHandlerQueueHandler<Env>)(batch as MessageBatch<unknown>, env, ctx);
    await getQueueResult(batch, ctx);

    const [row] = await ownerQuery("SELECT status, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2", [admin.orgId, importId]);
    expect(row).toMatchObject({ status: "refused" });
    expect(String(row?.refused_reason)).toMatch(reason);
    expect(await ownerQuery("SELECT 1 FROM payments WHERE org_id = $1 AND reference = $2", [admin.orgId, reference])).toEqual([]);
    await deleteCompanies([person.orgId]);
  });

  it("checks the CSV before anything is queued", async () => {
    const r = await mcpAs(admin.token).tool("import_bank_statement", { csv: "when,how much\n2026-12-01,5" });
    expect(r.result?.isError).toBe(true);
    expect(text(r)).toMatch(/Nothing was imported/);
  });
});

describe("rent reminders (Workflows): durable, stop when paid", () => {
  /** Starts a reminder run for an invoice the way issue_rent_invoices does, with the waits shortened. */
  async function startRun(
    invoiceId: number,
    modify: (m: Parameters<Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>["modify"]>[0]>[0]) => Promise<void>,
    starter: string = admin.userId,
  ) {
    const runId = newReminderRunId();
    await asOwner((q) =>
      q("INSERT INTO rent_reminders (org_id, invoice_id, run_id, started_by, plan_at_start) VALUES ($1, $2, $3, $4, 'business')", [admin.orgId, invoiceId, runId, starter]),
    );
    const instance = await introspectWorkflowInstance(env.RENT_REMINDERS, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
      await modify(m);
    });
    const params: ReminderParams = { envelope: { orgId: admin.orgId, userId: starter, requestId: "test" }, runId, invoiceId };
    await env.RENT_REMINDERS.create({ id: runId, params });
    return { runId, instance };
  }

  /** An unpaid invoice long overdue (`yearsAgo` keeps each test's month apart). */
  async function overdueInvoice(yearsAgo: number): Promise<number> {
    const [row] = await asOwner((q) =>
      q<{ id: number }>(
        `INSERT INTO rent_invoices (org_id, lease_id, period, amount, due_date)
         SELECT org_id, lease_id, date_trunc('month', current_date - make_interval(years => $2))::date, 1000,
                date_trunc('month', current_date - make_interval(years => $2))::date + 4
         FROM leases WHERE org_id = $1 AND status = 'active' ORDER BY lease_id LIMIT 1
         RETURNING invoice_id::int AS id`,
        [admin.orgId, yearsAgo],
      ),
    );
    return Number(row?.id);
  }

  /**
   * Starts a run as a second manager, lets it record reminder 1 and wait,
   * then `change`s that manager's membership and wakes the run. The check
   * before reminder 2 must see the change and stop: authority is read at run
   * time, not taken from when the run began.
   */
  async function changedMidRun(yearsAgo: number, change: (userId: string) => Promise<void>) {
    const person = await connectUser(`Reminder manager ${yearsAgo}`);
    await companyAdmin.addMember(admin.orgId, person.userId, "admin");
    const invoiceId = await overdueInvoice(yearsAgo);
    const { runId, instance } = await startRun(invoiceId, async () => undefined, person.userId);
    try {
      let sent = 0;
      for (let i = 0; i < 40 && sent < 1; i++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        const [row] = await ownerQuery("SELECT reminders_sent FROM rent_reminders WHERE org_id = $1 AND run_id = $2", [admin.orgId, runId]);
        sent = Number(row?.reminders_sent ?? 0);
      }
      expect(sent).toBe(1); // mid-run: one reminder recorded, waiting for the next
      await change(person.userId);
      // Wake it early, exactly as record_payment would (the invoice stays unpaid).
      await (await env.RENT_REMINDERS.get(runId)).sendEvent({ type: "payment", payload: { invoiceId, requestId: "test" } });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "stopped" });
    } finally {
      await instance.dispose();
      await deleteCompanies([person.orgId]);
    }
    const [row] = await ownerQuery("SELECT status, reminders_sent, reason FROM rent_reminders WHERE org_id = $1 AND run_id = $2", [admin.orgId, runId]);
    expect(row).toMatchObject({ status: "stopped", reminders_sent: 1 });
    return String(row?.reason);
  }

  it("a manager removed partway through a run: the next reminder doesn't happen", async () => {
    const reason = await changedMidRun(4, (userId) => companyAdmin.remove(admin.orgId, userId));
    expect(reason).toMatch(/no longer a member/);
  });

  it("a manager demoted to staff partway through a run: the next reminder doesn't happen", async () => {
    const reason = await changedMidRun(5, (userId) => companyAdmin.setRole(admin.orgId, userId, "member"));
    expect(reason).toMatch(/now a member, and only managers may run reminders/);
  });

  it("an unpaid overdue invoice gets every reminder, one rent.overdue event, then 'finished'", async () => {
    // An invoice three years overdue, so every reminder is due at once.
    const [row] = await asOwner((q) =>
      q<{ id: number }>(
        `INSERT INTO rent_invoices (org_id, lease_id, period, amount, due_date)
         SELECT org_id, lease_id, date_trunc('month', current_date - interval '3 years')::date, 1000, date_trunc('month', current_date - interval '3 years')::date + 4
         FROM leases WHERE org_id = $1 AND status = 'active' ORDER BY lease_id LIMIT 1
         RETURNING invoice_id::int AS id`,
        [admin.orgId],
      ),
    );
    const invoiceId = Number(row?.id);
    const { runId, instance } = await startRun(invoiceId, async (m) => {
      await m.forceEventTimeout({ name: "wait after reminder 1" });
      await m.forceEventTimeout({ name: "wait after reminder 2" });
    });
    try {
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "finished" });
    } finally {
      await instance.dispose();
    }
    const status = content(await mcpAs(staff.token).tool("get_reminder_status", { invoice_id: invoiceId }));
    expect(status).toMatchObject({ run_id: runId, status: "finished", reminders_sent: 3 });

    // The event goes through the events queue; give it a moment, then it's there exactly once.
    let events: unknown[] = [];
    for (let i = 0; i < 20 && events.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      events = await ownerQuery("SELECT event_id FROM events WHERE org_id = $1 AND event_id = $2", [admin.orgId, `rent.overdue:${invoiceId}`]);
    }
    expect(events).toHaveLength(1);
  });

  it("a paid invoice ends the run as 'paid' without a reminder", async () => {
    const paid = await invoiceOf("Bilal Ahmed", monthsAgo(3));
    const { instance } = await startRun(paid.id, async () => undefined);
    try {
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "paid" });
    } finally {
      await instance.dispose();
    }
    expect(content(await mcpAs(staff.token).tool("get_reminder_status", { invoice_id: paid.id }))).toMatchObject({ status: "paid", reminders_sent: 0 });
  });

  it("refuses a run whose tenant envelope names another user", async () => {
    const invoice = await invoiceOf("Hina Malik", monthsAgo(4));
    const runId = newReminderRunId();
    await asOwner((q) =>
      q("INSERT INTO rent_reminders (org_id, invoice_id, run_id, started_by, plan_at_start) VALUES ($1, $2, $3, $4, 'business')", [admin.orgId, invoice.id, runId, admin.userId]),
    );
    const instance = await introspectWorkflowInstance(env.RENT_REMINDERS, runId);
    try {
      await instance.modify(async (m) => {
        await m.disableRetryDelays();
      });
      const params: ReminderParams = { envelope: { orgId: admin.orgId, userId: staff.userId, requestId: "test" }, runId, invoiceId: invoice.id };
      await env.RENT_REMINDERS.create({ id: runId, params });
      await instance.waitForStatus("errored");
    } finally {
      await instance.dispose();
    }
    expect(await ownerQuery("SELECT reminders_sent FROM rent_reminders WHERE org_id = $1 AND run_id = $2", [admin.orgId, runId])).toEqual([{ reminders_sent: 0 }]);
  });
});

describe("maintenance tickets", () => {
  it("lists open work urgent first, with descriptions marked as untrusted", async () => {
    const r = await mcpAs(staff.token).tool("list_tickets");
    const tickets = content(r).tickets as { title: string; priority: string; status: string }[];

    expect(tickets[0]).toMatchObject({ title: "AC not cooling", priority: "urgent" });
    expect(tickets.map((t) => t.status)).not.toContain("closed");
    expect(content(r).untrusted_fields).toEqual(["title", "description", "resolution_note"]);
  });

  it("without the details, open_ticket returns the form with the company's units", async () => {
    const r = await mcpAs(staff.token).tool("open_ticket", { unit: "B-203" });
    const form = content(r);

    expect(form.form).toBe(true);
    expect(form.prefill).toMatchObject({ unit: "B-203" });
    expect((form.units as unknown[]).length).toBeGreaterThanOrEqual(12);
  });

  it("staff open a ticket and move it on; resolving needs a note", async () => {
    const opened = content(await mcpAs(staff.token).tool("open_ticket", { unit: "B-203", title: "Geyser not heating", description: "No hot water since last night.", priority: "urgent" }));
    const id = opened.ticket_id as number;
    const noNote = await mcpAs(staff.token).tool("update_ticket", { ticket_id: id, status: "resolved" });
    const resolved = await mcpAs(staff.token).tool("update_ticket", { ticket_id: id, status: "resolved", resolution_note: "Thermostat replaced." });

    expect(opened).toMatchObject({ form: false, priority: "urgent" });
    expect(text(noNote)).toMatch(/needs a resolution_note/);
    expect(resolved.result?.isError).not.toBe(true);
    expect(content(await mcpAs(staff.token).tool("get_ticket", { ticket_id: id }))).toMatchObject({ status: "resolved", resolution_note: "Thermostat replaced." });
  });

  it("an ambiguous or unknown unit is refused, not guessed", async () => {
    const unknown = await mcpAs(staff.token).tool("open_ticket", { unit: "Z-999", title: "Leak", description: "Water" });
    expect(text(unknown)).toMatch(/No unit Z-999/);
  });
});

describe("the dashboard (generative UI)", () => {
  it("fills the panels the model picked, in its order, with this company's numbers", async () => {
    const r = await mcpAs(staff.token).tool("portfolio_dashboard", { panels: ["kpis", "arrears", "vacant_units", "occupancy_by_property"], title: "How are we doing?" });
    const d = content(r);
    const panels = d.panels as { id: string; kind: string; items?: { label: string; value: number }[]; rows?: Record<string, unknown>[] }[];

    expect(d).toMatchObject({ title: "How are we doing?", currency: "PKR" });
    expect(panels.map((p) => p.id)).toEqual(["kpis", "arrears", "vacant_units", "occupancy_by_property"]);
    expect(panels[0]?.items?.map((k) => k.label)).toEqual(["Occupancy", "Collected this month", "Overdue rent", "Open tickets"]);
    expect(panels[1]?.kind).toBe("table");
    expect(panels[3]?.rows?.map((row) => row.label)).toEqual(expect.arrayContaining(["Gulberg Heights", "Mall Road Plaza"]));
    // The text answer carries the numbers too, for hosts without screens.
    expect(text(r)).toContain("Key numbers");
  });

  it("refuses an unknown panel name", async () => {
    const r = await mcpAs(staff.token).tool("portfolio_dashboard", { panels: ["sales_by_region"] });
    expect(r.error?.code === -32602 || r.result?.isError === true).toBe(true);
  });
});
