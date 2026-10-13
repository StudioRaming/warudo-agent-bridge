# Changelog

## Unreleased

### Fixed
- Tool descriptions match what the runtime does: `warudo_camera_restore` says to pass `worldPosition`/`worldRotation` from `warudo_camera_get` as `position`/`rotation` (passing the read result as it is failed), `warudo_asset_types` says `warudo_asset_add` takes only `userModifiable` types, and the server instructions treat `INTERRUPTED` like `UNKNOWN`.
- Check resolved screenshot evidence paths before reading PNGs, rejecting file symlinks or directory junctions that point outside the evidence directory.
- Validate install/uninstall client selections before changing files, runtime installation, or client registrations. Unknown client names now fail before any external effects.
- Reject a missing CLI option value before it can consume another flag such as `--skip-runtime`; dash-leading literal values can use `--name=VALUE`.
- An absolute-value write that is retried after an unknown outcome (the bridge reloaded mid-run) marks its reply `retriedAfterUnknown` with a `beforeNote`: the first attempt may already have applied the change, so `before` can show the new values.
- Re-registering with Claude Code keeps the previous `claude mcp get` output in the backup folder before removing the entry, and a failed `claude mcp add` now prints the command to run instead of leaving the bridge unregistered without a trace.
- `uninstall` reports a bad option such as an unknown client as an error (exit code 1) instead of crashing, and `--purge` no longer fails when the home folder was never created.
- Preserve unrelated Codex TOML settings when comments or single-line strings contain triple quotes; correctly recognize escaped and four/five-quote multiline string endings during bridge registration/removal.
- `uninstall --purge` now refuses a folder that is not a bridge home (no `install-receipt.json`, `app/package.json` of this package or `runtime/state.json`) before it removes anything.
- Re-registering a client keeps what you added to the bridge entry: JSON clients keep `env`, `disabled` and other keys (only `command` and `args` are rewritten); Codex keeps the `.env` sub-table and unknown keys in the bridge table (dotted keys included; when the 0.1 `warudo_agent_bridge` table is also there, each key and sub-table is written once). Claude Code is registered again with the command only, so the report says where the old entry is recorded to add back its environment variables or headers.
- Codex configs that spell the bridge server as an inline table or a dotted key are reported as failed instead of getting a duplicate `[mcp_servers.warudo-agent-bridge]` table.
- Client config writes remove their temp file on failure and write through a symlinked config; a JSON config with a BOM is read, and one with comments or trailing commas is reported as failed and left untouched.
- `install` exits with code 1 when a client registration failed, after printing the report.
- `lease acquire` rejects a seconds value that is not a number greater than 0 (`INVALID_PARAMS`, exit code 2) instead of silently taking the default lease.

## 0.2.0 - 2026-09-28

First public release.

### Connection
- File mailbox between the MCP server and a runtime that WARUDO hot-loads from its Playground folder: nothing listens on the network.
- Protocol 2: a request is claimed before it runs, so a reload or a closed WARUDO is reported as `NOT_EXECUTED` (safe to retry) or `UNKNOWN` (read the state back), never guessed.
- Reads and absolute-value writes retry once across a runtime reload; the heartbeat is re-read when WARUDO replaces it mid-write. A changed install reloads the runtime once and the write lease survives it.
- Pose changes return only once the character shows them.

### Tools (63)
- Scene: read, open, save-as, snapshots and restore.
- Assets: list, fields, patch, add, delete (with recovery snapshot), transform, source loading with a wait.
- Characters: expressions, blendshape overrides that restore cleanly, idle and one-shot animations, humanoid posing (muscles or bone aims in body or character space, `hipsHeight` in meters, joints held inside the avatar's range and reported), IK targets, saving a pose as a Unity `.anim`.
- Blueprints: list, read, enable, read and patch node fields, run a node's flow.
- Camera: orbit, pan, zoom, pose, restore, capture; screen capture; analysis renders (clay, skeleton, wireframe, several views, contacts, floor clearance, screen joints for matching a reference image).
- Unity objects: hierarchy, transforms, active state, component read and patch, shader globals, viewport picking; component method calls only through the `componentCall.allow` list in `config.json`.
- Resources, hotkey events (only while WARUDO has focus), runtime logs (secrets redacted), maintenance cleanup of old bridge files.

### Install
- `install`, `doctor` and `uninstall` commands; `install.ps1` for a one-line setup that also offers Node.js LTS through winget.
- Registers the MCP server with Claude Code, Codex, Claude Desktop and Cursor (auto-detected, or `--clients`), keeping a backup of every config file it edits.
- Unknown command-line options stop the command instead of being ignored.
