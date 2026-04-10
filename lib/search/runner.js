const { searchPanhubHttp } = require("./providers/panhubHttp");
const { runLegacySerpSearch } = require("./providers/legacySerp");

function parseProviderChain(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function defaultChain() {
  const fromEnv = parseProviderChain(process.env.SEARCH_PROVIDER_CHAIN);
  if (fromEnv.length) return fromEnv;
  return ["panhub_http"];
}

function legacyEnabled() {
  return String(process.env.LEGACY_SERP_ENABLED || "0").toLowerCase() === "1";
}

/**
 * @param {{
 *  ctx: any,
 *  trace: Function,
 *  userQuery: string,
 *  normalizedIntent: string,
 *  finalQueries: string[],
 *  providerHint?: string[],
 * }} args
 */
async function runSearchProviders(args) {
  const { ctx, trace, userQuery, normalizedIntent, finalQueries, providerHint } = args;
  const traceFn = typeof trace === "function" ? trace : () => {};
  const keyword = (normalizedIntent || userQuery || "").trim() || userQuery;

  let chain = providerHint?.length ? providerHint : defaultChain();
  chain = chain.filter((name) => {
    if (name === "legacy_serp" && !legacyEnabled()) {
      traceFn(ctx, "search.provider.skip", { name, reason: "LEGACY_SERP_ENABLED!=1" });
      return false;
    }
    return true;
  });

  if (!chain.length) {
    chain = ["panhub_http"];
  }

  const attempts = [];
  let lastErr = null;

  for (const name of chain) {
    try {
      if (name === "panhub_http") {
        const t0 = Date.now();
        const results = await searchPanhubHttp({ keyword, ctx, trace: traceFn });
        attempts.push({ provider: name, ok: true, ms: Date.now() - t0, count: results.length });
        traceFn(ctx, "search.provider.done", { provider: name, count: results.length });
        if (results.length) {
          return {
            provider: name,
            normalizedIntent,
            searchQueries: finalQueries,
            results,
            note: "PanHub HTTP：调用 PANHUB_BASE_URL/api/search，与本地 panhub 项目同源逻辑。",
            attempts,
          };
        }
        traceFn(ctx, "search.provider.empty", { provider: name });
        continue;
      }

      if (name === "legacy_serp") {
        const t0 = Date.now();
        const payload = await runLegacySerpSearch({
          normalizedIntent,
          finalQueries,
          ctx,
          trace: traceFn,
        });
        attempts.push({
          provider: name,
          ok: true,
          ms: Date.now() - t0,
          count: payload.results?.length || 0,
        });
        traceFn(ctx, "search.provider.done", { provider: name, count: payload.results?.length || 0 });
        if (payload.results?.length) {
          return {
            provider: name,
            ...payload,
            attempts,
          };
        }
        continue;
      }

      traceFn(ctx, "search.provider.unknown", { name });
    } catch (err) {
      lastErr = err;
      attempts.push({ provider: name, ok: false, message: err.message, code: err.code });
      traceFn(ctx, "search.provider.error", { provider: name, message: err.message, code: err.code });
    }
  }

  const panhubMissing =
    lastErr?.code === "PANHUB_NOT_CONFIGURED" ||
    attempts.some((a) => a.code === "PANHUB_NOT_CONFIGURED");
  if (panhubMissing && legacyEnabled()) {
    traceFn(ctx, "search.provider.autoFallback", {
      to: "legacy_serp",
      reason: "PANHUB_BASE_URL 未配置或 PanHub 不可用",
    });
    try {
      const t0 = Date.now();
      const payload = await runLegacySerpSearch({
        normalizedIntent,
        finalQueries,
        ctx,
        trace: traceFn,
      });
      attempts.push({
        provider: "legacy_serp",
        ok: true,
        ms: Date.now() - t0,
        count: payload.results?.length || 0,
        via: "auto_fallback",
      });
      if (payload.results?.length) {
        return {
          provider: "legacy_serp",
          ...payload,
          attempts,
          note: `${payload.note || ""}（因未配置 PanHub 已自动回退 legacy）`,
        };
      }
    } catch (err) {
      attempts.push({
        provider: "legacy_serp",
        ok: false,
        message: err.message,
        via: "auto_fallback",
      });
    }
  }

  return {
    provider: "none",
    normalizedIntent,
    searchQueries: finalQueries,
    results: [],
    note: panhubMissing
      ? "PanHub 未就绪：请在 .env 设置 PANHUB_BASE_URL（并启动 panhub 服务），或设置 LEGACY_SERP_ENABLED=1 启用网页抓取回退。"
      : lastErr
        ? `所有搜索提供者均失败或未返回结果：${lastErr.message}`
        : "所有搜索提供者均未返回结果",
    attempts,
    lastError: lastErr ? lastErr.message : null,
  };
}

module.exports = {
  runSearchProviders,
  defaultChain,
  legacyEnabled,
  parseProviderChain,
};
