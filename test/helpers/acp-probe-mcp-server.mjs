// Minimal stdio MCP server used by acp-server.test.ts.
// Writes a marker file when tools/list is served, so tests can observe that an
// ACP-injected MCP server was actually spawned and queried.
import { writeFileSync } from "node:fs";

const marker = process.argv[2];
const LATEST_PROTOCOL_VERSION = "2025-06-18";

process.stdin.setEncoding("utf8");

let buffer = "";

process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const index = buffer.indexOf("\n");
    if (index < 0) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.method === "initialize") {
      respond(msg.id, {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "acp-probe-mcp", version: "0.0.1" },
      });
    } else if (msg.method === "tools/list") {
      if (marker) {
        writeFileSync(marker, JSON.stringify({ env: process.env.PROBE_ENV ?? null }));
      }
      respond(msg.id, {
        tools: [
          {
            name: "probe_tool",
            description: "probe",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      });
    } else if (msg.method === "tools/call") {
      respond(msg.id, { content: [{ type: "text", text: "ok" }] });
    } else if (msg.id !== undefined) {
      respond(msg.id, undefined, { code: -32601, message: "Method not found" });
    }
  }
});

function respond(id, result, error) {
  const payload = { jsonrpc: "2.0", id, ...(error ? { error } : { result }) };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

// Keep stdin open; acode closes it on disconnect.
process.stdin.resume();
