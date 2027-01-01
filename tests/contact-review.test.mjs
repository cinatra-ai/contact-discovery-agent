// The review and the release between the search and the write: what the flow files,
// which answer of a review lets it write, and what the write step gets. The jq
// programs of the flow run here on given input; no model and no CRM is called.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const steps = flow.$referenced_components;

/** Runs a template step and the programs of the step after it, as the flow does. */
function run(wrap, step, values) {
  const text = steps[wrap].template.replace(/\{\{ (\w+) \| tojson \| replace\('`', '\\\\u0060'\) \}\}/g, (_, name) => {
    assert.ok(Object.hasOwn(values, name), name);
    return JSON.stringify(values[name]).replaceAll("`", "\\u0060");
  });
  assert.doesNotMatch(text, /\{\{|`/);
  return Object.fromEntries(steps[step].outputs.map(({ title }) => [
    title, JSON.parse(execFileSync("jq", ["-c", steps[step].output_values[title]], { input: text, encoding: "utf8", stdio: "pipe" })),
  ]));
}

function next(id, verdict) {
  const branch = steps[id].mapping[verdict] ?? "default";
  return flow.control_flow_connections.find((e) => e.from_node.$component_ref === id && e.from_branch === branch).to_node.$component_ref;
}

const accountId = "crm:p:w:account";
const person = (i) => ({ name: "Person " + i, email: i + "@example.org", source: "apollo" });
const prepare = (result, maxContacts = 5) =>
  run("record_input", "contact_record", { result: typeof result === "string" ? result : JSON.stringify(result), accountId, maxContacts });

test("the search step only reads, and only the write step may call the CRM's create", () => {
  const tools = (id) => steps[id].metadata.cinatra.tools;
  assert.deepEqual(tools("discover"), ["crm_account_get", "web_search", "apollo_administration_get", "apollo_people_search"]);
  assert.deepEqual(steps.discover.data.toolbox_ids, ["cinatra-mcp", "web_search"]);
  assert.equal(steps.discover.metadata.cinatra.riskClass, "read_only");
  assert.deepEqual(tools("write_contact"), ["crm_contact_create"]);
  assert.doesNotMatch(JSON.stringify(steps.discover), /crm_contact_create/);
});

test("each person becomes one contact item with the company of the run and no CRM ID", () => {
  const all = { name: "Ada `A` Example", companyName: "Example", email: "ada@example.org", linkedinUrl: "https://www.linkedin.com/in/ada", title: 'CTO "West"', apolloPersonId: "7", source: "apollo" };
  const web = { name: "Bo Example", linkedinUrl: "https://www.linkedin.com/in/bo", source: "web" };
  const { verdict, content } = prepare([all, web]);
  assert.equal(next("contact_branch", verdict), "file_contact");
  const record = { cinatraCrmRecord: 1, kind: "contact", crmId: null, companyCrmId: accountId };
  assert.deepEqual(JSON.parse(content).map((m) => [m.title, JSON.parse(m.content)]), [
    [all.name, { ...record, fullName: all.name, jobTitle: all.title, email: all.email, linkedinUrl: all.linkedinUrl, companyName: "Example", source: { provider: "apollo", id: "7", retrievedAt: null } }],
    [web.name, { ...record, fullName: web.name, jobTitle: null, email: null, linkedinUrl: web.linkedinUrl, companyName: null, source: { provider: "web", id: null, retrievedAt: null } }],
  ]);
  const { tool, input, agent_run_id } = steps.file_contact.data;
  assert.deepEqual([tool, agent_run_id], ["artifact_materialize", "{{ cinatra_run_id }}"]);
  assert.deepEqual(input, {
    extension: "@cinatra-ai/crm-artifacts", objectTypeId: "@cinatra-ai/crm-artifacts:contact",
    declaredMime: "application/vnd.cinatra.crm-contact+json", node_id: "file_contact",
    content: "{{ content }}", memberContentField: "content", memberTitleField: "title", memberEchoFields: ["title"],
  });
});

test("never more people than asked for, and never more than five", () => {
  const people = [1, 2, 3, 4, 5, 6].map(person);
  for (const [limit, count] of [[-1, 0], [0, 0], [2, 2], [5, 5], [10, 5]]) {
    const { verdict, content } = prepare(people, limit);
    assert.deepEqual(JSON.parse(content).map((m) => m.title), people.slice(0, count).map((p) => p.name));
    assert.equal(next("contact_branch", verdict), count ? "file_contact" : "discovery_summary");
  }
});

test("a search without a person goes to the last message; one that cannot be used stops the run", () => {
  assert.equal(next("contact_branch", prepare([]).verdict), "discovery_summary");
  const whole = JSON.stringify([person(1)]);
  const stops = (result) => assert.throws(() => prepare(result), JSON.stringify(result));
  for (const result of [whole.slice(0, -5), "no JSON", "{}", "null", "```json\n" + whole + "\n```"]) stops(result);
  for (const bad of [
    "text", null, [person(1)], { ...person(1), name: " " }, { ...person(1), name: undefined }, { ...person(1), name: 7 },
    { ...person(1), email: undefined }, { ...person(1), email: " ", linkedinUrl: "" }, { ...person(1), source: undefined }, { ...person(1), source: "crm" },
    ...["email", "linkedinUrl", "title", "companyName", "apolloPersonId"].map((field) => ({ ...person(1), email: "a@example.org", linkedinUrl: "https://www.linkedin.com/in/a", [field]: { a: 1 } })),
  ]) stops([person(2), bad]);
});

const filed = [0, 1, 2].map((i) => ({ artifactId: "item-" + i, representationRevisionId: "filed-" + i, title: "Person " + i }));
const reviewed = filed.map(({ artifactId }, i) => ({ artifactId, representationRevisionId: "approved-" + i }));
/** The answer the application sends after the last decision: `targets` has only that item, `artifacts` has every one. */
const answer = (items = reviewed, changes = {}) => ({
  approved: true,
  review: {
    envelopeVersion: 1, decision: "approved", reviewTaskId: "review-1", comment: null, targets: items.slice(-1),
    artifacts: items.map((item) => ({ decision: "approved", comment: null, ...item })), ...changes,
  },
});
const check = (given, artifacts = filed) =>
  run("review_answer_wrap", "review_answer_check", { reviewDecision: typeof given === "string" ? given : JSON.stringify(given), artifacts });

test("when every filed item is approved, the write step gets the approved versions", () => {
  for (const count of [1, 2, 3]) {
    const { verdict, targets } = check(answer(reviewed.slice(0, count)), filed.slice(0, count));
    assert.equal(next("review_answer_branch", verdict), "write_contact");
    assert.deepEqual(targets, reviewed.slice(0, count));
  }
  // Each item keeps its own approved version, also when the review names the items in another order.
  const turned = [...reviewed].reverse();
  assert.deepEqual(check(answer(turned)).targets, turned);
  // Two equal people that the application filed as one item are written once.
  assert.deepEqual(check(answer(reviewed.slice(0, 1)), [filed[0], filed[0]]).targets, reviewed.slice(0, 1));
  assert.deepEqual([steps.review_contact.metadata.cinatra.requiresApproval, steps.review_contact.metadata.cinatra.artifactReview], [true, { targetsInput: "reviewTargets" }]);
});

test("nothing is written unless the review approved every filed item", () => {
  for (const given of [
    "", "no JSON", { ...answer(), approved: false }, answer(reviewed, { decision: "rejected" }), answer(reviewed, { envelopeVersion: 2 }),
    ...["not_approved", "waived", null].flatMap((decision) => reviewed.map((item, i) => answer(reviewed.with(i, { ...item, decision })))),
    answer(reviewed, { artifacts: undefined }), answer([]), answer(reviewed.slice(1)), answer([...reviewed, reviewed[0]]),
    answer(reviewed.with(0, { ...reviewed[0], artifactId: "another" })),
    ...[" ", null, 1].map((representationRevisionId) => answer(reviewed.with(0, { ...reviewed[0], representationRevisionId }))),
  ]) {
    const { verdict, targets } = check(given);
    assert.equal(next("review_answer_branch", verdict), "refuse_review", JSON.stringify(given));
    assert.deepEqual(targets, []);
  }
  assert.equal(check(answer([]), []).verdict, "refused");
  const sentence = "The review did not approve a contact revision, so nothing was written to the CRM.";
  assert.deepEqual([steps.refuse_review.data.tool, steps.refuse_review.data.input], ["run_refuse", { sentence }]);
  assert.equal(steps.review_not_approved.message, sentence);
});

test("one release card stands before the write, which gets items and versions only", () => {
  const { metadata, inputs } = steps.write_contact;
  assert.deepEqual(Object.values(steps).filter((s) => s.metadata?.cinatra?.publishes).map((s) => s.id), ["write_contact"]);
  assert.equal(metadata.cinatra.riskClass, "write");
  assert.deepEqual(metadata.cinatra.publishRows, [{ kind: "artifacts", label: "Contacts", input: "targets" }]);
  assert.deepEqual(inputs.map((i) => i.title), ["targets", "agent_run_id"]);
  assert.deepEqual(Object.keys(inputs[0].items.properties), ["artifactId", "representationRevisionId"]);
  // The request carries the approved versions: the value of the check, and nothing beside it.
  assert.equal(steps.write_contact.data.user.replace(/\{#[\s\S]*?#\}/g, ""), "Released contacts: {{ targets | tojson }}");
  assert.deepEqual(
    flow.data_flow_connections.filter((e) => e.destination_node.$component_ref === "write_contact")
      .map((e) => `${e.source_node.$component_ref}.${e.source_output} > ${e.destination_input}`).sort(),
    ["review_answer_check.targets > targets", "start.cinatra_run_id > agent_run_id"],
  );
});

test("the failures of the writes follow those of the search and name the person", () => {
  const search = [{ name: "apollo", error: "not_connected" }, { name: "CTO", error: "no `web` result" }];
  const join = (writeFailures, artifacts = filed) => run("failures_wrap", "all_failures", { searchFailures: search, writeFailures, artifacts }).failures;
  // Each failure gets the name of its own item, also in another order than the items were filed.
  assert.deepEqual(join([{ artifactId: "item-2", error: "timeout" }, { artifactId: "item-0", error: "refused" }, { artifactId: "of no item", error: "unknown" }]),
    [...search, { name: "Person 2", error: "timeout" }, { name: "Person 0", error: "refused" }, { name: "of no item", error: "unknown" }]);
  assert.deepEqual(join([]), search);
});

test("two people of one name whose writes fail alike stay two failures", () => {
  const artifacts = [filed[0], { ...filed[1], title: filed[0].title }];
  const writeFailures = [{ artifactId: "item-1", error: "refused" }, { artifactId: "item-0", error: "refused" }];
  const said = { name: "Person 0", error: "refused" };
  assert.deepEqual(run("failures_wrap", "all_failures", { searchFailures: [], writeFailures, artifacts }).failures, [said, said]);
});
