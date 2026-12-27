import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const steps = flow.$referenced_components;

function extract(step, value) {
  const input = JSON.stringify(value);
  return Object.fromEntries(step.outputs.map(({ title }) => {
    const program = step.output_values[title];
    return [title, JSON.parse(execFileSync("jq", ["-c", program], { input, encoding: "utf8" }))];
  }));
}

function next(id, verdict) {
  const branch = steps[id].mapping[verdict] ?? "default";
  return flow.control_flow_connections.find((edge) =>
    edge.from_node.$component_ref === id && edge.from_branch === branch
  ).to_node.$component_ref;
}

const person = (i) => ({
  fullName: "Person " + i, email: i + "@example.org", sourceProvider: "apollo",
  original: { id: String(i), extra: { title: 'Director "West"' } },
});
const prepare = (people, limit = 5) =>
  extract(steps.contact_record, { result: JSON.stringify(people), limit });

test("search can only read and an empty result skips both cards", () => {
  const search = steps.discover;
  assert.equal(search.metadata.cinatra.riskClass, "read_only");
  assert.deepEqual(search.metadata.cinatra.tools, [
    "crm_account_get", "crm_contact_search", "web_search", "apollo_administration_get", "apollo_people_search",
  ]);
  assert.ok(search.data.toolbox_ids.includes("web_search"));
  assert.doesNotMatch(JSON.stringify(search), /crm_contact_(create|update)|objects_save|extension_data/);
  for (const people of [[], [{}], [{ ...person(1), original: null }], [{ ...person(1), sourceProvider: "crm" }]]) {
    assert.equal(next("contact_branch", prepare(people).verdict), "no_contact");
  }
});

test("each contact has its own record and original, up to the requested limit or five", () => {
  const people = [1, 2, 3, 4, 5, 6].map(person);
  assert.equal(prepare(people, 2).originals.length, 2);
  const records = prepare(people, 10);
  assert.equal(next("contact_branch", records.verdict), "file_contact");
  const members = JSON.parse(records.content);
  assert.equal(members.length, 5);
  const filing = steps.file_contact.data;
  assert.equal(filing.tool, "artifact_materialize");
  assert.equal(filing.agent_run_id, "{{ cinatra_run_id }}");
  assert.deepEqual(filing.input, {
    extension: "@cinatra-ai/crm-artifacts", objectTypeId: "@cinatra-ai/crm-artifacts:contact",
    declaredMime: "application/vnd.cinatra.crm-contact+json", node_id: "file_contact",
    content: "{{ content }}", memberTitleField: "title", memberContentField: "content", memberEchoFields: ["recordId"],
  });
  const artifacts = members.map(({ recordId }, i) => ({
    artifactId: "item-" + i, representationRevisionId: "revision-" + i, recordId,
  }));
  const { rows } = extract(steps.original_rows, { artifacts, originals: records.originals });
  for (const [i, member] of members.entries()) {
    assert.equal(member.recordId, "");
    assert.deepEqual(JSON.parse(member.content), {
      cinatraCrmRecord: 1, kind: "contact", fullName: people[i].fullName, email: people[i].email,
      firstName: null, lastName: null, phone: null, jobTitle: null, linkedinUrl: null,
      companyName: null, companyDomain: null, location: null,
      source: { provider: "apollo", id: null, retrievedAt: null },
    });
    assert.equal(rows[i].artifactId, artifacts[i].artifactId);
    assert.equal(rows[i].representationRevisionId, artifacts[i].representationRevisionId);
    assert.deepEqual(JSON.parse(rows[i].original), people[i].original);
  }
  const insert = steps.keep_one_original.$referenced_components.insert_original.data;
  assert.equal(insert.tool, "extension_data");
  assert.equal(insert.input.package, filing.input.extension);
  assert.equal(insert.input.table, "contacts");
  assert.equal(insert.input.operation, "insert");
  assert.equal(insert.input.values.source_json, "{{ row.original }}");
});

const artifacts = ["", "crm:p:w:1", "", "crm:p:w:2"].map((recordId, i) => ({
  artifactId: "item-" + i, representationRevisionId: "before-" + i, recordId,
}));
const targets = artifacts.map(({ artifactId }, i) => ({ artifactId, representationRevisionId: "approved-" + i }));
const check = (answer) => extract(steps.review_answer_check, { answer, artifacts });
const answer = (changes = {}) => JSON.stringify({
  approved: true, review: { envelopeVersion: 1, decision: "approved", targets, ...changes },
});

test("one review must approve the complete set of distinct filed items", () => {
  const gates = Object.values(steps).filter(s => s.component_type === "InputMessageNode");
  assert.deepEqual(gates, [steps.review_contact]);
  assert.equal(gates[0].metadata.cinatra.surfaceGateInputs, true);
  assert.equal(gates[0].metadata.cinatra.artifactReview.targetsInput, "reviewTargets");
  for (const bad of [
    "", "invalid", JSON.stringify({ ...JSON.parse(answer()), approved: false }), answer({ decision: "rejected" }), answer({ envelopeVersion: 2 }),
    answer({ targets: targets.slice(1) }), answer({ targets: [targets[1], ...targets.slice(1)] }),
    answer({ targets: [{ ...targets[0], artifactId: "another" }, ...targets.slice(1)] }),
    answer({ targets: [{ ...targets[0], representationRevisionId: " " }, ...targets.slice(1)] }),
  ]) {
    const result = check(bad);
    assert.equal(next("review_answer_branch", result.verdict), "refuse_review");
    assert.deepEqual(JSON.parse(result.targets), []);
  }
});

test("creates share a release and each update uses its own drawn ID even after review reorders items", () => {
  const approved = check(answer({ targets: [...targets].reverse() }));
  assert.equal(next("review_answer_branch", approved.verdict), "release_targets");
  const groups = extract(steps.release_targets, JSON.parse(approved.targets));
  assert.deepEqual(groups.targets0, [targets[0], targets[2]]);
  assert.deepEqual(groups.targets1, [targets[1]]);
  assert.deepEqual(groups.targets2, [targets[3]]);
  assert.equal(groups.recordId1, "crm:p:w:1");
  assert.equal(groups.recordId2, "crm:p:w:2");
  assert.equal(next("contact_branch_3", groups.found3), "result_wrap");
  const writes = Object.values(steps).filter(s => s.metadata?.cinatra?.publishes);
  assert.equal(writes.length, 6);
  for (const [i, step] of writes.entries()) {
    const meta = step.metadata.cinatra;
    assert.equal(meta.riskClass, "write");
    assert.equal(meta.requiresApproval, false);
    assert.deepEqual(meta.tools, [i ? "crm_contact_update" : "crm_contact_create"]);
    assert.deepEqual(meta.publishRows, [
      { kind: "artifacts", label: i ? "Contact" : "Contacts", input: "targets" },
      i ? { label: "CRM contact ID", input: "recordId" } : { label: "CRM account ID", input: "accountId" },
    ]);
    assert.match(step.data.system, /Pass only \{"artifactId": target.artifactId, "representationRevisionId": target.representationRevisionId\}/);
    assert.doesNotMatch(step.data.system, /recordJson|patch/);
    const source = key => flow.data_flow_connections.find(e =>
      e.destination_node.$component_ref === step.id && e.destination_input === key
    ).source_output;
    assert.equal(source("targets"), "targets" + i);
    if (i) assert.equal(source("recordId"), "recordId" + i);
    const save = "save_contact_pointers" + (i ? "_" + i : "");
    assert.equal(steps[save].subflow.$component_ref, "save_one_contact");
    assert.ok(flow.control_flow_connections.some(e => e.from_node.$component_ref === step.id && e.to_node.$component_ref === save));
  }
});

test("five existing contacts use the CRM IDs from their original records and skip creation", () => {
  const people = [1, 2, 3, 4, 5].map(i => ({
    ...person(i), sourceProvider: "crm", original: { id: "crm:p:w:" + i },
  }));
  const items = JSON.parse(prepare(people).content).map(({ content, recordId }, i) => {
    assert.equal(recordId, people[i].original.id);
    assert.ok(!content.includes(recordId));
    return { artifactId: "a" + i, representationRevisionId: "r" + i, recordId };
  });
  const pins = items.map(({ artifactId, representationRevisionId }) => ({ artifactId, representationRevisionId }));
  const checked = extract(steps.review_answer_check, { answer: answer({ targets: pins }), artifacts: items });
  const groups = extract(steps.release_targets, JSON.parse(checked.targets));
  assert.equal(next("contact_branch_0", groups.found0), "contact_branch_1");
  for (const [i, pin] of pins.entries()) {
    const index = i + 1;
    assert.equal(next("contact_branch_" + index, groups["found" + index]), "write_contact_" + index);
    assert.deepEqual(groups["targets" + index], [pin]);
    assert.equal(groups["recordId" + index], people[i].original.id);
  }
});

test("the result preserves scoped IDs and both search and write failures", () => {
  const search = { name: "Apollo", error: "not_connected" };
  const failed = { name: "Pat", error: "unconfirmed" };
  assert.deepEqual(extract(steps.result, {
    searchFailures: [search],
    writes: [{ contacts: ["crm:p:w:a"], failures: [failed] }, { contacts: ["crm:p:w:b"], failures: [] }],
  }), { contactIds: ["crm:p:w:a", "crm:p:w:b"], failures: [search, failed], wasMerged: false });
});
