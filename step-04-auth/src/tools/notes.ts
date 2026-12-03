import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  BODY_MAX,
  LIST_LIMIT_DEFAULT,
  LIST_LIMIT_MAX,
  TAGS_MAX,
  TITLE_MAX,
  noteIdSchema,
  noteSchema,
  noteSummarySchema,
  tagSchema,
} from "../notes/schema";
import { type NoteOwner, createNote, deleteNote, getNote, listNotes } from "../notes/store";
import { toolError, toolResult } from "./results";

const notFound = (id: string) =>
  toolError(
    `No note has the ID "${id}". It may have been deleted, or the ID was copied wrongly. ` +
      "Call list_notes to see the notes that exist and their IDs.",
  );

/**
 * `onNotesChanged` runs after a note is created or deleted, so the server can
 * tell subscribed clients that the note resource list changed.
 */
export function registerNoteTools(
  server: McpServer,
  kv: KVNamespace,
  owner: NoteOwner,
  onNotesChanged: () => void,
): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List the user's account notes (ID, title, tags and creation time, without the " +
        "full text). Use this first to find a note, browse notes, or get a note's ID " +
        "before calling get_note or delete_note. Optionally filter by one tag. Results " +
        "come in pages: if nextCursor is returned, call again with it to see more.",
      inputSchema: z.object({
        tag: tagSchema.optional().describe("Only return notes with this tag, e.g. 'follow-up'."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(LIST_LIMIT_MAX)
          .default(LIST_LIMIT_DEFAULT)
          .describe(`How many notes to return, 1 to ${LIST_LIMIT_MAX}.`),
        cursor: z
          .string()
          .max(1024)
          .optional()
          .describe("The nextCursor from a previous list_notes call, to get the next page."),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema),
        nextCursor: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ tag, limit, cursor }) => {
      const page = await listNotes(kv, owner, { limit, cursor, tag });
      const filter = tag === undefined ? "" : ` tagged "${tag}"`;
      const more = page.nextCursor === undefined ? "" : " More notes are available.";
      const summary =
        page.notes.length === 0
          ? `No notes${filter} found on this page.${more}`
          : `Found ${page.notes.length} note(s)${filter}: ` +
            page.notes.map((note) => `"${note.title}" (${note.id})`).join("; ") +
            `.${more}`;
      return toolResult(summary, page);
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Read one note",
      description:
        "Read one account note in full, including its text, by its ID. Use this when the " +
        "user wants the details of a specific note. If you don't have the ID, call " +
        "list_notes first.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: noteSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const note = await getNote(kv, owner, id);
      if (note === null) return notFound(id);
      // Some clients give the model only the text content, not structuredContent,
      // so the text must carry the whole note, body included.
      const tags = note.tags.length === 0 ? "none" : note.tags.join(", ");
      return toolResult(
        `Note "${note.title}" (${note.id}), tags: ${tags}, created ${note.createdAt}.\n\n` +
          note.body,
        note,
      );
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Save a new note",
      description:
        "Save a new account note, for example after a sales call ('Called Ali at Karachi " +
        "Foods, wants a price list on Friday'). Use this when the user asks to note down, " +
        "remember or log something. Returns the new note with its ID.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(TITLE_MAX)
          .describe("A short title, e.g. 'Karachi Foods: price list by Friday'."),
        body: z
          .string()
          .trim()
          .min(1)
          .max(BODY_MAX)
          .describe("The full note text, in the user's words."),
        tags: z
          .array(tagSchema)
          .max(TAGS_MAX)
          .default([])
          .describe(`Up to ${TAGS_MAX} tags, e.g. ['follow-up', 'karachi-foods'].`),
      }),
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body, tags }) => {
      const note = await createNote(kv, owner, { title, body, tags: [...new Set(tags)] });
      onNotesChanged();
      return toolResult(`Saved note "${note.title}" with ID ${note.id}.`, note);
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one account note by its ID. This cannot be undone. Only use " +
        "it when the user clearly asks to delete that note; if unsure which note they " +
        "mean, call list_notes and confirm with them first.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({ id: z.string(), deleted: z.literal(true) }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const deleted = await deleteNote(kv, owner, id);
      if (!deleted) return notFound(id);
      onNotesChanged();
      return toolResult(`Deleted note ${id}.`, { id, deleted: true as const });
    },
  );
}
