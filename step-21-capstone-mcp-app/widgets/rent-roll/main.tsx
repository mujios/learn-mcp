/**
 * RentRoll: rent_roll as a table. Who paid, who owes, who is overdue, for
 * one month, overdue first. The arrows move a month back or forward by
 * calling rent_roll again through the host (the user's own token and company).
 */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, hasArrays, money, useStockroomApp } from "../shared/app";
import { StateMessage } from "../shared/States";
import "../shared/styles.css";

type Row = {
  lease_id: number;
  invoice_id: number | null;
  property: string;
  unit: string;
  tenant: string;
  rent: number;
  due_date: string | null;
  paid: number;
  balance: number;
  days_overdue: number;
  status: string;
};
type RentRollData = { month: string; currency: string; grace_days: number; due: number; paid: number; rows: Row[] };

const isRoll = (value: unknown): value is RentRollData => hasArrays(value, "rows");
const PILL: Record<string, string> = { paid: "ok", overdue: "bad" };

function shift(month: string, by: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 7);
}

function RentRoll() {
  const { app, state, setState } = useStockroomApp<RentRollData>("Stockroom rent roll", isRoll);
  const [busy, setBusy] = useState(false);
  if (state.status !== "ready") return <StateMessage state={state} what="the rent roll" />;
  const d = state.data;
  const overdue = d.rows.filter((r) => r.status === "overdue");

  const go = async (month: string) => {
    if (app === null) return;
    setBusy(true);
    try {
      setState({ status: "ready", data: await callTool(app, "rent_roll", { month }, isRoll) });
      await app.updateModelContext({ content: [{ type: "text", text: `The user is now looking at the rent roll for ${month}.` }] });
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
          <h1>Rent roll · {d.month}</h1>
          <span className="sub">
            {money(d.paid, d.currency)} of {money(d.due, d.currency)} collected · {overdue.length} overdue (after {d.grace_days} grace days)
          </span>
        </div>
        <div className="row" role="group" aria-label="Month">
          <button type="button" disabled={busy} onClick={() => void go(shift(d.month, -1))} aria-label="Previous month">
            ←
          </button>
          <button type="button" disabled={busy} onClick={() => void go(shift(d.month, 1))} aria-label="Next month">
            →
          </button>
        </div>
      </div>
      {d.rows.length === 0 ? (
        <p className="notice">No leases in this month.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Unit</th>
                <th>Tenant</th>
                <th className="num">Rent</th>
                <th className="num">Paid</th>
                <th className="num">Owed</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {d.rows.map((r) => (
                <tr key={r.lease_id}>
                  <td>
                    {r.property} {r.unit}
                  </td>
                  <td>{r.tenant}</td>
                  <td className="num">{money(r.rent, d.currency)}</td>
                  <td className="num">{money(r.paid, d.currency)}</td>
                  <td className="num">{r.balance > 0 ? money(r.balance, d.currency) : "–"}</td>
                  <td>
                    <span className={`pill ${PILL[r.status] ?? ""}`}>{r.status}</span>
                    {r.days_overdue > 0 ? <span className="sub"> {r.days_overdue}d</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RentRoll />
  </StrictMode>,
);
