/**
 * OrdersTable: the result of list_orders as a table. "Load more" fetches the
 * next page with the same filters, and clicking an order shows its lines
 * (get_order). Both calls go through the host to our server, which checks
 * the user's company again on each one.
 */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, hasArrays, money, useStockroomApp } from "../shared/app";
import { StateMessage } from "../shared/States";
import "../shared/styles.css";

type Order = { order_ref: string; order_date: string; customer: string; city: string; lines: number; total: number };
type Page = { orders: Order[]; nextCursor: string | null; currency: string };
type OrderLine = { line_no: number; product: string; quantity: number; unit_price: number; amount: number };
type OrderDetail = { order_ref: string; lines: OrderLine[] };

const isPage = (value: unknown): value is Page => hasArrays(value, "orders");
const isDetail = (value: unknown): value is OrderDetail => hasArrays(value, "lines");

function OrdersTable() {
  const { app, state, input, setState } = useStockroomApp<Page>("Stockroom orders", isPage);
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, OrderDetail | string>>({});

  if (state.status !== "ready") return <StateMessage state={state} what="orders" />;
  const { orders, nextCursor, currency } = state.data;

  const loadMore = async () => {
    if (app === null || nextCursor === null) return;
    setLoadingMore(true);
    try {
      // The same filters the model used, plus the cursor for the next page.
      const next = await callTool(app, "list_orders", { ...(input ?? {}), cursor: nextCursor }, isPage);
      setState({ status: "ready", data: { ...next, orders: [...orders, ...next.orders] } });
    } catch (error) {
      setState({ status: "error", message: (error as Error).message });
    } finally {
      setLoadingMore(false);
    }
  };

  const toggle = async (ref: string) => {
    setOpen(open === ref ? null : ref);
    if (app === null || details[ref] !== undefined) return;
    try {
      const detail = await callTool(app, "get_order", { order_ref: ref }, isDetail);
      setDetails((d) => ({ ...d, [ref]: detail }));
    } catch (error) {
      setDetails((d) => ({ ...d, [ref]: (error as Error).message }));
    }
  };

  if (orders.length === 0) return <p className="notice">No orders match.</p>;

  return (
    <main>
      <div className="row spread">
        <h1>Orders</h1>
        <span className="sub">
          {orders.length} shown · amounts in {currency}
        </span>
      </div>
      <table>
        <caption className="visually-hidden">Orders, newest first. Select an order to see its lines.</caption>
        <thead>
          <tr>
            <th scope="col">Order</th>
            <th scope="col">Date</th>
            <th scope="col">Customer</th>
            <th scope="col" className="num">Lines</th>
            <th scope="col" className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {orders.flatMap((o) => {
            const detail = details[o.order_ref];
            const rows = [
              <tr
                key={o.order_ref}
                className="clickable"
                tabIndex={0}
                aria-expanded={open === o.order_ref}
                onClick={() => void toggle(o.order_ref)}
                onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), void toggle(o.order_ref))}
              >
                <td>{o.order_ref}</td>
                <td>{o.order_date}</td>
                <td>
                  {o.customer} <span className="sub">{o.city}</span>
                </td>
                <td className="num">{o.lines}</td>
                <td className="num">{money(o.total, currency)}</td>
              </tr>,
            ];
            if (open === o.order_ref) {
              rows.push(
                <tr key={`${o.order_ref}-detail`} className="detail">
                  <td colSpan={5}>
                    {detail === undefined && "Loading lines…"}
                    {typeof detail === "string" && <span className="notice error">{detail}</span>}
                    {typeof detail === "object" &&
                      detail.lines.map((l) => (
                        <div key={l.line_no} className="row spread">
                          <span>
                            {l.quantity} × {l.product} <span className="sub">at {money(l.unit_price, currency)}</span>
                          </span>
                          <span className="num">{money(l.amount, currency)}</span>
                        </div>
                      ))}
                  </td>
                </tr>,
              );
            }
            return rows;
          })}
        </tbody>
      </table>
      {nextCursor !== null && (
        <div className="row" style={{ marginTop: 10 }}>
          <button type="button" onClick={() => void loadMore()} disabled={loadingMore}>
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
