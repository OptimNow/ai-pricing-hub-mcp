import test from "node:test";
import assert from "node:assert/strict";
import { sdkErrorCategory, toolErrorLine } from "./tool-errors.js";

/**
 * The SDK answers a refused tool call with a result whose text it wrote
 * itself, `MCP error <code>: <message>`, and logs nothing. These are its
 * messages as `server/mcp.js` of `@modelcontextprotocol/sdk` builds them.
 */

test("the SDK's own error texts are classified, and a handler's text is not", () => {
  const cases: [string, string | null][] = [
    ["MCP error -32602: Output validation error: Invalid structured content for tool t: bad", "output-validation"],
    ["MCP error -32602: Output validation error: Tool t has an output schema but no structured content was provided", "output-validation"],
    // Logged by the argument reader, with the argument's name.
    ["MCP error -32602: Input validation error: Invalid arguments for tool t: bad", null],
    ["MCP error -32602: Tool t not found", null],
    ["MCP error -32602: Tool t disabled", null],
    ["MCP error -32603: Tool t has taskSupport 'required' but was not registered with registerToolTask", "protocol"],
    ["MCP error -32601: Method not found", "protocol"],
    // A handler's own refusal is logged where it is built.
    ["Error in estimate-llm-cost: boom", null],
    ["No requested name matched a model in the catalogue.", null],
    ["MCP error", null],
    ["", null],
  ];
  for (const [text, expected] of cases) assert.equal(sdkErrorCategory(text), expected, text);
});

test("the time taken does not grow with the tool name the text carries", () => {
  // The message repeats the name the client sent, as long as the body allows.
  const name = `${"Tool ".repeat(40_000)}\n`;
  const cases: [string, string | null][] = [
    [`MCP error -32602: Tool ${name} not found`, null],
    [`MCP error -32602: Tool ${name}`, "protocol"],
  ];
  for (const [text, expected] of cases) {
    const started = performance.now();
    assert.equal(sdkErrorCategory(text), expected);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 100, `${Math.round(elapsed)} ms for a text of ${text.length} characters`);
  }
});

test("a line holds the tool, the category and names only", () => {
  assert.equal(
    toolErrorLine("estimate-llm-cost", "input-validation", { arguments: ["volumePreset"], issues: ["invalid_value"] }),
    '{"event":"tool_error","tool":"estimate-llm-cost","category":"input-validation","arguments":["volumePreset"],"issues":["invalid_value"]}',
  );
  assert.equal(toolErrorLine("(unknown)", "unknown-tool"), '{"event":"tool_error","tool":"(unknown)","category":"unknown-tool"}');
});
