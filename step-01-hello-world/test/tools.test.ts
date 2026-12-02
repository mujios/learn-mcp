import { describe, expect, it } from "vitest";
import { callMcp } from "./mcp-client";

const CONCURRENT_CALLS = 20;

describe("step 01 MCP server", () => {
  it("lists the greet and get_time tools", async () => {
    const response = await callMcp("tools/list");

    const names = response.result?.tools?.map((tool) => tool.name).sort();
    expect(names).toEqual(["get_time", "greet"]);
  });

  it("greets a person by name, with structured content", async () => {
    const response = await callMcp("tools/call", {
      name: "greet",
      arguments: { name: "Ayesha" },
    });

    expect(response.result?.isError).not.toBe(true);
    expect(response.result?.structuredContent).toEqual({
      greeting: "Hello, Ayesha! Welcome to Stockroom.",
    });
  });

  it("rejects an empty name", async () => {
    const response = await callMcp("tools/call", { name: "greet", arguments: { name: "" } });

    const failed = response.error !== undefined || response.result?.isError === true;
    expect(failed).toBe(true);
  });

  it("returns the time in a requested zone", async () => {
    const response = await callMcp("tools/call", {
      name: "get_time",
      arguments: { timezone: "Asia/Karachi" },
    });

    expect(response.result?.isError).not.toBe(true);
    expect(response.result?.structuredContent?.timezone).toBe("Asia/Karachi");
  });

  it("returns a recoverable error for an unknown zone", async () => {
    const response = await callMcp("tools/call", {
      name: "get_time",
      arguments: { timezone: "Mars/Olympus" },
    });

    expect(response.result?.isError).toBe(true);
    expect(response.result?.content?.[0]?.text).toContain("not a valid IANA time zone");
  });

  it("keeps no state between concurrent requests", async () => {
    // Arrange: 20 different names, sent at the same time.
    const names = Array.from({ length: CONCURRENT_CALLS }, (_, i) => `User ${i + 1}`);

    // Act
    const responses = await Promise.all(
      names.map((name) => callMcp("tools/call", { name: "greet", arguments: { name } })),
    );

    // Assert: every response carries its own name and no one else's.
    responses.forEach((response, i) => {
      expect(response.result?.structuredContent?.greeting).toBe(
        `Hello, ${names[i]}! Welcome to Stockroom.`,
      );
    });
  });
});
