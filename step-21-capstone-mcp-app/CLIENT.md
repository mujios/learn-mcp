# CLIENT.md: validating Stockroom Lettings with a client

The client is a small letting agency, or a landlord with one or two buildings, or a classmate playing one. The sections marked **✍️ fill in** must hold what *they* said, after a real interview and a real demo. Don't write them in advance.

## 1. Discovery (a 30-minute interview)

**Who:** _(name, role, agency, how many buildings and units)_ · **Date:** _(fill in)_ · **How:** _(in person, call)_

**Questions to ask** (open questions: let them talk about their week, not about the app):
1. Walk me through the first week of a month. How do you know who has paid rent?
2. Where do you keep the list of units, tenants and leases today? (A register, Excel, WhatsApp, an accountant?)
3. When rent is late, what do you do, and after how many days? Who sends the reminder, and how?
4. How do payments reach you: cash, cheque, bank transfer? How do you match a transfer to a tenant?
5. How do tenants report a repair? How do you track it until it's fixed?
6. What do the building owners ask you for each month?
7. Who else in the office needs to see this? Should anyone *not* be able to do something (end a lease, cancel an invoice)?
8. What would make this worth paying for? What do you pay for today (software, staff hours)?
9. Do you already use Claude or ChatGPT at work?

**✍️ Notes:** _(their answers, in their words; the three biggest pains, ranked by them)_

## 2. Proposal (one page)

**Problem.** Chasing rent and matching bank transfers takes days each month. Repairs get lost in WhatsApp. Owners want a monthly picture nobody has time to build.

**What we'll deliver.** Stockroom Lettings, connected to the agency's own Claude or ChatGPT accounts:
- the agency's buildings, units, tenants and leases loaded in (from their register or spreadsheet);
- **rent roll** on request ("who hasn't paid?"), with arrears and part payments;
- **one-step monthly invoicing**, with reminders that wait for the grace period, repeat on the agency's schedule and stop as soon as rent is paid;
- **bank statement matching**: paste or attach the statement and get matched payments, with unclear lines reported for a person;
- **repair tickets** from a form, urgent first, with a note when fixed;
- a **dashboard** for the owners' monthly question "how are we doing?";
- an overdue-rent and urgent-repair feed (a webhook) to connect to their WhatsApp or SMS sender;
- manager and staff roles, with a typed confirmation before ending a lease or voiding an invoice.

**Out of scope** (said up front): sending SMS or WhatsApp messages ourselves; accounting (ledgers, tax and owner payouts); tenant-facing apps or portals; online rent collection; editing or deleting recorded payments.

**Timeline.** Week 1: data loaded, staff connected, first rent roll. Week 2: first invoicing run, reminders live, statement matching. Then a monthly check-in.

**Data and security.** Each agency's data is kept apart from every other's (tested on every release). Tenants' details are never used for anything but the agency's own requests, and every action is logged. SECURITY.md and TENANCY.md are available for their review.

## 3. Price

| | |
| --- | --- |
| Setup (once) | _(e.g. Rs 25,000: loading buildings, units, tenants and leases from their records, a training session, connecting the overdue feed to their WhatsApp sender)_ |
| Monthly | **Growth, $39 a month** (about Rs 11,000) for up to 150 units, or **Agency, $149** for up to 1,000. A 10-unit landlord can stay on **Starter**, free |
| What's behind it | Cloudflare, Neon and Stripe costs are well under $1 a month per agency at this size, plus a shared fixed cost of about $25 a month. The price is set against the work it replaces: several days of an assistant's time each month (NOTES.md, "Price") |

## 4. Live demo and feedback

Use the demo script in NOTES.md with *their* data where possible: their building names and a few of their units.

**✍️ Date and who attended:** _(fill in)_

**✍️ What they said** (quotes are best): _(what impressed them, what confused them, what they asked for)_

**✍️ What we changed because of it:** _(each change, and where in the code or docs)_

## 5. Acceptance tests (in the client's words)

Five tests, drafted from the proposal. **✍️ Re-word them with the client before the demo**, then let them try each one themselves and mark it.

| # | In the client's words | How they try it | Automated check that already passes | Result with the client |
| --- | --- | --- | --- | --- |
| 1 | "On the 8th, I can see who hasn't paid this month and who is still behind from last month." | Ask "who hasn't paid?", then go back a month on the rent roll | `test/property.test.ts` › rent roll | ✍️ pass / fail |
| 2 | "When I paste the bank statement, the payments I can match by name or invoice number are recorded, and nothing is recorded twice." | Paste a few real (anonymised) lines, twice | `test/property.test.ts` › bank imports | ✍️ |
| 3 | "A tenant who pays stops getting reminders." | Raise invoices, record one payment, then ask for that invoice's reminder status | `test/property.test.ts` › reminders "paid" | ✍️ |
| 4 | "My staff can log a repair, but only I can end a lease or cancel an invoice, and it asks me first." | Staff opens a ticket; staff tries to void an invoice; the manager voids one | `test/security.test.ts` › R2; `test/property.test.ts` › tickets | ✍️ |
| 5 | "Another agency using this can never see my tenants." | Two accounts in two agencies, side by side | `tests/tenancy/cross-tenant.test.ts`, `test/data-matrix.test.ts` | ✍️ |

**✍️ Signed off by the client:** _(name, date)_
