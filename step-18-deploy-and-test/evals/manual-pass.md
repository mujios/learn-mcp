# Manual eval pass: the same requests in each client

Connect the deployed step 17 server (`/mcp`) in each client. Paste each request into a **new chat**, and record what happened:
- the tool the client called;
- whether the widget showed (✅ or ❌, or "text" if the client shows no screens);
- pass or fail.

The expected tool for each request is in `tool-selection.json`, and the automated run is in `results/claude-api.md`.

Date of this pass: _(fill in)_

| # | Request | Expected | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| browse-01 | Show me our latest orders. | `list_orders` (orders table) | | | |
| browse-02 | Which orders did Lahore Mart place with us? | `list_orders`, customer Lahore Mart | | | |
| chart-01 | How have sales gone month by month this year? A chart would help. | `get_sales_summary` by month (sales chart) | | | |
| chart-02 | Which products bring in the most money? Rank them. | `get_sales_summary` by product | | | |
| question-01 | What is our average order value? | `answer_business_question` | | | |
| question-02 | Which customers haven't ordered from us in a while? | `answer_business_question` (lapsed customers) | | | |
| order-02 | I want to enter a new order for a customer. Give me the order form. | `open_order_form` (order form) | | | |
| draft-01 | What's in my draft order right now? | `view_draft` | | | |
| policy-01 | What is our returns policy for damaged goods? | `search_sales_policy` (cites the policy) | | | |
| report-01 | Build the year-end sales report for 2026. | `generate_sales_report` (task status) | | | |
| company-02 | Who is in my team on Stockroom? | `list_company_members` | | | |
| audit-01 | Show me who has deleted orders recently. | `list_audit_log` (admins) | | | |

**Suggested description changes** for any request that failed in a client:

| # | Client | What it did instead | Change made |
| --- | --- | --- | --- |
| | | | |
