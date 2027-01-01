export const MCP_BEARER_PLACEHOLDER = "Bearer <FAIR_BI_MCP_TOKEN>";

export function buildMcpHttpConfig(endpoint: string, authRequired: boolean): string {
  return JSON.stringify(
    {
      mcpServers: {
        "fair-bi": {
          type: "streamable-http",
          url: endpoint,
          ...(authRequired
            ? { headers: { Authorization: MCP_BEARER_PLACEHOLDER } }
            : {}),
        },
      },
    },
    null,
    2
  );
}
