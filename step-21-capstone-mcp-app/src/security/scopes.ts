/**
 * OAuth scopes: what the CONNECTED APP may do for the user. The role (member
 * or admin, read from the database on every request) says what the PERSON
 * may do. A call needs both, so a token that leaks from one client, or a
 * client the user only allowed to read, can't write, even for an admin.
 */
export const SCOPES = {
  read: "stockroom:read",
  write: "stockroom:write",
  admin: "stockroom:admin",
} as const;
export type StockroomScope = (typeof SCOPES)[keyof typeof SCOPES];

/** Every scope the authorization server offers, and the ones a 401 asks for. */
export const STOCKROOM_SCOPES: StockroomScope[] = [SCOPES.read, SCOPES.write, SCOPES.admin];
export const OIDC_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

/**
 * Tools that change the company itself (its people, settings, rules and
 * other people's work): the app needs stockroom:admin, and the user the admin
 * role. Listed by name so a new admin tool is a one-line, reviewable change.
 */
export const ADMIN_TOOLS = new Set([
  // The company itself: plan, settings, people, the audit log.
  "upgrade_plan",
  "update_company_settings",
  "invite_member",
  "remove_member",
  "list_company_members",
  "list_audit_log",
  // The portfolio's structure and its money: managers only.
  "add_property",
  "add_unit",
  "create_lease",
  "end_lease",
  "issue_rent_invoices",
  "void_invoice",
  "import_bank_statement",
]);

/** The one scope a tool needs: admin tools by name, then read-only or write by annotation. */
export function scopeForTool(name: string, readOnly: boolean): StockroomScope {
  if (ADMIN_TOOLS.has(name)) return SCOPES.admin;
  return readOnly ? SCOPES.read : SCOPES.write;
}
