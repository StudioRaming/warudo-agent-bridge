# Changelog

## Unreleased

### Fixed
- Check resolved screenshot evidence paths before reading PNGs, rejecting file symlinks or directory junctions that point outside the evidence directory.
- Validate install/uninstall client selections before changing files, runtime installation, or client registrations. Unknown client names now fail before any external effects.
- Reject a missing CLI option value before it can consume another flag such as `--skip-runtime`; dash-leading literal values can use `--name=VALUE`.
- Runtime logs no longer leak secrets: `Authorization: Bearer <token>` kept the token, `Cookie: a=1; b=2` kept `b=2`, and `access_token=`, `accessToken=`, `client_secret=` and quoted JSON keys (`"token": "..."`) were not redacted at all.
- `warudo_runtime_logs` returns as `cursor` the last entry it returned when `limit` cut the list short, so reading on from `cursor` no longer skips entries.
- The copy of a saved scene that `warudo_scene_save_as` overwrites is named after its recovery snapshot and dated now; it kept the old scene's date under its own id, so cleanup could delete it first.
- `retention.evidenceMaxFiles` and `retention.snapshotsKeep` must be counts from 1 to 1000000; a value such as 0.5 became 0 and made cleanup delete every evidence file.
- A quaternion field rejects `[0,0,0,0]` (no rotation) and normalizes other values.
- `warudo_trigger_invoke` refuses triggers that the fields tools do not list (always hidden) or whose name looks like a credential, the same rule as field writes.
- `warudo_character_ik_set` checks every value before it creates or moves the IK anchor, so a rejected call leaves the scene as it was (an anchor created by the failed call is removed); clearing the target with `""` no longer turns the chain on.
- `warudo_character_expression` with an unknown name on a character without expression data reports the unknown name instead of a null reference.
- Preserve unrelated Codex TOML settings when comments or single-line strings contain triple quotes; correctly recognize escaped and four/five-quote multiline string endings during bridge registration/removal.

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
