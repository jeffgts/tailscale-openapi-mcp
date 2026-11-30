// Curated pitfalls the OpenAPI document does not capture well.
export const HINTS: Record<string, string> = {
  tailnet: 'The `{tailnet}` path parameter accepts "-" to mean the default tailnet of the credential.',
  pagination: "The API does not paginate; all results are returned at once.",
  devices:
    "List devices supports `fields=all|default` and `<field>=<value>` exact-match filters (ANDed). Complex objects such as clientConnectivity cannot be filtered.",
  mergePatch:
    "Batch device-attribute updates use JSON Merge Patch (RFC 7396): a `null` value deletes the attribute. Attributes must be in the `custom:` namespace.",
  auth: "Use `Authorization: Bearer <token>` or HTTP Basic with the token as username and an empty password. OAuth client secrets start with `tskey-client-`; API tokens with `tskey-api-`.",
  errors: 'Errors return `{"message": "..."}` with standard HTTP status codes.',
  stability: "Endpoints are stable, but the OpenAPI document itself may change or break without notice.",
};
