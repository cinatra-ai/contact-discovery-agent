# Contact Discovery Agent

Find up to five people at an existing CRM account. The agent looks for matching job titles in Apollo and falls back to LinkedIn profiles through web search. Search makes no CRM changes.

Each person becomes a Contact item. The original result stays in the CRM artifact extension’s `contacts` table. The flow checks the form of every result. One result in doubt stops all filing, and `failures` names everyone. When nobody is found, the run ends without a card. An answer that cannot be read fails the run.

**Repeated runs.** The agent does not look people up in the CRM. A repeated search over the same account can prepare the same people again, and releasing them creates duplicates. You see every item before it is written, so watch for people you already have.

Review each contact. Unless every contact is approved, the CRM stays unchanged. After approval, check the pinned revisions on the publish card.

**Allow** releases the contacts on that card. The connector reads every value from each released revision: the name, email, job title, LinkedIn URL and the ID of the company. The agent saves a pointer for each confirmed write. If the CRM confirms more contacts than you released, the run stops and saves no pointer. The CRM then already holds the contacts that were written. **Do not allow** stops the run before that card’s writes.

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
- Create a contact only after the release
- Save a pointer after each write
