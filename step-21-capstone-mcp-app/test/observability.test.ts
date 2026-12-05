/**
 * Step 17: what the server tells its operators. Every tool call writes exactly
 * one structured log line (and one trace span, src/observability/trace.ts)
 * with IDs, timing and outcome, and never the arguments, results or personal
 * data. OBSERVABILITY.md explains where to read them.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { errorTypeOf, inSpan } from "../src/observability/trace";
import { errorTypeOfResult } from "../src/security/guard";
import { toolError, toolResult } from "../src/tools/results";
import { mcpAs } from "./mcp-client";
import { type ConnectedUser, connectUser } from "./oauth";
import { deleteCompanies, seedCompany } from "./property-data";

type LogLine = Record<string, unknown>;

/** Every JSON line the Worker wrote to the console while `work` ran. */
async function captureLogs(work: () => Promise<unknown>): Promise<LogLine[]> {
  const lines: LogLine[] = [];
  const keep = (...args: unknown[]) => {
    try {
      lines.push(JSON.parse(String(args[0])) as LogLine);
    } catch {
      // Not one of ours (plain text from a library): ignored.
    }
  };
  const spies = (["info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(keep));
  try {
    await work();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines;
}
const toolCalls = (lines: LogLine[]) => lines.filter((line) => line.message === "tool call");

let user: ConnectedUser;
let readOnly: ConnectedUser;

beforeAll(async () => {
  user = await connectUser("Observed Olga");
  readOnly = await connectUser("Read-only Rafay", "openid profile email stockroom:read");
  await seedCompany(user.orgId);
});

afterAll(async () => {
  await deleteCompanies([user.orgId, readOnly.orgId]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("one structured log line per tool call", () => {
  it("has the tool, company, user, request, duration and outcome", async () => {
    const lines = await captureLogs(() => mcpAs(user.token).tool("list_units", { vacant_only: true }));
    const calls = toolCalls(lines);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      level: "info",
      tool: "list_units",
      orgId: user.orgId,
      userId: user.userId,
      outcome: "ok",
      errorType: null,
    });
    expect(typeof calls[0]?.requestId).toBe("string");
    expect(calls[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("never logs the arguments, the result or personal data", async () => {
    const lines = await captureLogs(() =>
      mcpAs(user.token).tool("open_ticket", {
        unit: "A-101",
        title: "Geyser leaking in the bathroom",
        description: "Call Ms Private-Person-7731 on 0300-7731000 before visiting",
      }),
    );
    const everything = JSON.stringify(lines);

    expect(toolCalls(lines)).toHaveLength(1);
    expect(everything).not.toContain("Private-Person-7731");
    expect(everything).not.toContain("0300-7731000");
    expect(everything).not.toContain("Geyser");
    // The ticket's event names the unit and title; it must not reach the log either.
    expect(everything).not.toContain("Ayesha Khan");
    expect(everything).not.toContain(user.token);
  });

  it("names the failure: a missing permission is 'forbidden'", async () => {
    const lines = await captureLogs(() =>
      mcpAs(readOnly.token).tool("open_ticket", { unit: "A-101", title: "Door lock broken", description: "Front door" }),
    );

    expect(toolCalls(lines)[0]).toMatchObject({ tool: "open_ticket", outcome: "refused", errorType: "forbidden" });
  });

  it("names a tool's own error 'tool_error', at warn level", async () => {
    const lines = await captureLogs(() => mcpAs(user.token).tool("get_ticket", { ticket_id: 99_999_999 }));

    expect(toolCalls(lines)[0]).toMatchObject({ tool: "get_ticket", outcome: "error", errorType: "tool_error", level: "warn" });
  });
});

describe("error types (pure)", () => {
  it("labels results by their first words, never by their text", () => {
    expect(errorTypeOfResult(toolResult("fine", {}))).toBeNull();
    expect(errorTypeOfResult(toolError("Forbidden (403): needs stockroom:admin"))).toBe("forbidden");
    expect(errorTypeOfResult(toolError("Rate limit: at most 20 changes"))).toBe("rate_limited");
    expect(errorTypeOfResult(toolError("Refused: the confirmation was for other arguments"))).toBe("refused");
    expect(errorTypeOfResult(toolError("No ticket #1 in your company"))).toBe("tool_error");
  });

  it("labels exceptions by class, never by message", () => {
    expect(errorTypeOf(new TypeError("secret detail"))).toBe("TypeError");
    expect(errorTypeOf("a string")).toBe("string");
  });
});

describe("spans", () => {
  it("returns the work's result, and re-throws its error unchanged", async () => {
    await expect(inSpan("test span", { "org.id": "o1" }, async () => 42)).resolves.toBe(42);
    const failure = new RangeError("boom");
    await expect(inSpan("test span", {}, async () => Promise.reject(failure))).rejects.toBe(failure);
  });
});
