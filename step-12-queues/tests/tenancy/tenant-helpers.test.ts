import { describe, expect, it } from "vitest";
import {
  type TenantContext,
  companyObjectName,
  envelopeFor,
  isTenantContext,
  isTenantEnvelope,
  tenantKey,
  tenantObjectName,
} from "../../src/tenant/context";

const ctx: TenantContext = {
  orgId: "orgA1",
  userId: "userA1",
  companyName: "Karachi Foods",
  role: "member",
  tier: "shared",
  database: "HYPERDRIVE",
  requestId: "req-1",
};

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:orgA1:settings");
    expect(tenantKey(ctx, "user", ctx.userId, "draft")).toBe("org:orgA1:user:userA1:draft");
  });

  it("refuses a part that could climb into another company's keys", () => {
    for (const bad of ["a:b", "", "org:orgB", "x".repeat(65), "with space", "../x/y"]) {
      expect(() => tenantKey(ctx, bad), bad).toThrow();
    }
  });

  it("refuses an unverified company ID and an empty key", () => {
    expect(() => tenantKey({ orgId: "org:B" }, "settings")).toThrow();
    expect(() => tenantKey(ctx)).toThrow();
  });
});

describe("Durable Object names", () => {
  it("are built from the verified company and user", () => {
    expect(tenantObjectName(ctx)).toBe("org:orgA1:user:userA1");
    expect(companyObjectName(ctx)).toBe("org:orgA1");
  });

  it("refuse IDs that aren't plain IDs", () => {
    expect(() => tenantObjectName({ orgId: "orgA1", userId: "u:2" })).toThrow();
    expect(() => companyObjectName({ orgId: "" })).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, user and request, and nothing else", () => {
    expect(envelopeFor(ctx)).toEqual({ orgId: "orgA1", userId: "userA1", requestId: "req-1" });
  });

  it("is checked before a handler trusts it", () => {
    expect(isTenantEnvelope(envelopeFor(ctx))).toBe(true);
    expect(isTenantEnvelope({ orgId: "orgA1", userId: "userA1" })).toBe(false);
    expect(isTenantEnvelope({ orgId: "org:B", userId: "u", requestId: "r" })).toBe(false);
    expect(isTenantEnvelope("orgA1")).toBe(false);
  });
});

describe("TenantContext", () => {
  it("accepts a real context and refuses a tampered one", () => {
    expect(isTenantContext(ctx)).toBe(true);
    expect(isTenantContext({ ...ctx, role: "owner" })).toBe(false);
    expect(isTenantContext({ ...ctx, database: "HYPERDRIVE_SOMEONE_ELSE" })).toBe(false);
    expect(isTenantContext({ ...ctx, tier: "platinum" })).toBe(false);
  });
});
