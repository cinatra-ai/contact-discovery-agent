// Runs the shipped flow as the flow runtime does. Each step gets only the inputs
// it declares, the last step that ran gives an input its value, and only declared
// outputs go on. `call(id, given, body)` plays a step that asks the host or a
// person; it throws when the call fails. A MapNode tries a failing call three
// times and stops the run at the first item that never succeeds.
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

function runMap(node, given, call) {
  const subflow = refs[node.subflow.$component_ref].$referenced_components;
  const [step] = Object.values(subflow).filter((c) => c.component_type === "ApiNode");
  const list = Object.keys(given).find((key) => Array.isArray(given[key]));
  if (!list) throw new Error(`${node.id} got no list`);
  for (const item of given[list]) {
    const scope = Object.fromEntries(Object.entries(given).map(([k, v]) => [k.replace("iterated_", ""), k === list ? item : v]));
    for (let tries = 1; ; tries += 1) {
      try {
        call(step.id, scope, render(step.data, scope));
        break;
      } catch (error) {
        if (tries === 3) throw error;
      }
    }
  }
}

export function runFlow(inputs, call) {
  const arrived = {};
  const seen = {};
  const trace = [];
  const pass = (id, values) => {
    for (const e of flow.data_flow_connections) {
      if (e.source_node.$component_ref !== id || values[e.source_output] === undefined) continue;
      (arrived[e.destination_node.$component_ref] ??= {})[e.destination_input] = values[e.source_output];
    }
  };
  let at = flow.start_node.$component_ref;
  try {
    for (;;) {
      trace.push(at);
      const node = refs[at];
      const kind = node.component_type;
      if (kind === "EndNode") return { state: "completed", trace, seen, outputs: declared(at, node.outputs, arrived[at] ?? {}) };
      const given = kind === "StartNode" ? declared(at, node.inputs, inputs)
        : kind === "MapNode" ? arrived[at] ?? {} : declared(at, node.inputs, arrived[at] ?? {});
      seen[at] = given;
      let branch;
      if (kind === "StartNode") pass(at, given);
      else if (kind === "PluginTemplateNode") pass(at, { output: render(node.template, given) });
      else if (kind === "PluginExtractNode") {
        pass(at, Object.fromEntries(node.outputs.map(({ title }) => [title, jq(node.output_values[title], given.text)])));
      } else if (kind === "BranchingNode") branch = node.mapping[Object.values(given)[0]] ?? "default";
      else if (kind === "MapNode") runMap(node, given, call);
      else if (kind === "ApiNode" || kind === "InputMessageNode") {
        pass(at, declared(at, node.outputs, call(at, given, render(node.data, given)) ?? {}));
      } else if (kind !== "OutputMessageNode") throw new Error(`${kind} is unknown`);
      const next = flow.control_flow_connections.filter((e) => e.from_node.$component_ref === at && (!branch || e.from_branch === branch));
      if (next.length !== 1) throw new Error(`${at} has ${next.length} ways on`);
      at = next[0].to_node.$component_ref;
    }
  } catch (error) {
    return { state: "failed", at, trace, seen, why: error.message };
  }
}

/** The answer of a person who approves every target of the review. */
export const approval = (reviewTargets) =>
  JSON.stringify({ approved: true, review: { decision: "approved", envelopeVersion: 1, targets: JSON.parse(reviewTargets) } });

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
