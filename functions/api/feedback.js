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
  const data = JSON.stringify(items).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>人民的意见 · 管理后台</title>
<style>
  :root {
    --bg: #f0f2f5; --panel: #fff; --line: #e5e6eb; --text: #1f2328; --muted: #8a9199;
    --primary: #1677ff; --danger: #d4380d; --side: #001529;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: var(--bg); color: var(--text);
    font: 14px/1.57 -apple-system, "Segoe UI", "MiSans", "Microsoft YaHei UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .layout { display: flex; min-height: 100vh; }

  .side {
    width: 216px; flex: none; background: var(--side); color: #c9d1d9;
    display: flex; flex-direction: column; position: sticky; top: 0; height: 100vh;
  }
  .brand {
    display: flex; align-items: center; gap: 10px; height: 56px; padding: 0 18px;
    color: #fff; font-weight: 600; border-bottom: 1px solid rgba(255,255,255,.06);
  }
  .logo {
    width: 26px; height: 26px; border-radius: 6px; background: var(--primary);
    display: grid; place-items: center; font-size: 13px; font-weight: 700;
  }
  .nav { padding: 14px 10px; display: flex; flex-direction: column; gap: 2px; }
  .nav-title {
    padding: 10px 10px 6px; font-size: 11px; letter-spacing: .08em;
    color: #5c6b7a; text-transform: uppercase;
  }
  .nav-item {
    display: flex; align-items: center; gap: 10px;
    padding: 9px 12px; border-radius: 6px; color: #c9d1d9; text-decoration: none; font-size: 13px;
  }
  .nav-item:hover { background: rgba(255,255,255,.06); color: #fff; }
  .nav-item.active { background: var(--primary); color: rgba(255,255,255,.62); }
  .nav-mark {
    width: 26px; height: 26px; border-radius: 7px; flex: none;
    display: grid; place-items: center;
    background: #fff; color: var(--primary);
    font-size: 15px; font-weight: 700; line-height: 1;
  }
  .nav-label { flex: 1; min-width: 0; white-space: nowrap; font-size: 13px; }
  .nav-label b { font-weight: 700; color: #fff; letter-spacing: .04em; }
  .nav-item em {
    font-style: normal; font-size: 11px; padding: 1px 7px;
    border-radius: 9px; background: rgba(255,255,255,.16); color: #fff;
  }
  .side-foot {
    margin-top: auto; padding: 14px 18px; font-size: 11px; color: #5c6b7a;
    border-top: 1px solid rgba(255,255,255,.06);
  }

  .main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .topbar {
    height: 56px; flex: none; background: #fff; border-bottom: 1px solid var(--line);
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 0 24px; position: sticky; top: 0; z-index: 5;
  }
  .crumb { color: var(--muted); font-size: 13px; }
  .crumb b { color: var(--text); font-weight: 500; }
  .top-actions { display: flex; align-items: center; gap: 12px; }
  .status {
    display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #389e0d;
    background: #f6ffed; border: 1px solid #b7eb8f; border-radius: 999px; padding: 2px 10px;
  }
  .status i { width: 6px; height: 6px; border-radius: 50%; background: #52c41a; display: block; }

  .content { padding: 24px; display: flex; flex-direction: column; gap: 16px; }
  .stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
  .stat { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 16px 18px; }
  .stat h3 { font-size: 12px; font-weight: 400; color: var(--muted); margin-bottom: 8px; }
  .stat strong { font-size: 26px; font-weight: 600; letter-spacing: -.01em; }
  .stat span { display: block; margin-top: 6px; font-size: 12px; color: var(--muted); }

  .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
  .panel-head {
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    padding: 16px 20px; border-bottom: 1px solid var(--line); flex-wrap: wrap;
  }
  .panel-head h2 { font-size: 15px; font-weight: 600; }
  .tools { display: flex; gap: 8px; flex-wrap: wrap; }
  .scroll { overflow-x: auto; }

  input, select {
    height: 32px; border: 1px solid #d9d9d9; border-radius: 6px; background: #fff;
    padding: 0 10px; font: inherit; font-size: 13px; color: var(--text); outline: none;
  }
  input:focus, select:focus { border-color: var(--primary); box-shadow: 0 0 0 2px rgba(22,119,255,.12); }
  #q { width: 220px; }
  button {
    height: 32px; border-radius: 6px; border: 1px solid #d9d9d9; background: #fff;
    padding: 0 12px; font: inherit; font-size: 13px; color: var(--text); cursor: pointer;
  }
  button:hover { color: var(--primary); border-color: var(--primary); }
  button.danger { color: var(--danger); border-color: #ffccc7; }
  button.danger:hover { color: #fff; background: var(--danger); border-color: var(--danger); }
  button:disabled { opacity: .5; cursor: not-allowed; color: var(--text); border-color: #d9d9d9; }

  table { width: 100%; border-collapse: collapse; min-width: 820px; }
  thead th {
    background: #fafafa; font-weight: 500; color: var(--muted); font-size: 12px;
    text-align: left; padding: 10px 16px; border-bottom: 1px solid var(--line); white-space: nowrap;
  }
  tbody td { padding: 12px 16px; border-bottom: 1px solid #f2f3f5; vertical-align: middle; font-size: 13px; }
  tbody tr { cursor: pointer; }
  tbody tr:hover { background: #fafcff; }
  .col-time { color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
  .col-mail { white-space: nowrap; max-width: 190px; overflow: hidden; text-overflow: ellipsis; }
  .col-content { max-width: 380px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #3c4043; }
  .ver {
    display: inline-block; padding: 1px 8px; border-radius: 4px; font-size: 12px;
    background: #f0f5ff; color: #1d39c4; border: 1px solid #d6e4ff; white-space: nowrap;
  }
  .log-tag { font-size: 12px; color: var(--muted); white-space: nowrap; }
  .ops { display: flex; gap: 6px; }
  .ops button { height: 26px; padding: 0 9px; font-size: 12px; }
  .empty { padding: 56px 0 !important; text-align: center; color: var(--muted); font-size: 13px; }

  .panel-foot {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 12px 20px; font-size: 12px; color: var(--muted);
  }
  .pager { display: flex; gap: 4px; }
  .pager button { height: 26px; min-width: 26px; padding: 0 8px; font-size: 12px; }

  .drawer { position: fixed; inset: 0; z-index: 40; display: none; }
  .drawer.open { display: block; }
  .mask { position: absolute; inset: 0; background: rgba(0,0,0,.35); }
  .sheet {
    position: absolute; top: 0; right: 0; height: 100%; width: min(560px, 100%);
    background: #fff; display: flex; flex-direction: column; box-shadow: -6px 0 24px rgba(0,0,0,.12);
  }
  .sheet-head {
    padding: 18px 22px; border-bottom: 1px solid var(--line);
    display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
  }
  .sheet-head h3 { font-size: 15px; font-weight: 600; word-break: break-all; }
  .sheet-head p { margin-top: 4px; font-size: 12px; color: var(--muted); }
  .sheet-body { padding: 18px 22px; overflow: auto; flex: 1; }
  .sheet-body h4 { margin: 18px 0 8px; font-size: 12px; color: var(--muted); font-weight: 500; }
  .sheet-body h4:first-child { margin-top: 0; }
  .sheet-body .text { white-space: pre-wrap; word-break: break-word; font-size: 14px; }
  .sheet-body pre {
    background: #fafafa; border: 1px solid #f0f0f0; border-radius: 6px; padding: 12px;
    font: 12px/1.6 ui-monospace, "Cascadia Mono", Consolas, monospace;
    white-space: pre-wrap; word-break: break-word; max-height: 340px; overflow: auto;
  }
  .sheet-body ul { padding-left: 18px; color: var(--danger); font-size: 13px; }
  .sheet-foot {
    padding: 14px 22px; border-top: 1px solid var(--line);
    display: flex; justify-content: flex-end; gap: 8px;
  }

  .toast {
    position: fixed; left: 50%; bottom: 40px; transform: translate(-50%, 20px);
    background: #1f2328; color: #fff; padding: 8px 16px; border-radius: 6px; font-size: 13px;
    opacity: 0; pointer-events: none; transition: .2s; z-index: 60;
  }
  .toast.on { opacity: 1; transform: translate(-50%, 0); }

  @media (max-width: 900px) {
    .side { display: none; }
    .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .content { padding: 16px; }
    #q { width: 150px; }
    .topbar { padding: 0 16px; }
  }
</style>
</head>
<body>
<div class="layout">
  <aside class="side">
    <div class="brand"><span class="logo">N</span>Nuln Studio</div>
    <nav class="nav">
      <div class="nav-title">反馈</div>
      <a class="nav-item active" href="#">
        <span class="nav-mark" aria-hidden="true">人</span>
        <span class="nav-label"><b>人民</b>的意见</span>
        <em id="nav-count">0</em>
      </a>
    </nav>
    <div class="side-foot">Nuitka++ 反馈控制台</div>
  </aside>
  <div class="main">
    <header class="topbar">
      <div class="crumb">控制台 / <b>人民的意见</b></div>
      <div class="top-actions">
        <span class="status"><i></i>接口正常</span>
        <button id="reload" type="button">刷新</button>
      </div>
    </header>
    <main class="content">
      <section class="stats">
        <div class="stat"><h3>全部反馈</h3><strong id="s-total">0</strong><span>自动保留 365 天</span></div>
        <div class="stat"><h3>今日新增</h3><strong id="s-today">0</strong><span>按本地时间</span></div>
        <div class="stat"><h3>近 7 天</h3><strong id="s-week">0</strong><span>滚动 7 天</span></div>
        <div class="stat"><h3>附带日志</h3><strong id="s-log">0</strong><span>已脱敏</span></div>
      </section>
      <section class="panel">
        <div class="panel-head">
          <h2>反馈列表</h2>
          <div class="tools">
            <input id="q" type="search" placeholder="搜索邮箱、内容、日志" autocomplete="off">
            <select id="ver"><option value="">全部版本</option></select>
            <button id="export" type="button">导出 JSON</button>
          </div>
        </div>
        <div class="scroll">
          <table>
            <thead>
              <tr><th>时间</th><th>回信邮箱</th><th>版本</th><th>反馈内容</th><th>日志</th><th>操作</th></tr>
            </thead>
            <tbody id="rows"></tbody>
          </table>
        </div>
        <div class="panel-foot"><span id="count"></span><div class="pager" id="pager"></div></div>
      </section>
    </main>
  </div>
</div>

<div class="drawer" id="drawer">
  <div class="mask" data-close></div>
  <aside class="sheet" role="dialog" aria-modal="true" aria-labelledby="d-mail">
    <div class="sheet-head">
      <div><h3 id="d-mail"></h3><p id="d-meta"></p></div>
      <button id="d-close" type="button">关闭</button>
    </div>
    <div class="sheet-body" id="d-body"></div>
    <div class="sheet-foot">
      <button id="d-copy" type="button">复制邮箱</button>
      <button id="d-del" type="button" class="danger">删除这条</button>
    </div>
  </aside>
</div>
<div class="toast" id="toast"></div>

<script id="data" type="application/json">${data}</script>
<script>
(function () {
  var all = JSON.parse(document.getElementById("data").textContent || "[]");
  var token = new URLSearchParams(location.search).get("token") || "";
  var state = { q: "", ver: "", page: 1, size: 10 };
  var current = null;
  var typing = null;

  function el(id) { return document.getElementById(id); }
  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }
  function when(iso) {
    var date = new Date(iso);
    return isNaN(date.getTime()) ? String(iso || "") : date.toLocaleString("zh-CN", { hour12: false });
  }
  function isToday(iso) {
    var date = new Date(iso);
    var now = new Date();
    return !isNaN(date.getTime()) && date.toDateString() === now.toDateString();
  }
  function withinWeek(iso) {
    var time = new Date(iso).getTime();
    return !isNaN(time) && Date.now() - time <= 7 * 86400000;
  }
  function filtered() {
    var term = state.q.trim().toLowerCase();
    return all.filter(function (item) {
      if (state.ver && (item.version || "未知版本") !== state.ver) return false;
      if (!term) return true;
      var hay = [item.email, item.content, item.environment, item.log, (item.risks || []).join(" ")]
        .join("\\n")
        .toLowerCase();
      return hay.indexOf(term) !== -1;
    });
  }
  function stats() {
    el("s-total").textContent = all.length;
    el("nav-count").textContent = all.length;
    el("s-today").textContent = all.filter(function (item) { return isToday(item.at); }).length;
    el("s-week").textContent = all.filter(function (item) { return withinWeek(item.at); }).length;
    el("s-log").textContent = all.filter(function (item) { return item.log_kept > 0; }).length;
  }
  function pageBtn(label, page, disabled) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.disabled = !!disabled;
    btn.addEventListener("click", function () {
      state.page = page;
      render();
    });
    return btn;
  }
  function render() {
    var rows = filtered();
    var pages = Math.max(1, Math.ceil(rows.length / state.size));
    if (state.page > pages) state.page = pages;
    var start = (state.page - 1) * state.size;
    var slice = rows.slice(start, start + state.size);

    el("rows").innerHTML = slice.length
      ? slice.map(function (item) {
          var log = item.log_kept ? item.log_kept + "/" + item.log_total + " 行" : "—";
          return '<tr data-id="' + esc(item.id) + '">' +
            '<td class="col-time">' + esc(when(item.at)) + "</td>" +
            '<td class="col-mail">' + esc(item.email) + "</td>" +
            '<td><span class="ver">' + esc(item.version || "未知版本") + "</span></td>" +
            '<td class="col-content" title="' + esc(item.content) + '">' + esc(item.content) + "</td>" +
            '<td class="log-tag">' + esc(log) + "</td>" +
            '<td><div class="ops"><button type="button" data-act="view">查看</button>' +
            '<button type="button" data-act="del" class="danger">删除</button></div></td>' +
            "</tr>";
        }).join("")
      : '<tr><td colspan="6" class="empty">' +
        (all.length ? "没有匹配的反馈，换个关键词试试。" : "还没有反馈，桌面端发一条就会出现在这里。") +
        "</td></tr>";

    el("count").textContent = "共 " + rows.length + " 条" +
      (rows.length > state.size ? " · 第 " + state.page + "/" + pages + " 页" : "");

    var pager = el("pager");
    pager.innerHTML = "";
    if (rows.length > state.size) {
      pager.appendChild(pageBtn("上一页", state.page - 1, state.page === 1));
      pager.appendChild(pageBtn("下一页", state.page + 1, state.page === pages));
    }
    stats();
  }
  function open(item) {
    current = item;
    el("d-mail").textContent = item.email;
    el("d-meta").textContent = when(item.at) + " · " + (item.version || "未知版本") +
      " · 日志 " + (item.log_kept || 0) + "/" + (item.log_total || 0) + " 行";
    var risks = (item.risks || []).length
      ? "<h4>路径提醒</h4><ul>" + item.risks.map(function (risk) {
          return "<li>" + esc(risk) + "</li>";
        }).join("") + "</ul>"
      : "";
    el("d-body").innerHTML =
      '<h4>反馈内容</h4><div class="text">' + esc(item.content) + "</div>" +
      "<h4>环境信息</h4><pre>" + esc(item.environment || "（未附带）") + "</pre>" +
      "<h4>打包日志（已脱敏）</h4><pre>" + esc(item.log || "（未附带）") + "</pre>" +
      risks;
    el("drawer").classList.add("open");
  }
  function close() {
    el("drawer").classList.remove("open");
    current = null;
  }
  function toast(text) {
    var node = el("toast");
    node.textContent = text;
    node.classList.add("on");
    clearTimeout(node.timer);
    node.timer = setTimeout(function () { node.classList.remove("on"); }, 1800);
  }
  function drop(item, after) {
    if (!confirm("删除这条反馈？删掉就找不回来了。")) return;
    fetch("/api/feedback?id=" + encodeURIComponent(item.id), {
      method: "DELETE",
      headers: { Authorization: "Bearer " + token }
    }).then(function (res) {
      return res.json();
    }).then(function (data) {
      if (!data.ok) throw new Error(data.error || "删除失败");
      all = all.filter(function (row) { return row.id !== item.id; });
      render();
      toast("已删除");
      if (after) after();
    }).catch(function (error) {
      toast(error && error.message ? error.message : "删除失败，检查网络");
    });
  }

  el("rows").addEventListener("click", function (event) {
    var tr = event.target.closest("tr[data-id]");
    if (!tr) return;
    var id = tr.getAttribute("data-id");
    var item = all.filter(function (row) { return row.id === id; })[0];
    if (!item) return;
    var btn = event.target.closest("button");
    if (btn && btn.getAttribute("data-act") === "del") {
      drop(item);
      return;
    }
    open(item);
  });

  el("q").addEventListener("input", function (event) {
    var value = event.target.value;
    clearTimeout(typing);
    typing = setTimeout(function () {
      state.q = value;
      state.page = 1;
      render();
    }, 120);
  });

  el("ver").addEventListener("change", function (event) {
    state.ver = event.target.value;
    state.page = 1;
    render();
  });

  el("export").addEventListener("click", function () {
    var blob = new Blob([JSON.stringify(filtered(), null, 2)], { type: "application/json" });
    var link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "nuitka-feedback-" + new Date().toISOString().slice(0, 10) + ".json";
    link.click();
    URL.revokeObjectURL(link.href);
    toast("已导出当前筛选结果");
  });

  el("reload").addEventListener("click", function () { location.reload(); });
  el("d-close").addEventListener("click", close);
  document.querySelector(".mask").addEventListener("click", close);
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && el("drawer").classList.contains("open")) close();
  });
  el("d-copy").addEventListener("click", function () {
    if (!current) return;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(current.email).then(function () { toast("邮箱已复制"); });
    } else {
      toast("浏览器不支持剪贴板");
    }
  });
  el("d-del").addEventListener("click", function () {
    if (current) drop(current, close);
  });

  (function fillVersions() {
    var seen = {};
    all.forEach(function (item) {
      var version = item.version || "未知版本";
      if (seen[version]) return;
      seen[version] = true;
      var option = document.createElement("option");
      option.value = version;
      option.textContent = version;
      el("ver").appendChild(option);
    });
  })();

  render();
})();
</script>
</body>
</html>`;
}