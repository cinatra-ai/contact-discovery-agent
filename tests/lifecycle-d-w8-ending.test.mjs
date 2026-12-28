import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { approval, runFlow } from "./flow-run.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => JSON.parse(readFileSync(path.join(root, rel), "utf8"));
const oas = read("cinatra/oas.json");

const refs = oas.$referenced_components;
const nodesOfType = (type) => Object.values(refs).filter((n) => n.component_type === type);
const controlEdges = (oas.control_flow_connections ?? []).map((e) => ({
  from: e.from_node.$component_ref,
  to: e.to_node.$component_ref,
  branch: e.from_branch,
}));
const outsideComment = (message) => String(message ?? "").replace(/\{#[\s\S]*?#\}/g, "");

test("each ending uses a plain sentence", () => {
  assert.equal(refs.no_contact.message, "No contact was found.");
  assert.equal(refs.refuse_review.data.tool, "run_refuse");
  assert.equal(refs.refuse_review.data.agent_run_id, "{{ cinatra_run_id }}");
  assert.equal(refs.review_not_approved.message, refs.refuse_review.data.input.sentence);
  assert.equal(refs.review_not_approved.message, "The review did not approve a contact revision, so nothing was written to the CRM.");
  assert.equal(
    outsideComment(refs.discovery_summary.message),
    "{% if contactIds | length == 0 or contactIds | length > expected %}The CRM did not confirm the write." +
      "{% elif contactIds | length < expected %}" +
      "{% if contactIds | length == 1 %}1 contact was saved.{% else %}{{ contactIds | length }} contacts were saved.{% endif %} " +
      "{% if expected - (contactIds | length) == 1 %}1 was not saved.{% else %}{{ expected - (contactIds | length) }} were not saved.{% endif %}" +
      "{% elif contactIds | length > 1 %}{{ contactIds | length }} contacts were found and saved to the CRM." +
      "{% elif wasMerged %}The contact was already in the CRM, so its existing contact record was used." +
      "{% else %}The contact was not in the CRM yet, so a new contact record was created for it.{% endif %}",
  );
});

function consumedInputs(node) {
  if (node.component_type === "EndNode") return node.outputs ?? [];
  return node.inputs ?? [];
}

/** Walk the flow the way the runtime loader does, returning each input it
 *  would demand from the StartStep. */
function unsourcedInputs() {
  const steps = new Map();
  for (const ref of oas.nodes ?? []) steps.set(ref.$component_ref, refs[ref.$component_ref]);
  const beginId = oas.start_node.$component_ref;
  const startTitles = new Set((steps.get(beginId)?.inputs ?? []).map((i) => i.title));
  const flowDataEdges = (oas.data_flow_connections ?? []).map((e) => ({
    from: e.source_node.$component_ref,
    key: `${e.destination_node.$component_ref}.${e.destination_input}`,
  }));
  const successors = (id) => controlEdges.filter((e) => e.from === id).map((e) => e.to);

  const violations = [];
  const visited = new Map();
  const queue = [[beginId, new Set()]];
  while (queue.length > 0) {
    const [id, incoming] = queue.pop();
    let produced = incoming;
    if (visited.has(id)) {
      const seen = visited.get(id);
      if ([...seen].every((k) => produced.has(k))) continue;
      produced = new Set([...produced].filter((k) => seen.has(k)));
    }
    visited.set(id, produced);

    const node = steps.get(id);
    if (!node) continue;
    if (id !== beginId) {
      for (const descriptor of consumedInputs(node)) {
        const key = `${id}.${descriptor.title}`;
        if (produced.has(key)) continue;
        if (Object.hasOwn(descriptor, "default")) continue;
        if (startTitles.has(descriptor.title)) continue;
        violations.push(key);
      }
    }

    const next = new Set(produced);
    for (const edge of flowDataEdges) if (edge.from === id) next.add(edge.key);
    for (const child of successors(id)) queue.push([child, new Set(next)]);
  }
  return violations;
}

test("every required step input has a source on every path that reaches it", () => {
  const found = unsourcedInputs();
  assert.deepEqual(
    found,
    [],
    "the runtime refuses to mount a flow whose step requires an input the StartStep does not carry: " + found.join(", "),
  );
});

test("each path to the end keeps the search failures, and the one through the write keeps the write failures too", () => {
  const search = [{ name: "Ada", error: "lookup failed" }];
  const failed = [{ name: "Bo", error: "refused" }];
  const person = { sourceProvider: "web", fullName: "Bo", email: "bo@example.org", original: { url: "https://example.org" } };
  const run = (found, decide) => runFlow({ accountId: "crm:hub:team:1", cinatra_run_id: "run-1" }, (step, given) => {
    if (step === "discover") return { result: JSON.stringify(found), apolloHitCount: 0, webFallbackUsed: true, failures: search };
    if (step === "file_contact") {
      const pin = { artifactId: "item", representationRevisionId: "revision" };
      return { artifacts: [{ ...pin, recordId: "", title: "Bo" }], reviewTargets: JSON.stringify([pin]) };
    }
    if (step === "review_contact") return { reviewDecision: decide(given.reviewTargets) };
    if (step === "write_contact") return { written: [], failures: failed };
    assert.ok(["insert_original", "refuse_review"].includes(step), step);
  });
  const ends = [run([], null), run([person], () => ""), run([person], approval)];
  assert.deepEqual(ends.map((r) => [r.state, r.trace.at(-2), r.outputs?.failures]), [
    ["completed", "no_contact", search],
    ["completed", "review_not_approved", search],
    ["completed", "discovery_summary", [...search, ...failed]],
  ]);
  // These are all the steps that lead to the end. A declined release is none of them: see the next test.
  assert.deepEqual(controlEdges.filter((e) => e.to === "end").map((e) => e.from).sort(), ["discovery_summary", "no_contact", "review_not_approved"]);
});

test("a declined release stops the run at the write step: no result, no pointer, no closing sentence", () => {
  const pin = { artifactId: "item", representationRevisionId: "revision" };
  const person = { sourceProvider: "web", fullName: "Bo", email: "bo@example.org", original: { url: "https://example.org" } };
  const calls = [];
  const answers = {
    discover: () => ({ result: JSON.stringify([person]), apolloHitCount: 0, webFallbackUsed: true, failures: [] }),
    file_contact: () => ({ artifacts: [{ ...pin, recordId: "", title: "Bo" }], reviewTargets: JSON.stringify([pin]) }),
    insert_original: () => ({}),
    review_contact: (given) => ({ reviewDecision: approval(given.reviewTargets) }),
    // The host refuses the call of a release that the person declined.
    write_contact: () => { throw new Error("declined"); },
  };
  const run = runFlow({ accountId: "crm:hub:team:1", cinatra_run_id: "run-1" }, (step, given) => {
    calls.push(step);
    return answers[step](given);
  });
  assert.deepEqual([run.state, run.at, run.why, run.outputs], ["failed", "write_contact", "declined", undefined]);
  assert.equal(run.trace.at(-1), "write_contact");
  assert.deepEqual(calls, ["discover", "file_contact", "insert_original", "review_contact", "write_contact"]);
});

// ---------------------------------------------------------------------------
// (B) an OutputMessageNode declares only inputs its template reads
// ---------------------------------------------------------------------------

test("an output message declares only inputs its template reads", () => {
  const offenders = [];
  for (const node of nodesOfType("OutputMessageNode")) {
    const rendered = outsideComment(node.message);
    for (const { title } of node.inputs ?? []) {
      if (!new RegExp(`\\b${title}\\b`).test(rendered)) offenders.push(`${node.id}.${title}`);
    }
  }
  assert.deepEqual(offenders, [], "the runtime rejects an input the template never reads: " + offenders.join(", "));
});
