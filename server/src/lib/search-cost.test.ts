import test from "node:test";
import assert from "node:assert/strict";

import { CALLER_DEFINED_UNIT, coerceWebSearchFees, searchCost, searchFeeFor } from "./search-cost.js";
import type { FeeLookup, SearchContext, SearchRequest } from "./search-cost.js";

/**
 * The two lines a web search adds to a request (issue #102). What these tests
 * hold, rule by rule: no count and no tokens per search are ever assumed; a
 * fee not on record is absent, never 0; the maker's terms apply only to its own
 * tool; no lever touches the search lines; and every line that is missing says
 * why, in the text and in `summary`.
 */

/** The table as the site published it on 2026-12-05 (schema 2.9), cut down. */
const SITE_TABLE = [
  { provider: "Anthropic", unit: "search", feePer1000: 10, contentTokens: "billed-as-input" },
  {
    provider: "OpenAI",
    unit: "search-action",
    feePer1000: 10,
    contentTokens: "billed-as-input",
    exceptions: {
      "GPT-4o-mini": { unit: "search-action", feePer1000: 10, contentTokens: "fixed", fixedContentTokens: 8000 },
      "gpt-oss-120b": "unknown",
    },
  },
  {
    provider: "Google",
    unit: "search-query",
    feePer1000: 14,
    contentTokens: "not-billed",
    exceptions: { "Gemini 2.5 Flash Lite": { unit: "grounded-prompt", feePer1000: 35, contentTokens: "not-billed" } },
  },
];

const fees = coerceWebSearchFees(SITE_TABLE);

const SONNET = { provider: "Anthropic", model: "Claude Sonnet 5.5", inputPricePer1M: 2 };

/** The issue's example: 6,000 tokens in and 3,000 out at $2 / $10 per 1M is
 *  $0.042 a request, $4,200 a month at 100,000 requests. */
function context(model: SearchContext["model"] = SONNET, lookup: FeeLookup = searchFeeFor(fees, model)): SearchContext {
  return { model, lookup, volume: 100_000, perRequest: 0.042, perRequestOptimized: 0.03, feesVerifiedAt: "2026-12-05" };
}

const close = (actual: number | undefined, expected: number) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-6, `${actual} is not ${expected}`);

// ── The table ───────────────────────────────────────────────────────

test("the site's table is read as published, exceptions included", () => {
  assert.deepEqual([...fees.keys()], ["Anthropic", "OpenAI", "Google"]);
  assert.deepEqual(searchFeeFor(fees, { provider: "OpenAI", model: "GPT-5.5" }), {
    kind: "terms",
    terms: { unit: "search-action", feePer1000: 10, contentTokens: "billed-as-input" },
  });
  assert.deepEqual(searchFeeFor(fees, { provider: "OpenAI", model: "GPT-4o-mini" }), {
    kind: "terms",
    terms: { unit: "search-action", feePer1000: 10, contentTokens: "fixed", fixedContentTokens: 8000 },
  });
  assert.deepEqual(searchFeeFor(fees, { provider: "OpenAI", model: "gpt-oss-120b" }), { kind: "unknown-exception" });
  assert.equal((searchFeeFor(fees, { provider: "Google", model: "Gemini 2.5 Flash Lite" }) as { terms: { unit: string } }).terms.unit, "grounded-prompt");
  // An absent maker is not known, never "no fee".
  assert.deepEqual(searchFeeFor(fees, { provider: "xAI", model: "Grok 4.5" }), { kind: "no-entry" });
  // A source with no table at all.
  assert.deepEqual(searchFeeFor(undefined, SONNET, true), { kind: "no-table", snapshot: true });
  assert.deepEqual(searchFeeFor(undefined, SONNET), { kind: "no-table", snapshot: false });
});

test("anything the table holds that cannot be read leaves the fee not known", () => {
  const read = coerceWebSearchFees([
    { provider: "Zero", unit: "search", feePer1000: 0, contentTokens: "billed-as-input" },
    { provider: "Text", unit: "search", feePer1000: "10", contentTokens: "billed-as-input" },
    { provider: "Rule", unit: "search", feePer1000: 10, contentTokens: "sometimes" },
    { provider: "Block", unit: "search", feePer1000: 10, contentTokens: "fixed" },
    { provider: "Unit", unit: "search <script>", feePer1000: 10, contentTokens: "billed-as-input" },
    { provider: "Twice", unit: "search", feePer1000: 10, contentTokens: "billed-as-input" },
    { provider: "Twice", unit: "search", feePer1000: 12, contentTokens: "billed-as-input" },
    { provider: "Line\nbreak", unit: "search", feePer1000: 10, contentTokens: "billed-as-input" },
    {
      provider: "Kept",
      unit: "search",
      feePer1000: 10,
      contentTokens: "billed-as-input",
      // An exception that cannot be read is not the maker's terms: it is unknown.
      exceptions: { "Odd Model": { unit: "search", feePer1000: -1, contentTokens: "billed-as-input" } },
    },
  ]);
  assert.deepEqual([...read.keys()], ["Kept"]);
  assert.deepEqual(searchFeeFor(read, { provider: "Kept", model: "Odd Model" }), { kind: "unknown-exception" });
  assert.equal(coerceWebSearchFees(undefined).size, 0);
  assert.equal(coerceWebSearchFees({ provider: "Anthropic" }).size, 0);
});

// ── The arithmetic ──────────────────────────────────────────────────

const request = (r: Partial<SearchRequest> = {}): SearchRequest => ({ searchesPerRequest: 2, tokensPerSearch: 10_700, ...r });

test("both lines: the issue's example adds $4,280 of tokens and $2,000 of fees to $4,200", () => {
  const { cost, lines } = searchCost(request(), context());
  assert.equal(cost.unit, "search");
  assert.equal(cost.feeBasis, "site");
  assert.equal(cost.feePer1000, 10);
  close(cost.feeMonthly, 2_000);
  assert.equal(cost.tokensBasis, "caller-supplied");
  assert.equal(cost.addedInputTokensPerRequest, 21_400);
  close(cost.tokenCostMonthly, 4_280);
  close(cost.monthlyWithSearch, 10_480);
  assert.equal(cost.complete, true);
  const text = lines.join("\n");
  assert.match(text, /fee of Anthropic's own API for its built-in search, from OptimToken's fee table, verified 2026-12-05/);
  assert.match(text, /bought from another host, the model may have no such tool or another fee/);
  assert.match(text, /21,400 input tokens\/req at the list input price/);
  assert.match(cost.summary, /Anthropic's own API fee/);
});

test("no lever applies: the same two lines are added to the list and the optimized totals", () => {
  const { cost, lines } = searchCost(request(), context());
  const added = cost.feePerRequest! + cost.tokenCostPerRequest!;
  close(cost.perRequestWithSearch, 0.042 + added);
  close(cost.perRequestOptimizedWithSearch, 0.03 + added);
  for (const words of [lines.join("\n"), cost.summary]) {
    assert.match(words, /no discount applies to the search lines: they are added unchanged to the list and the optimized totals/);
  }
});

test("without tokensPerSearch the token line is not counted, and says so", () => {
  const { cost, lines } = searchCost(request({ tokensPerSearch: undefined }), context());
  assert.equal(cost.tokensBasis, "none-supplied");
  for (const field of ["tokensPerSearch", "addedInputTokensPerRequest", "tokenCostPerRequest", "tokenCostMonthly"]) {
    assert.ok(!(field in cost), `${field} is present`);
  }
  close(cost.feeMonthly, 2_000);
  assert.equal(cost.complete, false);
  assert.match(lines.join("\n"), /result tokens: not in the figures: no tokensPerSearch was supplied, and tokens not counted are not zero/);
  assert.match(lines.join("\n"), /without the line not counted above/);
  assert.match(cost.summary, /not counted: no tokensPerSearch was supplied/);
});

test("the caller's fee replaces the site's, in a unit the caller defines", () => {
  const { cost, lines } = searchCost(request({ feePer1000: 5 }), context());
  assert.equal(cost.feeBasis, "caller-supplied");
  assert.equal(cost.unit, CALLER_DEFINED_UNIT);
  close(cost.feeMonthly, 1_000);
  assert.doesNotMatch(lines.join("\n"), /OptimToken's fee table/);
  // A caller fee of 0 is the caller's fact, stated as such.
  const free = searchCost(request({ feePer1000: 0 }), context()).cost;
  assert.equal(free.feeMonthly, 0);
  assert.equal(free.feeBasis, "caller-supplied");
});

test("a maker with no entry: the token line only, no fee field, never 0", () => {
  const grok = { provider: "xAI", model: "Grok 4.5", inputPricePer1M: 3 };
  const { cost, lines } = searchCost(request(), context(grok));
  assert.equal(cost.feeBasis, "not-known");
  assert.equal(cost.unit, CALLER_DEFINED_UNIT);
  for (const field of ["feePer1000", "feePerRequest", "feeMonthly"]) assert.ok(!(field in cost), `${field} is present`);
  close(cost.tokenCostMonthly, 21_400 * 3 / 1e6 * 100_000);
  assert.equal(cost.complete, false);
  assert.match(lines.join("\n"), /OptimToken's fee table has no web search fee for xAI; a fee not known is not a fee of zero/);
});

test("a model the table marks unknown, and a source with no table, are not known either", () => {
  const oss = { provider: "OpenAI", model: "gpt-oss-120b", inputPricePer1M: 0.09 };
  assert.match(searchCost(request(), context(oss)).lines.join("\n"), /records the web search fee of gpt-oss-120b as not known/);
  const snapshot = searchCost(request(), context(SONNET, searchFeeFor(undefined, SONNET, true)));
  assert.equal(snapshot.cost.feeBasis, "not-known");
  assert.match(snapshot.lines.join("\n"), /the snapshot that served this answer carries no web search fee/);
  assert.match(snapshot.cost.summary, /snapshot that served this answer carries no web search fee/);
});

test("a fixed block on record is the token line, without a tokensPerSearch", () => {
  const mini = { provider: "OpenAI", model: "GPT-4o-mini", inputPricePer1M: 0.15 };
  const { cost, lines } = searchCost(request({ searchesPerRequest: 1, tokensPerSearch: undefined }), context(mini));
  assert.equal(cost.tokensBasis, "maker-fixed");
  assert.equal(cost.tokensPerSearch, 8_000);
  assert.equal(cost.addedInputTokensPerRequest, 8_000);
  assert.equal(cost.complete, true);
  assert.match(lines.join("\n"), /8,000 per search action \(a fixed block OpenAI bills per search action for its own search\)/);

  // A figure the caller passed and the maker's terms do not use is said, not dropped.
  const supplied = searchCost(request({ searchesPerRequest: 1 }), context(mini));
  assert.equal(supplied.cost.tokensPerSearch, 8_000);
  assert.equal(supplied.cost.suppliedTokensPerSearch, 10_700);
  assert.match(supplied.lines.join("\n"), /the 10,700 tokens per search supplied are not used for this model/);

  // With the caller's own fee the search is another product: its tokens are the caller's.
  const ownApi = searchCost(request({ searchesPerRequest: 1, feePer1000: 5 }), context(mini));
  assert.equal(ownApi.cost.tokensBasis, "caller-supplied");
  assert.equal(ownApi.cost.tokensPerSearch, 10_700);
});

test("a maker that bills no tokens for its search: a token line of $0, and the line is complete", () => {
  const gemini = { provider: "Google", model: "Gemini 2.5 Pro", inputPricePer1M: 1.25 };
  const { cost, lines } = searchCost(request({ tokensPerSearch: undefined }), context(gemini));
  assert.equal(cost.unit, "search-query");
  assert.equal(cost.tokensBasis, "maker-not-billed");
  assert.equal(cost.tokenCostPerRequest, 0);
  close(cost.feeMonthly, 2 * 14 / 1000 * 100_000);
  assert.equal(cost.complete, true);
  assert.match(lines.join("\n"), /2 search queries per request/);
  assert.match(lines.join("\n"), /Google does not bill the content its own search returns as input/);
});

test("a fractional average count is a count, and is never rounded to a whole search", () => {
  const { cost, lines } = searchCost(request({ searchesPerRequest: 0.4 }), context());
  close(cost.feePerRequest, 0.004);
  close(cost.addedInputTokensPerRequest, 4_280);
  assert.match(lines.join("\n"), /0\.4 searches per request/);
});
