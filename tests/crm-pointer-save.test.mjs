// cinatra#6464: the agent, not the CRM connector, saves the pointer of each CRM
// record its discover step wrote. One MapNode over crmContacts.
//
// The save runs in the pinned flow runtime as one objects_save call per record,
// a failing call tried three times. A MapNode stops at the first record whose
// three tries all fail: the records before it stay saved, the ones after it are
// not tried in that run.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(path.join(root, "cinatra/oas.json"), "utf8"));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const refs = oas.$referenced_components;

const STEP = "discover";
const AFTER = "discovery_summary";
const SAVES = [{ mapId: "save_contact_pointers", output: "crmContacts", variable: "contact", kind: "contact" }];

// The pointer the CRM connector saves today after each write (crm-connector,
// src/mcp/module.ts and src/integration/pointer-writer-core.ts): this type and
// exactly these three fields. The host keeps one row per type and external_id.
const CONNECTOR_TYPE = {
  account: "@cinatra-ai/entity-accounts:account",
  contact: "@cinatra-ai/entity-contacts:contact",
};
const CONNECTOR_FIELDS = ["external_id", "name", "type"];

const controlEdges = (oas.control_flow_connections ?? []).map((e) => [e.from_node.$component_ref, e.to_node.$component_ref]);
const hasControlEdge = (from, to) => controlEdges.some(([f, t]) => f === from && t === to);
const dataEdges = (oas.data_flow_connections ?? []).map(
  (e) => `${e.source_node.$component_ref}.${e.source_output}->${e.destination_node.$component_ref}.${e.destination_input}`,
);

/** The objects_save step inside the subflow of a MapNode. */
function saveStepOf(mapId) {
  const map = refs[mapId];
  assert.equal(map?.component_type, "MapNode", `${mapId} is not a MapNode`);
  const subflow = refs[map.subflow.$component_ref];
  assert.equal(subflow?.component_type, "Flow");
  const steps = Object.values(subflow.$referenced_components).filter((c) => c.component_type === "ApiNode");
  assert.equal(steps.length, 1, "the subflow does not hold exactly one step");
  return { subflow, step: steps[0] };
}

/** The body the flow runtime sends for one record, rendered from the step's own data. */
function bodyFor(step, variable, record, runId) {
  const render = (value) => {
    if (typeof value === "string") {
      return value
        .replace(/\{#[\s\S]*?#\}/g, "")
        .replace(`{{ ${variable}.id }}`, record.id)
        .replace(`{{ ${variable}.name }}`, record.name)
        .replace("{{ agent_run_id }}", runId);
    }
    return value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v)]))
      : value;
  };
  return render(step.data);
}

test("the agent depends on the CRM connector, which defines the pointer types it saves", () => {
  const dep = (pkg.cinatra?.dependencies ?? []).find((d) => d.packageName === "@cinatra-ai/crm-connector");
  assert.ok(dep, "no dependency on @cinatra-ai/crm-connector");
  assert.equal(dep.kind, "connector");
  assert.equal(dep.edgeType, "runtime");
  assert.equal(dep.requirement, "required");
});

for (const save of SAVES) {
  const { mapId, output, variable, kind } = save;

  test(`${STEP} returns the ${kind} records it wrote in ${output}, each with an id and a name`, () => {
    const out = (refs[STEP].outputs ?? []).find((o) => o.title === output);
    assert.ok(out, `${STEP} declares no ${output}`);
    assert.equal(out.type, "array");
    assert.equal(out.items?.type, "object");
    assert.deepEqual(Object.keys(out.items.properties).sort(), ["id", "name"]);
    assert.equal(out.items.properties.id.type, "string");
    assert.equal(out.items.properties.name.type, "string");
    assert.deepEqual([...out.items.required].sort(), ["id", "name"]);
    assert.ok(refs[STEP].data.system.includes(`\`${output}\``), `the instructions never name ${output}`);
  });

  test(`a MapNode saves each ${kind} of ${output} with one objects_save step, under the run`, () => {
    assert.ok(oas.nodes.some((n) => n.$component_ref === mapId), `${mapId} is not a step of the flow`);
    assert.ok(dataEdges.includes(`${STEP}.${output}->${mapId}.iterated_${variable}`), `${mapId} does not iterate ${output}`);
    assert.ok(dataEdges.includes(`start.cinatra_run_id->${mapId}.iterated_agent_run_id`), `${mapId} does not get the run id`);
    const { step } = saveStepOf(mapId);
    assert.equal(step.url, "{{CINATRA_BASE_URL}}/api/agents/passthrough");
    assert.equal(step.http_method, "POST");
    assert.equal(step.data.tool, "objects_save");
    assert.equal(step.data.agent_run_id, "{{ agent_run_id }}");
    assert.equal(step.data.input.typeHint, CONNECTOR_TYPE[kind]);
    assert.equal(step.metadata?.cinatra?.requiresApproval, false);
  });

  test(`each ${kind} save carries the record the CRM connector writes today, plus the run id`, () => {
    const { step } = saveStepOf(mapId);
    const records = [
      { id: `crm-${kind}-1`, name: "Ada Example" },
      { id: `crm-${kind}-2`, name: 'Example "Two"' },
    ];
    const bodies = records.map((r) => bodyFor(step, variable, r, "run-1"));
    assert.equal(bodies.length, records.length, "not one save per record");
    for (const [i, body] of bodies.entries()) {
      assert.equal(body.tool, "objects_save");
      assert.equal(body.agent_run_id, "run-1");
      assert.equal(body.input.typeHint, CONNECTOR_TYPE[kind]);
      assert.deepEqual(Object.keys(body.input.rawData).sort(), CONNECTOR_FIELDS);
      assert.deepEqual(body.input.rawData, { type: kind, external_id: records[i].id, name: records[i].name });
    }
  });

  test(`a second run sends the same ${kind} pointer identity, so it saves no second pointer`, () => {
    // The host keeps one row per type and external_id (core's real-database test
    // of the same save); this pins that a second run sends exactly that identity.
    const { step } = saveStepOf(mapId);
    const record = { id: `crm-${kind}-1`, name: "Ada Example" };
    const first = bodyFor(step, variable, record, "run-1");
    const second = bodyFor(step, variable, record, "run-2");
    assert.deepEqual(second.input, first.input);
    assert.notEqual(second.agent_run_id, first.agent_run_id);
  });
}

test("the saves run after the step that writes the records, and before the run goes on", () => {
  const chain = [STEP, ...SAVES.map((s) => s.mapId), AFTER];
  for (let i = 0; i < chain.length - 1; i += 1) {
    assert.ok(hasControlEdge(chain[i], chain[i + 1]), `no edge ${chain[i]} -> ${chain[i + 1]}`);
  }
  assert.ok(!hasControlEdge(STEP, AFTER), `${STEP} still skips the saves`);
});
