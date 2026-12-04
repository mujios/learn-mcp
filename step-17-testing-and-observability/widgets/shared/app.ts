/**
 * The connection every Stockroom widget makes to the host (Claude, ChatGPT or
 * any MCP Apps host), using only the standard @modelcontextprotocol/ext-apps
 * APIs: nothing Claude-only or ChatGPT-only (no window.openai), so one
 * bundle works everywhere.
 *
 *   host -> widget   the tool's input (ontoolinput) and its result (ontoolresult)
 *   widget -> host   callServerTool (runs one of OUR tools, through the host,
 *                    with the user's own token: the server re-checks the
 *                    company on every call), updateModelContext (tells the
 *                    model what happened without posting a chat message)
 *
 * The widget never holds a token, a company ID or a URL to our server. It
 * can only ask the host to call a tool, exactly as the model would.
 */
import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

type ToolResult = Parameters<NonNullable<App["ontoolresult"]>>[0];
type ToolInput = Parameters<NonNullable<App["ontoolinput"]>>[0];

export type WidgetState<Data> =
  | { status: "connecting" }
  | { status: "waiting" }
  | { status: "ready"; data: Data }
  | { status: "error"; message: string };

/** The text of a result, which on an error explains what went wrong. */
function textOf(result: ToolResult): string {
  const first = result.content?.[0];
  return first && first.type === "text" ? first.text : "";
}

/**
 * Connects to the host and keeps the latest tool input and result.
 * `isData` checks the result's shape before the widget trusts it.
 */
export function useStockroomApp<Data, Input = Record<string, unknown>>(
  name: string,
  isData: (value: unknown) => value is Data,
) {
  const [state, setState] = useState<WidgetState<Data>>({ status: "connecting" });
  const [input, setInput] = useState<Input | null>(null);

  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    // Handlers go on before connect(), so the first result isn't missed.
    onAppCreated: (created) => {
      created.ontoolinput = (params: ToolInput) => setInput((params.arguments ?? {}) as Input);
      created.ontoolresult = (result: ToolResult) => {
        if (result.isError) {
          setState({ status: "error", message: textOf(result) || "The tool reported an error." });
        } else if (isData(result.structuredContent)) {
          setState({ status: "ready", data: result.structuredContent });
        } else {
          setState({ status: "error", message: "The result wasn't in the shape this screen expects." });
        }
      };
    },
  });
  // Host colours, fonts and light/dark theme, applied as CSS variables.
  useHostStyles(app, app?.getHostContext());

  const shown: WidgetState<Data> =
    error !== null
      ? { status: "error", message: `Couldn't connect to the chat: ${error.message}` }
      : isConnected && state.status === "connecting"
        ? { status: "waiting" }
        : state;
  return { app, state: shown, input, setState };
}

/**
 * Calls one of our tools from inside the widget, through the host. Throws
 * with the tool's own message on an error, so the widget can show it.
 */
export async function callTool<Data>(
  app: App,
  name: string,
  args: Record<string, unknown>,
  isData: (value: unknown) => value is Data,
): Promise<Data> {
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) throw new Error(textOf(result) || `${name} failed.`);
  if (!isData(result.structuredContent)) throw new Error(`${name} returned something unexpected.`);
  return result.structuredContent;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Checks a value is an object whose named keys hold arrays. Enough to trust a result's shape. */
export function hasArrays(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return isRecord(value) && keys.every((key) => Array.isArray(value[key]));
}

export function money(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: 0 }).format(amount);
  } catch {
    return `${amount.toLocaleString()} ${currency}`;
  }
}
