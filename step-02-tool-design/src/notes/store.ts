import type { Note, NoteSummary } from "./schema";

/**
 * All KV access for notes lives here, so the tools never build keys
 * themselves. Step 4 changes only this file to prefix every key with the
 * company and user.
 */
const KEY_PREFIX = "note:";

const noteKey = (id: string): string => `${KEY_PREFIX}${id}`;

/** Stored as KV metadata, so list_notes never has to read every note body. */
type NoteMetadata = Omit<NoteSummary, "id">;

export type NotePage = {
  notes: NoteSummary[];
  /** Pass back to get the next page; absent on the last page. */
  nextCursor?: string;
};

export async function createNote(
  kv: KVNamespace,
  input: { title: string; body: string; tags: string[] },
): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    title: input.title,
    body: input.body,
    tags: input.tags,
    createdAt: new Date().toISOString(),
  };
  const metadata: NoteMetadata = { title: note.title, tags: note.tags, createdAt: note.createdAt };
  await kv.put(noteKey(note.id), JSON.stringify(note), { metadata });
  return note;
}

export async function getNote(kv: KVNamespace, id: string): Promise<Note | null> {
  return kv.get<Note>(noteKey(id), "json");
}

/** Returns false when there was no such note, so the tool can say so. */
export async function deleteNote(kv: KVNamespace, id: string): Promise<boolean> {
  const key = noteKey(id);
  // KV's delete succeeds whether or not the key exists, so check first.
  const existing = await kv.get(key);
  if (existing === null) return false;
  await kv.delete(key);
  return true;
}

export async function listNotes(
  kv: KVNamespace,
  options: { limit: number; cursor?: string; tag?: string },
): Promise<NotePage> {
  const page = await kv.list<NoteMetadata>({
    prefix: KEY_PREFIX,
    limit: options.limit,
    cursor: options.cursor,
  });

  const notes = page.keys
    .filter((key) => key.metadata !== undefined)
    .map((key) => ({
      id: key.name.slice(KEY_PREFIX.length),
      ...(key.metadata as NoteMetadata),
    }))
    // The tag filter applies to this page only; the cursor still moves on.
    .filter((note) => options.tag === undefined || note.tags.includes(options.tag));

  return page.list_complete ? { notes } : { notes, nextCursor: page.cursor };
}
