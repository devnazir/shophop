import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makeEnv, session } from "./helpers.js";

const DEV = "dev-fake.myshopify.com";
const ORG = "1";
const e = makeEnv({
  sessions: [session(DEV)], config: { dev: { store: DEV, writable: true } },
  organizations: [{ id: ORG, gid: "", name: "Agency", status: "ACTIVE", shopCount: 3, url: "" }],
  orgStores: [
    { store: DEV, name: "Dev fake", type: "dev", plan: "basic", organizationId: ORG, organizationName: "Agency", createdAt: "" },
    { store: "client-x.myshopify.com", name: "Client X", type: "collaborator", plan: "plus", organizationId: ORG, organizationName: "Agency", createdAt: "" },
  ],
});
Object.assign(process.env, e.env);
const { startShopManager } = await import("../src/shop-manager/server.js");
const { url, server } = await startShopManager({ port: 0 });
after(() => server.close());
const base = url.split("/?")[0], token = url.split("t=")[1];
const call = (path, opts = {}) => fetch(base + path, { ...opts, headers: { "x-token": token, "content-type": "application/json" } }).then(async (r) => ({ status: r.status, json: await r.json() }));
const config = () => JSON.parse(readFileSync(e.env.SHOPHOP_CONFIG, "utf8")).shops;

test("requests without the token are refused", async () => {
  const r = await fetch(`${base}/api/shops`);
  assert.equal(r.status, 403);
});

test("remove hides the store; restore brings it back", async () => {
  assert.equal((await call(`/api/shops?store=${DEV}`, { method: "DELETE" })).status, 200);
  let r = await call("/api/shops");
  assert.equal(r.json.shops.length, 0);
  assert.deepEqual(r.json.removed, [DEV]);
  assert.ok(Object.values(config()).every((c) => c.hidden), "settings cleared, only the hidden marker left");

  await call("/api/shops/restore", { method: "POST", body: JSON.stringify({ store: DEV }) });
  r = await call("/api/shops");
  assert.deepEqual(r.json.shops.map((s) => s.alias), ["dev-fake"]);
  assert.equal(r.json.shops[0].writable, false, "restored stores come back read-only");
});

test("saving settings maps access levels and also un-hides a removed store", async () => {
  await call(`/api/shops?store=${DEV}`, { method: "DELETE" });
  const r = await call("/api/shops", { method: "PUT", body: JSON.stringify({ store: DEV, alias: "dev", writable: true, allowDestructive: true, production: true }) });
  assert.equal(r.status, 200);
  assert.deepEqual(config(), { dev: { store: DEV, writable: true, allowDestructive: true, production: true } });
  const s = (await call("/api/shops")).json.shops[0];
  assert.equal(s.allowDestructive, true);
});

test("destructive needs writable, and bad input is rejected", async () => {
  await call("/api/shops", { method: "PUT", body: JSON.stringify({ store: DEV, alias: "dev", writable: false, allowDestructive: true }) });
  assert.equal(config().dev.allowDestructive, undefined);
  assert.equal((await call("/api/shops", { method: "PUT", body: JSON.stringify({ store: "evil.com", alias: "x" }) })).status, 400);
  assert.equal((await call("/api/shops", { method: "PUT", body: JSON.stringify({ store: DEV, alias: "Bad Name!" }) })).status, 400);
});

test("the directory lists the organization's stores, collaborator stores included, with shophop's settings", async () => {
  const r = await call("/api/directory");
  assert.equal(r.status, 200);
  const by = Object.fromEntries(r.json.stores.map((s) => [s.store, s]));
  assert.equal(by[DEV].access, "read", "connected (an earlier test restored it read-only)");
  assert.equal(by[DEV].plan, "basic");
  assert.equal(by["client-x.myshopify.com"].type, "collaborator", "collaborator stores are fetched separately and tagged");
  assert.equal(by["client-x.myshopify.com"].access, "not_connected");
  assert.equal((await fetch(`${base}/api/directory`)).status, 403, "needs the token like every other endpoint");
});
