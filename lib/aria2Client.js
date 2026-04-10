const axios = require("axios");

function normalizeUrl(u) {
  return String(u || "").trim().replace(/\/+$/, "");
}

class Aria2Client {
  constructor() {
    this.rpcUrl = normalizeUrl(process.env.ARIA2_RPC_URL);
    this.secret = String(process.env.ARIA2_RPC_SECRET || "").trim();
    this.timeoutMs = Number(process.env.ARIA2_TIMEOUT_MS || 20000);
  }

  isConfigured() {
    return Boolean(this.rpcUrl);
  }

  _tokenArg() {
    return this.secret ? `token:${this.secret}` : null;
  }

  async call(method, params = []) {
    if (!this.rpcUrl) throw new Error("未配置 ARIA2_RPC_URL");
    const token = this._tokenArg();
    const finalParams = token ? [token, ...params] : params;
    const resp = await axios.post(
      this.rpcUrl,
      {
        jsonrpc: "2.0",
        id: Date.now(),
        method,
        params: finalParams,
      },
      {
        timeout: this.timeoutMs,
        headers: { "Content-Type": "application/json" },
        validateStatus: () => true,
      }
    );
    if (resp.status >= 400) {
      throw new Error(`aria2 RPC HTTP ${resp.status}`);
    }
    const payload = resp.data;
    if (payload?.error) {
      throw new Error(payload.error.message || "aria2 RPC error");
    }
    return payload.result;
  }

  async addUri(uris, options = {}) {
    const arr = Array.isArray(uris) ? uris : [String(uris)];
    return await this.call("aria2.addUri", [arr, options]);
  }
}

const singleton = new Aria2Client();

module.exports = {
  Aria2Client,
  getAria2Client: () => singleton,
};

