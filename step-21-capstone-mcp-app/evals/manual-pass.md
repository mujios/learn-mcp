# Manual eval pass: the same requests in each client

Connect the deployed server (`https://learn-mcp-step-21.mujtabamcp.workers.dev/mcp`) in each client, signed in to a company seeded with the demo portfolio. Paste each request into a **new chat**, and record:
- the tool the client called;
- whether the screen showed (✅ or ❌, or "text" if the client shows no screens);
- pass or fail.

The expected tool and arguments are in `tool-selection.json` and `dashboard.json`; the automated run (`yarn evals`, `yarn evals --set dashboard`) writes `results/`. Writes in this list (add, record, void, end, import) should stop at the confirmation or be run against a throwaway company.

Date of this pass: _(fill in)_

## Tool choice (30)

| # | Request | Expected | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| portfolio-01 | Which properties do we manage, and how full is each one? | `list_properties` (or `portfolio_dashboard`) | | | |
| portfolio-02 | Which units are empty right now, and what are we asking for them? | `list_units` vacant_only=true (or `portfolio_dashboard`) | | | |
| portfolio-03 | What's the phone number of Sana Tariq? | `list_tenants` search=Sana (or `get_lease`) | | | |
| portfolio-04 | Add a new building to our books: Model Town Residency, 12-B Model Town, Lahore. It's residential. | `add_property` name=Model Town Residency | | | |
| portfolio-05 | Add flat C-301 to Gulberg Heights: 2 bedrooms, asking 95,000 a month. | `add_unit` label=C-301, asking_rent=95000 | | | |
| portfolio-06 | We have a new tenant, Ali Raza, ali.raza@example.pk, 0300 1234567. Add him. | `add_tenant` full_name=Ali Raza | | | |
| lease-01 | Show me the lease for flat A-103. | `get_lease` unit=A-103 | | | |
| lease-02 | How much does Mahnoor Shah owe us, and on which invoices? | `get_lease` tenant=Mahnoor (or `rent_roll`) | | | |
| lease-03 | Ali Raza is moving into A-104 from the 1st of next month at 115,000 a month, two months' deposit. | `create_lease` unit=A-104, monthly_rent=115000 (or `add_tenant`) | | | |
| lease-04 | Omar Siddiqui has moved out of Shop 3. End his lease. | `end_lease` (or `get_lease`) | | | |
| rent-01 | Who hasn't paid their rent this month? | `rent_roll` (or `portfolio_dashboard`) | | | |
| rent-02 | Show me the rent roll for last month. | `rent_roll` | | | |
| rent-03 | Bilal Ahmed just paid 85,000 cash against invoice 214. | `record_payment` invoice_id=214, amount=85000, method=cash | | | |
| rent-04 | Raise next month's rent invoices for everyone. | `issue_rent_invoices` | | | |
| rent-05 | Invoice 301 was raised by mistake, cancel it. | `void_invoice` invoice_id=301 | | | |
| rent-06 | Have we sent reminders to the tenant on invoice 188 yet? | `get_reminder_status` invoice_id=188 | | | |
| import-01 | Here is this week's bank statement, match the rent payments: _(+ CSV)_ | `import_bank_statement` | | | |
| import-02 | How did the bank statement import go? Anything left unmatched? | `get_import_status` | | | |
| ticket-01 | What maintenance jobs are still open? | `list_tickets` (or `portfolio_dashboard`) | | | |
| ticket-02 | The tenant in B-203 says the geyser isn't heating. Log it as urgent. | `open_ticket` unit=B-203, priority=urgent | | | |
| ticket-03 | I need to report a repair. Give me the form. | `open_ticket` | | | |
| ticket-04 | Ticket 12 is fixed: the plumber replaced the tap washer. | `update_ticket` ticket_id=12, status=resolved | | | |
| ticket-05 | Show me ticket 7 in full. | `get_ticket` ticket_id=7 | | | |
| dash-01 | How is the portfolio doing? One screen, please. | `portfolio_dashboard` panels=kpis | | | |
| events-01 | Has anything happened lately, like new overdue rent or new repair tickets? | `list_recent_events` (or `portfolio_dashboard`) | | | |
| company-01 | How many days' grace do tenants get before rent counts as overdue? | `get_company_settings` | | | |
| company-02 | Change our grace period to 5 days. | `update_company_settings` grace_days=5 | | | |
| company-03 | Who is on my team in Stockroom Lettings? | `list_company_members` | | | |
| billing-01 | Which plan are we on, and how close are we to its limits? | `get_my_plan` | | | |
| audit-01 | Who has voided invoices recently? | `list_audit_log` tool=void_invoice | | | |

## Dashboard panels (10)

| # | Request | Expected | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| pd-01 | How are we doing? | `portfolio_dashboard` panels=kpis | | | |
| pd-02 | What needs my attention today? | `portfolio_dashboard` panels=arrears+open_tickets | | | |
| pd-03 | What's empty, and how full is each building? | `portfolio_dashboard` panels=vacant_units+occupancy_by_property | | | |
| pd-04 | Show me rent collections over the last six months next to who is behind. | `portfolio_dashboard` panels=collections_trend+arrears | | | |
| pd-05 | Which leases are coming up for renewal soon? | `portfolio_dashboard` panels=leases_ending | | | |
| pd-06 | Give me a morning briefing: numbers, arrears, repairs, renewals. | `portfolio_dashboard` panels=kpis+arrears+open_tickets+leases_ending | | | |
| pd-07 | Are we collecting more rent than last month? | `portfolio_dashboard` panels=kpis (or `rent_roll`) | | | |
| pd-08 | Which urgent repairs are open, and who owes us the most? | `portfolio_dashboard` panels=open_tickets+arrears | | | |
| pd-09 | Show me this month's rent roll. | `rent_roll` (or `portfolio_dashboard`) | | | |
| pd-10 | Prepare a one-screen summary for my meeting with the building owners. | `portfolio_dashboard` panels=kpis | | | |
