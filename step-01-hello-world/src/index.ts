import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerGetTime } from "./tools/get-time";
import { registerGreet } from "./tools/greet";

const SERVER_INFO = { name: "stockroom-hello", version: "1.0.0" } as const;

/**
 * Builds a fresh MCP server for one request. The handler below calls this on
 * every request, so two concurrent calls never share a server, and nothing
 * about a request survives in module scope.
 */
function createServer(): McpServer {
  const server = new McpServer(SERVER_INFO);
  registerGreet(server);
  registerGetTime(server);
  return server;
}

// Created once, when the Worker starts. It holds no per-request state, only
// the factory and the route, so sharing it between requests is safe.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
