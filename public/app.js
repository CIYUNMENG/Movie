const form = document.getElementById("chatForm");
const input = document.getElementById("input");
const messages = document.getElementById("messages");
const sendBtn = document.getElementById("sendBtn");
const skillSelect = document.getElementById("skillSelect");
const debugCheck = document.getElementById("debugCheck");
const providerSelect = document.getElementById("providerSelect");

function addMessage(role, html) {
  const item = document.createElement("div");
  item.className = `msg ${role}`;
  item.innerHTML = html;
  messages.appendChild(item);
  messages.scrollTop = messages.scrollHeight;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderResults(payload) {
  const workflow = escapeHtml(payload.workflow || "agent");
  const reason = escapeHtml(payload.routeReason || "");
  const skill = payload.activeSkill;
  const skillLine = skill
    ? `<div><b>技能：</b>${escapeHtml(skill.name)} (${escapeHtml(skill.slug)})</div>`
    : `<div><b>技能：</b>无</div>`;
  const normalized = escapeHtml(payload?.data?.normalizedIntent || "");
  const queries = payload?.data?.searchQueries || [];
  const results = payload?.data?.results || [];

  const queryHtml = queries.map((q) => `<li>${escapeHtml(q)}</li>`).join("");
  const resultHtml = results
    .map(
      (r, i) => `
      <li>
        <a href="${escapeHtml(r.url)}" target="_blank" rel="noreferrer">${i + 1}. ${escapeHtml(r.title || r.url)}</a>
        <div class="meta">${escapeHtml(r.domain || "")} | score=${Number(r.score || 0)}</div>
        <div class="snippet">${escapeHtml(r.snippet || "")}</div>
      </li>
    `
    )
    .join("");

  const used = escapeHtml(payload?.data?.searchProvider || "");
  const providerLine = used
    ? `<div><b>搜索提供者：</b>${used}</div>`
    : "";

  const diag = payload.diagnostics;
  const diagBlock =
    diag && typeof diag === "object"
      ? `<details class="diag-details" open><summary>诊断详情（JSON）</summary><pre class="diagnostics-pre">${escapeHtml(
          JSON.stringify(diag, null, 2)
        )}</pre></details>`
      : "";

  return `
    ${skillLine}
    ${providerLine}
    <div><b>执行方式：</b>${workflow}</div>
    <div><b>路由理由：</b>${reason}</div>
    <div><b>需求归一化：</b>${normalized}</div>
    <div><b>搜索词：</b><ul>${queryHtml || "<li>无</li>"}</ul></div>
    <div><b>链接候选：</b><ol>${resultHtml || "<li>未检索到结果</li>"}</ol></div>
    ${diagBlock}
  `;
}

async function loadSkills() {
  try {
    const resp = await fetch("/api/skills");
    const data = await resp.json();
    if (!resp.ok) return;
    const skills = data.skills || [];
    for (const s of skills) {
      const opt = document.createElement("option");
      opt.value = s.slug;
      opt.textContent = `${s.name} (${s.slug})`;
      skillSelect.appendChild(opt);
    }
  } catch (_) {
    // ignore
  }
}

loadSkills();

const alistPath = document.getElementById("alistPath");
const alistPwd = document.getElementById("alistPwd");
const alistResolveBtn = document.getElementById("alistResolveBtn");
const alistOut = document.getElementById("alistOut");

alistResolveBtn?.addEventListener("click", async () => {
  const path = alistPath?.value?.trim() || "";
  if (!path) {
    alert("请填写 Alist 内文件路径 path");
    return;
  }
  alistResolveBtn.disabled = true;
  alistResolveBtn.textContent = "请求中…";
  alistOut.hidden = false;
  alistOut.textContent = "…";
  try {
    const resp = await fetch("/api/alist/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, password: alistPwd?.value || "" }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data?.error || "请求失败");
    alistOut.textContent = JSON.stringify(data, null, 2);
  } catch (e) {
    alistOut.textContent = `错误：${e.message}`;
  } finally {
    alistResolveBtn.disabled = false;
    alistResolveBtn.textContent = "获取直链";
  }
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const message = input.value.trim();
  if (!message) return;

  addMessage("user", escapeHtml(message));
  input.value = "";
  sendBtn.disabled = true;
  sendBtn.textContent = "处理中...";

  try {
    const skillSlug = skillSelect.value?.trim() || "";
    const debug = Boolean(debugCheck?.checked);
    const searchProviders = providerSelect?.value?.trim() || "";
    const resp = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, skillSlug, debug, searchProviders }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data?.error || "请求失败");
    }
    addMessage("assistant", renderResults(data));
  } catch (err) {
    addMessage("assistant", `<span class="error">错误：${escapeHtml(err.message)}</span>`);
  } finally {
    sendBtn.disabled = false;
    sendBtn.textContent = "发送";
  }
});
