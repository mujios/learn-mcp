/**
 * Builds each React widget in widgets/<name>/ into ONE self-contained HTML
 * file, dist/widgets/<name>/index.html: React, the ext-apps client and the
 * CSS all inlined. The host renders it in a sandboxed iframe whose CSP blocks
 * loading scripts from anywhere else, so nothing may be fetched at run time.
 * The Worker imports these files as text and serves them as ui:// resources.
 *
 *   yarn build:widgets      (yarn dev, yarn test and yarn deploy run it first)
 */
import react from "@vitejs/plugin-react";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export const WIDGETS = ["orders-table", "sales-chart", "order-form", "task-status", "dashboard", "plan-usage"] as const;

/** A ceiling, so a dependency that balloons a widget fails the build (React + ext-apps is about 450 KB, minified). */
const MAX_BYTES = 600_000;

for (const name of WIDGETS) {
  const root = fileURLToPath(new URL(`../widgets/${name}/`, import.meta.url));
  const outDir = fileURLToPath(new URL(`../dist/widgets/${name}/`, import.meta.url));
  await build({
    root,
    configFile: false,
    logLevel: "warn",
    plugins: [react(), viteSingleFile()],
    build: { outDir, emptyOutDir: true, target: "es2022" },
  });
  const bytes = statSync(`${outDir}/index.html`).size;
  console.log(`  ${name}: ${(bytes / 1024).toFixed(0)} KB`);
  if (bytes > MAX_BYTES) throw new Error(`${name} is ${bytes} bytes; keep each widget under ${MAX_BYTES}.`);
}
