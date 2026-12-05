/**
 * The dashboard's shape: shared by the server (which builds it) and the
 * dashboard widget (which draws it), so the two can't drift apart. Types
 * only: nothing here runs.
 *
 * A dashboard is a title, an "as of" stamp and a list of panels. Each panel is
 * one of three building blocks, the widget library:
 *   kpis     a row of KPI cards (a number, and its change on last month)
 *   bars     a bar chart (collections by month, occupancy by property)
 *   table    a table of rows (arrears, vacant units, tickets, leases ending)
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

export type Panel = { id: string; title: string; note?: string } & (
  | { kind: "kpis"; items: KpiItem[] }
  | { kind: "bars"; format: "money" | "count"; rows: BarRow[] }
  | { kind: "table"; columns: TableColumn[]; rows: Record<string, string | number | null>[] }
);

export type Dashboard = {
  title: string;
  period: { from: string; to: string; label: string };
  currency: string;
  panels: Panel[];
};
