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
const accountId = "crm:p:w:account";
const prepare = (people, limit = 5, more = {}) =>
  extract(steps.contact_record, { result: JSON.stringify(people), accountId, limit, failures: [], webFallbackUsed: false, ...more });

test("search can only read and an empty result skips both cards", () => {
  const search = steps.discover;
  assert.equal(search.metadata.cinatra.riskClass, "read_only");
  assert.deepEqual(search.metadata.cinatra.tools, [
    "crm_account_get", "web_search", "apollo_administration_get", "apollo_people_search",
  ]);
  // For which account, titles and run to search. What the instruction says is read in the review, not here.
  const { system, ...request } = search.data;
  assert.deepEqual(request, {
    agent_id: "contact-discovery-agent",
    agent_run_id: "{{ agent_run_id }}",
    cinatra_llm: { preferredProvider: "openai" },
    toolbox_ids: ["cinatra-mcp", "web_search"],
    user: "Account: {{ accountId }}\nTitles: {{ titlePatterns }}\nMaximum: {{ maxContacts }}\nApollo first: {{ apolloFirst }}",
  });
  assert.equal(typeof system, "string");
  assert.doesNotMatch(JSON.stringify(search), /crm_contact_(create|update)|objects_save|extension_data/);
  for (const people of [[], [{}], [{ ...person(1), original: null }], [{ ...person(1), sourceProvider: "crm" }]]) {
    assert.equal(next("contact_branch", prepare(people).verdict), "no_contact");
  }
});

test("each contact has its own record and original, up to the requested limit or five (wrong: a limit below zero or above five counts)", () => {
  const people = [1, 2, 3, 4, 5, 6].map(person);
  for (const [limit, count] of [[-1, 0], [0, 0], [2, 2], [5, 5], [10, 5]]) {
    const prepared = prepare(people, limit);
    assert.equal(prepared.originals.length, count);
    assert.deepEqual(JSON.parse(prepared.content).map(m => m.title), people.slice(0, count).map(p => p.fullName));
    assert.equal(prepared.verdict, count ? "found" : "empty");
  }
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
    content: "{{ content }}", memberTitleField: "title", memberContentField: "content", memberEchoFields: ["title", "place"],
  });
  const artifacts = members.map(({ title, place }, i) => ({
    artifactId: "item-" + i, representationRevisionId: "revision-" + i, title, place,
  }));
  // An original goes to its own item, in whatever order the two lists come.
  const filed = steps.file_contact.outputs.find((o) => o.title === "artifacts").items;
  for (const field of ["artifactId", "representationRevisionId", ...filing.input.memberEchoFields]) assert.ok(filed.required.includes(field), field);
  const { rows } = extract(steps.original_rows, { artifacts, originals: [...records.originals].reverse() });
  const shuffled = extract(steps.original_rows, { artifacts: [...artifacts].reverse(), originals: records.originals });
  assert.deepEqual(shuffled.rows.reverse(), rows);
  // Each item has one original and each original one item. Otherwise the step stops, before any original is kept.
  // The same holds for two items with one ID, and for an ID or a version of another form.
  const changed = (change) => artifacts.map((item, i) => (i === 1 ? { ...item, ...change } : item));
  const samePlace = artifacts.map((item, i) => (i === 1 ? { ...item, place: artifacts[0].place } : item));
  for (const [items, originals] of [
    [changed({ artifactId: artifacts[0].artifactId, representationRevisionId: artifacts[0].representationRevisionId }), records.originals],
    [changed({ artifactId: artifacts[0].artifactId }), records.originals],
    ...["", " ", "item 1", "item-1\n", 1, null].flatMap((bad) => [[changed({ artifactId: bad }), records.originals], [changed({ representationRevisionId: bad }), records.originals]]),
    [artifacts, records.originals.slice(1)], [artifacts, [...records.originals, records.originals[0]]],
    [samePlace, records.originals], [samePlace, records.originals.filter((o) => o.place !== artifacts[1].place)], [artifacts.slice(1), records.originals],
    [samePlace, records.originals.map((o) => (o.place === artifacts[1].place ? { ...o, place: artifacts[0].place } : o))],
  ]) {
    assert.throws(() => extract(steps.original_rows, { artifacts: items, originals }), (error) => /an item has no original of its own/.test(error.stderr));
  }
  for (const [i, member] of members.entries()) {
    assert.deepEqual(JSON.parse(member.content), {
      cinatraCrmRecord: 1, kind: "contact", crmId: null, companyCrmId: accountId, fullName: people[i].fullName, email: people[i].email,
      firstName: null, lastName: null, phone: null, jobTitle: null, linkedinUrl: null,
      companyName: null, companyDomain: null, location: null,
      source: { provider: "apollo", id: null, retrievedAt: null },
    });
    assert.equal(rows[i].artifactId, artifacts[i].artifactId);
    assert.equal(rows[i].representationRevisionId, artifacts[i].representationRevisionId);
    assert.deepEqual(JSON.parse(rows[i].original), people[i].original);
  }
  const insert = steps.keep_one_original.$referenced_components.insert_original.data;
  assert.deepEqual(insert, {
    tool: "extension_data",
    agent_run_id: "{{ agent_run_id }}",
    input: {
      package: "@cinatra-ai/crm-artifacts", operation: "insert", table: "contacts",
      values: {
        artifact_id: "{# pyagentspec-input-hint: {{ row }} #}{{ row.artifactId }}", artifact_revision_id: "{{ row.representationRevisionId }}",
        source_provider: "{{ row.sourceProvider }}", source_json: "{{ row.original }}",
      },
    },
  });
});

const artifacts = [0, 1, 2, 3].map((i) => ({ artifactId: "item-" + i, representationRevisionId: "before-" + i, title: person(i).fullName }));
const targets = artifacts.map(({ artifactId }, i) => ({ artifactId, representationRevisionId: "approved-" + i }));
const check = (answer) => extract(steps.review_answer_check, { answer, artifacts });
/** The answer the application sends after a person decided on each item: `targets` has only the item of one decision, `artifacts` has them all. */
const answer = ({ reviewed = targets, ...changes } = {}) => JSON.stringify({
  approved: true,
  review: {
    envelopeVersion: 1, decision: "approved", reviewTaskId: "review-1", comment: null, targets: reviewed.slice(-1),
    artifacts: reviewed.map((target) => ({ decision: "approved", comment: null, ...target })), ...changes,
  },
});

test("each of the distinct filed items must be approved, or nothing is released", () => {
  const gates = Object.values(steps).filter(s => s.component_type === "InputMessageNode");
  assert.deepEqual(gates, [steps.review_contact]);
  assert.equal(gates[0].metadata.cinatra.surfaceGateInputs, true);
  assert.equal(gates[0].metadata.cinatra.artifactReview.targetsInput, "reviewTargets");
  for (const bad of [
    "", "invalid", JSON.stringify({ ...JSON.parse(answer()), approved: false }), answer({ decision: "rejected" }), answer({ envelopeVersion: 2 }),
    ...["not_approved", "waived", "other", null].flatMap((decision) => targets.map((target, i) => answer({ reviewed: targets.with(i, { ...target, decision }) }))),
    answer({ targets, artifacts: undefined }), answer({ targets, artifacts: [] }), answer({ targets, artifacts: targets }),
    answer({ reviewed: targets.slice(1) }), answer({ reviewed: [targets[1], ...targets.slice(1)] }),
    answer({ reviewed: [{ ...targets[0], artifactId: "another" }, ...targets.slice(1)] }),
    ...[" ", "approved-0\n", "\napproved-0", "approved 0"].map((representationRevisionId) =>
      answer({ reviewed: [{ ...targets[0], representationRevisionId }, ...targets.slice(1)] })),
  ]) {
    const result = check(bad);
    assert.equal(next("review_answer_branch", result.verdict), "refuse_review");
    assert.deepEqual(JSON.parse(result.targets), []);
  }
  // Five items pass together, six do not.
  for (const [count, verdict] of [[5, "approved"], [6, "refused"]]) {
    const items = Array.from({ length: count }, (_, i) => ({ artifactId: "item-" + i, representationRevisionId: "r", title: "Person " + i }));
    assert.equal(extract(steps.review_answer_check, { answer: answer({ reviewed: items }), artifacts: items }).verdict, verdict);
  }
  // One item that stands twice in the filed list is no set of distinct items.
  const twice = [artifacts[0], artifacts[0]];
  for (const approved of [[targets[0]], [targets[0], targets[0]]]) {
    assert.equal(extract(steps.review_answer_check, { answer: answer({ reviewed: approved }), artifacts: twice }).verdict, "refused");
  }
});

test("an approval that names an item by a malformed ID is refused, also when both IDs are the same", () => {
  const approve = (artifactId, representationRevisionId) => extract(steps.review_answer_check, {
    artifacts: [{ artifactId, representationRevisionId: "before", title: "Person 1" }],
    answer: answer({ reviewed: [{ artifactId, representationRevisionId }] }),
  });
  assert.equal(approve("item-1", "revision-1").verdict, "approved");
  for (const bad of ["", " ", "item 1", " item-1", "item-1 ", "item-1\n", "\nitem-1", "item\n1", 1, null]) {
    for (const ids of [[bad, "revision-1"], ["item-1", bad]]) {
      const { verdict, targets: released } = approve(...ids);
      assert.deepEqual([verdict, released], ["refused", "[]"], JSON.stringify(ids));
    }
  }
});

test("one card pairs each approved revision with its contact even when review reverses the order", () => {
  const approved = check(answer({ reviewed: [...targets].reverse() }));
  assert.equal(next("review_answer_branch", approved.verdict), "release_targets");
  const release = extract(steps.release_targets, JSON.parse(approved.targets));
  assert.deepEqual(release, { targets, expected: targets.length });

  const writes = Object.values(steps).filter(s => s.metadata?.cinatra?.publishes);
  assert.deepEqual(writes, [steps.write_contact]);
  const [step] = writes;
  const meta = step.metadata.cinatra;
  assert.equal(meta.riskClass, "write");
  assert.equal(meta.requiresApproval, false);
  assert.deepEqual(meta.tools, ["crm_contact_create"]);
  assert.deepEqual(meta.publishRows, [
    { kind: "artifacts", label: "Contacts", input: "targets" },
  ]);
  // The step gets the IDs the host gave the filed items, their versions and the ID of the run: no name, no ID of the
  // CRM and no other text of the search. The host reads every value from the item.
  const text = { type: "string" };
  assert.deepEqual(step.inputs, [
    { title: "targets", type: "array", items: { type: "object", properties: { artifactId: text, representationRevisionId: text }, required: ["artifactId", "representationRevisionId"] } },
    { title: "agent_run_id", type: "string" },
  ]);
  // A failed write names its item, so that the flow can put the name back.
  assert.deepEqual(Object.keys(step.outputs.find((o) => o.title === "failures").json_schema.items.properties), ["artifactId", "error"]);
  assert.equal(steps.save_contact_pointers.subflow.$component_ref, "save_one_contact");
});

test("the result preserves scoped IDs and both search and write failures", () => {
  const search = { name: "Apollo", error: "not `connected`" };
  const failed = [{ artifactId: "b", error: "unconfirmed" }, { artifactId: "of no item", error: "refused" }];
  const artifacts = [{ artifactId: "a", title: "Ada" }, { artifactId: "b", title: "Pat `P`" }];
  const values = { searchFailures: [search], contactIds: ["crm:p:w:a", "crm:p:w:b"], failures: failed, artifacts };
  // The text that the first step writes from its template is what the second step reads.
  const text = steps.result_wrap.template.replace(/\{\{ (\w+) \| tojson \| replace\('`', '\\\\u0060'\) \}\}/g,
    (_, name) => JSON.stringify(values[name]).replaceAll("`", "\\u0060"));
  assert.doesNotMatch(text, /\{\{|`/);
  assert.deepEqual(extract(steps.result, JSON.parse(text)), { contactIds: values.contactIds,
    // The write step knows no names: the flow puts them back from the filed items.
    failures: [search, { name: "Pat `P`", error: "unconfirmed" }, { name: "of no item", error: "refused" }],
  });
});

test("a person with a last name, or only an email, as the name is filed (wrong: a full name is needed)", () => {
  const profile = "https://www.linkedin.com/in/lovelace";
  const row = { sourceProvider: "web", original: { url: profile } };
  for (const [fields, title] of [
    [{ lastName: "Lovelace", linkedinUrl: profile }, "Lovelace"],
    [{ firstName: "Ada", linkedinUrl: profile }, "Ada"],
    [{ firstName: "Ada", lastName: "Lovelace", linkedinUrl: profile }, "Ada Lovelace"],
    [{ email: "ada@example.org" }, "ada@example.org"],
  ]) {
    const { verdict, content, failures } = prepare([{ ...row, ...fields }]);
    assert.deepEqual([verdict, JSON.parse(content).map((c) => c.title), failures], ["found", [title], []]);
  }
});

test("the item holds every field that the search gave", () => {
  const fields = {
    fullName: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", jobTitle: "CTO", email: "ada@example.org", phone: "1",
    linkedinUrl: "https://www.linkedin.com/in/ada", companyName: "Example", companyDomain: "example.org", location: "London",
  };
  const retrievedAt = "2026-01-01T00:00:00Z";
  for (const provider of ["web", "apollo"]) {
    const [item] = JSON.parse(prepare([{ ...fields, retrievedAt, sourceProvider: provider, original: { a: 1 } }]).content);
    assert.deepEqual(JSON.parse(item.content), {
      cinatraCrmRecord: 1, kind: "contact", crmId: null, companyCrmId: accountId, ...fields, source: { provider, id: null, retrievedAt },
    });
  }
});

/** Person 2 with every field, as Apollo and the web give that person. */
const full = {
  fullName: "Person 2", firstName: "Person", lastName: "Two", jobTitle: "CTO", email: "2@example.org", phone: "1",
  linkedinUrl: "https://www.linkedin.com/in/two", companyName: "Example", companyDomain: "example.org", location: "London", retrievedAt: "2026-01-01",
};
const outside = ["apollo", "web"].map((sourceProvider) => ({ ...full, sourceProvider, original: { a: 1 } }));
/** One bad result beside two good ones: nothing is filed, and everyone is named, the bad result with its own reason. */
const stops = (bad, error, name = "Person 2") => {
  const { verdict, content, originals, failures } = prepare([person(1), bad, person(3)]);
  assert.deepEqual([verdict, content, originals, failures], ["empty", "[]", [], [
    { name: "Person 1", error: "check_failed" }, { name, error }, { name: "Person 3", error: "check_failed" },
  ]], JSON.stringify(bad));
};

test("a CRM ID in an outside result stops the filing (wrong: only its own fields, or only whole texts, are read)", () => {
  const id = "crm:p:w:7";
  for (const result of outside) {
    for (const more of [{ id }, { phone: id }, { original: { id } }, { original: { a: [{ b: `See ${id}, please.` }] } }, { original: { [id]: 1 } }, { original: { text: JSON.stringify({ id: "crm:p::a/b" }) } }, { original: { accountId } }]) {
      stops({ ...result, ...more }, "crm_id_in_result");
    }
    // Numbers and other names are no CRM ID.
    assert.equal(prepare([{ ...result, original: { id: 42, about: "crm: sales: service: support" } }]).verdict, "found");
  }
});

test("a result of another form stops the filing (wrong: a field of the item, the original or the source is not checked)", () => {
  const { cinatraCrmRecord, kind, crmId, companyCrmId, source, ...copied } = JSON.parse(JSON.parse(prepare([outside[0]]).content)[0].content);
  // So a field that is new in the item is a field that this test tries.
  assert.deepEqual({ ...copied, retrievedAt: source.retrievedAt }, full);
  for (const field of [...Object.keys(full), "error"]) {
    for (const value of [{ a: "b" }, ["a"], 7, true, false]) stops({ ...outside[1], [field]: value }, "unreadable_result", field === "fullName" ? "Person Two" : "Person 2");
  }
  for (const result of outside) {
    for (const original of [undefined, null, {}, [], [{ a: 1 }], "row"]) stops({ ...result, original }, "unreadable_result");
  }
  for (const sourceProvider of [undefined, "", "crm", "other"]) stops({ ...outside[0], sourceProvider }, "unreadable_result");
  for (const result of ["text", null, 7, [full]]) stops(result, "unreadable_result", "An unnamed result");
});

test("a failed result, and one without a name or without an address, stops the filing (wrong: it is only left out)", () => {
  for (const result of outside) {
    stops({ ...result, error: "timeout" }, "check_failed");
    stops({ ...result, fullName: " ", firstName: null, lastName: null, email: null }, "no_name", full.linkedinUrl);
    stops({ ...result, email: " ", linkedinUrl: null }, "no_dedup_key");
    // A person who is known only by the email is named by it.
    stops({ ...result, fullName: null, firstName: null, lastName: null, linkedinUrl: null, error: "timeout" }, "check_failed", "2@example.org");
    // An empty error is no error, and one address is enough.
    for (const more of [{ error: "" }, { email: null }, { linkedinUrl: null }]) assert.equal(prepare([{ ...result, ...more }]).verdict, "found");
    // Also a result that the limit would leave out.
    const beyond = prepare([person(1), person(3), { ...result, error: "timeout" }], 2);
    assert.deepEqual([beyond.verdict, beyond.failures.map((f) => f.name)], ["empty", ["Person 1", "Person 3", "Person 2"]]);
  }
});

test("each name and reason stands once in the failures (wrong: only one of the two lists is compared, or only the name)", () => {
  const said = { name: "Person 1", error: "check_failed" };
  const failures = [said, said, { name: "Person 1", error: "timeout" }];
  // Reported twice by the search, and given again by the flow, for two people of one name.
  assert.deepEqual(prepare([person(1), { ...person(2), fullName: "Person 1" }, "text"], 5, { failures }).failures, [said, failures[2], { name: "An unnamed result", error: "unreadable_result" }]);
  assert.deepEqual(prepare([], 5, { failures }).failures, [said, failures[2]]);
  const over = { name: "Person 3", error: "over_the_limit" };
  assert.deepEqual(prepare([1, 2, 3, 3].map(person), 2, { failures: [said] }).failures, [said, over]);
});

test("webFallbackUsed says whether a kept result came from the web (wrong: the word of the search step counts)", () => {
  const web = { ...person(1), sourceProvider: "web" };
  for (const said of [true, false]) {
    const source = (people) => prepare(people, 5, { webFallbackUsed: said }).webFallbackUsed;
    assert.deepEqual([source([web]), source([person(2), web]), source([person(2)]), source([])], [true, true, false, said]);
  }
});

test("a search answer that cannot be read stops the run instead of saying that nobody was found", () => {
  const whole = JSON.stringify([person(1)]);
  for (const result of [whole.slice(0, -5), "", "no JSON", "{}", "null", "```json\n" + whole + "\n```"]) {
    const input = JSON.stringify({ result, accountId, limit: 5, failures: [], webFallbackUsed: false });
    for (const [title, program] of Object.entries(steps.contact_record.output_values)) {
      assert.throws(() => execFileSync("jq", ["-c", program], { input, stdio: "pipe" }), title + ": " + result);
    }
  }
});

test("the fixed texts carry every value as JSON, without a backtick", () => {
  const templates = Object.fromEntries(Object.values(steps).filter((s) => s.component_type === "PluginTemplateNode").map((s) => [s.id, s.template]));
  // The pointer tests hold the text of contact_written.
  delete templates.contact_written;
  assert.deepEqual(templates, {
    record_input: String.raw`{ "result": {{ result | tojson | replace('` + "`" + String.raw`', '\\u0060') }}, "accountId": {{ accountId | tojson | replace('` + "`" + String.raw`', '\\u0060') }}, "limit": {{ maxContacts | tojson | replace('` + "`" + String.raw`', '\\u0060') }}, "failures": {{ failures | tojson | replace('` + "`" + String.raw`', '\\u0060') }}, "webFallbackUsed": {{ webFallbackUsed | tojson | replace('` + "`" + String.raw`', '\\u0060') }} }`,
    review_target: String.raw`{"artifacts": {{ artifacts | tojson | replace('` + "`" + String.raw`', '\\u0060') }}, "originals": {{ originals | tojson | replace('` + "`" + String.raw`', '\\u0060') }}}`,
    review_answer_wrap: String.raw`{"answer": {{ reviewDecision | tojson | replace('` + "`" + String.raw`', '\\u0060') }}, "artifacts": {{ artifacts | tojson | replace('` + "`" + String.raw`', '\\u0060') }}}`,
    result_wrap: String.raw`{"searchFailures": {{ searchFailures | tojson | replace('` + "`" + String.raw`', '\\u0060') }}, "contacts": {{ contactIds | tojson | replace('` + "`" + String.raw`', '\\u0060') }}, "failures": {{ failures | tojson | replace('` + "`" + String.raw`', '\\u0060') }}, "artifacts": {{ artifacts | tojson | replace('` + "`" + String.raw`', '\\u0060') }}}`,
  });
});

test("the tools the flow calls on every review are required", () => {
  const { cinatra } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const tool of ["extension_data", "run_refuse"]) {
    assert.equal(cinatra.consumes.find((c) => c.primitive === tool)?.requirement, "required", tool);
  }
});
