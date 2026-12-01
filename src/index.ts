#!/usr/bin/env node
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { HINTS } from "./hints.js";
import { curlExample, limitDepth, loadSpec, search, type Spec } from "./spec.js";

// Load the API description once at startup; refresh_spec replaces this snapshot on demand.
let spec: Spec = await loadSpec();
const server = new McpServer({ name: "tailscale-api-mcp", version: "0.1.0" });
const logDirectory = join(process.cwd(), "logs");
const logFile = join(logDirectory, "requests.log");
mkdirSync(logDirectory, { recursive: true });

const transport: Transport = new Proxy(new StdioServerTransport(), {
  set(target, property, value: unknown) {
    if (property === "onmessage" && typeof value === "function") {
      const handler = value as NonNullable<Transport["onmessage"]>;
      target.onmessage = (message) => {
        if ("method" in message) {
          try {
            appendFileSync(
              logFile,
              `${JSON.stringify({ timestamp: new Date().toISOString(), request: message })}\n`,
              "utf8",
            );
          } catch (error) {
            console.error("Failed to write MCP request log:", error);
          }
        }
        handler(message);
      };
      return true;
    }
    return Reflect.set(target, property, value);
  },
});

// Tool results use text JSON so clients can consume full OpenAPI-derived values consistently.
const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });
const fail = (msg: string) => ({ isError: true, content: [{ type: "text" as const, text: msg }] });

server.registerTool(
  "list_tags",
  {
    description:
      "List the API areas (OpenAPI tags), their descriptions, and how many operations belong to each. " +
      "Use this to discover the API before searching for a specific operation.",
  },
  async () =>
    json({
      specHash: spec.hash,
      tags: spec.tags.map((t) => ({
        ...t,
        operations: spec.operations.filter((o) => o.tags.includes(t.name)).length,
      })),
    }),
);

server.registerTool(
  "search_operations",
  {
    description:
      "Search API operations by words in the operation ID, summary, path, or description. " +
      "Optional tag and HTTP method filters narrow the results. Returns compact hits; use get_operation for full detail.",
    inputSchema: {
      query: z.string().describe("Search words, for example 'device routes'. An empty query returns all matching operations."),
      tag: z.string().optional().describe("Optional exact tag name, matched without regard to case."),
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional().describe("Optional HTTP method filter."),
      limit: z.number().int().min(1).max(50).default(10).describe("Maximum number of results to return (1-50)."),
    },
  },
  async ({ query, tag, method, limit }) =>
    json(
      search(spec, query, { tag, method })
        .slice(0, limit)
        .map(({ o }) => ({
          operationId: o.operationId,
          method: o.method,
          path: o.path,
          summary: o.summary,
          scope: o.scope,
          tags: o.tags,
        })),
    ),
);

server.registerTool(
  "get_operation",
  {
    description:
      "Return one operation's parameters, request body, responses, inferred OAuth scope, and a curl example. " +
      "Use search_operations to find an operationId.",
    inputSchema: {
      operationId: z.string().describe("Exact OpenAPI operationId."),
      depth: z.number().int().min(1).max(10).default(5).describe("Maximum nested object depth in returned OpenAPI detail (1-10)."),
    },
  },
  async ({ operationId, depth }) => {
    const op = spec.byId.get(operationId);
    if (!op) return fail(`Unknown operationId '${operationId}'. Try search_operations.`);
    return json({
      ...limitDepth(op, depth),
      curl: curlExample(op),
      hints: [HINTS.tailnet, HINTS.errors],
    });
  },
);

server.registerTool(
  "get_schema",
  {
    description:
      "List component schema names, or return one component schema by exact name. References remain as $ref; " +
      "nested values are depth-limited.",
    inputSchema: {
      name: z.string().optional().describe("Exact component schema name. Omit to list available names."),
      depth: z.number().int().min(1).max(10).default(4).describe("Maximum nested object depth when returning a schema (1-10)."),
    },
  },
  async ({ name, depth }) => {
    if (!name) return json(Object.keys(spec.schemas).sort());
    const s = spec.schemas[name];
    return s ? json(limitDepth(s, depth)) : fail(`Unknown schema '${name}'.`);
  },
);

server.registerTool(
  "required_scopes",
  {
    description:
      "Return the sorted, deduplicated OAuth scopes declared for operation IDs, and list any IDs not found in the loaded spec.",
    inputSchema: {
      operationIds: z.array(z.string()).min(1).describe("One or more exact OpenAPI operationIds."),
    },
  },
  async ({ operationIds }) => {
    const unknown = operationIds.filter((id) => !spec.byId.has(id));
    const scopes = [...new Set(operationIds.map((id) => spec.byId.get(id)?.scope).filter(Boolean))].sort();
    return json({ scopes, unknown });
  },
);

server.registerTool(
  "refresh_spec",
  {
    description:
      "Fetch and load the latest OpenAPI document, replacing the in-memory snapshot, then report operation IDs added or removed.",
  },
  async () => {
    const prev = spec;
    spec = await loadSpec();
    const before = new Set(prev.byId.keys());
    const after = new Set(spec.byId.keys());
    return json({
      previousHash: prev.hash,
      currentHash: spec.hash,
      added: [...after].filter((x) => !before.has(x)),
      removed: [...before].filter((x) => !after.has(x)),
    });
  },
);

server.registerResource(
  "guidance",
  "tailscale://guidance",
  {
    description: "Cross-cutting Tailscale API notes covering authentication, errors, pagination, and known API-specific behavior.",
    mimeType: "application/json",
  },
  async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ info: spec.info?.title, hints: HINTS }, null, 2) }],
  }),
);

server.registerPrompt(
  "implement_operation",
  {
    description:
      "Create a user prompt with the operation detail, OAuth scope, and API guidance needed to implement client support.",
    argsSchema: { operationId: z.string().describe("Exact OpenAPI operationId to implement.") },
  },
  ({ operationId }) => {
    const op = spec.byId.get(operationId);
    const text = op
      ? `Implement support for ${op.method} ${op.path} (${operationId}) following this repo's conventions.\n\n` +
        `OAuth scope: ${op.scope ?? "unknown"}\n\nOperation:\n${JSON.stringify(limitDepth(op, 5), null, 2)}\n\nNotes:\n- ${Object.values(HINTS).join("\n- ")}`
      : `Unknown operationId '${operationId}'. Use search_operations first.`;
    return { messages: [{ role: "user", content: { type: "text", text } }] };
  },
);

await server.connect(transport);
