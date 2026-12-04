/**
 * The embedder for a script: the deterministic test embedder, or bge-m3 on
 * Workers AI through the AI binding Wrangler lends to Node (getPlatformProxy).
 * The real model uses your `wrangler login`, so no API token goes in .env.
 */
import { type Embedder, type EmbeddingRunner, testEmbedder, workersAiEmbedder } from "../src/search/embedder.ts";

export type ScriptEmbedder = { embedder: Embedder; dispose: () => Promise<void> };

export async function scriptEmbedder(name: string | undefined): Promise<ScriptEmbedder> {
  if (name === "test") return { embedder: testEmbedder(), dispose: async () => {} };
  if (name !== undefined && name !== "workers-ai") throw new Error(`Unknown embedder "${name}": use test or workers-ai`);
  // Imported only here, so the test embedder needs no Wrangler (and no login) in CI.
  const { getPlatformProxy } = await import("wrangler");
  const { env, dispose } = await getPlatformProxy<{ AI: EmbeddingRunner }>({ configPath: "wrangler.jsonc" });
  return { embedder: workersAiEmbedder(env.AI), dispose };
}
