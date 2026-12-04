/**
 * TaskStatus: a sales-report run, live. It follows the run by calling
 * get_report_status through the host every few seconds: a progress bar while
 * the months are read, a Build / Don't build choice when a multi-year report
 * asks to be confirmed, then the finished report. Every call goes back to
 * our server with the user's own token, so it only ever shows their
 * company's run.
 */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, money, useStockroomApp } from "../shared/app";
import { StateMessage } from "../shared/States";
import "../shared/styles.css";

type Named = { name: string; revenue: number };
type Report = {
  report_id: string;
  year: number;
  to_year: number;
  status: string;
  current_step: string;
  steps_done: number;
  steps_total: number;
  reason: string | null;
  summary: { revenue: number; orders: number; months: { month: string; revenue: number }[]; top_products: Named[]; top_customers: Named[] } | null;
};
type Started = { report_id: string };

const isStarted = (v: unknown): v is Started => typeof v === "object" && v !== null && typeof (v as Started).report_id === "string";
const isReport = (v: unknown): v is Report => isStarted(v) && typeof (v as Report).status === "string";
const FINAL = new Set(["awaiting_approval", "published", "refused", "expired", "failed", "cancelled"]);
const POLL_MS = 3000;
const CURRENCY = "PKR";

function TaskStatus() {
  const { app, state } = useStockroomApp<Started>("Stockroom report progress", isStarted);
  const [report, setReport] = useState<Report | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [answering, setAnswering] = useState(false);
  const reportId = state.status === "ready" ? state.data.report_id : null;

  useEffect(() => {
    if (app === null || reportId === null) return;
    let stopped = false;
    const poll = async () => {
      try {
        const next = await callTool(app, "get_report_status", { report_id: reportId }, isReport);
        if (stopped) return;
        setReport(next);
        if (!FINAL.has(next.status)) setTimeout(() => void poll(), POLL_MS);
      } catch (error) {
        if (!stopped) setProblem((error as Error).message);
      }
    };
    void poll();
    return () => {
      stopped = true;
    };
  }, [app, reportId]);

  if (state.status !== "ready") return <StateMessage state={state} what="the report" />;
  if (problem !== null) return <p className="notice error" role="alert">{problem}</p>;
  if (report === null) return <p className="notice" aria-live="polite">Starting the report…</p>;

  const years = report.to_year > report.year ? `${report.year}–${report.to_year}` : `${report.year}`;
  const percent = report.steps_total > 0 ? Math.round((report.steps_done / report.steps_total) * 100) : 0;

  const answer = async (build: boolean) => {
    if (app === null) return;
    setAnswering(true);
    try {
      await callTool(app, "confirm_report_size", { report_id: report.report_id, build }, (v): v is object => typeof v === "object");
      // The polling loop above keeps going and picks up the next state.
      setReport({ ...report, status: build ? "running" : "cancelled", current_step: build ? "confirmed" : "cancelled" });
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setAnswering(false);
    }
  };

  return (
    <main>
      <div className="row spread">
        <h1>Sales report {years}</h1>
        <span className="sub">{report.report_id}</span>
      </div>

      {report.status === "running" && (
        <div aria-live="polite">
          <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label="Months read"
            style={{ background: "var(--bg-soft)", borderRadius: 6, height: 10, margin: "8px 0" }}>
            <span style={{ display: "block", height: "100%", width: `${percent}%`, background: "var(--accent)", borderRadius: 6 }} />
          </div>
          <p className="sub">{report.current_step}</p>
        </div>
      )}

      {report.status === "awaiting_input" && (
        <div className="notice">
          <p style={{ marginTop: 0 }}>This report covers {report.to_year - report.year + 1} years ({report.steps_total} months). Build it?</p>
          <div className="row">
            <button type="button" className="primary" disabled={answering} onClick={() => void answer(true)}>Build it</button>
            <button type="button" disabled={answering} onClick={() => void answer(false)}>Don't build</button>
          </div>
        </div>
      )}

      {report.summary !== null && (
        <>
          <p className={`notice ${report.status === "published" ? "success" : ""}`}>
            {report.status === "published" ? "Published." : report.status === "awaiting_approval" ? "Built. It waits for an admin's approval." : `Status: ${report.status}.`}
          </p>
          <div className="row spread">
            <strong>{money(report.summary.revenue, CURRENCY)}</strong>
            <span className="sub">{report.summary.orders} orders</span>
          </div>
          <table style={{ marginTop: 8 }}>
            <thead><tr><th scope="col">Top products</th><th scope="col" className="num">Revenue</th></tr></thead>
            <tbody>
              {report.summary.top_products.map((p) => (
                <tr key={p.name}><td>{p.name}</td><td className="num">{money(p.revenue, CURRENCY)}</td></tr>
              ))}
            </tbody>
          </table>
          <table style={{ marginTop: 8 }}>
            <thead><tr><th scope="col">Top customers</th><th scope="col" className="num">Revenue</th></tr></thead>
            <tbody>
              {report.summary.top_customers.map((c) => (
                <tr key={c.name}><td>{c.name}</td><td className="num">{money(c.revenue, CURRENCY)}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {(report.status === "cancelled" || report.status === "failed" || report.status === "refused" || report.status === "expired") && (
        <p className="notice error" role="status">{report.reason ?? `The report was ${report.status}.`}</p>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
