/**
 * 原「豆包改写 + DuckDuckGo/Bing HTML 抓取」链路，默认由环境关闭。
 * 仅作回退，避免与 PanHub HTTP 并行维护两套主路径。
 */
const axios = require("axios");
const cheerio = require("cheerio");

const SEARCH_TIMEOUT_MS = Number(process.env.SEARCH_TIMEOUT_MS || 8000);
const SEARCH_CONCURRENCY = Number(process.env.SEARCH_CONCURRENCY || 1);
const SEARCH_RETRY = Number(process.env.SEARCH_RETRY || 1);
const LINK_CHECK_TIMEOUT_MS = Number(process.env.LINK_CHECK_TIMEOUT_MS || 6000);
const VERIFY_LINKS = String(process.env.VERIFY_LINKS || "1").toLowerCase() !== "0";
const RESOURCE_LINK_ONLY = String(process.env.RESOURCE_LINK_ONLY || "1").toLowerCase() !== "0";

function normalizeDomain(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, "");
  } catch (_) {
    return "unknown";
  }
}

function unwrapSearchRedirect(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.includes("duckduckgo.com")) {
      const uddg = u.searchParams.get("uddg");
      if (uddg) return decodeURIComponent(uddg);
    }
    return rawUrl;
  } catch (_) {
    return rawUrl;
  }
}

function isLikelyUsableUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch (_) {
    return rawUrl.startsWith("magnet:") || rawUrl.startsWith("ed2k://");
  }
}

function isResourceLinkCandidate(item) {
  const u = String(item?.url || "").toLowerCase();
  const t = `${item?.title || ""} ${item?.snippet || ""}`.toLowerCase();
  const extSignals = [".torrent", ".mp4", ".mkv", ".avi", ".srt", ".ass", ".zip", ".rar", ".7z"];
  const textSignals = ["magnet", "torrent", "ed2k://", "download", "direct download", "资源下载", "种子"];
  if (u.startsWith("magnet:") || u.startsWith("ed2k://")) return true;
  if (extSignals.some((s) => u.includes(s))) return true;
  if (textSignals.some((s) => u.includes(s) || t.includes(s))) return true;
  return false;
}

function hasDownloadSignal(text = "") {
  const t = text.toLowerCase();
  const signals = [
    "download",
    "torrent",
    "magnet:",
    ".torrent",
    "ed2k://",
    "网盘",
    "资源",
    "在线播放",
    "watch",
    "public domain",
    "creative commons",
    "archive.org",
  ];
  return signals.some((s) => t.includes(s));
}

function legalDomainScore(url) {
  const allowList = [
    "archive.org",
    "wikimedia.org",
    "youtube.com",
    "vimeo.com",
    "ted.com",
    "nasa.gov",
    "loc.gov",
    "openculture.com",
    "publicdomainmovies.net",
  ];
  const d = normalizeDomain(url);
  if (allowList.some((a) => d.endsWith(a))) return 2;
  return 0;
}

function dedupeByUrl(items) {
  const seen = new Set();
  const output = [];
  for (const item of items) {
    if (!item.url || seen.has(item.url)) continue;
    seen.add(item.url);
    output.push(item);
  }
  return output;
}

function scoreCandidate(item) {
  const txt = `${item.title || ""} ${item.snippet || ""} ${item.url || ""}`;
  return legalDomainScore(item.url) * 10 + (hasDownloadSignal(txt) ? 3 : 0);
}

async function fetchDuckDuckGoResults(query, limit, ctx, trace) {
  const url = `https://duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const t0 = Date.now();
  if (ctx) ctx.counts.duckduckgo += 1;
  try {
    const resp = await axios.get(url, {
      timeout: SEARCH_TIMEOUT_MS,
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "text/html,application/xhtml+xml",
      },
      validateStatus: () => true,
    });
    const html = typeof resp.data === "string" ? resp.data : "";
    const $ = cheerio.load(html);
    const items = [];
    $(".result").each((_, el) => {
      if (items.length >= limit) return;
      const title = $(el).find(".result__a").text().trim();
      const href = $(el).find(".result__a").attr("href");
      const snippet = $(el).find(".result__snippet").text().trim();
      if (title && href) items.push({ title, url: href, snippet, sourceQuery: query });
    });
    trace(ctx, "search.duckduckgo", {
      query,
      url,
      ms: Date.now() - t0,
      httpStatus: resp.status,
      htmlChars: html.length,
      selectorResultNodes: $(".result").length,
      itemsParsed: items.length,
    });
    return items;
  } catch (err) {
    if (ctx) ctx.counts.duckduckgoErrors += 1;
    trace(ctx, "search.duckduckgo.error", {
      query,
      url,
      ms: Date.now() - t0,
      message: err.message,
      code: err.code,
    });
    throw err;
  }
}

async function fetchBingResults(query, limit, ctx, trace) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-Hans`;
  const t0 = Date.now();
  if (ctx) ctx.counts.bing += 1;
  try {
    const resp = await axios.get(url, {
      timeout: SEARCH_TIMEOUT_MS,
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "text/html,application/xhtml+xml",
      },
      validateStatus: () => true,
    });
    const html = typeof resp.data === "string" ? resp.data : "";
    const $ = cheerio.load(html);
    const items = [];
    $("li.b_algo").each((_, el) => {
      if (items.length >= limit) return;
      const a = $(el).find("h2 a");
      const title = a.text().trim();
      const href = a.attr("href");
      const snippet = $(el).find(".b_caption p").text().trim();
      if (title && href) items.push({ title, url: href, snippet, sourceQuery: query });
    });
    trace(ctx, "search.bing", {
      query,
      url,
      ms: Date.now() - t0,
      httpStatus: resp.status,
      htmlChars: html.length,
      selectorResultNodes: $("li.b_algo").length,
      itemsParsed: items.length,
    });
    return items;
  } catch (err) {
    if (ctx) ctx.counts.bingErrors += 1;
    trace(ctx, "search.bing.error", {
      query,
      url,
      ms: Date.now() - t0,
      message: err.message,
      code: err.code,
    });
    throw err;
  }
}

async function fetchWithFallback(query, limit, ctx, trace) {
  let lastErr = null;
  for (let i = 0; i <= SEARCH_RETRY; i += 1) {
    try {
      const ddg = await fetchDuckDuckGoResults(query, limit, ctx, trace);
      if (ddg.length) return ddg;
    } catch (e) {
      lastErr = e;
    }
  }
  trace(ctx, "search.fallbackToBing", { query, reason: lastErr?.message || "ddg-empty" });
  return fetchBingResults(query, limit, ctx, trace);
}

async function checkUrlReachable(url, ctx, trace) {
  const t0 = Date.now();
  try {
    const resp = await axios.get(url, {
      timeout: LINK_CHECK_TIMEOUT_MS,
      maxRedirects: 5,
      validateStatus: () => true,
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    const ok = resp.status >= 200 && resp.status < 400;
    trace(ctx, "search.linkCheck", { url, ms: Date.now() - t0, status: resp.status, ok });
    return { ok, status: resp.status };
  } catch (err) {
    trace(ctx, "search.linkCheck.error", { url, ms: Date.now() - t0, code: err.code, message: err.message });
    return { ok: false, status: null };
  }
}

/**
 * @param {{ normalizedIntent: string, finalQueries: string[], ctx: any, trace: Function }} args
 */
async function runLegacySerpSearch({ normalizedIntent, finalQueries, ctx, trace }) {
  const batches = [];
  for (let i = 0; i < finalQueries.length; i += SEARCH_CONCURRENCY) {
    const chunk = finalQueries.slice(i, i + SEARCH_CONCURRENCY);
    const partial = await Promise.all(
      chunk.map(async (q) => {
        try {
          return await fetchWithFallback(q, 10, ctx, trace);
        } catch (_) {
          return [];
        }
      })
    );
    batches.push(...partial);
  }

  const merged = dedupeByUrl(
    batches
      .flat()
      .map((x) => ({ ...x, url: unwrapSearchRedirect(x.url) }))
      .filter((x) => isLikelyUsableUrl(x.url))
  );

  const ranked = merged
    .map((x) => ({ ...x, score: scoreCandidate(x), domain: normalizeDomain(x.url) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 20);

  let verified = ranked;
  if (VERIFY_LINKS && ranked.length) {
    const checks = await Promise.all(ranked.map((r) => checkUrlReachable(r.url, ctx, trace)));
    verified = ranked
      .map((r, i) => ({ ...r, reachable: checks[i].ok, httpStatus: checks[i].status }))
      .filter((r) => r.reachable);
    trace(ctx, "search.verified", { before: ranked.length, after: verified.length });
    if (!verified.length) {
      verified = ranked.slice(0, 8).map((r) => ({ ...r, reachable: null, httpStatus: null }));
    }
  }

  let finalResults = verified;
  if (RESOURCE_LINK_ONLY) {
    finalResults = verified.filter((x) => isResourceLinkCandidate(x));
    trace(ctx, "search.resourceFilter", {
      enabled: true,
      before: verified.length,
      after: finalResults.length,
    });
  }

  return {
    normalizedIntent,
    searchQueries: finalQueries,
    results: finalResults,
    note: "legacy_serp：豆包改写 + DuckDuckGo/Bing HTML（回退用）",
  };
}

module.exports = { runLegacySerpSearch };
