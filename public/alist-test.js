const pathEl = document.getElementById("path");
const pwdEl = document.getElementById("pwd");
const btnResolve = document.getElementById("btnResolve");
const btnStatus = document.getElementById("btnStatus");
const btnCopy = document.getElementById("btnCopy");
const statusLine = document.getElementById("statusLine");
const resultBox = document.getElementById("resultBox");
const rawUrlEl = document.getElementById("rawUrl");
const fullJsonEl = document.getElementById("fullJson");

let lastPayload = null;

function setStatus(text, kind) {
  statusLine.hidden = false;
  statusLine.textContent = text;
  statusLine.className = `status-line ${kind || ""}`;
}

btnStatus.addEventListener("click", async () => {
  setStatus("检查中…", "");
  try {
    const r = await fetch("/api/alist/status");
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || "请求失败");
    setStatus(
      `已配置 Alist：${d.configured ? "是" : "否"}，鉴权：${d.hasAuth ? "已配置" : "未配置"}。`,
      d.configured && d.hasAuth ? "ok" : ""
    );
  } catch (e) {
    setStatus(String(e.message), "err");
  }
});

btnResolve.addEventListener("click", async () => {
  const raw = pathEl.value.trim();
  if (!raw) {
    setStatus("请填写 Alist 文件路径。", "err");
    return;
  }

  let filePath = raw;
  if (/^https?:\/\//i.test(raw)) {
    setStatus("正在解析链接…", "");
    try {
      const pr = await fetch("/api/alist/parse-input", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: raw }),
      });
      const pd = await pr.json();
      if (!pr.ok) throw new Error(pd.error || "无法从链接得到路径");
      filePath = pd.path;
      pathEl.value = filePath;
      setStatus(`已从本站 URL 提取 path：${filePath}`, "ok");
    } catch (e) {
      setStatus(e.message || "解析失败", "err");
      resultBox.hidden = true;
      return;
    }
  }

  btnResolve.disabled = true;
  setStatus("请求中…", "");
  resultBox.hidden = true;
  lastPayload = null;

  try {
    const resp = await fetch("/api/alist/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: filePath, password: pwdEl.value || "" }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || "请求失败");

    lastPayload = data;
    rawUrlEl.value = data.raw_url || "";
    fullJsonEl.textContent = JSON.stringify(data, null, 2);
    resultBox.hidden = false;

    if (data.raw_url) {
      setStatus("已获取 raw_url（临时直链，请及时使用）。", "ok");
    } else if (data.isDir) {
      setStatus("该 path 指向目录，未返回单文件直链。请指向具体文件。", "err");
    } else {
      setStatus("未返回 raw_url，请查看下方 JSON 中 data 字段或检查存储是否支持直链。", "");
    }
  } catch (e) {
    setStatus(e.message || "失败", "err");
    resultBox.hidden = true;
  } finally {
    btnResolve.disabled = false;
  }
});

btnCopy.addEventListener("click", async () => {
  const t = rawUrlEl.value.trim();
  if (!t) return;
  try {
    await navigator.clipboard.writeText(t);
    setStatus("已复制直链到剪贴板。", "ok");
  } catch {
    setStatus("复制失败，请手动复制文本框内容。", "err");
  }
});
