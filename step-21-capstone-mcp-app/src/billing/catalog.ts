/**
 * The plans as the public sees them (the /pricing page and DISTRIBUTION.md).
 * The database (plans, migration 001) is the source of truth the server
 * enforces; test/billing.test.ts checks this list matches it, so the page
 * can never promise something the server doesn't give.
 *
 * Plan IDs stay free / pro / business (the code's keys); their names are the
 * property product's: Starter, Growth, Agency.
 */
export const PLAN_CATALOG = [
  { plan_id: "free", name: "Starter", price_usd_cents: 0, monthly_tool_calls: 500, monthly_heavy_jobs: 4, max_members: 2, max_units: 10 },
  { plan_id: "pro", name: "Growth", price_usd_cents: 3900, monthly_tool_calls: 8000, monthly_heavy_jobs: 40, max_members: 10, max_units: 150 },
  { plan_id: "business", name: "Agency", price_usd_cents: 14900, monthly_tool_calls: 40000, monthly_heavy_jobs: 200, max_members: 50, max_units: 1000 },
] as const;

/** What a heavy job is, in words, for the page and the tools. */
export const HEAVY_JOB = "one month's rent invoice run (with its reminders), or one bank statement import";
