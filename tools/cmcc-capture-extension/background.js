const TARGETS = ["yun.139.com", "mcloud.139.com"];
const DEFAULT_BASE = "http://localhost:20500";
const STORAGE_KEY = "serverBaseUrl";

function hostMatch(urlStr) {
  try {
    const u = new URL(urlStr);
    return TARGETS.some((t) => u.hostname === t || u.hostname.endsWith(`.${t}`));
  } catch {
    return false;
  }
}

function findHeader(headers, name) {
  const n = String(name || "").toLowerCase();
  for (const h of headers || []) {
    if (String(h?.name || "").toLowerCase() === n) return String(h.value || "");
  }
  return "";
}

async function getCaptureEndpoint() {
  const { [STORAGE_KEY]: v } = await chrome.storage.sync.get(STORAGE_KEY);
  const base = String(v || DEFAULT_BASE)
    .trim()
    .replace(/\/$/, "");
  let normalized = DEFAULT_BASE;
  try {
    const u = new URL(base);
    if (u.protocol === "http:" || u.protocol === "https:") {
      normalized = `${u.protocol}//${u.host}`;
    }
  } catch {
    /* keep default */
  }
  return `${normalized}/api/cmcc/capture-credential`;
}

async function reportCredential(payload) {
  const endpoint = await getCaptureEndpoint();
  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    await chrome.storage.local.set({
      lastCapture: {
        ok: true,
        at: new Date().toISOString(),
        authorizationMasked: data.authorizationMasked || "",
        endpoint,
      },
    });
  } catch (e) {
    await chrome.storage.local.set({
      lastCapture: {
        ok: false,
        at: new Date().toISOString(),
        error: String(e?.message || e),
        endpoint,
      },
    });
  }
}

chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});

chrome.webRequest.onBeforeSendHeaders.addListener(
  async (details) => {
    if (!hostMatch(details.url)) return;
    const auth = findHeader(details.requestHeaders, "Authorization");
    if (!auth) return;

    const cloudId = findHeader(details.requestHeaders, "x-cloud-id");
    const rootFolderId = findHeader(details.requestHeaders, "x-root-folder-id");
    await reportCredential({
      authorization: auth,
      cloudId,
      rootFolderId,
      sourceUrl: details.url,
      capturedAt: new Date().toISOString(),
    });
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders"]
);
