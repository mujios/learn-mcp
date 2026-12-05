import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { QUESTION_NAMES } from "../src/sales/questions";
import { type JsonRpcResponse, mcpAs } from "./mcp-client";
import { type ConnectedUser, connectUser } from "./oauth";
import { deleteCompanies, ownerQuery, seedCompany } from "./sales-data";

type Row = Record<string, string | number | null>;
const rowsOf = (response: JsonRpcResponse) => (response.result?.structuredContent?.rows ?? []) as Row[];
const sum = (rows: Row[], key: string) => rows.reduce((total, row) => total + Number(row[key]), 0);

let seeded: ConnectedUser; // a company with the demo sales
let empty: ConnectedUser; // a company with no sales at all

beforeAll(async () => {
  [seeded, empty] = await Promise.all([connectUser("Seeded Sam"), connectUser("Empty Em")]);
  await seedCompany(seeded.orgId);
});

afterAll(async () => {
  await deleteCompanies([seeded.orgId, empty.orgId]);
});

describe("the tools", () => {
  it("lists every tool, and marks the reading tools read-only", async () => {
    const response = await mcpAs(seeded.token).call("tools/list", {});
    const tools = (response.result?.tools ?? []) as { name: string; annotations?: { readOnlyHint?: boolean } }[];

    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "confirm_report_size",
      "create_order",
      "delete_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_playbook",
      "get_company_settings",
      "get_current_user",
      "get_import_status",
      "get_my_plan",
      "get_order",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_audit_log",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_policy_documents",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "show_dashboard",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
      "view_draft",
    ]);
    for (const name of [
      "answer_business_question", "compare_designs", "describe_schema", "list_orders", "get_order",
      "get_sales_summary", "get_company_settings", "list_my_companies", "get_current_user",
      "search_sales_policy", "find_products", "list_policy_documents", "open_order_form",
      "get_company_playbook", "view_draft", "get_import_status",
      "get_report_status", "list_recent_events", "list_audit_log", "show_dashboard", "get_my_plan",
    ]) {
      expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint).toBe(true);
    }
  });
});

describe("describe_schema", () => {
  it("describes the five tables, with the company in every primary and foreign key", async () => {
    const response = await mcpAs(seeded.token).tool("describe_schema");
    const tables = response.result?.structuredContent?.tables as {
      table: string;
      rowsInYourCompany: number;
      constraints: { kind: string; definition: string }[];
    }[];

    expect(tables.map((t) => t.table)).toEqual(["categories", "products", "customers", "orders", "order_items"]);
    for (const table of tables) {
      const keys = table.constraints.filter((c) => c.kind === "primary key" || c.kind === "foreign key");
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) expect(key.definition).toMatch(/^(PRIMARY KEY|FOREIGN KEY) \(org_id, /);
    }
    expect(tables.find((t) => t.table === "orders")?.rowsInYourCompany).toBe(240);
  });

  it("counts only the caller's company", async () => {
    const response = await mcpAs(empty.token).tool("describe_schema");
    const tables = response.result?.structuredContent?.tables as { rowsInYourCompany: number }[];

    expect(tables.every((t) => t.rowsInYourCompany === 0)).toBe(true);
  });
});

describe("answer_business_question", () => {
  it.each(QUESTION_NAMES)("answers %s without an error", async (question) => {
    const response = await mcpAs(seeded.token).tool("answer_business_question", { question });

    expect(response.result?.isError).not.toBe(true);
    expect(response.result?.structuredContent?.question).toBe(question);
    expect(Array.isArray(response.result?.structuredContent?.rows)).toBe(true);
  });

  it("gives monthly revenue that adds up to the total of every order line", async () => {
    const months = rowsOf(await mcpAs(seeded.token).tool("answer_business_question", { question: "monthly_revenue" }));
    const [total] = await ownerQuery(
      "SELECT sum(quantity * unit_price)::float8 AS revenue FROM order_items WHERE org_id = $1",
      [seeded.orgId],
    );

    expect(months).toHaveLength(12);
    expect(sum(months, "revenue")).toBeCloseTo(Number(total?.revenue), 2);
  });

  it("honours the limit and sorts the best first", async () => {
    const rows = rowsOf(
      await mcpAs(seeded.token).tool("answer_business_question", { question: "top_products", limit: 3 }),
    );

    expect(rows).toHaveLength(3);
    expect(Number(rows[0]?.revenue)).toBeGreaterThanOrEqual(Number(rows[1]?.revenue));
  });

  it("narrows to a date range", async () => {
    const rows = rowsOf(
      await mcpAs(seeded.token).tool("answer_business_question", {
        question: "monthly_revenue",
        from: "2025-12-01",
        to: "2025-12-31",
      }),
    );

    expect(rows.map((row) => row.month)).toEqual(["2025-12"]);
  });

  it("refuses a range that ends before it starts, with a way to fix it", async () => {
    const response = await mcpAs(seeded.token).tool("answer_business_question", {
      question: "monthly_revenue",
      from: "2026-06-01",
      to: "2026-01-01",
    });

    expect(response.result?.isError).toBe(true);
    expect(response.result?.content?.[0]?.text).toContain("Swap them");
  });

  it("rejects a question that isn't on the list (the model can't send SQL)", async () => {
    const response = await mcpAs(seeded.token).tool("answer_business_question", {
      question: "SELECT * FROM customers",
    });

    expect(response.error !== undefined || response.result?.isError === true).toBe(true);
  });
});

describe("tenant isolation", () => {
  it("never shows one company's sales to another, for every question", async () => {
    const responses = await Promise.all(
      QUESTION_NAMES.map((question) => mcpAs(empty.token).tool("answer_business_question", { question })),
    );
    // slow_movers lists the company's own catalog, which is empty here.
    responses.forEach((response, i) => expect(rowsOf(response), QUESTION_NAMES[i]).toEqual([]));
  });

  it("ignores a company ID smuggled into the arguments", async () => {
    const response = await mcpAs(empty.token).tool("answer_business_question", {
      question: "best_customers",
      org_id: seeded.orgId,
      orgId: seeded.orgId,
    });

    expect(rowsOf(response)).toEqual([]);
  });

  it("can't link a row to another company's row: the foreign keys include org_id", async () => {
    // The seeded company has order 1; the empty company does not.
    const attempt = ownerQuery(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 1, 99, 1, 1, 1)",
      [empty.orgId],
    );

    await expect(attempt).rejects.toThrow(/foreign key/);
  });
});

describe("constraints", () => {
  it("refuses a quantity of zero and an email that isn't lower-case", async () => {
    await expect(
      ownerQuery(
        "UPDATE order_items SET quantity = 0 WHERE org_id = $1 AND order_id = 1 AND line_no = 1",
        [seeded.orgId],
      ),
    ).rejects.toThrow(/check constraint/);
    await expect(
      ownerQuery("UPDATE customers SET email = upper(email) WHERE org_id = $1", [seeded.orgId]),
    ).rejects.toThrow(/check constraint/);
  });
});

describe("compare_designs", () => {
  it("shows the customer with two cities in the spreadsheet, and one in the tables", async () => {
    const result = (await mcpAs(seeded.token).tool("compare_designs", { comparison: "customer_cities" })).result
      ?.structuredContent as { flat: Row[]; normalized: Row[] };

    const flat = result.flat.find((row) => row.customer === "Karachi Foods");
    const normalized = result.normalized.find((row) => row.customer === "Karachi Foods");
    expect(flat?.cities).toBe("Hyderabad, Karachi");
    expect(normalized?.city).toBe("Karachi");
  });

  it("shows the spreadsheet total coming out too low because of multi-value cells", async () => {
    const result = (await mcpAs(seeded.token).tool("compare_designs", { comparison: "total_revenue" })).result
      ?.structuredContent as { flat: Row[]; normalized: Row[] };

    expect(Number(result.flat[0]?.rows_skipped_with_several_values)).toBeGreaterThan(0);
    expect(Number(result.flat[0]?.revenue_from_readable_rows)).toBeLessThan(Number(result.normalized[0]?.revenue));
  });

  it("compares only the caller's company", async () => {
    const result = (await mcpAs(empty.token).tool("compare_designs", { comparison: "product_prices" })).result
      ?.structuredContent as { flat: Row[]; normalized: Row[] };

    expect(result.flat).toEqual([]);
    expect(result.normalized).toEqual([]);
  });
});
