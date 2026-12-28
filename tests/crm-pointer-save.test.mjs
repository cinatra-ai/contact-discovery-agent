// The pointers of the written records. The tests follow the connections of the
// shipped flow; the host, the CRM, the person and the two model steps are played.
// They hold what the flow sends and what it does with an answer, not what a model
// or the host does.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { flow, madeUpCrm, madeUpItems, pointerStore, runFlow } from "./flow-run.mjs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const refs = flow.$referenced_components;

const RUN = { accountId: "crm:hub%3Aeu:team%20a:company", maxContacts: 5 };
const web = (i) => ({ sourceProvider: "web", fullName: `Contact ${i}`, email: `${i}@example.org`, original: { url: `https://example.org/${i}` } });

/**
 * One run. `found` is the answer of the search step, `write` plays the CRM, `save` takes a pointer.
 * The write step is played by its instructions, from its own prompt: each released target, with the update flag of its entry.
 */
function run({ found = [web(1)], write, save, id = "run-1" }) {
  const items = madeUpItems();
  return runFlow({ ...RUN, cinatra_run_id: id }, (step, body) => {
    if (step !== "review_contact") assert.equal(body.agent_run_id, id, step);
    if (step === "discover") {
      assert.ok(body.user.startsWith(`Account: ${RUN.accountId}\n`));
      return { result: JSON.stringify(found), apolloHitCount: 0, webFallbackUsed: true, failures: [] };
    }
    if (step === "file_contact") {
      const artifacts = JSON.parse(body.input.content).map(({ content, ...echo }) => ({ ...echo, ...items.file(content) }));
      return { artifacts, reviewTargets: JSON.stringify(artifacts.map(({ artifactId, representationRevisionId }) => ({ artifactId, representationRevisionId }))) };
    }
    if (step === "insert_original") {
      const { artifact_id: artifactId, artifact_revision_id: representationRevisionId } = body.input.values;
      return assert.ok(items.has({ artifactId, representationRevisionId }));
    }
    if (step === "review_contact") return { reviewDecision: items.approve(body.reviewTargets) };
    if (step === "write_contact") {
      const [targets, contacts] = body.user.match(/^Released contacts: (.*)\ncontacts: (.*)$/).slice(1).map((json) => JSON.parse(json));
      return { failures: [], written: write(targets.map((pin) => [items.read(pin), contacts.find((c) => c.artifactId === pin.artifactId).update])) };
    }
    assert.equal(step, "save_contact_pointer");
    save(body);
    return { objectId: "object" };
  });
}
const never = () => assert.fail("a pointer was saved");
const ids = (pointers) => pointers.rows().map((r) => r.external_id);

test("the agent depends on the CRM connector, which defines the pointer types it saves", () => {
  const dep = (pkg.cinatra?.dependencies ?? []).find((d) => d.packageName === "@cinatra-ai/crm-connector");
  assert.ok(dep, "no dependency on @cinatra-ai/crm-connector");
  assert.deepEqual([dep.kind, dep.edgeType, dep.requirement], ["connector", "runtime", "required"]);
});

test("the flow, not the model, makes the pointers from the IDs the CRM returned", () => {
  const { outputs, data } = refs.write_contact;
  assert.deepEqual(outputs.map((o) => [o.title, o.type]), [["written", "array"], ["failures", "array"]]);
  assert.deepEqual(outputs[0].items, {
    type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id", "name"],
  });
  // The prompt gives the model the released versions and the update flags; the instructions say what to send.
  assert.equal(data.user, "{# pyagentspec-input-hint: {{ targets }} {{ contacts }} #}Released contacts: {{ targets | tojson }}\ncontacts: {{ contacts | tojson }}");
  assert.match(data.system, /For each released target make exactly one call\. Use crm_contact_update when update is true in its entry and crm_contact_create otherwise\. Pass only \{"artifactId": target\.artifactId, "representationRevisionId": target\.representationRevisionId\}\./);
  assert.doesNotMatch(data.system, /percent-decode|pointer|workspace/);
  assert.match(data.system, /Return `written` with one \{id,name\} per confirmed write in order: the exact scoped id and the name the CRM returned\./);
  const list = refs.contact_pointers.outputs.find((o) => o.title === "crmContacts");
  assert.deepEqual([...list.items.required].sort(), ["id", "name", "provider", "workspace"]);
});

test("one objects_save call per contact, under the run, saves the record the CRM connector writes today", () => {
  const sent = [];
  const written = [{ id: "crm:hub:team:1", name: "Ada Example" }, { id: "crm:hub:team:2", name: 'Example "Two"' }];
  const done = run({ found: [web(1), web(2)], write: () => written, save: (body) => sent.push(body) });
  assert.equal(done.state, "completed", done.why);
  assert.deepEqual(sent, written.map(({ name }, i) => ({
    tool: "objects_save",
    agent_run_id: "run-1",
    input: {
      typeHint: "@cinatra-ai/entity-contacts:contact",
      rawData: { type: "contact", external_id: String(i + 1), external_source: "hub", external_workspace: "team", name },
    },
  })));
  assert.deepEqual(done.outputs.contactIds, written.map((w) => w.id));
  const { save_contact_pointer: step } = refs.save_one_contact.$referenced_components;
  assert.equal(step.url, "{{CINATRA_BASE_URL}}/api/agents/passthrough");
  assert.equal(step.http_method, "POST");
  assert.equal(step.metadata.cinatra.requiresApproval, false);
  assert.deepEqual(done.trace.slice(done.trace.indexOf("write_contact")),
    ["write_contact", "contact_written", "contact_pointers", "save_contact_pointers", "result_wrap", "result", "discovery_summary", "end"]);
});

test("no confirmed write saves no pointer", () => {
  const done = run({ write: () => [], save: never });
  assert.deepEqual([done.state, done.outputs.contactIds], ["completed", []]);
});

test("each pointer has the decoded parts of the ID the CRM returned", () => {
  const whole = ["\u0001", "\u007f", "\u0080", "\u07ff", "\u0800", "\ud7ff", "\ue000", "\uffff", "\u{10000}", "\u{10ffff}"];
  const cases = [
    ["crm:hub%3Aeu:team%20a:42%2F7", "Ada `Example`", ["hub:eu", "team a", "42/7"]],
    ["crm:hub::9", "", ["hub", "", "9"]],
    ["crm:hub:M%C3%BCnchen%20%E2%82%AC%F0%9F%98%80:a%253Ab", "Bo", ["hub", "München €😀", "a%3Ab"]],
    ...whole.map((text) => [`crm:hub:team:${encodeURIComponent(text)}`, "Bo", ["hub", "team", text]]),
    ...whole.map((text) => [`crm:hub:small:${encodeURIComponent(text).toLowerCase()}`, "Bo", ["hub", "small", text]]),
  ];
  const pointers = pointerStore();
  assert.equal(run({ write: () => cases.map(([id, name]) => ({ id, name })), save: pointers.save }).state, "completed");
  assert.deepEqual(pointers.rows(), cases.map(([, name, [external_source, external_workspace, external_id]]) =>
    ({ type: "contact", external_id, external_source, external_workspace, name })));
});

test("an answer without a whole scoped ID stops the run and saves nothing", () => {
  const broken = [
    "%", "%4", "%GG", "A%2", "%80", "%C1%81", "%C0%80", "%C3", "%C3A", "%C3%28", "%E0%81%81", "%E2%82",
    "%ED%A0%80", "%F0%80%80%80", "%F0%9F%98", "%F4%90%80%80", "%F5%80%80%80", "%FF",
  ];
  for (const part of broken) assert.throws(() => decodeURIComponent(part), part);
  const ids = [
    ...broken.flatMap((part) => [`crm:hub:team:${part}`, `crm:hub:${part}:42`, `crm:${part}:team:42`]),
    "42", "crm:hub:42", "crm::team:42", "crm:hub:team:42\n", "crm:hub:team:4:2", " ", "xcrm:hub:team:42", "\ncrm:hub:team:42", "x\ncrm:hub:team:42", "crm:hub:team:42\nx",
  ];
  for (const id of [...ids, ""]) {
    const done = run({ write: () => [{ id: "crm:hub:team:1", name: "Ada" }, { id, name: "Bo" }], save: never });
    assert.deepEqual([done.state, done.at], ["failed", "contact_pointers"], JSON.stringify(id));
  }
});

test("a record that is confirmed twice is one contact, in every spelling of its ID", () => {
  for (const again of ["crm:hub:team:a%2Fb", "crm:hub:team:a%2fb", "crm:hub:%74eam:a%2Fb"]) {
    const pointers = pointerStore();
    let saves = 0;
    const save = (body) => { saves += 1; pointers.save(body); };
    const written = [{ id: "crm:hub:team:a%2Fb", name: "Ada" }, { id: again, name: "Bo" }];
    const done = run({ found: [web(1), web(2)], write: () => written, save });
    assert.equal(done.state, "completed", done.why);
    assert.deepEqual(done.outputs.contactIds, ["crm:hub:team:a%2Fb"]);
    assert.deepEqual([saves, ids(pointers)], [1, ["a/b"]]);
    // One of two: the closing sentence says that one was not saved.
    assert.deepEqual([done.seen.discovery_summary.contactIds.length, done.seen.discovery_summary.expected], [1, 2]);
  }
});

test("a run after a failed save finds the contacts it created, updates them and saves each pointer: no second record", () => {
  // The search is a model step. Its instructions ask for the CRM row it matched, unchanged.
  const { system } = refs.discover.data;
  assert.match(system, /For each candidate use crm_contact_search\(\{query\}\) by email or name\./);
  assert.match(system, /For a match use crm and the unchanged CRM row including its scoped id\./);

  const crm = madeUpCrm();
  const pointers = pointerStore();
  const search = () => [1, 2, 3].map(web).map((person) => {
    const [row] = crm.rows().filter((r) => r.email === person.email);
    return row ? { ...person, sourceProvider: "crm", original: row } : person;
  });
  const write = (items) => items.map(([item, update]) => crm.write(item, update));
  const tried = [];
  const flaky = (body) => {
    const { external_id } = body.input.rawData;
    tried.push(external_id);
    if (external_id === "2/7") throw new Error("not saved");
    pointers.save(body);
  };
  const first = run({ found: search(), write, save: flaky });
  assert.deepEqual([first.state, first.at], ["failed", "save_contact_pointers"]);
  assert.deepEqual(tried, ["1/7", "2/7"]);
  assert.deepEqual([crm.rows().length, ids(pointers)], [3, ["1/7"]]);

  for (const id of ["run-2", "run-3"]) {
    const later = run({ found: search(), write, save: pointers.save, id });
    assert.equal(later.state, "completed", later.why);
    assert.equal(later.seen.discovery_summary.wasMerged, true);
    assert.equal(crm.rows().length, 3, "a later run made a second record");
    assert.deepEqual(ids(pointers), ["1/7", "2/7", "3/7"]);
  }
});

test("the same record ID in two CRM workspaces gives two pointers", () => {
  const pointers = pointerStore();
  const written = ["crm:hub:team%20a:1", "crm:hub:team%20b:1"].map((id) => ({ id, name: "Ada" }));
  const done = run({ found: [web(1), web(2)], write: () => written, save: pointers.save });
  assert.deepEqual([done.state, done.outputs.contactIds.length], ["completed", 2]);
  assert.deepEqual(pointers.rows().map((r) => [r.external_workspace, r.external_id]), [["team a", "1"], ["team b", "1"]]);
});
