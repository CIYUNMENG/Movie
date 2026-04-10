function tryDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch (_) {
    return "unknown";
  }
}

function dedupeByUrl(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    if (!it.url || seen.has(it.url)) continue;
    seen.add(it.url);
    out.push(it);
  }
  return out;
}

/**
 * 将 PanHub `/api/search` 返回的 data 规范为 Movie 统一结果结构。
 */
function normalizePanhubData(data) {
  if (!data) return [];
  const out = [];

  if (data.merged_by_type && typeof data.merged_by_type === "object") {
    for (const [type, links] of Object.entries(data.merged_by_type)) {
      if (!Array.isArray(links)) continue;
      for (const link of links) {
        if (!link?.url) continue;
        const note = link.note || "";
        out.push({
          title: `${type}${note ? `: ${note}` : ""}`,
          url: link.url,
          snippet: [note, link.password ? `pwd:${link.password}` : ""].filter(Boolean).join(" | "),
          domain: tryDomain(link.url),
          sourceQuery: "panhub",
          source: link.source || "panhub:merged",
          score: 0,
        });
      }
    }
  }

  if (Array.isArray(data.results)) {
    for (const r of data.results) {
      const title = r.title || "";
      const content = r.content || "";
      for (const L of r.links || []) {
        if (!L?.url) continue;
        out.push({
          title: title || L.url,
          url: L.url,
          snippet: [content, L.password ? `pwd:${L.password}` : ""].filter(Boolean).join(" | "),
          domain: tryDomain(L.url),
          sourceQuery: "panhub",
          source: r.channel || "panhub:tg",
          score: 0,
        });
      }
    }
  }

  return dedupeByUrl(out);
}

module.exports = { normalizePanhubData, tryDomain };
