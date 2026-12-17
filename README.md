# shophop

**Use several Shopify stores at once from Claude Code and Claude Desktop, safely.**

Every shophop tool names its store, so Claude can work with dev and prod in the same chat without switching. Stores connect read-only, writes need your OK per store, and every change is logged.

## Install

You need Node 20+ and the [Shopify CLI](https://shopify.dev/docs/api/shopify-cli) (`npm install -g @shopify/cli`), logged in.

**1. Install shophop**

```sh
npm install -g https://github.com/devnazir/shophop/archive/refs/heads/main.tar.gz
```

**2. Add it to Claude** (pick one)

| App | Command |
|---|---|
| Claude Code (plugin) | `claude plugin marketplace add devnazir/shophop`<br>`claude plugin install shophop@shophop` |
| Claude Code (MCP server) | `claude mcp add --scope user shophop -- shophop`<br>Windows: `claude mcp add --scope user shophop -- cmd /c shophop` |
| Claude Desktop | Download `shophop.mcpb` from [Releases](https://github.com/devnazir/shophop/releases) and open it, or run `shophop setup desktop`, then restart Claude Desktop |

**3. Protect the settings** (Claude Code)

```sh
shophop setup protect
```

This stops Claude from changing shophop's settings or approving its own changes. Restart Claude Code afterwards.

## Use it

**Connect a store.** Ask Claude to *"pick a Shopify store"*. You get a list of the stores in your Shopify organization. Click **Connect**: Shopify asks you to approve read-only access in your browser.

**Allow writes.** Writes are a separate step for each store: **Grant write** in the picker, or in the Shop Manager. Only you can do this, never Claude.

**Ask away.**

- "How many products are in dev and prod?"
- "Create a metafield definition on staging"
- "Export all customers from prod"
- "Copy the B2B companies from dev to prod"

**Manage stores** in the Shop Manager: run `shophop ui`, or ask Claude to *"open the shop manager"*. It lists all your stores like Shopify's Dev Dashboard. There you choose what Claude may do on each store (read, edit, delete), mark production stores, approve copies into production and see every change.

## Safety

- **Read only by default.** Every write is refused until you allow it for that store.
- **Deletes are separate.** Deletes, refunds, cancellations and bulk changes need their own permission.
- **Production is guarded.** Production stores are flagged in every reply, and copies into them wait for your approval.
- **You confirm each change.** Claude asks before every write. Don't choose "always allow".
- **Everything is logged** to a local audit log (`shophop audit`).

shophop runs on your computer, so it doesn't work in claude.ai on the web or mobile.

## Commands

```sh
shophop ui                    # open the Shop Manager
shophop list                  # your stores
shophop audit                 # recent changes
shophop copy-companies A B    # copy B2B companies (dry run; add --apply to run)
shophop setup protect         # Claude Code safety rules (--remove to undo)
shophop setup desktop         # add to Claude Desktop (--remove to undo)
```

## Learn more

[How it works](HOW-IT-WORKS.md) covers the access model, settings, file locations and troubleshooting.

## Development

```sh
git clone https://github.com/devnazir/shophop.git && cd shophop
npm install && npm link
npm test        # uses a fake Shopify CLI
npm run build   # rebuild dist/ after changing src/
```

## License

[MIT](LICENSE)
