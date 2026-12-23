# Archive Trash

Permanently empties Paseo's Archived tab (both archived agents and archived workspaces) with one click.

## How it works

On desktop and web, the plugin attaches a footer bar at the bottom of the Command Center's Archived tab showing the count of archived workspaces and agents alongside an **Empty Archive** button. Clicking it prompts for an inline confirmation before deleting anything.

On iOS and Android, the same action is available through the **Empty Archive Trash** Command Center entry, which opens a dedicated screen with summary counts and confirmation.

When confirmed, the server handler deletes archived agents through the local daemon's `delete_agent_request` WebSocket operation, removes orphan archived agent JSON files, and—when archived workspaces exist—writes a rolling backup of `projects/`, atomically removes archived entries from the highest-versioned workspace registry (`workspaces.v*.json` or `workspaces.json`), verifies active records by read-back, and requests a daemon worker restart so the Archived tab refreshes cleanly.

## Setup and compatibility

Requires Paseo 0.22.3 or later. No external tools, accounts, or API keys are required. Works on Windows, macOS, and Linux daemons with desktop, web, iOS, and Android clients.

## Data access, permissions, and safety

- Reads and modifies files inside the local Paseo home directory (`projects/workspaces.v*.json`, `agents/`, `paseo.pid`, and optional `local-credential`) and communicates with the local loopback daemon WebSocket (`127.0.0.1`) solely to delete archived agents and request a worker restart when archived workspaces are removed.
- Active workspaces, active agents, and local repository/source files are never deleted.
- Emptying archived workspaces is blocked if any active agent is currently running or initializing.
- A rolling backup of `projects/` is saved to `<PASEO_HOME>-backups/archive-trash-latest` before rewriting the workspace registry, and read-back verification restores the backup automatically if any invariant fails.
- No external network requests are made and no software is downloaded or installed at runtime.
