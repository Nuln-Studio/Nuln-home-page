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
  const rows = items
    .map(
      (item) => `<article>
  <header><strong>${escapeHtml(item.email)}</strong><span>${escapeHtml(item.at)}</span></header>
  <p>${escapeHtml(item.content)}</p>
  <details><summary>环境与日志</summary><pre>${escapeHtml(item.environment)}

${escapeHtml(item.log)}</pre></details>
</article>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8">
<title>Nuitka++ 反馈</title>
<style>
  body { margin: 0 auto; padding: 24px; max-width: 880px; font: 14px/1.6 "Microsoft YaHei UI", system-ui, sans-serif; color: #23272b; background: #efede7; }
  h1 { font-size: 20px; }
  article { margin: 12px 0; padding: 14px 16px; border: 1px solid #d6d0c3; border-radius: 8px; background: #fbfaf6; }
  article header { display: flex; justify-content: space-between; gap: 16px; color: #5c6368; }
  article p { white-space: pre-wrap; }
  pre { padding: 10px; overflow: auto; background: #f4f1e9; font-size: 11px; line-height: 1.5; }
  details { margin-top: 8px; }
  summary { cursor: pointer; color: #2e5b84; }
</style>
<h1>Nuitka++ 反馈（${items.length}）</h1>
${rows || "<p>还没有反馈。</p>"}`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
