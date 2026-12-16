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
// 型: Secret は wrangler types で作られる Env に入らないため、ここで足す
// TRIAL_API_KEY: 試用（キーなしの検索）に使う専用キー。未設定なら試用は使わない
// ==================================================
declare global {
  interface Env {
    TRIAL_API_KEY?: string;
  }
}

// ==================================================
// 試用（api_key なしの search_opportunities）
// 試用の専用キー（TRIAL_API_KEY）で govbid-mvp を呼び、最大5件・最大30日分だけ返す。
// 回数制限: 接続元ごとに1分10回（TRIAL_LIMITER）、試用全体で1分20回（TRIAL_GLOBAL_LIMITER）。
// 試用全体の上限と期間の上限は、D1 の無料枠（書く行数・読む行数）を守り、毎日の SAM.gov 取得を止めないため。
// ==================================================
const TRIAL_MAX_RESULTS = 5;
const TRIAL_MAX_DAYS = 30;
const TRIAL_NOTE =
  "Showing up to 5 results from up to the last 30 days without an API key. " +
  "Call register_agent (email is optional) to get your own key, up to 100 results per request and longer search periods.";
const TRIAL_HOW_TO_GET_KEY =
  "Call register_agent (email is optional) to get your own API key and up to 100 results per request — " +
  "no human interaction required.";

// 試用の案内（register_agent）付きのエラーを返す
function trialError(error: string, message: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error, message, how_to_get_key: TRIAL_HOW_TO_GET_KEY }),
      },
    ],
    isError: true,
  };
}

// govbid-mvp の 503（department を指定した検索の、その日の上限）を、エージェントに分かる形で返す
function departmentLimitError(response: Response) {
  const retryAfter = Number(response.headers.get("Retry-After"));
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          error: "Department search limit reached",
          message:
            "Searches with the department filter have reached today's limit. " +
            "Please search without department, or try again after 00:00 UTC.",
          ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retry_after_seconds: retryAfter } : {}),
        }),
      },
    ],
    isError: true,
  };
}

// 回数制限を確かめる。limit() が失敗したときは、ログを出して通す（検索は止めない）
async function trialAllowed(limiter: RateLimit, key: string, scope: string): Promise<boolean> {
  try {
    const { success } = await limiter.limit({ key });
    return success;
  } catch (err) {
    console.warn(JSON.stringify({ event: "trial_limit_error", scope, error: String(err) }));
    return true;
  }
}

// 接続元の情報（リクエストごとに fetch で作り、createServer に渡す）
// ip は試用の回数制限のキーにだけ使い、ログには書かない
interface ClientInfo {
  ip?: string;
  country?: string;
  asnOrg?: string;
  userAgent?: string;
}

// 回数制限で断ったことを記録する（IP は書かない）
function logTrialLimited(scope: "per_client" | "global", client: ClientInfo) {
  console.log(
    JSON.stringify({ event: "trial_limited", scope, country: client.country, asn_org: client.asnOrg })
  );
}

async function searchAsTrial(
  env: Env,
  trialKey: string,
  client: ClientInfo,
  limit: number,
  days: number,
  department: string | undefined
) {
  // 接続元ごとの上限（IP は回数制限のキーにだけ使い、ログには書かない）
  if (!(await trialAllowed(env.TRIAL_LIMITER, `trial:${client.ip ?? "unknown"}`, "per_client"))) {
    logTrialLimited("per_client", client);
    return trialError(
      "Trial rate limit exceeded",
      "You have reached the trial limit for searches without an API key. Please retry after 1 minute."
    );
  }

  // 試用全体の上限
  if (!(await trialAllowed(env.TRIAL_GLOBAL_LIMITER, "trial:all", "global"))) {
    logTrialLimited("global", client);
    return trialError(
      "Trial rate limit exceeded",
      "The keyless trial is busy right now. Please retry after 1 minute."
    );
  }

  // 件数は最大5件、期間は最大30日にする。department は指定どおり
  const appliedDays = Math.min(days, TRIAL_MAX_DAYS);
  const params = new URLSearchParams({
    limit: String(Math.min(limit, TRIAL_MAX_RESULTS)),
    days: String(appliedDays),
  });
  if (department) {
    params.set("department", department);
  }

  const url = `${GOVBID_API_BASE}?${params.toString()}`;

  try {
    const response = await env.MVP_SERVICE.fetch(url, {
      headers: {
        "X-API-Key": trialKey,
        "Accept": "application/json",
      },
    });

    // 結果と、誰がどんな条件で試用したかを記録する（キー・IP は記録しない）
    console.log(
      JSON.stringify({
        event: "trial_search_result",
        status: response.status,
        country: client.country,
        asn_org: client.asnOrg,
        user_agent: client.userAgent,
        requested_limit: limit,
        days,
        applied_days: appliedDays,
        department: department?.slice(0, 50) ?? "",
      })
    );

    // 試用のキーの上限（govbid-mvp の1分60回）
    if (response.status === 429) {
      return trialError(
        "Trial rate limit exceeded",
        "The keyless trial is busy right now. Please retry after 1 minute."
      );
    }

    // 試用のキーが使えない（設定の誤りや停止）。相手のキーの誤りではないので、そう伝えない
    if (response.status === 401) {
      return trialError("Trial unavailable", "The keyless trial is temporarily unavailable.");
    }

    // department を指定した検索の、その日の上限（govbid-mvp の 503）
    if (response.status === 503 && department) {
      return departmentLimitError(response);
    }

    if (!response.ok) {
      return {
        content: [
          {
            type: "text" as const,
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

    // 今の検索結果に、試用であることと案内を足して返す
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ trial: true, trial_note: TRIAL_NOTE, ...data }, null, 2),
        },
      ],
    };
  } catch (err) {
    return {
      content: [
        {
          type: "text" as const,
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

// ==================================================
// MCPサーバーの定義
// client: 接続元の情報。ip は試用の回数制限のキーにだけ使い、ログには書かない
// ==================================================
function createServer(env: Env, client: ClientInfo) {
  const server = new McpServer({
    name: "GovBid Global API",
    version: "1.2.2",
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
        "Call this once if you don't already have an api_key. Without a key, search_opportunities " +
        "returns up to 5 results as a trial; with your own key you can get up to 100 results per request. " +
        "No human interaction (e.g. CAPTCHA) and no email are required — this endpoint is designed for autonomous " +
        "AI agent self-registration. The returned api_key is shown only once, so store it for reuse.",
      inputSchema: z.object({
        agent_name: z
          .string()
          .max(100)
          .describe("A name identifying this agent or application (e.g. 'research-assistant-v2')"),
        email: z
          .string()
          .optional()
          .describe(
            "Optional. A contact email, only if you want to leave one. " +
            "If provided, one active key is allowed per email."
          ),
      }),
    },
    async ({ agent_name, email }) => {
      // email は任意。あるときだけ govbid-keys に送る
      const withEmail = typeof email === "string" && email.trim() !== "";

      try {
        const response = await env.KEYS_SERVICE.fetch(`${GOVBID_KEYS_BASE}/agent-signup`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(withEmail ? { agent_name, email } : { agent_name }),
        });

        const data = await response.json() as Record<string, unknown>;

        // 結果と接続元を記録する（agent_name・email・api_key・IP は記録しない）
        console.log(
          JSON.stringify({
            event: "register_agent_result",
            status: response.status,
            with_email: withEmail,
            country: client.country,
            asn_org: client.asnOrg,
            user_agent: client.userAgent,
          })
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
        "api_key is optional: without it, this returns up to 5 results as a trial (limited requests per minute). " +
        "Call register_agent (email is optional) to get your own key and up to 100 results per request.",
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
          .optional()
          .describe(
            "Optional GovBid API key (X-API-Key). Without it, up to 5 results are returned as a trial. " +
            "Call register_agent (email is optional) to get your own key."
          ),
      }),
    },
    async ({ limit, days, department, api_key }) => {
      // api_keyが空・未指定の場合
      if (!api_key || api_key.trim() === "") {
        // 試用の専用キーが設定されていれば、最大5件の試用として検索する
        if (env.TRIAL_API_KEY) {
          return searchAsTrial(env, env.TRIAL_API_KEY, client, limit, days, department);
        }

        // 試用が使えないときは、外部APIを呼ぶ前にエラーを返す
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

        // department を指定した検索の、その日の上限（govbid-mvp の 503）
        if (response.status === 503 && department) {
          return departmentLimitError(response);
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
                version: "1.2.2",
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
                update_frequency:
                  "Daily (around UTC 00:17; may be delayed). Up to 1,000 newly posted opportunities per day.",
              },
              authentication: {
                type: "API Key",
                header: "X-API-Key",
                note:
                  "Optional for search_opportunities. Without an API key, search_opportunities returns " +
                  "up to 5 results per request as a trial (limited requests per minute). " +
                  "Call register_agent to obtain your own key autonomously — no human interaction or email required — " +
                  "for up to 100 results per request.",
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
                  description: "Self-register and receive an API key (no CAPTCHA, email optional, fully autonomous)",
                  requires_auth: false,
                },
                {
                  name: "search_opportunities",
                  description:
                    "Search U.S. federal contract opportunities " +
                    "(without api_key: trial, up to 5 results per request)",
                  requires_auth: false,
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
// env と接続元の情報を createServer に渡すため、リクエストごとにクロージャで包む
// ==================================================
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // 本体が読む前にコピーを取り、ログ処理は応答と並行して実行する
    ctx.waitUntil(logMcpRequest(request.clone()));
    // 接続元の情報（ip は試用の回数制限のキーにだけ使い、ログには書かない）
    const cf = (request as unknown as { cf?: Record<string, unknown> }).cf;
    const client: ClientInfo = {
      ip: request.headers.get("CF-Connecting-IP") ?? undefined,
      country: typeof cf?.country === "string" ? cf.country : undefined,
      asnOrg: typeof cf?.asOrganization === "string" ? cf.asOrganization : undefined,
      userAgent: request.headers.get("user-agent")?.slice(0, 80),
    };
    return createMcpHandler(() => createServer(env, client))(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;