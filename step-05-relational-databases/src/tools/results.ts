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
