import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

/**
 * The HTTP side of the server: Streamable HTTP at /mcp, stateless, and nothing
 * else but a health check.
 *
 * Plain `node:http` and the MCP SDK's own transport, no framework. Until
 * 0.5.0 this was Skybridge, which also served five widget bundles; when the
 * widgets went, the only thing left for it to do was the forty lines below.
 *
 * **One MCP server per request.** The SDK refuses a second `connect()` on a
 * server that is already connected ("Already connected to a transport"), and a
 * stateless transport serves exactly one request. Skybridge 0.35 connected one
 * shared server to a fresh transport on every request, so while one call was in
 * flight every other call was answered HTTP 500 "Internal server error":
 * measured against production on 2026-11-11, eight concurrent tool calls behind
 * one cold upstream fetch gave seven 500s. Assistants issue tool calls in
 * parallel as a matter of course. `createMcpServer` is therefore a factory,
 * called per request, and `http.test.ts` holds it to that.
 */

export const MCP_PATH = "/mcp";
export const HEALTH_PATH = "/healthz";

/** Largest request body read. A tool call here is a few hundred bytes; the cap
 *  is what stops an unauthenticated public endpoint buffering whatever it is
 *  sent. */
export const MAX_BODY_BYTES = 1_000_000;

/** Most JSON-RPC messages one request may carry. A JSON-RPC batch (an array)
 *  was allowed by the MCP specification of 2025-03-26 and removed in
 *  2025-06-18; the clients this server is used from send one message per
 *  request. The SDK's own cap is 100, and it applies after the hooks below have
 *  read every element: this one applies first, so the work one request starts
 *  stays a small multiple of one tool call. */
export const MAX_BATCH_MESSAGES = 10;

/** Why a request was refused before any of its messages was read. */
export type RefusedRequestReason = "too-many-messages" | "repeated-id";

/** The log line of such a refusal, in the shape of the tool-error lines
 *  (lib/tool-errors.ts): the reason and how many messages the request carried,
 *  never a message itself. Exported for the tests. */
export function refusedRequestLine(reason: RefusedRequestReason, messages: number): string {
  return JSON.stringify({ event: "request_refused", reason, messages });
}

/** Whether two requests of one batch carry the same id. Answers are told apart
 *  by their id alone, by the client and by the hook that logs a tool's error
 *  (`asked` in `handle`), so such a batch cannot be answered unambiguously. */
function hasRepeatedId(messages: readonly unknown[]): boolean {
  const seen = new Set<string | number>();
  for (const message of messages) {
    if (message === null || typeof message !== "object") continue;
    const { method, id } = message as { method?: unknown; id?: unknown };
    if (typeof method !== "string" || (typeof id !== "string" && typeof id !== "number")) continue;
    if (seen.has(id)) return true;
    seen.add(id);
  }
  return false;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

/** A JSON-RPC error with no request to attach it to, the shape MCP clients
 *  expect on a transport-level refusal. */
function sendRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);
}

type BodyResult =
  | { ok: true; body: unknown }
  | { ok: false; status: number; code: number; message: string };

/** Read and parse the request body, refusing one over MAX_BODY_BYTES. */
async function readJsonBody(req: IncomingMessage): Promise<BodyResult> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      return { ok: false, status: 413, code: -32600, message: `Request body exceeds ${MAX_BODY_BYTES} bytes.` };
    }
    chunks.push(buffer);
  }
  try {
    return { ok: true, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { ok: false, status: 400, code: -32700, message: "Parse error: the request body is not valid JSON." };
  }
}

/**
 * What the server that owns the tools does around a `tools/call`, in the one
 * place every call passes through before the SDK has it.
 */
export interface ToolCallHooks {
  /**
   * The arguments as the tool is to receive them, and what to add to the
   * call's `_meta` for its handler. Called before the SDK validates, which is
   * the only moment an argument can still be read rather than refused: the
   * schema that validates is the schema that is published, so a tolerance
   * written into it would change the tool's definition (lib/tool-arguments.ts).
   * `meta` replaces whatever the client sent under the same keys.
   */
  readArguments?: (tool: string, args: unknown) => { arguments: unknown; meta?: Record<string, unknown> };
  /** A `tools/call` was answered with `isError: true`: the tool asked for and the answer's text. */
  onToolError?: (tool: string, text: string) => void;
}

/**
 * Apply `readArguments` to every `tools/call` in a parsed body, and note which
 * tool each request id asked for. The body is this server's own parsed copy,
 * so it is rewritten in place. A hook that throws changes nothing: the call
 * goes on as it came.
 */
function prepareToolCalls(body: unknown, hooks: ToolCallHooks): Map<string | number, string> {
  const asked = new Map<string | number, string>();
  for (const message of Array.isArray(body) ? body : [body]) {
    if (message === null || typeof message !== "object") continue;
    const { method, params, id } = message as { method?: unknown; params?: unknown; id?: unknown };
    if (method !== "tools/call" || params === null || typeof params !== "object") continue;
    const call = params as { name?: unknown; arguments?: unknown; _meta?: unknown };
    if (typeof call.name !== "string") continue;
    if (typeof id === "string" || typeof id === "number") asked.set(id, call.name);
    if (!hooks.readArguments) continue;
    try {
      const read = hooks.readArguments(call.name, call.arguments);
      if (read.arguments !== undefined) call.arguments = read.arguments;
      if (read.meta) {
        const sent = call._meta !== null && typeof call._meta === "object" ? (call._meta as Record<string, unknown>) : {};
        call._meta = { ...sent, ...read.meta };
      }
    } catch (error) {
      console.error("[http] reading a tool call's arguments failed; passing them on as sent:", error);
    }
  }
  return asked;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  createMcpServer: () => McpServer,
  hooks: ToolCallHooks,
): Promise<void> {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;

  if (pathname === HEALTH_PATH) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "Method not allowed." }, { allow: "GET, HEAD" });
      return;
    }
    // Liveness only: the process is up and accepting connections. It says
    // nothing about upstream, which every tool response reports for itself in
    // `provenance`, and a fallback tier is a working answer, not an outage.
    sendJson(res, 200, { status: "ok" });
    return;
  }

  // A trailing slash is accepted. It used to matter (the widget sandbox domain
  // was a hash of the URL exactly as pasted); with no widgets it does not.
  if (pathname !== MCP_PATH && pathname !== `${MCP_PATH}/`) {
    sendJson(res, 404, { error: `Not found. The MCP endpoint is ${MCP_PATH} (Streamable HTTP, POST).` });
    return;
  }

  // Stateless: no SSE stream to open with GET, no session to end with DELETE.
  // 405 is what the Streamable HTTP transport specifies for a server that
  // offers neither.
  if (req.method !== "POST") {
    sendRpcError(res, 405, -32000, "Method not allowed.", { allow: "POST" });
    return;
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    sendRpcError(res, parsed.status, parsed.code, parsed.message);
    return;
  }

  if (Array.isArray(parsed.body)) {
    const messages = parsed.body.length;
    if (messages > MAX_BATCH_MESSAGES) {
      console.warn(refusedRequestLine("too-many-messages", messages));
      sendRpcError(res, 400, -32600, `Invalid Request: a request carries at most ${MAX_BATCH_MESSAGES} JSON-RPC messages.`);
      return;
    }
    if (hasRepeatedId(parsed.body)) {
      console.warn(refusedRequestLine("repeated-id", messages));
      sendRpcError(res, 400, -32600, "Invalid Request: two messages of one request carry the same id.");
      return;
    }
  }

  const asked = prepareToolCalls(parsed.body, hooks);

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  // Every answer leaves through `send`, the SDK's own included: a call it
  // refuses, or an answer its output schema refuses, comes back as a result
  // with `isError` that no handler ever saw and nothing logged.
  const { onToolError } = hooks;
  if (onToolError && asked.size > 0) {
    const send = transport.send.bind(transport);
    transport.send = (message, options) => {
      try {
        const { id, result } = message as { id?: unknown; result?: { isError?: unknown; content?: unknown } };
        const tool = typeof id === "string" || typeof id === "number" ? asked.get(id) : undefined;
        if (tool !== undefined && result?.isError === true) {
          const blocks = Array.isArray(result.content) ? (result.content as { type?: unknown; text?: unknown }[]) : [];
          const text = blocks.find(block => block?.type === "text" && typeof block.text === "string")?.text;
          onToolError(tool, typeof text === "string" ? text : "");
        }
      } catch (error) {
        console.error("[http] observing a tool error failed:", error);
      }
      return send(message, options);
    };
  }

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed.body);
  } catch (error) {
    console.error("[http] error handling an MCP request:", error);
    sendRpcError(res, 500, -32603, "Internal server error.");
  }
}

/**
 * The HTTP server, not yet listening.
 *
 * `createMcpServer` must return a NEW server on every call: see the note at
 * the head of this file. `hooks` is what the owner of the tools does around a
 * tool call; without it every call reaches the SDK as it was sent.
 */
export function createHttpServer(createMcpServer: () => McpServer, hooks: ToolCallHooks = {}): http.Server {
  return http.createServer((req, res) => {
    void handle(req, res, createMcpServer, hooks).catch((error: unknown) => {
      console.error("[http] unhandled error:", error);
      sendRpcError(res, 500, -32603, "Internal server error.");
    });
  });
}
