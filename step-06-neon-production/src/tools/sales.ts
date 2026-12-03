import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../auth/identity";
import { type TenantContext, forTenant } from "../db/tenant";
import { COMPARISONS, COMPARISON_NAMES, compareDesigns } from "../sales/compare";
import { QUESTIONS, QUESTION_NAMES, type Row, answerQuestion } from "../sales/questions";
import { describeSchema } from "../sales/schema";
import { toolError, toolResult } from "./results";

/** The demo data's currency. A real client's would come from their settings. */
const CURRENCY = "PKR";
const DEFAULT_ROWS = 10;
const MAX_ROWS = 50;
/** Rows spelled out in the text summary; the rest are in structuredContent. */
const SUMMARY_ROWS = 12;

const cellSchema = z.union([z.string(), z.number(), z.null()]);
const rowSchema = z.record(z.string(), cellSchema);

const isoDate = z.iso
  .date()
  .describe("A calendar date as YYYY-MM-DD. Leave it out to start or end with the data.");

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * Runs a tool body, turning a database failure into an error the model can
 * act on. The details go to the Worker's logs, not to the model: Postgres
 * errors can name tables and values the user shouldn't see.
 */
export function handled<Args extends unknown[], Result>(tool: string, body: (...args: Args) => Promise<Result>) {
  return async (...args: Args) => {
    try {
      return await body(...args);
    } catch (error) {
      console.error(JSON.stringify({ level: "error", tool, message: (error as Error).message }));
      return toolError(
        "The sales database didn't answer just now. Tell the user, and try again in a moment.",
      );
    }
  };
}

function formatRow(row: Row): string {
  return Object.entries(row)
    .map(([key, value]) => `${key}: ${value ?? "n/a"}`)
    .join(", ");
}

export function formatRows(rows: Row[]): string {
  if (rows.length === 0) return "(no rows)";
  const shown = rows.slice(0, SUMMARY_ROWS).map((row) => `- ${formatRow(row)}`);
  if (rows.length > SUMMARY_ROWS) shown.push(`- …and ${rows.length - SUMMARY_ROWS} more`);
  return shown.join("\n");
}

/**
 * Read-only tools over the company's sales in Neon. Every query is fixed SQL
 * with parameters, and the company is always the caller's, from the verified
 * token: no tool accepts SQL, a table name or a company ID.
 */
export function registerSalesTools(server: McpServer, tenant: TenantContext, identity: Identity): void {
  const orgId = identity.orgId;

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the sales database: its five tables (categories, products, customers, " +
        "orders, order_items), their columns, primary and foreign keys and constraints, and " +
        "how many rows the user's company has in each. Use it when the user asks how the " +
        "data is organised, what a table holds, or why the design is normalized. It does " +
        "not answer business questions: use answer_business_question for those.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            purpose: z.string(),
            rowsInYourCompany: z.number(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            constraints: z.array(z.object({ kind: z.string(), definition: z.string() })),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    handled("describe_schema", async () => {
      const tables = await forTenant(tenant, (query) => describeSchema(query, orgId));
      const text = tables
        .map((t) => {
          const keys = t.constraints
            .filter((c) => c.kind === "primary key" || c.kind === "foreign key")
            .map((c) => c.definition)
            .join("; ");
          return `${t.table} (${t.rowsInYourCompany} rows): ${t.purpose}\n  columns: ${t.columns
            .map((c) => c.name)
            .join(", ")}\n  keys: ${keys}`;
        })
        .join("\n");
      return toolResult(`The sales database has ${tables.length} tables:\n${text}`, { tables });
    }),
  );

  const questionList = QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].title})`).join("; ");

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of a fixed set of questions about the user's company's sales, from the " +
        `database. Pick the question that matches what the user asked: ${questionList}. ` +
        "Optionally narrow it to dates (from, to) and to a number of rows (limit). Amounts " +
        `are in ${CURRENCY}. If none of these questions fits, say so rather than guessing.`,
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which question to answer."),
        from: isoDate.optional(),
        to: isoDate.optional(),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_ROWS)
          .default(DEFAULT_ROWS)
          .describe(`How many rows to return, 1 to ${MAX_ROWS}. Month-by-month questions show every month.`),
      }),
      outputSchema: z.object({
        question: z.enum(QUESTION_NAMES),
        title: z.string(),
        from: z.string().nullable(),
        to: z.string().nullable(),
        currency: z.string(),
        rows: z.array(rowSchema),
      }),
      annotations: READ_ONLY,
    },
    handled("answer_business_question", async ({ question, from, to, limit }) => {
      if (from !== undefined && to !== undefined && from > to) {
        return toolError(`"from" (${from}) is after "to" (${to}). Swap them and ask again.`);
      }
      const rows = await forTenant(tenant, (query) =>
        answerQuestion(query, { orgId, question, from: from ?? null, to: to ?? null, limit }),
      );
      const { title } = QUESTIONS[question];
      const period = from || to ? ` (${from ?? "start"} to ${to ?? "end"})` : "";
      const summary =
        rows.length === 0
          ? `${title}${period}: no sales found for ${identity.companyName} in this period.`
          : `${title}${period}, amounts in ${CURRENCY}:\n${formatRows(rows)}`;
      return toolResult(summary, {
        question,
        title,
        from: from ?? null,
        to: to ?? null,
        currency: CURRENCY,
        rows,
      });
    }),
  );

  const comparisonList = COMPARISON_NAMES.map((name) => `${name} (${COMPARISONS[name].title})`).join(
    "; ",
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized design",
      description:
        "Ask the same question of the company's original flat sales spreadsheet and of the " +
        "normalized tables, and show the difference and the anomaly behind it. Use it when " +
        "the user asks why the data was redesigned, why the old spreadsheet gave odd answers " +
        `(for example a customer with two cities), or what normalization fixes: ${comparisonList}.`,
      inputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES).describe("Which question to compare."),
      }),
      outputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES),
        title: z.string(),
        anomaly: z.string(),
        flat: z.array(rowSchema),
        normalized: z.array(rowSchema),
      }),
      annotations: READ_ONLY,
    },
    handled("compare_designs", async ({ comparison }) => {
      const result = await forTenant(tenant, (query) => compareDesigns(query, orgId, comparison));
      const summary =
        `${result.title}\n\nIn the flat spreadsheet:\n${formatRows(result.flat)}\n\n` +
        `In the normalized tables:\n${formatRows(result.normalized)}\n\nWhy: ${result.anomaly}`;
      return toolResult(summary, { comparison, ...result });
    }),
  );
}
