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
const titlesAndTypes = (list) => list.map((entry) => [entry.title, entry.type]);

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
  const calls = Object.entries(refs).filter(([, c]) => c.component_type === "ApiNode");
  assert.deepEqual(calls.map(([id]) => id), ["discover"]);
  for (const id of ["discover"]) {
    const step = refs[id];
    assert.equal(step.id, id);
    assert.equal(step.url, "{{CINATRA_BASE_URL}}/api/llm-bridge");
    assert.equal(step.http_method, "POST");
    assert.equal(step.data.agent_id, "contact-discovery-agent");
    // The bridge finds the skill from the agent id; a path here would bypass that.
    assert.equal(step.data.skill_source_path, undefined);
  }
});

test("the start step asks for these inputs and declares the others as plumbing", () => {
  const { required, hidden } = refs.start.metadata.cinatra;
  assert.deepEqual(required, ["accountId"]);
  assert.deepEqual(hidden, ["titlePatterns", "maxContacts", "apolloFirst", "cinatra_run_id"]);
  assert.deepEqual([...required, ...hidden].sort(), refs.start.inputs.map((i) => i.title).sort());
});

// An input in neither list is never asked for: the run starts with whatever the
// caller passed. The flow that a map step runs for each entry is never asked for
// anything either; there, the map step itself has to be given every input.
test("no start step leaves an input neither listed nor fed", () => {
  const fed = (step, title) =>
    oas.data_flow_connections.some(
      (edge) =>
        edge.destination_node.$component_ref === step &&
        [title, "iterated_" + title].includes(edge.destination_input),
    );
  const forgotten = [];
  const visit = (components, at, runBy) => {
    for (const [id, component] of Object.entries(components ?? {})) {
      if (component.component_type === "StartNode") {
        const lists = component.metadata?.cinatra ?? {};
        const named = new Set([...(lists.required ?? []), ...(lists.hidden ?? [])]);
        for (const { title } of component.inputs ?? []) {
          if (named.has(title)) continue;
          if (runBy.length > 0 && runBy.every((step) => fed(step, title))) continue;
          forgotten.push(at + id + ": " + title);
        }
      }
      if (component.component_type === "Flow") {
        const steps = Object.entries(refs)
          .filter(([, c]) => c.component_type === "MapNode" && c.subflow?.$component_ref === id)
          .map(([step]) => step);
        visit(component.$referenced_components, at + id + ".", steps);
      }
    }
  };
  visit(refs, "", []);
  assert.deepEqual(forgotten, []);
});

test("the run ends on these values", () => {
  assert.deepEqual(titlesAndTypes(refs.end.outputs), [
    ["contactIds", "array"],
    ["apolloHitCount", "integer"],
    ["webFallbackUsed", "boolean"],
    ["failures", "array"],
  ]);
});

test("the contact ids the run ends on are strings", () => {
  const contactIds = refs.end.outputs.find((o) => o.title === "contactIds");
  assert.equal(contactIds.json_schema.items.type, "string");
});

test("the flow has 14 data connections and 4 control connections", () => {
  assert.equal(oas.data_flow_connections.length, 14);
  assert.equal(oas.control_flow_connections.length, 4);
});
