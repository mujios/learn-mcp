import {
  type McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { type Note, noteIdSchema } from "../notes/schema";
import { type NoteOwner, getNote, listNotes } from "../notes/store";

/** The URI scheme for notes: note://<uuid>. */
export const NOTE_URI_TEMPLATE = "note://{id}";
export const noteUri = (id: string): string => `note://${id}`;

/**
 * resources/list returns at most this many notes. The SDK's list callback
 * gets no cursor, so the list is a convenience for picking a note to attach,
 * not a full export. list_notes (a tool) pages through everything.
 */
const RESOURCE_LIST_MAX = 100;

const MARKDOWN = "text/markdown";

/** The note as the host will attach it: readable Markdown, not raw JSON. */
function noteAsMarkdown(note: Note): string {
  const tags = note.tags.length === 0 ? "none" : note.tags.join(", ");
  return [
    `# ${note.title}`,
    "",
    `- ID: ${note.id}`,
    `- Tags: ${tags}`,
    `- Created: ${note.createdAt}`,
    "",
    // The body is user-written text, so the host and model see it as data.
    note.body,
  ].join("\n");
}

/**
 * Publishes every note as a resource at note://{id}. Resources are chosen by
 * the host app or the user (for example "attach" in Claude), not by the model.
 */
export function registerNoteResources(
  server: McpServer,
  kv: KVNamespace,
  owner: NoteOwner,
): void {
  server.registerResource(
    "note",
    new ResourceTemplate(NOTE_URI_TEMPLATE, {
      list: async () => {
        const page = await listNotes(kv, owner, { limit: RESOURCE_LIST_MAX });
        return {
          resources: page.notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.title,
            title: note.title,
            description:
              note.tags.length === 0 ? "Account note" : `Account note tagged ${note.tags.join(", ")}`,
            mimeType: MARKDOWN,
          })),
        };
      },
    }),
    {
      title: "Account note",
      description:
        "One Stockroom account note as Markdown: title, tags, creation time and the full " +
        "text. Attach it to give the conversation that note's context.",
      mimeType: MARKDOWN,
    },
    async (uri, variables) => {
      // Template variables are untrusted input, exactly like tool arguments.
      const parsed = noteIdSchema.safeParse(variables.id);
      if (!parsed.success) {
        throw new ResourceNotFoundError(uri.href, `"${uri.href}" is not a valid note URI.`);
      }
      const note = await getNote(kv, owner, parsed.data);
      if (note === null) {
        throw new ResourceNotFoundError(
          uri.href,
          `No note exists at ${uri.href}. It may have been deleted.`,
        );
      }
      return {
        contents: [{ uri: uri.href, mimeType: MARKDOWN, text: noteAsMarkdown(note) }],
      };
    },
  );
}
