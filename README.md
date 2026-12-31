# Paseo Archive Trash

One-click **Empty Archive** footer bar for Paseo's Command Center **Archived** tab — permanently deletes accumulated archived workspaces and agents without touching active workspaces or local repository files.

Related Paseo workflow discussion: [getpaseo/paseo#14434](https://github.com/getpaseo/paseo/discussions/14434)

## Screenshots

### 1. Command Center → Archived tab footer
![Archived tab with Empty Archive footer](assets/archived-tab.png)

### 2. Inline destructive confirmation
![Inline confirmation before emptying archive](assets/inline-confirm.png)

### 3. Cleared state
![Archived tab cleared after emptying](assets/emptied.png)

## Features

- **Native-feeling footer bar** attached to the bottom of Command Center → **Archived** on desktop & web, plus a dedicated **Empty Archive Trash** screen for mobile.
- **Paseo 0.23+ SQLite & legacy JSON support**: automatically detects and operates on `paseo.db` (using Node's built-in `node:sqlite`) as well as legacy `projects/workspaces.v*.json` registries.
- **Inline two-step confirmation** (`Cancel` / `Confirm Empty`, supports `Esc`) to prevent accidental deletion.
- **Active-agent guard with non-blocking options**: never interrupts running agents when workspace removal requires a worker reload; instead offers **Clear agents now** (no restart) or **Auto-empty when idle** (8s quiet grace period, snapshot protection, cancel control, 2-hour timeout, and notifications).
- **Atomic update + rolling backup**: saves `<PASEO_HOME>-backups/archive-trash-latest`, verifies active workspace invariants on read-back, and auto-restores on any failure.
- **Zero external dependencies**: uses only Paseo host libraries and Node.js built-ins.

## Install

```bash
paseo plugin add git:https://github.com/steven203011/paseo-archive-trash.git
```

Or install from the Paseo Plugin Registry once listed:

```bash
paseo plugin add steven203011/archive-trash
```

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
