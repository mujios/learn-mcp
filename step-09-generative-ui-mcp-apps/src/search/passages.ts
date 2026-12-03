/**
 * Splitting a document into passages: one rule per passage, each with the
 * line it starts on, so an answer can cite "discounts, line 4" and a person
 * can check it in seconds.
 *
 * Why one rule, not a fixed number of characters: a rule is the unit people
 * ask about and cite. Cutting by length splits a rule in half (the question
 * matches neither half well) or glues two rules together (the citation points
 * at the wrong one).
 *
 * No runtime imports, so the Node scripts use this file too.
 */

export type Passage = { line: number; content: string };
export type SplitDocument = { title: string; passages: Passage[] };

/** Limits that keep one document cheap to embed and small in a tool result. */
export const DOCUMENT_LIMITS = {
  maxCharacters: 20_000,
  maxPassages: 100,
  maxPassageCharacters: 2_000,
} as const;

/** "3. Text", "3) Text", "- Text" or "* Text": the start of a new rule. */
const RULE_START = /^\s*(?:\d+[.)]|[-*])\s+\S/;
/** "# Title": a heading, used as the title, never a passage. */
const HEADING = /^\s*#{1,6}\s+(.*)$/;

/**
 * Splits text into passages. A passage starts at a numbered or bulleted line,
 * or at the first line after a blank line; following lines that don't start
 * a new rule belong to it. Headings are skipped (the first one is the title).
 */
export function splitIntoPassages(text: string, fallbackTitle: string): SplitDocument {
  let title: string | undefined;
  const passages: Passage[] = [];
  let current: Passage | undefined;
  let afterBlank = true;

  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    const heading = HEADING.exec(raw);
    if (line === "" || heading) {
      if (heading && title === undefined) title = heading[1]?.trim();
      current = undefined;
      afterBlank = true;
      return;
    }
    if (current === undefined || afterBlank || RULE_START.test(raw)) {
      current = { line: index + 1, content: line };
      passages.push(current);
    } else {
      current.content += ` ${line}`;
    }
    afterBlank = false;
  });

  return { title: (title ?? fallbackTitle).slice(0, 120), passages };
}

/** What's wrong with a document, in words an admin can act on, or null if it's fine. */
export function documentProblem(text: string, split: SplitDocument): string | null {
  if (text.length > DOCUMENT_LIMITS.maxCharacters) {
    return `The document is ${text.length} characters; the limit is ${DOCUMENT_LIMITS.maxCharacters}. Split it into smaller documents (for example one per topic).`;
  }
  if (split.passages.length === 0) return "The document has no text to search. Write each rule on its own line.";
  if (split.passages.length > DOCUMENT_LIMITS.maxPassages) {
    return `The document has ${split.passages.length} rules; the limit is ${DOCUMENT_LIMITS.maxPassages}. Split it into smaller documents.`;
  }
  const long = split.passages.find((p) => p.content.length > DOCUMENT_LIMITS.maxPassageCharacters);
  if (long) {
    return `The rule starting on line ${long.line} is ${long.content.length} characters; the limit is ${DOCUMENT_LIMITS.maxPassageCharacters}. Break it into separate numbered rules.`;
  }
  return null;
}
