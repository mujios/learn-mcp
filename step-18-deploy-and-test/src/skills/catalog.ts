/**
 * The skills this server serves, through the Skills over MCP extension
 * (io.modelcontextprotocol/skills): skills/list, skills/get, and each file
 * read with resources/read at a skill:// URI.
 *
 *   skill://stockroom/monthly-sales-review/SKILL.md   shared: the same for everyone
 *     (+ references/review-template.md)                 (no company data in it)
 *   skill://stockroom/company-playbook/SKILL.md       built per request for the
 *                                                      caller's company, from Neon
 *
 * A catalog is built for each request from the tenant context, so a company
 * can only ever list, get or read its own playbook: there is no URI, cursor
 * or argument that names another company. Every result is cacheScope
 * "private", because the listing (and the playbook) depend on who is asking.
 */
import { env } from "cloudflare:workers";
import { type Skill, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { readSettings } from "../settings/settings";
import type { TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import reviewSkill from "./monthly-sales-review/SKILL.md";
import reviewTemplate from "./monthly-sales-review/references/review-template.md";
import { PLAYBOOK_SKILL_NAME, readPlaybook, renderPlaybookSkill } from "./playbook";

type SkillFiles = Record<string, string>;

const SHARED_PATH = "stockroom/monthly-sales-review";
const PLAYBOOK_PATH = `stockroom/${PLAYBOOK_SKILL_NAME}`;
export const SKILL_URIS = {
  monthlySalesReview: `skill://${SHARED_PATH}/SKILL.md`,
  companyPlaybook: `skill://${PLAYBOOK_PATH}/SKILL.md`,
} as const;

const SHARED_FILES: SkillFiles = {
  "SKILL.md": reviewSkill,
  "references/review-template.md": reviewTemplate,
};

/** How long a client may reuse a listing or a file before asking again. */
const CACHE_TTL_MS = 60_000;

/** The shared skill never changes while the Worker runs: its entry (with digests) is built once. */
let sharedEntry: Promise<Skill> | undefined;

/** The file at `uri` inside the skill at `path`, if there is one. */
function fileAt(uri: string, path: string, files: SkillFiles): string | undefined {
  const prefix = `skill://${path}/`;
  if (!uri.startsWith(prefix)) return undefined;
  return Object.hasOwn(files, uri.slice(prefix.length)) ? files[uri.slice(prefix.length)] : undefined;
}

export function companySkills(db: TenantDatabase, ctx: TenantContext): SkillsExtension {
  // The playbook is read at most once per request, and only if asked for.
  let playbookFiles: Promise<SkillFiles> | undefined;
  const playbook = () =>
    (playbookFiles ??= (async () => {
      const [data, settings] = await Promise.all([
        db.run((query) => readPlaybook(query, ctx.orgId)),
        readSettings(env.CACHE, db, ctx),
      ]);
      return { "SKILL.md": renderPlaybookSkill(data, { name: ctx.companyName, currency: settings.currency }) };
    })());

  const entries = async (): Promise<Skill[]> => [
    await (sharedEntry ??= skillEntry(SHARED_PATH, SHARED_FILES)),
    await skillEntry(PLAYBOOK_PATH, await playbook()),
  ];

  const source: SkillSource = {
    list: async () => ({ skills: await entries() }),
    get: async (uri) => (await entries()).find((skill) => skill.uri === uri),
    read: async (uri) => {
      const shared = fileAt(uri, SHARED_PATH, SHARED_FILES);
      if (shared !== undefined) return { text: shared, mimeType: "text/markdown" };
      if (!uri.startsWith(`skill://${PLAYBOOK_PATH}/`)) return undefined;
      const own = fileAt(uri, PLAYBOOK_PATH, await playbook());
      return own === undefined ? undefined : { text: own, mimeType: "text/markdown" };
    },
    // Also listed as ordinary resources, for clients without the extension (and the Inspector).
    listResources: async () => [
      {
        uri: SKILL_URIS.monthlySalesReview,
        name: "monthly-sales-review",
        description: "Skill: review one month of sales and write a summary with recommendations.",
        mimeType: "text/markdown",
      },
      {
        uri: SKILL_URIS.companyPlaybook,
        name: PLAYBOOK_SKILL_NAME,
        description: "Skill: your company's sales target, product terms and sign-off steps.",
        mimeType: "text/markdown",
      },
    ],
  };
  return new SkillsExtension({ source, cacheHint: { ttlMs: CACHE_TTL_MS, cacheScope: "private" } });
}
