import { Type } from "@sinclair/typebox";
import {
  buildSearchCacheKey,
  DEFAULT_SEARCH_COUNT,
  MAX_SEARCH_COUNT,
  formatCliCommand,
  normalizeFreshness,
  readCachedSearchPayload,
  readConfiguredSecretString,
  readNumberParam,
  readProviderEnvValue,
  readStringParam,
  readStringArrayParam,
  resolveProviderWebSearchPluginConfig,
  resolveSearchCacheTtlMs,
  resolveSearchCount,
  resolveSearchTimeoutSeconds,
  resolveSiteName,
  setTopLevelCredentialValue,
  setProviderWebSearchPluginConfigValue,
  type SearchConfigRecord,
  type WebSearchProviderPlugin,
  type WebSearchProviderToolDefinition,
  withTrustedWebSearchEndpoint,
  wrapWebContent,
  writeCachedSearchPayload,
} from "openclaw/plugin-sdk/provider-web-search";

const TAVILY_SEARCH_ENDPOINT = "https://api.tavily.com/search";

type TavilyConfig = {
  searchDepth?: string;
  topic?: string;
  includeAnswer?: boolean | string;
};

type TavilySearchResult = {
  title: string;
  url: string;
  content: string;
  score: number;
  published_date?: string;
};

type TavilySearchResponse = {
  query: string;
  answer?: string;
  results: TavilySearchResult[];
  response_time: number;
};

function resolveTavilyConfig(searchConfig?: SearchConfigRecord): TavilyConfig {
  const tavily = searchConfig?.tavily;
  return tavily && typeof tavily === "object" && !Array.isArray(tavily)
    ? (tavily as TavilyConfig)
    : {};
}

function resolveTavilyApiKey(searchConfig?: SearchConfigRecord): string | undefined {
  return (
    readConfiguredSecretString(searchConfig?.apiKey, "tools.web.search.apiKey") ??
    readProviderEnvValue(["TAVILY_API_KEY"])
  );
}

function mapFreshnessToTimeRange(freshness?: string): string | undefined {
  if (!freshness) return undefined;
  switch (freshness) {
    case "day":
    case "24h":
      return "day";
    case "week":
      return "week";
    case "month":
      return "month";
    case "year":
      return "year";
    default:
      return undefined;
  }
}

async function runTavilySearch(params: {
  query: string;
  count: number;
  apiKey: string;
  timeoutSeconds: number;
  searchDepth?: string;
  topic?: string;
  includeAnswer?: boolean | string;
  includeDomains?: string[];
  excludeDomains?: string[];
  freshness?: string;
}): Promise<TavilySearchResponse> {
  const body: Record<string, unknown> = {
    api_key: params.apiKey,
    query: params.query,
    max_results: params.count,
    search_depth: params.searchDepth || "basic",
    topic: params.topic || "general",
    include_answer: params.includeAnswer === true || params.includeAnswer === "true",
  };

  const timeRange = mapFreshnessToTimeRange(params.freshness);
  if (timeRange) {
    body.time_range = timeRange;
  }
  if (params.includeDomains && params.includeDomains.length > 0) {
    body.include_domains = params.includeDomains;
  }
  if (params.excludeDomains && params.excludeDomains.length > 0) {
    body.exclude_domains = params.excludeDomains;
  }

  return withTrustedWebSearchEndpoint(
    {
      url: TAVILY_SEARCH_ENDPOINT,
      timeoutSeconds: params.timeoutSeconds,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
      },
    },
    async (res) => {
      if (!res.ok) {
        const detail = await res.text();
        throw new Error(`Tavily Search API error (${res.status}): ${detail || res.statusText}`);
      }
      return (await res.json()) as TavilySearchResponse;
    },
  );
}

export function createTavilyWebSearchProvider(): WebSearchProviderPlugin {
  return {
    id: "tavily",
    name: "Tavily",

    isAvailable(searchConfig) {
      return !!resolveTavilyApiKey(searchConfig);
    },

    toolDefinition(): WebSearchProviderToolDefinition {
      return {
        parameters: Type.Object({
          query: Type.String({ description: "Search query" }),
          count: Type.Optional(
            Type.Number({
              description: `Number of results (1-${MAX_SEARCH_COUNT}, default ${DEFAULT_SEARCH_COUNT})`,
            }),
          ),
          freshness: Type.Optional(
            Type.String({
              description: "Time filter: day, week, month, or year.",
            }),
          ),
          include_domains: Type.Optional(
            Type.Array(Type.String(), {
              description: "List of domains to include in search results.",
            }),
          ),
          exclude_domains: Type.Optional(
            Type.Array(Type.String(), {
              description: "List of domains to exclude from search results.",
            }),
          ),
        }),
      };
    },

    async execute(params, context) {
      const searchConfig = context.searchConfig;
      const apiKey = resolveTavilyApiKey(searchConfig);
      if (!apiKey) {
        return {
          results: [],
          error: `Tavily API key is not configured. ${formatCliCommand("openclaw config set tools.web.search.tavily.apiKey <key>")} or set TAVILY_API_KEY env var.`,
        };
      }

      const tavilyConfig = resolveTavilyConfig(searchConfig);
      const query = readStringParam(params, "query", { required: true });
      const count = resolveSearchCount(readNumberParam(params, "count"), searchConfig?.maxResults);
      const freshness = normalizeFreshness(readStringParam(params, "freshness"));
      const includeDomains = readStringArrayParam(params, "include_domains");
      const excludeDomains = readStringArrayParam(params, "exclude_domains");
      const timeoutSeconds = resolveSearchTimeoutSeconds(searchConfig);
      const cacheTtlMs = resolveSearchCacheTtlMs(searchConfig);

      const cacheKey = buildSearchCacheKey("tavily", query, { count, freshness });
      const cached = readCachedSearchPayload(cacheKey, cacheTtlMs);
      if (cached) {
        return cached;
      }

      const data = await runTavilySearch({
        query,
        count,
        apiKey,
        timeoutSeconds,
        searchDepth: tavilyConfig.searchDepth,
        topic: tavilyConfig.topic,
        includeAnswer: tavilyConfig.includeAnswer,
        includeDomains,
        excludeDomains,
        freshness,
      });

      const results = (data.results ?? []).map((r) => ({
        title: r.title ?? "",
        url: r.url ?? "",
        content: wrapWebContent(r.content ?? ""),
        siteName: resolveSiteName(r.url) || undefined,
        publishedDate: r.published_date,
      }));

      const payload = {
        results,
        ...(data.answer ? { answer: data.answer } : {}),
      };

      writeCachedSearchPayload(cacheKey, payload);
      return payload;
    },

    configCommands() {
      return {
        setApiKey: {
          label: "Set API Key",
          run(value, searchConfig) {
            setTopLevelCredentialValue(searchConfig, value);
          },
        },
        setSearchDepth: {
          label: "Set Search Depth",
          run(value, searchConfig) {
            setProviderWebSearchPluginConfigValue(searchConfig, "tavily", "searchDepth", value);
          },
        },
        setTopic: {
          label: "Set Topic",
          run(value, searchConfig) {
            setProviderWebSearchPluginConfigValue(searchConfig, "tavily", "topic", value);
          },
        },
      };
    },
  };
}
