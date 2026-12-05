import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CACHE_TTL_MS,
  FALLBACK_CACHE_TTL_MS,
  coerceSiteModel,
  fetchLLMModels,
  hostPricingKey,
  resetLLMModelCache,
} from "./llm-models.js";
import {
  llmModels,
  computeInstances,
  computeDataLastUpdated,
  dataLastUpdated,
  llmEloAsOf,
} from "../data/pricing-data.js";
import {
  fetchComputeInstances,
  resetComputePricingCache,
  primeComputePricingCache,
  setComputeTimeoutForTest,
  isDegradedCatalogue,
  incompleteCatalogueCaveat,
  DEGRADED_CACHE_TTL_MS,
  PRICING_OS,
  UPSTREAM_TIMEOUT_MS,
  MEASURED_COLD_REBUILD_MS,
  MIN_COLD_PATH_HEADROOM,
} from "./compute-pricing.js";
import {
  optimtokenUrl,
  OPTIMTOKEN_BASE_URL,
  fetchOptimtokenJson,
  UpstreamFetchError,
} from "./optimtoken-api.js";
import { isRecognisedLicence, opennessOf } from "./openness.js";

/**
 * The fallback is the part of this server that only runs when something is
 * already broken, which is exactly why it needs tests: in production nobody
 * sees the snapshot until the day it is serving every request.
 *
 * The property that matters is not "a fallback exists" but "a fallback says so".
 * The snapshot holds the prices, licences and Arena scores the site served on
 * the day it was taken. A response that could not be read from the site is
 * serving that day's figures to a caller whose tool description tells it to
 * report figures exactly as returned. Silence there is the bug.
 *
 * Until 0.11.0 a second live source stood between the two: this server's own
 * transform of OpenRouter's catalogue. It is gone (the reasons are at the head
 * of lib/llm-models.ts), and a test below holds that nothing but the site is
 * ever asked.
 */

// ── Fixtures ────────────────────────────────────────────────────────

/** Enough rows to clear MIN_PLAUSIBLE_CATALOGUE (80). */
function siteModels(count = 120) {
  return Array.from({ length: count }, (_, i) => ({
    provider: "TestVendor",
    model: `Alpha ${i}`,
    inputPricePer1M: 1 + i,
    outputPricePer1M: 2 + i,
    contextWindow: "128K",
    category: "Mid-tier",
    capabilities: ["Text"],
    releaseDate: "2026-01",
    eloScore: 1200 + i,
    license: "Proprietary",
  }));
}

function siteModelsResponse(overrides: Record<string, unknown> = {}) {
  return {
    models: siteModels(),
    meta: {
      schemaVersion: "2.0",
      total: 120,
      catalogTotal: 257,
      source: "openrouter",
      timestamp: "2026-08-17T19:43:36.090Z",
      eloAsOf: "2026-08-13",
    },
    ...overrides,
  };
}

/** Enough rows to clear MIN_PLAUSIBLE_COMPUTE_CATALOGUE (100). */
function siteInstances(count = 150) {
  return Array.from({ length: count }, (_, i) => ({
    provider: "AWS",
    instanceType: `m7i.${i}xlarge`,
    os: "Linux",
    vCPUs: 2 + i,
    memory: 8 + i,
    onDemandHourly: 0.1 + i,
    onDemandMonthly: 73 + i,
    spot: 0.03 + i,
    savingsPlan1yr: 0.08 + i,
    savingsPlan3yr: 0.06 + i,
    reserved1yr: 0.07 + i,
    reserved3yr: 0.05 + i,
  }));
}

function sitePricingResponse(overrides: Record<string, unknown> = {}) {
  return {
    instances: siteInstances(),
    meta: {
      schemaVersion: "1.2",
      region: "europe",
      timestamp: "2026-08-17T20:00:41.353Z",
      sources: { AWS: "live", Alibaba: "static" },
      sourceRegions: { AWS: "eu-west-1 (Ireland)" },
      priceTypes: {
        AWS: {
          onDemand: "live",
          spot: "live",
          savingsPlan1yr: "static",
          savingsPlan3yr: "static",
          reserved1yr: "live",
          reserved3yr: "live",
        },
        GCP: {
          onDemand: "live",
          spot: "live",
          savingsPlan1yr: "static",
          savingsPlan3yr: "static",
          reserved1yr: "unavailable",
          reserved3yr: "unavailable",
        },
      },
      liveProviders: { live: 6, expected: 6 },
      total: 150,
      catalogTotal: 5834,
      errors: ["AWS SavingsPlan: savings plan index returned HTTP 404"],
    },
    ...overrides,
  };
}

// ── fetch stubbing ──────────────────────────────────────────────────

type Responder = (url: string) => {
  status?: number;
  body?: unknown;
  throws?: boolean;
  /** Hold the response open this long. Combined with the caller's own
   *  AbortSignal this is what makes a real timeout reproducible in a test. */
  delayMs?: number;
  /** Resolve with a body that is not valid JSON. */
  badJson?: boolean;
};

const realFetch = globalThis.fetch;
const requested: string[] = [];

function stubFetch(responder: Responder) {
  requested.length = 0;
  globalThis.fetch = (async (input: unknown, init?: { signal?: AbortSignal }) => {
    const url = String(input);
    requested.push(url);
    const r = responder(url);
    if (r.throws) throw new Error("network down");

    // Honour the caller's abort, the way a real fetch does. Without this the
    // timeout path — the one that broke in production — is untestable, because
    // the stub would always answer before any deadline could pass.
    if (r.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const signal = init?.signal;
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, r.delayMs);
        function onAbort() {
          clearTimeout(timer);
          reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
        }
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    }

    // A real Response: the client reads its headers and streams its body.
    const status = r.status ?? 200;
    const text = r.badJson ? "<!doctype html><title>Not JSON</title>" : JSON.stringify(r.body ?? null);
    return new Response(text, { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

function restoreFetch() {
  globalThis.fetch = realFetch;
}

/** Each test drives the tiers by stubbing fetch, so a memo from the previous
 *  test would answer before the stub was consulted. */
function reset() {
  resetLLMModelCache();
  resetComputePricingCache();
  setComputeTimeoutForTest(null);
}

const isSite = (url: string) => url.startsWith(OPTIMTOKEN_BASE_URL);

// ── One base URL, env-overridable ───────────────────────────────────

test("every upstream call goes through the one configured base URL", () => {
  assert.match(OPTIMTOKEN_BASE_URL, /^https?:\/\//);
  assert.equal(
    optimtokenUrl("api/llm-models"),
    `${OPTIMTOKEN_BASE_URL}/api/llm-models`,
    "paths must resolve against the constant, not a second hard-coded host",
  );
  assert.equal(
    optimtokenUrl("api/pricing", { region: "europe", unset: undefined }),
    `${OPTIMTOKEN_BASE_URL}/api/pricing?region=europe`,
    "undefined params must be omitted rather than serialised as 'undefined'",
  );
});

// ── LLM: the site, or the snapshot of it ────────────────────────────

test("tier 1 — the site serves, and its prices are marked verified", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: siteModelsResponse() } : { throws: true }));

  const result = await fetchLLMModels();

  assert.equal(result.source, "optimtoken");
  assert.equal(result.provenance.tier, 1);
  assert.equal(result.provenance.pricesVerified, true);
  assert.equal(result.provenance.notice, undefined, "tier 1 needs no warning");
  assert.equal(result.provenance.upstreamTimestamp, "2026-08-17T19:43:36.090Z");
  assert.equal(result.provenance.catalogTotal, 257);
  assert.equal(result.provenance.upstreamSchemaVersion, "2.0");
  assert.equal(result.eloAsOf, "2026-08-13", "the site's own ELO vintage wins over the snapshot's");
});

test("tier 2 — the site cannot be read, so the snapshot serves and says which day it is from", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(() => ({ throws: true }));

  const result = await fetchLLMModels();

  assert.equal(result.source, "static-fallback");
  // 2, as on the compute side. Until 0.11.0 the snapshot was tier 3 and tier 2
  // was direct OpenRouter: the numbering changed with the removal.
  assert.equal(result.provenance.tier, 2);
  assert.equal(result.provenance.pricesVerified, false);
  assert.ok(result.models.length > 0, "the snapshot is the whole point of the fallback");

  // What it is, and of which day: the caller quotes the number either way.
  assert.match(result.provenance.notice ?? "", /^STALE PRICING/);
  assert.match(result.provenance.notice ?? "", new RegExp(`snapshot of it taken on ${dataLastUpdated}`));
  assert.equal(result.provenance.dataAsOf, dataLastUpdated);
  assert.match(result.provenance.label, new RegExp(`taken ${dataLastUpdated}`));
  // The Arena scores are the snapshot's, so their date is the one the site
  // gave on the day it was taken, not a constant kept beside a copied table.
  assert.equal(result.eloAsOf, llmEloAsOf);
  assert.equal(result.provenance.eloAsOf, llmEloAsOf);
  assert.match(llmEloAsOf, /^\d{4}-\d{2}-\d{2}$/);
});

test("nothing but the site is ever asked for the catalogue", async (t) => {
  t.after(restoreFetch);

  // Whatever the site answers, there is no second live source to turn to.
  // The one that existed until 0.11.0 was a port of the site's transform that
  // only ran when the site was down, so nothing measured it: when it was, the
  // openness label differed from the site's on 84 of 288 models.
  const answers: ReturnType<Responder>[] = [
    { status: 503 },
    { throws: true },
    { badJson: true },
    { body: { models: [], meta: { source: "openrouter" } } },
  ];
  for (const answer of answers) {
    reset();
    stubFetch(() => answer);
    const result = await fetchLLMModels();
    assert.equal(result.source, "static-fallback");
    assert.deepEqual(requested, [`${OPTIMTOKEN_BASE_URL}/api/llm-models`]);
  }

  const source = readFileSync(fileURLToPath(new URL("./llm-models.ts", import.meta.url)), "utf8");
  assert.doesNotMatch(source, /openrouter\.ai/, "lib/llm-models.ts names another host to read the catalogue from");
});

// ── LLM: how long each answer is remembered ────────────────────────
//
// Reproduced on 2026-11-12 with the site answering HTTP 502 once and 200 a
// second later: this server stayed on its fallback for 15 minutes and asked
// the site once in that time. The fallback was direct OpenRouter then, and
// shared the site's memo. It is the snapshot now, and it is remembered for a
// minute: long enough that a hanging site costs one caller its timeout and not
// every caller, short enough that a single failed read is over in a minute.

test("one failed read of the site does not hold the snapshot for the site's TTL", async (t) => {
  t.after(restoreFetch);
  reset();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

  let siteUp = false;
  stubFetch(url => (isSite(url) ? (siteUp ? { body: siteModelsResponse() } : { status: 502 }) : { throws: true }));

  assert.equal((await fetchLLMModels()).provenance.tier, 2);
  assert.equal(requested.length, 1);

  // The site answers again at once. Inside the short memo it is not asked:
  // while it hangs, each attempt costs its whole timeout.
  siteUp = true;
  t.mock.timers.tick(FALLBACK_CACHE_TTL_MS - 1_000);
  assert.equal((await fetchLLMModels()).provenance.tier, 2);
  assert.equal(requested.length, 1, "inside the short memo the site is not asked again");

  // Past it, the site is asked, and its prices are back.
  t.mock.timers.tick(2_000);
  const recovered = await fetchLLMModels();
  assert.equal(recovered.provenance.tier, 1, "a minute later the site must be serving again");
  assert.equal(recovered.provenance.pricesVerified, true);
  assert.equal(recovered.provenance.notice, undefined);
  assert.ok(FALLBACK_CACHE_TTL_MS < CACHE_TTL_MS, "the snapshot must be remembered for less than the site");
});

test("the site's own catalogue is still reused for the full TTL", async (t) => {
  t.after(restoreFetch);
  reset();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  stubFetch(url => (isSite(url) ? { body: siteModelsResponse() } : { throws: true }));

  await fetchLLMModels();
  t.mock.timers.tick(CACHE_TTL_MS - 1_000);
  assert.equal((await fetchLLMModels()).provenance.tier, 1);
  assert.equal(requested.length, 1, "a tier-1 catalogue is not refetched inside its TTL");

  t.mock.timers.tick(2_000);
  await fetchLLMModels();
  assert.equal(requested.length, 2);
});

// ── LLM: refusing bad payloads ──────────────────────────────────────

test("a malformed site payload falls through instead of being served", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url =>
    isSite(url) ? { body: { models: "not an array", meta: { source: "openrouter" } } } : { throws: true },
  );

  const result = await fetchLLMModels();
  assert.equal(result.source, "static-fallback", "a 200 with a broken body is an upstream failure");
});

test("an empty site payload falls through rather than becoming an empty catalogue", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: { models: [], meta: { source: "openrouter" } } } : { throws: true }));

  const result = await fetchLLMModels();
  assert.equal(result.source, "static-fallback");
  assert.ok(result.models.length > 0, "'no models found' must never be the answer to an empty 200");
});

test("a collapsed-but-non-empty site catalogue is refused by the floor", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: siteModelsResponse({ models: siteModels(5) }) } : { throws: true }));

  const result = await fetchLLMModels();
  assert.equal(result.source, "static-fallback", "5 models is a broken upstream, not a small catalogue");
});

test("the site serving its own fallback is not treated as authoritative", async (t) => {
  t.after(restoreFetch);
  reset();
  // meta.source === "error" means the site itself fell back to static data, so
  // it carries no fresh corrections and is no better than our own snapshot.
  stubFetch(url =>
    isSite(url) ? { body: siteModelsResponse({ meta: { source: "error", total: 120 } }) } : { throws: true },
  );

  const result = await fetchLLMModels();
  assert.equal(result.source, "static-fallback");
  assert.equal(result.provenance.pricesVerified, false);
});

// ── The enum that would have broken silently ────────────────────────

test("Llama 4 is a recognised open-weights licence", () => {
  // The site emits "Llama 4" as a licence string distinct from "Llama 3.x".
  // Before it was added, consuming the site's catalogue reported every Llama 4
  // model as unknown-licence — a silent wrong answer to "can I self-host this".
  assert.equal(opennessOf("Llama 4"), "Open weights");
  assert.equal(opennessOf("Llama 3.x"), "Open weights");
  assert.equal(opennessOf("Proprietary"), "Proprietary");
  assert.equal(opennessOf(undefined), "Unknown");
});

test("every licence in the snapshot is one the buckets know", () => {
  // The site sends the licence as a string and the bucketing is local, so a
  // string added upstream reads "Unknown" here and nothing fails. On 2026-11-11
  // that was 14 strings and 17 models, three months after the last one.
  //
  // The snapshot is the site's own catalogue, re-taken by `npm run
  // refresh-fallback`, so this holds the buckets to whatever the site was
  // sending on the day of the last refresh: a refresh that brings in a new
  // licence string fails here until openness.ts has it.
  const unknown = [...new Set(
    llmModels.map(m => m.license).filter((l): l is string => !!l && !isRecognisedLicence(l)),
  )];
  assert.deepEqual(unknown, [], `licence strings openness.ts cannot bucket: ${unknown.join(", ")}`);

  // And the ones that had gone missing land where the site puts them.
  for (const licence of ["Kimi K3 License", "DeepSeek License", "NVIDIA Open Model License", "OpenMDW 1.1"]) {
    assert.equal(opennessOf(licence), "Open weights", licence);
  }
});

// ── The fields the site added after the port ────────────────────────

const siteRow = (over: Record<string, unknown> = {}) => ({
  provider: "Anthropic", model: "Claude Test", inputPricePer1M: 4, outputPricePer1M: 20,
  contextWindow: "1M", category: "Frontier", capabilities: ["Text"], license: "Proprietary",
  ...over,
});

test("the cache-write rate survives the trip from the site", () => {
  // Dropping it is not neutral: the optimized cost then credits every cache
  // read without charging the write behind it.
  assert.equal(coerceSiteModel(siteRow({ cacheWritePricePer1M: 5 }))?.cacheWritePricePer1M, 5);
  // Absent stays absent, and a value that is not a usable price is dropped.
  assert.equal(coerceSiteModel(siteRow())?.cacheWritePricePer1M, undefined);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) {
    assert.equal(coerceSiteModel(siteRow({ cacheWritePricePer1M: bad }))?.cacheWritePricePer1M, undefined, String(bad));
  }
});

test("the listing flags are carried when true and only when true", () => {
  const flagged = coerceSiteModel(siteRow({ outlierListing: true, promotionalListing: true }));
  assert.equal(flagged?.outlierListing, true);
  assert.equal(flagged?.promotionalListing, true);

  // The site sends `true` or nothing. A flag that refuses a badge must not be
  // set by a truthy string, and absent must stay absent rather than false.
  for (const notTrue of [false, "true", 1, null, undefined]) {
    const row = coerceSiteModel(siteRow({ outlierListing: notTrue, promotionalListing: notTrue }));
    assert.equal(row?.outlierListing, undefined, `outlierListing ${String(notTrue)}`);
    assert.equal(row?.promotionalListing, undefined, `promotionalListing ${String(notTrue)}`);
  }
});

test("a retirement notice survives the trip from the site", () => {
  const notice = { shutdown: "2026-11-30", replacement: "Claude Next" };
  assert.deepEqual(coerceSiteModel(siteRow({ deprecation: notice }))?.deprecation, notice);
  // An empty object is a notice with nothing more known; absent stays absent.
  assert.deepEqual(coerceSiteModel(siteRow({ deprecation: {} }))?.deprecation, {});
  for (const notANotice of [undefined, null, true, "2026-11-30"]) {
    assert.equal(coerceSiteModel(siteRow({ deprecation: notANotice }))?.deprecation, undefined, String(notANotice));
  }
});

test("retirement notices are dated on tier 1, and absent with a warning on the snapshot", async (t) => {
  t.after(restoreFetch);

  reset();
  const models: Record<string, unknown>[] = siteModels();
  models[0] = { ...models[0], deprecation: { shutdown: "2026-12-11", replacement: "Alpha 1" } };
  const base = siteModelsResponse();
  stubFetch(url =>
    isSite(url)
      ? { body: { ...base, models, meta: { ...base.meta, deprecationsVerifiedAt: "2026-10-20" } } }
      : { throws: true },
  );
  const tier1 = await fetchLLMModels();
  assert.equal(tier1.provenance.deprecationsVerifiedAt, "2026-10-20", "the notices carry their own date");
  assert.deepEqual(tier1.models.find(m => m.model === "Alpha 0")?.deprecation, {
    shutdown: "2026-12-11",
    replacement: "Alpha 1",
  });
  assert.equal(tier1.models.filter(m => m.deprecation).length, 1, "and no other model gained one");

  // The snapshot holds no copy of the table. No model carries a notice, and
  // the warning that leads every answer says that this silence proves nothing.
  for (const answer of [{ status: 503 }, { throws: true }] as ReturnType<Responder>[]) {
    reset();
    stubFetch(() => answer);
    const snapshot = await fetchLLMModels();
    assert.equal(snapshot.provenance.tier, 2);
    assert.equal(snapshot.provenance.deprecationsVerifiedAt, undefined, "the snapshot dates no notice");
    assert.equal(snapshot.models.filter(m => m.deprecation).length, 0, "the snapshot carries no notice");
    assert.match(snapshot.provenance.notice ?? "", /Retirement notices are served by optimtoken\.optimnow\.io only/);
  }
});

test("the web search fee table travels beside the rows on tier 1, and is absent on the snapshot", async (t) => {
  t.after(restoreFetch);

  reset();
  const base = siteModelsResponse();
  const webSearchFees = [
    { provider: "Anthropic", unit: "search", feePer1000: 10, contentTokens: "billed-as-input" },
    // Unreadable terms: the maker is left with no entry, never a guessed fee.
    { provider: "Nobody", unit: "search", feePer1000: "ten", contentTokens: "billed-as-input" },
  ];
  stubFetch(url =>
    isSite(url)
      ? { body: { ...base, meta: { ...base.meta, schemaVersion: "2.9", webSearchFees, webSearchFeesVerifiedAt: "2026-12-05" } } }
      : { throws: true },
  );
  const tier1 = await fetchLLMModels();
  assert.deepEqual([...(tier1.webSearchFees?.keys() ?? [])], ["Anthropic"]);
  assert.equal(tier1.webSearchFeesVerifiedAt, "2026-12-05");
  // Not in provenance, whose schema every LLM tool shares, and not on a row,
  // which every tool spreads (decision 9b).
  assert.ok(!("webSearchFeesVerifiedAt" in tier1.provenance));
  for (const m of tier1.models) assert.ok(!("webSearchFee" in m) && !("webSearchFees" in m));

  // A deployment before schema 2.9 sends no table: none, not an empty one.
  reset();
  stubFetch(url => (isSite(url) ? { body: base } : { throws: true }));
  assert.equal((await fetchLLMModels()).webSearchFees, undefined);

  // The snapshot records no fee (decision 9c's rule, for the same reason).
  reset();
  stubFetch(() => ({ status: 503 }));
  const snapshot = await fetchLLMModels();
  assert.equal(snapshot.provenance.tier, 2);
  assert.equal(snapshot.webSearchFees, undefined);
  assert.equal(snapshot.webSearchFeesVerifiedAt, undefined);
});

test("the snapshot holds no copy of the site's retirement table", () => {
  // The table is kept by hand on the site and published on its rows. A copy
  // here would age in silence, which is the one way a notice becomes wrong.
  assert.equal(llmModels.filter(m => m.deprecation !== undefined).length, 0);
});

test("each snapshot states its own date", () => {
  // The compute rows and the LLM snapshot are refreshed by different means, at
  // different times. While they shared one constant, refreshing the LLM
  // snapshot re-dated compute rows it had not touched.
  assert.match(dataLastUpdated, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(computeDataLastUpdated, /^\d{4}-\d{2}-\d{2}$/);
});

test("the refresh script can see every static compute row", () => {
  // scripts/refresh-compute-fallback.mjs rewrites the rows between two markers,
  // line by line, and leaves alone any line it does not recognise as a row. So
  // a row added by hand in another layout would keep its figures for ever
  // while the date above it moved. The pattern is the script's own ROW.
  const source = readFileSync(fileURLToPath(new URL("../data/pricing-data.ts", import.meta.url)), "utf8");
  const start = source.indexOf("// COMPUTE-FALLBACK-START");
  const end = source.indexOf("// COMPUTE-FALLBACK-END");
  assert.ok(start > -1 && end > start, "pricing-data.ts lost the markers the script rewrites between");

  const ROW = /^\s*\{ provider: "[^"]+", instanceType: "[^"]+", os: "Linux", .*\},\s*$/;
  const seen = source.slice(start, end).split(/\r?\n/).filter(line => ROW.test(line));
  assert.equal(seen.length, computeInstances.length, "a static row is laid out in a way the refresh script skips");
  for (const row of computeInstances) {
    assert.equal(typeof row.onDemandHourly, "number", `${row.provider} ${row.instanceType} has no on-demand rate`);
  }
});

// ── Per-host prices ─────────────────────────────────────────────────

const HOSTS_OF_ALPHA_0 = {
  hosts: 3,
  cheapest: { host: "DeepInfra", input: 0.8, output: 1.6, quantization: "fp8" },
  dearest: { host: "Azure", input: 1.5, output: 3 },
  vendor: { host: "TestVendor", input: 1, output: 2 },
  spread: 1.875,
};

/** Alpha 0 with a full host summary, Alpha 1 with a broken one, the rest with none. */
function siteModelsWithHosts() {
  const models: Record<string, unknown>[] = siteModels();
  models[0] = { ...models[0], openRouterId: "testvendor/alpha-0", hostPricing: HOSTS_OF_ALPHA_0 };
  models[1] = { ...models[1], openRouterId: "testvendor/alpha-1", hostPricing: { hosts: 2 } };
  const base = siteModelsResponse();
  return { ...base, models, meta: { ...base.meta, hostPricingAsOf: "2026-11-11" } };
}

test("per-host prices travel beside the models, dated, and never on them", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: siteModelsWithHosts() } : { throws: true }));

  const result = await fetchLLMModels();

  assert.equal(result.provenance.hostPricingAsOf, "2026-11-11", "a nightly read has its own date");
  assert.deepEqual(result.hostPricing.get(hostPricingKey({ provider: "TestVendor", model: "Alpha 0" })), {
    summary: HOSTS_OF_ALPHA_0,
    openRouterId: "testvendor/alpha-0",
  });
  assert.equal(
    result.hostPricing.has(hostPricingKey({ provider: "TestVendor", model: "Alpha 1" })),
    false,
    "a summary with no cheapest and dearest offer is unknown, not half-served",
  );
  assert.equal(result.hostPricing.size, 1, "a row with no host data has no entry: unknown, never one host");

  // The upstream id is kept for every row that has one, with or without a
  // usable host summary: a model's price history is asked by it.
  assert.equal(result.openRouterIds.get(hostPricingKey({ provider: "TestVendor", model: "Alpha 0" })), "testvendor/alpha-0");
  assert.equal(result.openRouterIds.get(hostPricingKey({ provider: "TestVendor", model: "Alpha 1" })), "testvendor/alpha-1");
  assert.equal(result.openRouterIds.size, 2, "and a row the site gave no id has none");

  // Every tool spreads a model row into structuredContent, and their schemas
  // refuse undeclared properties: a host field on the row would make a strict
  // client reject four tools at once.
  for (const model of result.models) {
    assert.ok(!("hostPricing" in model) && !("openRouterId" in model), `${model.model} carries a host field`);
  }
});

test("the snapshot has no per-host prices and claims none", async (t) => {
  t.after(restoreFetch);

  reset();
  stubFetch(() => ({ throws: true }));
  const snapshot = await fetchLLMModels();
  assert.equal(snapshot.provenance.tier, 2);
  assert.equal(snapshot.hostPricing.size, 0);
  assert.equal(snapshot.openRouterIds.size, 0);
  assert.equal(snapshot.provenance.hostPricingAsOf, undefined);
});

test("a site that sends no host data is still tier 1, with nothing to say about hosts", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: siteModelsResponse() } : { throws: true }));

  const result = await fetchLLMModels();
  assert.equal(result.provenance.tier, 1);
  assert.equal(result.hostPricing.size, 0);
  assert.equal(result.provenance.hostPricingAsOf, undefined);
});

// ── Compute ─────────────────────────────────────────────────────────

test("compute tier 1 — the site serves, with per-column provenance intact", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: sitePricingResponse() } : { throws: true }));

  const result = await fetchComputeInstances("europe");

  assert.equal(result.source, "optimtoken");
  assert.equal(result.provenance.tier, 1);
  assert.equal(result.provenance.upstreamTimestamp, "2026-08-17T20:00:41.353Z");
  assert.equal(result.provenance.catalogTotal, 5834);
  assert.equal(result.provenance.upstreamSchemaVersion, "1.2");
  assert.deepEqual(result.provenance.sources, { AWS: "live", Alibaba: "static" });
  assert.deepEqual(result.provenance.sourceRegions, { AWS: "eu-west-1 (Ireland)" });
  assert.ok(result.provenance.priceTypes?.AWS, "priceTypes must reach the caller verbatim");
  assert.deepEqual(result.provenance.upstreamErrors, [
    "AWS SavingsPlan: savings plan index returned HTTP 404",
  ]);
});

test("a static price column is visible in the response, not swallowed", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: sitePricingResponse() } : { throws: true }));

  const { provenance } = await fetchComputeInstances("europe");

  // AWS Savings Plans and GCP CUDs are us-east-1 constants scaled by a region
  // multiplier. Returning them beside a live on-demand rate without saying
  // which is which is a FinOps answer nobody can audit.
  assert.ok(
    provenance.staticPriceColumns.includes("AWS.savingsPlan1yr"),
    "a 'static' priceTypes entry must surface in staticPriceColumns",
  );
  assert.ok(provenance.staticPriceColumns.includes("GCP.savingsPlan3yr"));
  assert.ok(
    provenance.unavailablePriceColumns.includes("GCP.reserved1yr"),
    "'unavailable' must be distinguishable from 'static'",
  );
  assert.ok(!provenance.staticPriceColumns.includes("AWS.onDemand"), "live columns must not be flagged");
  assert.match(provenance.notice ?? "", /AWS\.savingsPlan1yr/, "the notice must name the affected columns");
});

test("the date of the AWS savings plan rates reaches the caller", async (t) => {
  t.after(restoreFetch);
  const base = sitePricingResponse();
  const withMeta = (extra: Record<string, unknown>) => ({ ...base, meta: { ...base.meta, ...extra } });

  // Since the site's schema 1.3 those two columns come from AWS's published
  // price files, read weekly: they are as fresh as this date, not as the
  // response's own timestamp, and the text quotes it beside the rates.
  reset();
  stubFetch(url => (isSite(url) ? { body: withMeta({ awsSavingsPlansAsOf: "2026-11-10T21:57:13Z" }) } : { throws: true }));
  assert.equal((await fetchComputeInstances("europe")).provenance.awsSavingsPlansAsOf, "2026-11-10T21:57:13Z");

  // Absent upstream means the region's files could not be read. Nothing is
  // invented in its place, and a value that is not a date string is dropped.
  reset();
  stubFetch(url => (isSite(url) ? { body: base } : { throws: true }));
  assert.equal((await fetchComputeInstances("europe")).provenance.awsSavingsPlansAsOf, undefined);

  reset();
  stubFetch(url => (isSite(url) ? { body: withMeta({ awsSavingsPlansAsOf: 20261110 }) } : { throws: true }));
  assert.equal((await fetchComputeInstances("europe")).provenance.awsSavingsPlansAsOf, undefined);
});

test("the region is passed through to the site", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: sitePricingResponse() } : { throws: true }));

  const result = await fetchComputeInstances("asia-pacific");

  assert.ok(
    requested.some(u => u.includes("region=asia-pacific")),
    "the region filter must reach the API, not be dropped",
  );
  assert.equal(result.provenance.region, "asia-pacific");
});

test("the compute catalogue is asked for by the compute page's own URL", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: sitePricingResponse() } : { throws: true }));

  await fetchComputeInstances("europe");

  // Character for character. The site's edge cache is keyed by the URL, and
  // every miss is a fan-out to six provider APIs, so this server asks for the
  // entry the site's visitors keep warm instead of holding one of its own
  // (which is what `?region=europe` alone was, from the day the page started
  // sending `os`). Another order or another case is answered with a 308 to
  // this spelling: `canonicalPricingQuery()` in the site's api/pricing.ts.
  assert.deepEqual(requested, [`${OPTIMTOKEN_BASE_URL}/api/pricing?region=europe&os=Linux`]);
  assert.equal(PRICING_OS, "Linux");
});

test("an empty compute payload falls back instead of reporting no instances", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: { instances: [], meta: {} } } : { throws: true }));

  const result = await fetchComputeInstances("us-east");

  assert.equal(result.source, "static-fallback");
  assert.ok(
    result.instances.length > 0,
    "a 200 with an empty body must not become 'no instances found'",
  );
  assert.match(result.provenance.notice ?? "", /STALE PRICING/);
});

test("a malformed compute payload falls back to the snapshot", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: { instances: { nope: true } } } : { throws: true }));

  const result = await fetchComputeInstances("us-east");
  assert.equal(result.source, "static-fallback");
  assert.equal(result.provenance.tier, 2);
});

test("the compute snapshot admits it ignored the region filter", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(() => ({ throws: true }));

  const result = await fetchComputeInstances("europe");

  assert.equal(result.source, "static-fallback");
  // The static array has no region dimension, so honouring "europe" is not
  // something it can do — and quietly pretending otherwise would be worse than
  // the outage.
  assert.match(result.provenance.notice ?? "", /NOT applied/);
  assert.ok(result.provenance.dataAsOf);
});

// ── The regression: tier 2 while upstream is reachable ──────────────
//
// This is the defect these tests exist for. `/api/pricing` rebuilds a cold
// edge entry in 6.7-8.9s (8 samples across all four regions, 2026-08-18)
// against `/api/llm-models`' 0.19-0.42s, because the site assembles six
// provider APIs inside a `maxDuration: 60` function. The compute budget was
// 20s — tuned for the small endpoint — against a cold path that then took
// 50.5s, so a cold entry could not reach tier 1 at all, and the tool served
// the snapshot on every call while reporting only that the site "was
// unreachable". It was reachable. We were not waiting for it.
//
// Upstream PR #57 (2026-08-18) cut that 50.5s cold path to ~7.5s, so the
// budget came down from 55s to 25s. The shape of the bug did not change with
// it: a budget tuned to the LLM endpoint still makes tier 1 unreachable. Only
// the number that would do it moved, and it moved again: on 2026-11-12 the
// cold path measured 9 to 20s, and the budget went to 40s (the table is in
// lib/compute-pricing.ts).

test("the compute budget covers a cold upstream rebuild", () => {
  // The guard against re-tuning this budget to the LLM endpoint's profile. If
  // someone trims it back under the cold path, tier 1 becomes unreachable again
  // and every response quietly degrades — which is exactly how this shipped.
  assert.ok(
    UPSTREAM_TIMEOUT_MS > MEASURED_COLD_REBUILD_MS,
    `compute budget ${UPSTREAM_TIMEOUT_MS}ms must exceed the measured ${MEASURED_COLD_REBUILD_MS}ms cold rebuild`,
  );
});

test("the compute budget keeps real headroom over the cold path", () => {
  // "Above the cold path" was a tight assertion when the budget was 55s against
  // a 50.5s rebuild. At 25s against 8.9s it would also pass at 9s — a budget
  // one throttled provider API away from re-pinning the tool to tier 2. The
  // ratio is what carries the guarantee now that the numbers are far apart.
  const headroom = UPSTREAM_TIMEOUT_MS / MEASURED_COLD_REBUILD_MS;
  assert.ok(
    headroom >= MIN_COLD_PATH_HEADROOM,
    `compute budget ${UPSTREAM_TIMEOUT_MS}ms is only ${headroom.toFixed(1)}x the measured ` +
      `${MEASURED_COLD_REBUILD_MS}ms cold rebuild; a degraded upstream needs at least ${MIN_COLD_PATH_HEADROOM}x`,
  );
});

test("a slow-but-reachable upstream reaches tier 1 instead of degrading", async (t) => {
  t.after(restoreFetch);
  reset();
  // 400ms upstream, 5s budget — a wider ratio than production's 20s against
  // 40s, and the inverse of the 50.5s-against-20s that broke.
  setComputeTimeoutForTest(5_000);
  stubFetch(url => (isSite(url) ? { body: sitePricingResponse(), delayMs: 400 } : { throws: true }));

  const result = await fetchComputeInstances("us-east");

  assert.equal(result.provenance.tier, 1, "upstream answered inside the budget — this must not be a fallback");
  assert.equal(result.source, "optimtoken");
  assert.equal(result.provenance.fallbackReason, undefined, "tier 1 has no fallback to explain");
});

test("an upstream slower than the budget falls back AND says it was a timeout", async (t) => {
  t.after(restoreFetch);
  reset();
  setComputeTimeoutForTest(300);
  stubFetch(url => (isSite(url) ? { body: sitePricingResponse(), delayMs: 5_000 } : { throws: true }));

  const result = await fetchComputeInstances("us-east");

  assert.equal(result.provenance.tier, 2, "the fallback itself is correct behaviour and stays");
  // The part that was missing. "Unreachable" is equally true of a dead host and
  // of a budget that is simply too short, and those need opposite fixes.
  assert.match(
    result.provenance.fallbackReason ?? "",
    /^timeout/,
    "a fallback must name which failure it absorbed, not just that it absorbed one",
  );
  assert.match(result.provenance.fallbackReason ?? "", /300ms budget/, "and the budget it gave up on");
});

test("each failure mode is classified distinctly, not flattened to 'unreachable'", async (t) => {
  t.after(restoreFetch);

  const cases: [string, ReturnType<Responder>, RegExp][] = [
    ["a non-2xx status", { status: 503 }, /^http-status.*status=503/],
    ["a dead host", { throws: true }, /^transport/],
    ["HTML where JSON was promised", { badJson: true }, /^parse/],
    ["valid JSON that is not an object", { body: 42 }, /^not-object/],
    ["a 200 whose catalogue collapsed", { body: { instances: [], meta: {} } }, /^guard/],
  ];

  for (const [name, response, expected] of cases) {
    reset();
    stubFetch(url => (isSite(url) ? response : { throws: true }));
    const result = await fetchComputeInstances("us-east");

    assert.equal(result.provenance.tier, 2, `${name}: still falls back`);
    assert.match(result.provenance.fallbackReason ?? "", expected, `${name}: classified wrongly`);
  }
});

test("a timeout is told apart from a connection failure", async (t) => {
  t.after(restoreFetch);
  reset();
  // Both surface as a rejected fetch; only one means "upstream is alive but
  // slower than we waited", and only that one is fixed by waiting longer.
  stubFetch(() => ({ delayMs: 5_000 }));
  await assert.rejects(
    () => fetchOptimtokenJson("api/pricing", { timeoutMs: 200 }),
    (error: unknown) => {
      assert.ok(error instanceof UpstreamFetchError);
      assert.equal(error.kind, "timeout");
      assert.ok(error.elapsedMs >= 150, "a timeout must report how long it actually waited");
      return true;
    },
  );

  reset();
  stubFetch(() => ({ throws: true }));
  await assert.rejects(
    () => fetchOptimtokenJson("api/pricing", { timeoutMs: 5_000 }),
    (error: unknown) => {
      assert.ok(error instanceof UpstreamFetchError);
      assert.equal(error.kind, "transport", "a reset connection is not a timeout");
      return true;
    },
  );
});

// ── Tier 2 filters it cannot honour ─────────────────────────────────

test("tier 2 names the filters it accepted but could not apply", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(() => ({ throws: true }));

  const { provenance } = await fetchComputeInstances("asia-pacific");

  // A consumer reading `instances` sees a well-formed array and no sign that
  // the region it asked for was dropped on the floor. The prose notice does say
  // so, but a narrow query returning `[]` is exactly the case where nobody
  // reads the prose.
  assert.deepEqual(provenance.unappliedFilters, ["region"]);
  assert.equal(provenance.catalogueIsSubset, true, "137 rows against ~5,800 is a subset, and must say so");
  assert.equal(provenance.region, "asia-pacific", "what was asked for is still reported");
});

test("tier 1 claims no unapplied filters", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: sitePricingResponse() } : { throws: true }));

  const { provenance } = await fetchComputeInstances("europe");

  assert.equal(provenance.unappliedFilters, undefined);
  assert.equal(provenance.catalogueIsSubset, undefined);
  // Every provider the site reads live answered. An error about a part of one
  // (the fixture's "AWS SavingsPlan: ...") names no provider and is not a gap.
  assert.deepEqual(provenance.liveProviders, { live: 6, expected: 6 });
  assert.equal(provenance.degradedProviders, undefined);
  assert.equal(isDegradedCatalogue(provenance), false);
  assert.equal(incompleteCatalogueCaveat(provenance), null);
  assert.doesNotMatch(provenance.notice ?? "", /INCOMPLETE CATALOGUE/);
});

// ── A provider the site could not read live ─────────────────────────
//
// The site does not fail when a provider API does. It serves that provider's
// built-in static rows under HTTP 200 and says so in meta. Reproduced on
// 2026-11-12 with the site's own handler and every provider API unreachable:
// 137 static rows, `liveProviders: { live: 0, expected: 6 }`. This server read
// none of it, memoised the answer for the hour and answered "0 of 137 compute
// instances match" for Azure at 64 vCPUs or more, where the live catalogue
// matched 476 of 3,555.

/** The site's answer on a read where Azure's API throttled it: 18 static Azure
 *  rows in place of the live catalogue, and the three fields that say so. */
function degradedPricingResponse() {
  const base = sitePricingResponse();
  const azure = Array.from({ length: 18 }, (_, i) => ({
    ...base.instances[0],
    provider: "Azure",
    instanceType: `D${2 + i}s_v5`,
  }));
  return {
    instances: [...base.instances, ...azure],
    meta: {
      ...base.meta,
      sources: { AWS: "live", Azure: "static", Alibaba: "static" },
      liveProviders: { live: 5, expected: 6 },
      errors: ["Azure: throttled", "AWS Spot: timeout"],
    },
  };
}

/** Let a background refresh, which nothing awaits, run to its end. */
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 20));

test("a provider the site could not read live is named, counted and called a subset", async (t) => {
  t.after(restoreFetch);
  reset();
  stubFetch(url => (isSite(url) ? { body: degradedPricingResponse() } : { throws: true }));

  const { provenance } = await fetchComputeInstances("us-east");

  assert.equal(provenance.tier, 1, "the site did answer: this is not the snapshot tier");
  assert.deepEqual(provenance.liveProviders, { live: 5, expected: 6 });
  // Azure only. Alibaba is static on every read and carries no error; "AWS
  // Spot" is a part of a provider that was read live.
  assert.deepEqual(provenance.degradedProviders, [{ provider: "Azure", rows: 18 }]);
  assert.equal(provenance.catalogueIsSubset, true, "18 rows in place of a provider's catalogue is a subset");
  assert.equal(isDegradedCatalogue(provenance), true);

  // The notice leads the text of every answer built on this catalogue.
  assert.match(provenance.notice ?? "", /^INCOMPLETE CATALOGUE/);
  assert.match(provenance.notice ?? "", /could not read Azure live/);
  assert.match(provenance.notice ?? "", /18 Azure rows/);
  assert.match(provenance.notice ?? "", /5 of the 6 providers it reads live answered/);
  assert.match(provenance.notice ?? "", /does not mean no such instance exists/);
  // The static columns are still named, after it.
  assert.match(provenance.notice ?? "", /AWS\.savingsPlan1yr/);

  // Beside "no match": said for Azure and for no provider filter, not for a
  // provider whose rows are all there.
  assert.match(incompleteCatalogueCaveat(provenance) ?? "", /^Azure could not be read live/);
  assert.match(incompleteCatalogueCaveat(provenance, "azure") ?? "", /^Azure could not be read live/);
  assert.equal(incompleteCatalogueCaveat(provenance, "AWS"), null);

  // With two providers missing, a question about one names that one only.
  const both = { ...provenance, degradedProviders: [{ provider: "AWS", rows: 51 }, { provider: "Azure", rows: 18 }] };
  assert.match(incompleteCatalogueCaveat(both) ?? "", /^AWS and Azure could not be read live and are served/);
  assert.match(incompleteCatalogueCaveat(both, "Azure") ?? "", /^Azure could not be read live and is served/);
  assert.equal(incompleteCatalogueCaveat(both, "GCP"), null);
});

test("the site's count alone is enough when its errors name no provider", async (t) => {
  t.after(restoreFetch);
  reset();
  const base = sitePricingResponse();
  const body = { ...base, meta: { ...base.meta, liveProviders: { live: 4, expected: 6 }, errors: undefined } };
  stubFetch(url => (isSite(url) ? { body } : { throws: true }));

  const { provenance } = await fetchComputeInstances("us-east");

  // No name is invented: the answer says how many, and where to read which.
  assert.equal(provenance.degradedProviders, undefined);
  assert.equal(isDegradedCatalogue(provenance), true);
  assert.equal(provenance.catalogueIsSubset, true);
  assert.match(provenance.notice ?? "", /^INCOMPLETE CATALOGUE: optimtoken\.optimnow\.io could not read 2 providers live/);
  assert.match(incompleteCatalogueCaveat(provenance, "AWS") ?? "", /^Some providers could not be read live/);
});

test("a liveProviders that is not two sensible counts is dropped, not trusted", async (t) => {
  t.after(restoreFetch);
  const base = sitePricingResponse();
  for (const liveProviders of ["5/6", { live: 7, expected: 6 }, { live: -1, expected: 6 }, { live: 5 }, null]) {
    reset();
    stubFetch(url => (isSite(url) ? { body: { ...base, meta: { ...base.meta, liveProviders } } } : { throws: true }));
    const { provenance } = await fetchComputeInstances("us-east");
    assert.equal(provenance.liveProviders, undefined, JSON.stringify(liveProviders));
    assert.equal(isDegradedCatalogue(provenance), false);
  }
});

test("an incomplete catalogue is asked again within minutes, a complete one within the hour", async (t) => {
  t.after(restoreFetch);
  reset();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

  let body: unknown = degradedPricingResponse();
  stubFetch(url => (isSite(url) ? { body } : { throws: true }));

  assert.equal(isDegradedCatalogue((await fetchComputeInstances("us-east")).provenance), true);
  assert.equal(requested.length, 1);

  // Inside the short TTL the memo answers and nothing is asked.
  t.mock.timers.tick(DEGRADED_CACHE_TTL_MS - 1_000);
  await fetchComputeInstances("us-east");
  assert.equal(requested.length, 1);

  // Past it the site is asked again, behind the caller, who is not made to
  // wait for a rebuild. The site has every provider back.
  body = sitePricingResponse();
  t.mock.timers.tick(2_000);
  const stale = await fetchComputeInstances("us-east");
  assert.equal(isDegradedCatalogue(stale.provenance), true, "this caller still gets the memo, labelled");
  assert.ok((stale.provenance.servedFromCacheAgeMs ?? 0) >= DEGRADED_CACHE_TTL_MS);
  assert.equal(requested.length, 2, "an incomplete memo must be refreshed after minutes, not after the hour");
  await settle();

  const fresh = await fetchComputeInstances("us-east");
  assert.equal(isDegradedCatalogue(fresh.provenance), false, "the complete catalogue replaced the incomplete one");
  assert.equal(fresh.provenance.servedFromCacheAgeMs, undefined);

  // The complete catalogue keeps the hour: minutes later nothing is asked.
  t.mock.timers.tick(DEGRADED_CACHE_TTL_MS + 1_000);
  await fetchComputeInstances("us-east");
  assert.equal(requested.length, 2);
});

test("an incomplete answer does not replace a complete memo, and is not asked for on every call", async (t) => {
  t.after(restoreFetch);
  reset();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

  let body: unknown = sitePricingResponse();
  stubFetch(url => (isSite(url) ? { body } : { throws: true }));
  await fetchComputeInstances("us-east");

  // An hour on, the site can no longer read Azure. The refresh brings back 18
  // static Azure rows; the memo holds the live ones, an hour old.
  body = degradedPricingResponse();
  t.mock.timers.tick(61 * 60 * 1000);
  const first = await fetchComputeInstances("us-east");
  assert.equal(isDegradedCatalogue(first.provenance), false);
  assert.equal(requested.length, 2, "the stale memo triggered one refresh");
  await settle();

  const second = await fetchComputeInstances("us-east");
  assert.equal(isDegradedCatalogue(second.provenance), false, "the complete memo was kept");
  assert.equal(second.provenance.degradedProviders, undefined);
  assert.ok((second.provenance.servedFromCacheAgeMs ?? 0) > 60 * 60 * 1000, "and its age is stated");
  assert.equal(requested.length, 2, "the next call does not start another refresh at once");

  // A few minutes later the site is asked again, and again while it stays
  // incomplete, until it has every provider back.
  t.mock.timers.tick(DEGRADED_CACHE_TTL_MS + 1_000);
  await fetchComputeInstances("us-east");
  assert.equal(requested.length, 3);
  await settle();

  body = sitePricingResponse();
  t.mock.timers.tick(DEGRADED_CACHE_TTL_MS + 1_000);
  await fetchComputeInstances("us-east");
  assert.equal(requested.length, 4);
  await settle();

  const recovered = await fetchComputeInstances("us-east");
  assert.equal(recovered.provenance.servedFromCacheAgeMs, undefined, "a complete answer replaces the memo");
  assert.equal(isDegradedCatalogue(recovered.provenance), false);
});

// ── Serving stale beats making someone wait 50s ──────────────────────

test("a stale memo answers immediately and refreshes behind the caller", async (t) => {
  t.after(restoreFetch);
  reset();

  const stale = {
    instances: [{ provider: "AWS" as const, instanceType: "m7i.large", os: "Linux" as const, vCPUs: 2, memory: 8,
      onDemandHourly: 0.1, onDemandMonthly: 73, spot: null, savingsPlan1yr: null,
      savingsPlan3yr: null, reserved1yr: null, reserved3yr: null }],
    source: "optimtoken" as const,
    provenance: {
      tier: 1 as const, source: "optimtoken" as const, label: "stale entry", region: "us-east" as const,
      staticPriceColumns: [], unavailablePriceColumns: [],
    },
  };
  // Older than the 60-minute TTL, well inside the 12-hour stale window.
  primeComputePricingCache("us-east", stale, Date.now() - 2 * 60 * 60 * 1000);

  let refreshStarted = false;
  stubFetch(url => {
    if (isSite(url)) { refreshStarted = true; return { body: sitePricingResponse(), delayMs: 50 }; }
    return { throws: true };
  });

  const result = await fetchComputeInstances("us-east");

  // An hour-old compute list price is almost certainly still right — these move
  // on a scale of weeks — and is unambiguously better than a snapshot from a
  // different month. Making the caller wait 50s for the refresh is the worse
  // trade, so the refresh happens behind them.
  assert.equal(result.provenance.tier, 1);
  assert.equal(result.provenance.label, "stale entry", "the memo answered, not a fresh fetch");
  assert.ok(
    (result.provenance.servedFromCacheAgeMs ?? 0) > 60 * 60 * 1000,
    "serving a stale entry must be visible in provenance, not silent",
  );
  assert.ok(refreshStarted, "a stale read must trigger the background refresh");
});
