import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SERVER_INSTRUCTIONS, SERVER_INSTRUCTIONS_MAX_LENGTH } from "./server-instructions.js";
import { hostFootnote } from "./host-prices.js";

/**
 * The instructions are prose a model reads once per connection. Nothing at
 * runtime checks them against the tools, so these tests hold the three ways
 * they can go wrong in silence: cut by a host, never sent, or quoting a label
 * no text prints any more.
 */
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const index = read("../index.ts");

test("the instructions fit this server's budget", () => {
  assert.ok(SERVER_INSTRUCTIONS.trim().length > 0);
  assert.ok(
    SERVER_INSTRUCTIONS.length <= SERVER_INSTRUCTIONS_MAX_LENGTH,
    `${SERVER_INSTRUCTIONS.length} characters, the budget is ${SERVER_INSTRUCTIONS_MAX_LENGTH}`,
  );
});

test("the line on resellers and applications restates what the host footnote prints", () => {
  // 0.16.2. Claude Code reads these instructions and the JSON, claude.ai the
  // text (decision 1b): the text half carries the same two facts in the host
  // footnote. The instructions restate a tool's text; they add nothing of their own.
  assert.match(
    SERVER_INSTRUCTIONS,
    /- Prices are the sellers' own rates, without a reseller's fee or an application's credit, seat or subscription price\./,
  );
  const footnote = hostFootnote("2026-12-09");
  assert.match(footnote, /A router or marketplace that resells it, against prepaid credits for one, can charge a fee on top/);
  assert.match(footnote, /an application built on the model has a credit, seat or subscription price of its own/);
});

test("the server sends them when a client connects", () => {
  // index.ts listens on import, so it is read as source, like the other
  // source-level guards. scripts/check-connector.mjs asks a running server.
  assert.match(index, /instructions: SERVER_INSTRUCTIONS\b/);
});

test("they name no tool, so a new tool cannot make them stale", () => {
  const names = [...index.matchAll(/^tool\(\r?\n\s*"([a-z-]+)"/gm)].map((match) => match[1]);
  assert.ok(names.length >= 8, `found ${names.length} tool declarations`);
  for (const name of names) assert.ok(!SERVER_INSTRUCTIONS.includes(name), name);
});

test("they name the source to cite, and do not let either half of an answer stand for the whole", () => {
  // Probe battery, 2026-11-20: answers in Claude Code credited the prices to
  // "OpenRouter data", read from `provenance.upstreamSource`, or named no source.
  assert.match(SERVER_INSTRUCTIONS, /OptimToken \(optimtoken\.optimnow\.io\)/);
  assert.match(SERVER_INSTRUCTIONS, /`upstreamSource` there is the feed OptimToken corrects, not a source to cite/);
  // Claude Code shows the model `structuredContent` only, claude.ai the text:
  // "the text is the answer" was true of one host.
  assert.doesNotMatch(SERVER_INSTRUCTIONS, /text of an answer is the answer/);
  assert.match(SERVER_INSTRUCTIONS, /your host may show you either/);
  assert.match(index, /^\s+upstreamSource: z\.string\(\)\.optional\(\),/m);
});

test("every label they quote is one a text prints", () => {
  const quoted = SERVER_INSTRUCTIONS.match(/\[[a-z ]+\]/g) ?? [];
  assert.deepEqual(quoted, ["[promotional price]", "[outlier listing]", "[quoted host changed]"]);
  const texts = index + read("./price-changes.ts");
  for (const label of quoted) assert.ok(texts.includes(` ${label}`), label);
  // The compute tag is a bare word inside a rate's parentheses.
  assert.match(SERVER_INSTRUCTIONS, /`static` on a compute rate/);
  assert.match(read("./compute-rates.ts"), /notes\.push\("static"\)/);
});
