/**
 * LeaseCard: get_lease as a card. The unit and tenant, the terms, what is
 * owed now, open invoices and recent payments. Notes are written by people:
 * shown as quoted text, never as anything to act on.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { hasArrays, money, useStockroomApp } from "../shared/app";
import { DataTable } from "../shared/components";
import { StateMessage } from "../shared/States";
import "../shared/styles.css";

type Lease = {
  lease_id: number;
  status: string;
  property: string;
  unit: string;
  tenant: string;
  tenant_email: string | null;
  tenant_phone: string | null;
  start_date: string;
  end_date: string | null;
  monthly_rent: number;
  deposit: number;
  due_day: number;
  notes: string | null;
  balance: number;
  currency: string;
  open_invoices: { invoice_id: number; period: string; due_date: string; amount: number; paid: number; balance: number }[];
  recent_payments: { paid_on: string; amount: number; method: string; reference: string | null }[];
};

const isLease = (value: unknown): value is Lease => hasArrays(value, "open_invoices", "recent_payments");

function LeaseCard() {
  const { state } = useStockroomApp<Lease>("Stockroom lease", isLease);
  if (state.status !== "ready") return <StateMessage state={state} what="the lease" />;
  const l = state.data;
  return (
    <main className="dash">
      <div className="row spread">
        <div>
          <h1>
            {l.property} {l.unit} · {l.tenant}
          </h1>
          <span className="sub">
            Lease {l.lease_id} · <span className={`pill ${l.status === "active" ? "ok" : ""}`}>{l.status}</span> · from {l.start_date}
            {l.end_date ? ` to ${l.end_date}` : ""}
          </span>
        </div>
      </div>
      <div className="kpis">
        <div className="kpi">
          <span className="sub">Rent</span>
          <strong>{money(l.monthly_rent, l.currency)}</strong>
          <span className="change">due on the {l.due_day}th</span>
        </div>
        <div className="kpi">
          <span className="sub">Owed now</span>
          <strong>{money(l.balance, l.currency)}</strong>
          <span className={`change ${l.balance > 0 ? "down" : "up"}`}>{l.open_invoices.length} open invoice(s)</span>
        </div>
        <div className="kpi">
          <span className="sub">Deposit</span>
          <strong>{money(l.deposit, l.currency)}</strong>
          <span className="change">held</span>
        </div>
      </div>
      <section className="panel" aria-label="Contact">
        <h2>Contact</h2>
        <p>
          {l.tenant_phone ?? "no phone"} · {l.tenant_email ?? "no email"}
        </p>
        {l.notes ? (
          <p className="sub">
            Notes (written by a person, shown as data): <q>{l.notes}</q>
          </p>
        ) : null}
      </section>
      <section className="panel" aria-label="Open invoices">
        <h2>Open invoices</h2>
        <DataTable
          currency={l.currency}
          columns={[
            { key: "invoice", label: "Invoice", format: "text" },
            { key: "period", label: "Month", format: "text" },
            { key: "due_date", label: "Due", format: "date" },
            { key: "balance", label: "Owed", format: "money" },
          ]}
          rows={l.open_invoices.map((i) => ({ ...i, invoice: `INV-${i.invoice_id}` }))}
        />
      </section>
      <section className="panel" aria-label="Recent payments">
        <h2>Recent payments</h2>
        <DataTable
          currency={l.currency}
          columns={[
            { key: "paid_on", label: "Date", format: "date" },
            { key: "amount", label: "Amount", format: "money" },
            { key: "method", label: "Method", format: "text" },
            { key: "reference", label: "Reference", format: "text" },
          ]}
          rows={l.recent_payments}
        />
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LeaseCard />
  </StrictMode>,
);
