/**
 * Returning a task handle from tools/call.
 *
 * The Tasks extension (2026-07-28) has a tool answer with a CreateTaskResult
 * (`resultType: "task"`, `taskId`, `status`, …) in place of its result. The
 * MCP SDK this server uses (2.4.0) doesn't support that yet: its tools/call
 * layer validates every tool result as a CallToolResult and drops the task
 * fields. So the tool returns an ordinary result carrying the handle under a
 * private _meta key (which survives validation), and replaceTaskHandles()
 * swaps that result for the handle at the HTTP edge, on the way out.
 * When the SDK supports Tasks-extension results, this file goes away.
 */

export const TASK_HANDLE_META = "io.stockroom/task-handle";

type Json = Record<string, unknown>;

/** The handle hidden in a result, or null. */
function handleIn(message: Json): Json | null {
  const result = message.result as Json | undefined;
  const meta = result?._meta as Json | undefined;
  const handle = meta?.[TASK_HANDLE_META];
  return typeof handle === "object" && handle !== null ? (handle as Json) : null;
}

/** The same JSON-RPC message with its result replaced by the handle. */
function swap(message: Json): Json {
  const handle = handleIn(message);
  return handle === null ? message : { ...message, result: handle };
}

/**
 * Rewrites a /mcp response whose result carries a task handle. Handles both
 * response forms: plain JSON, and a one-event SSE stream.
 */
export async function replaceTaskHandles(response: Response): Promise<Response> {
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("application/json") && !type.includes("text/event-stream")) return response;
  const body = await response.text();
  if (!body.includes(TASK_HANDLE_META)) return new Response(body, response);

  let rewritten = body;
  if (type.includes("application/json")) {
    rewritten = JSON.stringify(swap(JSON.parse(body) as Json));
  } else {
    rewritten = body
      .split("\n")
      .map((line) => (line.startsWith("data:") && line.includes(TASK_HANDLE_META) ? `data: ${JSON.stringify(swap(JSON.parse(line.slice(5)) as Json))}` : line))
      .join("\n");
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(rewritten, { status: response.status, statusText: response.statusText, headers });
}
