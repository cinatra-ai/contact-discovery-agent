// Follows the shipped flow, connection by connection, and each flow that a
// MapNode runs in the same way. A step gets only the inputs it declares; a MapNode
// gets all that its connections bring. The last step that ran gives an input its
// value, and only declared outputs go on.
// `call(id, body)` plays a step that asks the host, a model or a person. It gets
// what the step sends and nothing else: the rendered `data` of an ApiNode, the
// inputs of an InputMessageNode. It throws when the call fails, and that stops the
// run. Not played: the retries of the runtime, a model and the checks of the host.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const refs = flow.$referenced_components;

export const jq = (program, text) =>
  JSON.parse(execFileSync("jq", ["-c", program], { input: text, encoding: "utf8", stdio: "pipe" }));

function render(value, scope) {
  if (typeof value === "string") {
    return value.replace(/\{#[\s\S]*?#\}/g, "").replace(/\{\{\s*([\w.]+)\s*(\|[^}]*)?\}\}/g, (_, name, filter = "") => {
      const found = name.split(".").reduce((v, part) => v?.[part], scope);
      if (found === undefined) throw new Error(`${name} has no value`);
      const text = filter.includes("tojson") ? JSON.stringify(found) : String(found);
      return filter.includes("replace('`'") ? text.replaceAll("`", "\\u0060") : text;
    });
  }
  return value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, scope)]))
    : value;
}

/** The declared values out of the given ones, or their defaults. */
function declared(id, fields, given) {
  return Object.fromEntries((fields ?? []).map(({ title, default: fallback }) => {
    const value = given[title] ?? fallback;
    if (value === undefined) throw new Error(`${id} has no ${title}`);
    return [title, value];
  }));
}

/** One flow with its own steps and connections. `log` keeps the steps that ran and the inputs they got. */
function follow(part, inputs, call, log) {
  const steps = part.$referenced_components;
  const listed = new Set(part.nodes.map((n) => n.$component_ref));
  const arrived = {};
  const pass = (id, values) => {
    for (const e of part.data_flow_connections) {
      if (e.source_node.$component_ref !== id || values[e.source_output] === undefined) continue;
      (arrived[e.destination_node.$component_ref] ??= {})[e.destination_input] = values[e.source_output];
    }
  };
  let at = part.start_node.$component_ref;
  for (;;) {
    log.trace.push(at);
    if (!listed.has(at)) throw new Error(`${at} is no step of its flow`);
    const node = steps[at];
    const kind = node.component_type;
    const got = arrived[at] ?? {};
    if (kind === "EndNode") return declared(at, node.outputs, got);
    const given = kind === "StartNode" ? declared(at, node.inputs, inputs) : kind === "MapNode" ? got : declared(at, node.inputs, got);
    log.seen[at] = given;
    let branch;
    if (kind === "StartNode") pass(at, given);
    else if (kind === "PluginTemplateNode") pass(at, declared(at, node.outputs, { output: render(node.template, given) }));
    else if (kind === "PluginExtractNode") {
      pass(at, Object.fromEntries(node.outputs.map(({ title }) => [title, jq(node.output_values[title], given.text)])));
    } else if (kind === "BranchingNode") branch = node.mapping[Object.values(given)[0]] ?? "default";
    else if (kind === "MapNode") {
      const each = steps[node.subflow.$component_ref];
      const lists = each.inputs.filter((i) => i.type !== "array" && Array.isArray(given[`iterated_${i.title}`]));
      if (lists.length !== 1) throw new Error(`${at} got ${lists.length} lists`);
      for (const item of given[`iterated_${lists[0].title}`]) {
        const own = Object.fromEntries(each.inputs.map((i) => [i.title, i === lists[0] ? item : given[`iterated_${i.title}`]]));
        follow(each, own, call, { trace: [], seen: {} });
      }
    } else if (kind === "ApiNode") pass(at, declared(at, node.outputs, call(at, render(node.data, given)) ?? {}));
    else if (kind === "InputMessageNode") pass(at, declared(at, node.outputs, call(at, given)));
    else if (kind !== "OutputMessageNode") throw new Error(`${kind} is unknown`);
    const next = part.control_flow_connections.filter((e) => e.from_node.$component_ref === at && (!branch || e.from_branch === branch));
    if (next.length !== 1) throw new Error(`${at} has ${next.length} ways on`);
    at = next[0].to_node.$component_ref;
  }
}

export function runFlow(inputs, call) {
  const log = { trace: [], seen: {} };
  try {
    return { state: "completed", ...log, outputs: follow(flow, inputs, call, log) };
  } catch (error) {
    return { state: "failed", ...log, at: log.trace.at(-1), why: error.message };
  }
}

/** The answer of a person who approves every target of the review. */
export const approval = (reviewTargets) =>
  JSON.stringify({ approved: true, review: { decision: "approved", envelopeVersion: 1, targets: JSON.parse(reviewTargets) } });

/** The items of a made-up host. The review gives each item a new version, as a person's change does; only that one is released. */
export function madeUpItems() {
  const versions = new Map();
  const key = ({ artifactId, representationRevisionId }) => `${artifactId} ${representationRevisionId}`;
  let filed = 0;
  const released = new Set();
  return {
    file(content) {
      const pin = { artifactId: `item-${filed}`, representationRevisionId: `filed-${filed++}` };
      versions.set(key(pin), content);
      return pin;
    },
    approve(reviewTargets) {
      const targets = JSON.parse(reviewTargets).map((pin) => {
        const next = { ...pin, representationRevisionId: `approved-${pin.artifactId}` };
        versions.set(key(next), versions.get(key(pin)));
        released.add(key(next));
        return next;
      });
      return approval(JSON.stringify(targets));
    },
    has: (pin) => versions.has(key(pin)),
    /** The text of a released version, as the host fills it into the write. */
    read(pin) {
      if (!released.has(key(pin))) throw new Error(`${key(pin)} was not released`);
      return versions.get(key(pin));
    },
  };
}

/** The host's pointer rows: one per type, CRM, workspace and external id, as the host's identity rule has it. */
export function pointerStore() {
  const rows = new Map();
  return {
    rows: () => [...rows.values()],
    save({ input: { typeHint, rawData } }) {
      rows.set(JSON.stringify([typeHint, rawData.external_source, rawData.external_workspace, rawData.external_id]), rawData);
    },
  };
}

/** A made-up CRM that creates and changes records as the connector does: from the item, and by the ID the item holds. */
export function madeUpCrm() {
  const rows = new Map();
  return {
    rows: () => [...rows].map(([id, row]) => ({ id, ...row })),
    write(item, update) {
      const { crmId, name, fullName, domain, email } = JSON.parse(item);
      if (update ? !rows.has(crmId) : crmId) throw new Error("refused");
      const id = crmId ?? `crm:hub%3Aeu:team%20a:${rows.size + 1}%2F7`;
      rows.set(id, { name: name ?? fullName, domain, email });
      return { id, name: rows.get(id).name };
    },
  };
}
