/** The sample policy sets in db/policies/<set>/: one Markdown file per document, named by its document_id. */
import { readdirSync, readFileSync } from "node:fs";
import type { PolicySource } from "../src/search/load.ts";

export function readPolicySet(set: string): PolicySource[] {
  if (!/^[a-z0-9-]{1,40}$/.test(set)) throw new Error(`Not a policy set name: ${set}`);
  const dir = new URL(`../db/policies/${set}/`, import.meta.url);
  return readdirSync(dir)
    .filter((file) => /^[a-z0-9-]+\.md$/.test(file))
    .sort()
    .map((file) => ({ documentId: file.replace(/\.md$/, ""), text: readFileSync(new URL(file, dir), "utf8") }));
}
