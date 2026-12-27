# Contact Discovery Agent

Find up to five people at an existing CRM account. The agent looks for matching job titles in Apollo, falls back to LinkedIn profiles through web search and checks the CRM for existing contacts. Search makes no CRM changes.

Each match becomes a Contact item for this run. The agent keeps the original result in the CRM artifact extension’s `contacts` table. If there are no matches, the run ends without an item or a card.

Review all contacts together. Rejecting the review leaves the CRM unchanged. After approval, check the pinned revisions on the publish card. New contacts share one card with the account ID. Each existing contact has a separate card because an update takes one CRM contact ID from the card.

**Allow** releases the contacts on that card. The connector reads the name, email, job title and LinkedIn URL from each released revision. The agent saves a pointer for each confirmed write. **Do not allow** stops the run before that card’s writes. Earlier writes remain in the CRM.

**Install.** Add `@cinatra-ai/contact-discovery-agent` with `@cinatra-ai/crm-artifacts` (^0.1.0) and `@cinatra-ai/crm-connector` (^0.1.7), and connect a CRM. Apollo is optional.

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
