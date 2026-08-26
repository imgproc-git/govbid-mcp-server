import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const GOVBID_API_BASE = "https://govbid-mvp.gaikotsuimageprocessing.workers.dev";

function createServer() {
  const server = new McpServer({
    name: "GovBid Global API",
    version: "1.0.0"
  });

  server.registerTool(
    "search_opportunities",
    {
      description: "Search U.S. federal government contract opportunities from SAM.gov.",
      inputSchema: z.object({
        limit: z.number().min(1).max(100).default(10),
        days: z.number().min(1).max(365).default(7),
        department: z.string().max(100).optional(),
        api_key: z.string()
      })
    },
    async ({ limit, days, department, api_key }) => {
      // api_keyが空・未指定の場合は、外部APIを呼ぶ前にエラーを返す
      if (!api_key || api_key.trim() === "") {
        return {
          content: [{ type: "text", text: '{"error":"Missing api_key. Please provide a valid GovBid API key."}' }],
          isError: true
        };
      }

      const params = new URLSearchParams({
        limit: String(limit),
        days: String(days)
      });
      if (department) {
        params.set("department", department);
      }
      const url = `${GOVBID_API_BASE}?${params.toString()}`;
      try {
        const response = await fetch(url, {
          headers: {
            "X-API-Key": api_key,
            "Accept": "application/json"
          }
        });
        if (response.status === 401) {
          return {
            content: [{ type: "text", text: '{"error":"Authentication failed. Please check your api_key."}' }],
            isError: true
          };
        }
        if (response.status === 429) {
          return {
            content: [{ type: "text", text: '{"error":"Rate limit exceeded"}' }],
            isError: true
          };
        }
        if (!response.ok) {
          return {
            content: [{ type: "text", text: `{"error":"API error","status":${response.status}}` }],
            isError: true
          };
        }
        const data = await response.json();
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }]
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: String(err) }],
          isError: true
        };
      }
    }
  );

  server.registerTool(
    "get_opportunity_detail",
    {
      description: "Get the direct SAM.gov URL for a specific contract opportunity.",
      inputSchema: z.object({
        notice_id: z.string()
      })
    },
    async ({ notice_id }) => {
      const result = {
        notice_id,
        source_url: "https://sam.gov/workspace/contract/opp/" + notice_id + "/view",
        api_url: "https://api.sam.gov/opportunities/v2/search?noticeid=" + notice_id + "&limit=1",
        attribution: "Data sourced from SAM.gov, a U.S. Government website operated by GSA.",
        license: "PUBLIC_DOMAIN"
      };
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
      };
    }
  );

  server.registerTool(
    "get_api_info",
    {
      description: "Get metadata about the GovBid Global API. Call this first.",
      inputSchema: z.object({})
    },
    async () => {
      const info = {
        service: {
          name: "GovBid Global API",
          version: "1.0.0",
          description: "An API providing U.S. federal government contract opportunities from SAM.gov.",
          base_url: GOVBID_API_BASE,
          llms_txt: GOVBID_API_BASE + "/llms.txt"
        },
        data_source: {
          name: "SAM.gov (System for Award Management)",
          operator: "U.S. General Services Administration (GSA)",
          license: "PUBLIC_DOMAIN",
          license_url: "https://www.usa.gov/government-works",
          update_frequency: "Daily (UTC 00:00)"
        },
        authentication: {
          type: "API Key",
          header: "X-API-Key"
        },
        rate_limits: {
          requests_per_minute: 60
        },
        legal: {
          disclaimer: "Always verify against original SAM.gov records before making procurement decisions.",
          attribution: "Data sourced from SAM.gov, a U.S. Government website operated by GSA."
        }
      };
      return {
        content: [{ type: "text", text: JSON.stringify(info, null, 2) }]
      };
    }
  );

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;