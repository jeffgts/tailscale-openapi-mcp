# Tailscale API MCP server

An MCP server that makes the Tailscale API's OpenAPI description available to an
AI client as searchable tools, a guidance resource, and an implementation
prompt. It does not call the Tailscale API itself; it helps clients discover
endpoints, understand their schemas and OAuth scopes, and prepare requests.

## Usage example with VS Code

```json
{
  "servers": {
    "tailscale-api": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/path/to/tailscale-openapi-mcp/dist/index.js"
      ]
    }
  }
}
```

## Requirements

- Node.js 24 or newer
- pnpm

## Build and run

```sh
pnpm install
pnpm build
pnpm start
```

The server communicates over MCP stdio. Configure your MCP host to launch
`node /absolute/path/to/tailscale-api-mcp/dist/index.js`, or install the package
and use the `tailscale-api-mcp` executable.

Incoming MCP requests are appended as JSON Lines to `./logs/requests.log`,
relative to the server's working directory. Entries include the complete
request parameters, so treat this file as potentially sensitive.

At startup it downloads the OpenAPI document from
`https://api.tailscale.com/api/v2?outputOpenapiSchema=true`. Set
`TS_OPENAPI_URL` to use another compatible OpenAPI document. The original
document is cached at `~/.cache/tailscale-api-mcp/openapi.yaml`; set
`TS_MCP_CACHE` to change the cache directory. If fetching or saving the remote
document fails, a previously cached copy is used. Startup fails with a clear
error if neither remote nor cached content is available.

## MCP capabilities

### Tools

- **`list_tags`**: list API tags and the number of operations in each.
- **`search_operations`**: rank operations by keyword; optionally filter by
  exact tag and HTTP method.
- **`get_operation`**: inspect an operation's parameters, body, responses,
  inferred OAuth scope, and example curl command. `depth` limits nested detail.
- **`get_schema`**: list schema names or inspect one named component schema.
  References remain as `$ref`; `depth` limits nested detail.
- **`required_scopes`**: collect unique OAuth scopes for operation IDs and
  report unknown IDs.
- **`refresh_spec`**: reload the OpenAPI document and report operation IDs
  added or removed since the previous snapshot.

Tool results are returned as formatted JSON text. Unknown operation and schema
names are reported as MCP tool errors.

### Resource and prompt

- **`tailscale://guidance`** provides the spec title and curated guidance on
  authentication, errors, pagination, and Tailscale-specific API behavior.
- **`implement_operation`** creates an implementation prompt from an operation
  ID, including its scope, operation details, and the curated guidance.

## Development

```sh
pnpm test
```

The integration test builds the TypeScript server, starts it as a real stdio
MCP subprocess, and uses a local OpenAPI fixture. It does not require network
access to Tailscale or credentials.
