import { exports } from "cloudflare:workers";

/** The spec version this bootcamp targets. */
export const PROTOCOL_VERSION = "2026-07-28";

const MCP_URL = "https://learn-mcp.test/mcp";

let nextId = 1;

/** The JSON-RPC response shape the tests read. */
export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: { name: string }[];
  };
  error?: { code: number; message: string };
};

/**
 * Send one stateless MCP request to the Worker, the way a 2026-07-28 client
 * does: no session and no initialize handshake. The protocol version and the
 * client's capabilities travel with every request, in `_meta` and headers.
 */
export async function callMcp(
  method: string,
  params: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  const id = nextId++;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (typeof params.name === "string") headers["mcp-name"] = params.name;

  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "step-01-tests", version: "1.0.0" },
          },
        },
      }),
    }),
  );

  return parseResponse(response);
}

/** The server may answer with plain JSON or a one-event SSE stream. */
async function parseResponse(response: Response): Promise<JsonRpcResponse> {
  const body = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    return JSON.parse(body) as JsonRpcResponse;
  }
  const dataLine = body.split("\n").find((line) => line.startsWith("data:"));
  if (dataLine === undefined) {
    throw new Error(`SSE response had no data line (status ${response.status}): ${body}`);
  }
  return JSON.parse(dataLine.slice("data:".length)) as JsonRpcResponse;
}
