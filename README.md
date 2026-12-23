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
- **Inline two-step confirmation** (`Cancel` / `Confirm Empty`, supports `Esc`) to prevent accidental deletion.
- **Active-agent guard**: refuses to empty archived workspaces (which requires a daemon worker reload) while any active agent is running.
- **Atomic rewrite + rolling backup**: saves `<PASEO_HOME>-backups/archive-trash-latest`, rewrites the highest-versioned `workspaces.v*.json`, verifies active workspace invariants on read-back, and auto-restores on any failure.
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
