/**
 * PlanUsage: get_my_plan as a small card. The plan, this month's usage as
 * bars against each limit, and what the bigger plans add. Deliberately NO
 * checkout or card form: paying happens on Stripe's own page, opened from
 * the chat (upgrade_plan), never inside a widget. Refresh calls get_my_plan
 * again through the host, handy straight after paying.
 */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, hasArrays, useStockroomApp } from "../shared/app";
import { DataTable } from "../shared/components";
import { StateMessage } from "../shared/States";
import "../shared/styles.css";

type Usage = { meter: string; label: string; used: number; limit: number };
type Upgrade = { plan_id: string; name: string; price_usd_cents: number; monthly_tool_calls: number; monthly_heavy_jobs: number; max_members: number };
type PlanData = {
  company: string;
  plan: { plan_id: string; name: string; price_usd_cents: number; status: string; current_period_end: string | null };
  month: string;
  resets_on: string;
  usage: Usage[];
  upgrades: Upgrade[];
  can_upgrade: boolean;
  pricing_url: string;
};

const isPlan = (value: unknown): value is PlanData => hasArrays(value, "usage", "upgrades");

function UsageBar({ item }: { item: Usage }) {
  const share = item.limit === 0 ? 1 : Math.min(1, item.used / item.limit);
  const tone = share >= 1 ? "var(--danger)" : share >= 0.8 ? "var(--accent)" : "var(--success)";
  return (
    <div className="bar-row" style={{ gridTemplateColumns: "minmax(90px, 30%) 1fr auto" }}>
      <span>{item.label}</span>
      <span
        className="bar-track"
        role="progressbar"
        aria-label={item.label}
        aria-valuemin={0}
        aria-valuemax={item.limit}
        aria-valuenow={item.used}
      >
        <span className="bar-fill" style={{ width: `${share * 100}%`, background: tone }} />
      </span>
      <span className="num sub">
        {item.used.toLocaleString()} / {item.limit.toLocaleString()}
      </span>
    </div>
  );
}

function PlanUsage() {
  const { app, state, setState } = useStockroomApp<PlanData>("Stockroom plan", isPlan);
  const [busy, setBusy] = useState(false);
  if (state.status !== "ready") return <StateMessage state={state} what="your plan" />;
  const d = state.data;

  const refresh = async () => {
    if (app === null) return;
    setBusy(true);
    try {
      setState({ status: "ready", data: await callTool(app, "get_my_plan", {}, isPlan) });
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
          <h1>
            {d.company}: {d.plan.name} plan
          </h1>
          <span className="sub">
            {d.plan.price_usd_cents === 0 ? "Free" : `$${d.plan.price_usd_cents / 100} a month`}
            {d.plan.status === "active" ? "" : ` · ${d.plan.status.replace("_", " ")}`} · limits reset on {d.resets_on}
          </span>
        </div>
        <button type="button" onClick={() => void refresh()} disabled={busy}>
          Refresh
        </button>
      </div>
      <section className="panel" aria-label="This month">
        <h2>This month ({d.month})</h2>
        <div className="bars">
          {d.usage.map((u) => (
            <UsageBar key={u.meter} item={u} />
          ))}
        </div>
      </section>
      {d.upgrades.length > 0 ? (
        <section className="panel" aria-label="Bigger plans">
          <h2>Bigger plans</h2>
          <DataTable
            currency="USD"
            columns={[
              { key: "name", label: "Plan", format: "text" },
              { key: "price", label: "Per month", format: "money" },
              { key: "monthly_tool_calls", label: "Tool calls", format: "count" },
              { key: "monthly_heavy_jobs", label: "Heavy jobs", format: "count" },
              { key: "max_members", label: "Members", format: "count" },
            ]}
            rows={d.upgrades.map((u) => ({ ...u, price: u.price_usd_cents / 100 }))}
          />
          <p className="sub">
            {d.can_upgrade
              ? 'To upgrade, ask in the chat ("upgrade to Pro"). You pay on Stripe\'s page, not here.'
              : "Only an admin of your company can upgrade."}
          </p>
        </section>
      ) : null}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanUsage />
  </StrictMode>,
);
