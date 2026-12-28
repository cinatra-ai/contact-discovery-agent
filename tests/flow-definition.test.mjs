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
  assert.deepEqual(cinatra.llm, { preferredProvider: "openai" });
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
    "contact_record.failures > discovery_summary.searchFailures",
    "contact_record.failures > end.failures",
    "contact_record.failures > no_contact.failures",
    "contact_record.failures > result_wrap.searchFailures",
    "contact_record.originals > review_target.originals",
    "contact_record.verdict > contact_branch.verdict",
    "contact_record.webFallbackUsed > discovery_summary.webFallbackUsed",
    "contact_record.webFallbackUsed > end.webFallbackUsed",
    "contact_written.output > contact_pointers.text",
    "discover.apolloHitCount > end.apolloHitCount",
    "discover.failures > record_input.failures",
    "discover.result > record_input.result",
    "discover.webFallbackUsed > record_input.webFallbackUsed",
    "file_contact.artifacts > result_wrap.artifacts",
    "file_contact.artifacts > review_answer_wrap.artifacts",
    "file_contact.artifacts > review_target.artifacts",
    "file_contact.reviewTargets > review_contact.reviewTargets",
    "original_rows.rows > keep_original.iterated_row",
    "record_input.output > contact_record.text",
    "release_targets.contacts > write_contact.contacts",
    "release_targets.expected > contact_written.expected",
    "release_targets.expected > discovery_summary.expected",
    "release_targets.targets > write_contact.targets",
    "release_targets.wasMerged > discovery_summary.wasMerged",
    "result.contactIds > discovery_summary.contactIds",
    "result.contactIds > end.contactIds",
    "result.failures > discovery_summary.failures",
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

/**
 * The first argument of each call in a jq program that takes a pattern, in order. The program is read
 * token by token, so spaces, line breaks and comments make no difference, and text inside a string is
 * no call. A string with code in it is refused, because a call could stand there. An argument that is anything but one plain string is given with a "code: " in front.
 */
const TAKES_PATTERN = new Set(["test", "match", "capture", "scan", "split", "splits", "sub", "gsub"]);
function patternsOf(program) {
  const tokens = [...program.matchAll(/#[^\n]*|"(?:[^"\\]|\\[\s\S])*"|[.$@]?[A-Za-z_]\w*|\s+|[\s\S]/g)].map((m) => m[0]).filter((t) => !/^(#|\s)/.test(t));
  for (const token of tokens) assert.ok(!token.startsWith('"') || /^"(?:[^"\\]|\\[^(])*"$/.test(token), `code inside a string: ${token}`);
  const found = [];
  tokens.forEach((name, i) => {
    if (!TAKES_PATTERN.has(name) || tokens[i + 1] !== "(") return;
    const argument = [];
    for (let depth = 0, at = i + 2; at < tokens.length; at += 1) {
      if (depth === 0 && (tokens[at] === ")" || tokens[at] === ";")) break;
      if ("([{".includes(tokens[at])) depth += 1;
      if (")]}".includes(tokens[at])) depth -= 1;
      argument.push(tokens[at]);
    }
    const [text] = argument;
    const plain = argument.length === 1 && text.startsWith('"');
    found.push(plain ? text.slice(1, -1) : `code: ${argument.join(" ")}`);
  });
  return found;
}

test("every call that takes a pattern is found, however it is written", () => {
  const program = 'def x: test("a"); x';
  assert.deepEqual(patternsOf(program), ["a"]);
  for (const [more, pattern] of [
    ['test( "b" )', "b"], ['test (\n\t"b"; "i")', "b"], ['test # why\n ( # "c"\n "b")', "b"], ['gsub("b"; "c")', "b"], ['[ .[] | match("b") ]', "b"],
    ["test($b)", "code: $b"], ['test("b" + "c")', 'code: "b" + "c"'], ['test(("b"))', 'code: ( "b" )'], ['test(["b", "i"])', 'code: [ "b" , "i" ]'],
  ]) {
    assert.deepEqual(patternsOf(`${program} | ${more}`), ["a", pattern], more);
  }
  for (const none of ['"test(\\"b\\")"', "# test(\"b\")", ".test", "$test", 'contest("b")']) assert.deepEqual(patternsOf(`${program} | ${none}`), ["a"], none);
  for (const hidden of ['"\\(.name | test("b"))"', 'test("\\(.b)")']) assert.throws(() => patternsOf(`${program} | ${hidden}`), /code inside a string/, hidden);
  // So one more pattern in a program of the flow is one more entry in the list below.
  for (const step of Object.values(refs)) {
    for (const own of Object.values(step.output_values ?? {})) assert.deepEqual(patternsOf(`${own} | test( "unexpected" )`), [...patternsOf(own), "unexpected"]);
  }
});

test("the flow programs use these patterns and no others, and each check of a value is held to the whole text", () => {
  // The flow has them as jq text, so each backslash stands twice.
  // The form of an ID has one definition: a value is an ID when it is of this form as a whole, and an outside
  // result holds one when any of its texts has this form somewhere.
  const WHOLE_ID = String.raw`code: "\\A" + crmForm + "\\z"`;
  const ID_INSIDE = "code: crmForm";
  const UTF8 = String.raw`\\A([^%]|%[0-7][0-9a-f]|%(c[2-9a-f]|d[0-9a-f])%[89ab][0-9a-f]|%e0%[ab][0-9a-f]%[89ab][0-9a-f]|%e[1-9a-cef](%[89ab][0-9a-f]){2}|%ed%[89][0-9a-f]%[89ab][0-9a-f]|%f0%[9ab][0-9a-f](%[89ab][0-9a-f]){2}|%f[1-3](%[89ab][0-9a-f]){3}|%f4%8[0-9a-f](%[89ab][0-9a-f]){2})*\\z`;
  const NOT_BLANK = String.raw`\\S`;
  // One check reads the CRM IDs in every program: the escapes of an ID and what is decoded, then the form.
  const ID = ["(?<s>(%[0-9A-Fa-f]{2})+)", "%(..)", UTF8, WHOLE_ID, ":"];
  const TRIM = String.raw`\\A\\s+|\\s+\\z`;
  const PROFILE = String.raw`\\A((https?:)?//)?([a-z0-9-]+\\.)*linkedin\\.com(:[0-9]+)?/(mwlite/)?in/(?<name>[^/?#]+)`;
  // Each program for itself, in the order it has them.
  const patterns = {};
  for (const [id, step] of Object.entries(refs)) {
    for (const [title, program] of Object.entries(step.output_values ?? {})) {
      const found = patternsOf(program);
      if (found.length > 0) patterns[`${id}.${title}`] = found;
    }
  }
  // What stands after an ID in a longer text is no part of the ID.
  const AFTER_ID = String.raw`([.~-]*[^\\w%.~-][\\s\\S]*|[.~-]+)\\z`;
  const NOT_SHOWN = String.raw`\\A\\s*email_not_unlocked@`;
  const search = [...ID, ID_INSIDE, NOT_BLANK, NOT_SHOWN, TRIM, PROFILE, ":", String.raw`crm\\z`, AFTER_ID];
  const review = [...ID, String.raw`\\A\\S+\\z`, NOT_BLANK];
  assert.deepEqual(patterns, {
    "contact_record.verdict": search, "contact_record.content": search, "contact_record.originals": search,
    "contact_record.failures": search, "contact_record.webFallbackUsed": search,
    "review_answer_check.verdict": review, "review_answer_check.targets": review,
    "contact_pointers.contactIds": ID, "contact_pointers.crmContacts": ID,
  });
});

test("every program that reads an ID of the CRM has the one definition of its form", () => {
  const definition = String.raw`def crmForm: "crm:[^:\\s]+:[^:\\s]*:[^:\\s]+"; def scoped: type == "string" and test("\\A" + crmForm + "\\z") and utf8; `;
  const readers = [];
  for (const [id, step] of Object.entries(refs)) {
    for (const [title, program] of Object.entries(step.output_values ?? {})) {
      if (!/crm:|crmForm|scoped|crmIds/.test(program)) continue;
      readers.push(`${id}.${title}`);
      assert.equal(program.split(definition).length, 2, `${id}.${title}`);
      assert.doesNotMatch(program.replace(definition, ""), /crm:|def (crmForm|scoped)\b/, `${id}.${title}`);
    }
  }
  assert.deepEqual(readers, [
    "contact_record.verdict", "contact_record.content", "contact_record.originals", "contact_record.failures", "contact_record.webFallbackUsed",
    "review_answer_check.verdict", "review_answer_check.targets", "contact_pointers.contactIds", "contact_pointers.crmContacts",
  ]);
});

test("the programs of one step check their input in the same words and differ only in what they give", () => {
  /** The program without its ending, which must be this one. */
  const before = (id, title, ending) => {
    const program = refs[id].output_values[title];
    assert.ok(program.endsWith(ending), `${id}.${title}`);
    return program.slice(0, -ending.length);
  };
  const search = before("contact_record", "verdict", 'if $kept == [] then "empty" else "found" end');
  assert.ok(search.endsWith(" as $kept | "));
  for (const [title, program] of Object.entries(refs.contact_record.output_values)) assert.ok(program.startsWith(search), title);
  assert.equal(before("review_answer_check", "verdict", 'if approved == [] then "refused" else "approved" end'), before("review_answer_check", "targets", "approved | tojson"));
  assert.equal(before("contact_pointers", "contactIds", "map(.id)"), before("contact_pointers", "crmContacts", "map(.pointer)"));
});

test("the filing, the kept originals and the refusal are calls to the application's passthrough", () => {
  for (const step of [refs.file_contact, refs.keep_one_original.$referenced_components.insert_original, refs.refuse_review]) {
    assert.deepEqual([step.component_type, step.url, step.http_method], ["ApiNode", "{{CINATRA_BASE_URL}}/api/agents/passthrough", "POST"], step.id);
  }
});

test("the flow lists each step that its connections name, once", () => {
  const named = oas.control_flow_connections.flatMap((c) => [c.from_node.$component_ref, c.to_node.$component_ref]);
  assert.deepEqual(oas.nodes.map((n) => n.$component_ref).sort(), [...new Set(named)].sort());
});

test("each connection leads from an output its step declares to an input its step declares", () => {
  const titles = (list) => (list ?? []).map((entry) => entry.title);
  // The end step gives what it gets; a map step gets the inputs of its flow under their "iterated_" names.
  const gets = (step) => step.component_type === "EndNode" ? titles(step.outputs)
    : step.component_type === "MapNode" ? titles(refs[step.subflow.$component_ref].inputs).map((title) => `iterated_${title}`) : titles(step.inputs);
  for (const part of [oas, refs.save_one_contact, refs.keep_one_original]) {
    const steps = part.$referenced_components;
    for (const e of part.data_flow_connections) {
      const [from, to] = [steps[e.source_node.$component_ref], steps[e.destination_node.$component_ref]];
      assert.ok(titles(from.component_type === "StartNode" ? from.inputs : from.outputs).includes(e.source_output), `${from.id} does not declare ${e.source_output}`);
      assert.ok(gets(to).includes(e.destination_input), `${to.id} does not declare ${e.destination_input}`);
    }
  }
});

test("each flow that a map step runs has one call, and these connections and no others", () => {
  const wires = (flow) => [
    flow.control_flow_connections.map((e) => `${e.from_node.$component_ref} > ${e.to_node.$component_ref}`),
    flow.data_flow_connections.map((e) => `${e.source_node.$component_ref}.${e.source_output} > ${e.destination_node.$component_ref}.${e.destination_input}`),
  ];
  const maps = Object.values(refs).filter((step) => step.component_type === "MapNode");
  assert.deepEqual(maps.map((step) => [step.id, step.subflow.$component_ref]).sort(),
    [["keep_original", "keep_one_original"], ["save_contact_pointers", "save_one_contact"]]);
  for (const [name, start, call, end, control, data] of [
    ["save_one_contact", "one_contact_start", "save_contact_pointer", "one_contact_end",
      ["one_contact_start > save_contact_pointer", "save_contact_pointer > one_contact_end"],
      ["one_contact_start.contact > save_contact_pointer.contact", "one_contact_start.agent_run_id > save_contact_pointer.agent_run_id", "save_contact_pointer.objectId > one_contact_end.objectId"]],
    ["keep_one_original", "original_start", "insert_original", "original_end",
      ["original_start > insert_original", "insert_original > original_end"],
      ["original_start.row > insert_original.row", "original_start.agent_run_id > insert_original.agent_run_id"]],
  ]) {
    const each = refs[name];
    assert.equal(each.start_node.$component_ref, start);
    assert.deepEqual(each.nodes.map((n) => n.$component_ref), [start, call, end]);
    assert.deepEqual(Object.entries(each.$referenced_components).map(([id, step]) => [id, step.component_type]),
      [[start, "StartNode"], [call, "ApiNode"], [end, "EndNode"]]);
    assert.deepEqual(wires(each), [control, data]);
  }
});
