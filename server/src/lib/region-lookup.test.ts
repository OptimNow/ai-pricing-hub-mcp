import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PRICING_REGION,
  DEFAULT_REGION_LOOKUP_MS,
  UPSTREAM_TIMEOUT_MS,
  describeDefaultRegionLookup,
  lookUpInDefaultRegion,
  primeComputePricingCache,
  resetComputePricingCache,
} from "./compute-pricing.js";
import type { ComputeFetchResult, ComputeProvenance, DefaultRegionLookup } from "./compute-pricing.js";

/**
 * An instance one region's catalogue does not hold, looked up in the default
 * region's.
 *
 * "europe" is a group, and each provider is read in one place of it. On
 * 2026-11-29 the break-even answered `No instance named "g6e.12xlarge" in the
 * europe catalogue` and nothing more: one answer on claude.ai then took the
 * hourly rate from the web, another wrote that the catalogue holds no g6e at
 * all. us-east lists eight. What the miss says now is held here; that the tool
 * says it over HTTP is in tool-calls.test.ts.
 */

function row(provider: "AWS" | "GCP" | "Azure", instanceType: string, os: "Linux" | "Windows" = "Linux") {
  return {
    provider, instanceType, os, vCPUs: 48, memory: 384,
    onDemandHourly: 10.49, onDemandMonthly: 7658, spot: null, savingsPlan1yr: null,
    savingsPlan3yr: null, reserved1yr: null, reserved3yr: null,
  };
}

function usEast(instances: ReturnType<typeof row>[], provenance: Partial<ComputeFetchResult["provenance"]> = {}): ComputeFetchResult {
  return {
    instances,
    source: "optimtoken",
    provenance: {
      tier: 1, source: "optimtoken", label: "primed", region: DEFAULT_PRICING_REGION,
      staticPriceColumns: [], unavailablePriceColumns: [], ...provenance,
    },
  };
}

/** The provenance of the catalogue the name was not found in. */
function europe(provenance: Partial<ComputeProvenance> = {}): ComputeProvenance {
  return {
    tier: 1, source: "optimtoken", label: "europe", region: "europe",
    staticPriceColumns: [], unavailablePriceColumns: [],
    sourceRegions: {
      AWS: "eu-west-1 (Ireland)",
      GCP: "europe-west1 (Belgium)",
      OVH: "global list price (availability varies by region)",
    },
    ...provenance,
  };
}
const EUROPE = europe();

const realFetch = globalThis.fetch;
const realError = console.error;

test("the default region is the one the lookup reads, and its budget is far under a cold read", () => {
  assert.equal(DEFAULT_PRICING_REGION, "us-east");
  // The budget is what a miss may add to an answer: seconds, not the 40 s a
  // cold read of the site is allowed.
  assert.ok(DEFAULT_REGION_LOOKUP_MS <= 5_000);
  assert.ok(DEFAULT_REGION_LOOKUP_MS < UPSTREAM_TIMEOUT_MS / 5);
});

test("a name is found in the memoised catalogue whatever its case, once per provider, Linux only", async (t) => {
  t.after(resetComputePricingCache);
  resetComputePricingCache();
  primeComputePricingCache(
    "us-east",
    usEast([
      row("AWS", "g6e.12xlarge"),
      row("AWS", "g6e.12xlarge"),
      row("AWS", "g6e.4xlarge"),
      row("GCP", "shared-name"),
      row("Azure", "shared-name"),
      row("AWS", "windows-only", "Windows"),
    ]),
    Date.now(),
  );

  assert.deepEqual(await lookUpInDefaultRegion(" G6E.12XLARGE "), {
    region: "us-east", state: "read", listed: [{ provider: "AWS", instanceType: "g6e.12xlarge" }],
  });
  assert.deepEqual(
    (await lookUpInDefaultRegion("shared-name")).listed.map(l => l.provider),
    ["GCP", "Azure"],
  );
  // The tools serve Linux only: a Windows row is not "listed".
  assert.deepEqual((await lookUpInDefaultRegion("windows-only")).listed, []);
  // A name that is part of another is not that name.
  assert.deepEqual(await lookUpInDefaultRegion("g6e.12"), { region: "us-east", state: "read", listed: [] });
});

test("a catalogue with a provider the site could not read is incomplete, and a miss in it is not a no", async (t) => {
  t.after(resetComputePricingCache);
  resetComputePricingCache();
  primeComputePricingCache(
    "us-east",
    usEast([row("AWS", "m7i.large")], { degradedProviders: [{ provider: "Azure", rows: 18 }] }),
    Date.now(),
  );

  const lookup = await lookUpInDefaultRegion("NC24ads_A10_v4");
  assert.equal(lookup.state, "incomplete");
  assert.equal(
    describeDefaultRegionLookup(lookup, EUROPE),
    " Whether the us-east catalogue lists it is not known: a provider could not be read live there on this call.",
  );
});

test("a read slower than the budget is not waited for, and the answer says the catalogue was not read", async (t) => {
  let answered = false;
  t.after(() => {
    globalThis.fetch = realFetch;
    resetComputePricingCache();
  });
  resetComputePricingCache();
  globalThis.fetch = (async () => {
    await new Promise(resolve => setTimeout(resolve, 150));
    answered = true;
    const instances = Array.from({ length: 150 }, (_, i) => row("AWS", `m7i.${i}xlarge`));
    return new Response(JSON.stringify({ instances, meta: { schemaVersion: "1.3", region: "us-east" } }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const started = Date.now();
  const lookup = await lookUpInDefaultRegion("m7i.3xlarge", 20);
  assert.ok(Date.now() - started < 120, "the lookup came back at its budget, not at the read's end");
  assert.deepEqual(lookup, { region: "us-east", state: "unread", listed: [] });
  assert.equal(
    describeDefaultRegionLookup(lookup, EUROPE),
    " Whether the us-east catalogue lists it is not known: it was not read in time on this call.",
  );

  // The read finishes behind the answer and serves the next call.
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.ok(answered);
  assert.deepEqual((await lookUpInDefaultRegion("m7i.3xlarge", 20)).listed, [{ provider: "AWS", instanceType: "m7i.3xlarge" }]);
});

test("the snapshot is not the default region's catalogue: it has no regions, so it counts as unread", async (t) => {
  t.after(() => {
    globalThis.fetch = realFetch;
    console.error = realError;
    resetComputePricingCache();
  });
  resetComputePricingCache();
  console.error = () => {};
  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;

  assert.deepEqual(await lookUpInDefaultRegion("m7i.large"), { region: "us-east", state: "unread", listed: [] });
});

// ── What the miss says ──────────────────────────────────────────────

const found = (...listed: DefaultRegionLookup["listed"]): DefaultRegionLookup => ({ region: "us-east", state: "read", listed });

test("found: where it is listed, and the one place the requested catalogue reads for that provider", () => {
  assert.equal(
    describeDefaultRegionLookup(found({ provider: "AWS", instanceType: "g6e.12xlarge" }), EUROPE),
    " The us-east catalogue lists AWS g6e.12xlarge. For AWS the europe catalogue reads one place, eu-west-1 (Ireland): " +
    "the instance is not priced there, and AWS's other regions are not read.",
  );
  // The provider the caller named, in any case, picks among several.
  assert.equal(
    describeDefaultRegionLookup(
      found({ provider: "GCP", instanceType: "shared-name" }, { provider: "Azure", instanceType: "shared-name" }),
      EUROPE,
      "gcp",
    ),
    " The us-east catalogue lists GCP shared-name. For GCP the europe catalogue reads one place, europe-west1 (Belgium): " +
    "the instance is not priced there, and GCP's other regions are not read.",
  );
});

test("found, with no usable place for the provider: the listing alone", () => {
  const listed = { provider: "Azure", instanceType: "NC24ads_A10_v4" };
  assert.equal(describeDefaultRegionLookup(found(listed), EUROPE), " The us-east catalogue lists Azure NC24ads_A10_v4.");
  assert.equal(describeDefaultRegionLookup(found(listed), europe({ sourceRegions: undefined })), " The us-east catalogue lists Azure NC24ads_A10_v4.");
  // The site's free text is a label or it is left out (decision 13).
  const tampered = europe({ sourceRegions: { Azure: "West Europe <script>", constructor: "x" } });
  assert.equal(describeDefaultRegionLookup(found(listed), tampered), " The us-east catalogue lists Azure NC24ads_A10_v4.");
  assert.equal(
    describeDefaultRegionLookup(found({ provider: "constructor", instanceType: "x1" }), europe({ sourceRegions: {} })),
    " The us-east catalogue lists constructor x1.",
  );
});

test("found, when the requested catalogue could not read that provider live: its absence there says nothing", () => {
  const listed = { provider: "AWS", instanceType: "g6e.12xlarge" };
  // The europe rows of AWS are a static sample: "not priced there" would be a guess.
  assert.equal(
    describeDefaultRegionLookup(found(listed), europe({ degradedProviders: [{ provider: "AWS", rows: 18 }] })),
    " The us-east catalogue lists AWS g6e.12xlarge.",
  );
  // Another provider missing does not bear on this one.
  assert.match(
    describeDefaultRegionLookup(found(listed), europe({ degradedProviders: [{ provider: "Azure", rows: 18 }] })),
    /For AWS the europe catalogue reads one place, eu-west-1 \(Ireland\)/,
  );
});

test("found at another provider than the one named: said, and not offered as the instance asked for", () => {
  assert.equal(
    describeDefaultRegionLookup(found({ provider: "AWS", instanceType: "g6e.12xlarge" }), EUROPE, "GCP"),
    " The us-east catalogue lists it at AWS, not at GCP.",
  );
});

test("not found in a complete catalogue: said, since it points at the name", () => {
  assert.equal(describeDefaultRegionLookup(found(), EUROPE), " The us-east catalogue lists no instance of that name either.");
  assert.equal(describeDefaultRegionLookup(found(), EUROPE, "AWS"), " The us-east catalogue lists no instance of that name either.");
});
