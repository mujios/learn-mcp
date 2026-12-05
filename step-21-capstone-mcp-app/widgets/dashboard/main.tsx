/**
 * PortfolioDashboard: draws whatever portfolio_dashboard returned, panel by
 * panel, in the order the model chose. Refresh calls portfolio_dashboard
 * again (same panels) through the host, so the user's own token and company
 * apply, and tells the model the numbers were refreshed.
 */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Dashboard, Panel } from "../../src/ui/types";
import { callTool, hasArrays, useStockroomApp } from "../shared/app";
import { BarChart, DataTable, KpiCards, Section } from "../shared/components";
import { StateMessage } from "../shared/States";
import "../shared/styles.css";

type Input = { panels?: string[]; title?: string; limit?: number };

const isDashboard = (value: unknown): value is Dashboard => hasArrays(value, "panels");

function PanelView({ panel, currency }: { panel: Panel; currency: string }) {
  switch (panel.kind) {
    case "kpis":
      return <KpiCards items={panel.items} currency={currency} />;
    case "bars":
      return <BarChart rows={panel.rows} format={panel.format} currency={currency} caption={`${panel.title}${panel.format === "money" ? `, in ${currency}` : ""}`} />;
    case "table":
      return <DataTable columns={panel.columns} rows={panel.rows} currency={currency} />;
  }
}

function PortfolioDashboard() {
  const { app, state, input, setState } = useStockroomApp<Dashboard, Input>("Stockroom Lettings dashboard", isDashboard);
  const [busy, setBusy] = useState(false);

  if (state.status !== "ready") return <StateMessage state={state} what="your dashboard" />;
  const dashboard = state.data;

  const refresh = async () => {
    if (app === null) return;
    setBusy(true);
    try {
      const fresh = await callTool(
        app,
        "portfolio_dashboard",
        { panels: dashboard.panels.map((p) => p.id), title: input?.title ?? dashboard.title, limit: input?.limit },
        isDashboard,
      );
      setState({ status: "ready", data: fresh });
      await app.updateModelContext({
        content: [{ type: "text", text: `The user refreshed the dashboard (${fresh.period.label}).` }],
      });
    } catch (error) {
      setState({ status: "error", message: (error as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="dash">
      <div className="row spread">
        <div>
          <h1>{dashboard.title}</h1>
          <span className="sub">{dashboard.period.label}</span>
        </div>
        <button type="button" disabled={busy} onClick={() => void refresh()}>
          {busy ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      {dashboard.panels.map((panel) => (
        <Section key={panel.id} title={panel.title} note={panel.note}>
          <PanelView panel={panel} currency={dashboard.currency} />
        </Section>
      ))}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PortfolioDashboard />
  </StrictMode>,
);
