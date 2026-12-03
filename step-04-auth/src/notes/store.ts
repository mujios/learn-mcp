import type { Identity } from "../auth/identity";
import { isSafeId } from "../auth/identity";
import type { Note, NoteSummary } from "./schema";

/**
 * All KV access for notes lives here, so the tools never build keys
 * themselves. Every key starts with the company and the owner:
 *   org:<orgId>:user:<userId>:note:<noteId>
 * and every list uses that prefix, so one user can never list, read or
 * delete another user's notes, in their own company or any other.
 */

/** Only the parts of the identity that scope storage. */
export type NoteOwner = Pick<Identity, "orgId" | "userId">;

function ownerPrefix(owner: NoteOwner): string {
  // The IDs come from the verified token and the database, but a key is a
  // security boundary, so refuse anything that could smuggle in a ":".
  if (!isSafeId(owner.orgId) || !isSafeId(owner.userId)) {
    throw new Error("Refusing to build a notes key from an unsafe ID");
  }
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}

const noteKey = (owner: NoteOwner, id: string): string => `${ownerPrefix(owner)}${id}`;

/** Stored as KV metadata, so list_notes never has to read every note body. */
type NoteMetadata = Omit<NoteSummary, "id">;

export type NotePage = {
  notes: NoteSummary[];
  /** Pass back to get the next page; absent on the last page. */
  nextCursor?: string;
};

export async function createNote(
  kv: KVNamespace,
  owner: NoteOwner,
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
  await kv.put(noteKey(owner, note.id), JSON.stringify(note), { metadata });
  return note;
}

export async function getNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<Note | null> {
  return kv.get<Note>(noteKey(owner, id), "json");
}

/** Returns false when there was no such note, so the tool can say so. */
export async function deleteNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<boolean> {
  const key = noteKey(owner, id);
  // KV's delete succeeds whether or not the key exists, so check first.
  const existing = await kv.get(key);
  if (existing === null) return false;
  await kv.delete(key);
  return true;
}

export async function listNotes(
  kv: KVNamespace,
  owner: NoteOwner,
  options: { limit: number; cursor?: string; tag?: string },
): Promise<NotePage> {
  const prefix = ownerPrefix(owner);
  const page = await kv.list<NoteMetadata>({ prefix, limit: options.limit, cursor: options.cursor });

  const notes = page.keys
    .filter((key) => key.metadata !== undefined)
    .map((key) => ({ id: key.name.slice(prefix.length), ...(key.metadata as NoteMetadata) }))
    // The tag filter applies to this page only; the cursor still moves on.
    .filter((note) => options.tag === undefined || note.tags.includes(options.tag));

  return page.list_complete ? { notes } : { notes, nextCursor: page.cursor };
}
