/**
 * The Stockroom widget library (step 19): small building blocks with the
 * same props style and the host's theme (styles.css), composed by the
 * dashboard and reused by the single-purpose widgets.
 *
 *   KpiCards   numbers with their change on the period before
 *   BarChart   ranked or monthly values; projected bars are hatched
 *   DataTable  rows with typed columns (money, count, date, text)
 *
 * Everything is plain HTML and CSS: no chart library, nothing fetched, and a
 * screen reader gets every number (charts carry a hidden table).
 */
import type { ReactNode } from "react";
import type { BarRow, KpiItem, TableColumn, ValueFormat } from "../../src/ui/types";
import { money } from "./app";

/** One value, formatted for its column or card. */
export function formatValue(value: unknown, format: ValueFormat, currency: string): string {
  if (value === null || value === undefined || value === "") return "–";
  if (format === "money") return money(Number(value), currency);
  if (format === "count") return Number(value).toLocaleString();
  if (format === "percent") return `${Math.round(Number(value) * 100)}%`;
  if (format === "date") return String(value).slice(0, 10);
  return String(value);
}

/** A titled block on the dashboard. */
export function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="panel" aria-label={title}>
      <h2>{title}</h2>
      {children}
      {note ? <p className="sub">{note}</p> : null}
    </section>
  );
}

export function KpiCards({ items, currency }: { items: KpiItem[]; currency: string }) {
  return (
    <div className="kpis">
      {items.map((k) => {
        const up = k.change !== null && k.change > 0;
        const down = k.change !== null && k.change < 0;
        return (
          <div key={k.label} className="kpi">
            <span className="sub">{k.label}</span>
            <strong>{formatValue(k.value, k.format, currency)}</strong>
            <span className={`change ${up ? "up" : down ? "down" : ""}`}>
              {k.change === null ? "no earlier data" : `${up ? "▲" : down ? "▼" : "■"} ${Math.abs(Math.round(k.change * 100))}% vs before`}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function BarChart({ rows, format, currency, caption }: { rows: BarRow[]; format: "money" | "count"; currency: string; caption: string }) {
  if (rows.length === 0) return <p className="notice">No data in this period.</p>;
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <>
      <div aria-hidden="true" className="bars">
        {rows.map((r) => (
          <div key={r.label} className="bar-row">
            <span className="bar-label" title={r.label}>
              {r.label}
              {r.projected ? " *" : ""}
            </span>
            <span className="bar-track">
              <span className={`bar-fill${r.projected ? " projected" : ""}`} style={{ width: `${(r.value / max) * 100}%` }} />
            </span>
            <span className="num sub">{formatValue(r.value, format, currency)}</span>
          </div>
        ))}
      </div>
      <table className="visually-hidden">
        <caption>{caption}</caption>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label}>
              <th scope="row">
                {r.label}
                {r.projected ? " (projected)" : ""}
              </th>
              <td>{r.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function DataTable({ columns, rows, currency }: { columns: TableColumn[]; rows: Record<string, string | number | null>[]; currency: string }) {
  if (rows.length === 0) return <p className="notice">Nothing to show for this period.</p>;
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} className={c.format === "money" || c.format === "count" ? "num" : undefined}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={`${String(row[columns[0]?.key ?? ""])}-${i}`}>
              {columns.map((c) => (
                <td key={c.key} className={c.format === "money" || c.format === "count" ? "num" : undefined}>
                  {formatValue(row[c.key], c.format, currency)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
