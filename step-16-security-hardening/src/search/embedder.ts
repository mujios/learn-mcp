/**
 * Turning text into vectors (embeddings).
 *
 * The question and the passages MUST be embedded by the same model: each
 * model has its own "map of meaning", and a distance between points on two
 * different maps means nothing. So every stored vector records its model, and
 * a search only compares vectors from the model that embedded the question.
 *
 * Two embedders share one interface:
 *   bge-m3 on Workers AI   the real model, in production and the measured eval run
 *   the test embedder      deterministic and offline, for unit tests and CI
 *
 * This file has no runtime imports, so the Node scripts (yarn embed, yarn
 * eval:retrieval) use it too.
 */

/** bge-m3 makes 1,024 numbers per text; the column is vector(1024). */
export const EMBEDDING_DIMENSIONS = 1024;

export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";
export const TEST_MODEL = "test-hashed-words-v1";

export type Embedder = {
  /** Stored with every vector, and matched on every search. */
  model: string;
  /**
   * The lowest similarity (1 - cosine distance) a policy passage needs to
   * count as an answer. Below it, the search abstains. Each model spreads its
   * scores differently, so each has its own threshold, tuned with the
   * question set (yarn eval:retrieval). See NOTES.md for how they were chosen.
   */
  policyThreshold: number;
  /** The same, for product descriptions, which are shorter and score lower. */
  productThreshold: number;
  embed(texts: readonly string[]): Promise<number[][]>;
};

/** Fails loudly unless every vector is the right length and all real numbers. */
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`Embedding failed: expected ${expected} vectors, got ${Array.isArray(vectors) ? vectors.length : "none"}`);
  }
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding failed: a vector has ${Array.isArray(vector) ? vector.length : "no"} numbers, not ${EMBEDDING_DIMENSIONS}`,
      );
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error("Embedding failed: a vector contains something that isn't a number");
    }
  }
  return vectors as number[][];
}

/** Texts per Workers AI call: small batches keep each call well inside its limits. */
const BATCH_SIZE = 50;

/** The minimal shape of the AI binding this file needs (the Worker's env.AI, or the one wrangler lends a script). */
export type EmbeddingRunner = {
  run(model: typeof WORKERS_AI_MODEL, input: { text: string[] }): Promise<unknown>;
};

/** bge-m3 on Workers AI, through the Worker's AI binding. */
export function workersAiEmbedder(ai: EmbeddingRunner): Embedder {
  return {
    model: WORKERS_AI_MODEL,
    policyThreshold: 0.52,
    productThreshold: 0.5,
    async embed(texts) {
      const vectors: number[][] = [];
      for (let start = 0; start < texts.length; start += BATCH_SIZE) {
        const batch = texts.slice(start, start + BATCH_SIZE);
        const output = await ai.run(WORKERS_AI_MODEL, { text: batch });
        const data = typeof output === "object" && output !== null && "data" in output ? output.data : undefined;
        vectors.push(...checkVectors(data, batch.length));
      }
      return vectors;
    },
  };
}

// --- The test embedder ------------------------------------------------------

/** Words too common to say anything about meaning. */
const STOP_WORDS = new Set(
  ("a an and are as at be by can could do does for from has have how i if in is it its may " +
    "me my no not of on or our should so than that the their them then there this to up us " +
    "we what when where which who will with would you your").split(" "),
);

/** Crude stemming, so "returns", "returned" and "returning" land on one word. */
function stem(word: string): string {
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (word.length > suffix.length + 3 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
  }
  return word;
}

/** FNV-1a: a fast, stable 32-bit hash, the same on every machine. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function testVector(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const add = (feature: string, weight: number) => {
    const h = hash(feature);
    vector[h % EMBEDDING_DIMENSIONS]! += h & 0x80000000 ? -weight : weight;
  };
  const words = (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP_WORDS.has(w)).map(stem);
  for (const word of words) {
    add(`w:${word}`, 1);
    // Letter triples let near-spellings (discount, discounted) share something.
    const padded = `^${word}$`;
    for (let i = 0; i + 3 <= padded.length; i++) add(`t:${padded.slice(i, i + 3)}`, 0.3);
  }
  // A text of only stop words still needs a direction (a zero vector has no cosine).
  if (words.length === 0) add(`raw:${text}`, 1);
  const length = Math.hypot(...vector);
  return vector.map((n) => n / length);
}

/**
 * A stand-in for the real model: it hashes words and letter triples into
 * 1,024 numbers. Same text, same vector, on every machine, with no network
 * and no cost. It matches shared WORDS, not meaning, so its retrieval scores
 * are lower than bge-m3's and it has its own baseline in evals/baseline.json.
 */
export function testEmbedder(): Embedder {
  return {
    model: TEST_MODEL,
    policyThreshold: 0.2,
    productThreshold: 0.15,
    embed: async (texts) => checkVectors(texts.map(testVector), texts.length),
  };
}

/** The embedder a Worker uses, chosen by the EMBEDDER variable. */
export function embedderFor(env: { EMBEDDER?: string; AI: EmbeddingRunner }): Embedder {
  return env.EMBEDDER === "test" ? testEmbedder() : workersAiEmbedder(env.AI);
}

/** pgvector's text form, "[0.1,0.2,...]", sent as a query parameter and cast with ::vector. */
export function toVector(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}
