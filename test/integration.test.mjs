import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const projectRoot = resolve(import.meta.dirname, "..");

function openApiDocument(extraOperation = false) {
  const paths = {
    "/tailnet/{tailnet}/devices": {
      get: {
        operationId: "listDevices",
        summary: "List devices",
        description: "List devices in a tailnet.\n\nOAuth Scope: `devices:read`",
        tags: ["Devices"],
        parameters: [{ name: "tailnet", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "A list of devices" } },
      },
    },
  };
  if (extraOperation) {
    paths["/tailnet/{tailnet}/devices/{deviceId}"] = {
      delete: {
        operationId: "deleteDevice",
        summary: "Delete a device",
        description: "Delete a device.\n\nOAuth Scope: `devices:write`",
        tags: ["Devices"],
        responses: { "204": { description: "Deleted" } },
      },
    };
  }
  return {
    openapi: "3.0.0",
    info: { title: "Test Tailscale API", version: "1.0.0" },
    tags: [{ name: "Devices", description: "Manage tailnet devices." }],
    paths,
    components: {
      schemas: {
        Device: {
          type: "object",
          properties: {
            id: { type: "string" },
            metadata: {
              type: "object",
              properties: { label: { type: "string" } },
            },
          },
        },
      },
    },
  };
}

test("MCP server exposes tools, guidance, and prompts using the loaded OpenAPI spec", async (t) => {
  let document = openApiDocument();
  const httpServer = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(document));
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const address = httpServer.address();
  assert(address && typeof address === "object");

  const cacheDir = await mkdtemp(join(tmpdir(), "tailscale-api-mcp-test-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(projectRoot, "dist", "index.js")],
    cwd: cacheDir,
    env: {
      ...process.env,
      TS_OPENAPI_URL: `http://127.0.0.1:${address.port}/openapi.json`,
      TS_MCP_CACHE: cacheDir,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "tailscale-api-mcp-integration-test", version: "1.0.0" });

  t.after(async () => {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    await new Promise((resolveClose, reject) =>
      httpServer.close((error) => (error ? reject(error) : resolveClose())),
    );
    await rm(cacheDir, { recursive: true, force: true });
  });

  await client.connect(transport);

  const listedTools = await client.listTools();
  assert.deepEqual(
    listedTools.tools.map(({ name }) => name).sort(),
    ["get_operation", "get_schema", "list_tags", "refresh_spec", "required_scopes", "search_operations"],
  );

  const call = async (name, args = {}) => client.callTool({ name, arguments: args });
  const text = (result) => {
    assert.equal(result.isError, undefined);
    assert.equal(result.content[0]?.type, "text");
    return result.content[0].text;
  };
  const tags = JSON.parse(text(await call("list_tags")));
  assert.equal(tags.tags[0].name, "Devices");
  assert.equal(tags.tags[0].operations, 1);
  assert.match(tags.specHash, /^[a-f0-9]{12}$/);

  const searchResults = JSON.parse(
    text(await call("search_operations", { query: "devices", tag: "devices", method: "GET" })),
  );
  assert.deepEqual(searchResults.map(({ operationId }) => operationId), ["listDevices"]);

  const operation = JSON.parse(text(await call("get_operation", { operationId: "listDevices" })));
  assert.equal(operation.scope, "devices:read");
  assert.match(operation.curl, /Authorization: Bearer \$TS_TOKEN/);
  assert.equal(operation.parameters[0].name, "tailnet");

  const schemaNames = JSON.parse(text(await call("get_schema")));
  assert.deepEqual(schemaNames, ["Device"]);
  const schema = JSON.parse(text(await call("get_schema", { name: "Device", depth: 2 })));
  assert.equal(schema.properties.metadata.properties, "…");

  const scopes = JSON.parse(
    text(await call("required_scopes", { operationIds: ["listDevices", "notAnOperation"] })),
  );
  assert.deepEqual(scopes, { scopes: ["devices:read"], unknown: ["notAnOperation"] });

  const unknownOperation = await call("get_operation", { operationId: "notAnOperation" });
  assert.equal(unknownOperation.isError, true);
  assert.match(unknownOperation.content[0].text, /Unknown operationId/);
  const unknownSchema = await call("get_schema", { name: "NotASchema" });
  assert.equal(unknownSchema.isError, true);
  assert.match(unknownSchema.content[0].text, /Unknown schema/);

  const guidance = await client.readResource({ uri: "tailscale://guidance" });
  const guidanceText = guidance.contents[0].text;
  assert.match(guidanceText, /Test Tailscale API/);
  assert.match(guidanceText, /Authorization: Bearer/);

  const prompt = await client.getPrompt({ name: "implement_operation", arguments: { operationId: "listDevices" } });
  assert.match(prompt.messages[0].content.text, /GET \/tailnet\/\{tailnet\}\/devices/);
  assert.match(prompt.messages[0].content.text, /devices:read/);

  document = openApiDocument(true);
  const refresh = JSON.parse(text(await call("refresh_spec")));
  assert.deepEqual(refresh.added, ["deleteDevice"]);
  assert.deepEqual(refresh.removed, []);

  const loggedRequests = (await readFile(join(cacheDir, "logs", "requests.log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert(loggedRequests.every(({ timestamp }) => !Number.isNaN(Date.parse(timestamp))));
  assert(loggedRequests.some(({ request }) => request.method === "tools/call" && request.params.name === "list_tags"));
  assert(loggedRequests.some(({ request }) => request.method === "resources/read"));
  assert(loggedRequests.some(({ request }) => request.method === "prompts/get"));
});
