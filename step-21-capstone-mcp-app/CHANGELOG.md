# Changelog: Stockroom Lettings

All notable changes to the server that clients see: tools, arguments, screens, permissions and plans. Versions follow `MAJOR.MINOR.PATCH` (see RELEASE.md).

## 1.0.0: first release (step 21, the capstone)

A new product on the Stockroom platform: property management for landlords and letting agencies.

**Tools (32).**
- Portfolio: `list_properties`, `list_units`, `list_tenants`, `add_property`, `add_unit`, `add_tenant`.
- Leases: `get_lease` (lease card), `create_lease`, `end_lease` (typed confirmation).
- Rent: `rent_roll` (rent roll), `record_payment`, `issue_rent_invoices` (a heavy job; starts a reminder run per invoice), `void_invoice` (typed confirmation), `get_reminder_status`.
- Bank statements: `import_bank_statement` (a heavy job, on Queues), `get_import_status`.
- Maintenance: `list_tickets`, `get_ticket`, `open_ticket` (ticket form), `update_ticket`.
- Overview: `portfolio_dashboard`, an intent-driven dashboard with 7 panels.
- Company, team, audit, events and billing tools, carried over from the platform: `get_current_user`, `list_my_companies`, `get_company_settings`, `update_company_settings` (now grace days and reminder rules), `list_company_members`, `invite_member`, `remove_member`, `list_audit_log`, `list_recent_events`, `get_my_plan`, `upgrade_plan`.

**Screens (5):** rent roll, lease card, ticket form, portfolio dashboard and plan usage.

**Events:** `rent.overdue` (filter `min_balance`) and `ticket.opened` (filter `urgent_only`), by poll or signed webhook.

**Plans:** Starter (free; 10 units), Growth ($39 a month; 150 units), Agency ($149 a month; 1,000 units). Stripe in test mode.

**Removed** (from the sales assistant this was built on): every sales, order, search, skill, task and report tool, and their tables. The platform underneath them is unchanged: sign-in, tenancy, security, billing and observability.

**Fixed before release:** a bank reference that repeated within one statement was reported "unmatched" instead of "duplicate". The importer now checks references before matching.
