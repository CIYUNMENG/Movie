const path = require("path");
const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const axios = require("axios");

dotenv.config();

const { refreshCacheIfNeeded, getSkillBySlug, wrapWithSkill } = require("./lib/skills");
const { runSearchProviders, parseProviderChain } = require("./lib/search/runner");
const { getAlistClient, normalizePath, parseAlistUserInput, AlistClient } = require("./lib/alistClient");
const { getAlistWatcherManager } = require("./lib/alistWatcher");
const { readCredential, writeCredential, clearCredential, maskAuth } = require("./lib/cmccCredentialStore");
const { getAria2Client } = require("./lib/aria2Client");

const app = express();
const PORT = process.env.PORT || 20500;

app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const ARK_BASE_URL = process.env.ARK_BASE_URL || "https://ark.cn-beijing.volces.com/api/v3/responses";
const ARK_MODEL = process.env.ARK_MODEL || "doubao-seed-1-6-251015";
const ARK_API_KEY = (process.env.ARK_API_KEY || "").trim();
const ARK_TIMEOUT_MS = Number(process.env.ARK_TIMEOUT_MS || 45000);
const SEARCH_TIMEOUT_MS = Number(process.env.SEARCH_TIMEOUT_MS || 8000);
const CHAT_TOTAL_TIMEOUT_MS = Number(process.env.CHAT_TOTAL_TIMEOUT_MS || 90000);
const SKILL_INJECT_MAX_CHARS = Number(process.env.SKILL_INJECT_MAX_CHARS || 2500);

/** 当前实现说明：torrentclaw 等 SKILL 仅通过 SKILL.md 文本注入到豆包 prompt，不调用 TorrentClaw CLI/API。 */
const IMPL_NOTE =
  "SKILL 仅作为提示词注入；搜索默认走 PanHub HTTP（需单独启动 panhub 并配置 PANHUB_BASE_URL）。原 DuckDuckGo/Bing 抓取已封装为 legacy_serp，默认关闭（LEGACY_SERP_ENABLED=0）。";

function createDiagnosticsContext(enabled) {
  return {
    enabled: Boolean(enabled),
    trace: [],
    counts: { doubao: 0, duckduckgo: 0, duckduckgoErrors: 0, bing: 0, bingErrors: 0 },
  };
}

function limitSkillInjection(text) {
  if (typeof text !== "string") return "";
  if (text.length <= SKILL_INJECT_MAX_CHARS) return text;
  return `${text.slice(0, SKILL_INJECT_MAX_CHARS)}\n\n[SKILL 内容已截断以控制时延]`;
}

function trace(ctx, phase, detail = {}) {
  if (!ctx) return;
  const entry = { t: new Date().toISOString(), phase, ...detail };
  ctx.trace.push(entry);
  if (ctx.enabled) {
    console.log(`[diagnostics] ${phase}`, detail);
  }
}

function buildArkInput(text) {
  return [
    {
      role: "user",
      content: [
        {
          type: "input_text",
          text,
        },
      ],
    },
  ];
}

async function callDoubao(text, ctx, label = "doubao") {
  if (!ARK_API_KEY) {
    throw new Error("ARK_API_KEY 未配置，请在 .env 中设置");
  }

  const payload = {
    model: ARK_MODEL,
    input: buildArkInput(text),
  };

  const t0 = Date.now();
  try {
    const response = await axios.post(ARK_BASE_URL, payload, {
      headers: {
        Authorization: `Bearer ${ARK_API_KEY}`,
        "Content-Type": "application/json",
      },
      timeout: ARK_TIMEOUT_MS,
    });
    if (ctx) ctx.counts.doubao += 1;
    trace(ctx, label, {
      ok: true,
      ms: Date.now() - t0,
      promptChars: text.length,
      httpStatus: response.status,
    });
    return response.data;
  } catch (err) {
    trace(ctx, label, {
      ok: false,
      ms: Date.now() - t0,
      promptChars: text.length,
      httpStatus: err.response?.status,
      code: err.code,
      message: err.message,
    });
    if (err.response?.status === 401 || err.response?.status === 403) {
      throw new Error("ARK_API_KEY 已配置，但鉴权失败（401/403），请检查 key 是否正确或是否有模型权限");
    }
    if (err.code === "ECONNABORTED") {
      throw new Error(`调用豆包模型超时（>${ARK_TIMEOUT_MS}ms），请稍后重试`);
    }
    throw new Error(`调用豆包模型失败: ${err.message || "unknown error"}`);
  }
}

function extractOutputText(arkResp) {
  if (!arkResp || !Array.isArray(arkResp.output)) return "";
  const chunks = [];
  for (const item of arkResp.output) {
    if (!item || !Array.isArray(item.content)) continue;
    for (const c of item.content) {
      if (c && typeof c.text === "string") chunks.push(c.text);
    }
  }
  return chunks.join("\n").trim();
}

async function decideExecutionMode(userQuery, ctx) {
  const prompt = [
    "你是任务路由器。根据用户输入，判断是使用 prompt_chain 还是 agent。",
    "仅返回严格 JSON，不要任何额外文本。",
    '格式: {"mode":"prompt_chain|agent","reason":"..."}',
    "规则：",
    "1) 如果需要多步检索、信息汇总、外部搜索，返回 agent。",
    "2) 如果仅需简单问答或单步改写，返回 prompt_chain。",
    `用户输入: ${userQuery}`,
  ].join("\n");

  try {
    const raw = await callDoubao(prompt, ctx, "route.decideExecutionMode");
    const txt = extractOutputText(raw);
    trace(ctx, "route.parse", { outputChars: txt.length, preview: txt.slice(0, 280) });
    const parsed = JSON.parse(txt);
    if (parsed.mode === "prompt_chain" || parsed.mode === "agent") {
      return parsed;
    }
  } catch (e) {
    trace(ctx, "route.fallback", { reason: e.message || String(e) });
    // Fall back below
  }
  return {
    mode: "agent",
    reason: "默认降级到 agent，保证可完成多步搜索与汇总",
  };
}

async function rewriteSearchQueries(modelInput, intentFallback, ctx) {
  const prompt = [
    "把用户需求改写成适合全网搜索的关键词。",
    "要求：",
    "1) 语义适配不同提问方式，不得硬编码具体影片名。",
    "2) 搜索全网符合条件的内容，可从影视平台进行搜索，也可以从其他网站进行搜索。",
    "3) 返回严格 JSON：{\"queries\":[\"...\",\"...\"],\"normalized_intent\":\"...\"}",
    "4) queries 至少 3 条，不超过 6 条。",
    `用户输入: ${modelInput}`,
  ].join("\n");

  const raw = await callDoubao(prompt, ctx, "search.rewriteSearchQueries");
  const txt = extractOutputText(raw);
  trace(ctx, "search.parseQueries", { outputChars: txt.length, preview: txt.slice(0, 400) });
  const parsed = JSON.parse(txt);
  const queries = Array.isArray(parsed.queries) ? parsed.queries.filter(Boolean).slice(0, 6) : [];
  return {
    queries,
    normalizedIntent: parsed.normalized_intent || intentFallback,
  };
}

function parseProviderHintFromBody(body) {
  const raw = body?.searchProviders ?? body?.searchProviderChain;
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean);
  if (typeof raw === "string" && raw.trim()) return parseProviderChain(raw);
  return undefined;
}

async function runSearchAgent(userQuery, augment, ctx, options = {}) {
  const base = augment ? augment(userQuery) : userQuery;
  const modelInput = limitSkillInjection(base);
  trace(ctx, "search.augment", {
    usedSkillInject: Boolean(augment),
    userChars: userQuery.length,
    modelInputChars: modelInput.length,
    modelInputRawChars: base.length,
  });

  let normalizedIntent = userQuery;
  let finalQueries = [userQuery];
  try {
    const rewritten = await rewriteSearchQueries(modelInput, userQuery, ctx);
    normalizedIntent = rewritten.normalizedIntent || userQuery;
    finalQueries = (rewritten.queries?.length ? rewritten.queries : [userQuery]).slice(0, 3);
    trace(ctx, "search.finalQueries", { queries: finalQueries, normalizedIntent });
  } catch (e) {
    trace(ctx, "search.rewriteFailed", { error: e.message || String(e) });
    finalQueries = [userQuery];
  }

  const providerPayload = await runSearchProviders({
    ctx,
    trace,
    userQuery,
    normalizedIntent,
    finalQueries,
    providerHint: options.providerHint,
  });

  return {
    normalizedIntent: providerPayload.normalizedIntent,
    searchQueries: providerPayload.searchQueries,
    results: providerPayload.results || [],
    note: providerPayload.note,
    searchProvider: providerPayload.provider,
    searchAttempts: providerPayload.attempts || [],
    lastSearchError: providerPayload.lastError || null,
  };
}

app.post("/api/chat", async (req, res) => {
  try {
    const userInput = String(req.body?.message || "").trim();
    if (!userInput) return res.status(400).json({ error: "message 不能为空" });

    const debug =
      Boolean(req.body?.debug) ||
      String(req.headers["x-debug"] || "").toLowerCase() === "1" ||
      String(process.env.API_DEBUG || "").toLowerCase() === "1";
    const diag = createDiagnosticsContext(debug);

    const skillSlug = String(req.body?.skillSlug || req.body?.skill || "").trim();
    const skill = skillSlug ? getSkillBySlug(skillSlug) : null;
    if (skillSlug && !skill) {
      return res.status(400).json({ error: `未找到技能: ${skillSlug}` });
    }
    const augment = skill ? (text) => wrapWithSkill(skill, text) : null;

    trace(diag, "impl.capabilities", {
      implNote: IMPL_NOTE,
      torrentClawInvoked: false,
      skillInjectOnly: Boolean(skill),
    });

    const providerHint = parseProviderHintFromBody(req.body);

    const timedFlow = Promise.race([
      (async () => {
        const routeInput = limitSkillInjection(augment ? augment(userInput) : userInput);
        const route = await decideExecutionMode(routeInput, diag);
        const workflow = route.mode === "prompt_chain" ? "prompt_chain" : "agent";
        const agentPayload = await runSearchAgent(userInput, augment, diag, { providerHint });
        return { route, workflow, agentPayload, skill };
      })(),
      new Promise((_, reject) => {
        setTimeout(() => {
          reject(new Error(`总处理超时（>${CHAT_TOTAL_TIMEOUT_MS}ms）`));
        }, CHAT_TOTAL_TIMEOUT_MS);
      }),
    ]);

    const { route, workflow, agentPayload, skill: activeSkill } = await timedFlow;

    trace(diag, "done", {
      workflow,
      resultsCount: agentPayload?.results?.length ?? 0,
      counts: diag.counts,
    });

    const payload = {
      workflow,
      routeReason: route.reason || "",
      activeSkill: activeSkill
        ? { slug: activeSkill.slug, name: activeSkill.name, version: activeSkill.version }
        : null,
      compliance: {
        policy: "仅返回合法/可授权或公版资源线索，不提供侵权下载指导",
      },
      data: agentPayload,
    };

    if (debug) {
      payload.diagnostics = {
        implNote: IMPL_NOTE,
        tools: {
          torrentClawApi: false,
          torrentClawBinary: false,
          doubaoCalls: diag.counts.doubao,
          duckDuckGoRequests: diag.counts.duckduckgo,
          duckDuckGoErrors: diag.counts.duckduckgoErrors,
          bingRequests: diag.counts.bing,
          bingErrors: diag.counts.bingErrors,
          skillInjectMaxChars: SKILL_INJECT_MAX_CHARS,
          searchProvider: agentPayload?.searchProvider,
          searchAttempts: agentPayload?.searchAttempts,
          panhubBaseUrl: Boolean((process.env.PANHUB_BASE_URL || "").trim()),
        },
        trace: diag.trace,
      };
    }

    return res.json(payload);
  } catch (err) {
    return res.status(500).json({
      error: err.message || "服务内部错误",
      stageHint: "若 hasApiKey=true，优先检查上游鉴权/网络超时，而不是本地未配置",
    });
  }
});

app.get("/api/alist/status", (_, res) => {
  try {
    const c = getAlistClient();
    const base = process.env.ALIST_BASE_URL || "";
    res.json({
      ok: true,
      configured: c.isConfigured(),
      hasAuth: c.hasAuth(),
      baseUrl: base,
      basePreview: base ? `${base.slice(0, 12)}…` : "",
      hint: "path 须为 Alist 内已挂载存储下的文件路径，例如 /阿里云盘/电影/xxx.mkv；若粘贴本站文件页 http(s) 链接，服务端可自动提取 path",
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "alist status failed" });
  }
});

app.post("/api/alist/parse-input", (req, res) => {
  try {
    const input = String(req.body?.input ?? req.body?.path ?? "").trim();
    const parsed = parseAlistUserInput(input, process.env.ALIST_BASE_URL || "");
    if (!parsed.ok) {
      return res.status(400).json({ ok: false, error: parsed.error });
    }
    return res.json({
      ok: true,
      path: parsed.path,
      fromUrl: Boolean(parsed.fromUrl),
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "parse-input failed" });
  }
});

app.post("/api/alist/resolve", async (req, res) => {
  try {
    const c = getAlistClient();
    if (!c.isConfigured()) {
      return res.status(400).json({ error: "ALIST_BASE_URL 未配置" });
    }
    if (!c.hasAuth()) {
      return res.status(400).json({ error: "请配置 ALIST_TOKEN，或 ALIST_USERNAME + ALIST_PASSWORD" });
    }
    const filePath = String(req.body?.path || "").trim();
    if (!filePath) return res.status(400).json({ error: "path 不能为空（Alist 内文件路径，如 /挂载名/文件夹/文件.mkv）" });
    const password = String(req.body?.password || "").trim();

    const data = await c.fsGet(filePath, password);

    const rawUrl = AlistClient.extractDownloadUrl(data);
    const isDir = Boolean(data?.is_dir);
    return res.json({
      ok: true,
      path: normalizePath(filePath),
      isDir,
      name: data?.name,
      size: data?.size,
      raw_url: rawUrl,
      sign: data?.sign,
      data,
      note: rawUrl
        ? "raw_url 通常为临时直链，勿长期缓存；可交给 aria2 / IDM 下载。"
        : isDir
          ? "当前 path 为目录，无单文件 raw_url；请指向具体文件路径。"
          : "未返回 raw_url，请确认该存储支持直链或 path 正确。",
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "alist resolve failed" });
  }
});

app.post("/api/alist/resolve-batch", async (req, res) => {
  try {
    const c = getAlistClient();
    if (!c.isConfigured()) {
      return res.status(400).json({ error: "ALIST_BASE_URL 未配置" });
    }
    if (!c.hasAuth()) {
      return res.status(400).json({ error: "请配置 ALIST_TOKEN，或 ALIST_USERNAME + ALIST_PASSWORD" });
    }
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: "items 必须为非空数组" });
    const limited = items.slice(0, 20);
    const out = [];
    for (const it of limited) {
      const p = String(it?.path || "").trim();
      const pwd = String(it?.password || "").trim();
      if (!p) {
        out.push({ path: "", ok: false, error: "empty path" });
        continue;
      }
      try {
        const data = await c.fsGet(p, pwd);
        const rawUrl = AlistClient.extractDownloadUrl(data);
        out.push({
          path: normalizePath(p),
          ok: true,
          raw_url: rawUrl,
          isDir: Boolean(data?.is_dir),
          name: data?.name,
        });
      } catch (err) {
        out.push({ path: normalizePath(p), ok: false, error: err.message });
      }
    }
    return res.json({ ok: true, count: out.length, results: out });
  } catch (err) {
    return res.status(500).json({ error: err.message || "alist batch failed" });
  }
});

app.post("/api/alist/list", async (req, res) => {
  try {
    const c = getAlistClient();
    if (!c.isConfigured()) return res.status(400).json({ error: "ALIST_BASE_URL 未配置" });
    if (!c.hasAuth()) return res.status(400).json({ error: "请配置 ALIST_TOKEN，或 ALIST_USERNAME + ALIST_PASSWORD" });
    const dirPath = String(req.body?.path || "").trim() || "/";
    const password = String(req.body?.password || "").trim();
    const page = Number(req.body?.page || 1);
    const perPage = Number(req.body?.perPage || req.body?.per_page || 200);
    const refresh = Boolean(req.body?.refresh);
    const out = await c.fsList(dirPath, { password, page, perPage, refresh });
    return res.json({ ok: true, path: normalizePath(dirPath), total: out.total, items: out.items });
  } catch (err) {
    return res.status(500).json({ error: err.message || "alist list failed" });
  }
});

app.get("/api/alist/mounts", async (_, res) => {
  try {
    const c = getAlistClient();
    if (!c.isConfigured()) return res.status(400).json({ error: "ALIST_BASE_URL 未配置" });
    if (!c.hasAuth()) return res.status(400).json({ error: "请配置 ALIST_TOKEN，或 ALIST_USERNAME + ALIST_PASSWORD" });
    const out = await c.fsList("/", { page: 1, perPage: 200, refresh: true });
    const items = (out.items || []).filter((it) => Boolean(it?.is_dir)).map((it) => ({
      name: it?.name,
      path: normalizePath(`/${String(it?.name || "").trim()}`),
    }));
    return res.json({ ok: true, count: items.length, items });
  } catch (err) {
    return res.status(500).json({ error: err.message || "alist mounts failed" });
  }
});

app.post("/api/watcher/start", (req, res) => {
  try {
    const mgr = getAlistWatcherManager();
    const dirPath = String(req.body?.path || req.body?.dirPath || "").trim();
    if (!dirPath) return res.status(400).json({ error: "path 不能为空（目录路径，如 /移动云盘/收件箱）" });
    const intervalMs = Number(req.body?.intervalMs || 5000);
    const name = String(req.body?.name || "").trim();
    const downloadMode = String(req.body?.downloadMode || "aria2").trim();
    const recursive = String(req.body?.recursive ?? "0") === "1" || Boolean(req.body?.recursive);
    const skipExistingOnStart = String(req.body?.skipExistingOnStart ?? "0") === "1" || Boolean(req.body?.skipExistingOnStart);
    const aria2Options = req.body?.aria2Options && typeof req.body.aria2Options === "object" ? req.body.aria2Options : {};
    const w = mgr.startWatcher({ dirPath, intervalMs, name, downloadMode, recursive, skipExistingOnStart, aria2Options });
    return res.json({ ok: true, watcher: w });
  } catch (err) {
    return res.status(500).json({ error: err.message || "watcher start failed" });
  }
});

app.post("/api/watcher/stop", (req, res) => {
  try {
    const mgr = getAlistWatcherManager();
    const id = String(req.body?.id || "").trim();
    if (!id) return res.status(400).json({ error: "id 不能为空" });
    const w = mgr.stopWatcher(id);
    return res.json({ ok: true, watcher: w });
  } catch (err) {
    return res.status(500).json({ error: err.message || "watcher stop failed" });
  }
});

app.post("/api/watcher/resume", (req, res) => {
  try {
    const mgr = getAlistWatcherManager();
    const id = String(req.body?.id || "").trim();
    if (!id) return res.status(400).json({ error: "id 不能为空" });
    const w = mgr.resumeWatcher(id);
    return res.json({ ok: true, watcher: w });
  } catch (err) {
    return res.status(500).json({ error: err.message || "watcher resume failed" });
  }
});

app.post("/api/watcher/delete", (req, res) => {
  try {
    const mgr = getAlistWatcherManager();
    const id = String(req.body?.id || "").trim();
    if (!id) return res.status(400).json({ error: "id 不能为空" });
    const ok = mgr.deleteWatcher(id);
    return res.json({ ok: true, deleted: ok });
  } catch (err) {
    return res.status(500).json({ error: err.message || "watcher delete failed" });
  }
});

app.post("/api/watcher/clear-history", (req, res) => {
  try {
    const mgr = getAlistWatcherManager();
    const watcherId = String(req.body?.id || "").trim();
    const out = mgr.clearHistory(watcherId);
    return res.json({ ok: true, ...out });
  } catch (err) {
    return res.status(500).json({ error: err.message || "watcher clear-history failed" });
  }
});

app.get("/api/cmcc/discover-mounts", async (_, res) => {
  try {
    const c = getAlistClient();
    if (!c.isConfigured()) return res.status(400).json({ error: "ALIST_BASE_URL 未配置" });
    if (!c.hasAuth()) return res.status(400).json({ error: "请配置 ALIST_TOKEN，或 ALIST_USERNAME + ALIST_PASSWORD" });
    const out = await c.fsList("/", { page: 1, perPage: 200, refresh: true });
    const mounts = (out.items || [])
      .filter((it) => Boolean(it?.is_dir))
      .map((it) => ({
        name: String(it?.name || ""),
        path: normalizePath(`/${String(it?.name || "").trim()}`),
      }));
    const suggestions = mounts.filter((m) => /移动|139|cmcc|中国移动|云盘/i.test(m.name));
    return res.json({
      ok: true,
      mounts,
      suggestions,
      note:
        "如 suggestions 为空，且 mounts 仅一个目录，可直接使用该目录作为移动云盘根目录监听路径。",
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "cmcc discover failed" });
  }
});

function normalizeCmccAuthorization(raw) {
  const t = String(raw || "").trim();
  return t.replace(/^Basic\s+/i, "");
}

function cmccAdditionJson(cred) {
  return JSON.stringify({
    authorization: normalizeCmccAuthorization(cred.authorization || ""),
    root_folder_id: String(cred.rootFolderId || "/") || "/",
    type: "personal_new",
    cloud_id: String(cred.cloudId || ""),
    custom_upload_part_size: 0,
    report_real_size: true,
    use_large_thumbnail: false,
  });
}

async function alistAdminRequest(client, method, apiPath, body, params) {
  const headers = {
    "Content-Type": "application/json",
    ...(await client.authHeaders()),
  };
  const resp = await axios({
    method,
    url: `${client.base}${apiPath}`,
    headers,
    data: body,
    params,
    timeout: Number(process.env.ALIST_TIMEOUT_MS || 60000),
    validateStatus: () => true,
  });
  const payload = resp.data;
  if (payload?.code !== 200) {
    const msg = String(payload?.message || "");
    if (apiPath === "/api/admin/storage/enable" && /have enabled/i.test(msg)) {
      return payload?.data ?? null;
    }
    throw new Error(payload?.message || `${apiPath} failed HTTP ${resp.status}`);
  }
  return payload.data;
}

async function provisionCmccStorage(client, mountPathInput) {
  const cred = readCredential();
  if (!cred || !cred.authorization) {
    throw new Error("尚未捕获中国移动云盘授权，请先完成授权捕获");
  }
  const mountPath = normalizePath(String(mountPathInput || "").trim() || "/nas");
  const listData = await alistAdminRequest(client, "get", "/api/admin/storage/list");
  const content = Array.isArray(listData?.content) ? listData.content : [];
  const existingByPath = content.find((s) => s?.driver === "139Yun" && normalizePath(s?.mount_path) === mountPath);
  const existingAny = content.find((s) => s?.driver === "139Yun");
  const existing = existingByPath || null;
  const addJson = cmccAdditionJson(cred);

  if (existing) {
    const updateBody = {
      id: existing.id,
      mount_path: mountPath,
      order: Number(existing.order || 0),
      driver: "139Yun",
      cache_expiration: Number(existing.cache_expiration || 30),
      status: "work",
      addition: addJson,
      remark: existing.remark || "cmcc-auto",
      proxy_range: existing.proxy_range !== false,
      down_proxy_sign: existing.down_proxy_sign !== false,
      disable_index: Boolean(existing.disable_index),
      enable_sign: Boolean(existing.enable_sign),
      order_by: existing.order_by || "",
      order_direction: existing.order_direction || "",
      extract_folder: existing.extract_folder || "",
      web_proxy: Boolean(existing.web_proxy),
      down_proxy_url: existing.down_proxy_url || "",
      webdav_policy: existing.webdav_policy || "302_redirect",
    };
    await alistAdminRequest(client, "post", "/api/admin/storage/update", updateBody);
    await alistAdminRequest(client, "post", "/api/admin/storage/enable", null, { id: existing.id });
    return { created: false, id: existing.id, mountPath };
  }

  const createBody = {
    mount_path: mountPath,
    order: 0,
    driver: "139Yun",
    cache_expiration: 30,
    status: "work",
    addition: addJson,
    remark: existingAny ? "cmcc-auto-new" : "cmcc-auto",
    proxy_range: true,
    down_proxy_sign: true,
    disable_index: false,
    enable_sign: false,
    order_by: "",
    order_direction: "",
    extract_folder: "",
    web_proxy: false,
    down_proxy_url: "",
    webdav_policy: "302_redirect",
  };
  await alistAdminRequest(client, "post", "/api/admin/storage/create", createBody);
  const newListData = await alistAdminRequest(client, "get", "/api/admin/storage/list");
  const newContent = Array.isArray(newListData?.content) ? newListData.content : [];
  const created = newContent.find((s) => s?.driver === "139Yun" && normalizePath(s?.mount_path) === mountPath);
  if (created?.id) {
    await alistAdminRequest(client, "post", "/api/admin/storage/enable", null, { id: created.id });
    return { created: true, id: created.id, mountPath };
  }
  return { created: true, id: null, mountPath };
}

app.post("/api/cmcc/provision-storage", async (req, res) => {
  try {
    const c = getAlistClient();
    if (!c.isConfigured()) return res.status(400).json({ error: "ALIST_BASE_URL 未配置" });
    if (!c.hasAuth()) return res.status(400).json({ error: "请配置 ALIST_TOKEN，或 ALIST_USERNAME + ALIST_PASSWORD" });
    const mountPath = String(req.body?.mountPath || "").trim() || "/nas";
    const out = await provisionCmccStorage(c, mountPath);
    return res.json({
      ok: true,
      ...out,
      note: "已使用捕获到的授权创建/更新中国移动云盘存储，并启用该存储。",
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "cmcc provision-storage failed" });
  }
});

app.post("/api/cmcc/auto-setup", async (req, res) => {
  try {
    const c = getAlistClient();
    if (!c.isConfigured()) return res.status(400).json({ error: "ALIST_BASE_URL 未配置" });
    if (!c.hasAuth()) return res.status(400).json({ error: "请配置 ALIST_TOKEN，或 ALIST_USERNAME + ALIST_PASSWORD" });

    const out = await c.fsList("/", { page: 1, perPage: 200, refresh: true });
    const mounts = (out.items || [])
      .filter((it) => Boolean(it?.is_dir))
      .map((it) => ({
        name: String(it?.name || ""),
        path: normalizePath(`/${String(it?.name || "").trim()}`),
      }));

    let mountPath = normalizePath(String(req.body?.mountPath || "").trim());
    if (!req.body?.mountPath) mountPath = "";
    let provisionResult = null;
    if (!mountPath) {
      if (!mounts.length) {
        // 无任何挂载时，尝试用已捕获授权自动创建移动云盘存储
        try {
          provisionResult = await provisionCmccStorage(c, String(req.body?.provisionMountPath || "/nas"));
        } catch (e) {
          return res.status(400).json({
            error: `当前 Alist 无挂载，且自动创建存储失败：${String(e?.message || e)}`,
          });
        }
        const out2 = await c.fsList("/", { page: 1, perPage: 200, refresh: true });
        mounts.splice(
          0,
          mounts.length,
          ...(out2.items || [])
            .filter((it) => Boolean(it?.is_dir))
            .map((it) => ({
              name: String(it?.name || ""),
              path: normalizePath(`/${String(it?.name || "").trim()}`),
            }))
        );
      }
      const suggestions = mounts.filter((m) => /移动|139|cmcc|中国移动|云盘/i.test(m.name));
      if (suggestions.length === 1) {
        mountPath = suggestions[0].path;
      } else if (!suggestions.length && mounts.length === 1) {
        mountPath = mounts[0].path;
      } else {
        return res.status(400).json({
          error: "无法唯一识别中国移动云盘挂载路径，请传入 mountPath",
          mounts,
          suggestions,
        });
      }
    }

    // 校验 mountPath 可访问（根目录监听）
    await c.fsList(mountPath, { page: 1, perPage: 10, refresh: true });

    const mgr = getAlistWatcherManager();
    const clearHistory = String(req.body?.clearHistory ?? "0") === "1";
    const intervalMs = Number(req.body?.intervalMs || 5000);
    const name = String(req.body?.name || "cmcc-root-auto").trim();
    const downloadMode = String(req.body?.downloadMode || "aria2").trim();
    const aria2Options =
      req.body?.aria2Options && typeof req.body.aria2Options === "object" ? req.body.aria2Options : {};

    // 仅保留当前挂载路径 watcher：删掉其它 cmcc-root-auto（并清理其历史 jobs）
    for (const w of mgr.listWatchers()) {
      const samePath = normalizePath(w.dirPath) === mountPath;
      const sameName = String(w.name || "") === "cmcc-root-auto";
      if (samePath || sameName) {
        try {
          mgr.deleteWatcher(w.id, { removeJobs: true });
        } catch (_) {
          // ignore
        }
      }
    }

    const watcher = mgr.startWatcher({
      dirPath: mountPath,
      intervalMs,
      name,
      downloadMode,
      recursive: true,
      skipExistingOnStart: true,
      aria2Options,
    });

    if (clearHistory) {
      mgr.clearHistory(watcher.id);
    }

    return res.json({
      ok: true,
      mountPath,
      watcher,
      provisionResult,
      note:
        "已完成中国移动云盘根目录监听自动配置。请确保新资源被转存到该挂载目录下（或其子目录）以触发下载。",
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "cmcc auto-setup failed" });
  }
});

app.get("/api/cmcc/credential", (_, res) => {
  try {
    const c = readCredential();
    if (!c) return res.json({ ok: true, hasCredential: false });
    return res.json({
      ok: true,
      hasCredential: true,
      provider: "cmcc",
      capturedAt: c.capturedAt || "",
      sourceUrl: c.sourceUrl || "",
      authorizationMasked: maskAuth(c.authorization),
      hasCloudId: Boolean(c.cloudId),
      hasRootFolderId: Boolean(c.rootFolderId),
      note: "MVP 版本已支持授权自动捕获与保存。若 Alist 尚未挂载中国移动云盘，请使用该授权在 Alist 完成首次挂载，然后再点自动配置监听。",
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "cmcc credential read failed" });
  }
});

app.post("/api/cmcc/capture-credential", async (req, res) => {
  try {
    const auth = String(req.body?.authorization || "").trim();
    const cloudId = String(req.body?.cloudId || "").trim();
    const rootFolderId = String(req.body?.rootFolderId || "").trim();
    const sourceUrl = String(req.body?.sourceUrl || "").trim();
    if (!auth) return res.status(400).json({ error: "authorization 不能为空" });
    writeCredential({
      provider: "cmcc",
      authorization: auth,
      cloudId,
      rootFolderId,
      sourceUrl,
      capturedAt: new Date().toISOString(),
    });

    // 自动化链路：授权捕获后，立即尝试创建/更新存储并启用根目录 watcher。
    const auto = {
      attempted: true,
      provision: null,
      setup: null,
      error: "",
    };
    const autoMountPath = String(req.body?.autoMountPath || "/nas").trim() || "/nas";
    const autoDownloadMode = String(req.body?.autoDownloadMode || "aria2").trim() || "aria2";
    const autoIntervalMs = Number(req.body?.autoIntervalMs || 5000);
    try {
      const c = getAlistClient();
      if (!c.isConfigured()) throw new Error("ALIST_BASE_URL 未配置");
      if (!c.hasAuth()) throw new Error("缺少 Alist 鉴权（ALIST_TOKEN 或用户名密码）");

      const p = await provisionCmccStorage(c, autoMountPath);
      auto.provision = p;

      const mgr = getAlistWatcherManager();
      const mountPath = normalizePath(p.mountPath || autoMountPath);
      for (const w of mgr.listWatchers()) {
        const samePath = normalizePath(w.dirPath) === mountPath;
        const sameName = String(w.name || "") === "cmcc-root-auto";
        if (samePath || sameName) {
          try {
            mgr.deleteWatcher(w.id, { removeJobs: true });
          } catch (_) {
            // ignore
          }
        }
      }
      const watcher = mgr.startWatcher({
        dirPath: mountPath,
        intervalMs: Math.max(2000, autoIntervalMs || 5000),
        name: "cmcc-root-auto",
        downloadMode: autoDownloadMode === "none" ? "none" : "aria2",
        recursive: true,
        skipExistingOnStart: true,
        aria2Options: {},
      });
      auto.setup = { mountPath, watcherId: watcher.id, running: watcher.running };
    } catch (e) {
      auto.error = String(e?.message || e);
    }

    return res.json({
      ok: true,
      saved: true,
      authorizationMasked: maskAuth(auth),
      hasCloudId: Boolean(cloudId),
      hasRootFolderId: Boolean(rootFolderId),
      auto,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "cmcc capture failed" });
  }
});

app.post("/api/cmcc/clear-credential", (_, res) => {
  try {
    clearCredential();
    return res.json({ ok: true, cleared: true });
  } catch (err) {
    return res.status(500).json({ error: err.message || "cmcc clear failed" });
  }
});

app.get("/api/watcher/status", (req, res) => {
  try {
    const mgr = getAlistWatcherManager();
    const limit = Number(req.query?.limit || 50);
    const includeSeen = String(req.query?.includeSeen || "0") === "1";
    const watchersRaw = mgr.listWatchers();
    const watchers = watchersRaw.map((w) => {
      const seen = w?.seenKeys && typeof w.seenKeys === "object" ? w.seenKeys : {};
      if (includeSeen) {
        return { ...w, seenCount: Object.keys(seen).length };
      }
      const { seenKeys, ...rest } = w;
      return { ...rest, seenCount: Object.keys(seen).length };
    });
    return res.json({
      ok: true,
      watchers,
      jobs: mgr.listJobs(Number.isFinite(limit) ? limit : 50),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "watcher status failed" });
  }
});

app.get("/api/watcher/progress", async (req, res) => {
  try {
    const mgr = getAlistWatcherManager();
    const limit = Number(req.query?.limit || 20);
    const jobs = mgr.listJobs(Number.isFinite(limit) ? limit : 20);
    const aria2 = getAria2Client();

    if (!aria2.isConfigured()) {
      return res.json({
        ok: true,
        aria2Configured: false,
        jobs,
        note: "未配置 ARIA2_RPC_URL，返回 watcher job 基础信息。",
      });
    }

    const out = [];
    for (const j of jobs) {
      const row = { ...j, progress: null };
      const gid = String(j?.aria2Gid || "").trim();
      if (!gid) {
        out.push(row);
        continue;
      }
      try {
        const s = await aria2.call("aria2.tellStatus", [gid]);
        const completed = Number(s?.completedLength || 0);
        const total = Number(s?.totalLength || 0);
        const percent = total > 0 ? Math.round((completed * 10000) / total) / 100 : 0;
        row.progress = {
          status: s?.status || "",
          percent,
          downloadSpeed: Number(s?.downloadSpeed || 0),
          completedLength: completed,
          totalLength: total,
          path: Array.isArray(s?.files) && s.files[0] ? s.files[0].path || "" : "",
        };
      } catch (e) {
        row.progress = { status: "unknown", error: String(e?.message || e) };
      }
      out.push(row);
    }

    return res.json({
      ok: true,
      aria2Configured: true,
      jobs: out,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "watcher progress failed" });
  }
});

app.get("/api/cmcc/monitor", async (req, res) => {
  try {
    const mgr = getAlistWatcherManager();
    const limit = Number(req.query?.limit || 20);
    const jobs = mgr.listJobs(Number.isFinite(limit) ? limit : 20);
    const watchers = mgr.listWatchers().map((w) => {
      const seen = w?.seenKeys && typeof w.seenKeys === "object" ? w.seenKeys : {};
      const { seenKeys, ...rest } = w;
      return { ...rest, seenCount: Object.keys(seen).length };
    });
    const aria2 = getAria2Client();

    const data = {
      ok: true,
      watchers,
      jobs,
      aria2Configured: aria2.isConfigured(),
      aria2: {
        active: [],
        waiting: [],
        stopped: [],
      },
    };

    if (!aria2.isConfigured()) {
      data.note = "未配置 ARIA2_RPC_URL，仅返回 watcher 状态。";
      return res.json(data);
    }

    const [active, waiting, stopped] = await Promise.all([
      aria2.call("aria2.tellActive", []),
      aria2.call("aria2.tellWaiting", [0, 20]),
      aria2.call("aria2.tellStopped", [0, 20]),
    ]);

    function mapAria2Item(it) {
      const completed = Number(it?.completedLength || 0);
      const total = Number(it?.totalLength || 0);
      const percent = total > 0 ? Math.round((completed * 10000) / total) / 100 : 0;
      return {
        gid: String(it?.gid || ""),
        status: String(it?.status || ""),
        percent,
        downloadSpeed: Number(it?.downloadSpeed || 0),
        completedLength: completed,
        totalLength: total,
        path: Array.isArray(it?.files) && it.files[0] ? it.files[0].path || "" : "",
      };
    }

    data.aria2.active = Array.isArray(active) ? active.map(mapAria2Item) : [];
    data.aria2.waiting = Array.isArray(waiting) ? waiting.map(mapAria2Item) : [];
    data.aria2.stopped = Array.isArray(stopped) ? stopped.map(mapAria2Item) : [];
    data.aria2.summary = {
      active: data.aria2.active.length,
      waiting: data.aria2.waiting.length,
      stopped: data.aria2.stopped.length,
    };

    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: err.message || "cmcc monitor failed" });
  }
});

app.get("/api/skills", (_, res) => {
  try {
    const list = refreshCacheIfNeeded().map((s) => ({
      slug: s.slug,
      name: s.name,
      description: s.description,
      version: s.version,
      skillFile: path.basename(s.skillFile),
      requiresEnv: s.openclaw?.requires?.env || [],
      format: s.format,
    }));
    res.json({ skills: list });
  } catch (err) {
    res.status(500).json({ error: err.message || "skills load failed" });
  }
});

app.get("/api/skills/:slug", (req, res) => {
  try {
    const s = getSkillBySlug(req.params.slug);
    if (!s) return res.status(404).json({ error: "skill not found" });
    const includeBody = req.query.includeBody !== "0";
    res.json({
      slug: s.slug,
      name: s.name,
      description: s.description,
      version: s.version,
      frontmatter: s.frontmatter,
      openclaw: s.openclaw,
      origin: s.origin,
      body: includeBody ? s.body : undefined,
      skillFile: path.basename(s.skillFile),
      format: s.format,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "skill read failed" });
  }
});

app.get("/health", (_, res) => {
  let skillsCount = 0;
  try {
    skillsCount = refreshCacheIfNeeded().length;
  } catch (_) {
    skillsCount = 0;
  }
  res.json({
    ok: true,
    model: ARK_MODEL,
    arkTimeoutMs: ARK_TIMEOUT_MS,
    searchTimeoutMs: SEARCH_TIMEOUT_MS,
    chatTotalTimeoutMs: CHAT_TOTAL_TIMEOUT_MS,
    hasApiKey: Boolean(ARK_API_KEY),
    keyPreview: ARK_API_KEY ? `${ARK_API_KEY.slice(0, 4)}***${ARK_API_KEY.slice(-4)}` : "",
    skillsCount,
    searchProviderChain: process.env.SEARCH_PROVIDER_CHAIN || "panhub_http",
    legacySerpEnabled: String(process.env.LEGACY_SERP_ENABLED || "0").toLowerCase() === "1",
    panhubConfigured: Boolean((process.env.PANHUB_BASE_URL || "").trim()),
    alistConfigured: Boolean((process.env.ALIST_BASE_URL || "").trim()),
    alistAuth: Boolean(
      (process.env.ALIST_TOKEN || "").trim() ||
        ((process.env.ALIST_USERNAME || "").trim() && (process.env.ALIST_PASSWORD || "").length > 0)
    ),
  });
});

function startServer(port = PORT) {
  const server = app.listen(port, () => {
    const actualPort = server.address()?.port || port;
    console.log(`Server running on http://localhost:${actualPort}`);
  });
  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = { app, startServer };
