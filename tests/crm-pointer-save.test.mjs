// cinatra#6464: the agent, not the CRM connector, saves the pointer of each CRM
// record its write step wrote. One MapNode over crmContacts.
//
// The save runs in the pinned flow runtime as one objects_save call per record,
// a failing call tried three times. A MapNode stops at the first record whose
// three tries all fail: the records before it stay saved, the ones after it are
// not tried in that run.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(path.join(root, "cinatra/oas.json"), "utf8"));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const refs = oas.$referenced_components;

const STEP = "write_contact";
const AFTER = "failures_wrap";
const SAVES = [{ mapId: "save_contact_pointers", output: "crmContacts", variable: "contact", kind: "contact" }];

// The pointer the CRM connector saves today after each write (crm-connector,
// src/mcp/module.ts and src/integration/pointer-writer-core.ts): this type and
// exactly these three fields. The host keeps one row per type and external_id.
const CONNECTOR_TYPE = {
  account: "@cinatra-ai/entity-accounts:account",
  contact: "@cinatra-ai/entity-contacts:contact",
};
const CONNECTOR_FIELDS = ["external_id", "name", "type"];

const controlEdges = (oas.control_flow_connections ?? []).map((e) => [e.from_node.$component_ref, e.to_node.$component_ref, e.from_branch]);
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

/**
 * Walk the flow document as the runtime runs it: follow the control edges from
 * the start, hand each step the values its data edges carry, take the model
 * step's answer from `answers`, and run each MapNode's one save step once per
 * item of its list, a failing save tried three times. A MapNode whose list is
 * missing fails the run, as the runtime does for an input with no value and no
 * default. `save(body)` answers whether the host saved the body. The flow's own
 * templates and programs run on what came before, and a branching step takes the
 * branch that their value names: no test tells the walk where to go.
 */
function walk(inputs, answers, save) {
  const values = new Map();
  const start = refs[oas.start_node.$component_ref];
  for (const input of start.inputs) values.set(`${start.id}.${input.title}`, inputs[input.title] ?? input.default);
  const inputsOf = (id) => {
    const found = {};
    for (const e of oas.data_flow_connections ?? []) {
      if (e.destination_node.$component_ref !== id) continue;
      const key = `${e.source_node.$component_ref}.${e.source_output}`;
      if (values.has(key) && values.get(key) !== undefined) found[e.destination_input] = values.get(key);
    }
    return found;
  };
  const sent = [];
  const steps = [start.id];
  let at = start.id;
  let taken;
  for (;;) {
    const next = controlEdges.filter(([from, , branch]) => from === at && branch === taken).map(([, to]) => to);
    if (next.length === 0) return { state: "completed", sent, steps };
    assert.equal(next.length, 1, `${at} leads to more than one step`);
    at = next[0];
    taken = undefined;
    steps.push(at);
    const node = refs[at];
    if (node.component_type === "BranchingNode") {
      taken = node.mapping[inputsOf(at)[node.inputs[0].title]] ?? "default";
    } else if (node.component_type === "PluginTemplateNode") {
      const given = inputsOf(at);
      values.set(`${at}.${node.outputs[0].title}`, node.template.replace(/\{\{ (\w+) \| tojson [^}]*\}\}/g, (_, name) => JSON.stringify(given[name])));
    } else if (node.component_type === "PluginExtractNode") {
      const input = inputsOf(at)[node.inputs[0].title];
      for (const [title, program] of Object.entries(node.output_values)) {
        values.set(`${at}.${title}`, JSON.parse(execFileSync("jq", ["-c", program], { input, encoding: "utf8" })));
      }
    } else if (node.component_type === "ApiNode" || node.component_type === "InputMessageNode") {
      const answer = answers[at] ?? {};
      for (const out of node.outputs ?? []) values.set(`${at}.${out.title}`, answer[out.title] ?? out.default);
    } else if (node.component_type === "MapNode") {
      const given = inputsOf(at);
      const { step } = saveStepOf(at);
      const listKey = Object.keys(given).find((k) => k.startsWith("iterated_") && Array.isArray(given[k]));
      if (!listKey) return { state: "failed", sent, why: `${at} got no list` };
      for (const item of given[listKey]) {
        const scope = {};
        for (const [k, v] of Object.entries(given)) scope[k.slice("iterated_".length)] = k === listKey ? item : v;
        const body = renderWith(step.data, scope);
        let saved = false;
        for (let tries = 0; tries < 3 && !saved; tries += 1) {
          sent.push(body);
          saved = save(body);
        }
        if (!saved) return { state: "failed", sent };
      }
    }
  }
}

function renderWith(value, scope) {
  if (typeof value === "string") {
    return value.replace(/\{#[\s\S]*?#\}/g, "").replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, name) =>
      String(name.split(".").reduce((v, part) => (v == null ? v : v[part]), scope)),
    );
  }
  return value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderWith(v, scope)]))
    : value;
}

/** The host's pointer rows: one per type and external id. */
function store() {
  const rows = new Map();
  return {
    rows,
    save: (body) => {
      rows.set(`${body.input.typeHint}|${body.input.rawData.external_id}`, body.input.rawData);
      return true;
    },
  };
}
const failing = () => false;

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

}

test("the saves run after the step that writes the records, and before the run goes on", () => {
  const chain = [STEP, ...SAVES.map((s) => s.mapId), AFTER];
  for (let i = 0; i < chain.length - 1; i += 1) {
    assert.ok(hasControlEdge(chain[i], chain[i + 1]), `no edge ${chain[i]} -> ${chain[i + 1]}`);
  }
  assert.ok(!hasControlEdge(STEP, AFTER), `${STEP} still skips the saves`);
});

const system = refs[STEP].data.system;
const RUN = { cinatra_run_id: "run-1", accountId: "crm-account-1" };
const CONTACTS = [1, 2, 3].map((n) => ({ id: `crm-contact-${n}`, name: `Contact ${n}` }));
/** One person found, filed and approved; the write step then answers with these contacts. */
const answerWith = (crmContacts) => ({
  discover: { result: JSON.stringify([{ name: "Ada Example", email: "ada@example.org", source: "apollo" }]), apolloHitCount: 1, webFallbackUsed: false, failures: [] },
  file_contact: { reviewTargets: "[]", artifacts: [{ artifactId: "item-1", representationRevisionId: "filed-1", title: "Ada Example" }] },
  review_contact: {
    reviewDecision: JSON.stringify({
      approved: true,
      review: { envelopeVersion: 1, decision: "approved", artifacts: [{ artifactId: "item-1", representationRevisionId: "approved-1", decision: "approved" }] },
    }),
  },
  [STEP]: { contactIds: crmContacts.map((c) => c.id), failures: [], crmContacts },
});

test("an account that cannot be found: the search step's own answer carries an empty result, so the run saves nothing and goes on", () => {
  const search = refs.discover.data.system;
  const step1 = search.slice(search.indexOf("### Step 1"), search.indexOf("### Step 2"));
  const answer = JSON.parse(step1.match(/```json\n([\s\S]*?)\n```/)[1]);
  assert.deepEqual(JSON.parse(answer.result), []);
  const run = walk(RUN, { ...answerWith(CONTACTS), discover: answer }, store().save);
  assert.equal(run.state, "completed");
  assert.deepEqual(run.sent, []);
  // The flow itself reads the empty result and goes to the last message: nothing is filed, reviewed or written.
  assert.deepEqual(run.steps, ["start", "discover", "record_input", "contact_record", "contact_branch", "discovery_summary", "end"]);
});

test("the saved external_id is the id the CRM returned, never the item's", () => {
  assert.match(
    system,
    /append `\{ id, name \}` of the returned `CrmContact` to `crmContacts\[\]`: the id and the name the CRM returned, never the id of the item/,
  );
  // A web candidate has no id at all; the contact the CRM created for it has one.
  const host = store();
  const run = walk(RUN, answerWith([{ id: "crm-contact-from-web", name: "Ada Example" }]), host.save);
  assert.equal(run.state, "completed");
  assert.deepEqual(run.sent.map((b) => b.input.rawData.external_id), ["crm-contact-from-web"]);
});

test("a save that fails three times stops the list; walking the same contacts again keeps one pointer each", () => {
  const host = store();
  const flaky = (body) => body.input.rawData.external_id !== CONTACTS[1].id && host.save(body);
  const first = walk(RUN, answerWith(CONTACTS), flaky);
  assert.equal(first.state, "failed");
  assert.deepEqual(first.sent.map((b) => b.input.rawData.external_id), [CONTACTS[0].id, CONTACTS[1].id, CONTACTS[1].id, CONTACTS[1].id]);
  assert.deepEqual([...host.rows.keys()].map((k) => k.split("|")[1]), [CONTACTS[0].id]);

  for (const runId of ["run-2", "run-3"]) {
    assert.equal(walk({ ...RUN, cinatra_run_id: runId }, answerWith(CONTACTS), host.save).state, "completed");
  }
  assert.deepEqual([...host.rows.keys()].map((k) => k.split("|")[1]).sort(), CONTACTS.map((c) => c.id));
});
