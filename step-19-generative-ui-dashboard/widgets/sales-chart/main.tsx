/**
 * SalesChart: get_sales_summary as a bar chart. The buttons switch between
 * by month, product and customer by calling get_sales_summary again through
 * the host (same dates). The bars are the widget library's BarChart
 * (shared with the dashboard): plain HTML in the host's theme, with a
 * hidden table for screen readers.
 */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, hasArrays, money, useStockroomApp } from "../shared/app";
import { BarChart } from "../shared/components";
import { StateMessage } from "../shared/States";
import "../shared/styles.css";

const GROUPINGS = ["month", "product", "customer"] as const;
type By = (typeof GROUPINGS)[number];
type Row = Record<string, string | number | null>;
type Summary = { by: By; currency: string; rows: Row[]; revenue: number };
type Input = { from?: string; to?: string; limit?: number };

const isSummary = (value: unknown): value is Summary => hasArrays(value, "rows");

/** The row's label: the month, product or customer name. */
const labelOf = (row: Row, by: By) => String(row[by] ?? "");
const valueOf = (row: Row) => Number(row.revenue ?? 0);

function SalesChart() {
  const { app, state, input, setState } = useStockroomApp<Summary, Input>("Stockroom sales chart", isSummary);
  const [busy, setBusy] = useState(false);

  if (state.status !== "ready") return <StateMessage state={state} what="sales" />;
  const { by, currency, rows, revenue } = state.data;

  const regroup = async (next: By) => {
    if (app === null || next === by) return;
    setBusy(true);
    try {
      const summary = await callTool(
        app,
        "get_sales_summary",
        { by: next, from: input?.from, to: input?.to, limit: input?.limit },
        isSummary,
      );
      setState({ status: "ready", data: summary });
      // Tell the model what the user is now looking at, without a chat message.
      await app.updateModelContext({
        content: [{ type: "text", text: `The user switched the sales chart to sales by ${next}.` }],
      });
    } catch (error) {
      setState({ status: "error", message: (error as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <main>
      <div className="row spread">
        <h1>Sales by {by}</h1>
        <span className="sub">
          {money(revenue, currency)} across these {rows.length}
          {input?.from || input?.to ? ` · ${input?.from ?? "start"} to ${input?.to ?? "now"}` : ""}
        </span>
      </div>
      <div className="row" role="group" aria-label="Group sales by" style={{ marginBottom: 10 }}>
        {GROUPINGS.map((g) => (
          <button key={g} type="button" aria-pressed={g === by} disabled={busy} onClick={() => void regroup(g)}>
            {g[0]!.toUpperCase() + g.slice(1)}
          </button>
        ))}
      </div>
      <BarChart
        rows={rows.map((row) => ({ label: labelOf(row, by), value: valueOf(row) }))}
        format="money"
        currency={currency}
        caption={`Sales by ${by}, in ${currency}`}
      />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
