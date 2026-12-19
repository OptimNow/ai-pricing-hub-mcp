import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

/**
 * scripts/refresh-compute-fallback.mjs tells the weekly job whether a refusal
 * is worth another try: exit 2 when the same run later may succeed (the site
 * did not answer, or could not read a provider live), exit 1 when a human has
 * to look. refresh-fallback.yml retries exit 2 only. These tests run the
 * script against a stand-in site on localhost, on refusals only: every case
 * stops before the data file is touched, and each one checks that it was not.
 */
const script = fileURLToPath(new URL("../../scripts/refresh-compute-fallback.mjs", import.meta.url));
const dataFile = fileURLToPath(new URL("./data/pricing-data.ts", import.meta.url));
const digest = () => createHash("sha256").update(readFileSync(dataFile)).digest("hex");

type Answer = { status: number; body: string } | "never";

const json = (body: unknown, status = 200): Answer => ({ status, body: JSON.stringify(body) });
const catalogue = (meta: Record<string, unknown>): Answer =>
  json({ instances: [], meta: { region: "us-east", timestamp: "2026-12-14T14:35:47.323Z", ...meta } });

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
  );
const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

/** Run the script against a site that gives `answer`, or against an address
 *  nothing listens on when `answer` is null. */
async function refresh(answer: Answer | null): Promise<{ code: number | null; out: string }> {
  const site = createServer((_request, response) => {
    if (answer === "never" || answer === null) return; // holds the request open
    response.writeHead(answer.status, { "Content-Type": "application/json" });
    response.end(answer.body);
  });
  const url = await listen(site);
  if (answer === null) await close(site);
  const before = digest();
  try {
    const result = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const env = { ...process.env, PRICING_API_URL: `${url}/api/pricing?region=us-east&os=Linux`, PRICING_API_TIMEOUT_MS: "500" };
      const child = spawn(process.execPath, [script], { env });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (out += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out }));
    });
    assert.equal(digest(), before, `the data file was written: ${result.out}`);
    assert.match(result.out, /Nothing was written\./);
    return result;
  } finally {
    if (answer !== null) await close(site);
  }
}

test("a provider the site could not read live is refused for now (exit 2)", async () => {
  const { code, out } = await refresh(catalogue({ liveProviders: { live: 5, expected: 6 }, errors: ["Azure: upstream 429"] }));
  assert.equal(code, 2, out);
  assert.match(out, /5 of 6: Azure: upstream 429/);
});

test("a site that does not answer is refused for now (exit 2)", async () => {
  for (const answer of [null, "never", json({}, 503), json({}, 502), json({}, 429)] as const) {
    const { code, out } = await refresh(answer);
    assert.equal(code, 2, `${JSON.stringify(answer)}: ${out}`);
  }
});

test("an answer a later run would meet again is refused (exit 1)", async () => {
  const cases: Answer[] = [
    json({}, 404),
    { status: 200, body: "<!doctype html><title>Checkpoint</title>" },
    json({ models: [] }),
    catalogue({ region: "europe", liveProviders: { live: 6, expected: 6 } }),
    catalogue({}), // no liveProviders: the site's answer changed shape
  ];
  for (const answer of cases) {
    const { code, out } = await refresh(answer);
    assert.equal(code, 1, `${JSON.stringify(answer)}: ${out}`);
  }
});
