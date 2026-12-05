/**
 * TicketForm: open_ticket's form. The unit list and any prefill come from
 * the tool's result; Submit calls open_ticket again with the fields, through
 * the host, so the user's own token and company apply. The model is told
 * which ticket was opened. Nothing here sends a company or user ID.
 */
import { StrictMode, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { callTool, useStockroomApp } from "../shared/app";
import { StateMessage } from "../shared/States";
import "../shared/styles.css";

const PRIORITIES = ["low", "normal", "urgent"] as const;
type Priority = (typeof PRIORITIES)[number];
type UnitChoice = { unit: string; property: string; tenant: string | null };
type FormData = {
  form: true;
  prefill: { unit: string | null; property: string | null; title: string | null; description: string | null; priority: Priority };
  units: UnitChoice[];
};
type Opened = { form: false; ticket_id: number; unit: string; priority: Priority };
type TicketResult = FormData | Opened;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isResult = (v: unknown): v is TicketResult =>
  isRecord(v) && (v.form === false ? typeof v.ticket_id === "number" : v.form === true && Array.isArray(v.units));
const isOpened = (v: unknown): v is Opened => isResult(v) && v.form === false;

function Done({ opened }: { opened: Opened }) {
  return (
    <p className="notice success" role="status">
      Opened ticket #{opened.ticket_id} for {opened.unit} ({opened.priority}).
    </p>
  );
}

type AppHandle = ReturnType<typeof useStockroomApp<TicketResult>>["app"];

function Form({ app, data, onOpened }: { app: AppHandle; data: FormData; onOpened: (o: Opened) => Promise<void> }) {
  const start = data.units.findIndex((u) => u.unit === data.prefill.unit && (data.prefill.property === null || u.property === data.prefill.property));
  const [unitIndex, setUnitIndex] = useState(start >= 0 ? start : 0);
  const [title, setTitle] = useState(data.prefill.title ?? "");
  const [description, setDescription] = useState(data.prefill.description ?? "");
  const [priority, setPriority] = useState<Priority>(data.prefill.priority);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (data.units.length === 0) return <p className="notice">There are no units yet. Add a property and its units first.</p>;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (app === null) return;
    const unit = data.units[unitIndex]!;
    setBusy(true);
    setProblem(null);
    try {
      const opened = await callTool(app, "open_ticket", { unit: unit.unit, property: unit.property, title: title.trim(), description: description.trim(), priority }, isOpened);
      await onOpened(opened);
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="form" onSubmit={(e) => void submit(e)}>
      <label className="field">
        <span>Unit</span>
        <select value={unitIndex} onChange={(e) => setUnitIndex(Number(e.target.value))}>
          {data.units.map((u, i) => (
            <option key={`${u.property}/${u.unit}`} value={i}>
              {u.property} {u.unit}
              {u.tenant ? ` · ${u.tenant}` : " · vacant"}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Problem (a short title)</span>
        <input required minLength={3} maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Kitchen tap leaking" />
      </label>
      <label className="field">
        <span>Details</span>
        <textarea required maxLength={1000} rows={4} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What happened, since when, access notes" />
      </label>
      <label className="field">
        <span>Priority</span>
        <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </label>
      {problem ? (
        <p className="notice error" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="row">
        <button type="submit" className="primary" disabled={busy || title.trim().length < 3 || description.trim().length === 0}>
          {busy ? "Opening…" : "Open ticket"}
        </button>
      </div>
    </form>
  );
}

function TicketForm() {
  const { app, state, setState } = useStockroomApp<TicketResult>("Stockroom ticket form", isResult);
  if (state.status !== "ready") return <StateMessage state={state} what="the ticket form" />;
  const data = state.data;
  return (
    <main className="dash">
      <h1>New maintenance ticket</h1>
      {data.form ? (
        <Form
          app={app}
          data={data}
          onOpened={async (opened) => {
            setState({ status: "ready", data: opened });
            await app?.updateModelContext({
              content: [{ type: "text", text: `The user opened maintenance ticket #${opened.ticket_id} for ${opened.unit} (${opened.priority}) from the form.` }],
            });
          }}
        />
      ) : (
        <Done opened={data} />
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TicketForm />
  </StrictMode>,
);
