// The in-chat store picker: pick a store from the Shopify organization, connect it read-only, and grant write access
// as a separate step per store.
//
// Three ways to show it, best first:
//   1. MCP App: an interactive list inside the chat (clients that advertise the MCP Apps UI extension).
//   2. Elicitation: a dropdown form the client shows the user.
//   3. Plain text: Claude lists the stores and asks which one.
// Sign-in always happens on Shopify's own page in the browser (Shopify doesn't allow it inside other apps).
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  directory, findStore, READ_SCOPES, WRITE_AREAS, writeGrantScopes, markConnected, markWritable, markReadOnly, STORE_RE,
} from "../../core/directory.js";
import { listShops, normalize } from "../../core/shops.js";
import { startAuth, getAuthJob, runningAuthFor, waitForApprovalUrl, jobView } from "../../shopify/auth.js";
import { PICKER_HTML_PATH } from "../../picker/index.js";
import { text, fail } from "../respond.js";
import { ensureShopManager } from "./stores.js";

export const PICKER_URI = "ui://shophop/store-picker.html";
export const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
const UI_EXTENSION = "io.modelcontextprotocol/ui";

// Tool metadata: show the picker for this tool's result, and who may call the tool.
// "app"-only tools are for the picker's buttons; hosts don't offer them to Claude.
const uiMeta = (visibility = ["model", "app"]) => ({ ui: { resourceUri: PICKER_URI, visibility }, "ui/resourceUri": PICKER_URI });
const appOnly = { ui: { visibility: ["app"] } };

function clientSupport(server) {
  const caps = server.server.getClientCapabilities() ?? {};
  const ui = caps.extensions?.[UI_EXTENSION];
  const elicit = caps.elicitation;
  return {
    ui: !!ui && (!Array.isArray(ui.mimeTypes) || ui.mimeTypes.includes(RESOURCE_MIME_TYPE)),
    form: !!elicit && (!!elicit.form || Object.keys(elicit).length === 0),
  };
}

const ACCESS_LABEL = { write: "connected, write enabled", read: "connected, read only", not_connected: "not connected", removed: "removed from shophop" };
const line = (s) => `- ${s.name} (${s.store})${s.type ? ` [${s.type}]` : ""}: ${ACCESS_LABEL[s.access]}${s.alias && s.access !== "not_connected" ? `, shop "${s.alias}"` : ""}`;

// Start a read-only connect, or return the one already running for that store.
async function startConnect(store, type) {
  const running = runningAuthFor(store);
  if (running) return running;
  const job = startAuth(store, READ_SCOPES, {
    purpose: "connect",
    onDone: async (j) => { if (j.code === 0) await markConnected(store, { type }); },
  });
  await waitForApprovalUrl(job);
  return job;
}

const connectNote = (job) => job.done
  ? (job.code === 0
    ? `Shopify approved it at once (the app was already approved on ${job.store}, so no approval page was needed). Call connect_status with jobId "${job.id}" for the result.`
    : `The sign-in failed. Call connect_status with jobId "${job.id}" for the details.`)
  : `Shopify's approval page for ${job.store} is opening in the user's browser (requested read-only scopes: ${job.scopes.join(", ")}). ` +
    (job.approvalUrl ? `If no tab opened, the user can open ${job.approvalUrl}. ` : "") +
    `Ask the user to approve it there, then call connect_status with jobId "${job.id}". ` +
    "If the store was approved before, Shopify may skip the page and finish by itself.";

const pickerData = (dir) => ({ ...dir, readScopes: READ_SCOPES, writeAreas: WRITE_AREAS.map(([key, label]) => ({ key, label })) });

export function registerPickerTools(server) {
  server.registerResource(
    "store-picker",
    PICKER_URI,
    { title: "Shopify store picker", description: "Pick, connect and grant write access to Shopify stores in the chat", mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [{ uri: PICKER_URI, mimeType: RESOURCE_MIME_TYPE, text: await readFile(PICKER_HTML_PATH, "utf8"), _meta: { ui: { prefersBorder: true } } }],
    }),
  );

  server.registerTool(
    "pick_store",
    {
      title: "Pick a Shopify store",
      description:
        "Show the user the stores in their Shopify organization (from the Shopify CLI) with each store's status, so they can connect one read-only " +
        "and, as a separate step, grant write access. Use it when the user wants to add, connect or choose a store, or a store is missing from list_shops. " +
        "In clients with MCP Apps the picker appears in the chat and the user acts on it there: then just wait for them. Otherwise it asks the user " +
        "with a form, or returns the list for you to present. Write access can only be granted by the user, in the picker or the Shop Manager.",
      inputSchema: {
        search: z.string().optional().describe("Filter by name or domain"),
        refresh: z.boolean().optional().describe("Reload the organization's store list instead of using the cached one"),
      },
      annotations: { readOnlyHint: true },
      _meta: uiMeta(),
    },
    async ({ search, refresh }) => {
      const dir = await directory({ search, refresh });
      const support = clientSupport(server);
      const connected = dir.stores.filter((s) => s.access === "read" || s.access === "write");
      const summary = {
        source: dir.source,
        organizations: dir.organizations.map((o) => o.name),
        storesListed: dir.stores.length,
        connected: connected.map((s) => ({ shop: s.alias, store: s.store, access: s.access, ...(s.type && { type: s.type }) })),
        ...(dir.warnings.length && { warnings: dir.warnings }),
        ...(dir.cliError && { cliError: dir.cliError, fallback: dir.fallback }),
      };

      // 1. The MCP App renders the list. It comes with this result, because some hosts don't let the picker call
      //    tools itself; where they do, the picker refreshes it with picker_stores.
      if (support.ui) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...summary, note: "The store picker is shown in the chat. The user connects stores and grants write access there; wait for them, then call list_shops. If the picker asks you to connect a store, call connect_store." }, null, 2) }],
          structuredContent: { search: search ?? "", ...pickerData(dir) },
        };
      }

      const candidates = dir.stores.filter((s) => s.access === "not_connected" || s.access === "removed");

      // 2. A dropdown form, answered by the user.
      if (support.form && candidates.length) {
        try {
          const res = await server.server.elicitInput({
            mode: "form",
            message: `Pick a store to connect read-only. Shopify's approval page opens in your browser.${dir.cliError ? ` (${dir.fallback})` : ""}`,
            requestedSchema: {
              type: "object",
              properties: {
                store: {
                  type: "string", title: "Store",
                  oneOf: candidates.slice(0, 500).map((s) => ({ const: s.store, title: `${s.name} (${s.store})${s.type ? ` · ${s.type}` : ""}` })),
                },
              },
              required: ["store"],
            },
          });
          if (res.action !== "accept" || !res.content?.store) return text({ ...summary, picked: null, note: `The user ${res.action === "decline" ? "declined" : "closed the form"}. Nothing was connected.` });
          const picked = candidates.find((s) => s.store === res.content.store);
          if (!picked) return fail(`"${res.content.store}" isn't one of the listed stores.`);
          const job = await startConnect(picked.store, picked.type);
          return text({ picked: picked.store, ...jobView(job), note: connectNote(job) });
        } catch {
          // The client advertised elicitation but couldn't show it: fall through to the plain list.
        }
      }

      // 3. Plain list for Claude to present.
      const shown = dir.stores.slice(0, 200);
      return text(
        `${dir.stores.length} store(s)${dir.organizations.length ? ` in ${dir.organizations.map((o) => o.name).join(", ")}` : ""}:\n` +
        shown.map(line).join("\n") +
        (dir.stores.length > shown.length ? `\n… and ${dir.stores.length - shown.length} more; call pick_store with a search to narrow it.` : "") +
        (dir.cliError ? `\n\n${dir.fallback} (${dir.cliError})` : "") +
        (dir.warnings.length ? `\n\nWarnings: ${dir.warnings.join(" ")}` : "") +
        "\n\nAsk the user which store to connect, then call connect_store with its domain. Connecting is read-only. " +
        "Write access is granted by the user only, in the in-chat picker or the Shop Manager (open_shop_manager).",
      );
    },
  );

  server.registerTool(
    "connect_store",
    {
      title: "Connect a Shopify store (read-only)",
      description:
        "Connect one store read-only: opens Shopify's approval page in the user's browser with read scopes only " +
        `(${READ_SCOPES.join(", ")}). shophop treats the store as read only afterwards. Only call it for a store the user chose. ` +
        "Returns a jobId; after the user approves, call connect_status.",
      inputSchema: { store: z.string().describe("The store's myshopify.com domain, from pick_store") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    async ({ store: ref }) => {
      let entry;
      try { entry = await findStore(ref); } catch (e) { return fail(e.message); }
      if (entry.access === "read" || entry.access === "write") {
        return text({ store: entry.store, shop: entry.alias, access: entry.access, note: `Already connected as "${entry.alias}". Nothing to do.` });
      }
      const job = await startConnect(entry.store, entry.type);
      return text({ ...jobView(job), ...(entry.unlisted && { unlisted: true }), note: connectNote(job) });
    },
  );

  server.registerTool(
    "connect_status",
    {
      title: "Check a store sign-in",
      description: "Report on a sign-in started by connect_store or the store picker: waiting for approval, approved or failed, and the store's access now.",
      inputSchema: {
        jobId: z.string(),
        waitSeconds: z.number().int().min(0).max(50).optional().describe("Wait up to this long for the user to finish (default 0)"),
      },
      annotations: { readOnlyHint: true },
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    async ({ jobId, waitSeconds = 0 }) => {
      const job = getAuthJob(jobId);
      if (!job) return fail(`No sign-in "${jobId}". It may have expired; start it again.`);
      if (!job.done && waitSeconds > 0) {
        await new Promise((resolve) => {
          const listener = (evt) => { if (evt.type === "done") finish(); };
          const timer = setTimeout(finish, waitSeconds * 1000);
          function finish() { clearTimeout(timer); job.listeners.delete(listener); resolve(); }
          job.listeners.add(listener);
        });
      }
      const view = jobView(job);
      if (view.state === "waiting_for_approval") return text({ ...view, note: "Still waiting for the user to approve on Shopify's page." });
      const entry = await findStore(job.store);
      return text({ ...view, shop: entry.alias, access: entry.access, ...(entry.scopes && { scopes: entry.scopes }), ...(entry.tokenNote && { note: entry.tokenNote }) });
    },
  );

  server.registerTool(
    "make_store_read_only",
    {
      title: "Make a store read-only",
      description: "Turn off write access for one store in shophop. Only takes access away, so it needs no approval.",
      inputSchema: { store: z.string().describe("Short name or myshopify.com domain") },
      annotations: { readOnlyHint: false, destructiveHint: false },
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    async ({ store: ref }) => {
      const { shops } = await listShops();
      const key = String(ref).trim().toLowerCase();
      const shop = shops.find((s) => s.alias.toLowerCase() === key) ?? shops.find((s) => s.store === normalize(key));
      if (!shop) return fail(`Unknown shop "${ref}".`);
      const changed = await markReadOnly(shop.store);
      return text({ shop: shop.alias, store: shop.store, access: "read", note: changed ? "Write access is off. shop_mutation now refuses every write on this store." : "It was already read only." });
    },
  );

  // ---- for the picker's own buttons only ----

  server.registerTool(
    "picker_stores",
    {
      title: "Store picker data",
      description: "The store list for the in-chat picker.",
      inputSchema: { search: z.string().optional(), refresh: z.boolean().optional() },
      annotations: { readOnlyHint: true },
      _meta: appOnly,
    },
    async ({ search, refresh }) => {
      const dir = await directory({ search, refresh });
      return { content: [{ type: "text", text: `${dir.stores.length} stores.` }], structuredContent: pickerData(dir) };
    },
  );

  server.registerTool(
    "picker_shop_manager",
    {
      title: "Shop Manager link for the picker",
      description: "For the store picker's Shop Manager button only.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
      _meta: appOnly,
    },
    async () => {
      // The link carries the Shop Manager's secret token, so it goes to the picker in _meta only: never in
      // content or structuredContent, which Claude can read. The picker hands it to the host to open.
      // In clients without MCP Apps there is no picker, so nothing is returned (Claude uses open_shop_manager).
      if (!clientSupport(server).ui) return fail("Use open_shop_manager.");
      const { url } = await ensureShopManager();
      return { content: [{ type: "text", text: "The Shop Manager is ready." }], _meta: { "shophop/shopManagerUrl": url } };
    },
  );

  server.registerTool(
    "grant_store_write",
    {
      title: "Grant write access to one store",
      description:
        "For the store picker's Grant write button only. Opens Shopify's approval page for the ticked write scopes; " +
        "the store becomes writable in shophop only after the user approves there.",
      inputSchema: {
        store: z.string(),
        areas: z.array(z.string()).describe("Write areas the user ticked, e.g. products"),
        confirmLive: z.boolean().optional().describe("The user confirmed the live-store warning"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      _meta: appOnly,
    },
    async ({ store: ref, areas, confirmLive }) => {
      // Only the user grants write access. This tool is hidden from Claude where the client supports MCP Apps,
      // and refuses to run where it doesn't. Either way, nothing changes until the user approves on Shopify's page.
      if (!clientSupport(server).ui) {
        return fail("Write access is granted by the user in the in-chat store picker or the Shop Manager (open_shop_manager), not by Claude.");
      }
      const store = normalize(ref);
      if (!STORE_RE.test(store)) return fail(`"${ref}" isn't a store domain.`);
      const entry = await findStore(store);
      if (entry.access !== "read" && entry.access !== "write") return fail(`Connect ${store} read-only first.`);
      if (entry.live && !confirmLive) return fail(`${entry.name} is a live store. Confirm the warning to grant write access.`, { needsLiveConfirm: true });
      let scopes;
      try { scopes = writeGrantScopes(areas, entry.scopes); } catch (e) { return fail(e.message); }
      if (runningAuthFor(store)) return fail(`A sign-in for ${store} is already waiting for approval.`);

      const wanted = scopes.filter((s) => s.startsWith("write_"));
      const job = startAuth(store, scopes, {
        purpose: "write",
        onDone: async (j) => {
          if (j.code !== 0) return;
          // Only mark it writable if Shopify really granted the write scopes.
          const { shops } = await listShops();
          const granted = new Set(shops.find((s) => s.store === store)?.scopes ?? []);
          const missing = wanted.filter((s) => !granted.has(s));
          if (missing.length) throw new Error(`Shopify didn't grant ${missing.join(", ")}, so the store stays read only.`);
          await markWritable(store, { type: entry.type });
        },
      });
      await waitForApprovalUrl(job);
      return text({ ...jobView(job), note: `Waiting for the user to approve write access (${wanted.join(", ")}) on Shopify's page.` });
    },
  );
}
