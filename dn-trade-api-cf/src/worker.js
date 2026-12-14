/**
 * 龙之谷交易清单 API
 * 角色：
 * - viewer: 只读
 * - editor: 只能追加出售/购买行（服务端强制）
 * - admin: 可改可删可加行，可授权/取消授权
 */
const enc = new TextEncoder();

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      ...extra,
    },
  });
}

function cors() {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-max-age": "86400",
    },
  });
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSign(secret, payload) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function b64url(str) {
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function b64urlDecode(str) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  return atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
}

async function makeToken(secret, role) {
  const body = b64url(JSON.stringify({ role, exp: Date.now() + 7 * 24 * 3600 * 1000, iat: Date.now() }));
  const sig = await hmacSign(secret, body);
  return body + "." + sig;
}

async function readToken(secret, header) {
  if (!header || !header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  const i = token.lastIndexOf(".");
  if (i < 0) return null;
  const body = token.slice(0, i);
  const sig = token.slice(i + 1);
  const expect = await hmacSign(secret, body);
  if (sig !== expect) return null;
  try {
    const data = JSON.parse(b64urlDecode(body));
    if (!data || (data.role !== "admin" && data.role !== "editor")) return null;
    if (typeof data.exp !== "number" || Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function normalizeRow(row) {
  return {
    content: String(row?.content ?? "").trim(),
    price: String(row?.price ?? "").trim(),
    wechat: String(row?.wechat ?? "").trim(),
  };
}

// 已售出行：保留原微信号（放回时用），并记住来自出售还是购买
function normalizeSoldRow(row) {
  const r = normalizeRow(row);
  return { ...r, from: row?.from === "buy" ? "buy" : "sell" };
}

function currentSold(board) {
  return Array.isArray(board?.sold) ? board.sold.map(normalizeSoldRow) : [];
}

function rowsEqual(a, b) {
  return a.content === b.content && a.price === b.price && a.wechat === b.wechat;
}

function isAppendOnly(prevRows, nextRows) {
  if (!Array.isArray(nextRows) || nextRows.length < prevRows.length) return false;
  for (let i = 0; i < prevRows.length; i++) {
    if (!rowsEqual(prevRows[i], normalizeRow(nextRows[i]))) return false;
  }
  for (let i = prevRows.length; i < nextRows.length; i++) {
    const r = normalizeRow(nextRows[i]);
    if (!r.content && !r.price && !r.wechat) return false;
  }
  return true;
}

function sanitizeBoard(input, fallback) {
  const b = input && typeof input === "object" ? input : {};
  const foot = Array.isArray(b.footer) ? b.footer.map((x) => String(x ?? "")) : fallback.footer;
  return {
    version: 1,
    title: String(b.title ?? fallback.title),
    subtitle: String(b.subtitle ?? fallback.subtitle),
    sellTitle: String(b.sellTitle ?? fallback.sellTitle),
    buyTitle: String(b.buyTitle ?? fallback.buyTitle),
    sell: Array.isArray(b.sell) ? b.sell.map(normalizeRow) : fallback.sell,
    buy: Array.isArray(b.buy) ? b.buy.map(normalizeRow) : fallback.buy,
    // 旧页面保存时不带 sold：保留已有的已售出，不清空
    sold: Array.isArray(b.sold) ? b.sold.map(normalizeSoldRow) : currentSold(fallback),
    footer: foot.slice(0, 4),
    updatedAt: new Date().toISOString(),
  };
}

const DEFAULT_BOARD = {"version":1,"title":"龙之谷交易信息","subtitle":"经典大区 2010　　找我担保 微信ailove3435","sellTitle":"出售","buyTitle":"购买","sell":[{"content":"1. 金币 5000万","price":"xx元","wechat":"xxx"},{"content":"2. 装备 XX +12","price":"xx元","wechat":"xxx"},{"content":"3. 账号出售 职业 / 等级","price":"xx元","wechat":"xxx"}],"buy":[{"content":"1. 金币 1亿","price":"xx元","wechat":"xxx"},{"content":"2. 装备 XX +13","price":"面议","wechat":"xxx"}],"footer":["也可以双方自行交易，风险自负。","账号出售只写职业、等级，不要写密码。"],"updatedAt":"2026-12-14T06:39:48.902Z"};

async function getHmacSecret(env) {
  const cur = await env.BOARD.get("hmacSecret");
  if (cur) return cur;
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const secret = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  await env.BOARD.put("hmacSecret", secret);
  return secret;
}

async function getState(env) {
  const raw = await env.BOARD.get("state", "json");
  if (raw && raw.board) return raw;
  const editors = {};
  const bootEditors = (env.BOOT_EDITORS || "").split(",").filter(Boolean);
  for (const item of bootEditors) {
    const [hash, label] = item.split("|");
    if (hash) editors[hash] = { label: label || "编辑", createdAt: new Date().toISOString() };
  }
  const state = {
    board: DEFAULT_BOARD,
    adminHash: env.ADMIN_HASH,
    editors,
  };
  await env.BOARD.put("state", JSON.stringify(state));
  return state;
}

async function putState(env, state) {
  await env.BOARD.put("state", JSON.stringify(state));
}

async function mirrorToGitHub(env, board) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO || !env.GITHUB_PATH) return;
  const [owner, repo] = env.GITHUB_REPO.split("/");
  const path = env.GITHUB_PATH;
  const api = "https://api.github.com/repos/" + owner + "/" + repo + "/contents/" + path;
  const headers = {
    authorization: "Bearer " + env.GITHUB_TOKEN,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "dn-trade-worker",
    "content-type": "application/json",
  };
  let sha;
  const cur = await fetch(api, { headers });
  if (cur.ok) {
    const body = await cur.json();
    sha = body.sha;
  }
  const content = btoa(unescape(encodeURIComponent(JSON.stringify(board, null, 2))));
  await fetch(api, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      message: "chore(dn-trade): sync board data",
      content,
      sha,
      branch: env.GITHUB_BRANCH || "main",
    }),
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return cors();
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      const hmacSecret = await getHmacSecret(env);
      if (request.method === "GET" && (path === "/api/board" || path === "/board")) {
        const state = await getState(env);
        return json({ ok: true, board: { ...state.board, sold: currentSold(state.board) } });
      }

      if (request.method === "POST" && (path === "/api/login" || path === "/login")) {
        const body = await request.json().catch(() => ({}));
        const password = String(body.password || "").trim();
        if (!password) return json({ ok: false, error: "请输入密码或授权码" }, 400);
        const state = await getState(env);
        const hash = await sha256Hex(password);
        if (hash === state.adminHash || hash === env.ADMIN_HASH) {
          const token = await makeToken(hmacSecret, "admin");
          return json({ ok: true, role: "admin", token });
        }
        if (state.editors[hash]) {
          const token = await makeToken(hmacSecret, "editor");
          return json({ ok: true, role: "editor", token, label: state.editors[hash].label || "编辑" });
        }
        return json({ ok: false, error: "密码或授权码不对" }, 401);
      }

      if (request.method === "POST" && (path === "/api/save" || path === "/save")) {
        const session = await readToken(hmacSecret, request.headers.get("authorization") || "");
        if (!session) return json({ ok: false, error: "请先授权登录" }, 401);
        const body = await request.json().catch(() => ({}));
        const state = await getState(env);
        const current = state.board;

        if (session.role === "admin") {
          const next = sanitizeBoard(body.board, current);
          if (!next.sell.length || !next.buy.length) {
            return json({ ok: false, error: "出售和购买至少各留一行" }, 400);
          }
          state.board = next;
          await putState(env, state);
          await mirrorToGitHub(env, next);
          return json({ ok: true, board: next });
        }

        // editor: append-only on sell/buy; cannot change titles/footer/existing rows
        if (session.role === "editor") {
          const incoming = body.board || {};
          const sellNext = Array.isArray(incoming.sell) ? incoming.sell : null;
          const buyNext = Array.isArray(incoming.buy) ? incoming.buy : null;
          if (!sellNext || !buyNext) return json({ ok: false, error: "缺少清单数据" }, 400);
          if (!isAppendOnly(current.sell, sellNext) || !isAppendOnly(current.buy, buyNext)) {
            return json({ ok: false, error: "授权账号只能添加新行，不能修改或删除已有内容" }, 403);
          }
          if (sellNext.length === current.sell.length && buyNext.length === current.buy.length) {
            return json({ ok: false, error: "没有新的行可保存" }, 400);
          }
          // ignore any title/footer/sold changes from editor: 已售出只能由管理员改
          const next = {
            ...current,
            sell: sellNext.map(normalizeRow),
            buy: buyNext.map(normalizeRow),
            sold: currentSold(current),
            updatedAt: new Date().toISOString(),
          };
          state.board = next;
          await putState(env, state);
          await mirrorToGitHub(env, next);
          return json({ ok: true, board: next });
        }

        return json({ ok: false, error: "无权限" }, 403);
      }

      if (request.method === "GET" && (path === "/api/editors" || path === "/editors")) {
        const session = await readToken(hmacSecret, request.headers.get("authorization") || "");
        if (!session || session.role !== "admin") return json({ ok: false, error: "需要管理员" }, 401);
        const state = await getState(env);
        const list = Object.entries(state.editors).map(([hash, info]) => ({
          hash,
          label: info.label || "编辑",
          createdAt: info.createdAt || null,
        }));
        return json({ ok: true, editors: list });
      }

      if (request.method === "POST" && (path === "/api/editors" || path === "/editors")) {
        const session = await readToken(hmacSecret, request.headers.get("authorization") || "");
        if (!session || session.role !== "admin") return json({ ok: false, error: "需要管理员" }, 401);
        const body = await request.json().catch(() => ({}));
        const action = String(body.action || "");
        const state = await getState(env);

        if (action === "add") {
          const code = String(body.code || "").trim();
          const label = String(body.label || "编辑").trim() || "编辑";
          if (code.length < 4) return json({ ok: false, error: "授权码至少 4 位" }, 400);
          const hash = await sha256Hex(code);
          if (hash === state.adminHash) return json({ ok: false, error: "授权码不能和管理密码相同" }, 400);
          state.editors[hash] = { label, createdAt: new Date().toISOString() };
          await putState(env, state);
          return json({ ok: true, hash, label });
        }

        if (action === "revoke") {
          const hash = String(body.hash || "").trim();
          if (!hash || !state.editors[hash]) return json({ ok: false, error: "找不到这个授权" }, 404);
          delete state.editors[hash];
          await putState(env, state);
          return json({ ok: true });
        }

        return json({ ok: false, error: "未知操作" }, 400);
      }

      if (path === "/" || path === "/api") {
        return json({
          ok: true,
          service: "dn-trade-board",
          endpoints: ["/api/board", "/api/login", "/api/save", "/api/editors"],
        });
      }

      return json({ ok: false, error: "not found" }, 404);
    } catch (e) {
      return json({ ok: false, error: "服务器错误", detail: String(e && e.message ? e.message : e) }, 500);
    }
  },
};
