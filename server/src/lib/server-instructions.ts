/**
 * What the server tells a calling model once, when it connects: the MCP
 * `instructions` field of the initialize result, which a host places in the
 * model's context beside the tool list. In a host that loads tools on demand
 * it is, with the tool names, all the model has to decide whether this server
 * bears on a question.
 *
 * A tool's description says what that tool takes and returns. This says what
 * holds across all of them: what the server is for, and how to repeat a figure
 * with the date, the source and the label that qualify it. Every sentence
 * restates a rule the tools already apply in their own text (decisions 1b, 3b,
 * 3f, 9, 9b, 9c, 11 and 12 in CLAUDE.md). None adds one.
 *
 * It names no tool, so a new tool does not make it stale. A new label does:
 * add it here when a text starts printing it. server-instructions.test.ts
 * holds the labels quoted here to the ones the texts print.
 *
 * ONE ORDER, AND ONLY ONE (0.14.0). Everything here is a statement of what the
 * answers carry, except the sentence that names the source. The Claude
 * directory review asked the Cloud FinOps connector to drop every order to the
 * model from its instructions, descriptions and payloads, and the same rule is
 * held here by conformance.test.ts. The source sentence is the measured
 * exception: in Claude Code, which reads these instructions, a descriptive
 * wording ("Every price in them is OptimToken's") left the source out of 5 of
 * 6 answers, and a citation label ("Citation for every price:") out of 2 of 6,
 * where the order named it in 6 of 6 (probe cycle c4, 2026-11-22). The
 * break-even sentence lost its order in the same cycle and kept its effect.
 */
export const SERVER_INSTRUCTIONS = [
  "OptimToken answers FinOps questions about AI spend from dated, sourced prices: what a workload costs " +
    "on a model, which model fits a budget, who sells a model and at what rate, what a cloud instance " +
    "costs across providers, when renting capacity beats paying an API, and which prices just moved. " +
    "It is read-only and needs no account.",
  "",
  "Name the source in every answer that gives a price: OptimToken (optimtoken.optimnow.io), with the " +
    "date `provenance` gives. `upstreamSource` there is the feed OptimToken corrects, not a source to cite.",
  "",
  "What its answers carry:",
  "- Each answer comes as text and as `structuredContent` with the same facts; your host may show you " +
    "either. The JSON holds more rows than the text prints in places.",
  "- An answer served from a fallback says so: those prices are older and carry fewer labels.",
  "- A label qualifies the figure it sits beside: [promotional price], [outlier listing], a retirement " +
    "notice, `static` on a compute rate, [quoted host changed] on a price move. The answer explains each " +
    "label it prints.",
  "- An optimized cost counts a batch or cache discount only where the answer says it applies. It is not " +
    "the price every workload pays.",
  '- Absent means not known, never "no": a model with no host list, no retirement notice or no price ' +
    "history is not thereby unsold, safe or unchanged, and an instance missing from a compute catalogue " +
    "the answer calls incomplete is not thereby unavailable. A failed read is an error, not an empty result.",
  "- A price move with no label is not established as a repricing by the model's maker.",
  "- A web search line states its basis; a line not counted is not zero, and the fee is the maker's own API's.",
  "- The break-even between an API and rented capacity assumes no throughput and no operations cost: each " +
    "break-even states the throughput it requires, and a measured throughput can be passed in.",
  "- Prices are the sellers' own rates, without a reseller's fee or an application's credit, seat or subscription price.",
  "- A figure derived from these answers is not one of OptimToken's: it is the arithmetic of whoever derived it.",
].join("\n");

/**
 * This server's own budget, in characters. The text is paid for in the context
 * of every conversation the connector is enabled in, and a host cuts what runs
 * past its limit without saying so: Claude Code documents 4,096 characters for
 * server instructions (code.claude.com/docs/en/mcp, read 2026-11-12). About
 * half of that leaves room for a host that is stricter. It was 2,000 until
 * 0.16.2, when the line on resellers and applications took the text to 2,078:
 * 100 more characters, against rewording lines the probe battery had measured.
 */
export const SERVER_INSTRUCTIONS_MAX_LENGTH = 2_100;
