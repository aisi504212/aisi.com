/// <reference lib="deno.unstable" />
/**
 * 龙之谷交易清单 API (Deno Deploy + Deno KV)
 * viewer 只读；editor 只能追加；admin 可改删与授权。校验全在服务端。
 */

const ADMIN_HASH = "8963b3ac044f8439489c57d51c710299a99fa8091b0362fb672e9ec4932950fc";
const BOOT_EDITORS: Record<string, { label: string; createdAt: string }> = {
  "b516b1df8d9986c5b3871fe6fe13c45cc989aaf49c725a74fcd8ab5d70922967": { label: "测试编辑", createdAt: new Date().toISOString() },
};

const DEFAULT_BOARD = {
  "version": 1,
  "title": "龙之谷交易信息",
  "subtitle": "经典大区 2010　　找我担保 微信ailove3435",
  "sellTitle": "出售",
  "buyTitle": "购买",
  "sell": [
    {
      "content": "1. 金币 5000万",
      "price": "xx元",
      "wechat": "xxx"
    },
    {
      "content": "2. 装备 XX +12",
      "price": "xx元",
      "wechat": "xxx"
    },
    {
      "content": "3. 账号出售 职业 / 等级",
      "price": "xx元",
      "wechat": "xxx"
    }
  ],
  "buy": [
    {
      "content": "1. 金币 1亿",
      "price": "xx元",
      "wechat": "xxx"
    },
    {
      "content": "2. 装备 XX +13",
      "price": "面议",
      "wechat": "xxx"
    }
  ],
  "footer": [
    "也可以双方自行交易，风险自负。",
    "账号出售只写职业、等级，不要写密码。"
  ],
  "updatedAt": "2026-12-14T06:46:40.138Z"
};

const enc = new TextEncoder();

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, OPTIONS",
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

async function sha256Hex(text: string) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hmacSign(secret: string, payload: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function b64url(str: string) {
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function b64urlDecode(str: string) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  return atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
}

type Role = "admin" | "editor";
type Row = { content: string; price: string; wechat: string };
type Board = typeof DEFAULT_BOARD;
type State = {
  board: Board;
  adminHash: string;
  editors: Record<string, { label: string; createdAt: string }>;
};

async function kv() {
  return await Deno.openKv();
}

async function getHmacSecret(db: Deno.Kv) {
  const cur = await db.get<string>(["hmacSecret"]);
  if (cur.value) return cur.value;
  const secret = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  await db.set(["hmacSecret"], secret);
  return secret;
}

async function getState(db: Deno.Kv): Promise<State> {
  const cur = await db.get<State>(["state"]);
  if (cur.value) return cur.value;
  const state: State = { board: DEFAULT_BOARD, adminHash: ADMIN_HASH, editors: { ...BOOT_EDITORS } };
  await db.set(["state"], state);
  return state;
}
async function putState(db: Deno.Kv, state: State) {
  await db.set(["state"], state);
}

async function makeToken(secret: string, role: Role) {
  const body = b64url(JSON.stringify({ role, exp: Date.now() + 7 * 24 * 3600 * 1000, iat: Date.now() }));
  return body + "." + (await hmacSign(secret, body));
}
async function readToken(secret: string, header: string | null) {
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  const i = token.lastIndexOf(".");
  if (i < 0) return null;
  const body = token.slice(0, i);
  const sig = token.slice(i + 1);
  if (sig !== (await hmacSign(secret, body))) return null;
  try {
    const data = JSON.parse(b64urlDecode(body));
    if (!data || (data.role !== "admin" && data.role !== "editor")) return null;
    if (typeof data.exp !== "number" || Date.now() > data.exp) return null;
    return data as { role: Role };
  } catch {
    return null;
  }
}

function normalizeRow(row: any): Row {
  return { content: String(row?.content ?? "").trim(), price: String(row?.price ?? "").trim(), wechat: String(row?.wechat ?? "").trim() };
}
function rowsEqual(a: Row, b: Row) {
  return a.content === b.content && a.price === b.price && a.wechat === b.wechat;
}
function isAppendOnly(prevRows: Row[], nextRows: any[]) {
  if (!Array.isArray(nextRows) || nextRows.length < prevRows.length) return false;
  for (let i = 0; i < prevRows.length; i++) if (!rowsEqual(prevRows[i], normalizeRow(nextRows[i]))) return false;
  for (let i = prevRows.length; i < nextRows.length; i++) {
    const r = normalizeRow(nextRows[i]);
    if (!r.content && !r.price && !r.wechat) return false;
  }
  return true;
}
function sanitizeBoard(input: any, fallback: Board): Board {
  const b = input && typeof input === "object" ? input : {};
  const foot = Array.isArray(b.footer) ? b.footer.map((x: any) => String(x ?? "")) : fallback.footer;
  return {
    version: 1,
    title: String(b.title ?? fallback.title),
    subtitle: String(b.subtitle ?? fallback.subtitle),
    sellTitle: String(b.sellTitle ?? fallback.sellTitle),
    buyTitle: String(b.buyTitle ?? fallback.buyTitle),
    sell: Array.isArray(b.sell) ? b.sell.map(normalizeRow) : fallback.sell,
    buy: Array.isArray(b.buy) ? b.buy.map(normalizeRow) : fallback.buy,
    footer: foot.slice(0, 4),
    updatedAt: new Date().toISOString(),
  };
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return cors();
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  try {
    const db = await kv();
    const secret = await getHmacSecret(db);

    if (request.method === "GET" && (path === "/api/board" || path === "/board")) {
      const state = await getState(db);
      return json({ ok: true, board: state.board });
    }

    if (request.method === "POST" && (path === "/api/login" || path === "/login")) {
      const body = await request.json().catch(() => ({}));
      const password = String((body as any).password || "").trim();
      if (!password) return json({ ok: false, error: "请输入密码或授权码" }, 400);
      const state = await getState(db);
      const hash = await sha256Hex(password);
      if (hash === state.adminHash) return json({ ok: true, role: "admin", token: await makeToken(secret, "admin") });
      if (state.editors[hash]) {
        return json({ ok: true, role: "editor", token: await makeToken(secret, "editor"), label: state.editors[hash].label || "编辑" });
      }
      return json({ ok: false, error: "密码或授权码不对" }, 401);
    }

    if (request.method === "POST" && (path === "/api/save" || path === "/save")) {
      const session = await readToken(secret, request.headers.get("authorization"));
      if (!session) return json({ ok: false, error: "请先授权登录" }, 401);
      const body = await request.json().catch(() => ({})) as any;
      const state = await getState(db);
      const current = state.board;
      if (session.role === "admin") {
        const next = sanitizeBoard(body.board, current);
        if (!next.sell.length || !next.buy.length) return json({ ok: false, error: "出售和购买至少各留一行" }, 400);
        state.board = next;
        await putState(db, state);
        return json({ ok: true, board: next });
      }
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
        const next = {
          ...current,
          sell: sellNext.map(normalizeRow),
          buy: buyNext.map(normalizeRow),
          updatedAt: new Date().toISOString(),
        };
        state.board = next;
        await putState(db, state);
        return json({ ok: true, board: next });
      }
      return json({ ok: false, error: "无权限" }, 403);
    }

    if (request.method === "GET" && (path === "/api/editors" || path === "/editors")) {
      const session = await readToken(secret, request.headers.get("authorization"));
      if (!session || session.role !== "admin") return json({ ok: false, error: "需要管理员" }, 401);
      const state = await getState(db);
      const list = Object.entries(state.editors).map(([hash, info]) => ({ hash, label: info.label || "编辑", createdAt: info.createdAt || null }));
      return json({ ok: true, editors: list });
    }

    if (request.method === "POST" && (path === "/api/editors" || path === "/editors")) {
      const session = await readToken(secret, request.headers.get("authorization"));
      if (!session || session.role !== "admin") return json({ ok: false, error: "需要管理员" }, 401);
      const body = await request.json().catch(() => ({})) as any;
      const state = await getState(db);
      if (body.action === "add") {
        const code = String(body.code || "").trim();
        const label = String(body.label || "编辑").trim() || "编辑";
        if (code.length < 4) return json({ ok: false, error: "授权码至少 4 位" }, 400);
        const hash = await sha256Hex(code);
        if (hash === state.adminHash) return json({ ok: false, error: "授权码不能和管理密码相同" }, 400);
        state.editors[hash] = { label, createdAt: new Date().toISOString() };
        await putState(db, state);
        return json({ ok: true, hash, label });
      }
      if (body.action === "revoke") {
        const hash = String(body.hash || "").trim();
        if (!hash || !state.editors[hash]) return json({ ok: false, error: "找不到这个授权" }, 404);
        delete state.editors[hash];
        await putState(db, state);
        return json({ ok: true });
      }
      return json({ ok: false, error: "未知操作" }, 400);
    }

    if (path === "/" || path === "/api") {
      return json({ ok: true, service: "dn-trade-board", endpoints: ["/api/board", "/api/login", "/api/save", "/api/editors"] });
    }
    return json({ ok: false, error: "not found" }, 404);
  } catch (e) {
    return json({ ok: false, error: "服务器错误", detail: String((e as any)?.message || e) }, 500);
  }
});
