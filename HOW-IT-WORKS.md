# How shophop works

shophop is a small program that runs on your computer (macOS, Windows or Linux) and sits between Claude and your Shopify stores. Claude asks it to do things (look something up, change something, copy companies), and shophop checks whether that's allowed and then does it through the Shopify CLI. You decide what's allowed in a local web page, the Shop Manager.

```mermaid
flowchart LR
    You([You]) -->|chat| Claude[Claude Code or<br/>Claude Desktop]
    Claude -->|tool call with a shop| SH[shophop<br/>MCP server]
    You -->|browser| SM[Shop Manager<br/>127.0.0.1]
    SM -->|writes| CFG[(Settings, approvals,<br/>audit log)]
    SH -->|reads| CFG
    SH -->|appends| CFG
    SH -->|runs| CLI[Shopify CLI]
    SM -->|sign-in| CLI
    CLI -->|Admin API| S1[(store A)]
    CLI -->|Admin API| S2[(store B)]
```

## The parts

| Part | What it is |
|---|---|
| **MCP server** | What Claude talks to. It offers tools like `shop_query` and `shop_copy_companies`, and every tool takes the store to use as an argument. |
| **Shopify CLI** | Shopify's own command-line tool. shophop uses its `shopify store` commands to sign in and call the Admin API. shophop never handles store tokens itself. |
| **Shop Manager** | A local web page where you add stores, sign in, decide what Claude may do on each, and approve copies into production. Claude can open it for you, but only you use it (enforced by the rules `shophop setup protect` adds). |
| **Settings, approvals, audit log** | Small files in `~/.config/shophop/`. The Shop Manager writes the settings and approvals; shophop reads them and appends to the audit log. |

## One active shop vs. one store per call

The claude.ai Shopify connector keeps a single active shop per account, so switching it in one terminal switches it everywhere. shophop has no active shop. Every tool call names its store:

```
shop_query(shop: "dev-store", query: "{ productsCount { count } }")
shop_query(shop: "prod-store", query: "{ productsCount { count } }")
```

So different terminals, tasks, or even two calls in the same chat can each use a different store.

## Signing in, without a custom app

When you click **Sign in with Shopify** in the Shop Manager, shophop runs `shopify store auth` for that store with the scopes you ticked. The Shopify CLI opens your browser, you approve with your normal staff account, and the CLI stores the token on your computer. shophop only ever asks the CLI to run commands; it never reads the token.

What that means in practice:

- **Your permissions apply.** Claude can only do what your staff account can do in that store, and only within the scopes you granted.
- **Tokens refresh themselves.** The CLI handles that.
- **Removing a store hides it.** The Shopify CLI can't sign out of a store, so **Remove** in the Shop Manager hides the store from shophop instead. Claude can't use it until you restore it or sign in again.

## The in-chat store picker

`pick_store` lists every store in your Shopify organizations. Shopify has no public API for that, so shophop asks the CLI (`shopify organization list`, then `shopify store list --organization-id <id> --json`) and keeps the list for 5 minutes. Each store is merged with what shophop knows: not connected, read only, or write enabled, plus its type (development, live, collaborator, client transfer).

```mermaid
flowchart LR
    subgraph chat[In chat]
      P[Pick a store<br/>from CLI list] --> C[Connected<br/>read only]
      C -. optional .-> R[Request write<br/>tick areas] --> W[Write enabled<br/>this store only]
    end
    subgraph browser[In the browser]
      AR[Approve read<br/>Shopify page]
      AW[Approve write<br/>Shopify page]
    end
    P -- read scopes only --> AR --> C
    R --> AW --> W
```

- **Connect** runs `shopify store auth` with read scopes only and leaves the store read only in shophop. A store Shopify calls live is also marked production.
- **Grant write** runs `shopify store auth` again, with the read scopes plus `write_<area>` for each area you ticked. shophop marks the store writable only after the CLI reports that Shopify granted those write scopes. Deletes and other destructive changes still need the Shop Manager.
- **Who can grant write.** The `grant_store_write` tool is marked app-only (`_meta.ui.visibility: ["app"]`), so the host offers it to the picker's buttons and not to Claude. It refuses to run in clients without MCP Apps. And nothing changes until you approve on Shopify's page.
- **How it is shown.** If the client advertises the MCP Apps extension (`io.modelcontextprotocol/ui`), `pick_store` returns the picker (`ui://shophop/store-picker.html`) to show in the chat. Otherwise, if the client supports elicitation, it asks you with a dropdown of stores that aren't connected yet. If neither works, Claude gets a plain list and asks you.
- **Sign-in stays on Shopify's page**, in your browser. Shopify doesn't let that page load inside other apps, which protects against fake login pages.
- **Approval can finish by itself.** If the app is already approved on a store for those scopes, Shopify skips the approval screen and the sign-in completes at once.
- **Read-only is enforced by shophop, not always by the token.** `shopify store auth` always asks for the requested scopes *plus every scope the store already granted*, and there is no way to drop scopes. So a store that granted write scopes before keeps them in its token after a read-only Connect. shophop still marks it read only and refuses every write, and the picker says the token can still write. A token that truly can't write would need shophop's own sign-in through a custom app.
- **Hosts that block the picker's tool calls.** Some apps show the picker but don't let it call shophop itself. The list then comes with the `pick_store` result, Connect and Make read-only ask Claude to do it, and Grant write points to the Shop Manager, since Claude can't grant write access.

## What happens on a tool call

```mermaid
sequenceDiagram
    participant C as Claude
    participant S as shophop
    participant G as Safety checks
    participant L as Audit log
    participant X as Shopify CLI
    C->>S: shop_mutation(shop: "dev-store", mutation)
    S->>S: find "dev-store" (settings + CLI sign-ins)
    S->>G: is this write allowed here?
    alt refused
        G-->>S: no (read-only, or a delete without delete access)
        S->>L: log "blocked"
        S-->>C: refused, nothing sent
    else allowed
        S->>X: shopify store execute --allow-mutations
        X-->>S: result
        S->>L: log "applied" / "rejected by Shopify" / "failed"
        S-->>C: result (with a PRODUCTION banner if it's a live store)
    end
```

Reads (`shop_query`, `shop_schema`, exports) skip the safety checks and the log, but they still name their store. Large results are written to a file and Claude gets the path, so thousands of rows don't flood the conversation.

## The safety checks

Each store has settings that only you can change, in the Shop Manager:

| Setting | Default | What it controls |
|---|---|---|
| **What Claude can do** | Read only | *Read only* refuses every write. *Read & edit* allows creates and updates. *Read, edit & delete* also allows deletes. |
| **Environment** | Development | *Production* adds a red badge, a `PRODUCTION` banner on Claude's replies about the store, and approvals for copies into it. |
| **Data Claude can use** | Products, Customers (read); stores connected from the picker get products, orders, customers, content and themes (read) | Becomes the Shopify scopes requested at sign-in. Shopify itself refuses anything outside them. |

How a write is judged:

1. **Read only?** Refused.
2. **Destructive?** A mutation whose name means deleting, removing, revoking, cancelling or clearing, moving money (refund, capture, void), closing, deactivating, disabling, unpublishing, archiving or merging, or a bulk mutation, is refused unless the store has delete access. shophop reads the mutation the way Shopify does, including aliases and fragments, so the name can't be hidden. A mutation it can't fully read is treated as destructive, to be safe.

   This goes by the mutation's name, not its values: an ordinary update that sets something harmful (for example `productUpdate` with status `ARCHIVED`) counts as an edit.
3. **Otherwise:** sent, and logged.

Production approval is part of the company copy only. A production store set to *Read & edit* accepts other `shop_mutation` writes without an approval, so keep production stores on *Read only* except while you need them.

**Claude can't loosen these itself.** The settings live in `~/.config/shophop/`, and the Claude Code rules added by `shophop setup protect` block Claude from editing that folder or calling the Shop Manager's local API. Claude Code also asks you before each `shop_mutation`.

## Copying B2B companies

`shop_copy_companies` (or `shophop copy-companies` in a terminal) copies companies with their locations, contacts, main contact and roles:

1. **Export.** A Shopify bulk export of the source store's companies is saved to a file.
2. **Plan (dry run).** shophop reads the target store and plans what to do:
   - companies with the same name or external ID already in the target are **skipped, not merged**
   - contacts whose email already belongs to a customer in the target **reuse that customer**
   - payment terms are matched by type and due days, with a warning when there's no match

   Nothing is written. Claude shows you the plan.
3. **Approval, if the target is production.** The dry run files a request, and you approve it in the Shop Manager by typing the store's domain. The approval covers that exact export and store pair, for 24 hours.
4. **Apply.** Companies are created in batches. After every step (company, each location, each contact, main contact, roles), shophop records the new ID in an **ID map**. If anything fails, running the same copy again continues where it stopped and never creates duplicates.

Not copied: catalogs and price lists, staff assignments, metafields, orders, store credit, deposits.

## Bulk exports

For more than a few hundred records, `shop_bulk_export` starts a Shopify bulk query and waits up to 20 seconds. Small exports come back finished. Larger ones return an operation ID, and `shop_bulk_status` checks on it and downloads the result once it's done. Nothing is kept in memory between calls, so you can restart Claude halfway through and pick it up again.

## The audit log

Every write attempt is appended to `~/.config/shophop/audit.log`, whether it was applied, rejected by Shopify, failed or blocked. Each entry records:

- the time, store and staff user
- who sent it: Claude, the Shop Manager or the terminal
- which mutation, its variables and a shortened result
- any errors Shopify returned

A new file starts each month and the last 12 are kept. You can read it in the Shop Manager's **Activity** panel, with `shophop audit`, or by asking Claude "what did we change on store X?". It never leaves your computer.

## Claude Desktop specifics

Claude Desktop starts shophop differently from a terminal, and shophop handles a few quirks of that:

- **Claude Desktop doesn't pass on your terminal's PATH.** shophop looks for the Shopify CLI in the usual install folders (nvm, Homebrew, Volta, asdf, npm's global folder) and remembers where it found it. On macOS and Linux, only if that fails does it ask your login shell, in the background. Claude Desktop gives up on a server that doesn't answer within a few seconds, so startup never waits for it.
- **An older Node may come first.** The Shopify CLI needs a recent Node. shophop runs it with the Node installed next to it, not whichever `node` happens to come first on PATH.
- **Windows installs the CLI as `shopify.cmd`.** Programs can't start a `.cmd` file without going through `cmd.exe`, which would also mangle the JSON shophop passes. So shophop finds the CLI's JavaScript entry (`node_modules\@shopify\cli\bin\run.js` next to `shopify.cmd`) and runs it with Node directly. It also looks in Windows' usual install folders: npm's global folder, `Program Files\nodejs`, nvm-windows, Volta, Scoop.

It runs fully on your computer, which is also why **claude.ai on the web and mobile can't use it**: they can only reach servers on the internet.

## Where things are stored

| What | Where |
|---|---|
| Store settings, production approvals, audit log | `~/.config/shophop/` |
| Store sign-ins (tokens) | kept by the Shopify CLI: `~/Library/Preferences/shopify-cli-store-nodejs/` (macOS), `%APPDATA%\shopify-cli-store-nodejs\Config\` (Windows), `~/.config/shopify-cli-store-nodejs/` (Linux) |
| Exports, copy plans, ID maps | `./shopify-data/` in the Claude Code project folder; `~/shophop-data` for Claude Desktop |
| Where the Shopify CLI was found | `~/Library/Caches/shophop/` (macOS), `%LOCALAPPDATA%\shophop\Cache\` (Windows), `~/.cache/shophop/` (Linux) |

Nothing is sent anywhere except to Shopify, by the Shopify CLI.

## The protection rules

`shophop setup protect` merges two kinds of rules into `~/.claude/settings.json`:

- **`permissions.deny`** blocks Claude's file tools (Read, Edit, Write) for shophop's settings folder and the Shopify CLI's token file, in every mode.
- **`autoMode.hard_deny`** covers what file rules can't, such as shell commands (`mv`, `sed`, `curl` …) and the Shop Manager's local API. It applies in auto mode; in the default mode, Claude Code already asks before every shell command.

It never adds duplicates, backs the file up to `settings.json.bak` the first time, and uses the right token-file location for each platform.

<details>
<summary>Adding the rules by hand</summary>

Merge this into `~/.claude/settings.json` (macOS paths shown; `shophop setup protect` fills in the right ones on Windows and Linux). If the file already has `permissions.deny` or `autoMode.hard_deny`, add these entries to the existing lists, and keep `"$defaults"` first in `hard_deny` so Claude Code's built-in rules still apply.

```json
{
  "permissions": {
    "deny": [
      "Edit(~/.config/shophop/**)",
      "Read(~/Library/Preferences/shopify-cli-store-nodejs/**)",
      "Edit(~/Library/Preferences/shopify-cli-store-nodejs/**)"
    ]
  },
  "autoMode": {
    "hard_deny": [
      "$defaults",
      "Creating, modifying, moving or deleting anything under ~/.config/shophop/ (the shophop store config, audit log and production-copy approvals) by any means, including shell commands, scripts or other programs. Only the user changes these, through the Shop Manager UI.",
      "Calling the shophop Shop Manager's local HTTP API (127.0.0.1 /api/approvals, /api/shops, /api/auth) with curl, fetch, a browser automation tool or any other client, e.g. to approve a copy into a production store or change a store's writable, destructive or production settings. Only the user does this, by hand in their own browser."
    ]
  }
}
```

</details>

Claude Desktop has no shell or file tools of its own, so it doesn't need these rules, and it asks you before every shophop tool call. If you've installed another extension that can edit files or run commands, don't give it access to `~/.config/shophop/`.

## Opening the Shop Manager

shophop opens it with the system's URL handler: `open` on macOS, the Windows URL handler on Windows, and `xdg-open` (or `gio`, `sensible-browser`) on Linux. On WSL (Ubuntu on Windows), which often has no Linux browser, it hands the link to Windows (`wslview` or Windows' URL handler), and Windows reaches it through WSL's localhost forwarding. If nothing works, `open_shop_manager` says so; run `shophop ui` in a terminal to get the link. The link holds a secret token, so it is never shown to Claude. In the store picker, the **Shop Manager** button passes it to the app privately.

- `shophop ui` in a terminal (`--no-open` to only print the URL, `--port N` to choose the port)
- asking Claude to "open the shop manager"
- the slash command in Claude Code: `/mcp__plugin_shophop_shophop__shops` with the plugin, `/mcp__shophop__shops` with the plain MCP server

It listens on 127.0.0.1 only, with a random token in the URL.

## Claude Desktop troubleshooting

- **The extension's settings** are all optional. Fill in **Shopify CLI path** only if shophop says it can't find the CLI; paste the output of `which shopify` (macOS) or `where shopify` (Windows).
- **`shophop setup desktop`** takes `--data-dir DIR` for where exports go (default `~/shophop-data`) and `--remove`. It keeps your other settings and saves a backup the first time.
- **Use the extension or `setup desktop`, not both**, or Claude Desktop loads shophop twice. The same goes for the plugin and the plain MCP server in Claude Code.
- **It doesn't start?** Check the log: `~/Library/Logs/Claude/mcp-server-shophop.log` on macOS, `%APPDATA%\Claude\logs\mcp-server-shophop.log` on Windows.

## All settings

| Variable | Default | Purpose |
|---|---|---|
| `SHOPHOP_API_VERSION` | latest stable | Pin the Admin API version, e.g. `2026-10`. Saves about 0.5 s per call |
| `SHOPHOP_DATA_DIR` | `./shopify-data` in the Claude Code project; `~/shophop-data` for Claude Desktop | Where exports, plans and ID maps go |
| `SHOPHOP_INLINE_LIMIT` | `15000` | Results longer than this (characters) are written to a file instead |
| `SHOPHOP_CONFIG` | `~/.config/shophop/shops.json` | Config file |
| `SHOPHOP_AUDIT` | next to the config | Audit log |
| `SHOPHOP_AUDIT_KEEP_MONTHS` | `12` | Monthly audit archives to keep |
| `SHOPHOP_APPROVALS` | next to the config | Production-copy approvals |
| `SHOPHOP_UI_PORT` | any free port | Port for the Shop Manager |
| `SHOPIFY_BIN` | `shopify` | Path to the Shopify CLI |

`shophop copy-companies` also takes `--only "A,B"` to copy just some companies and `--batch N`.

## Speed

Each call starts the Shopify CLI, which takes about 2 s on its own. A repeat `shop_query` takes about 3 s, because the list of signed-in stores is cached for 30 s. Pinning `SHOPHOP_API_VERSION` saves another ~0.5 s. `npm run bench -- <shop>` times a read-only query on a real store.

shophop is tested against Shopify CLI 4.9.x, and `list_shops` warns when the installed version is different.
