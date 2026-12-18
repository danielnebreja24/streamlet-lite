import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { loadScript } from "../helpers/load-script.mjs";

const context = loadScript("title.js");
const { cleanTitle } = context;

test("title.js defines the build number shared by popup and worker", () => {
  assert.ok(Number.isInteger(vm.runInContext("STREAMLET_BUILD", context)) && vm.runInContext("STREAMLET_BUILD", context) >= 1);
  assert.equal(typeof cleanTitle, "function");
});

const cases = [
  ["Watch Night Train (2026) Online Free on ExampleTV", "Night Train (2026)", "year cut, leading verb dropped"],
  ["The Conjuring (2013) - Full Movie", "The Conjuring (2013)", "anything after the year"],
  ["(9+) Cat Video - YouTube", "Cat Video", "YouTube notification count and suffix"],
  ["(3) Cat Video - YouTube", "Cat Video", "notification count without plus"],
  ["Watch Dogs", "Watch Dogs", "real title starting with Watch is kept"],
  ["Inception - Watch Online", "Inception", "dash + watch online"],
  ["Inception Online Free", "Inception", "online free"],
  ["Inception | Free HD", "Inception", "pipe + free"],
  ["Inception in HD", "Inception", "in HD"],
  ["Stream Inception streaming now", "Inception", "streaming + leading stream verb"],
  ["Download Inception Full Movie", "Inception", "full movie + leading download verb"],
  ["Inception | MovieSite.com", "Inception", "trailing site name with TLD"],
  ["Inception — Flixer", "Inception", "em dash site with flix"],
  ["Inception - Chapter Two", "Inception - Chapter Two", "trailing segment that is not a site"],
  ["MoviesAPI | The Conjuring (2013)", "The Conjuring (2013)", "leading site segment"],
  ["Blade Runner 2049 | Movies", "Blade Runner 2049", "trailing site word"],
  ["2049 Movies | Something", "2049 Movies | Something", "leading segment with a year is kept"],
  ["Director | Some Name", "Director | Some Name", "leading segment that is not a site"],
  ["  Spaced \n  out   title  ", "Spaced out title", "whitespace collapsed"],
  ["Title -", "Title", "trailing punctuation trimmed"],
  ["---", "---", "nothing left falls back to the original"],
  ["", "", "empty"],
];

for (const [raw, expected, label] of cases) {
  test(`cleanTitle: ${label}`, () => assert.equal(cleanTitle(raw), expected));
}

test("cleanTitle tolerates non-strings", () => {
  assert.equal(cleanTitle(null), "");
  assert.equal(cleanTitle(undefined), "");
  assert.equal(cleanTitle(1984), "1984");
});
