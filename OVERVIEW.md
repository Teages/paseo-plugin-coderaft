Coderaft embeds a VS Code editor inside Paseo workspaces using [coderaft](https://github.com/pithings/coderaft), created by [pi0](https://github.com/pi0). It lets you open any workspace directory in a Paseo browser tab from the workspace header bar, Command Center, or the workspace and Explorer panel.

## How it works

The plugin manages one shared `coderaft` server process per Paseo host, started lazily the first time you open a workspace or manually from plugin settings.

- The server binds to `127.0.0.1` only (default preferred port `6063`, stepping through the next nine ports on conflict before falling back to an available port) and requires a random connection token.
- Entry points send only the workspace ID; the daemon resolves the workspace directory from Paseo's workspace snapshot and returns an authenticated URL for that folder.
- On the Paseo desktop app, the launcher panel opens that URL in an in-app browser tab. For remote hosts, Paseo forwards loopback traffic through its workspace browser proxy. On Paseo 0.19 and later, the launcher tab closes itself after the browser tab opens.
- If the worker exits unexpectedly, the plugin restarts it with exponential backoff (2 to 30 seconds) and reuses the port and connection token so open editor tabs can reconnect.
- Every open checks the running server with an authenticated request to its workbench page, and answers it with a restarted worker when the page is a 404. That covers a worker the system's temp cleaner outlived: it keeps its port and memory after its extracted files are deleted, so without the check a click would land on a 404 forever.

## Setup and requirements

No external accounts, API keys, or separate VS Code installation are required. The `coderaft` runtime is bundled as a plugin dependency.

- **Paseo version:** `>=0.18.1` (automatic closing of the launcher tab requires Paseo `>=0.19`).
- **Daemon host:** Node.js `>=20`. On multi-user POSIX hosts, the daemon must use a private `TMPDIR` owned by the daemon user and not writable by group or others, because `coderaft` extracts its server archive into `${TMPDIR}/coderaft`.
- **Client platform:** Opening the editor tab requires the Paseo desktop app. For remote hosts, connect to the host in Paseo over direct TCP, SSH, or relay so browser proxy routing is available.

## Capabilities and settings

The plugin adds:

- A `coderaft` button in each workspace header bar to open the current workspace folder.
- Command Center actions to open the active workspace in `coderaft` and to jump to server settings.
- A `coderaft` launcher panel available in both the workspace pane and the Explorer pane.
- A **Settings > Plugins > Coderaft** screen (host-scoped) showing live server status, bound port, active data-directory mode, and **Start** / **Restart** controls.

Host settings:

- **Preferred port** (default `6063`): TCP port tried first when starting the server.
- **Isolate data directories** (default on): keeps server data, user settings, extensions, extension downloads, and agent plugins under `$PASEO_HOME/coderaft` instead of `coderaft`'s user-level defaults (`~/.vscode-server-oss`).
- **Disable VS Code experiments** (default on): passes `--disable-experiments` to the server. VS Code telemetry and update checks are always disabled.

Changes to these settings apply on the next server start, or immediately when you click **Restart**.

## Data access and permissions

- The plugin does not register agent hooks, agent tools, or MCP servers, and does not send prompts, tool results, or workspace files to any external service.
- The server reads Paseo's workspace list and workspace directory paths on the daemon host to populate header buttons and resolve open targets.
- The server persists its random connection token and last bound port locally in `$PASEO_HOME/coderaft/state.json` (mode `0600`) and redacts tokens and home paths from logs and status errors.
- The embedded editor runs as the daemon user on the host machine, so editing files, running tasks, or using the integrated terminal in VS Code carries the same local filesystem and process permissions as that user.
- VS Code telemetry and update checks are disabled, and the server listens on loopback only. If you search for or install VS Code extensions inside the editor, `coderaft` fetches them from [Open VSX](https://open-vsx.org) by default.

## Limitations

- Opening the editor in-app is supported on the Paseo desktop app only; mobile (iOS and Android) and web clients cannot route to the daemon's loopback editor.
- When **Isolate data directories** is enabled for the first time, existing user-level VS Code or `coderaft` settings and extensions are not shared with the isolated instance.
- If a workspace browser tab loses host routing on a remote host, switch that browser tab's routing back to the host.

## Credits

Powered by [coderaft](https://github.com/pithings/coderaft), created and maintained by [pi0](https://github.com/pi0).
