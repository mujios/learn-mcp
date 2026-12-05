/**
 * Confirmations for destructive tools (MCP elicitation, 2026-07-28 multi
 * round-trip requests), with a two-call fallback for clients without it.
 *
 *   1st call   nothing happens. The server describes exactly what WILL
 *              happen and seals the request into a confirmation:
 *              - client declared elicitation: resultType "input_required"
 *                with a form asking the user to type the order number (or
 *                the word the tool names), plus the sealed requestState;
 *              - otherwise: a normal result carrying the same sealed value
 *                as `confirmation_token`, for the model to send back once the
 *                user has agreed.
 *   2nd call   the same tool and arguments, with the form's answer and the
 *              requestState (or with confirmation_token). Only then does the
 *              tool run.
 *
 * The sealed value is an HMAC (the SDK's createRequestStateCodec, keyed with
 * the CONFIRMATION_KEY secret) over the tool, a hash of the arguments, a
 * one-time nonce and an expiry, BOUND to the company and user of the request
 * that minted it. So it is refused if it is changed, expired, used for other
 * arguments or another tool, replayed after use, or sent by anyone else,
 * including a user of another company. It is signed, not encrypted: it holds
 * nothing secret.
 */
import {
  type ServerContext,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { toolError, toolResult } from "../tools/results";

/** How long a confirmation stays valid. Long enough to read a form; short enough to be useless later. */
export const CONFIRM_TTL_SECONDS = 300;
const FORM_KEY = "confirm";
const CLIENT_CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities";

/** Marks a tool callback as confirmation-guarded; the registration guard checks for it. */
export const CONFIRMED = Symbol("confirmed");

/** What the sealed confirmation carries (readable by the client, but tamper-proof). */
export type ConfirmState = {
  tool: string;
  /** SHA-256 of the canonical arguments, so the same token can't confirm different ones. */
  args: string;
  /** One use only: recorded in the user's Durable Object when spent. */
  nonce: string;
  /** What the user must type. */
  word: string;
  /** Unix milliseconds; the codec enforces its own expiry too. */
  expiresAt: number;
};

/** The optional argument every confirmed tool accepts, for the two-call fallback. */
export const confirmationTokenField = z
  .string()
  .max(2000)
  .optional()
  .describe(
    "Only for the second call of a confirmation without a form: the confirmation_token the first " +
      "call returned, sent back with the same arguments after the user has agreed.",
  );

/**
 * What a tool says it will do, and the word the user must type; or why it
 * can't; or (step 20, spending) that this call needs no confirmation.
 */
export type Plan = { summary: string; word: string } | { error: string } | { proceed: true };

/** destructive: deletes or overwrites (step 16). spend: uses a large share of the plan (step 20). */
export type ConfirmKind = "destructive" | "spend";
const CONSEQUENCE: Record<ConfirmKind, string> = {
  destructive: "This can't be undone.",
  spend: "It counts against this month's plan limit.",
};

export type ConfirmDeps = {
  ctx: Pick<TenantContext, "orgId" | "userId">;
  /** HMAC key, at least 32 bytes: the CONFIRMATION_KEY secret. */
  key: string;
  /** Spends a nonce; false if it was already used. */
  spendNonce: (nonce: string, expiresAt: number) => Promise<boolean>;
};

type ToolArgs = Record<string, unknown> & { confirmation_token?: string };
type Callback<A extends ToolArgs, R> = (args: A, request: ServerContext) => Promise<R>;

/** Arguments in a stable order, so the same request always hashes the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function hashArgs(args: ToolArgs): Promise<string> {
  const { confirmation_token: _ignored, ...rest } = args;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(rest)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Did this request's client declare form elicitation? (2026-07-28: capabilities ride in _meta.) */
export function clientCanElicit(request: Pick<ServerContext, "mcpReq">): boolean {
  const envelope = request.mcpReq.envelope as Record<string, unknown> | undefined;
  const meta = request.mcpReq._meta as Record<string, unknown> | undefined;
  const capabilities = (envelope?.[CLIENT_CAPABILITIES_META] ?? meta?.[CLIENT_CAPABILITIES_META]) as
    | { elicitation?: { form?: unknown; url?: unknown } }
    | undefined;
  const elicitation = capabilities?.elicitation;
  // {} means form mode (the default); { url } alone means URL mode only.
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

/** Did this request's client declare URL-mode elicitation (open a page outside the chat)? Step 20. */
export function clientCanOpenUrl(request: Pick<ServerContext, "mcpReq">): boolean {
  const envelope = request.mcpReq.envelope as Record<string, unknown> | undefined;
  const meta = request.mcpReq._meta as Record<string, unknown> | undefined;
  const capabilities = (envelope?.[CLIENT_CAPABILITIES_META] ?? meta?.[CLIENT_CAPABILITIES_META]) as
    | { elicitation?: { url?: unknown } }
    | undefined;
  return capabilities?.elicitation?.url !== undefined;
}

const REASONS: Record<string, string> = {
  expired: "it has expired",
  bind: "it was issued to another user or company",
  mac: "it was changed",
  malformed: "it isn't a confirmation this server issued",
};

/** The per-request confirmer: its codec is bound to this request's company and user. */
export function confirmations(deps: ConfirmDeps) {
  const binding = `${deps.ctx.orgId}\u0000${deps.ctx.userId}`;
  const codec = createRequestStateCodec<ConfirmState>({
    key: deps.key,
    ttlSeconds: CONFIRM_TTL_SECONDS,
    bind: () => binding,
  });

  /** Final checks on a verified confirmation, then the tool itself. */
  async function spend<A extends ToolArgs, R>(
    tool: string,
    state: ConfirmState,
    args: A,
    request: ServerContext,
    body: Callback<A, R>,
  ) {
    if (state.tool !== tool) return toolError(`Refused: that confirmation was for ${state.tool}, not ${tool}. Nothing was changed.`);
    if (state.args !== (await hashArgs(args))) {
      return toolError(`Refused: that confirmation was for different arguments. Nothing was changed; call ${tool} again to confirm these.`);
    }
    if (state.expiresAt < Date.now()) return toolError(`Refused: the confirmation has expired. Nothing was changed; call ${tool} again.`);
    if (!(await deps.spendNonce(state.nonce, state.expiresAt))) {
      return toolError("Refused: that confirmation was already used. Nothing was changed again.");
    }
    return body(args, request);
  }

  /**
   * Wraps a destructive tool's callback. `plan` describes what will happen
   * (or returns an error); `body` runs only after a valid confirmation.
   */
  function guard<A extends ToolArgs, R>(
    tool: string,
    plan: (args: A) => Promise<Plan>,
    body: Callback<A, R>,
    kind: ConfirmKind = "destructive",
  ) {
    const callback = async (args: A, request: ServerContext) => {
      // Round 2 with a form: the SDK has already verified the requestState
      // (codec.verify is the server's requestState hook) and hands us its payload.
      const sealed = request.mcpReq.requestState<ConfirmState>();
      if (sealed !== undefined && typeof sealed === "object") {
        const answer = inputResponse(request.mcpReq.inputResponses, FORM_KEY);
        if (answer.kind !== "elicit" || answer.action !== "accept") {
          return toolResult(`Cancelled: the user didn't confirm, so nothing was changed.`, { cancelled: true });
        }
        const typed = String(answer.content?.[FORM_KEY] ?? "").trim().toLowerCase();
        if (typed !== sealed.word.toLowerCase()) {
          return toolError(`Refused: the user typed "${typed.slice(0, 60)}", not ${sealed.word}. Nothing was changed.`);
        }
        return spend(tool, sealed, args, request, body);
      }

      // Round 2 without a form: the token from round 1.
      if (typeof args.confirmation_token === "string") {
        let state: ConfirmState;
        try {
          state = await codec.verify(args.confirmation_token, request);
        } catch (error) {
          const reason = REASONS[(error as Error).message] ?? REASONS.malformed;
          return toolError(`Refused: the confirmation_token isn't valid (${reason}). Nothing was changed; call ${tool} again without it to get a new one.`);
        }
        return spend(tool, state, args, request, body);
      }

      // Round 1: say what will happen, seal it, and ask.
      const planned = await plan(args);
      if ("error" in planned) return toolError(planned.error);
      if ("proceed" in planned) return body(args, request);
      const state: ConfirmState = {
        tool,
        args: await hashArgs(args),
        nonce: crypto.randomUUID(),
        word: planned.word,
        expiresAt: Date.now() + CONFIRM_TTL_SECONDS * 1000,
      };
      const sealedState = await codec.mint(state, request);
      if (clientCanElicit(request)) {
        return inputRequired({
          inputRequests: {
            [FORM_KEY]: inputRequired.elicit({
              message: `${planned.summary}\n\n${CONSEQUENCE[kind]} To confirm, type ${planned.word}.`,
              requestedSchema: {
                type: "object",
                properties: {
                  [FORM_KEY]: { type: "string", title: `Type ${planned.word} to confirm`, maxLength: 200 },
                },
                required: [FORM_KEY],
              },
            }),
          },
          requestState: sealedState,
        });
      }
      return toolResult(
        `Not done yet: ${planned.summary} ${CONSEQUENCE[kind]} Ask the user to confirm (they should ` +
          `say "${planned.word}"). Only if they agree, call ${tool} again with the same arguments and ` +
          `this confirmation_token. It expires in ${CONFIRM_TTL_SECONDS / 60} minutes and works once.`,
        {
          confirmation_required: true,
          action: planned.summary,
          confirm_word: planned.word,
          confirmation_token: sealedState,
          expires_at: new Date(state.expiresAt).toISOString(),
        },
      );
    };
    return Object.assign(callback, { [CONFIRMED]: true });
  }

  return { guard, verify: codec.verify.bind(codec), mint: codec.mint.bind(codec) };
}

export type Confirmer = ReturnType<typeof confirmations>;
