import { beforeAll, describe, expect, it } from "vitest";
import { callMcp as callMcpAs, listen as listenAs } from "./mcp-client";
import { connectUser } from "./oauth";

// Every request now needs a signed-in user: connect one for this file.
let token = "";
beforeAll(async () => {
  ({ token } = await connectUser("Notes Tester"));
});
const callMcp = (method: string, params: Record<string, unknown> = {}) =>
  callMcpAs(method, params, token);
const listen = (notifications: Record<string, unknown>) => listenAs(notifications, token);

type CreatedNote = { id: string; title: string };

async function createNote(title: string, tags: string[] = []): Promise<CreatedNote> {
  const response = await callMcp("tools/call", {
    name: "create_note",
    arguments: { title, body: `Body of ${title}`, tags },
  });
  return response.result?.structuredContent as CreatedNote;
}

describe("note resources", () => {
  it("publishes the note://{id} resource template", async () => {
    const response = await callMcp("resources/templates/list");

    expect(response.result?.resourceTemplates?.map((t) => t.uriTemplate)).toContain("note://{id}");
  });

  it("lists each note as a resource", async () => {
    const note = await createNote("Resource list note");

    const response = await callMcp("resources/list");

    const listed = response.result?.resources?.find((r) => r.uri === `note://${note.id}`);
    expect(listed?.name).toBe("Resource list note");
    expect(listed?.mimeType).toBe("text/markdown");
  });

  it("reads a note's text as Markdown", async () => {
    const note = await createNote("Karachi Foods call", ["follow-up"]);

    const response = await callMcp("resources/read", { uri: `note://${note.id}` });

    const content = response.result?.contents?.[0];
    expect(content?.uri).toBe(`note://${note.id}`);
    expect(content?.text).toContain("# Karachi Foods call");
    expect(content?.text).toContain("follow-up");
    expect(content?.text).toContain("Body of Karachi Foods call");
  });

  it("returns a not-found error for a missing or malformed note URI", async () => {
    const missing = await callMcp("resources/read", { uri: `note://${crypto.randomUUID()}` });
    const malformed = await callMcp("resources/read", { uri: "note://not-a-uuid" });

    expect(missing.error).toBeDefined();
    expect(malformed.error).toBeDefined();
  });

  it("does not promise list-changed notifications it cannot deliver on Workers", async () => {
    const response = await callMcp("server/discover");

    expect(response.result?.capabilities?.resources).toMatchObject({ listChanged: false });
  });

  it("acknowledges a listen stream without honouring resourcesListChanged", async () => {
    // A stateless handler on Workers can't write to another request's stream
    // (see NOTES.md), so the server says so in the acknowledgement, and writes
    // keep working while a client listens.
    const stream = await listen({ resourcesListChanged: true });
    try {
      const ack = await stream.next();
      expect(ack.method).toBe("notifications/subscriptions/acknowledged");
      expect(ack.params).not.toMatchObject({
        notifications: { resourcesListChanged: true },
      });

      const note = await createNote("Created while a client listens");
      const deleted = await callMcp("tools/call", {
        name: "delete_note",
        arguments: { id: note.id },
      });

      expect(note.id).toBeDefined();
      expect(deleted.result?.isError).not.toBe(true);
    } finally {
      await stream.close();
    }
  });
});

describe("summarize_notes prompt", () => {
  it("is listed with an optional tag argument", async () => {
    const response = await callMcp("prompts/list");

    const prompt = response.result?.prompts?.find((p) => p.name === "summarize_notes");
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);
  });

  it("builds a message that points the model at the notes tools", async () => {
    const all = await callMcp("prompts/get", { name: "summarize_notes", arguments: {} });
    const tagged = await callMcp("prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "follow-up" },
    });

    expect(all.result?.messages?.[0]?.content.text).toContain("Call list_notes");
    expect(tagged.result?.messages?.[0]?.content.text).toContain('tagged "follow-up"');
  });

  it("rejects a tag that is not a lowercase slug", async () => {
    const response = await callMcp("prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "has spaces!" },
    });

    expect(response.error).toBeDefined();
  });
});
