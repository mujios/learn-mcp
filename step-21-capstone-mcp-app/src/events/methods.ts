/**
 * The MCP Events extension (io.modelcontextprotocol/events, Beta):
 *
 *   events/list         the two event types and how they can be delivered
 *   events/poll         read the company's log after a cursor (no server state)
 *   events/subscribe    register (or refresh) a webhook subscription
 *   events/unsubscribe  remove one
 *   events/stream       push delivery: not offered (Unsupported, -32026)
 *
 * Push needs one long-lived response stream per subscription, held open by
 * the server. This server is a stateless createMcpHandler Worker, so it
 * offers the two modes that need nothing held open: poll (stateless by
 * design) and webhook (subscriptions in the user's Durable Object).
 *
 * The principal is always the verified token's company + user: no event
 * method takes a company or user, and the subscription key includes them.
 */
import { type McpServer, ProtocolError } from "@modelcontextprotocol/server";
import { z } from "zod";
import { userStateFor } from "../state/access";
import type { SubscriptionArguments } from "../state/user-state";
import type { TenantContext } from "../tenant/context";
import type { TenantDatabase } from "../tenant/router";
import { EVENT_DESCRIPTORS, type EventName, cursorFor, eventsAfter, filterOf, headSeq, isEventName, occurrence, seqOf } from "./log";
import { secretBytes, subscriptionId, urlProblem, verifyEndpoint } from "./webhook";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

const ERR = { InvalidParams: -32602, NotFound: -32023, Forbidden: -32024, Unsupported: -32026, CallbackEndpointError: -32027 } as const;
/** Suggested gap between polls when nothing is waiting. */
const NEXT_POLL_MS = 30_000;
const MAX_EVENTS = { default: 50, max: 100 } as const;
/** Webhook subscription lifetimes the server grants: 5 minutes to 1 day (default 1 hour). */
const TTL = { min: 5 * 60_000, default: 60 * 60_000, max: 24 * 60 * 60_000 } as const;

/** Subscription arguments per event type (the same rules as each inputSchema). */
const ARGUMENTS: Record<EventName, z.ZodType<SubscriptionArguments>> = {
  "rent.overdue": z.object({ min_balance: z.number().min(0).optional() }).strict(),
  "ticket.opened": z.object({ urgent_only: z.boolean().optional() }).strict(),
};

function eventName(name: unknown): EventName {
  if (!isEventName(name)) throw new ProtocolError(ERR.NotFound, "NotFound", { kind: "event" });
  return name;
}

function eventArguments(name: EventName, args: unknown): SubscriptionArguments {
  const parsed = ARGUMENTS[name].safeParse(args ?? {});
  if (!parsed.success) throw new ProtocolError(ERR.InvalidParams, `Invalid arguments for ${name}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  return parsed.data;
}

const pollParams = z.object({
  name: z.string().max(100),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().max(100).nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
  maxEvents: z.number().int().min(1).optional(),
}).passthrough();

const subscribeParams = z.object({
  name: z.string().max(100),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.object({ mode: z.literal("webhook").optional(), url: z.string(), secret: z.string().optional() }).passthrough(),
  cursor: z.string().max(100).nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
  ttlMs: z.number().int().min(0).nullable().optional(),
}).passthrough();

export function registerEventMethods(server: McpServer, db: TenantDatabase, ctx: TenantContext, env: Env): void {
  const low = server.server;
  low.registerCapabilities({ extensions: { [EVENTS_EXTENSION_ID]: {} } });
  const principal = `${ctx.orgId}:${ctx.userId}`;

  low.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }).passthrough().optional() }, async () => ({
    resultType: "complete",
    events: EVENT_DESCRIPTORS,
  }));

  low.setRequestHandler("events/poll", { params: pollParams }, async (params) => {
    const name = eventName(params.name);
    const args = eventArguments(name, params.arguments);
    const limit = Math.min(params.maxEvents ?? MAX_EVENTS.default, MAX_EVENTS.max);
    return db.run(async (query) => {
      const head = await headSeq(query, ctx.orgId);
      // null (or absent) means "start from now": no events, a fresh cursor.
      if (params.cursor === null || params.cursor === undefined) {
        return { resultType: "complete", events: [], cursor: cursorFor(head), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS };
      }
      const after = seqOf(params.cursor);
      if (after === null) throw new ProtocolError(ERR.InvalidParams, "That cursor isn't one this server issued. Poll with cursor null to start again.");
      const notBefore = params.maxAgeMs !== undefined ? new Date(Date.now() - params.maxAgeMs).toISOString() : null;
      const rows = await eventsAfter(query, {
        orgId: ctx.orgId,
        name,
        afterSeq: Math.min(after, head),
        filter: filterOf(args),
        notBefore,
        limit: limit + 1,
      });
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      // With more to come, the cursor stops at the last event returned; otherwise
      // everything up to the head has been checked, so the cursor moves there.
      const cursor = cursorFor(hasMore ? page[page.length - 1]!.seq : head);
      // maxAgeMs skipped older events if the first one returned (or the head) is past the cursor's next event.
      const truncated = notBefore !== null && head > after && (page[0]?.seq ?? head + 1) > after + 1;
      return { resultType: "complete", events: page.map((e) => occurrence(e, false)), cursor, truncated, hasMore, nextPollMs: NEXT_POLL_MS };
    });
  });

  low.setRequestHandler("events/subscribe", { params: subscribeParams }, async (params) => {
    const name = eventName(params.name);
    const args = eventArguments(name, params.arguments);
    if (params.delivery.mode !== undefined && params.delivery.mode !== "webhook") {
      throw new ProtocolError(ERR.Unsupported, "Unsupported", { feature: "deliveryMode", value: params.delivery.mode });
    }
    const problem = urlProblem(params.delivery.url);
    if (problem !== null) throw new ProtocolError(ERR.InvalidParams, problem);
    if (secretBytes(params.delivery.secret) === null) {
      throw new ProtocolError(ERR.InvalidParams, "delivery.secret must be whsec_ followed by the base64 of 24 to 64 random bytes");
    }
    const url = params.delivery.url;
    const secret = params.delivery.secret!;
    const id = await subscriptionId(principal, url, name, args);
    const stub = userStateFor(env, ctx);

    // Never deliver to a URL that hasn't proved it wants deliveries (anti-flooding).
    if (!(await stub.isVerified(url))) {
      const failure = await verifyEndpoint(url, secret, id);
      if (failure !== null) throw new ProtocolError(ERR.CallbackEndpointError, "CallbackEndpointError", { reason: failure });
      await stub.markVerified(url);
    }

    // The grant: the client's suggestion within 5 minutes to 1 day. No-expiry
    // (ttlMs: null) isn't offered: it gets the 1-day maximum instead.
    const suggested = params.ttlMs === undefined ? TTL.default : (params.ttlMs ?? TTL.max);
    const granted = Math.min(Math.max(suggested, TTL.min), TTL.max);
    const expiresAt = Date.now() + granted;
    const { previous } = await stub.upsertWebhook({
      id, name, arguments: args, url, secret, expiresAt, active: true, lastDeliveryAt: null, lastError: null,
    });
    // The company's index of users with webhooks, so an event's fan-out finds them.
    const head = await db.run(
      async (query) => {
        await query(
          `INSERT INTO event_subscribers (org_id, user_id) VALUES ($1, $2)
           ON CONFLICT (org_id, user_id) DO UPDATE SET updated_at = now()`,
          [ctx.orgId, ctx.userId],
        );
        return headSeq(query, ctx.orgId);
      },
      { readOnly: false },
    );
    return {
      resultType: "complete",
      id,
      refreshBefore: new Date(expiresAt).toISOString(),
      // Webhook deliveries start from now; replay is what events/poll is for.
      cursor: cursorFor(head),
      truncated: params.cursor !== null && params.cursor !== undefined && seqOf(params.cursor) !== null && seqOf(params.cursor)! < head,
      ...(previous !== null && {
        deliveryStatus: {
          active: true,
          lastDeliveryAt: previous.lastDeliveryAt ? new Date(previous.lastDeliveryAt).toISOString() : null,
          lastError: previous.lastError,
        },
      }),
    };
  });

  low.setRequestHandler(
    "events/unsubscribe",
    { params: z.object({ name: z.string().max(100), arguments: z.record(z.string(), z.unknown()).optional(), delivery: z.object({ url: z.string() }).passthrough() }).passthrough() },
    async (params) => {
      const name = eventName(params.name);
      const args = eventArguments(name, params.arguments);
      const id = await subscriptionId(principal, params.delivery.url, name, args);
      const stub = userStateFor(env, ctx);
      if (!(await stub.removeWebhook(id))) throw new ProtocolError(ERR.NotFound, "NotFound", { kind: "subscription" });
      if ((await stub.webhooks()).length === 0) {
        await db.run((query) => query("DELETE FROM event_subscribers WHERE org_id = $1 AND user_id = $2", [ctx.orgId, ctx.userId]), { readOnly: false });
      }
      return { resultType: "complete" };
    },
  );

  low.setRequestHandler("events/stream", { params: z.object({}).passthrough() }, async () => {
    throw new ProtocolError(ERR.Unsupported, "Unsupported", { feature: "deliveryMode", value: "push" });
  });
}
