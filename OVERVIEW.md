# Archive Trash

Permanently empties Paseo's Archived tab (both archived agents and archived workspaces) with one click.

## How it works

On desktop and web, the plugin attaches a footer bar at the bottom of the Command Center's Archived tab showing the count of archived workspaces and agents alongside an **Empty Archive** button. Clicking it prompts for an inline confirmation before deleting anything.

On iOS and Android, the same action is available through the **Empty Archive Trash** Command Center entry, which opens a dedicated screen with summary counts and confirmation.

When confirmed, the server handler deletes archived agents through the local daemon's `delete_agent_request` WebSocket operation and removes any orphan archived records. When archived workspaces exist and all active agents are idle, it saves a rolling backup, atomically removes archived workspaces from Paseo's storage (`paseo.db` SQLite on Paseo 0.23+, or the highest-versioned `projects/workspaces.v*.json` / `projects/workspaces.json` on earlier versions), verifies active records by read-back, and requests a daemon worker restart so the Archived tab refreshes cleanly.

If active agents are running when archived workspaces need to be removed, the plugin pauses instead of interrupting active work and offers two non-blocking options: clear archived agents immediately (without restarting the daemon), or schedule an automatic empty once all active agents finish and remain idle for 8 seconds (with a 2-hour timeout, cancel control, and snapshot protection so newly archived or restored workspaces are never mis-deleted).

## Setup and compatibility

Requires Paseo 0.22.3 or later (including Paseo 0.23+ SQLite storage). No external tools, accounts, or API keys are required. Works on Windows, macOS, and Linux daemons with desktop, web, iOS, and Android clients.

## Data access, permissions, and safety

- Reads and modifies files inside the local Paseo home directory (`paseo.db` on Paseo 0.23+, legacy `projects/workspaces.v*.json` and `agents/` on earlier versions, `paseo.pid`, and optional `local-credential`) and communicates with the local loopback daemon WebSocket (`127.0.0.1`) solely to delete archived agents and request a worker restart when archived workspaces are removed.
- Active workspaces, active agents, internal daemon agents, and local repository/source files are never deleted.
- Emptying archived workspaces is blocked while any active agent is running or initializing, with options to clear archived agents immediately or auto-empty once idle.
- A rolling backup is saved to `<PASEO_HOME>-backups/archive-trash-latest` before modifying workspace storage, and read-back verification restores the backup automatically if any invariant fails.
- No external network requests are made and no software is downloaded or installed at runtime.
