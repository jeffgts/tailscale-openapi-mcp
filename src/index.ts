#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { HINTS } from "./hints.js";
import { curlExample, limitDepth, loadSpec, search, type Spec } from "./spec.js";

let spec: Spec = await loadSpec();
const server = new McpServer({ name: "tailscale-api-mcp", version: "0.1.0" });

const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });
const fail = (msg: string) => ({ isError: true, content: [{ type: "text" as const, text: msg }] });

server.registerTool(
  "list_tags",
  { description: "List API areas (tags) with descriptions and operation counts." },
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
    description: "Search operations by keyword. Returns compact hits; use get_operation for detail.",
    inputSchema: {
      query: z.string().describe("Keywords, e.g. 'device routes'"),
      tag: z.string().optional(),
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
      limit: z.number().int().min(1).max(50).default(10),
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
    description: "Full detail for one operation: parameters, request body, responses, scope, curl example.",
    inputSchema: { operationId: z.string(), depth: z.number().int().min(1).max(10).default(5) },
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
    description: "Return a component schema by name (refs left as $ref). Omit name to list schema names.",
    inputSchema: { name: z.string().optional(), depth: z.number().int().min(1).max(10).default(4) },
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
    description: "Minimal OAuth scopes needed for a set of operations.",
    inputSchema: { operationIds: z.array(z.string()).min(1) },
  },
  async ({ operationIds }) => {
    const unknown = operationIds.filter((id) => !spec.byId.has(id));
    const scopes = [...new Set(operationIds.map((id) => spec.byId.get(id)?.scope).filter(Boolean))].sort();
    return json({ scopes, unknown });
  },
);

server.registerTool(
  "refresh_spec",
  { description: "Re-fetch the OpenAPI spec and report operations added/removed since the loaded copy." },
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
  { description: "Auth, errors, pagination and other cross-cutting notes", mimeType: "application/json" },
  async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ info: spec.info?.title, hints: HINTS }, null, 2) }],
  }),
);

server.registerPrompt(
  "implement_operation",
  {
    description: "Guide implementing a client method or resource for an operation",
    argsSchema: { operationId: z.string() },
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

await server.connect(new StdioServerTransport());
