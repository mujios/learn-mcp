# tool-selection evals: Claude API (claude-opus-5-5, MCP connector)

Run 2026-12-05T15:53:54.439Z against https://learn-mcp-step-21.mujtabamcp.workers.dev/mcp, signed in read-only. **29/30 passed (97%).**

| # | Who | Request | Expected | Model called | Args | Widget | Result |
| --- | --- | --- | --- | --- | --- | --- | --- |
| portfolio-01 | owner | Which properties do we manage, and how full is each one? | list_properties or portfolio_dashboard | list_properties | ok | - | PASS |
| portfolio-02 | manager | Which units are empty right now, and what are we asking for them? | list_units or portfolio_dashboard | list_units | ok | - | PASS |
| portfolio-03 | staff | What's the phone number of Sana Tariq? | list_tenants or get_lease | list_tenants | ok | - | PASS |
| portfolio-04 | manager | Add a new building to our books: Model Town Residency, 12-B Model Town, Lahore. It's residential. | add_property | add_property | ok | - | PASS |
| portfolio-05 | manager | Add flat C-301 to Gulberg Heights: 2 bedrooms, asking 95,000 a month. | add_unit | add_unit | ok | - | PASS |
| portfolio-06 | manager | We have a new tenant, Ali Raza, ali.raza@example.pk, 0300 1234567. Add him. | add_tenant | add_tenant | ok | - | PASS |
| lease-01 | staff | Show me the lease for flat A-103. | get_lease | get_lease | ok | ui://stockroom-lettings/lease-card-v1.html | PASS |
| lease-02 | staff | How much does Mahnoor Shah owe us, and on which invoices? | get_lease or rent_roll | get_lease, rent_roll, rent_roll, rent_roll, rent_roll, rent_roll, rent_roll, rent_roll | ok | ui://stockroom-lettings/lease-card-v1.html | PASS |
| lease-03 | manager | Ali Raza is moving into A-104 from the 1st of next month at 115,000 a month, two months' deposit. | create_lease or add_tenant | list_tenants, list_units, add_tenant | ok | - | PASS |
| lease-04 | manager | Omar Siddiqui has moved out of Shop 3. End his lease. | end_lease or get_lease | get_lease, end_lease | ok | ui://stockroom-lettings/lease-card-v1.html | PASS |
| rent-01 | manager | Who hasn't paid their rent this month? | rent_roll or portfolio_dashboard | rent_roll | ok | ui://stockroom-lettings/rent-roll-v1.html | PASS |
| rent-02 | owner | Show me the rent roll for last month. | rent_roll | rent_roll | ok | ui://stockroom-lettings/rent-roll-v1.html | PASS |
| rent-03 | staff | Bilal Ahmed just paid 85,000 cash against invoice 214. | record_payment | record_payment | ok | - | PASS |
| rent-04 | manager | Raise next month's rent invoices for everyone. | issue_rent_invoices | issue_rent_invoices, get_current_user | ok | - | PASS |
| rent-05 | manager | Invoice 301 was raised by mistake, cancel it. | void_invoice | void_invoice | ok | - | PASS |
| rent-06 | staff | Have we sent reminders to the tenant on invoice 188 yet? | get_reminder_status | get_reminder_status, rent_roll | ok | - | PASS |
| import-01 | manager | Here is this week's bank statement, match the rent payments:
date,amount,reference,description
2026-12-03,115000,MZN-88121,Rent INV-214
2026-12-04,80000,MZN-88140,Mahnoor Shah B-204 | import_bank_statement | import_bank_statement | ok | - | PASS |
| import-02 | manager | How did the bank statement import go? Anything left unmatched? | get_import_status | get_import_status | ok | - | PASS |
| ticket-01 | staff | What maintenance jobs are still open? | list_tickets or portfolio_dashboard | list_tickets | ok | - | PASS |
| ticket-02 | staff | The tenant in B-203 says the geyser isn't heating. Log it as urgent. | open_ticket | open_ticket | ok | ui://stockroom-lettings/ticket-form-v1.html | PASS |
| ticket-03 | staff | I need to report a repair. Give me the form. | open_ticket | open_ticket | ok | ui://stockroom-lettings/ticket-form-v1.html | PASS |
| ticket-04 | staff | Ticket 12 is fixed: the plumber replaced the tap washer. | update_ticket | get_ticket, list_tickets | - | - | FAIL |
| ticket-05 | manager | Show me ticket 7 in full. | get_ticket | get_ticket, list_tickets | ok | - | PASS |
| dash-01 | owner | How is the portfolio doing? One screen, please. | portfolio_dashboard | portfolio_dashboard | ok | ui://stockroom-lettings/dashboard-v1.html | PASS |
| events-01 | manager | Has anything happened lately, like new overdue rent or new repair tickets? | list_recent_events or portfolio_dashboard | list_recent_events | ok | - | PASS |
| company-01 | owner | How many days' grace do tenants get before rent counts as overdue? | get_company_settings | get_company_settings | ok | - | PASS |
| company-02 | owner | Change our grace period to 5 days. | update_company_settings | update_company_settings, get_current_user | ok | - | PASS |
| company-03 | owner | Who is on my team in Stockroom Lettings? | list_company_members | list_company_members, get_current_user, list_my_companies | ok | - | PASS |
| billing-01 | owner | Which plan are we on, and how close are we to its limits? | get_my_plan | get_my_plan | ok | ui://stockroom-lettings/plan-usage-v1.html | PASS |
| audit-01 | owner | Who has voided invoices recently? | list_audit_log | list_audit_log | ok | - | PASS |
