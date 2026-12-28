// The decision table of the search step: for every person that can be found,
// exactly one answer. The rules are read from the instruction itself; the
// expected answers stand below, apart from it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const system = flow.$referenced_components.discover.data.system;

const VALUES = {
  crmId: ["no", "yes"], // the Apollo or web result holds a CRM ID
  email: ["known", "hidden", "none"],
  name: ["apart", "full", "none"], // first and last name apart, only a full name, no name
  link: ["yes", "none"],
  search: ["complete", "failed", "100 rows"],
  match: ["none", "by email", "by link", "by both", "two contacts"],
  company: ["this", "other", "none", "-"], // of the one contact that matches
};
const people = Object.entries(VALUES).reduce(
  (rows, [key, values]) => rows.flatMap((row) => values.map((value) => ({ ...row, [key]: value }))), [{}],
).filter((p) => {
  const one = p.match.startsWith("by ");
  if (one !== (p.company !== "-")) return false;
  if (p.match === "by email" || p.match === "by both") { if (p.email !== "known") return false; }
  if (p.match === "by link" || p.match === "by both") { if (p.link !== "yes") return false; }
  // Without an email and a name there is nothing to search for, and without an email and a link nothing to match.
  if (p.email !== "known" && p.name === "none") return p.search === "complete" && p.match === "none";
  return p.email === "known" || p.link === "yes" || p.match === "none";
});

// Each column names the values it takes ("*" is any); every person belongs to exactly one row.
const ANSWERS = [
  // crmId, email, name, link, search, match, company, answer
  ["yes", "*", "*", "*", "*", "*", "*", "crm_id_in_result"],
  ["no", "hidden|none", "*", "none", "*", "*", "*", "no_dedup_key"],
  ["no", "hidden|none", "none", "yes", "*", "*", "*", "no_name"],
  ["no", "known", "*", "*", "failed|100 rows", "*", "*", "check_failed"],
  ["no", "hidden|none", "apart|full", "yes", "failed|100 rows", "*", "*", "check_failed"],
  ["no", "known", "*", "*", "complete", "two contacts", "-", "ambiguous"],
  ["no", "hidden|none", "apart|full", "yes", "complete", "two contacts", "-", "ambiguous"],
  ["no", "known", "*", "*", "complete", "by email|by link|by both", "other|none", "other_company"],
  ["no", "hidden|none", "apart|full", "yes", "complete", "by link", "other|none", "other_company"],
  ["no", "known", "*", "*", "complete", "by email|by link|by both", "this", "the contact"],
  ["no", "hidden|none", "apart|full", "yes", "complete", "by link", "this", "the contact"],
  ["no", "known", "*", "*", "complete", "none", "-", "the person"],
  ["no", "hidden|none", "apart|full", "yes", "complete", "none", "-", "the person"],
];
const answers = (p) => ANSWERS.filter((row) => Object.keys(VALUES).every((key, i) => row[i] === "*" || row[i].split("|").includes(p[key]))).map((row) => row.at(-1));

// What each condition of the instruction means for a person. Another condition fails the test.
const one = (p) => p.match.startsWith("by ");
const CONDITIONS = {
  "The Apollo or web result holds a CRM ID (crm:provider:workspace:id)": (p) => p.crmId === "yes",
  "The person has neither an email nor a LinkedIn profile URL": (p) => p.email !== "known" && p.link === "none",
  "The person has neither a name nor an email": (p) => p.name === "none" && p.email !== "known",
  "A search for the person fails or returns 100 contacts": (p) => p.search !== "complete",
  "More than one contact matches": (p) => p.match === "two contacts",
  "One contact matches and its accountId is not the ID of this account": (p) => one(p) && p.company !== "this",
  "One contact matches and its accountId is the ID of this account": (p) => one(p) && p.company === "this",
  "No contact matches": (p) => p.match === "none",
};
const lines = system.split("\n");
const rules = lines.filter((line) => /^\d/.test(line)).map((line, i) => {
  const [, number, condition, error, returned] = /^(\d+)\. (.+): (?:leave out with error:"([a-z_]+)"|return (the contact|the person))\.$/.exec(line) ?? [];
  assert.equal(Number(number), i + 1, line);
  assert.ok(Object.hasOwn(CONDITIONS, condition), "a condition this test does not know: " + condition);
  return { applies: CONDITIONS[condition], answer: error ?? returned };
});

// Wrong versions: a full page that still returns the match; a rule moved, missing or with another answer.
test("the rules of the search step give every person exactly one answer, the expected one", () => {
  assert.ok(lines.some((line) => line.endsWith("Then the first of these rules that applies to a person decides, and no later one counts.")));
  const used = new Set();
  for (const p of people) {
    const expected = answers(p);
    assert.equal(expected.length, 1, "the table has not one row for " + JSON.stringify(p));
    const first = rules.findIndex((rule) => rule.applies(p));
    assert.equal(rules[first]?.answer, expected[0], JSON.stringify(p));
    used.add(first);
  }
  assert.equal(used.size, rules.length, "a rule that decides for nobody");
});

// Wrong versions: a second place that decides about a person beside the rules, or that says when a value is null.
test("no other sentence of the instruction decides about a person", () => {
  const rest = lines.filter((line) => !/^\d/.test(line)).join("\n");
  assert.deepEqual([...rest.matchAll(/error:"([a-z_]+)"/g)].map((m) => m[1]), ["account_not_found", "not_connected", "no_org_match", "no_web_result", "check_failed"]);
  assert.equal(rest.match(/leave [a-z ]*out/gi).length, 1);
  assert.equal(rest.match(/\bdrop\b/g).length, 1);
  assert.equal(rest.match(/\bnull\b/g).length, 1);
  assert.equal(rest.match(/\bhides\b/g).length, 2);
});

// Where the three values come from that both the result and the CRM can hold: the result, else the row, else null.
// Wrong version: a hidden email empties the email that the CRM knows.
test("a contact of the CRM keeps what the result does not give, a hidden email included", () => {
  assert.ok(system.includes("An email that Apollo hides counts as no email."));
  assert.ok(system.includes("For the contact of rule 7, sourceProvider is crm, original is its unchanged CRM row with its scoped id, and the name, email and linkedinUrl of that row fill fullName, email and linkedinUrl where the retrieved result has none, also when Apollo hides the email."));
  assert.ok(system.includes("Every other field is text, or null when it has no value after this."));
});

// Wrong version: a person with only a full name is returned without a lookup, or looked up by the full name, which finds nobody.
test("everyone with an email or a name is looked up by it", () => {
  assert.ok(system.includes("Search with crm_contact_search({query,limit:100}) by the email, by the first word of the name and by the last word of the name, each in a search of its own, as far as the person has them."));
  for (const p of people.filter((p) => answers(p)[0].startsWith("the "))) assert.ok(p.email === "known" || p.name !== "none", JSON.stringify(p));
});

// What the conditions of the rules and the returned objects mean. Each sentence stands beside a wrong version of it.
test("the instruction says what a match, one person and a returned object are", () => {
  for (const sentence of [
    // Wrong: the same name is a match.
    "A contact matches when it has the same email or the same LinkedIn profile, also when the name differs, and never by the name alone.",
    // Wrong: two forms of one link are two profiles.
    "Case, outer spaces, http or https, the host before linkedin.com (www., m., de.), port, a slash at the end, /mwlite, percent encoding, query and fragment make no difference.",
    // Wrong: only contacts of this account are read, so another company is never noticed.
    "Read every row found, in the whole CRM.",
    // Wrong: hits without an email and a link fill the maximum, so the web search has no place left.
    "A result is usable when it has an email or a LinkedIn profile URL; an Apollo hit that is not usable does not count toward the maximum.",
    // Wrong: a hit without an email and a link takes the place of the web result, or joins two people of one name.
    "Results with the same email or the same LinkedIn profile are one person. Of these use the first that has both, else the first, and drop the others without a report. An Apollo hit that is not usable is dropped without a report when a usable result has the same name; it never makes two other results one person.",
    // Wrong: one contact stands in the result twice, which the review refuses.
    "A contact that rule 7 has returned for an earlier person is not returned again and not reported.",
    // Wrong: a source or an original that the form check of the flow stops.
    "For the person of rule 8, sourceProvider is apollo or web and original is the unchanged retrieved person or search result object.",
  ]) assert.ok(system.includes(sentence), sentence);
});
