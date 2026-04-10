const axios = require("axios");
const { normalizePanhubData } = require("../panhubNormalize");

/**
 * 调用本地或远程 PanHub Nuxt 服务暴露的 POST /api/search（与 panhub 项目一致）。
 * 需配置 PANHUB_BASE_URL，例如 http://127.0.0.1:3000
 */
async function searchPanhubHttp({ keyword, ctx, trace: traceFn }) {
  const trace = typeof traceFn === "function" ? traceFn : () => {};
  const base = (process.env.PANHUB_BASE_URL || "").replace(/\/$/, "");
  if (!base) {
    const err = new Error("PANHUB_BASE_URL 未配置");
    err.code = "PANHUB_NOT_CONFIGURED";
    throw err;
  }

  const searchPath = process.env.PANHUB_SEARCH_PATH || "/api/search";
  const url = `${base}${searchPath.startsWith("/") ? "" : "/"}${searchPath}`;
  const timeout = Number(process.env.PANHUB_TIMEOUT_MS || 120000);

  const headers = {
    "Content-Type": "application/json",
    "User-Agent": "MovieSearchBridge/1.0",
  };
  const cookie = (process.env.PANHUB_AUTH_COOKIE || "").trim();
  if (cookie) headers.Cookie = cookie;

  const body = {
    kw: keyword,
    res: process.env.PANHUB_RES || "merged_by_type",
    src: process.env.PANHUB_SRC || "plugin",
    conc: Number(process.env.PANHUB_CONC || 8),
    refresh: String(process.env.PANHUB_REFRESH || "").toLowerCase() === "true",
  };

  const t0 = Date.now();
  const resp = await axios.post(url, body, {
    headers,
    timeout,
    validateStatus: () => true,
  });

  trace(ctx, "search.panhub.http", {
    url,
    ms: Date.now() - t0,
    httpStatus: resp.status,
    keywordChars: String(keyword || "").length,
  });

  if (resp.status >= 400) {
    const err = new Error(`PanHub 返回 HTTP ${resp.status}`);
    err.code = "PANHUB_HTTP_ERROR";
    throw err;
  }

  const payload = resp.data;
  if (!payload || typeof payload !== "object") {
    const err = new Error("PanHub 响应格式异常");
    err.code = "PANHUB_BAD_JSON";
    throw err;
  }

  if (payload.code !== 0 && payload.code !== undefined) {
    const err = new Error(payload.message || `PanHub code=${payload.code}`);
    err.code = "PANHUB_BUSINESS_ERROR";
    throw err;
  }

  return normalizePanhubData(payload.data);
}

module.exports = { searchPanhubHttp };
