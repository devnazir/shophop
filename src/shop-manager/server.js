#!/usr/bin/env node
// Local "Shop manager" web UI: add/sign in stores, set aliases and the writable flag.
// Binds to 127.0.0.1 only, and every API call needs the random session token in the URL,
// so other websites in your browser can't drive it.
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { listShops, loadConfig, saveConfig, normalize } from "../core/shops.js";
import { directory } from "../core/directory.js";
import { readAudit } from "../core/audit.js";
import { listApprovals, decide } from "../core/approvals.js";
import { UI_PORT, CONFIG_PATH, AUDIT_PATH } from "../settings.js";
import { startAuth, getAuthJob } from "../shopify/auth.js";

const HTML_PATH = fileURLToPath(new URL("./page.html", import.meta.url));

const STORE_RE = /^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/;
const SCOPE_RE = /^(unauthenticated_)?(read|write)_[a-z_]+$/;
const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

async function body(req) {
  let s = "";
  for await (const c of req) { s += c; if (s.length > 64_000) throw new Error("body too large"); }
  return s ? JSON.parse(s) : {};
}

const send = (res, status, obj) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
};

export async function startShopManager({ port = UI_PORT } = {}) {
  const token = randomBytes(16).toString("hex");

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    try {
      if (url.pathname === "/" && req.method === "GET") {
        if (url.searchParams.get("t") !== token) { res.writeHead(403); return res.end("Forbidden. Open the link printed by shophop."); }
        const html = (await readFile(HTML_PATH, "utf8")).replace("__TOKEN__", token);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(html);
      }
      if (!url.pathname.startsWith("/api/")) { res.writeHead(404); return res.end(); }
      if (req.headers["x-token"] !== token && url.searchParams.get("t") !== token) return send(res, 403, { error: "bad token" });

      // GET /api/shops
      if (url.pathname === "/api/shops" && req.method === "GET") {
        return send(res, 200, { configFile: CONFIG_PATH, ...(await listShops()) });
      }

      // GET /api/directory[?refresh=1]  → every store in the user's Shopify organizations, merged with shophop's settings
      if (url.pathname === "/api/directory" && req.method === "GET") {
        return send(res, 200, await directory({ refresh: url.searchParams.get("refresh") === "1" }));
      }

      // GET /api/approvals  → copy-into-production requests;  POST /api/approvals {id, action, confirm}
      if (url.pathname === "/api/approvals" && req.method === "GET") {
        return send(res, 200, { approvals: await listApprovals() });
      }
      if (url.pathname === "/api/approvals" && req.method === "POST") {
        const b = await body(req);
        try { return send(res, 200, { approval: await decide(String(b.id || ""), b.action, b.confirm) }); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }

      // GET /api/audit?limit=50
      if (url.pathname === "/api/audit" && req.method === "GET") {
        const limit = Math.min(Number(url.searchParams.get("limit")) || 50, 500);
        return send(res, 200, { auditFile: AUDIT_PATH, entries: await readAudit({ limit }) });
      }

      // PUT /api/shops  {alias, store, writable, note, previousAlias?}
      if (url.pathname === "/api/shops" && req.method === "PUT") {
        const b = await body(req);
        const store = normalize(b.store || "");
        const alias = String(b.alias || "").trim().toLowerCase();
        if (!STORE_RE.test(store)) return send(res, 400, { error: "Store must look like name.myshopify.com" });
        if (!ALIAS_RE.test(alias)) return send(res, 400, { error: "Alias: lowercase letters, digits, - or _, max 32 chars" });
        const cfg = await loadConfig();
        const clash = Object.entries(cfg).find(([a, c]) => a === alias && normalize(c.store) !== store);
        if (clash) return send(res, 400, { error: `Alias "${alias}" is already used by ${clash[1].store}` });
        for (const [a, c] of Object.entries(cfg)) if (normalize(c.store) === store) delete cfg[a]; // one alias per store
        cfg[alias] = {
          store,
          writable: b.writable === true,
          ...(b.writable === true && b.allowDestructive === true && { allowDestructive: true }),
          ...(b.production === true && { production: true }),
          ...(b.note ? { note: String(b.note).slice(0, 200) } : {}),
        };
        await saveConfig(cfg);
        return send(res, 200, { ok: true });
      }

      // DELETE /api/shops?store=...  → hide the store from shophop (the CLI has no sign-out command).
      // POST /api/shops/restore {store} → show it again. Signing in again (PUT) also restores it.
      if (url.pathname === "/api/shops" && req.method === "DELETE") {
        const store = normalize(url.searchParams.get("store") || "");
        if (!STORE_RE.test(store)) return send(res, 400, { error: "Bad store" });
        const cfg = await loadConfig();
        for (const [a, c] of Object.entries(cfg)) if (normalize(c.store) === store) delete cfg[a];
        cfg[`~removed-${store.split(".")[0]}`] = { store, hidden: true, removedAt: new Date().toISOString() };
        await saveConfig(cfg);
        return send(res, 200, { ok: true });
      }
      if (url.pathname === "/api/shops/restore" && req.method === "POST") {
        const store = normalize((await body(req)).store || "");
        const cfg = await loadConfig();
        for (const [a, c] of Object.entries(cfg)) if (normalize(c.store) === store && c.hidden) delete cfg[a];
        await saveConfig(cfg);
        return send(res, 200, { ok: true });
      }

      // POST /api/auth  {store, scopes[]}
      if (url.pathname === "/api/auth" && req.method === "POST") {
        const b = await body(req);
        const store = normalize(b.store || "");
        const scopes = [...new Set((b.scopes || []).map((s) => String(s).trim()).filter(Boolean))];
        if (!STORE_RE.test(store)) return send(res, 400, { error: "Store must look like name.myshopify.com" });
        if (!scopes.length || !scopes.every((s) => SCOPE_RE.test(s))) return send(res, 400, { error: "Pick at least one valid scope" });
        const job = startAuth(store, scopes, { purpose: "shop-manager" });
        return send(res, 200, { id: job.id });
      }

      // GET /api/auth/<id>/events  (Server-Sent Events)
      const m = url.pathname.match(/^\/api\/auth\/([a-f0-9]+)\/events$/);
      if (m && req.method === "GET") {
        const job = getAuthJob(m[1]);
        if (!job) return send(res, 404, { error: "no such job" });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        const write = (evt) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
        for (const l of job.lines) write({ type: "line", data: l });
        if (job.done) { write({ type: "done", data: { code: job.code } }); return res.end(); }
        job.listeners.add(write);
        req.on("close", () => job.listeners.delete(write));
        return;
      }

      // POST /api/auth/<id>/cancel
      const c = url.pathname.match(/^\/api\/auth\/([a-f0-9]+)\/cancel$/);
      if (c && req.method === "POST") { getAuthJob(c[1])?.kill?.(); return send(res, 200, { ok: true }); }

      send(res, 404, { error: "not found" });
    } catch (e) {
      send(res, 500, { error: e.message });
    }
  });

  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/?t=${token}`;
  return { url, server };
}

// Ways to open a link in the user's browser, best first. Each is started directly, never through a shell,
// so the link isn't re-parsed.
function browserCommands(url) {
  // Windows: the standard URL handler.
  if (process.platform === "win32") return [["rundll32", ["url.dll,FileProtocolHandler", url]]];
  if (process.platform === "darwin") return [["open", [url]]];
  const linux = [["xdg-open", [url]], ["gio", ["open", url]], ["sensible-browser", [url]]];
  // WSL (Ubuntu on Windows) usually has no Linux browser and no xdg-open: hand the link to Windows. Windows can
  // reach the Shop Manager on 127.0.0.1 because WSL forwards localhost.
  if (isWsl()) return [["wslview", [url]], ["rundll32.exe", ["url.dll,FileProtocolHandler", url]], ...linux];
  return linux;
}

let wsl;
export function isWsl() {
  if (wsl === undefined) {
    try { wsl = process.platform === "linux" && (!!process.env.WSL_DISTRO_NAME || /microsoft/i.test(readFileSync("/proc/version", "utf8"))); }
    catch { wsl = false; }
  }
  return wsl;
}

/** Open a link in the user's browser. Resolves true if a browser opener ran successfully. */
export async function openInBrowser(url) {
  for (const [file, args] of browserCommands(url)) {
    const ok = await new Promise((resolve) => execFile(file, args, { timeout: 15_000 }, (err) => resolve(!err)));
    if (ok) return true;
  }
  return false;
}
