import { env, exports } from "cloudflare:workers";

/** The spec version this bootcamp targets. */
export const PROTOCOL_VERSION = "2026-07-28";

const MCP_URL = `${env.BETTER_AUTH_URL}/mcp`;

let nextId = 1;

/** The JSON-RPC response shape the tests read. */
export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: {
    resultType?: string;
    inputRequests?: Record<string, { method: string; params: Record<string, unknown> }>;
    requestState?: string;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: { name: string }[];
    resources?: { uri: string; name: string; mimeType?: string }[];
    resourceTemplates?: { uriTemplate: string; name: string }[];
    contents?: { uri: string; mimeType?: string; text?: string }[];
    prompts?: { name: string; arguments?: { name: string; required?: boolean }[] }[];
    messages?: { role: string; content: { type: string; text: string } }[];
    capabilities?: Record<string, unknown>;
  };
  error?: { code: number; message: string; data?: Record<string, unknown> };
};

/** A JSON-RPC notification as it arrives on a listen stream. */
export type JsonRpcNotification = { jsonrpc: "2.0"; method: string; params?: unknown };

/**
 * The standard 2026-07-28 request: headers that mirror the body, plus the
 * protocol version, client capabilities and client info in `_meta`.
 */
function buildRequest(
  method: string,
  params: Record<string, unknown>,
  token?: string,
  clientCapabilities: Record<string, unknown> = {},
): Request {
  const id = nextId++;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
    // Real clients always send Host; the handler checks it for localhost
    // (DNS-rebinding protection), so the tests send it too.
    host: new URL(MCP_URL).host,
  };
  // Mcp-Name mirrors params.name (tools, prompts), params.uri (resources) or
  // params.taskId (tasks/get, tasks/update, tasks/cancel).
  const name = params.name ?? params.uri ?? params.taskId;
  if (typeof name === "string") headers["mcp-name"] = name;
  if (token !== undefined) headers.authorization = `Bearer ${token}`;

  return new Request(MCP_URL, {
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
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
          "io.modelcontextprotocol/clientInfo": { name: "learn-mcp-tests", version: "1.0.0" },
        },
      },
    }),
  });
}

/**
 * Send one stateless MCP request to the Worker, the way a 2026-07-28 client
 * does: no session and no initialize handshake.
 */
export async function callMcp(
  method: string,
  params: Record<string, unknown> = {},
  token?: string,
): Promise<JsonRpcResponse> {
  const first = await callMcpOnce(method, params, token);
  // Destructive tools answer a first call with a confirmation (step 16). Most
  // tests play a user who agrees: send the confirmation_token straight back.
  // Tests of the confirmation itself use callMcpOnce.
  const sealed = first.result?.structuredContent?.confirmation_token;
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  if (method === "tools/call" && typeof sealed === "string" && args.confirmation_token === undefined) {
    return callMcpOnce(method, { ...params, arguments: { ...args, confirmation_token: sealed } }, token);
  }
  return first;
}

/** Exactly one request: no automatic confirmation. */
export async function callMcpOnce(
  method: string,
  params: Record<string, unknown> = {},
  token?: string,
): Promise<JsonRpcResponse> {
  const response = await exports.default.fetch(buildRequest(method, params, token));
  return parseResponse(response);
}

/** The same, declaring client capabilities for this request (e.g. the Tasks extension). */
export async function callMcpWith(
  method: string,
  params: Record<string, unknown>,
  token: string,
  clientCapabilities: Record<string, unknown>,
): Promise<JsonRpcResponse> {
  const response = await exports.default.fetch(buildRequest(method, params, token, clientCapabilities));
  return parseResponse(response);
}

/** The raw HTTP response, for checking status codes and headers. */
export function postMcp(method: string, params: Record<string, unknown>, token?: string): Promise<Response> {
  return exports.default.fetch(buildRequest(method, params, token));
}

/** An MCP client bound to one user's access token. */
export function mcpAs(token: string) {
  return {
    call: (method: string, params: Record<string, unknown> = {}) => callMcp(method, params, token),
    tool: (name: string, args: Record<string, unknown> = {}) =>
      callMcp("tools/call", { name, arguments: args }, token),
    /** One call, no automatic confirmation. */
    toolOnce: (name: string, args: Record<string, unknown> = {}) =>
      callMcpOnce("tools/call", { name, arguments: args }, token),
    listen: (notifications: Record<string, unknown>) => listen(notifications, token),
  };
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

/** An open subscriptions/listen stream that yields notifications one by one. */
export type ListenStream = {
  next(timeoutMs?: number): Promise<JsonRpcNotification>;
  close(): Promise<void>;
};

/** Opens a subscriptions/listen stream asking for the given notification types. */
export async function listen(
  notifications: Record<string, unknown>,
  token?: string,
): Promise<ListenStream> {
  const response = await exports.default.fetch(
    buildRequest("subscriptions/listen", { notifications }, token),
  );
  if (response.body === null) throw new Error(`listen returned no body (${response.status})`);

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  const readEvent = async (): Promise<JsonRpcNotification> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = event
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice("data:".length))
          .join("");
        if (data !== "") return JSON.parse(data) as JsonRpcNotification;
        continue;
      }
      const chunk = await reader.read();
      if (chunk.done) throw new Error("listen stream closed");
      buffer += chunk.value;
    }
  };

  return {
    next: (timeoutMs = 2000) =>
      Promise.race([
        readEvent(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("no notification in time")), timeoutMs),
        ),
      ]),
    close: () => reader.cancel(),
  };
}
