const fs = require("fs");
const path = require("path");
const { getAlistClient, normalizePath, AlistClient } = require("./alistClient");
const { getAria2Client } = require("./aria2Client");

const DATA_DIR = path.join(__dirname, "..", "data");
const STATE_FILE = path.join(DATA_DIR, "alist-watcher-state.json");

function safeMkdirp(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

function nowIso() {
  return new Date().toISOString();
}

function itemKey(dirPath, it) {
  const p = normalizePath(`${normalizePath(dirPath)}/${String(it?.name || "").trim()}`);
  const size = typeof it?.size === "number" ? it.size : "";
  const m = it?.modified || it?.mtime || it?.updated_at || "";
  return `${p}|${size}|${m}`;
}

function readState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return null;
    const raw = fs.readFileSync(STATE_FILE, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeState(state) {
  safeMkdirp(DATA_DIR);
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
}

class AlistWatcherManager {
  constructor() {
    this.watchers = new Map(); // id -> watcher
    this.timers = new Map(); // id -> interval handle
    this.jobs = new Map(); // jobId -> job
    this._seq = 1;

    this._restore();
  }

  _restore() {
    const s = readState();
    if (!s || typeof s !== "object") return;
    this._seq = Number.isFinite(s.seq) ? s.seq : 1;
    const shouldResume = [];
    if (Array.isArray(s.watchers)) {
      for (const w of s.watchers) {
        if (!w?.id) continue;
        const wantRunning = Boolean(w.running);
        this.watchers.set(w.id, { ...w, running: false });
        if (wantRunning) shouldResume.push(w.id);
      }
    }
    if (Array.isArray(s.jobs)) {
      for (const j of s.jobs) {
        if (!j?.id) continue;
        this.jobs.set(j.id, j);
      }
    }
    // 清理孤儿 job（对应 watcher 已不存在）
    for (const [jobId, job] of this.jobs.entries()) {
      if (!this.watchers.has(job?.watcherId)) {
        this.jobs.delete(jobId);
      }
    }
    for (const id of shouldResume) {
      try {
        this.resumeWatcher(id);
      } catch (_) {
        // ignore invalid watcher during restore
      }
    }
  }

  _persist() {
    writeState({
      seq: this._seq,
      watchers: Array.from(this.watchers.values()).map((w) => ({ ...w, running: Boolean(w.running) })),
      jobs: Array.from(this.jobs.values()),
    });
  }

  listWatchers() {
    return Array.from(this.watchers.values());
  }

  listJobs(limit = 50) {
    const arr = Array.from(this.jobs.values());
    arr.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    return arr.slice(0, limit);
  }

  startWatcher({
    dirPath,
    intervalMs = 5000,
    name = "",
    downloadMode = "aria2",
    recursive = false,
    skipExistingOnStart = false,
    aria2Options = {},
  }) {
    const id = `w${this._seq++}`;
    const watcher = {
      id,
      name: String(name || "").trim() || id,
      dirPath: normalizePath(dirPath),
      intervalMs: Math.max(2000, Number(intervalMs) || 5000),
      downloadMode: downloadMode === "none" ? "none" : "aria2",
      recursive: Boolean(recursive),
      skipExistingOnStart: Boolean(skipExistingOnStart),
      initialized: false,
      aria2Options: aria2Options && typeof aria2Options === "object" ? aria2Options : {},
      running: false,
      lastTickAt: "",
      lastError: "",
      seenKeys: {}, // key->firstSeenAt
      createdAt: nowIso(),
    };
    this.watchers.set(id, watcher);
    this._persist();
    this.resumeWatcher(id);
    return watcher;
  }

  stopWatcher(id) {
    const w = this.watchers.get(id);
    if (!w) throw new Error("watcher not found");
    const t = this.timers.get(id);
    if (t) clearInterval(t);
    this.timers.delete(id);
    w.running = false;
    this._persist();
    return w;
  }

  resumeWatcher(id) {
    const w = this.watchers.get(id);
    if (!w) throw new Error("watcher not found");
    if (this.timers.get(id)) return w;
    w.running = true;
    const tick = async () => {
      w.lastTickAt = nowIso();
      try {
        await this._tick(w);
        w.lastError = "";
      } catch (e) {
        w.lastError = String(e?.message || e);
      } finally {
        this._persist();
      }
    };
    // immediate tick
    tick();
    const handle = setInterval(tick, w.intervalMs);
    this.timers.set(id, handle);
    this._persist();
    return w;
  }

  deleteWatcher(id, opts = {}) {
    const removeJobs = opts.removeJobs !== false;
    this.stopWatcher(id);
    const ok = this.watchers.delete(id);
    if (removeJobs) {
      for (const [jobId, job] of this.jobs.entries()) {
        if (job?.watcherId === id) this.jobs.delete(jobId);
      }
    }
    this._persist();
    return ok;
  }

  clearHistory(watcherId = "") {
    const id = String(watcherId || "").trim();
    if (id) {
      const w = this.watchers.get(id);
      if (!w) throw new Error("watcher not found");
      w.seenKeys = {};
      if (w.skipExistingOnStart) {
        // 清历史后回到预热模式：只标记已存在文件，不重复入队历史任务
        w.initialized = false;
      }
      for (const [jobId, job] of this.jobs.entries()) {
        if (job?.watcherId === id) this.jobs.delete(jobId);
      }
      this._persist();
      return { scope: "watcher", watcherId: id };
    }
    for (const w of this.watchers.values()) {
      w.seenKeys = {};
      if (w.skipExistingOnStart) {
        w.initialized = false;
      }
    }
    this.jobs.clear();
    this._persist();
    return { scope: "all" };
  }

  async _tick(w) {
    const c = getAlistClient();
    if (!c.isConfigured()) throw new Error("ALIST_BASE_URL 未配置");
    if (!c.hasAuth()) throw new Error("缺少 Alist 鉴权（ALIST_TOKEN 或用户名密码）");

    const scanPaths = [normalizePath(w.dirPath)];
    if (w.recursive) {
      const rootListed = await c.fsList(w.dirPath, { page: 1, per_page: 200, refresh: true });
      for (const it of rootListed.items || []) {
        const name = String(it?.name || "").trim();
        if (!name) continue;
        if (Boolean(it?.is_dir)) {
          scanPaths.push(normalizePath(`${w.dirPath}/${name}`));
        }
      }
    }

    const warmupOnly = Boolean(w.skipExistingOnStart && !w.initialized);
    for (const currentPath of scanPaths) {
      const listed = await c.fsList(currentPath, { page: 1, per_page: 200, refresh: true });
      const items = listed.items || [];
      // 只处理文件（忽略目录）
      for (const it of items) {
        const isDir = Boolean(it?.is_dir);
        const name = String(it?.name || "").trim();
        if (!name || isDir) continue;

        const key = itemKey(currentPath, it);
        if (w.seenKeys[key]) continue;
        w.seenKeys[key] = nowIso();
        if (warmupOnly) continue;

        const fullPath = normalizePath(`${currentPath}/${name}`);
        const jobId = `j${this._seq++}`;
        const job = {
          id: jobId,
          watcherId: w.id,
          path: fullPath,
          name,
          size: it?.size,
          modified: it?.modified || it?.mtime || it?.updated_at || "",
          status: "queued",
          createdAt: nowIso(),
          updatedAt: nowIso(),
          raw_url: "",
          aria2Gid: "",
          error: "",
        };
        this.jobs.set(jobId, job);
        this._persist();

        await this._runJob(w, job);
      }
    }
    if (warmupOnly) {
      w.initialized = true;
      this._persist();
    }
  }

  async _runJob(w, job) {
    job.status = "running";
    job.updatedAt = nowIso();
    this._persist();

    try {
      const c = getAlistClient();
      const data = await c.fsGet(job.path, "");
      const rawUrl = AlistClient.extractDownloadUrl(data);
      job.raw_url = rawUrl || "";
      if (!rawUrl) {
        job.status = "failed";
        job.error = "未返回 raw_url（可能是目录/存储不支持直链/path 不正确）";
        job.updatedAt = nowIso();
        this._persist();
        return;
      }

      if (w.downloadMode === "none") {
        job.status = "ready";
        job.updatedAt = nowIso();
        this._persist();
        return;
      }

      const aria2 = getAria2Client();
      if (!aria2.isConfigured()) {
        job.status = "ready";
        job.error = "未配置 aria2（ARIA2_RPC_URL），仅生成 raw_url";
        job.updatedAt = nowIso();
        this._persist();
        return;
      }

      const gid = await aria2.addUri([rawUrl], w.aria2Options || {});
      job.aria2Gid = String(gid || "");
      job.status = "submitted";
      job.updatedAt = nowIso();
      this._persist();
    } catch (e) {
      job.status = "failed";
      job.error = String(e?.message || e);
      job.updatedAt = nowIso();
      this._persist();
    }
  }
}

const singleton = new AlistWatcherManager();

module.exports = {
  getAlistWatcherManager: () => singleton,
};

