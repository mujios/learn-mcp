/**
 * SalesDashboard: draws whatever show_dashboard returned, panel by panel, in
 * the order the model chose, from the widget library. The period buttons
 * call show_dashboard again (same panels) through the host, so the user's
 * own token and company apply, and tell the model what changed.
 */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Dashboard, Panel } from "../../src/dashboard/types";
import { callTool, hasArrays, useStockroomApp } from "../shared/app";
import { BarChart, DataTable, DraftCard, ImportList, KpiCards, ReportList, Section } from "../shared/components";
import { StateMessage } from "../shared/States";
import "../shared/styles.css";

type Input = { panels?: string[]; period?: string; title?: string; limit?: number; from?: string; to?: string };

const PERIODS = [
  ["this_month", "This month"],
  ["last_quarter", "Last quarter"],
  ["this_year", "This year"],
  ["last_12_months", "12 months"],
] as const;

const isDashboard = (value: unknown): value is Dashboard => hasArrays(value, "panels");

function PanelView({ panel, currency }: { panel: Panel; currency: string }) {
  switch (panel.kind) {
    case "kpis":
      return <KpiCards items={panel.items} currency={currency} />;
    case "bars":
      return <BarChart rows={panel.rows} format={panel.format} currency={currency} caption={`${panel.title}, in ${currency}`} />;
    case "table":
      return <DataTable columns={panel.columns} rows={panel.rows} currency={currency} />;
    case "draft":
      return <DraftCard draft={panel.draft} currency={currency} />;
    case "imports":
      return <ImportList imports={panel.imports} />;
    case "reports":
      return <ReportList reports={panel.reports} />;
  }
}

function SalesDashboard() {
  const { app, state, input, setState } = useStockroomApp<Dashboard, Input>("Stockroom dashboard", isDashboard);
  const [busy, setBusy] = useState(false);
  const [period, setPeriod] = useState<string | null>(null);

  if (state.status !== "ready") return <StateMessage state={state} what="your dashboard" />;
  const dashboard = state.data;
  const active = period ?? (input?.from ? null : (input?.period ?? "last_12_months"));

  const switchTo = async (next: string, label: string) => {
    if (app === null || next === active) return;
    setBusy(true);
    try {
      const fresh = await callTool(
        app,
        "show_dashboard",
        { panels: dashboard.panels.map((p) => p.id), period: next, title: input?.title, limit: input?.limit },
        isDashboard,
      );
      setState({ status: "ready", data: fresh });
      setPeriod(next);
      await app.updateModelContext({
        content: [{ type: "text", text: `The user switched the dashboard to ${label.toLowerCase()} (${fresh.period.from} to ${fresh.period.to}).` }],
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
          <span className="sub">
            {dashboard.period.label} · {dashboard.period.from} to {dashboard.period.to}
          </span>
        </div>
        <div className="row" role="group" aria-label="Period">
          {PERIODS.map(([value, label]) => (
            <button key={value} type="button" aria-pressed={value === active} disabled={busy} onClick={() => void switchTo(value, label)}>
              {label}
            </button>
          ))}
        </div>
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
    <SalesDashboard />
  </StrictMode>,
);
