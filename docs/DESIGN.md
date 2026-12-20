# ai-pricing-hub-mcp: design reference

Sections moved verbatim from `CLAUDE.md` on 2026-11-08 to keep that file short. `CLAUDE.md`
keeps what an agent needs in every session and lists the sections below.

## Architecture

```
Runtime:      Node, the official MCP SDK, node:http. No framework.
Language:     TypeScript
Build:        tsc (dist/server/src/index.js)
UI:           none. Eight tools; each answers with text and structuredContent
Deployment:   Fly.io (app ai-pricing-hub-mcp, region cdg, scale-to-zero)
Transport:    Streamable HTTP at /mcp, stateless (https://optimtoken-mcp.optimnow.io/mcp)
Data:         optimtoken.optimnow.io API (source of truth)
              → static snapshot of it in data/pricing-data.ts
```

### Why there is no framework and no UI (0.5.0, 2026-11-11)

Up to 0.4.2 this was an MCP App on Skybridge (Alpic's framework): every tool
also rendered a React widget, built with Vite and served from `/assets`. Both
went in 0.5.0, on the owner's decision to run a plain MCP server. What that
removed, so nobody rebuilds it by accident:

- `web/` (five widgets, a shared component set, `format.ts`, `scale.ts`), and
  with it React, Vite and Skybridge: `npm ci` went from 280 packages to 99.
- The `ui://widgets/ext-apps/*` resources and each tool's `_meta.ui.resourceUri`.
  `resources/list` is now "Method not found".
- `pinPublicUrl` and the pinned `_meta.ui.domain` hash. claude.ai compared that
  hash with the URL the user had pasted, which is why the URL had to be pasted
  exactly. It no longer has to be: `/mcp` and `/mcp/` both answer, on any
  hostname that reaches the machine.
- `web-mirror.test.ts` and `scale.test.ts`, which held the widget bundle to the
  server.

What it fixed on the way: Skybridge 0.35 connected one shared MCP server to a
new transport on every request, and the MCP SDK refuses a second `connect()` on
a connected server. Any request that overlapped another was answered HTTP 500
"Internal server error". Measured against production on 2026-11-11: eight
concurrent `compare-compute-pricing` calls behind a cold `europe` fetch, seven
500s. `lib/http.ts` builds one server per request instead, which is the SDK's
own stateless pattern, and `lib/http.test.ts` sends eight at once.

The HTTP surface is three things: `POST /mcp` (and `/mcp/`), `GET /healthz`
(200, liveness only), and 404 for everything else. `GET` and `DELETE` on `/mcp`
are 405, as the transport specifies for a server with no SSE stream and no
sessions. Request bodies over 1 MB are refused with 413, and a request of more
than 10 JSON-RPC messages (`MAX_BATCH_MESSAGES`), or of two requests with the
same id, with 400, before any of them is read: batching left the MCP
specification in 2025-06-18, the clients this server is used from send one
message per request, and two answers with one id cannot be told apart. Each of
these two refusals writes one `request_refused` line (the reason and the number
of messages, never a message), so a client that still batches is seen in the
logs. Each reader of the site
shares one request between the callers that ask for the same thing while it is
on its way (`fetchLLMModels`, `fetchComputeInstances`, `fetchModelHosts`,
`fetchPriceChanges`, `fetchPriceHistory`), and a failure is not kept.

### Which half of an answer the model reads (0.12.0, 2026-11-20)

Every tool answers twice: a text block written for a reader, and the same
figures as `structuredContent`. Until 0.12.0 this file and `CLAUDE.md` held
that "the text block is what the model reads", and every caveat went into the
text first. That is true of one host only.

- **claude.ai hands the model the text block.** In the rehearsal of the
  LinkedIn demo on 2026-11-20, Claude quoted the text's sentences and missed a
  fact that was in the JSON alone (the preset's cache share).
- **Claude Code hands the model `structuredContent` and never the text.**
  Measured the same day in the first run of the probe battery (headless Claude
  Code 2.1.293, Sonnet 5.5, production 0.11.3): in 90 of 90 connector results,
  the `tool_result` the model received was the JSON. "Data source: …",
  "optimized assumes 60% …" and every legend line never reached it.

So a fact a FinOps answer depends on goes in both halves: a sentence in the
text and a field in `structuredContent`, declared in the output schema
(decision 3d). Writing it once is losing it on one host. What showed it:

- 0.11.3 put the cache assumption in the text only; in Claude Code the answer
  said the tool "doesn't state" it. 0.12.0 added the fields (see the optimized
  cost rule under "Keeping in sync").
- `provenance.upstreamSource` is the site's liveness flag, `"openrouter"` when
  its live feed answered. Read from the JSON, it became the source: "API prices
  dated 2026-11-20 via OpenRouter data", "verified against OpenRouter data".
  The field stays (3d); the server's `instructions` name the source to cite
  since 0.12.0.

**The server instructions reach Claude Code, and show no sign of reaching
claude.ai (0.12.1, 2026-11-21).** After 0.12.0, Claude Code named the source in
12 of 12 runs; on claude.ai the French break-even question named none in 2 of 2,
though it gave the date. Through the probe harness with the JSON half removed
and the instructions removed too, the break-even named no source in 6 of 6, in
English and in French; with the instructions kept, 3 of 3 did. So a rule that
must hold on claude.ai goes in the tool texts, and the instructions are a second
copy for the hosts that pass them. Since 0.12.1 every successful answer's text
closes with the source to name and the date of what was served
(`lib/citation.ts`, applied once in `tool()`); the same runs then named it 9 of
9. It is in the text only: `provenance` already carries it in the JSON, where
the instructions reach the model.

**Changing a tool's definition costs every claude.ai user who chose "Always
allow" an approval.** 0.12.0 changed three output schemas. On claude.ai the
next call to `compare-models-side-by-side` asked again: "This tool has changed
since you chose to always allow it, so it needs your approval again", and kept
asking on every call until the owner allowed it for good. A tool whose
definition did not change (`estimate-self-hosting-breakeven`) ran without
asking. A change to what a tool returns, as in 0.12.1, does not change its
definition. So a fix that can live in the text should, and changes to
descriptions or schemas are worth grouping into one release.

Other hosts (ChatGPT, VS Code, Goose) have not been measured. Until they are,
assume either half, with or without the instructions.

### Data sources and the fallback chain

`https://optimtoken.optimnow.io` is the single source of truth for both LLM and
compute pricing. It is the deployed face of `cloud-sparkle-compare`, and it is
where pricing *correctness* lives: a committed price archive, a `PRICE_OVERRIDES`
table verified against vendor pricing pages, and `scripts/check-price-anomalies.mjs`,
which alarms on the ×0.5 / ×2.0 ratio breaks OpenRouter intermittently serves.
This app has no archive and cannot build one, so it asks rather than re-derives.

The base URL is one constant, `OPTIMTOKEN_BASE_URL` in `lib/optimtoken-api.ts`,
overridable with the `OPTIMTOKEN_API_BASE_URL` env var. Do not hard-code a
second host.

| Tool | Tier 1 | Tier 2 |
|---|---|---|
| LLM tools | `GET /api/llm-models` | static snapshot of it |
| Compute tools | `GET /api/pricing?region=&os=Linux` | static snapshot (137 rows) |
| Every host of a model (`compare-model-hosts`) | `GET /api/model-hosts?id=` | none (the summary on the model rows answers instead) |
| Price changes (`track-llm-price-changes`) | `GET /api/price-changes` | none (the tool returns an error, never an empty list) |

The compute tool served the static array alone until optimtoken became the
source of truth. Its `openWorldHint` was corrected to `true` at that point.

**The snapshot serves the site's figures of another day.** Its prices are the
corrected ones, its licences the verified ones and its Arena scores the site's,
all as of the day it was taken (`dataAsOf`, and `eloAsOf` for the scores), and
any of them may have moved since. Every response therefore carries a
`provenance` object with `pricesVerified`, true on tier 1 only, and the
snapshot sets a `notice` that leads the text output and states its day. A
fallback must never silently downgrade correctness. The snapshot carries no
host prices and no retirement notices, and says so.

**Both snapshots are refreshed every Monday** (13:30 UTC, an hour after the site's
own daily refresh) by `.github/workflows/refresh-fallback.yml`, which runs
`npm run refresh-fallback` and `npm run refresh-compute-fallback`, then typecheck,
tests and build on the result, and pushes the one changed file to `master` with a
deploy key; `ci.yml` runs on that push and deploys. With no second live source
(below), the snapshot's age is the age of every figure this server serves while the
site is down, and "before each release", the rule until 2026-11-12, tied that age to
how often the code changed: the compute rows had gone eight months without a refresh.

What the job guarantees, and what it does not:

- A green run means "nothing moved" or "on master". Without the key, or if the push
  is refused, it opens a `chore/fallback-refresh` pull request assigned to the
  maintainer, starts `ci.yml` on it so the required `check` status appears, and fails.
- The two scripts keep their own refusals (site down, site on its fallback, a provider
  lost, a collapsed catalogue). One that refuses does not cost the other its week, and
  still ends the run red once the other has landed.
- A compute refusal of the moment is tried again. The compute script exits 2 when the
  same run later may succeed (the site did not answer, answered 429 or 5xx, or could not
  read a provider live) and 1 otherwise; the step waits 30 minutes and tries again,
  three times at most. Azure answering the site 429 failed the job on 2026-11-16 and
  2026-12-14, the second time for about 50 minutes, and both weeks needed a run started
  by hand. A longer job is a longer window for `master` to move under it: the push is
  then refused and the pull request route applies. `workflows.test.ts` and
  `refresh-compute-fallback.test.ts` hold the loop and the exit codes.
- A refresh the tests reject (a capability string nobody mapped) stops before any
  push: that one needs a human.
- 19 of the 137 compute rows exist only in the site's static catalogue, in its private
  repository. The job leaves them as they were. Run `npm run refresh-compute-fallback`
  by hand, beside a checkout of the site, when that catalogue changes.

The ruleset on `master` asks for a pull request, one approving review and the `check`
status, none of which a job can supply for its own pull request, so the push needs
"Deploy keys" in the ruleset's bypass list. A bypass for GitHub Actions is not offered
on a repository owned by a personal account. One-time setup, in a POSIX shell (Git
Bash on Windows), from an empty folder:

```bash
ssh-keygen -t ed25519 -N "" -C "main-push ai-pricing-hub-mcp" -f main-push-key
gh repo deploy-key add main-push-key.pub --repo OptimNow/ai-pricing-hub-mcp --allow-write --title "main-push (refresh-fallback)"
gh secret set MAIN_PUSH_DEPLOY_KEY --repo OptimNow/ai-pricing-hub-mcp < main-push-key
rm main-push-key main-push-key.pub
```

Then, on GitHub: Settings -> Rules -> Rulesets -> `protect-default-branch` -> Bypass list ->
Add bypass -> Deploy keys, mode Always. To withdraw the arrangement, delete the deploy
key (Settings -> Deploy keys): the job goes back to the pull request and says so in red.

**Why there is no second live source (0.11.0).** Until 0.11.0 the LLM tools had
three tiers: the site, then `openrouter.ai` read directly and run through this
server's own port of the site's transform, then the snapshot. The middle tier
was removed on the owner's decision, once `check-parity` was made to run both
transforms over one OpenRouter payload. On 2026-11-12, over 468 upstream rows:

| | |
|---|---|
| Models listed | 311 on the site, 288 on that tier (23 missing, most of them `-preview` models the site keeps) |
| List price differed | 2 of the 288 listed by both (the site's corrections) |
| Batch price differed | 7 |
| Parameters differed | 21 |
| Licence differed | 113 |
| Openness bucket differed | 84, both ways: 13 models the site records as MIT or Apache 2.0 read Proprietary or Unknown, 24 with no recorded licence read Open source or Open weights |
| Price tier, capabilities, release date, Arena score, context window | 0 |

Its answers warned about prices, where it was nearly right, and said nothing
about licences, where it was wrong for more than a quarter of the models. It
also held no host prices and no retirement notices, and its transform read the
upstream rows unguarded: one malformed row would have thrown. Against a
snapshot a few days old it was ahead on price freshness and behind on
everything else measured. The cause is structural: a port that only runs when
the site is down is a port nothing exercises, so it drifted for three months
unseen. What went with it: the transform and its tables (the Arena scores, the
exclusion rules, the licence prefixes, the release dates: 700 of the file's
1,300 lines), `ELO_AS_OF`, and the `"openrouter"` value of `source`.

Two things changed for a consumer, both in `provenance`: **`tier` is 1 or 2**,
the numbering the compute tools use, where the snapshot was 3 and direct
OpenRouter was 2; and `source` is `optimtoken` or `static-fallback`. Do not
bring a second live source back without something that holds it to the site on
every change, as `check-parity` holds the cost logic.

Tier 1 is only accepted when the site reports `meta.source === "openrouter"` —
anything else means the site is itself serving its own fallback and carries no
fresh corrections.

**How long each LLM tier is remembered (0.11.0).** The site's catalogue is
memoised for 15 minutes, the snapshot for one (`FALLBACK_CACHE_TTL_MS` in
`lib/llm-models.ts`). Until 0.11.0 the fallback in front was direct OpenRouter
and shared the 15 minutes. Reproduced on 2026-11-12 with the site answering
HTTP 502 once and 200 a second later: this server stayed on its fallback for 15
minutes, with no host prices, no retirement notices and no upstream ids for
`compare-model-hosts` and the price histories, and asked the site once in that
time. The snapshot itself was not memoised at all then, which was right while a
live tier stood in front of it and absorbed the wait. Without one, the memo is
a minute and not zero: while the site hangs, each attempt costs its whole 15 s
timeout, and a minute keeps that to one caller a minute. The compute snapshot
is still not memoised (a stale memo answers there first: see Constraints).

**A provider the site could not read live (0.11.0).** `/api/pricing` does not
fail when a provider API does. It serves that provider from its built-in static
rows, still under HTTP 200, and says so three ways: `meta.liveProviders`
(`{ live, expected }`, its schema 1.2), `meta.sources` and an entry in
`meta.errors` under the provider's name. It also keeps such an answer for 30
minutes at its edge, or 2 when most providers are missing, where a complete one
is kept for a day (`cacheControlFor` in its `api/pricing.ts`). Until 0.11.0 this
server read none of that. Reproduced on 2026-11-12 with the site's own handler
and every provider API unreachable: 137 static rows arrived, were served as an
ordinary tier-1 catalogue, memoised for the hour, and "Azure, 64 vCPUs or more"
answered "0 of 137 compute instances match", where production that day answered
"476 of 3,555". One provider missing is the likelier case and the worse trap:
Azure falls from about 1,700 Linux rows to 18, and "the cheapest 16 vCPU
instance" is then chosen without it. Four things hold it now, all in
`lib/compute-pricing.ts`:

- **The providers are read from the answer, not from a list kept here.** A
  provider is degraded when `meta.sources` says its rows are static and
  `meta.errors` carries an entry under its name (`degradedProvidersOf`). The
  site writes that entry for every provider whose fetch it did not adopt, and
  none for Alibaba, which it never reads live. `provenance.degradedProviders`
  carries each name with the Linux rows it is left with, `liveProviders` is
  repeated as sent, and `catalogueIsSubset` is set as it is on the snapshot
  tier. If the errors name no provider while the count says one is missing, the
  answer says how many and points at `provenance.sources`: no name is guessed.
- **The text says it, twice.** The notice that leads the answer opens with
  `INCOMPLETE CATALOGUE`, names the providers and their row counts, and says an
  instance the answer does not list is not thereby unavailable.
  `incompleteCatalogueCaveat()` repeats it beside an empty result in
  `compare-compute-pricing` and beside an instance not found in
  `estimate-self-hosting-breakeven`, unless the question named a provider that
  was read live. `compare-compute-pricing` also prints `upstreamErrors`, which
  existed in `structuredContent` only (decision 1b).
- **An incomplete catalogue is memoised for 5 minutes** (`DEGRADED_CACHE_TTL_MS`),
  not for the hour, then refreshed behind the caller like any stale memo. While
  the site still holds the same answer the refresh is an edge hit.
- **An incomplete answer does not replace a complete memo.** Compute list
  prices move on a scale of weeks, so the hours-old live rows of a provider
  beat the 18 static ones sent in their place. The refresh is retried every 5
  minutes (`REFRESH_RETRY_MS`, which also spaces the retries after a failed
  refresh: every call past the TTL used to start one). Past the 12-hour stale
  window the cold path takes what the site has, and says it is incomplete.

### What this server takes from the site (0.13.0)

Taken from the Cloud FinOps connector's `get_live_figures`, which checks the
file it fetches before relaying it (`live_figures.py` in
`OptimNow/cloud-finops-skills`). Four rules, all in `lib/optimtoken-api.ts` and
`lib/site-text.ts`:

- **A free-text value is a label or it is refused.** Model and provider names,
  host names, replacement names and instance types reach the site from
  OpenRouter and the cloud price lists, so from whoever lists a model or a host
  there, and from here they land in a model's context. `siteLabel()` and
  `isSiteLabel()` accept one printable line of at most 200 characters, with no
  angle bracket and no link; control characters, invisible format characters
  (zero-width spaces, direction overrides, tag characters) and line breaks are
  refused. A row whose name fails is dropped by its parser, an optional value is
  left out, and the refusal is logged once. It checks shape, not truth. Measured
  on 2026-11-22 against every value it applies to (316 models, 948 host offers,
  6,782 instances in four regions, 31 price moves): the longest was 48
  characters and none was refused. `site-text.test.ts` also holds the static
  snapshot to the rule, and `refresh-fallback.yml` runs the tests before it
  pushes a new snapshot, so a refused value cannot reach the fallback either.
- **A redirect is followed only on the site's own origin**, three at most.
  The listing says the server calls `optimtoken.optimnow.io` and nothing else;
  a redirect elsewhere is a failed read (`kind: "redirect"`), not a request to
  another host.
- **A body over 16 MiB is refused before it is parsed** (`kind: "too-large"`),
  from its `content-length` or as it streams. The largest endpoint sent 439 KB
  that day. A cut body is never parsed.
- **Every request names the server**: `User-Agent: ai-pricing-hub-mcp/<version>
  (+https://github.com/OptimNow/ai-pricing-hub-mcp)`. Node's fetch sent "node",
  which the site's logs could not tell from any other script, so MCP traffic
  had no number. The version comes from `lib/version.ts`.

### Project Structure

```
ai-pricing-hub-mcp/
├── server/
│   └── src/
│       ├── index.ts                  # The 8 tools, createServer(), listen, cache warm-up
│       ├── serialisation-contract.test.ts  # Source-level guard: rounding + provenance
│       ├── lib/
│       │   ├── http.ts               # node:http: POST /mcp on a per-request MCP server, /healthz
│       │   ├── tool-arguments.ts     # A call's arguments, read before the SDK validates them
│       │   ├── tool-argument-rules.ts # Per tool: what an undeclared argument is dropped or refused with
│       │   ├── tool-errors.ts        # One log line per tool error: the tool and the kind
│       │   ├── optimtoken-api.ts     # Base URL constant + shared fetch: timeout, redirects, size cap, User-Agent
│       │   ├── site-text.ts          # The label rule every free-text value from the site passes
│       │   ├── version.ts            # SERVER_VERSION: announced to clients, sent to the site
│       │   ├── public-url.ts         # PUBLIC_MCP_URL, the one published URL
│       │   ├── compute-pricing.ts    # /api/pricing fetch, region, per-column provenance
│       │   ├── compute-rates.ts      # A compute row's rates as text, and what each saves on on-demand
│       │   ├── host-prices.ts        # Per-host prices: port of the site's reader, coercion, wording
│       │   ├── model-hosts.ts        # Every host of a model: the site's /api/model-hosts, read on demand
│       │   ├── price-changes.ts      # What moved: the site's /api/price-changes, its flags and their wording
│       │   ├── deprecation.ts        # Retirement notices: reading the site's, and wording them
│       │   ├── output-schema.ts      # Forces JSON Schema 2020-12 on tool outputSchemas
│       │   ├── llm-models.ts         # 3-tier model fetch, ELO enrichment, name resolution
│       │   ├── llm-business-metrics.ts # Efficiency scoring, use-case profiles, FinOps badge
│       │   ├── roi-link.ts           # Deep link into the sister AI ROI Calculator
│       │   ├── openness.ts           # Licence → self-hostability bucket
│       │   ├── pricing-normalize.ts  # Publishable-pricing guard (rejects -1 router rows)
│       │   ├── compute-categories.ts # Instance category, processor, use cases: the site's file, copied whole
│       │   ├── azure-size-name.ts    # How an Azure size name reads; port of the site's parser
│       │   ├── self-hosting.ts       # Break-even between an API and a rented fleet. Not a port
│       │   ├── search-cost.ts        # Web search: the site's fee table, the fee and result-token lines. Not a port
│       │   ├── server-instructions.ts # What the server tells the calling model when it connects
│       │   ├── site-schema.ts        # The site's schema versions this server was read against
│       │   └── *.test.ts             # capabilities, compute-categories, compute-rates, data-sources, deprecation, host-prices, http, llm-business-metrics, model-hosts, output-schema, price-changes, public-url, self-hosting, server-instructions
│       └── data/
│           └── pricing-data.ts       # Static fallback LLM pricing + 137 compute instances
├── docs/
│   ├── chatgpt-submission.md         # Blockers + portal run for the ChatGPT directory
│   ├── claude-directory-submission.md # Status, portal run and listing material for the Claude directory
│   └── chatgpt-app-smoke-tests.md    # The positive / negative cases the portal asks for
├── scripts/
│   ├── refresh-llm-fallback.mjs      # Re-snapshots the static model list
│   ├── refresh-compute-fallback.mjs  # Re-reads the figures of the 137 static compute rows
│   ├── check-site-parity.mjs         # Manual: run this server's logic and the site's over the live catalogue
│   ├── check-connector.mjs           # Call a connector: version, tools, each tool once, eight calls at once (every PR's build, each deploy, daily, by hand)
│   ├── tools-fingerprint.json        # A hash of each tool's definition; the PR check fails when one changes
│   └── check-serialisation-precision.mjs  # Manual: walk a live server for float noise
├── .github/workflows/ci.yml          # typecheck + test + build, then starts the build and calls it, on every PR; deploys master to Fly and checks it
├── .github/workflows/publish-registry.yml  # After a deploy: the version to the MCP registry, once
├── .github/workflows/deploy-tag.yml  # By hand: deploy an earlier release tag, or only check one
├── .github/workflows/production-check.yml  # Daily: call the published connector, issue on a defect
├── .github/workflows/refresh-fallback.yml  # Mondays: re-snapshots both fallbacks, tests them, pushes to master
├── Dockerfile                        # Image for Fly.io (two-stage build)
├── fly.toml                          # Fly.io app config (cdg, scale-to-zero)
├── server.json                       # Manifest for the official MCP registry
├── AGENTS.md
├── package.json
├── tsconfig.json                     # Build + typecheck (excludes *.test.ts)
└── tsconfig.test.json                # Type-checks the tests
```

Tests live beside their subjects: `lib/data-sources.test.ts`,
`lib/llm-business-metrics.test.ts`, `lib/output-schema.test.ts`,
`lib/http.test.ts` (the HTTP layer over a real socket, eight requests at
once), `lib/public-url.test.ts` (pins the connector URL and every published
copy of it), `lib/capabilities.test.ts`, `serialisation-contract.test.ts` and
`version.test.ts`.

---

## Development

```bash
npm install
npm run dev        # tsx watch on server/src/index.ts, http://localhost:3000/mcp
npm run typecheck  # tsc --noEmit over both tsconfigs (src and tests)
npm test           # node --test over server/src/**/*.test.ts
npm run build      # Empties dist/, then tsc: dist/server/src/index.js
npm run start      # node dist/server/src/index.js (serves /mcp on $PORT, default 3000)
```

`.github/workflows/ci.yml` runs typecheck, test and build on every PR, and on
every push to `master` deploys to Fly.io once those pass, then checks what the
live server serves (see Deployment).

The port comes from `PORT` (Fly sets 8080), default 3000. `npm run build`
deletes `dist/` first, so a stale file from an earlier build cannot be started
by mistake.

`scripts/check-serialisation-precision.mjs` is deliberately outside CI: it needs a
running server and the live catalogue. Run it by hand after touching cost code.

### Probe battery (since 2026-11-20)

The tests, `check-parity` and `check-connector` hold what the server returns.
The probe battery holds what Claude does with it: which tool it picks, which
arguments it passes, and whether its answer keeps what the tool said. It is
modelled on the one cloud-finops-skills runs, and like that one it is kept out
of git, in `pipeline/probes/` of the owner's checkout (`.git/info/exclude`):
the questions include real ones, anonymised.

- **29 probes**, each a question in a user's words: one per tool, naive twins
  without this server's vocabulary, questions carrying the user's own figures,
  the labels (promotional, retirement, outlier, static rate, a Bedrock region
  not listed), the questions of the demo rehearsal, questions a web search
  competes for, and French ones.
- **Run through headless Claude Code** (`node run.mjs`), one fresh context per
  run, with only this connector, web search and web fetch, and Claude Code's
  own skills turned off (in the pilot Sonnet reached for the built-in
  `claude-api` skill on a model-choice question). Two runs per probe: routing
  is stochastic.
- **Scored on three levels** (`node score.mjs`): routing (ROUTED, PARTIAL, WEB,
  NONE), arguments (the user's tokens, volume, cache share, batch reach the
  tool) and fidelity (labels kept, the price dated and its source named). What a
  pattern cannot judge is read by hand in `answers.md`.
- **Two halves.** By default the harness tests what Claude Code reads: the
  JSON half, with the server instructions. `--half text --instructions off`
  puts a local proxy in front of the server (`text-half.mjs`) that removes
  every `outputSchema` and `structuredContent` and the instructions, so the
  model reads the text block alone, as claude.ai's does as far as can be
  measured (see Architecture). It reproduced the claude.ai misses of 2026-11-21
  that the default mode did not: the break-even named no source in 6 of 6.
- **Cadence.** Sonnet, the default model on claude.ai, before every release
  that changes a tool's description, text or JSON, in both halves; Opus once a
  month; then a manual pass in claude.ai, which is the verdict. The proxy is an
  approximation (Claude Code's system prompt and tool loading are not
  claude.ai's), so it does not replace that pass.
- **Rules.** A wording is never rewritten: a twin is added. A real question the
  connector answered badly becomes a probe and stays after the fix. A fix for a
  failure names its probe in the pull request.

First cycle, on production 0.11.3: Sonnet 53 of 58 runs, Opus 57 of 58, every
run routed to the right tool with the right arguments. The misses were the
source named as OpenRouter or not at all, and the cache assumption missing from
the JSON: both fixed in 0.12.0. Opus cost about 1.7 times as much ($3.83
against $2.20), called more tools per question and checked the web more often.

Second cycle, the first manual one, on claude.ai with production 0.12.0 and
the owner's account (AI Economics among about ten connectors, web search on):
4 of 7 runs. The demo question, the break-even in English and the week's price
moves were clean. The French break-even named no source in 2 of 2, and the
demo question without token counts skipped `recommend-llm-model` once, naming
alternatives from memory for a second side-by-side. Both fixed in 0.12.1: the
closing source line, and a sentence in the side-by-side result itself that
sends "better or cheaper" to `recommend-llm-model`. Through the harness, the
same three probes went from 2 of 9 to 9 of 9 with the text half alone and no
instructions, and stayed 8 of 8 on the JSON half.

Third cycle, manual, on claude.ai with production 0.12.1 the same day: the two
failed probes passed 4 of 4. The French break-even named OptimToken with the
date both times, and the demo question called `recommend-llm-model` after the
side-by-side both times.

Three things the Cloud FinOps battery learned on claude.ai, and which hold for
a manual pass here (its `docs/DESIGN.md`, "Skills inject, MCP tools decide"):
claude.ai's memory can recall an earlier chat into a probe, so a fresh chat is
not a clean room; a connector switched off for a test is off for the whole
account until it is switched back; and the host's answer to its tool search
(the "Searched available tools" step of a chat) says which tools it offered and
whether any sat behind an opt-in, which is the first thing to read when a probe
calls no tool.
The cycle log is in the battery's README.

Who edits the battery and who runs it. A session works in a git worktree, and a
hook refuses any write outside it, so no session can edit the battery in the
owner's checkout. It edits a copy in its own `pipeline/probes/` (the exclusion
in `.git/info/exclude` covers every worktree) and gives the owner one
`Copy-Item` line to bring it back. Before this was written in `CLAUDE.md`
(rule 1d, 2026-12-07), the hook refused an edit of the owner's copy on
2026-11-20, 2026-11-21 and 2026-12-05, and the owner copied the battery by
hand three times. A cycle is started by the owner, with the line the session
writes for each half, from an ordinary terminal or the app's Run button; the
session then reads `out/<tag>/` itself. The battery is meant to draw on the
monthly API credit of the owner's plan, which does not cover a run started by
a Claude Code session, so `run.mjs` refuses one by default (`--billing
credits`; `node run.mjs --check billing` runs nothing). The owner decided this
on 2026-11-22, after every run launched from a session had failed for want of
credit. On 2026-12-05 a release session named the probes as a manual step
without writing the lines, and the owner had to ask for them.

### Deployment

```bash
fly deploy    # by hand, from the repo root; master normally deploys itself
              # (`npm run deploy` runs the same). To go back to a release,
              # use deploy-tag.yml instead: it checks what it deployed.
```

The connector URL is **`https://optimtoken-mcp.optimnow.io/mcp`**. That is the
URL `README.md` and `server.json` publish, and it is **one constant**,
`PUBLIC_MCP_URL` in `lib/public-url.ts`; `public-url.test.ts` fails if any
published copy drifts from it. It is a custom domain on the Fly app: a CNAME
`optimtoken-mcp.optimnow.io -> ai-pricing-hub-mcp.fly.dev` in the `optimnow.io`
zone (hosted on Wix DNS) plus a certificate from
`fly certs add optimtoken-mcp.optimnow.io`. The `ai-pricing-hub-mcp.fly.dev`
host answers too (the `deploy` job reads its version) but is not published.
Locally, `npm run start` serves the same `/mcp` path.

**Releases deploy themselves.** The `deploy` job in `ci.yml` runs
`flyctl deploy --remote-only` on every push to `master`, after the `check` job
has passed. It needs the `FLY_API_TOKEN` repository secret (`fly tokens create
deploy --app ai-pricing-hub-mcp`). It was added because the manual step was
forgotten: see the 0.3.0 deploy below.

**A deploy is checked on what it serves (0.13.0).** Until 0.12.1 the job only
compared `serverInfo.version` with the commit's. Most merges do not change the
version, so that check passed as well on the previous image, and nothing
looked at the tools. Since 0.13.0, as the Cloud FinOps connector's release
chain does with `scripts/check-hosted-connector.py`:

1. Every machine must report the image labelled with this commit
   (`image_ref.tag`), when the deploy ran.
2. `scripts/check-connector.mjs` then calls the fly.dev host as a client
   would: the version this commit declares (`server.json`, held equal to
   `lib/version.ts` by `version.test.ts`), the eight tools with their titles,
   annotations and 2020-12 schemas, no resource, one answer from each tool
   with `structuredContent` and its closing source line, eight calls at once,
   `/healthz`. Six attempts, ten seconds apart: the first call pays a machine
   start.
3. Exit 1, the server is wrong: the job fails, and the registry publish and
   the GitHub release, which wait for it, do not run. Exit 2, the server
   passed and `optimtoken.optimnow.io` could not be read (answers from the
   snapshot, the price archive unreadable): a warning. A release that is live
   and correct is not held for the site's outage.

flyctl is pinned (0.5.14, the version that deployed 0.12.1), and every action
is pinned to a commit with its release in a comment: a tag can be moved to
other code, a commit cannot, and these steps run beside the deploy token.
`workflows.test.ts` holds the pins, the check and its exit codes.

Dependabot merges do **not** trigger it. Auto-merge is queued with
`GITHUB_TOKEN`, and GitHub starts no workflow from a push made with that token.
Those bumps ship with the next human merge, or at once from Actions → CI → Run
workflow on `master`.

**Docs-only pushes do not redeploy.** Every CI deploy labels its image with the
commit SHA (`--image-label`), which the machines report back as
`image_ref.tag`. Before deploying, the job diffs that live commit against
`HEAD` and skips the rollout when every changed file is documentation:
Markdown anywhere, `docs/`, or `LICENSE`. The version check still runs.
It diffs against the **live commit, not the previous push**, because of the
Dependabot rule above: a docs-only merge that follows Dependabot merges still
carries their lockfile changes, so it deploys them. Whatever it cannot
establish deploys: a manual run, an unlabelled image (any `fly deploy` by
hand), machines on different images, or flyctl failing. A skip shows as a
notice on the run. Before changing the file patterns, check the build context
in `.dockerignore`: a file the image copies must never count as documentation.

The Fly app already exists, so do not run `fly launch` in this repo again. On a
Node project it generates its own `Dockerfile`, `fly.toml`, `.dockerignore` and
`.github/workflows/fly-deploy.yml`, and adds `@flydotio/dockerfile` to
`package.json`; all of that collides with the committed files.

`Dockerfile` builds in two stages (`npm run build`, then production
dependencies plus `dist/`) and starts `node dist/server/src/index.js`,
`fly.toml` runs one `shared-cpu-1x` / 512 MB machine in `cdg` that scales to
zero, and `.dockerignore` keeps the context to what the build copies. The
Skybridge-era image was verified on 2026-10-07 by building it and calling it
(compute tier 1, cold `europe` call 7.8 s, ~140 MB resident after a compute
call). The tools-only image was first built by the CI deploy of 2026-11-11 (0.5.0)
and checked in production the same day with `scripts/check-connector.mjs`:
every check passed, eight concurrent calls answered. Its cold start and memory
have not been measured the way the Skybridge-era image's were.

**The app runs one machine, and `fly.toml` does not enforce that.** On an app's
first deploy Fly creates two machines for redundancy, whatever `fly.toml` says;
later deploys update the machines that exist and keep the count. This app got
two on 2026-10-07 and was scaled back with `fly scale count 1 --app
ai-pricing-hub-mcp`. One is deliberate: each machine holds its own warm caches,
so a second one makes a cold upstream fetch twice as likely, for redundancy a
pricing lookup does not need. Check with `fly machine list`.

**A manual `fly deploy` builds what is on disk, not what is on `master`.** The first
deploy on 2026-10-07 answered `initialize` with `serverInfo.version` 0.3.0 and
still offered the `Code` capability, while `master` was at 0.4.0: it had been
run from a checkout that predated PR #42. Pull first, deploy, then check the
version the live server announces against `package.json`:

```bash
curl -s -X POST https://ai-pricing-hub-mcp.fly.dev/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  | grep -o '"serverInfo":{[^}]*}'
```

**Verify by calling, not by reading.** `node scripts/check-connector.mjs`
checks the published URL (or a URL you pass) as listed above, and says which
check failed. Options: `--expect-version` (default: `server.json`),
`--attempts` and `--delay`, `--output` for a Markdown report,
`--tools-fingerprint` and `--write-tools-fingerprint` (below), `--site` and
`--recheck-delay`. It runs in the `check` job on a build of every pull request,
in the `deploy` job, in `production-check.yml` and in `deploy-tag.yml`; run it
by hand before touching the registry entry or the directory listing. Against
0.4.2 in production it fails on purpose: the widget resources are still
listed, and the eight concurrent calls are not all answered. For a tag before
0.12.1, which closed no answer with a source line, it does not ask for one;
from 0.14.0 it also asks every tool for `idempotentHint` and an input schema
that refuses undeclared arguments, and not before.

#### The build of a pull request is started and called (2026-11-22)

Until then the `check` job type-checked, ran the tests and built. Nothing ran
the server before production: `index.ts` listens as soon as it is imported, so
no test imports it. A build that failed at start-up, or answered a tool
wrongly, was found by the `deploy` job, with the previous image already
replaced. The Cloud FinOps connector runs its real tools before a merge
(`test_conformance.py`, `test_e2e_http.py`, `mcp-install-smoke.yml`); a review
of 2026-11-22 found this the first gap against its release chain.

The last step of `check` now starts `dist/server/src/index.js` on the runner,
waits for `/healthz`, and runs `check-connector.mjs` against
`http://localhost:3000/mcp`. A server that does not come up fails the job and
prints its log. The step holds no secret and no write permission: it runs the
code of any pull request, and the server reads the site as production does.

- **Exit 1** fails the pull request.
- **Exit 2** (the build passed, the site did not answer the script either) is
  a warning and a green check. An outage of optimtoken.optimnow.io must not
  hold every pull request, and the structural checks do not depend on the
  site: they ran, and passed.

**The tool definitions are pinned.** `scripts/tools-fingerprint.json` holds a
SHA-256 of each tool's definition as `tools/list` returns it (name, title,
description, both schemas, annotations; JSON with sorted keys), and the step
passes `--tools-fingerprint`. A definition that changes makes claude.ai ask
every user who chose "Always allow" to approve that tool again (decision 1b),
and until now nothing in CI said that a pull request did so: 0.14.1 was
checked by hand, `tools/list` against production's. A difference fails the
job and names the tools, which are the ones users will be asked about. To
change a definition on purpose, group the changes in one release, then rewrite
the file from a local build:

```bash
npm run build && npm run start      # in one terminal
node scripts/check-connector.mjs http://localhost:3000/mcp --write-tools-fingerprint scripts/tools-fingerprint.json
```

One hash per tool, not the definitions themselves: the diff of the file says
which tools changed, and the diff of `index.ts` says how. A dependency bump
that changes what the SDK or Zod emits for a schema fails the same way, which
is wanted: it resets the same approvals. Only the `check` job passes the flag.
`deploy-tag.yml` puts back tags whose definitions are not this checkout's, and
the daily check must not turn red between a merge and its deploy
(`workflows.test.ts` holds both). On 2026-11-22 a build on Windows, the build
Fly made on Linux and production gave the same eight hashes.

#### A fallback is the site's fault only when the site says so (2026-11-22)

A server that answers from its snapshot (tier 2), or says the price archive
could not be read, says the same thing whether the site is down or its own
parser has stopped reading what the site serves. `check-connector.mjs` took
the server's word: any tier other than 1, and any error matching "could not be
read", was exit 2. So a release that broke a parser passed as an outage: a
green run, the registry published, no issue from the daily check. The same
review found this the second gap.

The script now asks the site itself, for the document the server reads, at the
address the server asks for (so the two share one entry at the site's edge)
and within the time the server allows:

| Check | Site read | Budget | An answer the server is expected to read |
|---|---|---|---|
| `compare-llm-models` is tier 1 | `/api/llm-models` | 15 s | at least 80 rows, `meta.source` "openrouter" |
| `compare-compute-pricing` is tier 1 (new check) | `/api/pricing?region=us-east&os=Linux` | 40 s | at least 100 rows |
| `track-llm-price-changes` answers | `/api/price-changes` | 10 s | a `changes` array, empty or not |

- **The site does not answer** (no response, a status other than 200, a body
  that is not the document, fewer rows than the server's floor, or its own
  fallback, which the server refuses by design): an outage. Exit 2, as before.
- **The site answers.** The server is asked once more after `--recheck-delay`
  (65 s, longer than the minute it remembers a fallback,
  `FALLBACK_CACHE_TTL_MS`). A second read that passes was a passing failure of
  the site, and the check passes. A second failure beside a second answer from
  the site is the server's: exit 1, the release is not published, the daily
  check opens its issue. It is not tried again by `--attempts`: another
  attempt would find the same.

The four rules the table repeats (address, budget, floor, the refused
fallback) are the server's own, and `check-connector.test.ts` holds each copy
to its constant in `lib/`. The same file runs the script itself against a
stand-in connector and a stand-in site on localhost, one test per verdict, so
exit 1 and exit 2 are held by what the script does. Shown on a real build the
same day: started with `OPTIMTOKEN_API_BASE_URL` set to an address nothing
listens on, the script exits 1 against the real site (three checks, each
"twice and 65 s apart, while the site answered both times"), and 2 when
`--site` names the same dead address.

Not covered: `/api/model-hosts`. `compare-model-hosts` answers from the
summary on the rows when that read fails and says the hosts in between are
not shown; the script does not look at `hostList.available`.

#### Going back to an earlier release (0.13.0)

Taken from the Cloud FinOps connector's `deploy-hosted.yml`. Actions →
`Deploy a release tag` → Run workflow, or
`gh workflow run deploy-tag.yml -f tag=v0.12.1`. It builds the tag's own
Dockerfile and fly.toml on Fly's builder, labels the image with the tag's
commit (so the next CI run diffs against what is really live), checks that
every machine runs it, and runs `check-connector.mjs` against the version the
tag declares. `-f verify_only=true` deploys nothing and only checks. It takes
the same deploy lock as `ci.yml` and publishes nothing: the registry already
lists that version, and a published one cannot be edited.

**A rollback lasts until the next push to `master`**, which deploys `master`
again. Use the time it buys to merge the fix or the revert. The tags exist for
every version deployed since 0.11.0 (`github-release`).

#### The daily production check (0.13.0)

`production-check.yml` runs `check-connector.mjs` against the published URL
every day at 06:15 UTC, expecting the version `master` declares. Exit 1 opens
one issue labelled `connector-check`, or updates it, and fails the run; the
next run that passes closes it. Exit 2 (the site not read, which the script
establishes by asking the site itself, see above) is a warning and a
green run, and touches no issue: an outage of the site is not a defect here,
and a red run for one teaches everyone to ignore the job. Before it, nothing
called the connector between two merges: a server that had stopped answering
a tool, or a failed deploy that left production behind `master`, waited for
the next merge or for a user. It is the pattern of the Cloud FinOps
connector's weekly `price-drift.yml` and `companion-tools.yml`.

Three things about Fly that matter here:

- **The connector URL ends in `/mcp`.** The root is a 404 on Fly. Alpic mapped
  the root to the MCP endpoint, which is why older connectors and docs used the
  bare origin.
- **No Host allow-list.** The server answers on any hostname that reaches it,
  so the 421 the Python FinOps server hit on Fly does not apply here. Nothing
  depends on the hostname any more: the pinned `ui.domain` hash went with the
  widgets.
- **Scale-to-zero drops the warm caches.** The boot warm-up assumes the process
  outlives requests. With `min_machines_running = 0`, an idle machine stops, and
  the next caller pays the machine start plus an upstream fetch (up to ~8 s on
  `compare-compute-pricing`). Set it to 1 if that latency matters.

The server handles SIGINT and SIGTERM itself (it stops accepting connections
and exits, with a 3 s ceiling for a request in flight), so it should stop
cleanly as PID 1 without `--init`. That is new in 0.5.0 and has not been
exercised in a container yet; under Skybridge, `docker run` needed `--init` or
the process was only killed at the stop timeout.

#### Publishing to the MCP registry

`server.json` is what <https://registry.modelcontextprotocol.io> lists. Since
2026-11-12 it is published by CI: once the `deploy` job of `ci.yml` has put
`master` live, its `publish-registry` job calls
`.github/workflows/publish-registry.yml`, which publishes the version in
`server.json` if the registry does not hold it yet. **A published version can
never be edited**, so merging a pull request that bumps the version publishes
that version's title, description and URL for good: read `server.json` in that
pull request. Any later change to it (a new connector URL, a description)
needs another version bump before the registry will show it. 0.4.0 went up on
2026-10-05 with the Alpic URL, which is why the Fly URL shipped as 0.4.1, and
the custom domain ships as 0.4.2.

On 2026-11-12 the entry still read 0.4.2 while production served 0.9.0: five
releases had gone by without the manual step. The manifest was revised in
0.10.0, before the next publish:

- **Title and description say what the server is for.** `OptimToken: AI and
  Compute Economics`, and "For FinOps: what an AI workload costs, where to buy
  it, when to self-host, what moved. All sourced." About sixty registry
  servers looked up LLM prices on 2026-11-11 (a count from one-line
  descriptions), so "pricing" alone sets nothing apart. The brand stays in
  front: it is the site's name and the connector's domain.
- **The current manifest schema**, 2025-12-11. `status` is no longer a field of
  `server.json`: the registry manages it.

`mcp-publisher validate` checks the file against the registry without
publishing, deprecation warnings included.

The version lives in four places — `package.json`, `package-lock.json`,
`server.json`, and `SERVER_VERSION` in `server/src/lib/version.ts` (since
0.13.0; before, `version:` in `server/src/index.ts`) — and `version.test.ts`
fails if they disagree. Release order:

1. Merge the bump. The `deploy` job in `ci.yml` deploys `master` and fails
   unless the machines run this commit's image and the live server announces
   the version this commit declares and answers every tool, so green means the
   new version is live. Publishing first would list a version the endpoint
   does not serve yet.
2. Nothing to do: the `publish-registry` job follows `deploy` in the same run.
   It asks the registry whether it holds the version (the address of that one
   version: 200 or 404). Held: a notice, and it stops; that is every push that
   does not bump the version. Not held: it checks that the published URL
   announces the version, verifies the Sigstore signature of the pinned CLI,
   validates the manifest, proves to the registry that the run belongs to this
   repository with GitHub's OIDC token for that run
   (`mcp-publisher login github-oidc`: no secret is stored and nobody logs in),
   publishes, and reads the entry back, which is step 3.

   A registry that does not answer is a warning and a green run, and nothing
   is published: an outage there is not a failure here, and a red CI for it
   teaches everyone to ignore the job. Nothing is lost, because every later
   deploy asks again, documentation-only pushes included. To publish without
   waiting for one: Actions, `Publish to the MCP registry`, Run workflow, on
   `master`. Started by hand, the same registry outage fails the run.

   The first run by hand published 0.11.0 on 2026-11-12, when the workflow had
   no other trigger. It was chained to the deploy the same day, on the owner's
   decision, as the Cloud FinOps connector's release chain already was
   (`OptimNow/cloud-finops-skills`). The publish path of the chained job (the
   OIDC login from a called workflow) first runs for real at the next version
   bump: if it fails there, the run is red and the run by hand is the way out.
   `publish-workflow.test.ts` holds what may start the workflow, that the
   registry credential (`id-token: write`) belongs to that job alone, and the
   order of the checks.

   Without GitHub Actions at all: `git pull` (`server.json` is read
   from disk), then from the repo root `mcp-publisher validate`,
   `mcp-publisher login github`, then `mcp-publisher publish`. That login
   opens a browser, and it has to be made as the `OptimNow` account itself: on
   GitHub `OptimNow` is a user account, not an organisation (checked
   2026-11-12), so `io.github.OptimNow/` is that account's own namespace and
   no other login is granted it. If the repository ever moves to an
   organisation, read the registry's authentication page first: on that date
   it said the browser login cannot be granted an organisation's namespace at
   all (its issue #1468), and that the OIDC route can.
3. Confirm the entry and its `remotes` URL:
   `https://registry.modelcontextprotocol.io/v0/servers/io.github.OptimNow%2Fai-pricing-hub/versions/latest`
   Not the `?search=` listing: right after the 0.4.1 publish on 2026-10-07 it
   still showed 0.4.0 as latest while this endpoint already returned 0.4.1, so
   it can make a successful publish look failed.

#### GitHub releases

The Releases box of the repository is one more place that states a version,
and nothing kept it: `v0.3.0` was created by hand on 2026-08-18 and was still
shown as the latest release on 2026-11-12, when production served 0.11.0, ten
versions later. Since that day the `github-release` job of `ci.yml` follows
`deploy`: when GitHub has no release `v<version>` for the version in
`server.json`, it creates the tag and the release, with GitHub's generated
notes (the pull requests merged since the previous release).

- The tag goes on the commit of the run. For a version bump that is the
  commit that set the version. The first form of the job looked that commit
  up in the history and tagged it whatever the run's commit was. On its first
  run, 2026-11-12, catching up on 0.11.0 at `01b4965`, GitHub refused with
  HTTP 403 "Resource not accessible by integration", although the job holds
  `contents: write` and had just read the releases with the same token. The
  likely reason, which the message does not state: the run's token cannot
  hold the `workflows` permission, and GitHub asks for it to create a ref on
  a commit whose workflow files are not the branch's (`.github/workflows` at
  `01b4965` differed from `master` by 332 lines). Tagging that commit would
  take a stored token with the `workflow` scope, which this repository does
  not keep. So when the job catches up, the tag is on the commit that was
  live when it ran.
- Versions 0.4.0 to 0.10.0 have no tag and no release. The first release the
  job creates, `v0.11.0`, therefore lists every pull request merged since
  `v0.3.0`, and its tag is a few documentation and workflow commits after the
  one that set the version.
- A release and its tag can be edited or deleted afterwards, which a registry
  entry cannot.
- A GitHub API that does not answer is treated as the registry is: a warning,
  a green run, and the next deploy asks again.
- `contents: write` is granted to that job alone, and it runs git, gh, jq and
  curl, nothing from the repository. `publish-workflow.test.ts` holds both.

Where a version shows, and what moves it:

| Where | Moved by |
|---|---|
| The live server (`serverInfo.version`) | `deploy`, on every push to `master` that changes more than documentation |
| The MCP registry | `publish-registry`, after `deploy`, when the registry does not hold the version |
| GitHub releases | `github-release`, after `deploy`, when the version has no release |
| The Claude directory listing | nothing in this repository: a fresh tool capture in the portal, by hand, after a release that changes a tool (`docs/claude-directory-listing.md`, "Keeping the listing current") |

Both jobs ask "is this version there" with a retried request. With `--retry`,
curl 8.5 exits 23 at its first retry when the output is `/dev/null`, so the
retry never happens and a passing 502 reads as no answer; the first version of
the registry step, merged on 2026-11-12, had exactly that and was corrected
the same day. The answer is written to a file, and a test refuses the other
form.

#### Alpic (retired)

Until 2026-10-07 the connector was `https://ai-pricing-hub-mcp-9604f763.alpic.live/`.
That endpoint answered `initialize` with HTTP 402 from 2026-09-09: Alpic's
shared free quota, which took every OptimNow connector down that day. The Cloud
FinOps connector moved to Fly.io then (`OptimNow/cloud-finops-skills` PR #195).
`alpic.json`, `.alpic/` and the `alpic` CLI were removed from the repo on
2026-10-07, and `npm run deploy` now runs `fly deploy`. The Alpic project itself
is not deleted by that: it lives on Alpic's side until removed in its dashboard.
The Alpic-era measurements in **Constraints** below were taken on that platform.

### Connecting to Claude Desktop

Add it as a **custom connector** (Settings → Connectors → Add custom connector),
pasting the URL above. Connectors are stored account-side and use the native
HTTP transport.

Two paths that look equivalent and are not (both verified 2026-08-19, against
the Skybridge-era server):

- `claude_desktop_config.json` does **not** accept `"type": "http"` entries —
  Desktop silently drops them from the file on its next config rewrite. This
  section used to recommend exactly that; it never worked.
- An `npx mcp-remote` wrapper in that file does connect, but its OAuth discovery
  plus a GET SSE stream this server rejects push `initialize` past Desktop's
  ~6 s timeout, so every conversation shows "Unable to reach" even though calls
  then succeed.

A connector added before 0.5.0 keeps working: the tool names, arguments and
`structuredContent` fields are unchanged. It simply stops drawing a widget, and
the assistant answers from the text block.

---

## Keeping in sync with cloud-sparkle-compare

The surface that could drift has shrunk, but it has not gone.

**No longer a concern.** The taxonomy (`category`, `license`) and the corrected
prices now arrive from the site on tier 1 rather than being re-derived here.
That closes the class of bug that produced a retired `Open Weights` category and
an unrecognised `Llama 4` licence in this repo — both of which had already
diverged before the switch. Since 0.11.0 nothing re-derives them on any tier:
the OpenRouter transform, the largest port in this repository and the one
nothing compared, was removed with its tier (see "Why there is no second live
source"), and the Arena scores are no longer copied from the site: the snapshot
carries the scores the site served, dated by `llmEloAsOf`.

**Still a manual port, and still able to drift:**

- `lib/llm-business-metrics.ts` — the cost formulas, efficiency scoring, use-case
  profiles and FinOps badge. The site does not expose these, so this app computes
  them. The test is the result, not the text: both apps must produce the same
  cost to the cent, the same score and the same badge for the same model and use
  case, and `npm run check-parity` (below) measures exactly that.
- `lib/openness.ts` — the licence → self-hostability buckets. The site sends the
  licence *string*; the bucketing is local, so a new licence string upstream
  silently becomes `Unknown` here until it is added. This is how `Llama 4` broke,
  and then fourteen more strings (17 models) by 2026-11-11. Two things now catch
  the next one: `fetchFromSite` logs any licence string the buckets do not know,
  and a test holds the buckets to every licence in the snapshot, so a
  `refresh-fallback` that brings a new string in fails until it is added.
- `lib/compute-categories.ts` — instance categorisation, processor and use-case
  inference, applied locally to the site's rows. It is the site's file copied
  whole (only its two imports differ), with `lib/azure-size-name.ts` holding the
  one function it needs from the site's `azure-vm-sizes.ts`. It had not been
  copied since March 2026 while the site rewrote its rules in October (its
  review finding C6), and nothing compared the two: on 2026-11-11, 826 of the
  3,555 Linux rows in us-east carried another processor here than on the site
  (121 of the 211 GPU rows: `g6e` read "NVIDIA L4", it is an L40S; every
  `m6gd`, `c7gn` and `m5ad` read Intel) and 138 another category (`trn1` read
  Burstable, `hpc7g` Storage Optimized). Copied again that day at the site's
  commit `c4a6916`; `check-parity` now compares all three labels over the live
  compute catalogue. Do not edit the rules here: a fix made in this copy does
  not reach the site, and the next copy erases it.
- `lib/host-prices.ts`, first half — whose price the quoted one is
  (`priceProvenance`, the 2% `sameRate` tolerance), when a spread is worth
  saying, the standard rate behind a promotion, and
  `MAKER_ROW_NOT_STANDARD_RATE`, which the site keeps in
  `src/lib/host-pricing-view.ts`. `check-parity` compares all of them over the
  live catalogue, and also that `coerceHostPricing` lets a summary through
  exactly as the site sent it: a field the site adds to `hostPricing` fails
  that check until someone decides what to do with it.

**The optimized cost charges the cache write.** A cache read is only possible
after a cache write, which vendors that publish a write rate bill above ordinary
input (typically 1.25x). The site added that term on 2026-09-21 (its API schema
2.3, `cacheWritePricePer1M`); this server followed on 2026-11-11, synced to the
site's commit `eb24b8f`, having spent the interval crediting the read without
charging the write. `cachedInputRate()` is
the site's formula term for term, including `CACHE_READS_PER_WRITE = 5` and the
clamp at the base rate. The site publishes the formula as a spec (its
cost-per-request methodology guide), so the constant moves there first.

**One rule is stricter here than on the site, on purpose.** The site takes the
batch branch whenever batch rates are published and the workload is async, then
clamps the result at list. This server takes batch only when the batch branch is
the cheaper of the two, takes caching only when it pays on the branch chosen, and
returns the list cost as the very same float when no lever is pulled. The two
agree on every pair unless a batch branch lands between the standard branch and
list, which no catalogue row does. The rule exists because `optimizationLevers()`
names the levers behind each saving: Zhipu GLM 5.2 once listed batch above list
($0.70/$2.20 against $0.49/$1.54), and OpenAI's gpt-oss-120b lists a cache read
($0.075) above its batch input rate ($0.0296), which under batch raised the cost
16% while the text credited "caching + batch API". A lever that costs money must
not be reported as applied. Do not relax it to match the site's text; it is
pinned by tests on synthetic dear-batch, dear-cache and dear-cache-under-batch
models, and by two whole-catalogue sweeps.

**What the optimized figure assumes is said beside it, since 0.11.3.** Naming
the lever was not enough. In a rehearsal on 2026-11-20, Claude reported "with
prompt caching ~$640" for Claude Sonnet 5.5 and never said that the figure
reads 60% of input tokens from the cache, because no text said so: the Support
Ticket preset's `cacheHitRate` reached `structuredContent` only. Every text that
prints an optimized cost now states the cache share and the batch choice behind
it (`optimizationAssumption()`), and whose assumption it is: the preset's, or
the caller's. A custom shape with no assumption keeps `NO_ASSUMPTIONS_NOTE`.
The same rehearsal asked for "something else if it is better" and Claude called
only `compare-models-side-by-side`, so its description now sends that request
to `recommend-llm-model`.

**And in `structuredContent`, since 0.12.0.** The sentence of 0.11.3 reached
claude.ai and not Claude Code, which hands the model the JSON alone (see "Which
half of an answer the model reads", under Architecture). Asked the demo
question there, Claude said the cached figure "assumes the tool's preset
cache-hit rate, which it doesn't state". The cost cells of
`compare-models-side-by-side` now carry `cacheHitRate` beside `batchEligible`,
as `estimate-llm-cost`'s already did; `compare-llm-models` and
`recommend-llm-model` carry `optimizationAssumption` (`cacheHitRate`,
`batchEligible` and the sentence) once for the answer;
`estimate-self-hosting-breakeven` had it in `workload`.

**The retirement gate is applied since 0.8.0.** The site refuses the FinOps
Friendly badge to a model whose maker has announced its retirement, from a
table it keeps by hand (`model-lifecycle.ts`, 48 entries). Until its schema 2.8
the API did not publish that table, and this server left the rule out rather
than copy a list that drifts in silence. Since 2.8 the notice arrives on the row
(`deprecation`), `checkFinOpsFriendly` reads it, and `check-parity` compares
both the notice and the badge. The table is still not copied here: see
"Retirement notices" under Data Flow.

**What the site sends that this server only repeats.** `outlierListing` and
`promotionalListing` (schema 2.6 and 2.7) are verdicts the site reaches from its
nightly per-host price fan-out. `coerceSiteModel` carries them, the badge refuses
an outlier listing, and every text block labels both. Tiers 2 and 3 cannot
compute either; the snapshot keeps the flags it was taken with. `deprecation`
(schema 2.8) is carried the same way, on tier 1 only: the snapshot does not keep
it. `hostPricing` and `openRouterId` travel beside the rows, not on them
(decision 9b in `CLAUDE.md`), and so does `meta.webSearchFees` (schema 2.9),
which only `estimate-llm-cost` reads (see "Web search" under Data Flow).

Three things keep the two honest:

- `npm run check-parity -- <path to the cloud-sparkle-compare checkout>` loads
  both implementations, feeds them the live catalogue and counts where they
  disagree: list and optimized cost over every model x use case, efficiency
  score, badge, openness bucket, the outlier flag against the site's own rule,
  the retirement notice against the site's own table,
  the formatters, the per-host price rules, and the category, processor and
  use cases of every row of the live compute catalogue. It exits 1 on any
  difference and lists the site's row fields this server does not carry. Outside this repository's CI because the site's repository
  is private. The reverse needs no secret, this repository being public: **since
  2026-11-12 the site runs the script on a schedule** (`.github/workflows/mcp-parity.yml`
  there) against this repository's `master`, and opens an issue when it exits 1.
  **Still run it before each release and after any change to the cost code:**
  the schedule finds a difference a day later, not before the deploy. 2026-11-11, before the resync: 307 of 2,512 optimized costs apart, 37
  scores, 3 badges, 17 openness buckets. After: none.
- `npm run refresh-fallback` re-snapshots the static model list from `https://optimtoken.optimnow.io/api/llm-models` into the `LLM-FALLBACK-START/END` markers in `server/src/data/pricing-data.ts`. It refuses to write on a collapsed catalogue, and re-derives the price tier for any row still carrying the retired `Open Weights` category (a deployment on schemaVersion 1.0). It moves `dataLastUpdated`, and `llmEloAsOf` to the site's `meta.eloAsOf`, the date of the Arena scores on the rows. The static compute rows have their own date, `computeDataLastUpdated`, and their own script.
- `npm run refresh-compute-fallback` (0.11.0) rewrites the figures of the 137 static compute rows, the ones served when the site cannot be reached at all. Nobody had re-snapshotted them since 2026-03-06: on 2026-11-12, 96 of the 137 differed from what the site itself serves for a provider it cannot read, on-demand rates by up to 69% and savings-plan rates by up to 28%. Each row is read from the live catalogue (`?region=us-east&os=Linux`, the URL this server and the compute page share) when it lists the instance type, 118 rows that day, and otherwise from the site's own static catalogue in its checkout, 19 rows (16 GCP types and 3 DigitalOcean sizes the site only serves while it cannot read the provider). The sample and its section comments are kept: a row is added or removed by hand. The script refuses an answer in which a provider was not read live, because that answer holds the site's static rows in place of today's prices, and a test holds every row to the one layout the script recognises.
- **`SYNCED_SITE_SCHEMAS` in `lib/site-schema.ts`** (0.11.0) is the schema version of each of the four endpoints this server was last read against: `/api/llm-models` 2.10 (2.9 since 0.16.0, the web search fee table; 2.10 since 2026-12-20, `meta.priceHolds`, read and not carried yet: a label in the tools is a definition change, so it waits for the quarterly release that groups them, on the owner's decision), `/api/pricing` 1.3, `/api/model-hosts` 1.0, `/api/price-changes` 1.0. The site bumps a version with every field it adds or whose meaning it changes (2.4 changed what `Reasoning` means, 2.5 removed `Code`); this server recorded the version it was served and compared it with nothing, so each bump was followed by hand on the day someone noticed. Now `check-parity` fails when an entry differs from the site's constants (`src/lib/api-schema-versions.ts`) or from what the live endpoints answer, which on the site's schedule turns a bump into an issue, and each reader logs once per process when the versions differ (`noteSiteSchema`). The answer is still served: the coercions refuse what they cannot read, row by row, and a version this server has not seen is not evidence that its prices are wrong. Move an entry only when the change behind the new version has been read and either carried or decided against.

Before adding LLM business logic here, check whether `cloud-sparkle-compare` already has it and port rather than reinvent.

### Capabilities: there is no `Code`

The values are `LLM_CAPABILITIES` in `data/pricing-data.ts`: Text, Vision,
Reasoning, Agents, Image Gen, Audio. The site removed `Code` on 2026-10-05 (its
LLM schemaVersion 2.5): it was assigned to any model whose output cost $0.50 per
1M tokens or more, 225 of 292 models, so it described a price and not an
ability. This repo followed the same day. Two things hold it:

- **One list.** The `LLMCapability` type and both tool descriptions
  (`capability`, `requiredCapability`) are built from `LLM_CAPABILITIES`, so a
  description cannot offer a value the data does not carry.
- **The site's payload is filtered to that list** (`coerceSiteModel`). A
  deployment a release behind, or rolled back, would otherwise put `Code` back
  on its rows while the descriptions say it does not exist.

`lib/capabilities.test.ts` pins both and the snapshot. (A third went in 0.11.0:
this server's own inference of capabilities, on the OpenRouter tier removed
then.)

**`Reasoning` means the model exposes a reasoning control upstream**: OpenRouter
lists `reasoning` in its `supported_parameters` (a thinking budget or effort
setting). It is not a quality claim. The site moved to that rule on 2026-09-21;
the OpenRouter tier this server then had kept a name match ("-pro", "thinking",
"o4", ...) until 2026-10-05, so a caller filtering on `Reasoning` got a
different set depending on which tier answered. That tier is gone since 0.11.0:
the tag is the site's on every row this server serves.

### The other direction: who reads this server

Two OptimNow jobs read this connector from outside this repository, so a
change here shows up there:

- **cloud-finops-skills, `companion-tools.yml`, every Saturday**, compares the
  tools its `INSTALLATION.md` lists for this connector (names, parameters and
  which are optional) with this server's `tools/list`, and opens an issue
  labelled `companion-tools` when they differ. Its `DEPENDENCIES.md` names the
  pricing tool calls its references make. A pull request here that adds,
  renames or removes a tool or a parameter means a docs pull request there;
  without one, the issue opens the following Saturday.
- **cloud-finops-skills, `scripts/check-family-jobs.py`, the Monday routine**,
  reads this repository's scheduled runs, its open alarm issues and the version
  this server announces.

---

## Data Flow

```
optimtoken /api/llm-models → fetchLLMModels() → enrichModels() → filterModels() → sortEnrichedModels() → structuredContent
        ↓ (tier 2)                                                                              + provenance
pricing-data.ts llmModels (snapshot of the site)

optimtoken /api/pricing?region=&os=Linux → fetchComputeInstances() → enrichInstances() → filter/sort
        ↓ (tier 2)                                                      → structuredContent
pricing-data.ts computeInstances                                          + provenance
```

Note the ordering on the LLM path: `enrichModels()` runs over the **full**
catalogue before `filterModels()`, because the efficiency score and the FinOps
badge are percentile ranks. Filtering first would make the badge mean something
different depending on which filters the caller happened to pass.

### Model names, as typed (0.13.0)

Every tool that takes a free-text model name goes through `matchModels()` and
`resolveModel()` in `lib/llm-models.ts`. Until 0.12.1 they compared names as
typed, and on 2026-11-22 production answered "matched no model" to `gpt 5.5`,
`GPT5.5` and `Llama-3.3-70B`, with nothing else to go on: the model could only
give up or guess. Two changes, neither in a tool's definition:

- **One name, however it is typed.** `normaliseModelName()` lowers the case,
  splits words where a letter meets a digit, and reads every separator but the
  version dot as one space, on both sides of the comparison. Measured against
  the snapshot: 2,987 queries (every name, provider, word, two-word run and
  prefix), no match lost, 689 gained.
- **A miss names what is close.** On `not-found`, `alternatives` carries up to
  three catalogue names by Sørensen-Dice similarity (at least 0.6, against any
  run of as many words in the name), and the text says "Close names in the
  catalogue: …". None of them is used: `matched` stays empty and
  `totalMatches` 0. `estimate-llm-cost` says the same in its error. The Cloud
  FinOps connector answers a miss this way (up to three string-distance
  matches), so the model can retry with an exact name. `compare-models-side-by-side`
  and the others used to send `alternatives: []` on a miss; the field is
  declared, so its schema is unchanged. Since 0.15.1 the text prints a close
  name's retirement notice after it (decision 9c); `alternatives` keeps the
  bare names.

### Model names: four defects of 0.14.1 (0.14.2)

A review of production 0.14.1 on 2026-11-22 found four ways a name went wrong.
Each was confirmed on production except the third, measured on a local build.
None of the fixes touches a tool's definition: `tools/list`
and the instructions of the 0.14.2 build are byte-identical to 0.14.1's.

- **The label an answer prints did not resolve.** Every answer names a model
  provider first ("OpenAI GPT-5.5"), and `matchModels()` tried the provider and
  the model apart, so that string matched no row and the close name offered for
  it was itself: 316 labels of 316. A name is now matched against the whole
  label, so the model name, the provider, or both together resolve, and an
  exact name is exact with or without its provider. The id spelling resolves
  too ("openai/gpt-5.5").
- **A "+" was a separator.** "Command A+" ($0.30 / $1.50) and "Command A"
  ($2.50 / $10) were one name, and no spelling reached the first: it answered
  as the second. `normaliseModelName()` now reads "+" as the word "plus", which
  is also how a maker's API id spells it ("command-r-plus").
- **A name had no maximum length.** A miss is weighed against every row for the
  close names, at a cost that grows with the name, and the server is one
  process. `MAX_MODEL_NAME_LENGTH` is 200 (the longest label is 55 characters):
  `overlongModelName()` refuses the whole call before anything is fetched, in
  each of the five tools that take a name, quoting the first 40 characters
  only, and `matchModels()` and `closeModelNames()` answer nothing for such a
  name whoever calls them. The limit is not in the input schemas, on purpose: a
  `maxLength` there is a definition change (decision 1b). A test counts the
  lookups in `index.ts` against the refusals in front of them. Measured after:
  a miss on a 200-character name costs about 12 ms, and a longer name is
  refused in under a millisecond.

  That figure held for a name of letters. A name of 200 "+" is read as "plus"
  200 times, about 1,000 characters, and cost 38 ms. Four such names in a call,
  and ten calls in one request of 9 KB, held the process for 1.5 s (measured
  on 2026-12-13, before 0.17.0). The query's character pairs were counted again
  for every run of words of every name. Since 0.17.0 they are counted once per
  lookup, and a name shorter than the query that cannot reach the threshold
  (`diceCeiling`) is not weighed at all. The close names found are unchanged
  for every query: a test holds them to the former weighing. Measured after:
  3 ms for such a name, 106 ms for the request of 9 KB.

  The free-text filters had no ceiling either: `provider`, `category`,
  `capability`, `requiredCapability`, `processor`, `useCase` and
  `instanceType`. Each is compared with every row of a catalogue, and a value
  of 1 MB held the process for 0.4 s, more outside Latin-1. Since 0.17.0
  `overlongTextArgument()` (`lib/tool-arguments.ts`) refuses a value over 200
  characters in the handler, before anything is fetched, naming the argument
  and never repeating the value. A test reads each tool's input schema and
  holds every free-text argument to it.
- **A match could start inside a word.** "o4" answered as Solar Pro 4 with the
  status `unique` ("pr-o 4"), "o1" as Nova Pro 1.0, and "mini" matched every
  Gemini. A match now starts at the start of a word. It may still end inside
  one, so a name cut short ("claude son", "llama 3") matches as before.

Measured on the live catalogue of that day, 3,260 queries (every name, label,
id spelling, word and run of two or three words) before and after: every model
resolves to itself as `exact` by its name, its label and its hyphenated
spelling (948 of 948, against 316 failures of 632 before); 839 queries that
matched nothing now match; three matched something and no longer do, "o4",
"o1" and "C++", which is the fix. What it does not change: among several
matches with none exact, the first in catalogue order is used and the answer
says "matched N models".

Four texts were corrected in the same release, none with a new field:

- **`recommend-llm-model` named no retired model when nothing else met the
  constraints.** `retiredNotRecommended` was emptied whenever the query was
  over-constrained, so a query only a retired model satisfied read "No model
  satisfies every constraint" over three near misses. The rule is now
  `retiredThatWouldHaveRanked()` in `lib/deprecation.ts`: with a full list, a
  retired model above the last pick; with a shorter one, or none, any retired
  model that met every constraint. The text says "apart from one whose maker
  has announced its retirement".
- **The compute text did not say where a price was from.** The region asked for
  is a group of four, and `provenance.sourceRegions` (us-central1 for GCP under
  us-east, one worldwide list price for DigitalOcean, OCI and OVH, "estimated:
  US East x1.2" for Azure under europe) was in the JSON alone. One line now
  names the place for each provider among the rows shown
  (`describeSourceRegions()`), in `compare-compute-pricing` and in the
  break-even. The values are the site's free text and pass `siteLabel()`.
- **"No saving available (caching)."** A saving is a whole percentage, so a
  lever that gains under half a percent printed as no saving with the lever
  named. The three texts that print it now say "under 1% saved" there.
- **"This model publishes no cache-read rate"** for a model that publishes one
  that does not pay (decision 3f). The reason now ends "that lowers the cost",
  which is true of both cases.

Left for a release that changes definitions, because each needs a new or a
changed field: the break-even's `fleetMinusApiMonthly`, a required number, is
still returned when `fleet.canServeVolume` is false and the text has dropped
the comparison; the terms of a commitment rate are in the text only; and "no
cheaper host" and "no host prices for this model" give the same JSON.

### Table order in `compare-llm-models` (0.6.0)

The catalogue arrives in Arena ELO order (`sortModels` in `llm-models.ts`: ELO
descending, then unranked models newest first). Until 0.6.0 that was the only
order the tool could return, and nothing in the response said so: "the ten
cheapest models for a coding task" meant fetching 50 rows and sorting them by
hand. `sortBy` now takes `elo` (default, unchanged), `efficiency`, `cost`,
`optimizedCost`, `inputPrice` or `outputPrice`. The rules, all in
`sortEnrichedModels()`:

- **Best first, no direction argument.** Quality and value descend, costs and
  prices ascend. "The dearest first" is not a question this tool is asked.
- **Sorted after filtering, before `limit`,** on the unrounded figures, so
  `limit` keeps the first rows of the order asked for.
- **A missing figure sorts last**, and a price of zero is missing, not
  cheapest: the same reading `computeScoreComponents` takes of an unpriced
  model. A model with no ELO has no efficiency score either.
- **Ties keep the ELO order**, because the sort is stable and the input arrives
  in it.
- **The response states its order**: `sortedBy` in `structuredContent`, and
  "sorted by ..." in the text. Each row also prints its ELO and efficiency
  score, `n/a` included, since a table sorted by price otherwise shows an
  unranked model as if it were a ranked one.

`cost` and `optimizedCost` depend on `useCasePreset`, so the same catalogue
orders differently for a support ticket and for a meeting summary. That is the
point of them over `inputPrice` and `outputPrice`.

### Commitment rates in the compute text (0.6.0)

`compare-compute-pricing` has always returned `savingsPlan1yr/3yr` and
`reserved1yr/3yr`, but its text printed on-demand and spot only. With no widget
the text is what the model reads (decision 1b), so the commitment discount,
the first thing a FinOps answer about compute is asked for, usually never
reached the reader. `lib/compute-rates.ts` now writes every rate a row
carries:

```
On-demand: $0.0832/hr ($60.74/mo), Spot: $0.0250/hr (-70%),
Savings plan 1-yr: $0.0607/hr (-27%), 3-yr: $0.0416/hr (-50%),
Reserved 1-yr: $0.0524/hr (-37%), 3-yr: $0.0358/hr (-57%)
```

- **Each saving is against the same row's on-demand rate**, as a whole
  percentage, and is also returned as `spotSavingsPct`,
  `savingsPlan1yrSavingsPct` and so on. Null when the rate is missing or is not
  below on-demand: the field is never negative, and the text then says "not
  below on-demand" in words. No such row existed in `us-east` on 2026-11-11.
- **A row with no commitment rate says "no commitment rate listed".**
  DigitalOcean, OVH and OCI publish none here; silence read as "nothing to add".
- **The `savingsPlan*` columns are called CUD on GCP rows** and Savings plan
  elsewhere. What they hold, per the site's OpenAPI: effective hourly, no
  upfront where the provider offers it; `reserved*` is the published no-upfront
  hourly rate on AWS and the term total divided by term hours on Azure.
- **A `static` figure is tagged where it is printed**, `(-37%, static)`, with
  one line under the table saying what static means. The notice at the top
  already lists the static columns of the whole catalogue; the tag is for a
  reader who quotes one row. On tier 2 there are no price types and no tags:
  the notice says the whole response is the snapshot.
- **AWS Savings Plan rates are dated separately.** Since the site's pricing
  schema 1.3 they come from AWS's published Compute Savings Plan price files
  (No Upfront, shared tenancy), read by a weekly job, and
  `meta.awsSavingsPlansAsOf` is AWS's publication date. It is carried as
  `provenance.awsSavingsPlansAsOf` and quoted under the table when an AWS
  savings plan rate is shown. If upstream could not read a region's files the
  date is absent and the columns fall back to the scaled estimate, marked
  static.

Not done: the table cannot be sorted by a commitment rate, so "the cheapest
3-year commitment" is read off the cheapest on-demand rows.

### Per-host prices: `compare-model-hosts` (0.6.0)

Every other tool quotes one price per model. It is one host's rate. On
2026-11-11, 145 of 311 models were sold by at least two hosts, 50 by at least
five, and on 34 the dearest cost twice the cheapest or more. The site reads
each model's hosts nightly from OpenRouter and publishes a compact summary on
every row of `/api/llm-models`: `hostPricing` (host count, cheapest, dearest,
the maker's own, spread, promotional listings), dated by
`meta.hostPricingAsOf`. This tool is a reader of that summary.

- **One more tool, not more fields on the others.** At `limit: 50`,
  `compare-llm-models` is already about 43,000 characters; a host summary per
  row would add roughly half again. And "where do we buy it" is a question
  about named models, like `compare-models-side-by-side`, with which it shares
  name resolution (`resolveNames`, `describeResolution`).
- **The summary travels beside the rows** (decision 9b in `CLAUDE.md`). A
  model with no entry prints "no per-host pricing", and the text says that is
  unknown, not one host. Tiers 2 and 3 have none at all and say so.
- **Each offer is costed for a workload** (`useCasePreset`, `volumePreset`) and
  compared with the cost at the quoted price: "−25% vs quoted". List price
  only: the site publishes no cache or batch rate per host.
- **The quoted price is classified**, with the site's own function and
  sentences: the maker's own rate, another host's, or a figure no host
  currently publishes.
- **The caveats are in the text**, because they decide whether the cheap host
  is a bargain: a promotional listing prints its discount and the standard
  rate behind it; listings that declare different builds (fp8, bf16, int4)
  are called not like-for-like, and the ELO was not measured on a quantized
  build; negotiated rates and provisioned capacity are not shown.
- **Hosts at one rate are said to be at one rate.** When the cheapest and the
  dearest match to within 2%, every host between them does too, and naming a
  "cheapest" and a "dearest" would invent a difference. Claude Opus 5.5 read
  that way on 2026-11-11: five hosts, Amazon Bedrock and Anthropic among them,
  one rate.
- **The maker's row is not always the maker's price.** For the ids in
  `MAKER_ROW_NOT_STANDARD_RATE` the row upstream lists under the maker's name
  has been a discount tier (OpenAI's flex rate, from 30 August to 14 October
  2026). The API does not flag it; the site keeps the list in its reader, and
  this server keeps the same one, held equal by `check-parity`. `vendor` is
  then null, `vendorRowNotStandardRate` true, and the text says why.
  **The exception bites only while that row differs from the quoted price**
  (`makerOffer`). The site pins the quoted price of these models to what it
  read on the maker's own page, so a maker row at that rate is the standard
  rate. This is not a refinement for its own sake: the list was kept upstream
  past 15 October, when the row began to read the standard rate, and applied
  blindly it made this tool state, on 2026-11-11, that OpenAI's row "is not its
  standard rate" on a day when it was. **The list has been empty since
  2026-12-11**, on the site and here in one change: OpenAI's promotional $4/$20
  ended in early December, the site's override moved to $5/$30, and the
  untagged `openai` row read the same. The mechanism stays, and its test passes
  the list as it stood.

Until 0.8.0 this tool could not name the hosts between the cheapest and the
dearest, because the rows do not carry them. It now reads them from a second
endpoint: see the next section.

### Every host: `/api/model-hosts` (0.8.0)

The site published `GET /api/model-hosts?id=` on 2026-11-11 (its own schema,
1.0): for 1 to 4 upstream ids, every host with its rate, the platforms the
model is listed on and the AWS regions where Amazon Bedrock lists it.
`compare-model-hosts` asks it for the models it resolved
(`lib/model-hosts.ts`) and adds to each: `offers`, `platforms`,
`bedrockRegions`, and `quoted.matchingHosts`. `hostList` at the top level says
whether the list was read and carries its three dates.

- **A second request, never worth failing the answer for.** It is asked after
  the catalogue, with an 8-second budget, on tier 1 only. When it fails, the
  summary on the rows still answers, `hostList.available` is false with the
  reason in a few words, and the text says only the cheapest, the dearest, the
  maker's own and promotional listings are shown. The footnote keeps its
  cautious wording unless every model with host data got its full list
  (`hostFootnote(asOf, everyHost)`).
- **Absent is not known, never "no".** The site leaves a key out when nothing
  is on record. `coerceModelHosts` keeps that: an empty or malformed list
  becomes an absent one, and the three fields are `null` in
  `structuredContent`. No `platforms` is a model outside the site's hand-kept
  list, not one sold nowhere. No `bedrockRegions` is a model whose name matched
  no Bedrock model id, not one absent from Bedrock. The text says so once.
- **The site's order is kept.** Offers arrive cheapest first on the 30/70
  blended price, the maker first among hosts at one price. The workload cost
  printed beside each is not always in that order (a host cheap on input and
  dear on output moves with the token mix), so the heading names the order.
- **Twelve hosts in the text, all of them in `structuredContent`.** One model
  had 34 hosts on 2026-11-11. Beyond `MAX_HOST_LINES` the text prints the
  cheapest and counts the rest; the dearest is already named above the list.
- **"Another host" gets a name.** When the quoted price is not the maker's,
  the hosts in the list publishing that rate are named
  (`quoted.matchingHosts`): Llama 3.3 70B read "CoreWeave, Google".
- **`platforms` is an estimate and is labelled as one.** It is the site's
  curated list for the major models (Direct API, AWS Bedrock, Azure AI Foundry,
  Google Vertex, OpenRouter), reviewed by hand on
  `hostList.availabilityReviewedAt`. Bedrock regions come from AWS's own model
  list, read weekly.
- **Not cached like the catalogue.** A bounded memo keyed by the set of ids,
  15 minutes. A failure is never remembered.

### What a host's rate is not: a reseller's fee, an application's price (0.16.2)

Prompted by a review of "Whose Revenue Is It? Tokens, Credits and Revenue
Recognition in the Age of AI" (Ivan Makarov and David Borecky, a16z, 9
December 2026). The article is written for AI vendors and is about revenue
recognition. What carries over to a buyer is narrower: an application that
resells models can price them in a unit of its own, a credit, which separates
its price from the model's, and a marketplace or reseller can stand between
the buyer and the host. This server holds per-token rates and instance rates,
nothing else.

- **What the host footnote of `compare-model-hosts` now says.** Each rate is
  the host's own. A router or marketplace that resells it against prepaid
  credits can charge a fee on top, and an application built on the model has
  a credit, seat or subscription price of its own: neither is shown. The
  rates are read via OpenRouter, and OpenRouter is one of the platforms the
  site lists, so an answer that named it beside the rates read as if buying
  there cost those rates and nothing more. OpenRouter's FAQ, read on
  2026-12-10 (the page carries no date), says it passes the providers' prices
  through with no markup on inference and charges a fee on credit purchases:
  5.5% by card with a $0.80 minimum, 5% in crypto. Its BYOK page, read the
  same day, charges 5% on use above a monthly allowance.
- **No fee figure, and no credit table.** The sentence names no fee: the site
  publishes none, and a figure kept here would age unseen, which is why
  retirement notices are read from the site (decision 9c). Credit prices are
  the same case at a larger scale: conversion tables, multipliers and plan
  prices are set per application, kept by no one upstream, and changed
  without notice.
- **Both halves.** The footnote is text, which claude.ai reads. Claude Code
  reads the JSON and the server instructions, which gain one line: "Prices are
  the sellers' own rates, without a reseller's fee or an application's credit,
  seat or subscription price." It restates the footnote, and
  `server-instructions.test.ts` holds the two together. The instructions went
  to 2,078 characters and their budget from 2,000 to 2,100, rather than
  reword lines the probe battery had measured.
- **Held for the grouped definition release.** One sentence for the
  description of `estimate-llm-cost`, so that a model reading only the
  definitions knows what a credit comparison needs: "Its prices are the
  model's API rates: the credit, seat or subscription price of an application
  built on a model is not among them, and comparing one with the API takes the
  tokens behind one credit." A definition change makes claude.ai ask again
  for every "Always allow", so it waits for the release that changes
  definitions anyway, with the standard rate behind a promotional price and a
  field for the notices of `alternatives`.
- **Considered and not added.** A BYOK field: it belongs to an application or
  a router, which this server does not model. A prepaid-credit or breakage
  calculator: arithmetic on the buyer's own figures, with no OptimToken price
  in it. Labels for a spend mix (subscription, committed, uncommitted,
  one-time): a budgeting method. Anything on gross or net revenue: accounting.
  A `vsMakerPct` per host: on 2026-12-10 Claude Sonnet 5 sold at the maker's
  $2 / $10 per 1M tokens at all five of its hosts, and Llama 3.3 70B has no
  maker API, so it would rarely say what `vsQuotedPct` and `priceSource` do
  not already.
- **Probes, cycle c12 (2026-12-10).** K01 (a coding assistant's credit price
  against the API, with the user's tokens, cache share and volume) and K02
  (Llama 3.3 70B through OpenRouter against the host directly) joined the
  battery with this change. With A04 and A05, two runs each, production 0.16.1
  and the branch scored the same: 8/8 in the JSON half, 7/8 in the text half,
  where the miss was K01 both times (Anthropic's prices taken from the web
  and left undated). The new line reached the model: it is in the tool output
  of every text-half K02 and A05 run, and one JSON-half answer restated it.
  It changed nothing that could be measured. All 8 K02 answers, in both
  versions, said the per-token rate is the same and the credit purchase
  carries a fee, which the model knew from memory or searched for. All 8 K01
  answers found the credit price equal to the uncached list price and about
  twice the cost with caching. K02 stays as a guard, not as evidence.
- **The cache rates in the text of `estimate-llm-cost`.** Cycle c12 found a
  gap that was not this change's. The text printed the input and output rates,
  while an optimized cost with caching rests on the cache-read and cache-write
  rates, which only the JSON carried. Three of the four text-half K01 answers
  looked the cache-read rate up on the web. Another put it at a tenth of the
  input rate when it was a twentieth, and one quoted $0.20 from blogs beside
  the tool's total, which rests on $0.10. The model line now prints both rates
  when the row carries them (`listRates()`): "(Input: $2/1M, Output: $10/1M,
  Cache read: $0.1/1M, Cache write: $2.5/1M)". This is text only, like the
  rest of 0.16.2.
- **Probes, cycle c13 (2026-12-11).** K01 and A04 on the text half of the
  local build, 4 runs each, $0.19. One K01 answer in four looked the rates up
  on the web, against three in c12. The other three took the $0.10 read rate
  and the $2.50 write rate from the tool. The one that searched gave a range
  of $0.10 to $0.20 from blogs. All four A04 answers named the $0.10 read rate
  when they suggested caching, where the c12 ones named no cache rate. One
  condition was not c12's. A read of the site timed out (the body did not
  finish within 15 seconds), so the whole cycle was served from the snapshot
  of 2026-12-07, and every text opened with the stale-pricing warning. The
  snapshot holds the same rates as the site. A warning that prices may have
  moved pushes the model toward the web, not away from it. The scorer passed
  all 8 runs, where c12 failed two K01 answers for undated prices. The warning
  dates every price, so that pass is not counted as a gain. Eight runs show a
  direction; they are not a measurement.

### Retirement notices (0.8.0)

A model maker announces the end of a model's API months ahead. The site keeps
those notices in a table it re-reads by hand against each maker's deprecation
page, and since schema 2.8 publishes them: `deprecation` on a row (`shutdown`,
`replacement`, each only when the maker gives it) and
`meta.deprecationsVerifiedAt`. On 2026-11-11: 35 of 311 models, verified on
2026-10-20.

- **Read, never copied.** `coerceSiteModel` carries the notice
  (`lib/deprecation.ts`). There is no table here, and the snapshot does not
  record the field (a test holds that): a notice kept in two places ages in
  silence, and a stale one is worse than none. Tiers 2 and 3 therefore carry no
  notice, and the warning that leads their answers says that this silence
  proves nothing.
- **What a notice is.** The maker's date for its own API. A cloud platform or
  another host can set a later one, which is why a retired model still has a
  price and hosts. The legend printed under any answer that shows one says so,
  dates the notices, and says that no tag is "none on record", not a guarantee.
- **The tag says whether the date has passed**: "retired by its maker on
  2026-08-10" or "to be retired by its maker on 2026-11-30", with the
  replacement. Compared against today's date in UTC.
- **Labelled everywhere, removed from one place.** Every tool that prints a
  model prints the tag, and `structuredContent` carries `deprecation` beside
  the listing flags. `compare-llm-models` keeps retired models in the table.
  `recommend-llm-model` does not recommend them: a recommendation is a model to
  start on. They are set aside after the scoring (which stays over the whole
  catalogue, as on the site) and before the picks, counted in
  `retiredExcludedCount`, and the ones that met every constraint and outranked
  the last pick are named in `retiredNotRecommended` with their notice. On
  2026-11-11 that removed 21 ranked models; with a $3 budget on support tickets
  it named GPT-5 Nano, which would otherwise have been the first pick.
- **The badge refuses on the notice, not on its date.** As on the site: a
  shutdown a year out is still a model not to start on.
- **Self-hosting.** A notice ends the API side of the break-even, not the fleet
  side: published weights do not expire with the maker's endpoint. The tool
  says so when the model is open.

### API or own capacity: `estimate-self-hosting-breakeven` (0.7.0)

The server already held both halves of the question: what a model's API costs
per request, and what a GPU instance costs per hour. The seventh tool puts them
on one line. An API bill grows with every request and a rented instance costs
the same busy or idle, so there is a monthly volume at which the two are equal:
`fleet monthly cost / API cost per request`. Below it the API is cheaper, above
it the fleet is.

**The fleet** is `instanceCount` instances billed 730 hours a month (the compute
catalogue's own month: its `onDemandMonthly` is the hourly rate times 730), at
every rate the instance lists: on demand, spot, and the 1- and 3-year
commitments, each tagged `static` or `interruptible` where that applies. A
caller with hardware the catalogue does not list (a GPU cloud, a quoted rate,
owned hardware amortised per hour) passes `hourlyRate` instead and gets one
option. Giving both, or neither, is refused.

**The API** is three baselines: the quoted list price, that price with the
caching and batch levers the workload allows (`optimizedUseCaseCost`, so the
conditions of decision 3f apply), and the cheapest host when the per-host data
knows one below the quoted price. Comparing a fleet with the list price alone
flatters the fleet; the cheapest host of an open model is often several times
below the quoted rate, and the break-even moves out by the same factor.

**What it refuses to assume**, and why the answer is shaped the way it is:

- **A throughput.** Tokens per second depend on the model, its quantization, the
  serving stack and the batch size, and this server holds no measurement of any
  of them. A default table would put an invented number at the centre of an
  answer callers are told to quote. Without `outputTokensPerSecond` each
  break-even states the output tokens per second the fleet would have to
  generate around the clock to reach it, which a reader can hold against a
  benchmark; the caller's own volume states the same, and the comparison at
  that volume is worded "if the fleet can serve it". With a measured
  throughput the tool gives the fleet's capacity, each break-even as a share
  of it (`utilizationPct`, `reachable`), the cost of one request flat out, and
  the instances the caller's volume takes. A fleet too small for the volume
  says so and leaves the comparison at that volume out of the text.
- **An operations cost.** Engineer time usually outweighs the hardware rent
  (OptimNow's own reference on self-hosted inference makes this its main
  point). `monthlyOperationsCost` is added once to the fleet's rent when
  given; when it is not, the text says the figures are hardware rent only.
- **That the instance can hold the model.** The catalogue carries no GPU count
  or memory. The text says so on every answer.

It also reports whether the model's weights are published (`selfHostable`, from
`opennessOf`). A proprietary model is still costed, because the question "what
would our Claude bill buy in GPUs" is a real one, but the text says the fleet
figures only apply if the workload can move to an open model.

**Not a port.** The site has no break-even page, so `lib/self-hosting.ts` is the
one calculation `check-parity` does not cover. Its inputs are ported
(`useCaseCost`, `optimizedUseCaseCost`) or read (`hostPricing`, the instance
rates); the arithmetic on top is held by `lib/self-hosting.test.ts`. If the
site gains a break-even calculator, port it here rather than keep two.

**Two provenances.** The answer draws on both catalogues, so `structuredContent`
carries `provenance` (API prices) and `computeProvenance` (instance rates). The
compute notice lists every provider's static columns; it leads the text only on
a fallback tier or when one of them belongs to the instance's own provider.

### Web search: the fee and the result tokens (0.16.0)

`estimate-llm-cost` priced tokens and nothing else. An agent that searches the
web pays two more lines: the maker's fee per search, and the input tokens of
what each search returns. Issue #102 measured the gap on Claude Sonnet 5.5,
6,000 tokens in and 3,000 out, 100,000 requests a month, two searches per
request: $4,200 of tokens, plus $4,280 for the results (2 x 10,700 tokens, one
published measurement: indicative) and $2,000 of fees, $10,480 in all, 2.5
times the estimate. Nothing in the answer said so.

**The fee is the site's.** Since its schema 2.9 the site publishes in `meta` of
`/api/llm-models` a small hand-verified table, `webSearchFees`, dated by
`webSearchFeesVerifiedAt`: one entry per maker for its own API, with the unit
billed (`search`, `search-action`, `search-query`, and `grounded-prompt` on one
Gemini model, so the unit is read as a word, not from a closed list), the fee
per 1,000 units, how the returned content is billed (`billed-as-input`,
`fixed` with `fixedContentTokens`, or `not-billed`), and exceptions keyed by
exact catalogue name, each with its own terms or `unknown`. On 2026-12-05:
Anthropic, OpenAI and Google. `lib/search-cost.ts` reads it
(`coerceWebSearchFees`); anything it cannot read leaves the fee not known: an
entry with unreadable terms is dropped, an exception with unreadable terms is
`unknown`, two entries for one maker drop both. The table travels beside the
rows (`LLMFetchResult.webSearchFees`), not in `provenance`, whose schema every
LLM tool shares, so only this tool's definition changed. The snapshot records
no fee, as it records no retirement notice.

**Three arguments**, all optional: `searchesPerRequest` (fractions allowed: an
average over requests), `tokensPerSearch`, and `searchFeePer1000`, the caller's
own fee (a separate search API, a negotiated rate). Decided on 2026-12-05 by
the owner:

- **D1.** Custom token shape only, like `cacheHitRate`: with a preset, or
  without a count, the call is refused (`invalid-arguments`), and the refusal
  names what to pass.
- **D2.** The search lines are added unchanged to the list total and to the
  optimized total, and the text says no discount applies to them: results are
  new content on every call, and whether a built-in search runs through a
  batch API was not read. `cacheHitRate` keeps applying to the caller's own
  input only.
- **D4.** One release, after the site's table: a second definition change
  later would cost a second round of approvals on claude.ai.

**What it refuses to assume**, as the break-even does (decision 11):

- **A count of searches, or the tokens one adds.** No default. Without
  `tokensPerSearch` the token line is absent (`tokensBasis` `none-supplied`,
  `complete` false) and the text says the tokens are not counted, which is not
  zero. The exceptions are price-list facts: a block the maker bills per
  search whatever was returned (`maker-fixed`: 8,000 tokens on GPT-4o-mini and
  GPT-4.1 Mini), or the maker's statement that it bills none for its own tool
  (`maker-not-billed`, Google). Then a `tokensPerSearch` the caller passed is
  not used, and the answer says so (`suppliedTokensPerSearch`). With the
  caller's own fee the search is another product, and its tokens are the
  caller's.
- **A fee.** A maker with no entry, a model marked `unknown`, the snapshot, and
  a site deployment before 2.9 leave the fee out (`feeBasis` `not-known`, no fee
  field, never 0), each with its own sentence. The fee is the maker's own API's:
  the text says the model bought from another host may have no such tool or
  another fee.

**What the answer gains.** Per cost entry, `search`: the unit, the count, both
lines with their basis, the totals with search (list and optimized), `complete`
and a `summary` that holds the same facts as the text (decision 1b).
`perRequest` and `monthly` keep their meaning: the caller's own tokens. At the
top level, `webSearchFeesVerifiedAt` when a fee of the site's was used. One
sentence joined the server instructions. Names a model may send instead
(`searches`, `searchCost`...) are refused with a note that names the three
arguments: none has one reading (per request or per month, a fee or a total).
They were chosen by hand, not from a replay.

**Not a port.** The site has no counterpart, so `check-parity` does not cover
it; `lib/search-cost.test.ts` and the web search cases of `tool-calls.test.ts`
hold it. Not verified: whether each maker's search runs through its batch API,
and whether a built-in search exists, and at what fee, when the same model is
bought from another host.

**Acceptance, 2026-12-05**, a local build of 0.16.0 against the live site
(schema 2.9, table verified 2026-12-05), Claude Sonnet 5.5 at $2 / $10: the
issue's example gave `monthly` 4,200 unchanged, the token line 4,280, the fee
line 2,000 (`site`), 10,480 with search, `complete` true. Without
`tokensPerSearch`: the fee line only, `complete` false. With
`searchFeePer1000` 5: 1,000, `caller-supplied`, unit `caller-defined`. Grok
4.5 (xAI has no entry): the token line only, `not-known`, no fee field.
GPT-4o-mini, one search: 8,000 tokens, `maker-fixed`. A preset with a count,
and `tokensPerSearch` alone: refused. Site unreachable: tier 2, `not-known`,
"the snapshot that served this answer carries no web search fee". `tools/list`:
one hash differs from 0.15.1, `estimate-llm-cost`.

### What moved: `track-llm-price-changes` (0.9.0)

Every other tool quotes today's price. None could say whether it had just
changed, and "is this price stable enough to budget on" is a FinOps question.
The site keeps a price archive (since 2026-08-15) and published it on
2026-11-11 as `GET /api/price-changes` (its own schema, 1.0): without an id,
the moves of the trend window, the last 7 days at most, which is what its
barometer page lists; with `?id=`, one model's quoted price since tracking
began. The eighth tool reads both (`lib/price-changes.ts`).

- **One tool, two modes.** Without `models`: the week across the catalogue.
  With `models` (1 to 4 names): each one's history, one request per model.
  `mode` says which was served. A week's filter (`direction`, `provider`,
  `includeFlagged`) passed with `models` is refused, not ignored: a filter
  that silently did nothing would let "falls only" be read into a history that
  also lists rises.
- **A move is not a repricing.** Most models are sold by several hosts and the
  site quotes one of them, so the quoted price can move while every host holds
  its rate. The site flags what it can establish: `hostSwitch` (the host
  quoted changed) and `outlierHost` (an outlier listing). On 2026-11-11, 23 of
  the week's 30 moves were flagged. The tool returns the two groups apart
  (`priceChanges`, `flaggedMoves`), as the barometer does, tags each flagged
  line and explains the tag once. A flag this server does not know is printed
  under its own name, never dropped.
- **No flag is "none established", nothing more.** The site writes a flag only
  when it is established. The legend says an unflagged move is not a statement
  that the model maker repriced, and to check the maker's page before
  reporting it as one. Decision 12 in `CLAUDE.md`.
- **No fallback, and no empty list on failure.** This server holds no price
  archive and cannot build one. When the endpoint fails the tool returns an
  error that says the read failed and that this is not "nothing moved";
  `coercePriceChanges` throws on an answer with no `changes` array for the same
  reason. A quiet week is an empty list from the site, and only that.
- **Three kinds of "no history".** A model whose price never changed has an
  empty `changes` list. A model the archive does not hold yet has no `first`
  and no `changes`: `known` is false with the reason. A name the site's
  catalogue does not list is reported the same way. None is printed as
  "never changed".
- **The FinOps reading is the monthly bill.** Each move is costed for a
  workload (`useCasePreset`, `volumePreset`): the bill before, after, and the
  difference. The blended percentage weighs output at 70%, so a workload with
  another mix can move the other way: on 2026-11-11 GLM 5.3 Flash read −14.1%
  blended while a support-ticket workload rose from $9 to $10 a month. The
  text says so.
- **The counts are restated from the moves kept.** `moved`, `up`, `down` and
  `flagged` are counted on the moves this server accepted, so the summary
  cannot contradict the list under it. `tracked` cannot be recounted: it is
  the site's figure, or null.
- **The catalogue annotates, and is not required for the week.** When the
  catalogue is tier 1, a move also carries the model's retirement notice and,
  where it differs from the archive's last price, the price quoted today
  (`quotedNow`): the archive is a nightly file and the catalogue is live. The
  history mode does need the catalogue, for name resolution and for the
  upstream id (`LLMFetchResult.openRouterIds`, beside the rows like
  `hostPricing`), so it refuses on a fallback tier.
- **Two provenances.** `provenance` is the archive's (window, first and newest
  day); `catalogueProvenance` is the catalogue's.

**The price labels, since 0.16.1.** Until then this tool printed a model's
retirement notice and neither `[promotional price]` nor `[outlier listing]`,
which every other tool prints beside the model (decision 9). Probe L07 of
2026-12-05 found it: asked "Can I build next year's budget on Gemini 3.8
Flash's current price?", Claude called this tool alone in 4 runs of 4, read
"the quoted price has not changed since", and never said the price was a
promotion. A promotional rate is exactly what a stable price looks like until
it ends. Twin L01 had passed on Gemini 4 Argon only because Claude also called
a second tool. The tags now sit on each history's head line and on each move
whose catalogue row is matched, with their legend lines; they qualify the price
the catalogue quotes today. Text only: no definition changed.

What 0.16.1 leaves out, for the next release that groups definition changes:
the same two facts in `structuredContent` (decision 1b). `promotionalListing`
and `outlierListing` on each history, and on a move beside its `deprecation`,
are new fields of this tool's output schema, so a definition change that makes
claude.ai ask every user who chose "Always allow" to approve the tool again.
Until then a host that hands the model the JSON alone (Claude Code) reads no
price label from this tool.

### What the server says at connection: `instructions` (0.10.0)

Until 0.10.0 the server announced a name and a version, nothing else. The rules
that make an answer safe to quote lived in each tool's text, one answer at a
time, and a host that loads tools on demand shows the model little more than
the tool names until one is called. Since 0.10.0 the initialize result carries
`instructions` (`lib/server-instructions.ts`, about 1,600 characters):

- **What the server is for**, as the questions it answers: what a workload
  costs on a model, which model fits a budget, who sells a model, what an
  instance costs, when renting capacity beats paying an API, which prices
  moved. It is the registry description said at length.
- **How to repeat a figure**: with the date and the source the answer gives,
  and with the label that qualifies it; an optimized cost only where the answer
  says the discount applies; absent is not known; a price move with no label is
  not a repricing; no throughput supplied on the user's behalf for the
  break-even; arithmetic done on top of an answer named as such.

Three choices:

- **It restates, it does not add.** Every sentence is a rule a tool already
  applies in its own text. Instructions are advice that a host may cut or not
  show at all, so an answer has to stay correct without them: decision 1b
  holds as before.
- **It names no tool.** A tool's description says what that tool does, and a
  list of names would be stale with the ninth tool. A new *label* does make
  the text stale; `server-instructions.test.ts` holds the labels it quotes to
  the ones the texts print.
- **It has a budget of 2,100 characters** (2,000 until 0.16.2). The text sits
  in the context of every conversation the connector is enabled in, and Claude
  Code cuts server instructions at 4,096 characters without saying so (its MCP
  documentation, read 2026-11-12).

`index.ts` listens on import, so no unit test connects to it. The test reads
the source for `instructions: SERVER_INSTRUCTIONS`, and
`scripts/check-connector.mjs` asks a running server.

Two sentences changed in 0.12.0, after the first run of the probe battery.
"The text of an answer is the answer" was true of claude.ai only: they now say
each answer comes as text and as `structuredContent`, and the host may show
either. And "the source the answer gives (`provenance`)" let a model reading
the JSON cite `upstreamSource: "openrouter"`: they now name the source,
OptimToken (optimtoken.optimnow.io), say it in every answer that gives a price,
and say `upstreamSource` is the feed OptimToken corrects, not a source.

"A host may cut or not show at all" turned out to describe claude.ai: on
2026-11-21 its answers behaved as if the instructions were absent (see "The
server instructions reach Claude Code…" under Architecture). The sentence about
the source is therefore repeated where claude.ai's model reads it, at the end
of every answer's text, since 0.12.1.

### One order to the model, measured (0.14.0)

The Claude directory review of 2026-11-06 asked the Cloud FinOps connector to
remove every sentence that told Claude how to behave beyond the tool's
function, from its descriptions, its instructions and its response payloads
("ALWAYS call this", "FIRST anyway", "say which day it is from"), and the
portal's acknowledgement, ticked for this listing on 2026-11-19, reads "Tool
descriptions contain no instructions about model behavior, other tools, or
external instruction sources". This listing was approved by an automated
review in ten minutes; a material change (policy 3.H) can bring a human one.
Through 0.13.0 the instructions said "Do not supply one for the user", "Say so"
twice and "Keep each label", every answer closed with "Source to name with any
figure quoted from this answer", and two descriptions linked optimnow.io.

**Measured before rewriting** (probe cycle c4, 2026-11-22, the battery's
README): the source named in the answer, on the break-even and demo questions.

| Wording of the source sentence | As claude.ai reads (text, no instructions) | As Claude Code reads (JSON, instructions) |
|---|---|---|
| An order: "Source to name with any figure quoted…", "Name the source in every answer…" | 9 of 9 | 6 of 6 |
| A statement: "Source of these figures: …", "Every price in them is OptimToken's" | 2 of 9 | 1 of 6 |
| A citation label: "Cite as: …", "Citation for every price: …" | 4 of 9 | 4 of 6 |

Without the order the break-even answers dropped the source, and usually the
date, in English and in French. The break-even sentence, rewritten as a
statement ("each break-even states the throughput it requires"), kept its
effect in every run.

So since 0.14.0:

- **The source sentence is the one order**, in the instructions (now their
  first sentence, apart from the rest) and at the end of every answer. It is
  about the provenance of the figures, which is the tools' function, and the
  table above is why it is worded as it is.
- **Everything else states what the answers carry**: a fallback says so, a
  label qualifies the figure beside it, each break-even states the throughput
  it requires, a derived figure is not OptimToken's. The compute note says a
  static rate "is not a live rate"; the break-even names the argument that
  picks a provider instead of saying "say which".
- **No definition links optimnow.io**: two descriptions name OptimToken
  instead. The answers keep the address, as data, as the Cloud FinOps
  connector's `get_live_figures` returns its document's `url`.
- `conformance.test.ts` holds all of it, from the source: no marker of an order
  (ALWAYS, NEVER, MUST, FIRST, "do NOT"), none of the phrases the review quoted
  or that script a reply, in a title, a description, a parameter, the
  instructions or a fixed text of an answer; no optimnow.io in a definition;
  and the two source sentences word for word, each in the one file it may live
  in. On the 0.13.0 files it fails three of its tests.

The same release makes two definition changes that wait for a release like
this one, because each makes claude.ai ask every "Always allow" user to approve
the tools again:

- **An argument a tool does not declare is refused.** `tool()` wraps each raw
  input shape in `z.strictObject`. The SDK's default object strips an unknown
  key before the handler runs: on 2026-11-22 `estimate-llm-cost` called with
  `model` (the break-even's name for it) instead of `modelName` costed the
  first eight catalogue entries, with no error. It is now an error that names
  the key, and the model retries.
- **`idempotentHint: true`** on every tool, as the Cloud FinOps connector
  declares its own: each only reads.

**No link to another OptimNow product in an answer's text (0.14.1).** Until
0.14.0 `recommend-llm-model` closed its text with "ROI calculator for this
scenario:" and a deep link into the AI ROI Calculator. The review criteria
reject descriptions that promote products, and the Cloud FinOps connector
dropped its widgets' footer links for the same reason. On the owner's decision
of 2026-11-22 the line left the text; `roiCalculatorUrl` stays in
`structuredContent`, because it is a declared, required field (decision 3d)
and dropping it would change the output schema, which makes claude.ai ask
"Always allow" users to approve the tool again. The definitions of 0.14.1 are
byte-identical to 0.14.0's. `conformance.test.ts` holds both halves of that.

**Three orders the markers let through (0.14.3).** 0.14.0 left three clauses
that told the model what to do with an answer: "Read the caveats it returns:"
in the description of `compare-model-hosts`, "Read the flags:" in that of
`track-llm-price-changes`, and "read the ELO beside each row" in the `sortBy`
parameter of `compare-llm-models`. None holds a marker (ALWAYS, MUST) or a
phrase the test listed, so the test passed. A review of 0.14.1 on 2026-11-22
found the first two; a scan of every clause of every definition, by its first
word, found the third. They now read as statements ("Its answer carries the
caveats:", "Each move carries its flags:", "the ELO is beside each row"), and
two parameters of `track-llm-price-changes` lose a "keep" that filtered
nothing but read like one.

`conformance.test.ts` now holds the form, not three sentences: no clause of a
title, a description or a parameter description opens with a verb that tells
the model what to do with an answer (read, check, note, say, quote, keep,
treat, do not, and so on). It fails on the 0.14.2 definitions. The verbs that
say what a tool does, when it applies or what an argument takes are not in the
list, on purpose: "Compare", "Filter by", "Use it for", "Give this OR
hourlyRate, not both", "Leave out for the week's moves". Rewording those would
have changed two more definitions for no reader: a description is where a tool
says when it applies and what it takes.

Three definitions change, and claude.ai asks "Always allow" users to approve
those three tools again. It is done before the directory capture is refreshed
(`docs/claude-directory-listing.md`), so that the capture the reviewers read
is the one this section describes. `scripts/tools-fingerprint.json` was
rewritten with the release: the pull request check named the three tools
before it was.

### What is a tool error, and what is read before one (0.15.0)

**What was seen.** On 2026-11-26 the directory portal showed, over 30 days,
49 calls and a 14.3% error rate (7 errors; 15.9% over 7 days), against a
threshold of 5% above which a listing shows as degraded. All were tool errors:
results with `isError: true`, no request error, no 4xx, no 5xx. The calls were
those of 20, 21 and 22 November (3, 29 and 10), one account a day. The portal
does not say which tool failed, Fly keeps about an hour of logs, and a refused
call wrote no line anyway: the SDK answers a call its schema refuses with a
result, not a JSON-RPC error, and logs nothing.

**What was measured.** A replay against production 0.14.3 on 2026-11-28: 137
calls, one a second, each classed before it was sent. The same script against
a local build of 0.15.0, reading the same site:

| Class of call | Calls | `isError` on 0.14.3 | `isError` on 0.15.0 |
|---|---|---|---|
| Well-formed | 28 | 0 | 0 |
| What a model plausibly sends | 79 | 60 | 0 |
| Asks what the tool does not do, or has no single reading | 23 | 23 | 23 |
| Invalid | 7 | 7 | 7 |

No timeout (slowest answer 23.5 s, a cold region of the compute catalogue),
no answer over 43 KB, no failed read of the site, no answer its output schema
refused, no arithmetic error. Every error was an input refused: by the schema
before any handler ran (a preset in another case, a provider's region code, a
sibling tool's argument name, a number as text, a limit above the most), or by
a handler (a name that matched no model, a model without a fleet).

The names that failed on 20 to 22 November are mostly fixed already. The
lookup of 0.12.1, live on the 21st, and of 0.13.0 were run on the same names:
the label every answer prints ("OpenAI GPT-5.5") matched nothing on either,
and "GPT5.5", "gpt 5.5" and "Llama-3.3-70B" matched nothing on 0.12.1. A model
that copied a name from one answer into the next call got an error. 0.13.0 and
0.14.2 fixed those; the portal's 30-day figure still counts them.

**Arguments are read before they are validated** (`lib/tool-arguments.ts`,
called from `lib/http.ts`). Only a reading with one meaning is taken: an
option of a closed list in another case, with other separators, in the plural
or as the label an answer prints ("Support Ticket"); a provider's region code
as the region group it belongs to (`eu-west-1` is europe, and the answer names
the place it priced); a number, a yes or no, or a list sent as text; null or
an empty string for an optional argument as "not given"; a `limit` above the
most as the most; `cacheHitRate` above 1 as a percentage. What has two
readings is left as it came and refused as before: `sortBy: "price"` is three
sort keys, `500k` is no preset.

It runs in front of the schemas, not in them, because the schema that
validates is the schema that is published: `z.preprocess` in a shape publishes
that argument as accepting anything, and any change to a definition makes
claude.ai ask "Always allow" users to approve the tool again (decision 1b).
`tools/list` on 0.15.0 is byte-identical to 0.14.3's, the fingerprints are
untouched, and `tool-calls.test.ts` compares the two in `npm test`. A strict
client validates against the schemas and never sends what this reads; a model
that does is answered.

**An argument the tool does not declare** is read as the tool's own when it is
that argument under another name: `model`, `modelName` and `models` are one
family, `useCase` is `useCasePreset` on a tool that has no `useCase`,
`volumePreset: "1m"` is `monthlyVolume: 1000000` and the reverse for the
three volumes a preset stands for. It is dropped when it cannot change the
answer (`useCasePreset` on the side-by-side, which costs every use case;
`os: "Linux"`). Otherwise the call is refused, as since 0.14.0 and for the
same reason, but by `tool()` and with a sentence: what was not read, what the
tool takes, and a statement about the argument when it is a known one
(`lib/tool-argument-rules.ts`: "The week's moves cover the last 7 days and the
window is fixed"). The names travel from the HTTP layer to the tool in the
call's `_meta`, under a key the server always writes.

**A lookup that finds nothing is an answer** (`nothingFound()` in `index.ts`).
"No model of that name in the catalogue of 314, the closest are X and Y, none
was costed in its place" is a fact about the catalogue. It came back as
`isError: true` in five tools; it now comes back as an answer whose lists are
empty, with the sentence in the text and in `error`, the one field every
output schema already has for it (decision 1b: a host that hands the model
the JSON alone still reads why). Two answers gained from it: the side-by-side
costs the name that resolved when the other did not (one retired model among
two names used to lose both), and the break-even with no fleet named, or an
instance not in the catalogue, gives the API side of the comparison and the
reason no break-even follows. No instance is assumed (decision 11).

**A model is found by its API identifier** (`nameReadings()` in
`lib/llm-models.ts`): `claude-sonnet-5-5`, `meta-llama/llama-3.3-70b-instruct`,
`claude-sonnet-4-5-20250929`, `us.anthropic.claude-…-v1:0`. The second reading
is tried only when the name as typed matches no row, so nothing that resolved
before resolves differently. A name with its date or tag cut off is never
`exact`: the row is the model's entry, not a statement about one snapshot. A
close name is still never taken for the one asked: "GPT-4 Turbo" is not
GPT-4o, "Llama 3 70B" is not Llama 3.3 70B, and each answers as a miss.

**A compute provider is found by any of its names** (`computeProviderNamed()`):
"Amazon" answered "0 instances match" with no error, which reads as "Amazon
sells none".

**What stays an error**, each logged as one JSON line with the tool and one
of eight categories (`lib/tool-errors.ts`): a value the schema refuses after
the reading (`input-validation`), an argument the tool does not have
(`unknown-argument`), arguments that contradict each other
(`invalid-arguments`), a read of the site with no fallback
(`upstream-unavailable`, decision 12), a handler that threw (`internal`), an
answer the tool's own output schema refused (`output-validation`), a tool
that does not exist (`unknown-tool`), anything else the SDK refuses
(`protocol`). A line holds the name of a refused argument and the kind of
refusal, never a value, a model name, a header or an address. Three places
write it, each the only one that can: the reading (it knows the argument), the
wrapper in `tool()` (it has the handler's result), and the transport's `send`
(the only place an answer the SDK built is visible).

**Not done, on purpose.** No retry on a read of the site: none failed in 268
calls, and the measurement against retrying the compute rebuild stands. No
definition change. Three things a model asked for that need one, for the next
grouped definition release: an exact `monthlyVolume` on the tools that take
presets, a filter by instance name on `compare-compute-pricing`, and a
declared field for what was read differently from what was sent.

**The portal's figure.** The seven errors stay in the 30-day window until 20
to 22 December whatever this release does: with 49 calls each weighs two
points, and it takes more than 140 calls without an error to pass under 5%
before then.

**Probed before release** (cycle c9, 2026-11-28: Sonnet 5.5, the 29 probes
twice in each half, on a local build). 151 calls to the connector, no tool
error, and no `tool_error` line in the server's log. The one error the battery
had ever drawn (c1, twice: `g6e.12xlarge` asked in the europe catalogue, which
does not list it) is now the answer with the API side; the model then listed
the GPU instances, asked again in us-east and gave the break-even with the
throughput it requires. JSON half with the instructions: 56 of 58, the misses
L03 twice, as on 0.14.3 (c8). Text half without the instructions: 47 of 58.
The eleven misses are runs that never called the connector: the model loaded
web search alone, from the tool names, before it had read a description or an
answer (L03, L05, L02, W01 and W02 twice each; N04 once, answered with no tool
at all). L03 missed the same way on 0.14.3 in both halves, L05 once in two on
0.14.2 (c7) and twice in two on claude.ai (c7-manual). L02, W01, W02 and N04
had not been run in this half before: a first measurement there, not a
comparison. With the instructions the same four pass 8 of 8, and the
instructions are all that differs before a first call: a short price question
reaches the connector where the host hands its model the instructions, and
goes to the web where it does not. Nothing 0.15.0 changes is on that path. A
fix would be in the tool names or descriptions, so it belongs to the grouped
definition release. Not covered: no probe asks about a model the catalogue
does not hold, the path that changes most; the replay and `tool-calls.test.ts`
hold what the server returns there, not what a model does with it.

**The manual pass after release** (cycle c10-manual, 2026-11-29, on claude.ai
with production 0.15.0: Sonnet 5.5 at medium effort, one fresh chat per
question, six questions each asked twice, the second time at the owner's
request). Five were written for the path the battery does not cover: a retired
model named beside two listed ones (GPT-4 Turbo), a retired model costed
(Claude 3.5 Sonnet), the price history of that model, the break-even on
`g6e.12xlarge` in Europe asked in French, and the prices that changed "over
the last 30 days". The sixth is the demo question. 12 runs of 12 called the
connector, 37 tool calls in all, and 12 of 12 pass. The server's log holds no
`tool_error` line for either run.

- A model the catalogue does not hold is said to be absent. Its price is
  given as the model's own knowledge, never as another model's, and its
  history as "there is no price history", not as "never changed". In one run
  the model asked `estimate-llm-cost` for GPT-4 Turbo by name, a call that
  returned an error before this release; the step the chat showed next was
  "Noting the price came from memory, not the catalogue".
- The break-even read "No fleet was priced", looked for the instance in the
  europe catalogue, took an hourly rate from the web and named where it came
  from, ran the tool again with that rate, and gave the throughput each
  break-even requires. Both runs also gave a guess of what the machine can
  sustain, labelled as a guess.
- The 30-day question said the 7-day window in its first sentence both times
  and kept host switches apart from repricings. The model sent no duration, so
  the refusal of `days` was not exercised.
- All twelve answers name OptimToken and the date of the prices.

Three things the pass showed and this release does not fix, each checked on
production afterwards:

- **The break-even's miss does not say where the instance is priced.** "No
  instance named g6e.12xlarge at AWS in the europe catalogue" is true, and
  us-east lists it. One answer did not say the europe catalogue lacks it; the
  other wrote that the catalogue holds no g6e at all. That is the reservation
  on both runs of the question.
- **A close name carries no retirement notice.** The miss on Claude 3.5
  Sonnet lists Claude Sonnet 4.5 among the close names with no tag, the day
  before its shutdown, and one answer called it a current option (decision 9c
  has the notice in every text).
- **The standard rate behind a promotional price is in one tool.**
  `compare-model-hosts` prints "−50% off $4 / $20" for Gemini 4 Argon; the
  side-by-side and the estimate do not, and two answers said they had no
  standard rate. No tool has the date a promotion ends: one run took it from
  the web.

The first two are text. The third adds a figure, so a field (decision 1b), so
it belongs to the grouped definition release.

**What 0.15.1 does about the first two** (2026-11-30; no tool definition
changes, and `tools/list` is still byte-identical to 0.14.3's).

- **The break-even's miss says what the default region holds.** When no row
  of the region asked for has the name, and that region is not the default
  one, the handler looks the name up in the default region's catalogue
  (`lookUpInDefaultRegion`) and the miss carries what that found: "The us-east
  catalogue lists AWS g6e.12xlarge. For AWS the europe catalogue reads one
  place, eu-west-1 (Ireland): the instance is not priced there, and AWS's
  other regions are not read." The second sentence is the catalogue's own
  `sourceRegions`: "europe" is a group in which each provider is read in one
  place, and without it "not in the europe catalogue" was read as "not sold
  in Europe". A name the default region does not hold either is said so,
  since it points at the name; a catalogue that was incomplete, or not read
  within 3 seconds, is "not known". The other region's price is not quoted:
  the answer's provenance is the catalogue that was asked for. A name that
  exists in the region at another provider keeps "It exists at …", with no
  second look.
- **Only us-east is read.** It is the catalogue production warms as it starts
  and every default call asks for. From a cold process on 2026-11-30: us-east
  in 0.3 s, us-west in 11.6 s, europe in 7.6 s, asia-pacific in 9.8 s, each of
  the last three a rebuild upstream. A miss that read all three would cost the
  site three of them for one sentence.
- **A name printed outside its row carries its maker's notice.** The close
  names of a lookup that found nothing, in `estimate-llm-cost` and in the four
  tools that resolve a list of names, and the other matches of a name that hit
  several ("also matched"). On production data that day: "Closest names in the
  catalogue: Anthropic Claude Sonnet 5.5, Anthropic Claude Sonnet 4.5 [retired
  by its maker on 2026-11-30, replacement: Claude Sonnet 5.5], Anthropic
  Claude Sonnet 5."

Where the lookup found nothing at all, each sentence is in the text and in
`error`, so both hosts read it (decision 1b). One case is in the text alone:
a name that misses, or hits several, beside one that resolves. The JSON then
holds `resolution[].alternatives`, catalogue names as a retry takes them, and
they stay bare: a tag inside them would change what a declared field holds
(decision 3d), and a field for their notices is a definition change. It joins
the grouped definition release, with the standard rate behind a promotional
price.

Held by `lib/region-lookup.test.ts` and `tool-calls.test.ts`, and read on a
local build against the site. Not read by a model before release: the battery
has no probe on a miss, and claude.ai reads production. Questions M2 and M4 of
c10-manual are the control once it is deployed.

The host that day, for the next manual pass: claude.ai lists connectors under
"Plugins", and a connector is installed per organisation (the owner's personal
organisation did not have this one, the listing belongs to OptimNow's; it was
added from the directory that morning). The composer has no web-search switch
and ran in "Auto": no approval card for any tool. Memory was on. Web search
was used in four runs of twelve, each time for something the connector does
not hold: an instance's rate in Europe twice, the rest of the 30 days, the end
of a promotion. In both French answers claude.ai rendered as a formula a
sentence holding two "$" written after their figures. One `unknown-tool` line
was logged ten minutes before the first run, 24 seconds after a machine start:
a client asked for a tool that does not exist, and the line cannot say which
client (it holds no name, by design).

### Use Case Profiles (for cost estimation)
- supportTicket, knowledgeQA, meetingSummary, marketingContent
- codingTask, invoiceProcessing, callSummary, agentWorkflow

Each profile defines typical input/output token counts per request.

### Volume Presets
- 10k, 100k, 1m requests/month

---

## Constraints

- No API keys required — both optimtoken endpoints are public, unauthenticated and CORS-open
- No database — stateless tool execution
- `/api/pricing` costs ~0.3s on an edge-cache HIT and 9–20s on a MISS (re-measured 2026-11-12; 6–11s on 2026-08-18, ~50s before upstream PR #57), and every distinct query string is its own cache entry. **Ask for the compute page's own URL, `?region=<slug>&os=Linux`, and filter the rest locally** (0.11.0). Until then this server asked for the region alone, which had been the page's URL until the site added `?os=`: from that day it held an edge entry of its own, cold whenever it was, and downloaded 1.44 MB to drop the Windows 42%. Every miss is a fan-out to six provider APIs, and three inside a minute drew a 429 from Azure on 2026-11-12, so a second key for the same question is not free for the site either. Narrowing the URL further (`?provider=`) trades a warm hit for a cold rebuild *and* returns less data. `check-parity` asks for the same URL. Results are memoised per region for 60 minutes, then served stale for up to 12 hours while a refresh runs in the background. An answer with a provider the site could not read live is memoised for 5 minutes instead: see "A provider the site could not read live" under Architecture.
- **The two endpoints need different timeouts, and conflating them is a shipped bug.** Re-measured 2026-08-18 (24 cold samples across all four regions, over three separate runs — the first 8 gave a max of 8.9 s and two later runs both beat it, so the sample had to be widened): `/api/llm-models` is 0.19–0.42 s cold / 31 ms warm; `/api/pricing` is **6.1–10.7 s cold** / 80–350 ms warm, because the site assembles six provider APIs inside a `maxDuration: 60` function. `compare-compute-pricing` shipped with the LLM endpoint's 20 s budget against a cold path that then took 50.5 s — *shorter than the cold path always took* — so a cold edge entry could not reach tier 1 at all and the tool served the static snapshot on every call. `UPSTREAM_TIMEOUT_MS` in `lib/compute-pricing.ts` is guarded by two tests: it must exceed `MEASURED_COLD_REBUILD_MS`, and it must keep `MIN_COLD_PATH_HEADROOM` (2x) over it. It was 25 s against 11 s from 2026-08-18. **Re-measured on 2026-11-12: six complete cold answers between 8.8 and 19.5 s, four of them past 11 s** (the table is above the constant). The measurement went to 20 s and the budget, by the 2x rule, to **40 s**. Six samples is fewer than the rule of this paragraph asks for; they were not extended because the seventh, the third cold request inside a minute, came back with Azure answering 429. Take cold samples one at a time and minutes apart.
  **This paragraph used to say 55 s and "do not tune it down"; that was correct advice against a 50.5 s cold path, and upstream PR #57 (2026-08-18) cut that path by ~6x.** The rule it was protecting has not changed — never size this budget from the LLM endpoint's profile — but the number that satisfies it has. Re-measure before moving it again, and move all four places together (the two constants, the guard tests, and this bullet). Do not restore 55 s just because this paragraph once said so.
- **A short budget plus a retry does not work here, and this was measured, not assumed.** Aborting at 20 s against a guaranteed-cold cache key and re-probing every 5 s left the key cold at t+236 s (measured 2026-08-17, against the 50.5 s rebuild; not re-run since PR #57, but the mechanism does not depend on the rebuild's duration): an abandoned request leaves no warm entry behind, and each short probe just starts another rebuild it also abandons. One request has to see the rebuild through.
- **The compute catalogue is enriched once, not per request.** `servableCatalogue()`
  in `index.ts` memoises `enrichInstances()` + the Linux filter in a `WeakMap`
  keyed by the catalogue array's identity — the memo in `compute-pricing.ts` hands
  back the same array for the life of an entry and a fresh one after a refresh, so
  identity is exactly the right invalidation key. Enriching per request cost 7 ms
  and ~2.6 MB every call, 41% of it on Windows rows the tool discards immediately.
  `catalogSize` counts servable rows (~3,573), not the raw catalogue (~6,052):
  a denominator that includes rows no query can reach is not a denominator.
- **The caches are warmed at boot, for one region only.** `warmCaches()` at the
  foot of `index.ts` fires `fetchLLMModels()` and `fetchComputeInstances(us-east)`
  once the server is listening, fire-and-forget. Measured against production on
  2026-08-18: a freshly deployed process answered `compare-compute-pricing` in
  **8.4 s** and then in ~250 ms — the first caller was funding the rebuild.
  Locally, first call after boot is **231 ms without the warm-up and 23 ms with
  it** (that gap is small only because the upstream edge cache happened to be
  warm; on the edge MISS that follows a deploy it is the full ~8 s).

  This is only worth doing because **the process outlives a request**. On Alpic
  that was proven by three MCP sessions minutes apart reporting the same
  `provenance.upstreamTimestamp`. On Fly.io it is true **per wake, not per
  deploy**: `fly.toml` sets `auto_stop_machines = "stop"` and
  `min_machines_running = 0`, so the machine stops after a few idle minutes and
  restarts, with empty caches, on the next request. The warm-up then runs on
  every wake, and it still earns its keep for the same reason: the first caller
  of a wake would otherwise fund the fetch. Budget two upstream fetches per
  wake plus two per deploy. That is cheap while the upstream edge cache is warm
  (measured 205-324 ms per fetch on Alpic, 2026-08-18) and 9-20 s per fetch if
  it is cold (2026-11-12). Not yet re-measured on Fly: when the wake rate is known, decide
  whether `min_machines_running = 1` (one machine always on, roughly $3 a
  month) buys a memo that is worth more than the stopped machine saves. On a
  per-request runtime the warm-up would be pure waste, so re-check this
  before moving hosts again.

  Three rules it must keep:
  - **Never block start-up.** The upstream can take 20 s; awaiting it turns
    a slow site into a failed boot.
  - **Never cache a failure.** The fetchers do not cache snapshot fallbacks, so a
    failed warm leaves the cache empty and the first real caller pays what it
    would have paid anyway. Keep it that way.
  - **Never reach upstream from a test or a CI build.** Guarded by
    `NODE_ENV === "test"` and `SKIP_CACHE_WARMUP=1`.

- **Platform logs do not measure handler latency.** On Alpic, the `duration`
  field of the first request after each boot read 3.1-3.6 s while 6-7 ms
  elapsed between the handler's own START and END timestamps: it included
  container start-up. Fly has no such field; `fly logs` carries the app's
  stdout plus the proxy's machine start and stop lines, which is where the
  cold-start cost of a wake shows up (the machine boot, then the warm-up).
  Neither is something `warmCaches()` can remove, since it runs after the app
  has booted. Time calls from the client instead, as `check-connector.mjs`
  prints.

- **Warming that was considered and deliberately rejected.** Each of these is a
  plausible next step that costs more than it returns; do not add them without
  new measurements that contradict the ones below.
  - **All four regions at boot.** Four upstream rebuilds per process start — each
    one six provider APIs assembled live — for three regions a given deployment
    may never be asked about. The other three warm on first use for ~7 s once
    (measured: asia-pacific 7.1 s cold, then 447 ms). Paying a known cost against
    the site to avoid a maybe-cost is the wrong trade.
  - **A periodic refresh timer.** The 60-minute TTL is already invisible to
    callers: `fetchComputeInstances` serves the stale entry immediately and
    refreshes behind it for up to 12 hours. A timer would only cover a gap longer
    than 12 hours, at ~26 upstream rebuilds a day per region on an otherwise idle
    server. Wrong ratio.
  - **An external cron pinging the endpoint.** Same effect as the timer, plus
    infrastructure. On Fly it would also keep the machine awake around the
    clock, which is `min_machines_running = 1` with extra steps and none of the
    savings; set that instead if a warm memo is ever worth paying for. (A
    stopped machine runs no timers either, so the timer above cannot run on
    Fly at all.)
  - **Warming from `primeComputePricingCache()`.** That export is a test seam
    that takes an already-built result; it is not a fetch and cannot warm
    anything on its own.

- **Both fetchers dedupe in-flight requests.** Five concurrent cold callers used
  to produce five upstream rebuilds each. The `refreshing` set only ever covered
  the stale-while-revalidate branch; the cold branch — the one callers wait on —
  had none. Keep the `finally` that clears the shared promise, or one failure
  pins every later caller to it.
- **Do not rename or drop `structuredContent` fields.** Each tool publishes an `outputSchema`, and callers that read the fields are bound to the current shape. Add fields; do not reshape. A field a handler returns must also be declared in the schema: Zod emits `additionalProperties: false`, so a strict host rejects a response carrying an undeclared one.
- **No `ui://` resources and no `_meta` on the tools.** The server declares the `tools` capability only. A host that finds a widget template on a tool tries to render it; `check-connector.mjs` fails if one reappears.

---

