# Tool-selection evals: Claude API (claude-opus-5-5, MCP connector)

Run 2026-12-05T15:57:56.200Z against https://learn-mcp-step-17.mujtabamcp.workers.dev/mcp, signed in read-only. **28/30 passed (93%).**

| # | Who | Request | Expected | Model called | Args | Widget | Result |
| --- | --- | --- | --- | --- | --- | --- | --- |
| browse-01 | sales manager | Show me our latest orders. | list_orders | list_orders | ok | ui://stockroom/orders-table-v1.html | PASS |
| browse-02 | sales manager | Which orders did Lahore Mart place with us? | list_orders | list_orders | ok | ui://stockroom/orders-table-v1.html | PASS |
| browse-03 | staff | List the orders that had basmati rice in them. | list_orders | list_orders | wrong | ui://stockroom/orders-table-v1.html | FAIL |
| browse-04 | sales manager | Show me every order from March 2026. | list_orders | list_orders | ok | ui://stockroom/orders-table-v1.html | PASS |
| chart-01 | sales manager | How have sales gone month by month this year? A chart would help. | get_sales_summary or answer_business_question | get_sales_summary | ok | ui://stockroom/sales-chart-v1.html | PASS |
| chart-02 | sales manager | Which products bring in the most money? Rank them. | get_sales_summary or answer_business_question | answer_business_question | ok | - | PASS |
| chart-03 | owner | Who are our biggest customers by revenue? | get_sales_summary or answer_business_question | answer_business_question | ok | - | PASS |
| question-01 | sales manager | What is our average order value? | answer_business_question | answer_business_question, answer_business_question | ok | - | PASS |
| question-02 | sales manager | Which customers haven't ordered from us in a while? | answer_business_question | answer_business_question, answer_business_question, answer_business_question, answer_business_question, answer_business_question, describe_schema | ok | - | PASS |
| question-03 | staff | Which products are selling slowly? | answer_business_question | answer_business_question | ok | - | PASS |
| question-04 | owner | Break our revenue down by city. | answer_business_question | answer_business_question | ok | - | PASS |
| question-05 | sales manager | How many of our customers come back and order again? | answer_business_question | answer_business_question, describe_schema | ok | - | PASS |
| order-01 | staff | Open the details of order SO-20260115-AB12CD. | get_order | get_order, list_orders, list_orders | ok | - | PASS |
| order-02 | staff | I want to enter a new order for a customer. Give me the order form. | open_order_form | open_order_form | ok | ui://stockroom/order-form-v1.html | PASS |
| order-03 | staff | Place an order for orders@lahoremart.pk: 2 bags of Basmati Rice 5kg. | create_order or open_order_form or add_to_draft | open_order_form | ok | ui://stockroom/order-form-v1.html | PASS |
| draft-01 | staff | What's in my draft order right now? | view_draft | view_draft | ok | - | PASS |
| draft-02 | staff | Start a draft order for Lahore Mart with 3 Green Tea 100g; I'll add more later. | add_to_draft | add_to_draft, list_orders | ok | - | PASS |
| products-01 | staff | Do we sell anything with green tea in the name? What does it cost? | find_products | find_products | ok | - | PASS |
| policy-01 | staff | What is our returns policy for damaged goods? | search_sales_policy | search_sales_policy | ok | - | PASS |
| policy-02 | sales manager | Can we give a customer a discount above 10 percent without approval? Check our policy. | search_sales_policy | search_sales_policy | ok | - | PASS |
| report-01 | owner | Build the year-end sales report for 2026. | generate_sales_report or start_sales_report | generate_sales_report, start_sales_report | ok | ui://stockroom/task-status-v1.html | PASS |
| report-02 | owner | Where is report rpt_0123456789abcdef0123456789abcdef up to? | get_report_status | get_report_status, get_report_status | ok | - | PASS |
| events-01 | sales manager | Have any new orders come in recently? | list_recent_events or list_orders | list_recent_events | ok | - | PASS |
| company-01 | owner | What are our company's settings, like the currency and the order limit? | get_company_settings | get_company_settings | ok | - | PASS |
| company-02 | owner | Who is in my team on Stockroom? | list_company_members | list_company_members, get_current_user | ok | - | PASS |
| company-03 | owner | What's our monthly sales target and our sign-off steps? | get_company_playbook | get_company_playbook, get_company_settings | ok | - | PASS |
| audit-01 | owner | Show me who has deleted orders recently. | list_audit_log | list_audit_log | wrong | - | FAIL |
| who-01 | staff | Which company am I signed in to, and what's my role? | get_current_user or list_my_companies | get_current_user | ok | - | PASS |
| schema-01 | sales manager | What data do you have about our business? Which tables are there? | describe_schema | describe_schema | ok | - | PASS |
| import-01 | staff | How did import imp_00000000000000000000 go? Did any rows fail? | get_import_status | get_import_status, get_import_status | ok | - | PASS |
