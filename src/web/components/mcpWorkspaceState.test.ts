import { describe, expect, test } from "bun:test";
import { buildMcpHttpConfig, MCP_BEARER_PLACEHOLDER } from "./mcpWorkspaceState";

describe("MCP client config snippet", () => {
  test("includes a Bearer placeholder header when auth is required", () => {
    const snippet = buildMcpHttpConfig("https://bi.example.com:8443/mcp", true);
    expect(JSON.parse(snippet)).toEqual({
      mcpServers: {
        "fair-bi": {
          type: "streamable-http",
          url: "https://bi.example.com:8443/mcp",
          headers: { Authorization: "Bearer <FAIR_BI_MCP_TOKEN>" },
        },
      },
    });
    expect(MCP_BEARER_PLACEHOLDER).toBe("Bearer <FAIR_BI_MCP_TOKEN>");
    expect(snippet).not.toMatch(/Bearer [A-Za-z0-9]{32,}/);
  });

  test("omits the Authorization header in open local mode", () => {
    const snippet = buildMcpHttpConfig("http://127.0.0.1:3000/mcp", false);
    expect(JSON.parse(snippet)).toEqual({
      mcpServers: {
        "fair-bi": {
          type: "streamable-http",
          url: "http://127.0.0.1:3000/mcp",
        },
      },
    });
    expect(snippet).not.toContain("Authorization");
  });
});
