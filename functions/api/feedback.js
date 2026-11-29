/**
 * Nuitka++ 反馈接收端（Cloudflare Pages Functions）
 *
 * 放到站点仓库根目录：functions/api/feedback.js
 * Pages 会自动把它映射到 /api/feedback，跟站点一起部署，不用新建 Worker、不用配路由。
 *
 * 绑定 / 环境变量（Pages 项目 → 设置）：
 * - FEEDBACK_KV       KV 命名空间绑定
 * - ADMIN_TOKEN       管理页读取令牌（机密）
 * - WEBHOOK_URL       可选，飞书/钉钉/企业微信群机器人
 * - EMAIL_API_TOKEN   可选，Cloudflare Email Sending 的 API Token（机密）
 * - EMAIL_ACCOUNT_ID  可选，Cloudflare 账户 ID
 * - EMAIL_FROM        可选，发件地址，需属于已接入 Email Sending 的域名
 * - NOTIFY_EMAIL      可选，收件地址，默认 nuln_studio0707@163.com，需先验证
 */

const MAX_BODY = 64 * 1024;
const MAX_CONTENT = 20_000;
const MAX_LOG = 40_000;
const RETENTION_SECONDS = 60 * 60 * 24 * 365;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function onRequest(context) {
  const { request, env } = context;
  const cors = corsHeaders();
  try {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method === "POST") {
      return await submit(request, env, cors);
    }
    if (request.method === "GET") {
      return await list(request, env, cors);
    }
    if (request.method === "DELETE") {
      return await remove(request, env, cors);
    }
    return json({ ok: false, error: "method not allowed" }, 405, cors);
  } catch (error) {
    console.error("feedback function error", error);
    return json({ ok: false, error: "服务器错误" }, 500, cors);
  }
}

async function submit(request, env, cors) {
  const text = await request.text();
  if (text.length > MAX_BODY) {
    return json({ ok: false, error: "反馈内容太大" }, 413, cors);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return json({ ok: false, error: "JSON 格式不对" }, 400, cors);
  }
  if (!data || typeof data !== "object") {
    return json({ ok: false, error: "请求体必须是对象" }, 400, cors);
  }

  const content = clean(data.content, MAX_CONTENT);
  const email = clean(data.email, 254);
  if (!content) {
    return json({ ok: false, error: "content 不能为空" }, 400, cors);
  }
  if (!EMAIL_RE.test(email)) {
    return json({ ok: false, error: "email 不合法" }, 400, cors);
  }

  const at = new Date().toISOString();
  const id = crypto.randomUUID();
  const record = {
    id,
    at,
    version: clean(data.version, 40),
    email,
    content,
    environment: clean(data.environment, 20_000),
    log: clean(data.log, MAX_LOG),
    log_total: number(data.log_total),
    log_kept: number(data.log_kept),
    risks: stringArray(data.risks, 20, 500),
  };

  if (env.FEEDBACK_KV) {
    await env.FEEDBACK_KV.put(recordKey(at, id), JSON.stringify(record), {
      expirationTtl: RETENTION_SECONDS,
    });
  }

  await notify(env, record);
  const mail = await notifyEmail(env, record);
  return json({ ok: true, id, mail }, 200, cors);
}

/**
 * 用 Cloudflare Email Sending 的 REST API 把反馈发到工坊邮箱。
 * Free 计划只能发给账号里已验证的收件地址，所以 NOTIFY_EMAIL 要先验证。
 */
async function notifyEmail(env, record) {
  const token = env.EMAIL_API_TOKEN;
  const account = env.EMAIL_ACCOUNT_ID;
  if (!token || !account) {
    return "skipped";
  }

  const to = env.NOTIFY_EMAIL || "nuln_studio0707@163.com";
  const from = env.EMAIL_FROM || "feedback@nulnstudio.com";
  const subject = `[Nuitka++ 反馈] ${record.email}`;
  const text = emailText(record);

  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/email/sending/send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ to, from, subject, text }),
      },
    );
    if (!response.ok) {
      const detail = await response.text();
      console.error("email notification failed", response.status, detail);
      return `failed ${response.status} ${errorCode(detail)}`.trim();
    }
    return "sent";
  } catch (error) {
    console.error("email notification error", error);
    return "failed network";
  }
}

function errorCode(text) {
  try {
    const parsed = JSON.parse(text);
    const first = parsed && Array.isArray(parsed.errors) ? parsed.errors[0] : null;
    if (first) {
      return String(first.message || first.code || "").slice(0, 80);
    }
  } catch {
    // 不是 JSON，退回原文
  }
  return String(text || "").slice(0, 80);
}

function emailText(record) {
  const lines = [
    `Nuitka++ ${record.version || ""} 用户反馈`,
    `时间：${record.at}`,
    `回信邮箱：${record.email}`,
    "",
    "【反馈内容】",
    record.content,
    "",
    "【环境信息】",
    record.environment || "（未附带）",
    "",
    "【打包日志（已脱敏）】",
    record.log || "（未附带）",
  ];
  if (record.risks && record.risks.length) {
    lines.push("", "【路径提醒】", ...record.risks.map((risk) => `- ${risk}`));
  }
  return lines.join("\n");
}

async function list(request, env, cors) {
  const url = new URL(request.url);
  const token = bearer(request) || (url.searchParams.get("token") || "").trim();
  if (!env.ADMIN_TOKEN || !safeEqual(token, env.ADMIN_TOKEN)) {
    return json({ ok: false, error: "unauthorized" }, 401, cors);
  }
  if (!env.FEEDBACK_KV) {
    return json({ ok: false, error: "KV 未绑定" }, 500, cors);
  }

  const listed = await env.FEEDBACK_KV.list({ prefix: "feedback:", limit: 50 });
  const items = [];
  for (const key of listed.keys) {
    const item = await env.FEEDBACK_KV.get(key.name, "json");
    if (item) {
      items.push(item);
    }
  }

  if ((request.headers.get("Accept") || "").includes("text/html")) {
    return new Response(renderHtml(items), {
      headers: { "Content-Type": "text/html; charset=utf-8", ...cors },
    });
  }
  return json({ ok: true, count: items.length, items }, 200, cors);
}

async function remove(request, env, cors) {
  const url = new URL(request.url);
  const token = bearer(request) || (url.searchParams.get("token") || "").trim();
  if (!env.ADMIN_TOKEN || !safeEqual(token, env.ADMIN_TOKEN)) {
    return json({ ok: false, error: "unauthorized" }, 401, cors);
  }
  if (!env.FEEDBACK_KV) {
    return json({ ok: false, error: "KV 未绑定" }, 500, cors);
  }

  const id = clean(url.searchParams.get("id"), 64);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    return json({ ok: false, error: "id 不合法" }, 400, cors);
  }

  const listed = await env.FEEDBACK_KV.list({ prefix: "feedback:", limit: 1000 });
  const target = listed.keys.find((key) => key.name.endsWith(`:${id}`));
  if (!target) {
    return json({ ok: false, error: "没找到这条反馈" }, 404, cors);
  }
  await env.FEEDBACK_KV.delete(target.name);
  return json({ ok: true }, 200, cors);
}

async function notify(env, record) {
  if (!env.WEBHOOK_URL) {
    return;
  }
  const summary = [
    `Nuitka++ ${record.version || ""} 新反馈`,
    `回信邮箱：${record.email}`,
    "",
    record.content.slice(0, 800),
  ].join("\n");
  const payload = {
    msg_type: "text",
    content: { text: summary },
    msgtype: "text",
    text: { content: summary },
  };
  try {
    await fetch(env.WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    console.error("webhook failed", error);
  }
}

function recordKey(at, id) {
  const ms = Date.parse(at);
  const inverted = String(9_999_999_999_999 - (Number.isFinite(ms) ? ms : Date.now())).padStart(
    13,
    "0",
  );
  return `feedback:${inverted}:${id}`;
}

function bearer(request) {
  const header = request.headers.get("Authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : "";
}

function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

function clean(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

function stringArray(value, maxItems, maxLength) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item) => typeof item === "string")
    .slice(0, maxItems)
    .map((item) => item.slice(0, maxLength));
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function renderHtml(items) {
  const cards = items.map(renderCard).join("");
  const empty = '<p class="empty">还没有反馈。桌面端发一条就会出现在这里。</p>';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>人民的意见 · Nuln Studio</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; margin: 0; }
  body {
    max-width: 880px; margin: 0 auto; padding: 56px 24px 72px; background: #fff; color: #111;
    font: 14px/1.65 -apple-system, "Segoe UI", "MiSans", "Microsoft YaHei UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .top { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; padding-bottom: 18px; border-bottom: 1px solid #eee; }
  h1 { font-size: 26px; line-height: 1.2; letter-spacing: -0.02em; font-weight: 700; }
  .meta { color: #9a9a9a; font-size: 12px; }
  .tools { display: flex; gap: 8px; margin: 20px 0 4px; }
  #q { flex: 1; height: 36px; padding: 0 12px; border: 1px solid #e4e4e4; border-radius: 8px; font: inherit; background: #fff; }
  #q:focus { outline: none; border-color: #111; }
  button { font: inherit; cursor: pointer; border: 1px solid #e4e4e4; background: #fff; border-radius: 8px; padding: 0 12px; height: 36px; color: #333; }
  button:hover { border-color: #111; color: #111; }
  .card { padding: 20px 0; border-bottom: 1px solid #f1f1f1; }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .mail { border: none; height: auto; padding: 0; font-size: 15px; font-weight: 600; color: #111; }
  .mail[data-copied]::after { content: " 已复制"; font-size: 12px; font-weight: 400; color: #2e7d32; }
  .when { flex: none; color: #9a9a9a; font-size: 12px; font-variant-numeric: tabular-nums; }
  .content { margin: 10px 0 14px; font-size: 15px; white-space: pre-wrap; word-break: break-word; }
  .card-foot { display: flex; align-items: center; gap: 10px; color: #9a9a9a; font-size: 12px; }
  .ver { padding: 1px 8px; border: 1px solid #ececec; border-radius: 999px; }
  .del { margin-left: auto; height: 28px; padding: 0 10px; font-size: 12px; color: #b3261e; border-color: #f0d6d4; }
  .del:hover { border-color: #b3261e; color: #b3261e; }
  .del[disabled] { opacity: .5; cursor: default; }
  details { margin-top: 10px; }
  summary { cursor: pointer; color: #666; font-size: 12px; }
  h3 { margin: 14px 0 6px; font-size: 12px; font-weight: 500; color: #9a9a9a; }
  pre {
    padding: 12px; border: 1px solid #f0f0f0; border-radius: 8px; background: #fafafa;
    font: 12px/1.55 ui-monospace, "Cascadia Mono", Consolas, monospace;
    white-space: pre-wrap; word-break: break-word;
  }
  .risks { padding-left: 18px; font-size: 12px; color: #b3261e; }
  .empty { padding: 56px 0; text-align: center; color: #9a9a9a; }
  .foot { margin-top: 40px; text-align: center; font-size: 12px; color: #c4c4c4; }
  @media (max-width: 520px) { body { padding: 32px 16px 48px; } .top { display: block; } .meta { margin-top: 6px; } }
</style>
</head>
<body>
<header class="top">
  <h1>人民的意见</h1>
  <p class="meta">${items.length} 条 · 保留 1 年</p>
</header>
<div class="tools">
  <input id="q" type="search" placeholder="搜邮箱、内容、日志……" autocomplete="off">
  <button id="reload" type="button">刷新</button>
</div>
<main id="list">${cards || empty}</main>
<p class="foot">Nuln Studio · 只有带 ADMIN_TOKEN 的地址能看到这一页</p>
<script>
(function () {
  var token = new URLSearchParams(location.search).get("token") || "";
  var q = document.getElementById("q");
  q.addEventListener("input", function () {
    var term = q.value.trim().toLowerCase();
    document.querySelectorAll(".card").forEach(function (card) {
      card.hidden = term !== "" && card.textContent.toLowerCase().indexOf(term) === -1;
    });
  });
  document.querySelectorAll(".mail").forEach(function (btn) {
    btn.addEventListener("click", function () {
      if (!navigator.clipboard) return;
      navigator.clipboard.writeText(btn.getAttribute("data-mail") || "").then(function () {
        btn.setAttribute("data-copied", "1");
        setTimeout(function () { btn.removeAttribute("data-copied"); }, 1400);
      });
    });
  });
  document.querySelectorAll(".when").forEach(function (el) {
    var at = el.getAttribute("data-at");
    var date = new Date(at);
    if (!isNaN(date.getTime())) {
      el.title = at;
      el.textContent = date.toLocaleString("zh-CN", { hour12: false });
    }
  });
  document.querySelectorAll(".del").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var card = btn.closest(".card");
      if (!confirm("删除这条反馈？删掉就找不回来了。")) return;
      btn.disabled = true;
      fetch("/api/feedback?id=" + encodeURIComponent(card.getAttribute("data-id")), {
        method: "DELETE",
        headers: { Authorization: "Bearer " + token }
      }).then(function (res) { return res.json(); }).then(function (data) {
        if (data.ok) {
          card.remove();
        } else {
          btn.disabled = false;
          alert(data.error || "删除失败");
        }
      }).catch(function () {
        btn.disabled = false;
        alert("删除失败，检查网络");
      });
    });
  });
  document.getElementById("reload").addEventListener("click", function () { location.reload(); });
})();
</script>
</body>
</html>`;
}

function renderCard(item) {
  const risks = (item.risks || []).map((risk) => `<li>${escapeHtml(risk)}</li>`).join("");
  const logTag = item.log_kept ? `日志 ${item.log_kept}/${item.log_total} 行` : "未附带日志";
  return `<article class="card" data-id="${escapeHtml(item.id)}">
  <div class="card-head">
    <button class="mail" type="button" data-mail="${escapeHtml(item.email)}" title="点击复制邮箱">${escapeHtml(item.email)}</button>
    <span class="when" data-at="${escapeHtml(item.at)}">${escapeHtml(item.at)}</span>
  </div>
  <p class="content">${escapeHtml(item.content)}</p>
  <div class="card-foot">
    <span class="ver">${escapeHtml(item.version || "未知版本")}</span>
    <span>${escapeHtml(logTag)}</span>
    <button class="del" type="button">删除</button>
  </div>
  <details>
    <summary>环境信息与日志</summary>
    <h3>环境</h3>
    <pre>${escapeHtml(item.environment || "（未附带）")}</pre>
    <h3>日志（已脱敏）</h3>
    <pre>${escapeHtml(item.log || "（未附带）")}</pre>
    ${risks ? `<h3>路径提醒</h3><ul class="risks">${risks}</ul>` : ""}
  </details>
</article>`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
