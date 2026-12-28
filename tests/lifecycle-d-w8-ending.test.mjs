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

const SEARCH_CODES = ["account_not_found", "ambiguous", "check_failed", "crm_id_in_result", "no_dedup_key", "no_name", "no_org_match", "no_web_result", "not_connected", "other_company"];
// The codes that the flow itself gives to a result it leaves out.
const FLOW_CODES = ["check_failed", "crm_id_in_result", "no_dedup_key", "no_name", "other_company", "over_the_limit", "unreadable_crm_id", "unreadable_result"];

// One sentence for each problem, the same after an empty search and after a write.
const REASONS =
  "{% for f in failures %}" +
  "{% if f.error == 'not_connected' %} Apollo is not connected, so only the web was searched." +
  "{% elif f.error == 'no_org_match' %} Apollo found no company of this name." +
  "{% elif f.error == 'no_web_result' %} A web search found no profile for the job title {{ f.name }}." +
  "{% elif f.error == 'no_dedup_key' %} {{ f.name }} was found but has no email address or profile link to save." +
  "{% elif f.error == 'ambiguous' %} More than one contact in the CRM matches {{ f.name }}, so none was used." +
  "{% elif f.error == 'other_company' %} {{ f.name }} is already in the CRM, but not at this company." +
  "{% elif f.error == 'over_the_limit' %} {{ f.name }} was found too, but the maximum was reached." +
  "{% elif f.error == 'crm_id_in_result' %} {{ f.name }} was left out, because the search result holds an ID of the CRM." +
  "{% elif f.error == 'no_name' %} {{ f.name }} was left out, because the search result names no person." +
  "{% elif f.error == 'unreadable_crm_id' %} {{ f.name }} was left out, because the CRM gave no ID that can be read." +
  "{% elif f.error == 'unreadable_result' %} {{ f.name }} was left out, because the search result could not be read." +
  "{% else %} A search or a save for {{ f.name }} did not succeed.{% endif %}" +
  "{% endfor %}";

const NO_CONTACT =
  "{# pyagentspec-input-hint (do not remove): {{ failures }} #}" +
  "{% if failures | map(attribute='error') | unique | list == ['account_not_found'] %}" +
  "No contacts were searched for: the company could not be found in the CRM." +
  "{% elif failures %}No contacts were saved for this company." + REASONS +
  "{% else %}No contacts were found for this company for the job titles you set.{% endif %}";

const SUMMARY =
  "{# pyagentspec-input-hint (do not remove): {{ contactIds }} {{ failures }} {{ originals }} {{ wasMerged }} {{ expected }} {{ searchFailures }} #}" +
  "{% if contactIds %}" +
  "{% if contactIds | length == 1 %}One contact was found and saved to the CRM" +
  "{% else %}{{ contactIds | length }} contacts were found and saved to the CRM{% endif %}" +
  "{% if originals | map(attribute='sourceProvider') | unique | list == ['web'] %} from a web search{% elif originals | map(attribute='sourceProvider') | unique | list == ['apollo'] %} from Apollo{% endif %}." +
  "{% if contactIds | length < expected %}" +
  "{% if expected - (contactIds | length) == 1 %} 1 was not saved.{% else %} {{ expected - (contactIds | length) }} were not saved.{% endif %}" +
  "{% elif contactIds | length == 1 %}" +
  "{% if wasMerged %} The contact was already in the CRM, so its existing contact record was used." +
  "{% else %} The contact was not in the CRM yet, so a new contact record was created for it.{% endif %}{% endif %}" +
  "{% if searchFailures %} {{ searchFailures | length }} other people or searches could not be used; they are listed with the run.{% endif %}" +
  "{% else %}No contacts were saved for this company. The CRM did not confirm the write.{% endif %}" + REASONS;

const failures = (title) => ({
  title,
  type: "array",
  json_schema: {
    items: {
      type: "object",
      properties: { name: { type: "string" }, error: { type: "string" } },
      required: ["name", "error"],
    },
  },
  default: [],
});

test("each of the three endings is a message to the person", () => {
  assert.deepEqual(nodesOfType("OutputMessageNode").map((node) => node.id).sort(), ["discovery_summary", "no_contact", "review_not_approved"]);
  assert.equal(refs.discovery_summary.metadata.cinatra.purpose, "plain-language-contact-discovery-ending");
  assert.deepEqual(refs.no_contact.inputs, [failures("failures")]);
  assert.deepEqual(refs.discovery_summary.inputs, [
    { title: "contactIds", type: "array", json_schema: { items: { type: "string" } }, default: [] },
    failures("failures"),
    { ...refs.contact_record.outputs.find((output) => output.title === "originals"), default: [] },
    { title: "wasMerged", type: "boolean" },
    { title: "expected", type: "integer" },
    failures("searchFailures"),
  ]);
});

test("each ending uses a plain sentence", () => {
  assert.equal(refs.no_contact.message, NO_CONTACT);
  assert.equal(refs.discovery_summary.message, SUMMARY);
  assert.equal(refs.refuse_review.data.tool, "run_refuse");
  assert.equal(refs.refuse_review.data.agent_run_id, "{{ cinatra_run_id }}");
  assert.equal(refs.review_not_approved.message, refs.refuse_review.data.input.sentence);
  assert.equal(refs.review_not_approved.message, "The review did not approve a contact revision, so nothing was written to the CRM.");
});

test("the search step and the flow give only the failure codes that the tables below hold", () => {
  const named = new Set([...refs.discover.data.system.matchAll(/\berror:\s*"([a-z_]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...named].sort(), SEARCH_CODES);
  const program = refs.contact_record.output_values.failures;
  const given = new Set([...program.matchAll(/(?:then|error:) "([a-z_]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...given].sort(), FLOW_CODES);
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

// The forms of the two endings, each with its meaning. Another form throws.
const FORMS = {
  "failures": "v.failures", "searchFailures": "v.searchFailures", "contactIds": "v.contactIds", "wasMerged": "v.wasMerged", "f.name": "f.name",
  "contactIds | length": "v.contactIds.length", "searchFailures | length": "v.searchFailures.length",
  "contactIds | length == 1": "v.contactIds.length === 1", "contactIds | length < expected": "v.contactIds.length < v.expected",
  "expected - (contactIds | length)": "v.expected - v.contactIds.length", "expected - (contactIds | length) == 1": "v.expected - v.contactIds.length === 1",
  "failures | map(attribute='error') | unique | list == ['account_not_found']": "only(v.failures, 'error', 'account_not_found')",
  "originals | map(attribute='sourceProvider') | unique | list == ['web']": "only(v.originals, 'sourceProvider', 'web')",
  "originals | map(attribute='sourceProvider') | unique | list == ['apollo']": "only(v.originals, 'sourceProvider', 'apollo')",
};
const form = (text) => {
  const code = /^f\.error == '([a-z_]+)'$/.exec(text);
  assert.ok(code || Object.hasOwn(FORMS, text), "a form this test does not read: " + text);
  return code ? `f.error === "${code[1]}"` : FORMS[text];
};
const reader = (message) => {
  const body = outsideComment(message).split(/(\{%.*?%\}|\{\{.*?\}\})/).map((part) => {
    const [, tag, rest] = /^\{% (if|elif|else|endif|for f in|endfor) ?(.*?) ?%\}$/.exec(part) ?? [];
    if (tag === "if") return `if (yes(${form(rest)})) {`;
    if (tag === "elif") return `} else if (yes(${form(rest)})) {`;
    if (tag === "else") return "} else {";
    if (tag === "for f in") return `for (const f of ${form(rest)}) {`;
    if (tag) return "}";
    const print = /^\{\{ (.*) \}\}$/.exec(part);
    assert.ok(print || !/\{[%{]/.test(part), "a tag this test does not read: " + part);
    return `out += ${print ? form(print[1]) : JSON.stringify(part)};`;
  });
  const yes = (value) => (Array.isArray(value) ? value.length > 0 : Boolean(value));
  const only = (list, key, value) => list.length > 0 && list.every((one) => one[key] === value);
  const run = new Function("v", "yes", "only", `let out = ""; ${body.join("\n")} return out;`);
  return (values) => run(values, yes, only);
};

// What a person reads for each problem, whatever stands beside it.
const GENERAL = (name) => ` A search or a save for ${name} did not succeed.`;
const SAID = {
  account_not_found: GENERAL,
  ambiguous: (name) => ` More than one contact in the CRM matches ${name}, so none was used.`,
  check_failed: GENERAL,
  crm_id_in_result: (name) => ` ${name} was left out, because the search result holds an ID of the CRM.`,
  no_dedup_key: (name) => ` ${name} was found but has no email address or profile link to save.`,
  no_name: (name) => ` ${name} was left out, because the search result names no person.`,
  no_org_match: () => " Apollo found no company of this name.",
  no_web_result: (name) => ` A web search found no profile for the job title ${name}.`,
  not_connected: () => " Apollo is not connected, so only the web was searched.",
  other_company: (name) => ` ${name} is already in the CRM, but not at this company.`,
  over_the_limit: (name) => ` ${name} was found too, but the maximum was reached.`,
  unreadable_crm_id: (name) => ` ${name} was left out, because the CRM gave no ID that can be read.`,
  unreadable_result: (name) => ` ${name} was left out, because the search result could not be read.`,
};
const KINDS = Object.keys(SAID);
const said = (list) => list.map((one) => (SAID[one.error] ?? GENERAL)(one.name)).join("");
const failed = (error) => ({ name: "name of " + error, error });

// Nothing saved: every set of the kinds of problems, in both orders.
const NOTHING_SAVED = [];
for (let set = 0; set < 2 ** KINDS.length; set++) {
  const list = KINDS.filter((_, bit) => set & (2 ** bit)).map(failed);
  for (const failures of list.length > 1 ? [list, [...list].reverse()] : [list]) {
    const text = !list.length ? "No contacts were found for this company for the job titles you set."
      : list.length === 1 && list[0].error === "account_not_found" ? "No contacts were searched for: the company could not be found in the CRM."
      : "No contacts were saved for this company." + said(failures);
    NOTHING_SAVED.push({ step: "no_contact", values: { failures }, text });
  }
}

// Two people with the same problem.
for (const kind of KINDS) {
  const failures = [failed(kind), { name: "second", error: kind }];
  NOTHING_SAVED.push({ step: "no_contact", values: { failures }, text: kind === "account_not_found" ? "No contacts were searched for: the company could not be found in the CRM." : "No contacts were saved for this company." + said(failures) });
}

// After a write: one to five filed contacts of every mix of sources, any number of them saved, with no problem of the search, each one and all.
// The write step reports each contact that was not saved, or none of them.
const FILED = [];
for (let apollo = 0; apollo <= 5; apollo++) for (let web = 0; apollo + web <= 5; web++) for (let crm = 0; apollo + web + crm <= 5; crm++) {
  const expected = apollo + web + crm;
  const originals = [["web", web], ["crm", crm], ["apollo", apollo]].flatMap(([sourceProvider, count]) => Array(count).fill({ place: "0", sourceProvider, original: "{}" }));
  // Which of a mix were saved is not known here, so a mix names no source.
  const source = apollo === expected ? " from Apollo" : web === expected ? " from a web search" : "";
  for (let saved = 0; expected && saved <= expected; saved++) for (const wasMerged of [true, false]) for (const reported of saved < expected ? [true, false] : [true]) for (const kinds of [[], ...KINDS.map((kind) => [kind]), KINDS]) {
    const searchFailures = kinds.map(failed);
    const failures = [...searchFailures, ...Array.from({ length: reported ? expected - saved : 0 }, (_, i) => ({ name: "unsaved " + i, error: "save_failed: not_connected" }))];
    const text = (saved === 0 ? "No contacts were saved for this company. The CRM did not confirm the write."
      : (saved === 1 ? "One contact was" : saved + " contacts were") + " found and saved to the CRM" + source + "." +
        (saved < expected ? (expected - saved === 1 ? " 1 was not saved." : ` ${expected - saved} were not saved.`)
          : saved > 1 ? ""
          : wasMerged ? " The contact was already in the CRM, so its existing contact record was used."
          : " The contact was not in the CRM yet, so a new contact record was created for it.") +
        (kinds.length ? ` ${kinds.length} other people or searches could not be used; they are listed with the run.` : "")) + said(failures);
    FILED.push({ step: "discovery_summary", values: { contactIds: Array.from({ length: saved }, (_, i) => "id " + i), failures, originals, wasMerged, expected, searchFailures }, text });
  }
}

const readsAs = (table) => {
  const read = { no_contact: reader(refs.no_contact.message), discovery_summary: reader(refs.discovery_summary.message) };
  const wrong = table.filter(({ step, values, text }) => read[step](values) !== text);
  assert.deepEqual(wrong.slice(0, 2).map(({ step, values, text }) => ({ values, is: read[step](values), text })), [], wrong.length + " of " + table.length);
};

// Wrong versions: the missing company hides the other problems, or counts only when it stands first; a problem without its sentence.
test("after an empty search the ending names every problem, in every combination", () => {
  assert.deepEqual(KINDS, [...new Set([...SEARCH_CODES, ...FLOW_CODES])].sort());
  readsAs(NOTHING_SAVED);
});

// Wrong versions: a mixed batch, or a contact of the CRM, reported as found by Apollo or on the web.
test("after a write the ending names a source only when every filed contact came from it", () => readsAs(FILED));
