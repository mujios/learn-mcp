/**
 * Search by meaning: splitting, embedding, and the three search tools over
 * MCP. The Worker runs with the test embedder (vitest.config.ts), so these
 * tests need no network and give the same vectors every run.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EMBEDDING_DIMENSIONS,
  TEST_MODEL,
  checkVectors,
  testEmbedder,
  workersAiEmbedder,
} from "../src/search/embedder";
import { embedProducts, loadPolicies } from "../src/search/load";
import { DOCUMENT_LIMITS, documentProblem, splitIntoPassages } from "../src/search/passages";
import { codesIn } from "../src/search/products";
import { type JsonRpcResponse, mcpAs } from "./mcp-client";
import { type ConnectedUser, companyAdmin, connectUser, reconnect } from "./oauth";
import { asOwner, deleteCompanies, seedCompany } from "./sales-data";

const content = (response: JsonRpcResponse) => response.result?.structuredContent ?? {};
const text = (response: JsonRpcResponse) => response.result?.content?.[0]?.text ?? "";
type Passage = { document_id: string; title: string; line: number; content: string; similarity: number };

const DISCOUNTS = `# Discount rules

1. A new customer may receive at most 10% off the list price.
2. A repeat customer may receive up to 15% off the list price.
3. Discounts never apply to Dairy products.
`;

describe("splitting a document into passages", () => {
  it("makes one passage per numbered rule, citing the line it starts on, with the heading as title", () => {
    const split = splitIntoPassages(DISCOUNTS, "fallback");

    expect(split.title).toBe("Discount rules");
    expect(split.passages).toEqual([
      { line: 3, content: "1. A new customer may receive at most 10% off the list price." },
      { line: 4, content: "2. A repeat customer may receive up to 15% off the list price." },
      { line: 5, content: "3. Discounts never apply to Dairy products." },
    ]);
  });

  it("keeps a rule's continuation lines with it, and splits paragraphs at blank lines", () => {
    const split = splitIntoPassages("1. First rule\n   goes on here.\n2. Second rule.\n\nA plain paragraph\nstill one.", "Doc");

    expect(split.title).toBe("Doc");
    expect(split.passages).toEqual([
      { line: 1, content: "1. First rule goes on here." },
      { line: 3, content: "2. Second rule." },
      { line: 5, content: "A plain paragraph still one." },
    ]);
  });

  it("explains what's wrong with a document an admin can't add", () => {
    const empty = "# Only a title\n\n";
    const tooManyRules = Array.from({ length: DOCUMENT_LIMITS.maxPassages + 1 }, (_, i) => `${i + 1}. Rule.`).join("\n");
    const longRule = `1. ${"x".repeat(DOCUMENT_LIMITS.maxPassageCharacters + 1)}`;

    expect(documentProblem(empty, splitIntoPassages(empty, "t"))).toContain("no text");
    expect(documentProblem(tooManyRules, splitIntoPassages(tooManyRules, "t"))).toContain("limit is 100");
    expect(documentProblem(longRule, splitIntoPassages(longRule, "t"))).toContain("line 1");
    expect(documentProblem(DISCOUNTS, splitIntoPassages(DISCOUNTS, "t"))).toBeNull();
  });
});

describe("embedders", () => {
  it("the test embedder is deterministic, 1,024 numbers long and unit length", async () => {
    const embedder = testEmbedder();
    const [first, again, other] = await embedder.embed(["new customer discount", "new customer discount", "returns"]);

    expect(first).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(first).toEqual(again);
    expect(first).not.toEqual(other);
    expect(Math.hypot(...first!)).toBeCloseTo(1, 6);
  });

  it("fails loudly when the model returns vectors of the wrong size, or too few", async () => {
    const short = workersAiEmbedder({ run: async () => ({ data: [[0.1, 0.2, 0.3]] }) });
    const missing = workersAiEmbedder({ run: async () => ({ data: [] }) });

    await expect(short.embed(["a question"])).rejects.toThrow(/3 numbers, not 1024/);
    await expect(missing.embed(["a question"])).rejects.toThrow(/expected 1 vectors, got 0/);
    expect(() => checkVectors([new Array(EMBEDDING_DIMENSIONS).fill(Number.NaN)], 1)).toThrow(/isn't a number/);
  });

  it("sends Workers AI batches of at most 50 texts, in order", async () => {
    const calls: number[] = [];
    const embedder = workersAiEmbedder({
      run: async (_model, { text: batch }) => {
        calls.push(batch.length);
        return { data: batch.map(() => new Array(EMBEDDING_DIMENSIONS).fill(0.5)) };
      },
    });

    const vectors = await embedder.embed(Array.from({ length: 120 }, (_, i) => `text ${i}`));

    expect(calls).toEqual([50, 50, 20]);
    expect(vectors).toHaveLength(120);
  });

  it("finds stock codes in a question, whatever their case", () => {
    expect(codesIn("Do we stock bev-grt-100 or PNT-RIC-5? And BEV-GRT-100?")).toEqual(["BEV-GRT-100", "PNT-RIC-5"]);
    expect(codesIn("something cold")).toEqual([]);
  });
});

describe("the search tools over MCP", () => {
  let admin: ConnectedUser;
  let member: ConnectedUser;

  beforeAll(async () => {
    admin = await connectUser("Search Admin");
    const person = await connectUser("Search Member");
    await companyAdmin.addMember(admin.orgId, person.userId, "member");
    member = await reconnect(person, admin.orgId);
    await seedCompany(admin.orgId);
    await asOwner(async (query) => {
      await loadPolicies(query, {
        orgId: admin.orgId,
        sources: [{ documentId: "discounts", text: DISCOUNTS }],
        embedder: testEmbedder(),
        updatedBy: "test",
      });
      await embedProducts(query, admin.orgId, testEmbedder());
    });
  });

  afterAll(async () => {
    await deleteCompanies([admin.orgId, member.orgId]);
  });

  it("lists the new tools with the right annotations", async () => {
    const response = await mcpAs(admin.token).call("tools/list");
    const tools = (response.result?.tools ?? []) as { name: string; annotations?: Record<string, boolean> }[];
    const byName = new Map(tools.map((t) => [t.name, t.annotations]));

    for (const name of ["search_sales_policy", "find_products", "list_policy_documents"]) {
      expect(byName.get(name)?.readOnlyHint, name).toBe(true);
    }
    expect(byName.get("add_policy_document")).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("answers with cited passages: document, title, line and similarity", async () => {
    const response = await mcpAs(member.token).tool("search_sales_policy", {
      question: "What discount can a new customer get off the list price?",
    });
    const result = content(response);
    const [best] = result.passages as Passage[];

    expect(result.abstained).toBe(false);
    expect(best).toMatchObject({ document_id: "discounts", title: "Discount rules", line: 3 });
    expect(best!.similarity).toBeGreaterThanOrEqual(result.threshold as number);
    expect(text(response)).toContain("[Discount rules, line 3]");
    expect((result.passages as Passage[]).length).toBeLessThanOrEqual(3);
  });

  it("abstains when nothing is close enough, and tells the model not to guess", async () => {
    const response = await mcpAs(member.token).tool("search_sales_policy", {
      question: "How many days of annual leave do warehouse staff get?",
    });

    expect(content(response)).toMatchObject({ abstained: true, passages: [] });
    expect(text(response)).toContain("don't cover this");
  });

  it("finds products by an exact stock code, and by words in their descriptions", async () => {
    const [byCode, byWords, nothing] = await Promise.all([
      mcpAs(member.token).tool("find_products", { query: "Do we stock BEV-GRT-100?" }),
      mcpAs(member.token).tool("find_products", { query: "keep refrigerated yogurt", limit: 3 }),
      mcpAs(member.token).tool("find_products", { query: "xylophone" }),
    ]);
    const first = (r: JsonRpcResponse) => (content(r).products as { sku: string; matched_by: string }[])[0];

    expect(first(byCode)).toMatchObject({ sku: "BEV-GRT-100", matched_by: "code" });
    expect(first(byWords)).toMatchObject({ sku: "DRY-YOG-1", matched_by: "meaning" });
    expect(content(nothing).products).toEqual([]);
  });

  it("members can't add documents (403); admins add one, and the same ID replaces it", async () => {
    const doc = { document_id: "delivery-terms", title: "Delivery terms", text: "1. We deliver within 48 hours in Karachi." };

    const asMember = await mcpAs(member.token).tool("add_policy_document", doc);
    const added = await mcpAs(admin.token).tool("add_policy_document", doc);
    const replaced = await mcpAs(admin.token).tool("add_policy_document", {
      ...doc,
      text: "1. We deliver within 24 hours in Karachi.\n2. Lahore deliveries take 3 days.",
    });
    const found = await mcpAs(member.token).tool("search_sales_policy", { question: "How long do Lahore deliveries take?" });
    const listed = await mcpAs(member.token).tool("list_policy_documents");

    expect(text(asMember)).toContain("Forbidden (403)");
    expect(content(added)).toMatchObject({ passages: 1, replaced: false, embedding_model: TEST_MODEL });
    expect(content(replaced)).toMatchObject({ passages: 2, replaced: true });
    expect((content(found).passages as Passage[])[0]).toMatchObject({ document_id: "delivery-terms", line: 2 });
    expect(content(listed).documents).toEqual(
      expect.arrayContaining([expect.objectContaining({ document_id: "delivery-terms", passage_count: 2 })]),
    );
  });

  it("refuses documents that are too large or have no rules, with a message an admin can act on", async () => {
    const tooMany = Array.from({ length: 101 }, (_, i) => `${i + 1}. Rule number ${i + 1}.`).join("\n");
    const [big, blank, badId] = await Promise.all([
      mcpAs(admin.token).tool("add_policy_document", { document_id: "big", title: "Big", text: tooMany }),
      mcpAs(admin.token).tool("add_policy_document", { document_id: "blank", title: "Blank", text: "# Heading only" }),
      mcpAs(admin.token).tool("add_policy_document", { document_id: "Bad ID!", title: "x", text: "1. x" }),
    ]);

    expect(text(big)).toContain("limit is 100");
    expect(text(blank)).toContain("no text to search");
    expect(JSON.stringify(badId)).toMatch(/Lower-case letters/);
  });
});
