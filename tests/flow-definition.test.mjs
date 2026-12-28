// The definition this agent ships: which flow it is, which model it asks for,
// what its start step asks a person, where its model step calls, and what the
// run ends on. A change of the flow changes this file in the same pull request.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const oas = JSON.parse(readFileSync(join(root, "cinatra/oas.json"), "utf8"));
const refs = oas.$referenced_components;
const cinatra = oas.metadata.cinatra;
const titlesAndTypes = (list) => Object.fromEntries(list.map((entry) => [entry.title, entry.type]));

// The connections as sorted text, so that their place in the file does not count.
const dataWires = oas.data_flow_connections
  .map((c) => `${c.source_node.$component_ref}.${c.source_output} > ${c.destination_node.$component_ref}.${c.destination_input}`)
  .sort();
const controlWires = oas.control_flow_connections
  .map((c) => `${c.from_node.$component_ref}${c.from_branch ? `[${c.from_branch}]` : ""} > ${c.to_node.$component_ref}`)
  .sort();

// Every call to the application's model bridge, also inside a flow that another step runs.
const modelCalls = (value) => {
  if (!value || typeof value !== "object") return [];
  const own = value.component_type === "ApiNode" && String(value.url).includes("/api/llm-bridge") ? [value] : [];
  return [...own, ...Object.values(value).flatMap(modelCalls)];
};

// The start step's inputs that nothing accounts for. A person is asked for an
// input, or it is declared as plumbing; one in neither list is silently left to
// the caller. The flow that a map step runs for each entry asks nobody: there the
// lists do not count, and the map step has to be given every input.
const givenTo = (flow, step) =>
  new Set(
    flow.data_flow_connections
      .filter((edge) => edge.destination_node.$component_ref === step)
      .map((edge) => edge.destination_input),
  );
const openInputs = (flow, at = "", runBy = []) => {
  const open = [];
  for (const [id, component] of Object.entries(flow.$referenced_components ?? {})) {
    if (component.component_type === "StartNode") {
      const lists = component.metadata?.cinatra ?? {};
      const listed = [...(lists.required ?? []), ...(lists.hidden ?? [])];
      for (const { title } of component.inputs ?? []) {
        const settled = runBy.length > 0 ? runBy.every((fed) => fed.has("iterated_" + title)) : listed.includes(title);
        if (!settled) open.push(at + id + ": " + title);
      }
    }
    if (component.component_type === "MapNode" && component.subflow?.component_type === "Flow") {
      open.push(...openInputs(component.subflow, at + id + ".", [givenTo(flow, id)]));
    }
    if (component.component_type === "Flow") {
      const steps = Object.entries(flow.$referenced_components)
        .filter(([, c]) => c.component_type === "MapNode" && c.subflow?.$component_ref === id)
        .map(([step]) => givenTo(flow, step));
      open.push(...openInputs(component, at + id + ".", steps));
    }
  }
  return open;
};

test("the definition is an Agent Spec 26.1.0 flow that names this package", () => {
  assert.equal(oas.agentspec_version, "26.1.0");
  assert.equal(oas.component_type, "Flow");
  assert.equal(pkg.name, "@cinatra-ai/contact-discovery-agent");
  assert.equal(cinatra.packageName, pkg.name);
});

test("the flow asks for this model and nothing else", () => {
  assert.deepEqual(cinatra.llm, { preferredProvider: "openai", preferredModel: "gpt-5.5" });
});

test("the flow declares no toolboxes", () => {
  assert.ok(!Object.hasOwn(cinatra, "toolboxes"), "metadata.cinatra.toolboxes is declared");
});

test("the model step calls the application's model bridge under this agent's id and names no skill path", () => {
  const calls = modelCalls(oas);
  assert.deepEqual(calls.map((step) => step.id), ["discover", "write_contact"]);
  for (const step of calls) {
    assert.equal(step, refs[step.id]);
    assert.equal(step.url, "{{CINATRA_BASE_URL}}/api/llm-bridge");
    assert.equal(step.http_method, "POST");
    assert.deepEqual(step.data.cinatra_llm, cinatra.llm);
    assert.equal(step.data.agent_id, "contact-discovery-agent");
    // The bridge finds the skill from the agent id; a path here would bypass that.
    assert.equal(step.data.skill_source_path, undefined);
  }
});

test("the start step asks for these inputs and declares the others as plumbing", () => {
  assert.equal(oas.start_node.$component_ref, "start");
  const { required, hidden } = refs.start.metadata.cinatra;
  assert.deepEqual(required, ["accountId"]);
  assert.deepEqual([...hidden].sort(), ["apolloFirst", "cinatra_run_id", "maxContacts", "titlePatterns"]);
  assert.deepEqual([...required, ...hidden].sort(), refs.start.inputs.map((i) => i.title).sort());
  assert.deepEqual(oas.inputs.map((i) => i.title).sort(), refs.start.inputs.map((i) => i.title).sort());
});

test("every start step input is asked for, declared as plumbing or given by the map step", () => {
  assert.deepEqual(openInputs(oas), []);
});

test("a second model call inside a flow that a step runs is counted", () => {
  const flow = structuredClone(oas);
  const inner = flow.$referenced_components.save_one_contact;
  inner.$referenced_components.second_call = { ...refs.discover, id: "second_call" };
  const ids = modelCalls(flow).map((step) => step.id);
  assert.equal(ids.length, modelCalls(oas).length + 1);
  assert.ok(ids.includes("second_call"));
});

test("an input that the map step does not give is reported, also when it is listed", () => {
  const flow = structuredClone(oas);
  const inner = flow.$referenced_components.save_one_contact;
  const start = inner.$referenced_components.one_contact_start;
  const extra = { title: "extra", type: "string" };
  inner.inputs.push(extra);
  start.inputs.push(extra);
  start.metadata = { cinatra: { hidden: ["extra"] } };
  assert.deepEqual(openInputs(flow), ["save_one_contact.one_contact_start: extra"]);
  for (const node of Object.values(flow.$referenced_components)) {
    if (node.subflow?.$component_ref === "save_one_contact") {
      flow.data_flow_connections.push({ destination_input: "iterated_extra", destination_node: { $component_ref: node.id } });
    }
  }
  assert.deepEqual(openInputs(flow), []);
});

test("the run ends on these values", () => {
  for (const outputs of [refs.end.outputs, oas.outputs]) {
    assert.deepEqual(titlesAndTypes(outputs), {
      contactIds: "array",
      apolloHitCount: "integer",
      webFallbackUsed: "boolean",
      failures: "array",
    });
  }
});

test("the contact ids the run ends on are strings", () => {
  const contactIds = refs.end.outputs.find((o) => o.title === "contactIds");
  assert.equal(contactIds.json_schema.items.type, "string");
});

test("the flow has these connections and no others", () => {
  assert.deepEqual(controlWires, [
    "contact_branch[default] > no_contact",
    "contact_branch[found] > file_contact",
    "contact_pointers > save_contact_pointers",
    "contact_record > contact_branch",
    "contact_written > contact_pointers",
    "discover > record_input",
    "discovery_summary > end",
    "file_contact > review_target",
    "keep_original > review_contact",
    "no_contact > end",
    "original_rows > keep_original",
    "record_input > contact_record",
    "refuse_review > review_not_approved",
    "release_targets > write_contact",
    "result > discovery_summary",
    "result_wrap > result",
    "review_answer_branch[approved] > release_targets",
    "review_answer_branch[default] > refuse_review",
    "review_answer_check > review_answer_branch",
    "review_answer_wrap > review_answer_check",
    "review_contact > review_answer_wrap",
    "review_not_approved > end",
    "review_target > original_rows",
    "save_contact_pointers > result_wrap",
    "start > discover",
    "write_contact > contact_written",
  ]);
  assert.deepEqual(dataWires, [
    "contact_pointers.contactIds > result_wrap.contactIds",
    "contact_pointers.crmContacts > save_contact_pointers.iterated_contact",
    "contact_record.content > file_contact.content",
    "contact_record.originals > review_target.originals",
    "contact_record.verdict > contact_branch.verdict",
    "contact_written.output > contact_pointers.text",
    "discover.apolloHitCount > end.apolloHitCount",
    "discover.failures > end.failures",
    "discover.failures > result_wrap.searchFailures",
    "discover.result > record_input.result",
    "discover.webFallbackUsed > end.webFallbackUsed",
    "file_contact.artifacts > review_answer_wrap.artifacts",
    "file_contact.artifacts > review_target.artifacts",
    "file_contact.reviewTargets > review_contact.reviewTargets",
    "original_rows.rows > keep_original.iterated_row",
    "record_input.output > contact_record.text",
    "release_targets.contacts > write_contact.contacts",
    "release_targets.expected > discovery_summary.expected",
    "release_targets.targets > write_contact.targets",
    "release_targets.wasMerged > discovery_summary.wasMerged",
    "result.contactIds > discovery_summary.contactIds",
    "result.contactIds > end.contactIds",
    "result.failures > end.failures",
    "result_wrap.output > result.text",
    "review_answer_check.targets > release_targets.text",
    "review_answer_check.verdict > review_answer_branch.verdict",
    "review_answer_wrap.output > review_answer_check.text",
    "review_contact.reviewDecision > review_answer_wrap.reviewDecision",
    "review_target.output > original_rows.text",
    "start.accountId > discover.accountId",
    "start.accountId > record_input.accountId",
    "start.apolloFirst > discover.apolloFirst",
    "start.cinatra_run_id > discover.agent_run_id",
    "start.cinatra_run_id > file_contact.cinatra_run_id",
    "start.cinatra_run_id > keep_original.iterated_agent_run_id",
    "start.cinatra_run_id > refuse_review.cinatra_run_id",
    "start.cinatra_run_id > save_contact_pointers.iterated_agent_run_id",
    "start.cinatra_run_id > write_contact.agent_run_id",
    "start.maxContacts > discover.maxContacts",
    "start.maxContacts > record_input.maxContacts",
    "start.titlePatterns > discover.titlePatterns",
    "write_contact.failures > result_wrap.failures",
    "write_contact.written > contact_written.written",
  ]);
});

test("every pattern of the flow programs is held to the whole text, and one check reads the CRM IDs", () => {
  const programs = Object.values(refs).flatMap((step) => Object.values(step.output_values ?? {}));
  const patterns = programs.flatMap((program) =>
    [...program.matchAll(/\b(?:test|match|capture|scan|split|splits|sub|gsub)\("((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]));
  assert.ok(patterns.length > 5);
  // `$` also stands before a last line break; outside a character class neither anchor may be used.
  for (const pattern of patterns) assert.doesNotMatch(pattern.replace(/\[[^\]]*\]/g, ""), /[$^]/, pattern);
  const checks = programs.filter((program) => program.includes("crm:")).map((program) => program.match(/^def hex: .*?def identity: [^;]*;/)?.[0]);
  assert.equal(checks.length, 7);
  assert.equal(new Set(checks).size, 1, "a step reads a CRM ID in its own way");
  assert.ok(checks[0]);
});
