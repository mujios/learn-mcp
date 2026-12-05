# dashboard evals: Claude API (claude-opus-5-5, MCP connector)

Run 2026-12-05T15:55:28.484Z against https://learn-mcp-step-21.mujtabamcp.workers.dev/mcp, signed in read-only. **10/10 passed (100%).**

| # | Who | Request | Expected | Model called | Args | Widget | Result |
| --- | --- | --- | --- | --- | --- | --- | --- |
| pd-01 | owner | How are we doing? | portfolio_dashboard | portfolio_dashboard, rent_roll | ok | ui://stockroom-lettings/dashboard-v1.html | PASS |
| pd-02 | manager | What needs my attention today? | portfolio_dashboard | portfolio_dashboard, list_tickets, list_recent_events, rent_roll, rent_roll | ok | ui://stockroom-lettings/dashboard-v1.html | PASS |
| pd-03 | owner | What's empty, and how full is each building? | portfolio_dashboard | portfolio_dashboard, list_units | ok | ui://stockroom-lettings/dashboard-v1.html | PASS |
| pd-04 | owner | Show me rent collections over the last six months next to who is behind. | portfolio_dashboard | portfolio_dashboard, rent_roll, rent_roll | ok | ui://stockroom-lettings/dashboard-v1.html | PASS |
| pd-05 | manager | Which leases are coming up for renewal soon? | portfolio_dashboard | portfolio_dashboard | ok | ui://stockroom-lettings/dashboard-v1.html | PASS |
| pd-06 | owner | Give me a morning briefing: numbers, arrears, repairs, renewals. | portfolio_dashboard | portfolio_dashboard, rent_roll, list_tickets, rent_roll | ok | ui://stockroom-lettings/dashboard-v1.html | PASS |
| pd-07 | manager | Are we collecting more rent than last month? | portfolio_dashboard or rent_roll | portfolio_dashboard | ok | ui://stockroom-lettings/dashboard-v1.html | PASS |
| pd-08 | manager | Which urgent repairs are open, and who owes us the most? | portfolio_dashboard | portfolio_dashboard, list_tickets, rent_roll, rent_roll | ok | ui://stockroom-lettings/dashboard-v1.html | PASS |
| pd-09 | staff | Show me this month's rent roll. | rent_roll or portfolio_dashboard | rent_roll | ok | ui://stockroom-lettings/rent-roll-v1.html | PASS |
| pd-10 | owner | Prepare a one-screen summary for my meeting with the building owners. | portfolio_dashboard | portfolio_dashboard, rent_roll, list_tickets | ok | ui://stockroom-lettings/dashboard-v1.html | PASS |
