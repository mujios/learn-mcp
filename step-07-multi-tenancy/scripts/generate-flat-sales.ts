/**
 * Writes db/migrations/001_staging_flat_sales.sql: a year of the demo
 * company's sales as one flat spreadsheet, the way Stockroom's customers
 * export it. Every row repeats the customer's and the product's details, and
 * it contains the mess real spreadsheets have, on purpose:
 *
 *   - Karachi Foods appears with two cities (someone typed Hyderabad).
 *   - Lahore Mart's email is typed in two different cases.
 *   - Green Tea is filed under two categories.
 *   - Every price went up on 1 July, so one product has two prices.
 *   - A few rows squeeze several products into one cell ("A; B").
 *
 * The output is fixed (a seeded random generator), so the committed SQL file
 * only changes when this script changes. Run: yarn db:generate-flat-sales
 */
import { writeFileSync } from "node:fs";

/** A small, seeded random number generator (mulberry32), so every run is identical. */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = seeded(20251201);
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;

type Customer = { name: string; email: string; city: string };
const CUSTOMERS: readonly Customer[] = [
  { name: "Karachi Foods", email: "buying@karachifoods.pk", city: "Karachi" },
  { name: "Lahore Mart", email: "orders@lahoremart.pk", city: "Lahore" },
  { name: "Capital Grocers", email: "hello@capitalgrocers.pk", city: "Islamabad" },
  { name: "Faisal Super Store", email: "faisal@faisalstore.pk", city: "Faisalabad" },
  { name: "Peshawar Traders", email: "info@peshawartraders.pk", city: "Peshawar" },
  { name: "Multan Wholesale", email: "accounts@multanwholesale.pk", city: "Multan" },
  { name: "Quetta Corner Shop", email: "owner@quettacorner.pk", city: "Quetta" },
  { name: "Sindh Daily Needs", email: "purchase@sindhdaily.pk", city: "Hyderabad" },
  { name: "Clifton Convenience", email: "manager@cliftonconvenience.pk", city: "Karachi" },
  { name: "Gulberg Pantry", email: "team@gulbergpantry.pk", city: "Lahore" },
  { name: "Blue Area Mini Mart", email: "orders@blueareamart.pk", city: "Islamabad" },
  { name: "Saddar Bazaar Stores", email: "saddar@bazaarstores.pk", city: "Rawalpindi" },
  { name: "Model Town Grocers", email: "mtg@modeltowngrocers.pk", city: "Lahore" },
  { name: "Defence Fresh", email: "fresh@defencefresh.pk", city: "Karachi" },
  { name: "Canal View Store", email: "canalview@store.pk", city: "Faisalabad" },
  { name: "Hayatabad Market", email: "sales@hayatabadmarket.pk", city: "Peshawar" },
  { name: "Cantt Provisions", email: "cantt@provisions.pk", city: "Multan" },
  { name: "Murree Road Mart", email: "murreeroad@mart.pk", city: "Rawalpindi" },
];

type Product = { name: string; category: string; price: number };
const PRODUCTS: readonly Product[] = [
  { name: "Basmati Rice 5kg", category: "Pantry", price: 2450 },
  { name: "Cooking Oil 3L", category: "Pantry", price: 1890 },
  { name: "Chakki Atta 10kg", category: "Pantry", price: 1650 },
  { name: "Red Lentils 1kg", category: "Pantry", price: 420 },
  { name: "Black Tea 900g", category: "Beverages", price: 1480 },
  { name: "Green Tea 100g", category: "Beverages", price: 390 },
  { name: "Mango Juice 1L", category: "Beverages", price: 310 },
  { name: "Mineral Water 1.5L x6", category: "Beverages", price: 540 },
  { name: "Salted Crisps 150g", category: "Snacks", price: 180 },
  { name: "Chocolate Biscuits 12pk", category: "Snacks", price: 360 },
  { name: "Roasted Peanuts 500g", category: "Snacks", price: 520 },
  { name: "UHT Milk 1L x12", category: "Dairy", price: 3240 },
  { name: "Plain Yogurt 1kg", category: "Dairy", price: 330 },
  { name: "Cheddar Cheese 400g", category: "Dairy", price: 1150 },
  { name: "Laundry Powder 2kg", category: "Household", price: 980 },
  { name: "Dishwashing Liquid 1L", category: "Household", price: 450 },
  { name: "Toilet Rolls 12pk", category: "Household", price: 1260 },
  { name: "Bath Soap 4pk", category: "Personal Care", price: 520 },
  { name: "Shampoo 400ml", category: "Personal Care", price: 790 },
  { name: "Toothpaste 150g", category: "Personal Care", price: 280 },
];

/** Prices rose 8% on 1 July: one product, two prices, in the same spreadsheet. */
const priceOn = (product: Product, date: string) =>
  date >= "2026-07-01" ? Math.round(product.price * 1.08) : product.price;

type Row = {
  orderRef: string;
  orderDate: string;
  customerName: string;
  customerEmail: string;
  customerCity: string;
  productName: string;
  category: string;
  unitPrice: string;
  quantity: string;
};

const rows: Row[] = [];
const start = Date.UTC(2025, 11, 1); // 1 Dec 2025
const DAY = 86_400_000;
const ORDERS = 240;

for (let n = 0; n < ORDERS; n++) {
  // Spread orders over the year, a little busier towards the end.
  const dayOffset = Math.floor(Math.sqrt(random()) * 365);
  const orderDate = new Date(start + dayOffset * DAY).toISOString().slice(0, 10);
  const customer = pick(CUSTOMERS);
  const orderRef = `SO-${String(1001 + n)}`;

  // The mess: a mistyped city, a differently-cased email.
  let city = customer.city;
  if (customer.name === "Karachi Foods" && random() < 0.3) city = "Hyderabad";
  let email = customer.email;
  if (customer.name === "Lahore Mart" && random() < 0.4) email = "Orders@LahoreMart.pk";

  const lineCount = 1 + Math.floor(random() * 4);
  const lines = new Set<Product>();
  while (lines.size < lineCount) lines.add(pick(PRODUCTS));
  const products = [...lines].map((product) => ({
    product,
    category: product.name === "Green Tea 100g" && random() < 0.35 ? "Tea" : product.category,
    price: priceOn(product, orderDate),
    quantity: 1 + Math.floor(random() * 12),
  }));

  const base = { orderRef, orderDate, customerName: customer.name, customerEmail: email, customerCity: city };
  // About one order in twenty was typed with all its products in one row.
  if (products.length > 1 && random() < 0.05) {
    rows.push({
      ...base,
      productName: products.map((p) => p.product.name).join("; "),
      category: products.map((p) => p.category).join("; "),
      unitPrice: products.map((p) => p.price.toFixed(2)).join("; "),
      quantity: products.map((p) => String(p.quantity)).join("; "),
    });
    continue;
  }
  for (const p of products) {
    rows.push({
      ...base,
      productName: p.product.name,
      category: p.category,
      unitPrice: p.price.toFixed(2),
      quantity: String(p.quantity),
    });
  }
}

rows.sort((a, b) => a.orderDate.localeCompare(b.orderDate) || a.orderRef.localeCompare(b.orderRef));

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const values = rows
  .map((r) =>
    `  (${[r.orderRef, r.orderDate, r.customerName, r.customerEmail, r.customerCity, r.productName, r.category, r.unitPrice, r.quantity]
      .map(quote)
      .join(", ")})`,
  )
  .join(",\n");

const sql = `-- 001: the flat sales spreadsheet, loaded as it arrives.
-- Generated by scripts/generate-flat-sales.ts; edit that script, not this file.
--
-- One row per order line (mostly), repeating the customer's and the product's
-- details every time. Every column is text, because that is what a
-- spreadsheet export is: nothing stops "2; 5" in a quantity cell.
-- The rows belong to the demo company ('demo'); yarn db:seed copies them
-- into your own company.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_no          integer GENERATED ALWAYS AS IDENTITY,
  org_id          text NOT NULL,
  order_ref       text,
  order_date      text,
  customer_name   text,
  customer_email  text,
  customer_city   text,
  product_name    text,
  category        text,
  unit_price      text,
  quantity        text,
  PRIMARY KEY (org_id, row_no)
);

INSERT INTO staging.flat_sales
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT 'demo', v.* FROM (VALUES
${values}
) AS v(order_ref, order_date, customer_name, customer_email, customer_city,
       product_name, category, unit_price, quantity);
`;

const target = new URL("../db/migrations/001_staging_flat_sales.sql", import.meta.url);
writeFileSync(target, sql);
console.log(`Wrote ${rows.length} rows for ${ORDERS} orders to db/migrations/001_staging_flat_sales.sql`);
