import SwaggerParser from "@apidevtools/swagger-parser";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

export const SPEC_URL =
  process.env.TS_OPENAPI_URL ??
  "https://api.tailscale.com/api/v2?outputOpenapiSchema=true";
/** Override the default on-disk OpenAPI cache directory with TS_MCP_CACHE. */
const CACHE_DIR = process.env.TS_MCP_CACHE ?? join(homedir(), ".cache", "tailscale-api-mcp");
const CACHE_FILE = join(CACHE_DIR, "openapi.yaml");
const METHODS = ["get", "put", "post", "delete", "patch", "options", "head"] as const;

/** A normalized operation extracted from an OpenAPI path and HTTP method. */
export interface Operation {
  operationId: string;
  method: string;
  path: string;
  summary: string;
  description: string;
  tags: string[];
  scope?: string;
  parameters: unknown[];
  requestBody?: unknown;
  responses: unknown;
}

/** Parsed OpenAPI document plus indexes used by the MCP tools. */
export interface Spec {
  hash: string;
  raw: any;
  info: any;
  operations: Operation[];
  byId: Map<string, Operation>;
  schemas: Record<string, any>;
  tags: { name: string; description: string }[];
}

/**
 * Fetch the configured OpenAPI document and cache its original text.
 * If fetching or caching fails, use the last saved document so the server can start offline.
 */
async function fetchText(): Promise<string> {
  try {
    const res = await fetch(SPEC_URL, { headers: { accept: "application/yaml, application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(CACHE_FILE, text);
    return text;
  } catch (err) {
    // Fall back to the last cached copy when offline
    try {
      return await readFile(CACHE_FILE, "utf8");
    } catch {
      throw new Error(`Could not fetch spec (${(err as Error).message}) and no cache exists`);
    }
  }
}

/**
 * Parse the OpenAPI document into tool-friendly operations and indexes.
 * Component schemas are cloned before dereferencing so get_schema can preserve their $ref values.
 */
export async function loadSpec(): Promise<Spec> {
  const text = await fetchText();
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
  const doc = parse(text);
  // Keep component schemas un-dereferenced so they can be returned by name
  const schemas = structuredClone(doc.components?.schemas ?? {});
  const raw: any = await SwaggerParser.dereference(structuredClone(doc), {
    dereference: { circular: "ignore" },
  } as any);

  const operations: Operation[] = [];
  for (const [path, item] of Object.entries<any>(raw.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      const description: string = op.description ?? "";
      operations.push({
        operationId: op.operationId ?? `${method} ${path}`,
        method: method.toUpperCase(),
        path,
        summary: op.summary ?? "",
        description,
        tags: op.tags ?? [],
        scope: /OAuth Scope:\s*`([^`]+)`/.exec(description)?.[1],
        parameters: [...(item.parameters ?? []), ...(op.parameters ?? [])],
        requestBody: op.requestBody,
        responses: op.responses,
      });
    }
  }
  return {
    hash,
    raw,
    info: raw.info,
    operations,
    byId: new Map(operations.map((o) => [o.operationId, o])),
    schemas,
    tags: (raw.tags ?? []).map((t: any) => ({ name: t.name, description: (t.description ?? "").trim() })),
  };
}

/**
 * Rank operations by token overlap in their ID, summary/path, and description.
 * Tag and method filters are exact matches (case-insensitive for tags).
 */
export function search(spec: Spec, query: string, filter: { tag?: string; method?: string } = {}) {
  const terms = query.toLowerCase().split(/\W+/).filter(Boolean);
  return spec.operations
    .filter((o) => !filter.tag || o.tags.some((t) => t.toLowerCase() === filter.tag!.toLowerCase()))
    .filter((o) => !filter.method || o.method === filter.method.toUpperCase())
    .map((o) => {
      const id = o.operationId.toLowerCase();
      const head = `${o.summary} ${o.path}`.toLowerCase();
      const body = o.description.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (id.includes(t)) score += 3;
        if (head.includes(t)) score += 2;
        if (body.includes(t)) score += 1;
      }
      return { o, score };
    })
    .filter((x) => !terms.length || x.score > 0)
    .sort((a, b) => b.score - a.score);
}

/** Return a copy with nested arrays and objects shortened at the requested depth. */
export function limitDepth(value: any, depth: number): any {
  if (depth < 0) return "…";
  if (Array.isArray(value)) return value.map((v) => limitDepth(v, depth - 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, limitDepth(v, depth - 1)]));
  }
  return value;
}

/** Build a basic authenticated curl command for an API operation. */
export function curlExample(op: Operation): string {
  const url = `https://api.tailscale.com/api/v2${op.path.replace(/\{tailnet\}/, "-")}`;
  const body = ["POST", "PUT", "PATCH"].includes(op.method) ? ` \\\n  -H "Content-Type: application/json" -d '{}'` : "";
  return `curl -X ${op.method} -H "Authorization: Bearer $TS_TOKEN"${body} \\\n  "${url}"`;
}
