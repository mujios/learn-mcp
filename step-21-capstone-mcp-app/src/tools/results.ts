import { logLine } from "../security/redact";
/**
 * A tool error the model can recover from: what went wrong and what to do
 * next, returned as a result (isError) rather than thrown as a protocol error.
 */
export function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

/** A short text summary for people, plus structured data for the model and UI. */
export function toolResult<T extends Record<string, unknown>>(summary: string, data: T) {
  return {
    content: [{ type: "text" as const, text: summary }],
    structuredContent: data,
  };
}

/**
 * Wraps a tool so a database or network failure becomes a clear, recoverable
 * message (and a log line), not an opaque error. Bugs are still logged.
 */
export function handled<Args extends unknown[], Result>(tool: string, body: (...args: Args) => Promise<Result>) {
  return async (...args: Args) => {
    try {
      return await body(...args);
    } catch (error) {
      logLine("error", "tool failed", { tool, error: (error as Error).message });
      return toolError("The property database didn't answer just now. Tell the user, and try again in a moment.");
    }
  };
}
