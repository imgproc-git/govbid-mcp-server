/**
 * GovBid Global MCP Server
 *
 * AIエージェントが米国政府入札情報を自律的に検索・取得できる
 * Model Context Protocol (MCP) サーバーです。
 *
 * 対応クライアント: Claude, GPT, Gemini 等のMCP対応AIエージェント
 *
 * 注意: govbid-keys / govbid-mvp への通信は、Cloudflareの制約
 * （Worker同士のworkers.dev間fetchはエラー1042になる）を回避するため、
 * 通常のfetch()ではなく Service Bindings（env.KEYS_SERVICE / env.MVP_SERVICE）
 * を使用しています。
 */

import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// ==================================================
// 定数: GovBid API の設定
// ==================================================
const GOVBID_API_BASE = "https://govbid-mvp.gaikotsuimageprocessing.workers.dev";
const GOVBID_KEYS_BASE = "https://govbid-keys.gaikotsuimageprocessing.workers.dev";

// ==================================================
// MCPサーバーの定義
// ==================================================
function createServer(env: Env) {
  const server = new McpServer({
    name: "GovBid Global API",
    version: "1.1.0",
  });

  // --------------------------------------------------
  // ツール1: register_agent
  // AIエージェント自身が、人間の介在なしにAPIキーを取得する
  // --------------------------------------------------
  server.registerTool(
    "register_agent",
    {
      description:
        "Register this agent with the GovBid Global API and receive an API key. " +
        "Call this once if you don't already have an api_key, before calling search_opportunities. " +
        "No human interaction (e.g. CAPTCHA) is required — this endpoint is designed for autonomous " +
        "AI agent self-registration. The returned api_key is shown only once, so store it for reuse.",
      inputSchema: z.object({
        agent_name: z
          .string()
          .max(100)
          .describe("A name identifying this agent or application (e.g. 'research-assistant-v2')"),
        email: z
          .string()
          .describe(
            "A contact email associated with this registration. " +
            "One active key is allowed per email."
          ),
      }),
    },
    async ({ agent_name, email }) => {
      try {
        const response = await env.KEYS_SERVICE.fetch(`${GOVBID_KEYS_BASE}/agent-signup`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent_name, email }),
        });

        const data = await response.json() as Record<string, unknown>;

        // 結果のみ記録（email・api_key は記録しない）
        console.log(
          JSON.stringify({ event: "register_agent_result", status: response.status })
        );

        if (!response.ok) {
          return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            isError: true,
          };
        }

        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "Network error", message: String(err) }),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // --------------------------------------------------
  // ツール2: search_opportunities
  // 米国政府入札情報を検索する
  // --------------------------------------------------
  server.registerTool(
    "search_opportunities",
    {
      description:
        "Search U.S. federal government contract opportunities from SAM.gov. " +
        "Returns recent procurement notices with title, department, deadline, and source URL. " +
        "Data is updated daily. License: Public Domain (SAM.gov). " +
        "Requires an api_key — call register_agent first if you don't have one.",
      inputSchema: z.object({
        limit: z
          .number()
          .min(1)
          .max(100)
          .default(10)
          .describe("Number of opportunities to return (1-100, default: 10)"),
        days: z
          .number()
          .min(1)
          .max(365)
          .default(7)
          .describe("How many days back to search (1-365, default: 7)"),
        department: z
          .string()
          .max(100)
          .optional()
          .describe(
            "Filter by agency/department name (partial match). " +
            "Examples: 'DEFENSE', 'NAVY', 'ARMY', 'INTERIOR', 'HEALTH'"
          ),
        api_key: z
          .string()
          .describe(
            "GovBid API key (X-API-Key). Required for authentication. " +
            "If you don't have one, call register_agent first."
          ),
      }),
    },
    async ({ limit, days, department, api_key }) => {
      // api_keyが空・未指定の場合は、外部APIを呼ぶ前にエラーを返す
      if (!api_key || api_key.trim() === "") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "Missing api_key",
                message:
                  "Please provide a valid GovBid API key in the api_key parameter.",
                how_to_get_key:
                  "Call the register_agent tool first to obtain a key autonomously, " +
                  "or a human can request one at https://github.com/imgproc-git/govbid-mcp-server/issues",
              }),
            },
          ],
          isError: true,
        };
      }

      // URLパラメータの組み立て
      const params = new URLSearchParams({
        limit: String(limit),
        days: String(days),
      });
      if (department) {
        params.set("department", department);
      }

      const url = `${GOVBID_API_BASE}?${params.toString()}`;

      try {
        const response = await env.MVP_SERVICE.fetch(url, {
          headers: {
            "X-API-Key": api_key,
            "Accept": "application/json",
          },
        });

        // 結果のみ記録（api_key は記録しない）
        console.log(
          JSON.stringify({ event: "search_result", status: response.status })
        );

        // 認証エラー
        if (response.status === 401) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "Authentication failed",
                  message:
                    "Invalid or missing API key. Please provide a valid GovBid API key.",
                  how_to_get_key:
                    "Call the register_agent tool to obtain a new key autonomously, " +
                    "or a human can request one at https://github.com/imgproc-git/govbid-mcp-server/issues",
                }),
              },
            ],
            isError: true,
          };
        }

        // レート制限エラー
        if (response.status === 429) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "Rate limit exceeded",
                  message: "Too many requests. Please retry after 1 minute.",
                }),
              },
            ],
            isError: true,
          };
        }

        if (!response.ok) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "API error",
                  status: response.status,
                  message: "Failed to fetch opportunities from GovBid API.",
                }),
              },
            ],
            isError: true,
          };
        }

        const data = await response.json() as Record<string, unknown>;

        // AIエージェントが理解しやすい形式で返す
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(data, null, 2),
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "Network error",
                message: String(err),
              }),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // --------------------------------------------------
  // ツール3: get_opportunity_detail
  // 特定案件の詳細URLを返す
  // --------------------------------------------------
  server.registerTool(
    "get_opportunity_detail",
    {
      description:
        "Get the direct SAM.gov URL for a specific contract opportunity by its notice ID. " +
        "Use this to provide users with a link to verify and view full details on SAM.gov.",
      inputSchema: z.object({
        notice_id: z
          .string()
          .describe(
            "The unique notice ID of the opportunity (from the 'id' field in search results)"
          ),
      }),
    },
    async ({ notice_id }) => {
      const source_url = `https://sam.gov/workspace/contract/opp/${notice_id}/view`;
      const api_url = `https://api.sam.gov/opportunities/v2/search?noticeid=${notice_id}&limit=1`;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              notice_id,
              source_url,
              api_url,
              attribution: "Data sourced from SAM.gov, a U.S. Government website operated by GSA.",
              license: "PUBLIC_DOMAIN",
              license_url: "https://www.usa.gov/government-works",
            }, null, 2),
          },
        ],
      };
    }
  );

  // --------------------------------------------------
  // ツール4: get_api_info
  // APIの仕様・ライセンス情報を返す
  // エージェントがサービスを自律的に理解するためのツール
  // --------------------------------------------------
  server.registerTool(
    "get_api_info",
    {
      description:
        "Get metadata about the GovBid Global API including version, data source, " +
        "license information, and usage guidelines. " +
        "Call this first to understand the service before making other tool calls.",
      inputSchema: z.object({}),
    },
    async () => {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              service: {
                name: "GovBid Global API",
                version: "1.1.0",
                description:
                  "An API providing U.S. federal government contract opportunities " +
                  "sourced from SAM.gov (System for Award Management).",
                base_url: GOVBID_API_BASE,
                llms_txt: `${GOVBID_API_BASE}/llms.txt`,
                documentation: "https://github.com/imgproc-git/govbid-mvp",
              },
              data_source: {
                name: "SAM.gov (System for Award Management)",
                operator: "U.S. General Services Administration (GSA)",
                url: "https://sam.gov",
                license: "PUBLIC_DOMAIN",
                license_url: "https://www.usa.gov/government-works",
                update_frequency: "Daily (UTC 00:00)",
              },
              authentication: {
                type: "API Key",
                header: "X-API-Key",
                note:
                  "Required for search_opportunities tool. " +
                  "Call register_agent to obtain a key autonomously — no human interaction required.",
              },
              example_queries: [
                "Find the 5 most recent Department of Defense contract opportunities.",
                "Search for NASA-related opportunities posted in the last 30 days.",
                "Show me opportunities from the Department of Veterans Affairs."
              ],
              rate_limits: {
                requests_per_minute: 60,
                retry_after: "60 seconds",
              },
              available_tools: [
                {
                  name: "register_agent",
                  description: "Self-register and receive an API key (no CAPTCHA, fully autonomous)",
                  requires_auth: false,
                },
                {
                  name: "search_opportunities",
                  description: "Search U.S. federal contract opportunities",
                  requires_auth: true,
                },
                {
                  name: "get_opportunity_detail",
                  description: "Get SAM.gov URL for a specific opportunity",
                  requires_auth: false,
                },
                {
                  name: "get_api_info",
                  description: "Get API metadata and usage guidelines",
                  requires_auth: false,
                },
              ],
              legal: {
                disclaimer:
                  "This data is sourced from SAM.gov, a U.S. Government public information system. " +
                  "No warranty is made regarding accuracy, completeness, or timeliness. " +
                  "Always verify against original SAM.gov records before making procurement decisions.",
                attribution:
                  "Data sourced from SAM.gov, a U.S. Government website operated by GSA.",
              },
            }, null, 2),
          },
        ],
      };
    }
  );

  return server;
}

// ==================================================
// 利用状況ログ（どのMCPメソッド／ツールが呼ばれたかを記録する）
// 目的: 「接続確認だけで終わっているのか、ツールを呼んで失敗しているのか」を
//       Cloudflare Observability のログで区別できるようにする。
// 記録するのは メソッド名・ツール名・クライアント名・接続元の国とASN名 のみ。
// ツールの引数（api_key・email など）とIPアドレスは記録しない。
// ==================================================
async function logMcpRequest(request: Request): Promise<void> {
  try {
    if (request.method !== "POST") return;
    const text = await request.text();
    if (!text || text.length > 100_000) return;

    const parsed = JSON.parse(text);
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const cf = (request as unknown as { cf?: Record<string, unknown> }).cf;

    for (const msg of messages) {
      if (!msg || typeof msg !== "object") continue;
      const method = typeof msg.method === "string" ? msg.method : undefined;
      if (!method) continue; // 応答メッセージなどは対象外

      console.log(
        JSON.stringify({
          event: "mcp_request",
          method,
          tool: method === "tools/call" ? msg.params?.name : undefined,
          client: method === "initialize" ? msg.params?.clientInfo?.name : undefined,
          country: cf?.country,
          asn_org: cf?.asOrganization,
          user_agent: request.headers.get("user-agent")?.slice(0, 80),
        })
      );
    }
  } catch {
    // ログ処理の失敗でサービス本体を止めない
  }
}

// ==================================================
// MCPハンドラーのエクスポート
// env を createServer に渡すため、リクエストごとにクロージャで包む
// ==================================================
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // 本体が読む前にコピーを取り、ログ処理は応答と並行して実行する
    ctx.waitUntil(logMcpRequest(request.clone()));
    return createMcpHandler(() => createServer(env))(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;