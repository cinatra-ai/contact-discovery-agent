# Contact Discovery Agent

Find up to five people at an existing CRM account. The agent looks for matching job titles in Apollo, falls back to LinkedIn profiles through web search and checks the CRM for existing contacts. Search makes no CRM changes.

Each match becomes a Contact item for this run. The agent keeps the original result in the CRM artifact extension’s `contacts` table. If there are no matches, the run ends without an item or a card.

Review all contacts together. Rejecting the review leaves the CRM unchanged. After approval, check the pinned revisions on the publish card. New contacts share one card with the account ID. Each existing contact has a separate card because an update takes one CRM contact ID from the card.

**Allow** releases the contacts on that card. The connector reads the name, email, job title and LinkedIn URL from each released revision. The agent saves a pointer for each confirmed write. **Do not allow** stops the run before that card’s writes. Earlier writes remain in the CRM.

## Setup

Install `@cinatra-ai/contact-discovery-agent` with `@cinatra-ai/crm-artifacts` (^0.1.0) and `@cinatra-ai/crm-connector` (^0.1.7). Connect a CRM. Apollo is optional.

## Inputs and outputs

Supply the scoped `accountId` returned by the CRM tools. The optional `titlePatterns` default to founder, CEO and CTO. `maxContacts` defaults to three and is capped at five. Set `apolloFirst` to false to skip Apollo.

The flow returns `contactIds` for confirmed writes, `apolloHitCount`, `webFallbackUsed` and `failures` with a name and error for each problem.

## Development

The flow lives in `cinatra/oas.json`. The contract tests use Node’s test runner and jq.
