/**
 * The plans as the public sees them (the /pricing page and DISTRIBUTION.md).
 * The database (plans, migration 016) is the source of truth the server
 * enforces; test/billing.test.ts checks this list matches it, so the page
 * can never promise something the server doesn't give.
 */
export const PLAN_CATALOG = [
  { plan_id: "free", name: "Free", price_usd_cents: 0, monthly_tool_calls: 300, monthly_heavy_jobs: 2, max_members: 3 },
  { plan_id: "pro", name: "Pro", price_usd_cents: 2900, monthly_tool_calls: 5000, monthly_heavy_jobs: 20, max_members: 10 },
  { plan_id: "business", name: "Business", price_usd_cents: 9900, monthly_tool_calls: 25000, monthly_heavy_jobs: 100, max_members: 50 },
] as const;

/** What a heavy job is, in words, for the page and the tools. */
export const HEAVY_JOB = "one year in a year-end sales report, or one bulk import of orders";
