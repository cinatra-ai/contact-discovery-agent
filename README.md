# Contact Discovery Agent

Find the right people at a company you already have in your CRM. The agent looks for the job titles you care about in Apollo first and falls back to a LinkedIn web search. You review each person it found, and only the contacts you release are created in the CRM.

**Install:** add `@cinatra-ai/contact-discovery-agent` via the Cinatra marketplace or Extensions page. It needs `@cinatra-ai/crm-artifacts` and `@cinatra-ai/crm-connector`. Apollo is optional.

**Review and release:** each person is a contact item with its own review. When every item is approved, one card asks you to allow the write. If one is not approved, nothing is written. The agent looks nobody up in the CRM, so a repeated run can prepare the same people again. Watch for people you already have.

**API contract:** inputs are `accountId` (string, required, the ID the CRM tools return for the company), `titlePatterns` (default `["founder", "CEO", "CTO"]`), `maxContacts` (default `3`, at most `5`) and `apolloFirst` (default `true`; `false` skips Apollo). Outputs are `contactIds` (IDs of the created contacts), `apolloHitCount`, `webFallbackUsed` and `failures` (a list of `{name, error}`).

**Troubleshooting:** if Apollo returns nobody, verify that the company has a domain name in your CRM. People without an email or LinkedIn URL are skipped and appear in `failures`.

**Development:** the flow and its instructions live in `cinatra/oas.json`. The tests need Node and jq. Run `node extension-kind-gate.mjs` at the repo root before publishing.

## Works with

- Apollo
- LinkedIn

## Capabilities

- Discover decision-makers at a target account by job title
- Use Apollo people-search as the primary source when the Apollo connector is connected
- Fall back to a LinkedIn web search when Apollo is unavailable or returns no usable results
- Skip people without an email or LinkedIn URL
- File up to five people per run as contact items for review
- Create the released contacts at the right account
