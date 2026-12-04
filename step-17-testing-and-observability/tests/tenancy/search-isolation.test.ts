/**
 * Search by meaning across companies. Three companies:
 *   A and C on the SHARED tier: one database, one policy_passages table,
 *     kept apart only by the WHERE in the SQL and row-level security
 *   B on the ENTERPRISE tier: its own dedicated database
 * C and B each hold a passage that is the nearest possible match for the
 * question A asks (the same words). A must abstain: it may never get another
 * company's passage, however close it is.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testEmbedder } from "../../src/search/embedder";
import { embedProducts, loadPolicies } from "../../src/search/load";
import { type JsonRpcResponse, mcpAs } from "../../test/mcp-client";
import { type ConnectedUser, connectUser } from "../../test/oauth";
import { asCompany, asOwner, deleteCompanies, seedCompany, setTier } from "../../test/sales-data";

const DEDICATED = "HYPERDRIVE_ENTERPRISE_1" as const;
const QUESTION = "What is the falcon pricing rule for the zebra warehouse?";
const SECRET = (company: string) => `1. Falcon pricing for the zebra warehouse: ${company} gives 42% off.`;
const content = (response: JsonRpcResponse) => response.result?.structuredContent ?? {};
type Passage = { content: string };

let a: ConnectedUser;
let b: ConnectedUser;
let c: ConnectedUser;

beforeAll(async () => {
  [a, b, c] = await Promise.all([connectUser("Search A"), connectUser("Search B"), connectUser("Search C")]);
  await setTier(b.orgId, DEDICATED);
  await Promise.all([seedCompany(a.orgId), seedCompany(c.orgId), seedCompany(b.orgId, DEDICATED)]);
  const embedder = testEmbedder();
  const load = (orgId: string, text: string) => (query: Parameters<Parameters<typeof asOwner>[0]>[0]) =>
    loadPolicies(query, { orgId, sources: [{ documentId: "pricing", text }], embedder, updatedBy: "test" });
  await asOwner(load(a.orgId, "1. Returns are accepted within 14 days."));
  await asOwner(async (query) => {
    await load(c.orgId, SECRET("MARKER-C"))(query);
    // A product only C has, described in A's search words.
    await query(
      `INSERT INTO products (org_id, product_id, category_id, name, list_price, sku, description)
       VALUES ($1, 9001, 1, 'Marker C Falcon Crate', 1, 'MRK-FAL-1', 'Falcon crate for the zebra warehouse')`,
      [c.orgId],
    );
    await embedProducts(query, c.orgId, embedder);
  });
  await asOwner(load(b.orgId, SECRET("MARKER-B")), DEDICATED);
  await asOwner((query) => embedProducts(query, a.orgId, embedder));
});

afterAll(async () => {
  await deleteCompanies([a.orgId, b.orgId, c.orgId]);
});

describe("search by meaning keeps each company to its own passages", () => {
  it("the question really is the nearest match for C's and B's passages (so the test can fail)", async () => {
    const [asC, asB] = await Promise.all([
      mcpAs(c.token).tool("search_sales_policy", { question: QUESTION }),
      mcpAs(b.token).tool("search_sales_policy", { question: QUESTION }),
    ]);

    expect((content(asC).passages as Passage[])[0]?.content).toContain("MARKER-C");
    expect((content(asB).passages as Passage[])[0]?.content).toContain("MARKER-B");
  });

  it("A, in the same shared table as C, abstains instead of getting C's (or B's) passage", async () => {
    const response = await mcpAs(a.token).tool("search_sales_policy", { question: QUESTION });

    expect(content(response).abstained).toBe(true);
    expect(JSON.stringify(response)).not.toMatch(/MARKER-[BC]/);
  });

  it("a product only C has never comes back for A, by meaning or by its code", async () => {
    const [byMeaning, byCode] = await Promise.all([
      mcpAs(a.token).tool("find_products", { query: "falcon crate for the zebra warehouse" }),
      mcpAs(a.token).tool("find_products", { query: "MRK-FAL-1" }),
    ]);

    expect(JSON.stringify(byMeaning)).not.toContain("Marker C");
    expect(JSON.stringify(byCode)).not.toContain("Marker C");
  });

  it("under RLS, a passage query with no WHERE at all still sees only A's rows", async () => {
    const rows = await asCompany(a.orgId, (query) =>
      query<{ org_id: string; content: string }>("SELECT org_id, content FROM policy_passages"),
    );

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.org_id === a.orgId)).toBe(true);
  });

  it("A can't plant a passage under C's company, even through its own transaction (WITH CHECK)", async () => {
    const attempt = asCompany(
      a.orgId,
      (query) =>
        query(
          `INSERT INTO policy_documents (org_id, document_id, title, embedding_model, passage_count, updated_by)
           VALUES ($1, 'planted', 'Planted', 'x', 1, 'a')`,
          [c.orgId],
        ),
      false,
    );

    await expect(attempt).rejects.toThrow(/row-level security/);
  });

  it("A replacing its own 'pricing' document leaves C's 'pricing' untouched", async () => {
    await mcpAs(a.token).tool("add_policy_document", {
      document_id: "pricing",
      title: "Pricing",
      text: "1. Prices are set by head office.",
    });
    const [cPricing] = await asOwner((query) =>
      query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1 AND content LIKE '%MARKER-C%'", [
        c.orgId,
      ]),
    );

    expect(cPricing?.n).toBe(1);
  });
});
