// list_shops, open_shop_manager, and the /shops prompt.
import { listShops, CONFIG_PATH } from "../../core/shops.js";
import { cliVersion } from "../../shopify/cli.js";
import { text } from "../respond.js";

let shopManager = null; // started on first use, then reused

/** Start the Shop Manager once per server and return { url, openInBrowser }. The URL holds its secret token. */
export async function ensureShopManager() {
  if (!shopManager) {
    const { startShopManager, openInBrowser } = await import("../../shop-manager/server.js");
    shopManager = { ...(await startShopManager()), openInBrowser };
  }
  return shopManager;
}

export function registerStoreTools(server) {
  server.registerTool(
    "list_shops",
    {
      title: "List Shopify stores",
      description:
        "List every store available to shophop with its short name, domain, scopes, staff user, and whether writes, destructive changes and production apply. " +
        "Also reports the Shopify CLI version and warns if it is untested. Call this first to learn the `shop` values the other tools accept.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const [stores, cli] = await Promise.all([listShops(), cliVersion()]);
      return text({ configFile: CONFIG_PATH, shopifyCli: cli, ...stores });
    },
  );

  server.registerTool(
    "open_shop_manager",
    {
      title: "Open the Shop Manager",
      description:
        "Open the local Shop Manager page in the user's browser. There the user adds stores and signs in (browser login, no custom app), " +
        "chooses what Claude may do per store, marks production stores, and approves copies into production. " +
        "Use it when a store is missing, lacks a scope, is read-only, or needs an approval. Never use the page or its API yourself.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const manager = await ensureShopManager();
      // The link holds the Shop Manager's secret token, so it is never given to Claude, even when opening fails.
      if (!(await manager.openInBrowser(manager.url))) {
        return text({
          opened: false,
          note: "Couldn't open a browser on this computer. Tell the user to run `shophop ui` in a terminal: it prints the Shop Manager link to open. Don't try to find the link yourself.",
        });
      }
      return text({ opened: true, note: "The Shop Manager is open in the user's browser. Call list_shops after they finish." });
    },
  );

  server.registerPrompt(
    "shops",
    { title: "Manage Shopify stores", description: "Open the Shop Manager to add stores, sign in, or change what Claude may do" },
    () => ({
      messages: [{ role: "user", content: { type: "text", text: "Open the shophop Shop Manager (open_shop_manager) and wait. When I say I'm done, call list_shops and summarize the stores." } }],
    }),
  );
}
