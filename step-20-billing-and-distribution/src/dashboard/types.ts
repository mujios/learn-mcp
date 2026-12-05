/**
 * The dashboard's shape: shared by the server (which builds it) and the
 * dashboard widget (which draws it), so the two can't drift apart. Types
 * only: nothing here runs.
 *
 * A dashboard is a title, a period and a list of panels. Each panel is one
 * of six building blocks, the widget library:
 *   kpis     a row of KPI cards (a number, and its change on the period before)
 *   bars     a bar chart (history, ranking or forecast)
 *   table    a table of rows
 *   draft    the user's draft order (from their Durable Object)
 *   imports  the user's own bulk imports (from the queue's records)
 *   reports  the company's year-end report runs (from the Workflow's records)
 */
export type ValueFormat = "money" | "count" | "percent" | "text" | "date";

export type KpiItem = {
  label: string;
  value: number;
  format: Exclude<ValueFormat, "text" | "date">;
  /** Change on the previous period as a fraction (0.12 = up 12%); null when there's nothing to compare. */
  change: number | null;
};

export type BarRow = { label: string; value: number; projected?: boolean };

export type TableColumn = { key: string; label: string; format: ValueFormat };

export type DraftPanelData = {
  customer: string | null;
  lines: { product: string; quantity: number; amount: number }[];
  total: number;
  expires_at: string | null;
};

export type ImportItem = { import_id: string; status: string; total_rows: number; imported: number; failed: number; created_at: string };

export type ReportItem = { report_id: string; years: string; status: string; current_step: string; steps_done: number; steps_total: number; created_at: string };

export type Panel = { id: string; title: string; note?: string } & (
  | { kind: "kpis"; items: KpiItem[] }
  | { kind: "bars"; format: "money" | "count"; rows: BarRow[] }
  | { kind: "table"; columns: TableColumn[]; rows: Record<string, string | number | null>[] }
  | { kind: "draft"; draft: DraftPanelData | null }
  | { kind: "imports"; imports: ImportItem[] }
  | { kind: "reports"; reports: ReportItem[] }
);

export type Dashboard = {
  title: string;
  period: { from: string; to: string; label: string };
  currency: string;
  panels: Panel[];
};
