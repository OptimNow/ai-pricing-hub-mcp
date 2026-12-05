/**
 * Web search: the fee per search, and the input tokens its results add.
 *
 * An agent that searches the web pays two lines a token estimate leaves out:
 * the maker's fee for each search its built-in tool runs, and the input tokens
 * of what each search returns into the context. On a request of 6,000 tokens
 * in and 3,000 out with two searches of about 10,700 tokens each, the two lines
 * together came to 1.5 times the token bill (issue #102, prices of 2026-12-04).
 *
 * What this module will and will not do, for the same reason as the
 * break-even (lib/self-hosting.ts, decision 11 in CLAUDE.md):
 *
 *  - It never assumes a number of searches, nor the tokens one search adds.
 *    This server holds no measurement of either, and a default would be an
 *    invented fact in an answer the caller is told to quote. The count comes
 *    from the caller or nothing is computed; the tokens come from the caller,
 *    or from a fixed block the maker publishes, or are left out and said to be.
 *  - It never supplies a fee of 0. The fee is the site's, from a hand-verified
 *    table it publishes in `meta.webSearchFees` (schema 2.9), or the caller's
 *    own. A maker with no entry, a model the table marks `unknown`, and the
 *    snapshot, which carries no table, leave the fee out, and the answer says
 *    it is not known.
 *  - It applies no lever to either line. Search results are new content on
 *    every call, so no cache share applies to them, and whether a maker's
 *    built-in search runs through its batch API was not read. Both lines are
 *    added unchanged to the list total and to the optimized total.
 *
 * The fee is the one the maker charges on its OWN API. A model bought from
 * another host (a cloud platform, a router) may have no such tool, or another
 * fee: the answer says whose fee it is.
 *
 * The site has no counterpart of this arithmetic, so `check-parity` does not
 * cover it. Its inputs are the site's fee table, read here, and the cost of the
 * caller's own tokens (llm-business-metrics.ts, which is a port).
 */
import { formatMicroCost, formatMonthlyBudget } from "./llm-business-metrics.js";
import { isSiteLabel, siteLabel } from "./site-text.js";

// ── The site's table ────────────────────────────────────────────────

/** How a maker bills the content its search returns: as ordinary input
 *  tokens, as a fixed block per search whatever was returned, or not at all. */
export const CONTENT_TOKEN_RULES = ["billed-as-input", "fixed", "not-billed"] as const;
export type ContentTokenRule = (typeof CONTENT_TOKEN_RULES)[number];

/** One maker's terms for its built-in web search, as the site publishes them. */
export interface SearchFeeTerms {
  /** What one billed unit is: `search`, `search-action`, `search-query`, or
   *  another word the site uses (`grounded-prompt` on one Gemini model). */
  unit: string;
  /** USD per 1,000 billed units. */
  feePer1000: number;
  contentTokens: ContentTokenRule;
  /** The input tokens billed per unit, when `contentTokens` is `fixed`. */
  fixedContentTokens?: number;
}

/** A maker's entry: its terms, and the catalogue models they do not apply to,
 *  each with its own terms or `unknown`. */
export interface WebSearchFeeEntry {
  provider: string;
  terms: SearchFeeTerms;
  exceptions: ReadonlyMap<string, SearchFeeTerms | "unknown">;
}

/** A unit is a word or two joined by hyphens, printed as it is sent. */
const UNIT = /^[a-z][a-z-]{0,39}$/;
/** Far above any search fee published (Google's highest was $35 per 1,000). */
const MAX_FEE_PER_1000 = 10_000;
/** Far above any fixed block published (8,000 tokens on two OpenAI models). */
const MAX_FIXED_TOKENS = 1_000_000;

function coerceTerms(value: unknown): SearchFeeTerms | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const unit = siteLabel(raw.unit);
  if (unit === undefined || !UNIT.test(unit)) return undefined;
  // A fee of 0 is not read as "free": the table states what makers charge,
  // and a zero there is more likely a slip than a published price.
  const fee = raw.feePer1000;
  if (typeof fee !== "number" || !Number.isFinite(fee) || fee <= 0 || fee > MAX_FEE_PER_1000) return undefined;
  const rule = raw.contentTokens;
  if (!(CONTENT_TOKEN_RULES as readonly unknown[]).includes(rule)) return undefined;
  const contentTokens = rule as ContentTokenRule;
  if (contentTokens !== "fixed") return { unit, feePer1000: fee, contentTokens };
  // A fixed block with no readable size cannot be billed: the terms are refused.
  const fixed = raw.fixedContentTokens;
  if (typeof fixed !== "number" || !Number.isInteger(fixed) || fixed <= 0 || fixed > MAX_FIXED_TOKENS) return undefined;
  return { unit, feePer1000: fee, contentTokens, fixedContentTokens: fixed };
}

/**
 * Read `meta.webSearchFees` as it arrives over HTTP, keyed by provider.
 *
 * Anything this cannot read leaves the fee not known, never a guess: an entry
 * with unreadable terms is dropped, so its maker has no entry; an exception
 * with unreadable terms is `unknown`, so the maker's own terms do not reach a
 * model the site set apart from them; and two entries for one provider drop
 * both, since nothing says which is right.
 */
export function coerceWebSearchFees(value: unknown): Map<string, WebSearchFeeEntry> {
  const entries = new Map<string, WebSearchFeeEntry>();
  if (!Array.isArray(value)) return entries;
  const duplicated = new Set<string>();
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const provider = siteLabel(raw.provider);
    const terms = coerceTerms(raw);
    if (provider === undefined || terms === undefined) continue;
    if (entries.has(provider) || duplicated.has(provider)) {
      entries.delete(provider);
      duplicated.add(provider);
      continue;
    }
    const exceptions = new Map<string, SearchFeeTerms | "unknown">();
    if (raw.exceptions !== null && typeof raw.exceptions === "object" && !Array.isArray(raw.exceptions)) {
      for (const [model, terms] of Object.entries(raw.exceptions as Record<string, unknown>)) {
        // A key that is not a label names no catalogue model (every name
        // there is one), so leaving it out sets no model apart by mistake.
        if (!isSiteLabel(model)) continue;
        exceptions.set(model, terms === "unknown" ? "unknown" : coerceTerms(terms) ?? "unknown");
      }
    }
    entries.set(provider, { provider, terms, exceptions });
  }
  return entries;
}

/** What the table says about one model. `no-table` is a source that carries
 *  no table at all: the snapshot (`snapshot` true), or a site deployment
 *  before schema 2.9. */
export type FeeLookup =
  | { kind: "terms"; terms: SearchFeeTerms }
  | { kind: "no-entry" }
  | { kind: "unknown-exception" }
  | { kind: "no-table"; snapshot: boolean };

/**
 * The terms that apply to a model: an exception keyed by its exact catalogue
 * name first, then its maker's entry, matched on the provider as the catalogue
 * spells it.
 */
export function searchFeeFor(
  fees: ReadonlyMap<string, WebSearchFeeEntry> | undefined,
  model: { provider: string; model: string },
  snapshot = false,
): FeeLookup {
  if (fees === undefined) return { kind: "no-table", snapshot };
  const entry = fees.get(model.provider);
  if (entry === undefined) return { kind: "no-entry" };
  const exception = entry.exceptions.get(model.model);
  if (exception === "unknown") return { kind: "unknown-exception" };
  return { kind: "terms", terms: exception ?? entry.terms };
}

// ── The arithmetic ──────────────────────────────────────────────────

/** Whose fee the fee line is: the site's table, the caller's, or none. */
export const SEARCH_FEE_BASES = ["site", "caller-supplied", "not-known"] as const;
export type SearchFeeBasis = (typeof SEARCH_FEE_BASES)[number];

/**
 * Where the tokens the results add come from: the caller; the fixed block the
 * maker bills per search; the maker's statement that it bills none for its own
 * tool; or nowhere, in which case they are not counted.
 */
export const SEARCH_TOKEN_BASES = ["caller-supplied", "maker-fixed", "maker-not-billed", "none-supplied"] as const;
export type SearchTokenBasis = (typeof SEARCH_TOKEN_BASES)[number];

/** The unit of a fee the caller supplied, or of a count with no fee on record:
 *  whatever the caller counted. */
export const CALLER_DEFINED_UNIT = "caller-defined";

export interface SearchRequest {
  searchesPerRequest: number;
  tokensPerSearch?: number;
  /** The caller's own fee per 1,000 searches. */
  feePer1000?: number;
}

/** The search lines of one cost entry, unrounded. */
export interface SearchCost {
  unit: string;
  searchesPerRequest: number;
  feeBasis: SearchFeeBasis;
  /** Absent when the fee is not known, as are the two below. */
  feePer1000?: number;
  feePerRequest?: number;
  feeMonthly?: number;
  tokensBasis: SearchTokenBasis;
  /** The tokens per search the token line uses. Absent when none was
   *  supplied and the maker publishes no fixed block. */
  tokensPerSearch?: number;
  /** The caller's tokens per search, when the maker's terms bill the results
   *  another way and the caller's figure was not used. */
  suppliedTokensPerSearch?: number;
  /** Billed input tokens the searches add to one request. Absent, with the
   *  two costs below, when the tokens are not counted. */
  addedInputTokensPerRequest?: number;
  tokenCostPerRequest?: number;
  tokenCostMonthly?: number;
  /** The caller's own tokens plus every line computed above. */
  perRequestWithSearch: number;
  monthlyWithSearch: number;
  perRequestOptimizedWithSearch: number;
  monthlyOptimizedWithSearch: number;
  /** False when the fee line or the token line could not be computed. */
  complete: boolean;
  /** One paragraph with the same facts as the text: what each line is, whose
   *  figure it rests on, what is missing and why, and that no lever applies. */
  summary: string;
}

export interface SearchContext {
  model: { provider: string; model: string; inputPricePer1M: number };
  lookup: FeeLookup;
  volume: number;
  /** The cost of the caller's own tokens, list and optimized, per request. */
  perRequest: number;
  perRequestOptimized: number;
  /** The date the site gives its table (`meta.webSearchFeesVerifiedAt`). */
  feesVerifiedAt?: string;
}

/** The search lines of one cost entry, and the text that prints them. */
export function searchCost(request: SearchRequest, context: SearchContext): { cost: SearchCost; lines: string[] } {
  const { model, lookup, volume } = context;
  const searches = request.searchesPerRequest;

  // The fee line.
  const callerFee = request.feePer1000 !== undefined;
  const terms = !callerFee && lookup.kind === "terms" ? lookup.terms : undefined;
  const feeBasis: SearchFeeBasis = callerFee ? "caller-supplied" : terms ? "site" : "not-known";
  const feePer1000 = callerFee ? request.feePer1000 : terms?.feePer1000;
  const feePerRequest = feePer1000 === undefined ? undefined : (searches * feePer1000) / 1000;
  const unit = terms ? terms.unit : CALLER_DEFINED_UNIT;

  // The token line. The maker's rule for its own tool applies only to its own
  // tool: with the caller's fee, the search is another product, and its
  // results cost what the caller says they add.
  let tokensBasis: SearchTokenBasis;
  let tokensPerSearch: number | undefined;
  let suppliedTokensPerSearch: number | undefined;
  if (terms?.contentTokens === "fixed") {
    tokensBasis = "maker-fixed";
    tokensPerSearch = terms.fixedContentTokens;
  } else if (terms?.contentTokens === "not-billed") {
    tokensBasis = "maker-not-billed";
  } else if (request.tokensPerSearch !== undefined) {
    tokensBasis = "caller-supplied";
    tokensPerSearch = request.tokensPerSearch;
  } else {
    tokensBasis = "none-supplied";
  }
  if (request.tokensPerSearch !== undefined && tokensBasis !== "caller-supplied") {
    suppliedTokensPerSearch = request.tokensPerSearch;
  }
  const addedInputTokensPerRequest =
    tokensBasis === "maker-not-billed" ? 0 : tokensPerSearch === undefined ? undefined : searches * tokensPerSearch;
  const tokenCostPerRequest =
    addedInputTokensPerRequest === undefined ? undefined : (addedInputTokensPerRequest / 1e6) * model.inputPricePer1M;

  const added = (feePerRequest ?? 0) + (tokenCostPerRequest ?? 0);
  const perRequestWithSearch = context.perRequest + added;
  const perRequestOptimizedWithSearch = context.perRequestOptimized + added;

  const cost: SearchCost = {
    unit,
    searchesPerRequest: searches,
    feeBasis,
    ...(feePer1000 === undefined ? {} : { feePer1000, feePerRequest, feeMonthly: feePerRequest! * volume }),
    tokensBasis,
    ...(tokensPerSearch === undefined ? {} : { tokensPerSearch }),
    ...(suppliedTokensPerSearch === undefined ? {} : { suppliedTokensPerSearch }),
    ...(addedInputTokensPerRequest === undefined
      ? {}
      : { addedInputTokensPerRequest, tokenCostPerRequest, tokenCostMonthly: tokenCostPerRequest! * volume }),
    perRequestWithSearch,
    monthlyWithSearch: perRequestWithSearch * volume,
    perRequestOptimizedWithSearch,
    monthlyOptimizedWithSearch: perRequestOptimizedWithSearch * volume,
    complete: feePerRequest !== undefined && tokenCostPerRequest !== undefined,
    summary: "",
  };
  const { lines, summary } = describeSearchCost(cost, context);
  cost.summary = summary;
  return { cost, lines };
}

// ── The words ───────────────────────────────────────────────────────

const count = (n: number): string => n.toLocaleString("en-US", { maximumFractionDigits: 2 });

/** A unit as a noun: "search action", plural "search actions". */
function unitNoun(unit: string, plural: boolean): string {
  const noun = unit === CALLER_DEFINED_UNIT ? "search" : unit.replace(/-/g, " ");
  if (!plural) return noun;
  if (/[^aeiou]y$/.test(noun)) return `${noun.slice(0, -1)}ies`;
  return /(s|sh|ch|x)$/.test(noun) ? `${noun}es` : `${noun}s`;
}

/** Why the fee is not in the figure, in a clause. */
function feeNotKnownReason(lookup: FeeLookup, model: SearchContext["model"]): string {
  switch (lookup.kind) {
    case "no-table":
      return lookup.snapshot
        ? "the snapshot that served this answer carries no web search fee"
        : "the site's answer carried no web search fee table";
    case "unknown-exception":
      return `OptimToken's fee table records the web search fee of ${model.model} as not known`;
    default:
      return `OptimToken's fee table has no web search fee for ${model.provider}`;
  }
}

function describeSearchCost(c: SearchCost, context: SearchContext): { lines: string[]; summary: string } {
  const { model, lookup, volume } = context;
  const perRequestAndMonth = (perRequest: number, monthly: number): string =>
    `${formatMicroCost(perRequest)}/req → ${formatMonthlyBudget(monthly)}/mo`;
  const units = unitNoun(c.unit, c.searchesPerRequest !== 1);
  const head = `${count(c.searchesPerRequest)} ${units} per request`;
  const verified = context.feesVerifiedAt ? `, verified ${context.feesVerifiedAt}` : "";

  // The fee line.
  let feeLine: string;
  let feeSummary: string;
  if (c.feeBasis === "not-known") {
    const reason = feeNotKnownReason(lookup, model);
    feeLine = `fee: not in the figures: ${reason}; a fee not known is not a fee of zero`;
    feeSummary = `The search fee is not counted: ${reason}.`;
  } else {
    const whose =
      c.feeBasis === "site"
        ? `the fee of ${model.provider}'s own API for its built-in search, from OptimToken's fee table${verified}; ` +
          `bought from another host, the model may have no such tool or another fee`
        : "the fee supplied";
    feeLine =
      `fee: $${count(c.feePer1000!)} per 1,000 ${unitNoun(c.unit, true)} (${whose}) → ` +
      perRequestAndMonth(c.feePerRequest!, c.feeMonthly!);
    feeSummary =
      `The fee line is ${formatMonthlyBudget(c.feeMonthly!)}/mo at $${count(c.feePer1000!)} per 1,000 ` +
      `${unitNoun(c.unit, true)} (${c.feeBasis === "site" ? `${model.provider}'s own API fee, OptimToken's table${verified}` : "as supplied"}).`;
  }

  // The token line.
  let tokenLine: string;
  let tokenSummary: string;
  const unused =
    c.suppliedTokensPerSearch !== undefined
      ? `; the ${count(c.suppliedTokensPerSearch)} tokens per search supplied are not used for this model`
      : "";
  switch (c.tokensBasis) {
    case "none-supplied":
      tokenLine = "result tokens: not in the figures: no tokensPerSearch was supplied, and tokens not counted are not zero";
      tokenSummary = "The input tokens the search results add are not counted: no tokensPerSearch was supplied.";
      break;
    case "maker-not-billed":
      tokenLine = `result tokens: ${model.provider} does not bill the content its own search returns as input → $0.00${unused}`;
      tokenSummary = `${model.provider} does not bill the content its own search returns as input tokens${unused}.`;
      break;
    default: {
      const basis =
        c.tokensBasis === "maker-fixed"
          ? `a fixed block ${model.provider} bills per ${unitNoun(c.unit, false)} for its own search`
          : "as supplied";
      tokenLine =
        `result tokens: ${count(c.tokensPerSearch!)} per ${unitNoun(c.unit, false)} (${basis}) → ` +
        `${count(c.addedInputTokensPerRequest!)} input tokens/req at the list input price → ` +
        perRequestAndMonth(c.tokenCostPerRequest!, c.tokenCostMonthly!) + unused;
      tokenSummary =
        `The token line is ${formatMonthlyBudget(c.tokenCostMonthly!)}/mo: ${count(c.addedInputTokensPerRequest!)} ` +
        `input tokens per request (${count(c.tokensPerSearch!)} per ${unitNoun(c.unit, false)}, ` +
        `${c.tokensBasis === "maker-fixed" ? `a fixed block ${model.provider} bills` : "as supplied"}) at the list input price${unused}.`;
    }
  }

  const noLever =
    "no discount applies to the search lines: they are added unchanged to the list and the optimized totals";
  const partial = c.complete ? "" : ", without the line not counted above";
  const lines = [
    `    web search, ${head}:`,
    `      ${feeLine}`,
    `      ${tokenLine}`,
    `      with search: ${perRequestAndMonth(c.perRequestWithSearch, c.monthlyWithSearch)} ` +
      `(optimized: ${perRequestAndMonth(c.perRequestOptimizedWithSearch, c.monthlyOptimizedWithSearch)})${partial}; ${noLever}`,
  ];
  const summary =
    `${head} at ${count(volume)} requests a month. ${feeSummary} ${tokenSummary} ` +
    `With search: ${formatMonthlyBudget(c.monthlyWithSearch)}/mo at list price, ` +
    `${formatMonthlyBudget(c.monthlyOptimizedWithSearch)}/mo optimized${partial}; ` +
    `${noLever}.`;
  return { lines, summary };
}
