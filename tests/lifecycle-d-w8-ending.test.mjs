import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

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
  assert.equal(refs.review_not_approved.message, refs.refuse_review.data.input.sentence);
  assert.equal(refs.review_not_approved.message, "The review did not approve a contact revision, so nothing was written to the CRM.");
  // Nothing confirmed, then some of the contacts, then all of them.
  const message = outsideComment(refs.discovery_summary.message);
  assert.ok(message.startsWith("{% if contactIds | length == 0 or contactIds | length > expected %}The CRM did not confirm the write.{% elif contactIds | length < expected %}"));
  const partial = message.split("{% elif contactIds | length < expected %}")[1].split("{% elif contactIds | length > 1 %}")[0];
  assert.equal(
    partial,
    "{% if contactIds | length == 1 %}1 contact was saved.{% else %}{{ contactIds | length }} contacts were saved.{% endif %} " +
      "{% if expected - (contactIds | length) == 1 %}1 was not saved.{% else %}{{ expected - (contactIds | length) }} were not saved.{% endif %}",
  );
  assert.match(refs.discovery_summary.message, /contacts were found and saved to the CRM\./);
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

test("the run ends with the search failures on every path, and with the write failures too after a write", () => {
  /** The steps of each path from the start to the end, with the last one that gives the end its failures. */
  const given = {};
  const sources = (oas.data_flow_connections ?? [])
    .filter((e) => e.destination_node.$component_ref === "end" && e.destination_input === "failures")
    .map((e) => `${e.source_node.$component_ref}.${e.source_output}`);
  const walk = (id, last, path) => {
    const own = sources.find((s) => s.startsWith(`${id}.`));
    if (id === "end") given[path.at(-1)] = last;
    else for (const { to } of controlEdges.filter((e) => e.from === id)) walk(to, own ?? last, [...path, id]);
  };
  walk(oas.start_node.$component_ref, undefined, []);
  assert.deepEqual(given, {
    no_contact: "discover.failures",
    review_not_approved: "discover.failures",
    discovery_summary: "result.failures",
  });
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
