/**
 * Alist OpenAPI 客户端：登录获取 token，调用 /api/fs/get 获取 raw_url（直链）。
 * 文档参考：https://alist.nn.ci/guide/api/auth.html
 *
 * 说明：直链依赖你在 Alist 内已挂载存储且 path 为「挂载路径下的文件」；
 * 网盘分享链接需先转存到挂载后再用此处 path。
 */
const axios = require("axios");
const crypto = require("crypto");

function normalizeBase(url) {
  return String(url || "")
    .trim()
    .replace(/\/+$/, "");
}

function normalizePath(p) {
  if (!p || typeof p !== "string") return "/";
  let s = p.trim();
  if (!s.startsWith("/")) s = `/${s}`;
  return s.replace(/\/+/g, "/") || "/";
}

/**
 * 将用户输入转为 fs/get 可用的 path。
 * 非 http(s)：按路径处理。
 * 与 alistBaseUrl 同源的链接：从 pathname 提取（支持 Alist 部署在子路径下）。
 * 其他 http(s)（如百度/夸克分享页）：无法自动映射，返回 ok:false。
 */
function parseAlistUserInput(raw, alistBaseUrl) {
  const t = String(raw || "").trim();
  if (!t) return { ok: false, error: "输入为空" };
  if (!/^https?:\/\//i.test(t)) {
    return { ok: true, path: normalizePath(t), fromUrl: false };
  }
  let u;
  try {
    u = new URL(t);
  } catch {
    return { ok: false, error: "无效的 URL" };
  }
  const base = normalizeBase(alistBaseUrl);
  if (!base) {
    return { ok: false, error: "服务端未配置 ALIST_BASE_URL，无法从链接提取路径" };
  }
  let bu;
  try {
    bu = new URL(base);
  } catch {
    return { ok: false, error: "ALIST_BASE_URL 配置无效" };
  }
  if (u.origin !== bu.origin) {
    return {
      ok: false,
      error:
        "该链接不是当前配置的 Alist 站点。第三方网盘「分享页」无法自动变成挂载路径；请先在 Alist 里找到该文件，或粘贴你从本站地址栏复制的文件页 URL。",
    };
  }
  let p = u.pathname || "";
  const basePath =
    bu.pathname && bu.pathname !== "/" ? bu.pathname.replace(/\/+$/, "") : "";
  if (basePath) {
    if (!p.startsWith(basePath)) {
      return {
        ok: false,
        error:
          "该 URL 与配置的 Alist 根路径不一致。请使用包含站点子路径的完整文件页地址。",
      };
    }
    p = p.slice(basePath.length) || "/";
  }
  if (/^\/d\//i.test(p)) {
    return {
      ok: false,
      error:
        "Alist 的 /d/ 短链无法对应到 API 路径。请打开文件页后使用地址栏中带 /挂载名/... 的 URL，或直接填写路径。",
    };
  }
  if (p === "/" || p === "") {
    return { ok: false, error: "URL 中未包含文件路径。" };
  }
  try {
    p = normalizePath(decodeURIComponent(p));
  } catch {
    p = normalizePath(p);
  }
  return { ok: true, path: p, fromUrl: true };
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("hex");
}

class AlistClient {
  constructor() {
    this.base = normalizeBase(process.env.ALIST_BASE_URL);
    this.username = (process.env.ALIST_USERNAME || "").trim();
    this.password = process.env.ALIST_PASSWORD || "";
    this.staticToken = (process.env.ALIST_TOKEN || "").trim();
    this.useHashLogin = String(process.env.ALIST_PASSWORD_HASH_MODE || "0").toLowerCase() === "1";
    this.timeoutMs = Number(process.env.ALIST_TIMEOUT_MS || 60000);
    this._token = null;
    this._tokenAt = 0;
    this._tokenTtlMs = Number(process.env.ALIST_TOKEN_TTL_MS || 40 * 60 * 60 * 1000);
  }

  isConfigured() {
    return Boolean(this.base);
  }

  hasAuth() {
    return Boolean(this.staticToken || (this.username && this.password));
  }

  _authHeaders() {
    const t = this.getTokenSync();
    if (!t) return {};
    return { Authorization: t };
  }

  getTokenSync() {
    if (this.staticToken) return this.staticToken;
    if (this._token && Date.now() - this._tokenAt < this._tokenTtlMs) return this._token;
    return null;
  }

  async ensureToken() {
    if (this.staticToken) return this.staticToken;
    if (!this.username || !this.password) {
      throw new Error("未配置 ALIST_TOKEN，且缺少 ALIST_USERNAME / ALIST_PASSWORD");
    }
    if (this._token && Date.now() - this._tokenAt < this._tokenTtlMs) return this._token;

    const path = this.useHashLogin ? "/api/auth/login/hash" : "/api/auth/login";
    const body = this.useHashLogin
      ? {
          username: this.username,
          password: sha256Hex(`${this.password}-https://github.com/alist-org/alist`),
        }
      : {
          username: this.username,
          password: this.password,
        };

    const otp = (process.env.ALIST_OTP_CODE || "").trim();
    if (otp) body.otp_code = otp;

    const url = `${this.base}${path}`;
    const resp = await axios.post(url, body, {
      timeout: this.timeoutMs,
      headers: { "Content-Type": "application/json" },
      validateStatus: () => true,
    });

    const payload = resp.data;
    if (payload?.code !== 200 || !payload?.data?.token) {
      const msg = payload?.message || `HTTP ${resp.status}`;
      throw new Error(`Alist 登录失败: ${msg}`);
    }

    this._token = payload.data.token;
    this._tokenAt = Date.now();
    return this._token;
  }

  async authHeaders() {
    await this.ensureToken();
    return this._authHeaders();
  }

  invalidateToken() {
    this._token = null;
    this._tokenAt = 0;
  }

  /**
   * 获取文件/目录信息；文件通常含 raw_url。
   */
  async fsGet(filePath, password = "") {
    const headers = {
      "Content-Type": "application/json",
      ...(await this.authHeaders()),
    };
    const url = `${this.base}/api/fs/get`;
    const resp = await axios.post(
      url,
      { path: normalizePath(filePath), password: password || "" },
      { headers, timeout: this.timeoutMs, validateStatus: () => true }
    );

    const payload = resp.data;
    if (resp.status === 401) {
      this.invalidateToken();
      throw new Error("Alist 未授权（401），请检查 ALIST_TOKEN 或账号密码");
    }

    if (payload?.code !== 200) {
      throw new Error(payload?.message || `Alist fs/get 失败 HTTP ${resp.status}`);
    }

    return payload.data;
  }

  /**
   * 列出目录内容（用于 watcher 轮询检测新增）。
   * 兼容常见字段：content / files。
   */
  async fsList(dirPath, opts = {}) {
    const headers = {
      "Content-Type": "application/json",
      ...(await this.authHeaders()),
    };
    const url = `${this.base}/api/fs/list`;
    const body = {
      path: normalizePath(dirPath),
      password: String(opts.password || ""),
      page: Number.isFinite(opts.page) ? Number(opts.page) : 1,
      per_page: Number.isFinite(opts.per_page)
        ? Number(opts.per_page)
        : Number.isFinite(opts.perPage)
          ? Number(opts.perPage)
          : 200,
      refresh: Boolean(opts.refresh),
    };
    const resp = await axios.post(url, body, {
      headers,
      timeout: this.timeoutMs,
      validateStatus: () => true,
    });

    const payload = resp.data;
    if (resp.status === 401) {
      this.invalidateToken();
      throw new Error("Alist 未授权（401），请检查 ALIST_TOKEN 或账号密码");
    }
    if (payload?.code !== 200) {
      throw new Error(payload?.message || `Alist fs/list 失败 HTTP ${resp.status}`);
    }
    const data = payload.data || {};
    const items = Array.isArray(data.content)
      ? data.content
      : Array.isArray(data.files)
        ? data.files
        : [];
    return {
      raw: data,
      items,
      total: typeof data.total === "number" ? data.total : items.length,
    };
  }

  /**
   * 从 fs/get 的 data 中提取可下载地址（不同版本字段可能不同）。
   */
  static extractDownloadUrl(data) {
    if (!data || typeof data !== "object") return null;
    return (
      data.raw_url ||
      data.rawUrl ||
      data.url ||
      (typeof data.link === "string" ? data.link : null) ||
      null
    );
  }
}

const singleton = new AlistClient();

module.exports = {
  AlistClient,
  normalizePath,
  parseAlistUserInput,
  getAlistClient: () => singleton,
};
