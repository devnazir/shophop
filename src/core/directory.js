// The store directory behind the in-chat picker: every store in the user's Shopify organizations (from the
// Shopify CLI, since Shopify has no public API for it), merged with what shophop knows about each one.
//
// Access model: connecting is read-only (read_* scopes, the store stays "read only" in shophop). Write access is a
// second, per-store step: the user ticks write areas, approves them on Shopify's page, and only then does shophop
// mark the store writable. Deletes and other destructive changes still need the Shop Manager.
import { organizationList, storeList } from "../shopify/cli.js";
import { listShops, loadConfig, saveConfig, normalize } from "./shops.js";

/** Scopes a Connect requests. Read only. */
export const READ_SCOPES = ["read_products", "read_orders", "read_customers", "read_content", "read_themes"];

/** Areas the user can tick for write access, as [key, label]. Each becomes `write_<key>`. */
export const WRITE_AREAS = [
  ["products", "Products & collections"], ["inventory", "Inventory"], ["customers", "Customers"],
  ["orders", "Orders"], ["discounts", "Discounts"], ["content", "Online store content"],
  ["themes", "Themes"], ["metaobjects", "Metaobjects"], ["files", "Files"],
];
const WRITE_KEYS = new Set(WRITE_AREAS.map(([k]) => k));

export const STORE_RE = /^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/;

// What each store type means for access, shown next to the store.
const TYPE_NOTES = {
  production: "Live store.",
  collaborator: "Collaborator access: you can only do what the merchant allowed, and signing in may need their approval.",
  "client-transfer": "Client transfer store: access may end once it is handed over to the merchant.",
};
/** Stores that get a warning before write access is granted. */
export const isLive = (entry) => entry.type === "production" || entry.type === "collaborator" || entry.production === true;

// `shopify store list` takes seconds and the organization rarely changes, so keep it a few minutes.
const ORG_TTL_MS = 5 * 60_000;
let orgCache = null; // { at, value }
let orgPending = null;

async function loadOrgStores() {
  const orgs = await organizationList();
  if (!orgs.ok) return { ok: false, error: orgs.error };
  const active = orgs.data.filter((o) => o.status !== "LOCKED");
  // The default list leaves out collaborator stores, so ask for those separately. Their entries often have no
  // `type`, so tag them.
  const lists = await Promise.all(active.flatMap((o) => [
    storeList(o.id).then((r) => ({ org: o, ...r })),
    storeList(o.id, { type: "collaborator" }).then((r) => ({ org: o, ...r, ...(r.ok && { data: r.data.map((s) => ({ ...s, type: s.type ?? "collaborator" })) }) })),
  ]));
  const failed = lists.filter((l) => !l.ok);
  if (failed.length === lists.length && lists.length) return { ok: false, error: failed[0].error };
  return {
    ok: true,
    organizations: active.map((o) => ({ id: o.id, name: o.name, shopCount: o.shopCount })),
    stores: lists.flatMap((l) => (l.ok ? l.data : [])),
    warnings: [
      ...failed.map((l) => `Couldn't list the stores of ${l.org.name}: ${l.error?.message ?? "Shopify CLI error"}`),
      ...lists.filter((l) => l.truncated).map((l) => `The store list of ${l.org.name} was cut short by the Shopify CLI.`),
      ...lists.map((l) => l.notice).filter(Boolean),
    ],
  };
}

function orgStores({ refresh = false } = {}) {
  if (!refresh && orgCache && Date.now() - orgCache.at < ORG_TTL_MS) return Promise.resolve(orgCache.value);
  orgPending ||= loadOrgStores()
    .then((value) => { if (value.ok) orgCache = { at: Date.now(), value }; return value; })
    .finally(() => { orgPending = null; });
  return orgPending;
}

const accessOf = (shop) => (!shop || !shop.authed ? "not_connected" : shop.writable ? "write" : "read");

/**
 * Every store the picker can show: { stores, organizations, source, warnings, cliError? }.
 * `source` is "cli" when the organization list worked, "shophop" when only shophop's own stores could be listed
 * (CLI missing, too old, or logged out); then the user can still type a domain to connect.
 */
export async function directory({ refresh = false, search } = {}) {
  const [org, mine] = await Promise.all([orgStores({ refresh }), listShops()]);
  const byStore = new Map(mine.shops.map((s) => [s.store, s]));
  const removed = new Set(mine.removed);
  const seen = new Set();
  const stores = [];

  const add = (store, info) => {
    if (seen.has(store)) return;
    seen.add(store);
    const shop = byStore.get(store);
    const type = info.type ?? (shop?.production ? "production" : undefined);
    const entry = {
      store,
      name: info.name || shop?.alias || store.split(".")[0],
      ...(info.primaryDomain && info.primaryDomain !== store && { primaryDomain: info.primaryDomain }),
      ...(type && { type }),
      ...(info.organizationName && { organization: info.organizationName }),
      ...(info.plan && { plan: info.plan }),
      access: removed.has(store) ? "removed" : accessOf(shop),
      ...(shop && { alias: shop.alias, production: shop.production, allowDestructive: shop.allowDestructive }),
      ...(shop?.scopes && { scopes: shop.scopes }),
      ...(shop?.user && { user: shop.user }),
    };
    entry.live = isLive(entry);
    if (TYPE_NOTES[type]) entry.note = TYPE_NOTES[type];
    // `shopify store auth` always adds the scopes a store already granted, so a read-only connect can't drop
    // write scopes from an earlier sign-in. shophop still refuses writes; say so rather than imply the token is read-only.
    if (entry.access === "read" && shop?.scopes?.some((s) => s.startsWith("write_"))) {
      entry.tokenCanWrite = true;
      entry.tokenNote = "Its Shopify sign-in still has write scopes from an earlier approval (Shopify keeps them). shophop refuses every write on it anyway.";
    }
    stores.push(entry);
  };

  if (org.ok) for (const s of org.stores) add(normalize(s.store), s);
  for (const s of mine.shops) add(s.store, {}); // signed in through shophop but not in an organization we can list

  // Connected stores first, then by name.
  const rank = { write: 0, read: 1, not_connected: 2, removed: 3 };
  stores.sort((a, b) => rank[a.access] - rank[b.access] || a.name.localeCompare(b.name));

  const q = search?.trim().toLowerCase();
  const shown = q ? stores.filter((s) => [s.name, s.store, s.alias, s.primaryDomain, s.type].some((v) => v?.toLowerCase().includes(q))) : stores;

  return {
    source: org.ok ? "cli" : "shophop",
    organizations: org.ok ? org.organizations : [],
    total: stores.length,
    stores: shown,
    warnings: [...(org.ok ? org.warnings : []), ...(mine.authListError ? [`Couldn't read the Shopify CLI's sign-ins: ${mine.authListError.message}`] : [])],
    ...(!org.ok && {
      cliError: org.error?.message ?? "Shopify CLI error",
      fallback: "The organization's store list needs a recent, logged-in Shopify CLI (`shopify organization list`). Until then, connect a store by its myshopify.com domain.",
    }),
  };
}

/** Look one store up in the directory, or describe a typed domain that isn't listed. */
export async function findStore(ref) {
  const store = normalize(ref);
  if (!STORE_RE.test(store)) throw new Error(`"${ref}" isn't a store domain. Use name.myshopify.com.`);
  const { stores } = await directory();
  return stores.find((s) => s.store === store) ?? { store, name: store.split(".")[0], access: "not_connected", live: false, unlisted: true };
}

/** The scopes for a write grant: the read scopes plus write_<area> for each ticked area. */
export function writeGrantScopes(areas, currentScopes = []) {
  const bad = areas.filter((a) => !WRITE_KEYS.has(a));
  if (bad.length) throw new Error(`Unknown write area: ${bad.join(", ")}. Choose from ${[...WRITE_KEYS].join(", ")}.`);
  if (!areas.length) throw new Error("Tick at least one area to write to.");
  const reads = currentScopes.filter((s) => s.startsWith("read_"));
  return [...new Set([...READ_SCOPES, ...reads, ...areas.map((a) => `write_${a}`)])];
}

// ---- config changes after an approval ----

function uniqueAlias(cfg, store) {
  const base = store.split(".")[0].replace(/[^a-z0-9_-]/g, "-").slice(0, 28) || "store";
  let alias = base;
  for (let n = 2; cfg[alias] && normalize(cfg[alias].store) !== store; n++) alias = `${base}-${n}`;
  return alias;
}

// Find (or create) the one config entry for a store. Signing in again un-removes a store.
function entryFor(cfg, store) {
  for (const [a, c] of Object.entries(cfg)) if (normalize(c.store) === store && c.hidden) delete cfg[a];
  const found = Object.entries(cfg).find(([, c]) => normalize(c.store) === store);
  if (found) return found[1];
  const alias = uniqueAlias(cfg, store);
  cfg[alias] = { store };
  return cfg[alias];
}

/** After a read-only connect: the store is read only, and marked production if Shopify says it is live. */
export async function markConnected(store, { type } = {}) {
  const cfg = await loadConfig();
  const e = entryFor(cfg, store);
  e.writable = false;
  delete e.allowDestructive;
  if (type === "production") e.production = true;
  await saveConfig(cfg);
}

/** After the user approved write scopes on Shopify's page. Deletes stay off (Shop Manager only). */
export async function markWritable(store, { type } = {}) {
  const cfg = await loadConfig();
  const e = entryFor(cfg, store);
  e.writable = true;
  if (type === "production") e.production = true;
  await saveConfig(cfg);
}

/** Back to read only. Always allowed: it only takes access away. */
export async function markReadOnly(store) {
  const cfg = await loadConfig();
  const found = Object.values(cfg).find((c) => normalize(c.store) === store && !c.hidden);
  if (!found) return false;
  found.writable = false;
  delete found.allowDestructive;
  await saveConfig(cfg);
  return true;
}
