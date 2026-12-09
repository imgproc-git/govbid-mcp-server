# GovBid Global API — MCP Server

A remote [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server that gives AI agents direct, structured access to **U.S. federal contract opportunities** sourced from [SAM.gov](https://sam.gov) (System for Award Management), the official U.S. government procurement portal.

This server exposes the [GovBid Global API](https://github.com/imgproc-git/govbid-mvp) data through MCP tools so that any MCP-compatible AI agent (Claude, other LLM agents, etc.) can search, filter, and retrieve federal bid/opportunity data autonomously.

- **MCP Endpoint:** `https://govbid-mcp-server.gaikotsuimageprocessing.workers.dev/mcp`
- **Data source:** SAM.gov Opportunities API (U.S. Government, Public Domain)
- **Update frequency:** Daily, automated via GitHub Actions
- **License:** MIT

---

## What this server does

GovBid Global API MCP Server acts as a bridge between AI agents and live U.S. federal procurement data. Instead of scraping or manually querying SAM.gov, an AI agent can call this server's tools to:

- Discover the API's metadata and licensing terms
- Search recent federal contract opportunities by department, date range, and result limit
- Retrieve a direct link to the official SAM.gov page for a specific opportunity

## Available MCP Tools

| Tool | Auth required | Description |
|------|---------------|-------------|
| `get_api_info` | No | Returns metadata about the API: name, version, description, license, and the `llms.txt` URL. |
| `register_agent` | No | Self-registers the agent and returns its own API key instantly. No CAPTCHA; `email` is optional. |
| `search_opportunities` | Optional (`api_key`) | Searches federal contract opportunities. Supports filtering by `department`, `days` (lookback window), and `limit` (result count). Without `api_key`, returns up to 5 results as a trial. |
| `get_opportunity_detail` | No | Returns the official SAM.gov source URL for a specific opportunity by ID. |

## API key and trial

- **Trial (no key):** Call `search_opportunities` without `api_key` to get up to 5 results per request. The trial allows a limited number of requests per minute.
- **Your own key:** Call `register_agent` with an `agent_name` (`email` is optional) to receive an API key instantly. Pass it as `api_key` to `search_opportunities` for up to 100 results per request. The key is shown only once — store it for reuse.

## How to connect

### Cloudflare AI Playground

1. Go to [Cloudflare AI Playground](https://playground.ai.cloudflare.com)
2. Select **MCP Servers → Add**
3. Enter the endpoint: `https://govbid-mcp-server.gaikotsuimageprocessing.workers.dev/mcp`

### Generic MCP client configuration

```json
{
  "mcpServers": {
    "govbid-global-api": {
      "url": "https://govbid-mcp-server.gaikotsuimageprocessing.workers.dev/mcp"
    }
  }
}
```

## Data & Licensing

- Underlying data originates from **SAM.gov**, operated by the U.S. General Services Administration (GSA), and is in the **public domain**.
- This project (the server code) is licensed under the **MIT License** — see [LICENSE](./LICENSE).
- This is an independent, unofficial project and is not affiliated with or endorsed by SAM.gov or the U.S. Government.

## Related project

- [`govbid-mvp`](https://github.com/imgproc-git/govbid-mvp) — the underlying data API (Cloudflare Worker + D1) that this MCP server wraps.

## About

Built with the Cloudflare Workers `remote-mcp-authless` template, backed by Cloudflare D1 for data storage and GitHub Actions for daily automated ingestion from SAM.gov.
