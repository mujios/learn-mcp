/**
 * Custom spans for Workers traces (step 17). Cloudflare traces every request
 * and every binding call by itself (fetch, KV, D1, Durable Objects, Queues,
 * Workflows) once `observability.traces.enabled` is on in wrangler.jsonc.
 * These spans add what it can't see: WHICH tool a request ran, and the
 * Postgres transactions, queue sends and Workflow steps under it, so one
 * trace shows a tool call end to end.
 *
 * Attributes are IDs and counts only: company, user, request, tool, database
 * binding, queue. Never arguments, rows, emails or notes (book lesson 18.16).
 */
import { tracing } from "cloudflare:workers";

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

/** The kind of failure, for logs and spans: a class name, never the message. */
export function errorTypeOf(error: unknown): string {
  return error instanceof Error ? error.name || "Error" : typeof error;
}

/**
 * Runs `work` inside a span named `name`. If tracing is off (or in a runtime
 * without it), the work simply runs. A thrown error is marked on the span and
 * re-thrown unchanged.
 */
export function inSpan<T>(name: string, attributes: SpanAttributes, work: () => Promise<T>): Promise<T> {
  if (typeof tracing?.enterSpan !== "function") return work();
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      return await work();
    } catch (error) {
      span.setAttributes({ "error.type": errorTypeOf(error) });
      throw error;
    }
  });
}
