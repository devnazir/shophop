// The in-chat store picker: the organization's store list, read-only connect, and write access as a second step.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makeEnv, connect, session } from "./helpers.js";

const ORG = "129000896";
const DEV = "dev-one.myshopify.com", LIVE = "live-one.myshopify.com", NEW = "new-one.myshopify.com", COLLAB = "collab-one.myshopify.com";
const orgStore = (store, name, type) => ({ store, name, type, organizationId: ORG, organizationName: "Agency", createdAt: "2026-01-01T00:00:00Z" });
const ORG_STATE = {
  organizations: [{ id: ORG, gid: `gid://organization/Organization/${ORG}`, name: "Agency", status: "ACTIVE", shopCount: 4, url: "" }],
  orgStores: [orgStore(DEV, "Dev one", "dev"), orgStore(LIVE, "Live one", "production"), orgStore(NEW, "New one", "dev"), orgStore(COLLAB, "Collab one", "collaborator")],
};
const UI = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } };
const config = (env) => JSON.parse(readFileSync(env.env.SHOPHOP_CONFIG, "utf8")).shops;
const configFor = (env, store) => Object.values(config(env)).find((c) => c.store === store);

const opened = [];
after(() => Promise.all(opened.map((s) => s.close())));
async function open(env, opts) { const s = await connect(env.env, opts); opened.push(s); return s; }

async function waitDone(srv, jobId) {
  const r = await srv.call("connect_status", { jobId, waitSeconds: 20 });
  assert.notEqual(r.json.state, "waiting_for_approval");
  return r.json;
}

test("the picker is an MCP App: tool points at a ui:// resource served as text/html;profile=mcp-app", async () => {
  const srv = await open(makeEnv({ ...ORG_STATE }), { capabilities: UI });
  const { tools } = await srv.client.listTools();
  const pick = tools.find((t) => t.name === "pick_store");
  assert.equal(pick._meta.ui.resourceUri, "ui://shophop/store-picker.html");
  assert.equal(pick._meta["ui/resourceUri"], "ui://shophop/store-picker.html");
  assert.deepEqual(tools.find((t) => t.name === "grant_store_write")._meta.ui.visibility, ["app"], "only the picker's button may grant write");
  const res = await srv.client.readResource({ uri: "ui://shophop/store-picker.html" });
  assert.equal(res.contents[0].mimeType, "text/html;profile=mcp-app");
  assert.match(res.contents[0].text, /ui\/initialize/);
});

test("the store list merges the organization with shophop's state", async () => {
  const env = makeEnv({ ...ORG_STATE, sessions: [session(DEV), session(LIVE)], config: { live: { store: LIVE, writable: true, production: true } } });
  const srv = await open(env, { capabilities: UI });
  const r = await srv.call("picker_stores");
  const by = Object.fromEntries(r.structured.stores.map((s) => [s.store, s]));
  assert.equal(r.structured.source, "cli");
  assert.equal(by[DEV].access, "read");
  assert.equal(by[LIVE].access, "write");
  assert.equal(by[LIVE].live, true);
  assert.equal(by[NEW].access, "not_connected");
  assert.equal(by[COLLAB].live, true);
  assert.match(by[COLLAB].note, /merchant/);
  assert.equal(r.structured.stores[0].store, LIVE, "connected stores first");
  assert.ok(r.structured.writeAreas.some((a) => a.key === "products"));

  const ui = await srv.call("pick_store", { search: "one" });
  assert.match(ui.all, /picker is shown in the chat/);
  // The list travels with the result, for hosts that don't let the picker call tools itself.
  assert.equal(ui.structured.stores.length, 4);
  assert.ok(ui.structured.writeAreas.length > 0);
  assert.doesNotMatch(ui.texts[0], /new-one/, "Claude gets a summary, not every store");
});

test("connect is read-only and leaves the store read only in shophop", async () => {
  const env = makeEnv({ ...ORG_STATE });
  const srv = await open(env);
  const r = await srv.call("connect_store", { store: NEW });
  assert.equal(r.isError, false);
  assert.ok(r.json.scopes.every((s) => s.startsWith("read_")), "a connect asks for read scopes only");
  assert.match(r.json.approvalUrl, /oauth\/authorize/);
  const done = await waitDone(srv, r.json.jobId);
  assert.equal(done.state, "approved");
  assert.equal(done.access, "read");
  assert.equal(configFor(env, NEW).writable, false);

  const write = await srv.call("shop_mutation", { shop: done.shop, mutation: 'mutation { tagsAdd(id: "1", tags: ["a"]) { userErrors { message } } }' });
  assert.equal(write.isError, true);
  assert.match(write.all, /read-only/);
  assert.match(write.all, /Grant write/);

  const again = await srv.call("connect_store", { store: NEW });
  assert.match(again.json.note, /Already connected/);
});

test("connecting a live store marks it production", async () => {
  const env = makeEnv({ ...ORG_STATE });
  const srv = await open(env);
  const r = await srv.call("connect_store", { store: LIVE });
  await waitDone(srv, r.json.jobId);
  assert.equal(configFor(env, LIVE).production, true);
});

test("a declined sign-in changes nothing", async () => {
  const env = makeEnv({ ...ORG_STATE, authFail: true });
  const srv = await open(env);
  const r = await srv.call("connect_store", { store: NEW });
  const done = await waitDone(srv, r.json.jobId);
  assert.equal(done.state, "failed");
  assert.equal(done.access, "not_connected");
  assert.equal(configFor(env, NEW), undefined);
});

test("Claude can't grant write: refused without the picker, hidden from the model with it", async () => {
  const env = makeEnv({ ...ORG_STATE, sessions: [session(DEV)] });
  const plain = await open(env);
  const r = await plain.call("grant_store_write", { store: DEV, areas: ["products"] });
  assert.equal(r.isError, true);
  assert.match(r.all, /granted by the user/);
  assert.equal(env.state().authRequests, undefined, "no sign-in was started");
});

test("grant write: ticked scopes, live warning, writable only after Shopify grants them", async () => {
  const env = makeEnv({ ...ORG_STATE, sessions: [session(DEV, ["read_products"]), session(LIVE, ["read_products"])] });
  const srv = await open(env, { capabilities: UI });

  const notConnected = await srv.call("grant_store_write", { store: NEW, areas: ["products"] });
  assert.match(notConnected.all, /Connect .* read-only first/);

  const live = await srv.call("grant_store_write", { store: LIVE, areas: ["products"] });
  assert.equal(live.isError, true);
  assert.match(live.all, /live store/);

  const bad = await srv.call("grant_store_write", { store: DEV, areas: ["everything"] });
  assert.match(bad.all, /Unknown write area/);

  const r = await srv.call("grant_store_write", { store: DEV, areas: ["products", "inventory"] });
  assert.equal(r.isError, false);
  assert.ok(r.json.scopes.includes("write_products") && r.json.scopes.includes("write_inventory") && r.json.scopes.includes("read_orders"));
  assert.ok(!r.json.scopes.includes("write_orders"), "only the ticked areas");
  const done = await waitDone(srv, r.json.jobId);
  assert.equal(done.state, "approved");
  assert.equal(done.access, "write");
  assert.equal(configFor(env, DEV).writable, true);
  assert.notEqual(configFor(env, DEV).allowDestructive, true, "deletes stay off");

  const del = await srv.call("shop_mutation", { shop: done.shop, mutation: 'mutation { productDelete(input: {id: "1"}) { userErrors { message } } }' });
  assert.match(del.all, /destructive/);
  const ok = await srv.call("shop_mutation", { shop: done.shop, mutation: 'mutation { tagsAdd(id: "1", tags: ["a"]) { userErrors { message } } }' });
  assert.equal(ok.isError, false);

  const ro = await srv.call("make_store_read_only", { store: DEV });
  assert.equal(ro.isError, false);
  assert.equal(configFor(env, DEV).writable, false);
});

test("grant write stays read only when Shopify grants fewer scopes", async () => {
  const env = makeEnv({ ...ORG_STATE, sessions: [session(DEV)], authGrant: ["read_products"] });
  const srv = await open(env, { capabilities: UI });
  const r = await srv.call("grant_store_write", { store: DEV, areas: ["products"] });
  const done = await waitDone(srv, r.json.jobId);
  assert.equal(done.state, "failed");
  assert.match(done.error, /didn't grant write_products/);
  assert.notEqual(configFor(env, DEV)?.writable, true);
});

test("elicitation fallback: a dropdown of stores, then a read-only connect", async () => {
  const env = makeEnv({ ...ORG_STATE, sessions: [session(DEV)] });
  let asked;
  const srv = await open(env, {
    capabilities: { elicitation: { form: {} } },
    onElicit: (params) => { asked = params; return { action: "accept", content: { store: NEW } }; },
  });
  const r = await srv.call("pick_store");
  const options = asked.requestedSchema.properties.store.oneOf.map((o) => o.const);
  assert.ok(options.includes(NEW) && !options.includes(DEV), "only stores that aren't connected yet");
  assert.equal(r.json.picked, NEW);
  const done = await waitDone(srv, r.json.jobId);
  assert.equal(done.access, "read");
});

test("plain fallback, and typing a domain when the CLI can't list the organization", async () => {
  const env = makeEnv({ orgError: "Not logged in", sessions: [session(DEV)] });
  const srv = await open(env);
  const r = await srv.call("pick_store");
  assert.match(r.all, /dev-one \(dev-one\.myshopify\.com\): connected, read only/);
  assert.match(r.all, /myshopify\.com domain/);
  const c = await srv.call("connect_store", { store: "typed-store" });
  assert.equal(c.json.unlisted, true);
  assert.equal(c.json.store, "typed-store.myshopify.com");
  await waitDone(srv, c.json.jobId);
});

test("the picker's Shop Manager link stays out of what Claude reads", async () => {
  const env = makeEnv({ ...ORG_STATE });
  const srv = await open(env, { capabilities: UI });
  const r = await srv.client.callTool({ name: "picker_shop_manager", arguments: {} });
  const url = r._meta["shophop/shopManagerUrl"];
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=[a-f0-9]{32}$/);
  const token = url.split("t=")[1];
  assert.doesNotMatch(JSON.stringify(r.content), new RegExp(token));
  assert.equal(r.structuredContent, undefined);
  const page = await fetch(url);
  assert.equal(page.status, 200);

  const plain = await open(env);
  const p = await plain.call("picker_shop_manager");
  assert.equal(p.isError, true);
  assert.match(p.all, /open_shop_manager/);
});

test("a read-only store whose sign-in kept write scopes says so, and writes stay refused", async () => {
  // The Shopify CLI adds the scopes a store already granted to every sign-in, so they survive a read-only connect.
  const env = makeEnv({ ...ORG_STATE, sessions: [session(DEV, ["write_products"])] });
  const srv = await open(env, { capabilities: UI });
  const r = await srv.call("picker_stores");
  const dev = r.structured.stores.find((s) => s.store === DEV);
  assert.equal(dev.access, "read");
  assert.equal(dev.tokenCanWrite, true);
  const w = await srv.call("shop_mutation", { shop: dev.alias, mutation: 'mutation { tagsAdd(id: "1", tags: ["a"]) { userErrors { message } } }' });
  assert.match(w.all, /read-only/);
});
