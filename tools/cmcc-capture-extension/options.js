const DEFAULT_BASE = "http://localhost:20500";
const STORAGE_KEY = "serverBaseUrl";

function normalizeBase(raw) {
  const s = String(raw || "").trim().replace(/\/$/, "");
  if (!s) return DEFAULT_BASE;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return DEFAULT_BASE;
    return `${u.protocol}//${u.host}`;
  } catch {
    return DEFAULT_BASE;
  }
}

function originPattern(base) {
  const u = new URL(base);
  return `${u.origin}/*`;
}

async function load() {
  const { [STORAGE_KEY]: v } = await chrome.storage.sync.get(STORAGE_KEY);
  document.getElementById("serverBaseUrl").value = normalizeBase(v);
}

async function save() {
  const status = document.getElementById("status");
  status.textContent = "";
  status.className = "";

  const base = normalizeBase(document.getElementById("serverBaseUrl").value);
  document.getElementById("serverBaseUrl").value = base;

  const pattern = originPattern(base);
  const localhostish =
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(base) ||
    base === DEFAULT_BASE;

  if (!localhostish) {
    const granted = await chrome.permissions.request({
      origins: [pattern],
    });
    if (!granted) {
      status.textContent = "未授予访问该地址的权限，无法保存为 " + pattern;
      status.className = "err";
      return;
    }
  }

  await chrome.storage.sync.set({ [STORAGE_KEY]: base });
  status.textContent = "已保存。上报接口：" + base + "/api/cmcc/capture-credential";
  status.className = "ok";
}

document.addEventListener("DOMContentLoaded", load);
document.getElementById("save").addEventListener("click", save);
