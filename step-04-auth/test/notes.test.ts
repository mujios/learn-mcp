import { beforeAll, describe, expect, it } from "vitest";
import { callMcp as callMcpAs, type JsonRpcResponse } from "./mcp-client";
import { connectUser } from "./oauth";

// Every request now needs a signed-in user: connect one for this file.
let token = "";
beforeAll(async () => {
  ({ token } = await connectUser("Notes Tester"));
});
const callMcp = (method: string, params: Record<string, unknown> = {}) =>
  callMcpAs(method, params, token);

type NoteResult = { id: string; title: string; body: string; tags: string[]; createdAt: string };
type ListResult = { notes: Omit<NoteResult, "body">[]; nextCursor?: string };

const callTool = (name: string, args: Record<string, unknown>) =>
  callMcp("tools/call", { name, arguments: args });

const structured = <T>(response: JsonRpcResponse): T => {
  expect(response.error).toBeUndefined();
  expect(response.result?.isError).not.toBe(true);
  return response.result?.structuredContent as T;
};

const isFailure = (response: JsonRpcResponse) =>
  response.error !== undefined || response.result?.isError === true;

async function create(title: string, tags: string[] = []): Promise<NoteResult> {
  return structured<NoteResult>(
    await callTool("create_note", { title, body: `Body of ${title}`, tags }),
  );
}

describe("notes tools", () => {
  it("lists the four notes tools and two company tools, with correct annotations", async () => {
    const response = await callMcp("tools/list");
    const tools = (response.result?.tools ?? []) as {
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }[];

    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
    expect(Object.keys(byName).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_current_user",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);
    expect(byName.list_company_members?.readOnlyHint).toBe(true);
    expect(byName.list_notes?.readOnlyHint).toBe(true);
    expect(byName.get_note?.readOnlyHint).toBe(true);
    expect(byName.create_note?.destructiveHint).toBe(false);
    expect(byName.delete_note?.destructiveHint).toBe(true);
  });

  it("creates a note, then reads it back in a separate request", async () => {
    const created = await create("Karachi Foods: price list by Friday", ["follow-up"]);

    const fetched = structured<NoteResult>(await callTool("get_note", { id: created.id }));

    expect(fetched).toEqual(created);
  });

  it("get_note's text content carries the note body, for clients that ignore structuredContent", async () => {
    const created = await create("Body in text");

    const response = await callTool("get_note", { id: created.id });

    expect(response.result?.content?.[0]?.text).toContain("Body of Body in text");
  });

  it("normalises tags to lowercase and removes duplicates", async () => {
    const created = await create("Tag test", ["Follow-Up", "follow-up"]);

    expect(created.tags).toEqual(["follow-up"]);
  });

  it("filters the list by tag", async () => {
    await create("Lahore Traders call", ["lahore"]);
    await create("Unrelated note", ["misc"]);

    const page = structured<ListResult>(await callTool("list_notes", { tag: "lahore" }));

    expect(page.notes.map((note) => note.title)).toEqual(["Lahore Traders call"]);
  });

  it("paginates with a cursor", async () => {
    await Promise.all(["A", "B", "C"].map((title) => create(`Page note ${title}`)));

    const first = structured<ListResult>(await callTool("list_notes", { limit: 1 }));
    expect(first.notes).toHaveLength(1);
    expect(first.nextCursor).toBeDefined();

    const second = structured<ListResult>(
      await callTool("list_notes", { limit: 1, cursor: first.nextCursor }),
    );
    expect(second.notes[0]?.id).not.toBe(first.notes[0]?.id);
  });

  it("deletes a note, and a second delete says it is gone", async () => {
    const created = await create("To delete");

    structured(await callTool("delete_note", { id: created.id }));
    const again = await callTool("delete_note", { id: created.id });
    const read = await callTool("get_note", { id: created.id });

    expect(again.result?.isError).toBe(true);
    expect(read.result?.content?.[0]?.text).toContain("Call list_notes");
  });

  it("rejects bad input before touching storage", async () => {
    const cases = [
      callTool("create_note", { title: "", body: "x" }),
      callTool("create_note", { title: "x".repeat(121), body: "x" }),
      callTool("create_note", { title: "t", body: "b", tags: ["has spaces"] }),
      callTool("create_note", { title: "t", body: "b", tags: ["a", "b", "c", "d", "e", "f"] }),
      callTool("get_note", { id: "not-a-uuid" }),
      callTool("list_notes", { limit: 500 }),
    ];

    const responses = await Promise.all(cases);

    responses.forEach((response) => expect(isFailure(response)).toBe(true));
  });
});
