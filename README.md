# Contact Discovery Agent

Find up to five people at an existing CRM account. The agent looks for matching job titles in Apollo, falls back to LinkedIn profiles through web search and checks the CRM for existing contacts. Search makes no CRM changes.

Each match becomes a Contact item. The original result stays in the CRM artifact extension’s `contacts` table. Results that share an email, a LinkedIn profile, another identical link or a contact’s CRM ID count as one contact. A person is kept only when every CRM lookup was complete, each of their results is clean and the CRM has at most one contact for them, at this company. Otherwise `failures` holds the name and the reason. An unreadable result, a failed one without email and link, or a CRM ID in an Apollo or web result stops all filing. Without a match, the run ends without a card. An answer that cannot be read fails the run.

Review all contacts together. Rejecting the review leaves the CRM unchanged. After approval, check the pinned revisions on the publish card.

**Allow** releases the contacts on that card. The connector reads every value from each released revision: the name, email, job title and LinkedIn URL, the ID of a contact that is already in the CRM and the ID of the company. The agent saves a pointer for each confirmed write. If the CRM confirms more contacts than you released, the run stops and saves no pointer. The CRM then already holds the contacts that were written. **Do not allow** stops the run before that card’s writes.

**Install.** Add `@cinatra-ai/contact-discovery-agent` with `@cinatra-ai/crm-artifacts` (^0.1.1) and `@cinatra-ai/crm-connector` (^0.1.7), and connect a CRM. Apollo is optional.

**API contract.** Inputs: the scoped `accountId` returned by the CRM tools, and the optional `titlePatterns` (default founder, CEO and CTO), `maxContacts` (default three, at most five) and `apolloFirst`. Outputs: `contactIds` for confirmed writes, `apolloHitCount`, `webFallbackUsed` and `failures` with a name and error for each problem.

**Development.** The flow lives in `cinatra/oas.json`. The contract tests use Node's test runner and jq.

## Works with

- Apollo
- LinkedIn

## Capabilities

- Find up to five contacts at a CRM account without writing to the CRM
- File each contact as an item with its original search result
- Ask a person to review the items and to release the approved revisions
- Create or update a contact only after the release
- Save a pointer after each write
