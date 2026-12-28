// Lifecycle D W6 — this agent's declared state, asserted on the shipped
// manifest and the shipped service description.
//
// The declaration key: a dependency is a required `kind: "artifact"` entry in
// `cinatra.dependencies`; produces is `cinatra.produces` on the manifest, which
// is the only authority the host compiler reads; a binding is an end-node
// output's `cinatra.artifact` block. A produces mirror carried in the service
// description is optional, and when present must agree entry for entry with the
// manifest — the compiler refuses a mirror that disagrees.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const oas = JSON.parse(readFileSync(join(root, "cinatra/oas.json"), "utf8"));
const cinatra = pkg.cinatra ?? {};
const components = oas.$referenced_components ?? {};

const artifactDependencies = (cinatra.dependencies ?? []).filter(
  (d) => d.kind === "artifact",
);
const bindings = [];
for (const [id, comp] of Object.entries(components)) {
  if (comp?.component_type !== "EndNode") continue;
  for (const out of comp.outputs ?? []) {
    const binding = out?.cinatra?.artifact;
    if (binding) bindings.push({ node: id, output: out.title, binding });
  }
}
function approvalNodes(value, found = []) {
  if (Array.isArray(value)) {
    for (const v of value) approvalNodes(v, found);
  } else if (value && typeof value === "object") {
    if (value.metadata?.cinatra?.requiresApproval === true) found.push(value.id ?? "(anonymous)");
    for (const v of Object.values(value)) approvalNodes(v, found);
  }
  return found;
}
function startMeta() {
  for (const comp of Object.values(components)) {
    if (comp?.component_type === "StartNode") return comp;
  }
  throw new Error("no StartNode");
}

test("the produces mirror agrees with the manifest, entry for entry", () => {
  const mirror = oas.metadata?.cinatra?.produces;
  if (mirror === undefined) return;
  assert.deepEqual(mirror, cinatra.produces ?? []);
});

test("no start-node input is listed as both required and hidden", () => {
  const meta = startMeta().metadata?.cinatra ?? {};
  const hidden = new Set(meta.hidden ?? []);
  assert.deepEqual((meta.required ?? []).filter((t) => hidden.has(t)), []);
});

test("the manifest claims a gate only when the flow has one", () => {
  const claimed = cinatra.hasApprovalGates === true;
  const real = approvalNodes(oas).length > 0;
  if (claimed) assert.equal(real, true);
});

/** The steps that the connections lead through: each branching step takes the named branch, or its default. */
function path(...taken) {
  const steps = [];
  for (let at = oas.start_node.$component_ref; at; ) {
    assert.ok(!steps.includes(at), `${at} runs twice`);
    steps.push(at);
    const out = oas.control_flow_connections.filter((e) => e.from_node.$component_ref === at);
    const edge = out.length > 1 ? out.find((e) => taken.includes(e.from_branch)) ?? out.find((e) => e.from_branch === "default") : out[0];
    at = edge?.to_node.$component_ref;
  }
  return steps;
}

/** Every step that names the tool, in subflows too: a fixed call, or a model step that may call it. */
function stepsWithTool(tool, value = oas, found = []) {
  if (Array.isArray(value)) for (const v of value) stepsWithTool(tool, v, found);
  else if (value && typeof value === "object") {
    if (value.data?.tool === tool || value.metadata?.cinatra?.tools?.includes(tool)) found.push(value.id);
    for (const v of Object.values(value)) stepsWithTool(tool, v, found);
  }
  return found;
}

test("the connections lead through one filing step when the search found something, and through none when it did not", () => {
  const filing = stepsWithTool("artifact_materialize");
  assert.deepEqual(filing, ["file_contact"]);
  const calls = (...taken) => path(...taken).filter((id) => filing.includes(id)).length;
  assert.equal(calls("found", "approved"), 1);
  assert.equal(calls("found"), 1, "a refused review");
  assert.equal(calls(), 0, "an empty search");
  assert.ok(path("found", "approved").includes("write_contact"));
  assert.ok(path().includes("no_contact"));
});

test("the run files contact items before review and returns plain outputs", () => {
  assert.equal(cinatra.hasApprovalGates, true);
  assert.deepEqual(cinatra.produces, [
    { extension: "@cinatra-ai/crm-artifacts", objectTypeId: "@cinatra-ai/crm-artifacts:contact" },
  ]);
  assert.deepEqual(artifactDependencies, [{
    packageName: "@cinatra-ai/crm-artifacts", kind: "artifact", edgeType: "runtime",
    requirement: "required", versionConstraint: { kind: "semver-range", range: "^0.1.1" },
  }]);
  assert.equal(cinatra.dependencies.find(d => d.packageName === "@cinatra-ai/crm-connector").versionConstraint.range, "^0.1.7");
  assert.deepEqual(bindings, []);
});
