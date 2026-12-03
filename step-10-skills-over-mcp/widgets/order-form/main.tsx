/**
 * OrderForm: open_order_form returns the company's customers and catalog,
 * plus anything the model already understood ("10 bags of rice for Lahore
 * Mart"), so the form starts filled in. The person checks it and presses
 * "Place order"; only then does the widget call create_order through the
 * host. That click is the confirmation: the model never places the order.
 */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, hasArrays, money, useStockroomApp } from "../shared/app";
import { StateMessage } from "../shared/States";
import "../shared/styles.css";

type Customer = { name: string; email: string; city: string };
type Product = { name: string; sku: string | null; category: string; list_price: number };
type Line = { product: string; quantity: number };
type FormData = { customers: Customer[]; products: Product[]; currency: string; customer_email: string | null; lines: Line[] };
type Created = { order_ref: string; order_date: string; customer: string; total: number; lines: unknown[] };

const isFormData = (value: unknown): value is FormData => hasArrays(value, "customers", "products", "lines");
const isCreated = (value: unknown): value is Created =>
  hasArrays(value, "lines") && typeof (value as Created).order_ref === "string";

const MAX_LINES = 20;
const MAX_QUANTITY = 10_000;

type Submit = { status: "idle" } | { status: "saving" } | { status: "done"; order: Created } | { status: "error"; message: string };

function OrderForm() {
  const { app, state } = useStockroomApp<FormData>("Stockroom order form", isFormData);
  const [email, setEmail] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [submit, setSubmit] = useState<Submit>({ status: "idle" });

  // Start from what the model filled in, once the data arrives.
  const data = state.status === "ready" ? state.data : null;
  useEffect(() => {
    if (data === null) return;
    setEmail(data.customer_email ?? "");
    if (data.lines.length > 0) setLines(data.lines.slice(0, MAX_LINES));
  }, [data]);

  if (data === null) return <StateMessage state={state} what="the order form" />;
  const { customers, products, currency } = data;

  if (submit.status === "done") {
    const { order } = submit;
    return (
      <p className="notice success" role="status">
        Order <strong>{order.order_ref}</strong> placed for {order.customer} on {order.order_date}: {order.lines.length}{" "}
        line(s), {money(order.total, currency)}.
      </p>
    );
  }

  const priceOf = (name: string) => products.find((p) => p.name === name)?.list_price ?? 0;
  const chosen = lines.filter((l) => l.product !== "");
  const total = chosen.reduce((sum, l) => sum + priceOf(l.product) * l.quantity, 0);
  const duplicate = new Set(chosen.map((l) => l.product)).size !== chosen.length;
  const valid =
    email !== "" && chosen.length > 0 && !duplicate && chosen.every((l) => l.quantity >= 1 && l.quantity <= MAX_QUANTITY);

  const update = (index: number, change: Partial<Line>) =>
    setLines((all) => all.map((line, i) => (i === index ? { ...line, ...change } : line)));

  const place = async () => {
    if (app === null || !valid) return;
    setSubmit({ status: "saving" });
    try {
      // Through the host, with the user's own token: the server re-checks the
      // company and prices the lines from the catalog itself.
      const order = await callTool(app, "create_order", { customer_email: email, lines: chosen }, isCreated);
      setSubmit({ status: "done", order });
      await app.updateModelContext({
        content: [
          {
            type: "text",
            text: `The user placed order ${order.order_ref} from the order form (total ${order.total} ${currency}).`,
          },
        ],
      });
    } catch (error) {
      setSubmit({ status: "error", message: (error as Error).message });
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void place();
      }}
    >
      <h1>New order</h1>
      <label className="row" style={{ marginBottom: 10 }}>
        <span style={{ minWidth: 70 }}>Customer</span>
        <select value={email} onChange={(e) => setEmail(e.target.value)} required style={{ flex: 1 }}>
          <option value="">Choose a customer…</option>
          {customers.map((c) => (
            <option key={c.email} value={c.email}>
              {c.name} ({c.city})
            </option>
          ))}
        </select>
      </label>

      <table>
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col" className="num">
              Quantity
            </th>
            <th scope="col" className="num">
              Amount
            </th>
            <th>
              <span className="visually-hidden">Remove</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line, i) => (
            <tr key={i}>
              <td>
                <select
                  aria-label={`Product for line ${i + 1}`}
                  value={line.product}
                  onChange={(e) => update(i, { product: e.target.value })}
                  style={{ width: "100%" }}
                >
                  <option value="">Choose a product…</option>
                  {products.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name} · {money(p.list_price, currency)}
                    </option>
                  ))}
                </select>
              </td>
              <td className="num">
                <input
                  aria-label={`Quantity for line ${i + 1}`}
                  type="number"
                  min={1}
                  max={MAX_QUANTITY}
                  value={line.quantity}
                  onChange={(e) => update(i, { quantity: Math.trunc(Number(e.target.value)) })}
                  style={{ width: 80 }}
                />
              </td>
              <td className="num">{line.product ? money(priceOf(line.product) * line.quantity, currency) : "–"}</td>
              <td>
                <button
                  type="button"
                  aria-label={`Remove line ${i + 1}`}
                  disabled={lines.length === 1}
                  onClick={() => setLines((all) => all.filter((_, j) => j !== i))}
                >
                  ×
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="row spread" style={{ marginTop: 10 }}>
        <button
          type="button"
          disabled={lines.length >= MAX_LINES}
          onClick={() => setLines((all) => [...all, { product: "", quantity: 1 }])}
        >
          Add a line
        </button>
        <strong className="num">Total {money(total, currency)}</strong>
      </div>
      <p className="sub">Prices are today's catalog prices; the server sets them when the order is placed.</p>
      {duplicate && <p className="notice error">List each product once, with its total quantity.</p>}
      {submit.status === "error" && (
        <p className="notice error" role="alert">
          {submit.message}
        </p>
      )}
      <button type="submit" className="primary" disabled={!valid || submit.status === "saving"}>
        {submit.status === "saving" ? "Placing order…" : "Place order"}
      </button>
    </form>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
