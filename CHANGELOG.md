# Changelog

## Unreleased

### UI click by path and wheel guards
- `warudo_ui_click` takes `path` (a case-insensitive part of the element path from `warudo_ui_list`, for example `btn:menu.undo`) to click an icon-only button that has no label text. Same rules as `label`: only usable matches count, `index` settles several, a covered control still stops with `COVERED`; exactly one of `near`, `mark`, `label`, `id`, `path`.
- `warudo_pointer_wheel` takes `expectObject` (same meaning as on click and drag, checked where the first notch turns) and `expectScroll: true` (stops before any notch with `NOT_SCROLL_AREA` unless the object UGUI would hand the wheel to is a ScrollRect, or a scroll handler on a container that is not a slider, scrollbar, toggle, button or input; the error names what would have received it). Nothing changes when neither is passed. The runtime reports the `pointer-guards` feature; an older runtime answers `RUNTIME_OUTDATED` instead of ignoring a guard.

### UI language switch (Tools: 86)
- `warudo_ui_language` sets the language WARUDO plugins read (`LocalizationManager.SetActiveLanguage`), so plugin menus can be captured in English and Japanese without opening WARUDO's settings. It returns `previous` and `original` (the language before the first change); `restore: true` puts `original` back; an unknown code is refused with the list of codes WARUDO has strings for; it is refused with `SCENE_LOADING` while a scene loads.
- Nothing is saved: WARUDO's own settings write `CorePlugin.Language` (plugin data), which this tool does not touch, so a WARUDO restart starts in the saved language again. The runtime restores `original` itself when the write lease ends, on `warudo_pointer_release`, and when the bridge stops or reloads (`language-state.json` covers a reload that skipped the stop), unless the user picked another language meanwhile.
- The runtime reports the `ui-language` feature. `npm run check:language` runs the restore bookkeeping under plain .NET (it only needs a .NET SDK).

### Captures that are easy to read (Tools: 82)
- `warudo_screen_capture` gains `region` / `around` + `padding` (crop at full resolution, then fit), `maxSize` (default 1600, 256..4096; the image is never enlarged) and `grid` / `gridStep` (coordinate grid labeled in window pixels). The reply returns the crop used, an image mapping and an `imageId`.
- New: `warudo_ui_capture` (numbered, kind-colored boxes over every `warudo_ui_list` control, legend as text), `warudo_screen_diff` (greyed unchanged pixels, numbered boxes with mean color before/after, `baseline` confined to the evidence folder), `warudo_screen_probe` (mean, median, HSV, luminance, min, max at points and regions, text only) and `warudo_screen_sequence` (contact sheet with per-frame changed fraction).
- Gesture captures mark the pointer (press, release, drag path; `markPointer`), and `captureBefore` returns BEFORE and AFTER side by side with the diff numbers. `warudo_ui_click` takes `near` (exact text first, then contains) and `mark` (number from the latest `warudo_ui_capture`, re-checked first, `MARK_STALE` when the screen changed). `warudo_ui_list` takes `region` and returns each control's `kind`.
- Click where the image shows: pointer tools, `warudo_ui_at` and the capture tools accept `space: "image"` with an optional `imageId` (the MCP server keeps the last 32 images); coordinates outside the image, outside the AFTER panel, or on a contact sheet are refused.
- The runtime reports the `capture-tools` feature; capture options sent to an older runtime answer `RUNTIME_OUTDATED` instead of being ignored. `npm run check:pixels` checks the pixel math under plain .NET.
- Default `maxSize` 1600 also applies to `warudo_screen_capture` without options: a 2560x1440 window now comes back at 1600x900 (pass `maxSize: 4096` for full resolution).

### Character photos
- `warudo_character_shot`: a picture of a Character asset from an orbit around it (yaw relative to the character's facing, named views, framings full, upper, bust and face, up to 6 views in one sheet, background scene, flat or transparent). A temporary camera copies the main camera's rendering and is placed on the orbit, so the user's camera never moves and the character is not lost to a free camera. Each view reports the character's screen bounds, coverage and occlusion (with the names of what hides it), and retries once when the character covers under 10 % or is more than half hidden.
- A Character asset in the scene is never reported as missing: `CHARACTER_NOT_LOADED`, `CHARACTER_DISABLED` and `CHARACTER_NO_RENDERERS` say why it cannot be shot; `NO_CHARACTER_ASSET` lists the asset types present.
- The MCP instructions and the `warudo_camera_capture` and `warudo_screen_capture` descriptions point agents to it. The runtime reports the `character-shot` feature.
- Shots are framed by silhouette bounds, not pixel share: full body retries once farther away only when the body touches a frame edge. Panels are portrait 3:4 for full and upper (option `aspect`), 2 or 3 views share one row, and every framing is cut from the humanoid bones (upper from the waist up, bust from just below the shoulders, face the head; `boneReport` lists the bone heights as shares of the body height). The upper and bust boxes are only as wide as the shoulders plus a small margin (never wider than the frame shape allows), so the frame is limited by the box height and the head no longer sits low with a gap above it. `warudo_render_pass` and `warudo_render_isolate` use the same subject chooser as `warudo_character_shot`, and `compile-runtime.mjs` also compiles the bundle against only the assemblies Playground references.

### Render passes
- `warudo_render_pass`: flat diagnostic passes of a character (or any asset) in one labeled image: parts (numbered slots with a legend of renderer, slot, material, shader, cutout mode and camera-frame bounds), albedo, texture (any shader property), alpha (cut areas in red), normals, depth, uv (with seams), lighting and overlap. Drawn by a CPU rasterizer from the live renderers, so nothing in WARUDO changes. Textures come from the renderer's MaterialPropertyBlock first, so a plugin recolor shows; the legend says which texture, from where, and its size, tiling and offset.
- `warudo_render_isolate`: the real look (real shaders, lights, post-processing) of chosen renderers, alone or highlighted in the frame, with each part's screen bounds, visible share and mean color. A temporary camera copies the main camera; the chosen renderers are moved to an unused layer for a few synchronous renders and restored in the same call.
- Both are lease-free reads, return the PNG like the other captures, are checked for bad options before they are queued, and need the `render-passes` runtime feature.

### Virtual pointer (Tools: 78)
- Agents can click, double click, drag, hover and scroll in WARUDO's main window without bringing it to the front and without any OS input: `warudo_pointer_click`, `warudo_pointer_drag`, `warudo_pointer_move`, `warudo_pointer_button`, `warudo_pointer_wheel`, `warudo_pointer_release`, `warudo_pointer_state`, `warudo_key_virtual`.
- `warudo_ui_list` (what reacts to the pointer, with window-pixel rectangles), `warudo_ui_at` (what is under a point), `warudo_ui_click` (by id or label; a covered control fails with `COVERED` instead of clicking what is on top) and `warudo_ui_set_text` (InputField and TMP_InputField).
- The MCP server builds a frame timeline (`src/pointer-timeline.mjs`); the runtime replays it through `BaseInputModule.inputOverride` with the EventSystem focus forced, answering from `Time.frameCount` so script order cannot move a press. A gesture stops with `USER_INPUT` if the real user clicks in WARUDO, and everything is released when the lease ends or after `pointer.idleReleaseMs`.
- Plugins can opt in through `EventSystem.current.currentInputModule.input` (contract in the README). The WARUDO camera, the WARUDO editor window and code that reads `Input.*` directly are not reached.
- Config: `pointer.enabled`, `pointer.idleReleaseMs`. The runtime reports the `pointer` feature; an older installed runtime now answers `RUNTIME_OUTDATED` for these tools.

### Plugin settings (Tools: 66)
- `warudo_plugin_list`, `warudo_plugin_fields` and `warudo_plugin_patch` read and change what WARUDO's Settings tab shows (plugin data inputs such as `Warudo.NiloToon` Enabled or `Warudo.Core` RenderResolutionMultiply). Same validation, rollback and before/after contract as the asset tools.
- A patch is applied live and saved through `PluginManager.SavePluginData`, the call the Settings tab uses (`Plugins/Data/<id>.json`). The reply reports `persisted`, the render pipeline before and after (NiloToon Enabled switches URP and Built-in), and `restartReported: false` because WARUDO exposes no restart signal for plugin settings.
- `warudo_trigger_invoke` also presses plugin trigger buttons (`pluginId`).
- The runtime reports the `plugin-settings` feature, so a newer MCP server can tell whether the installed runtime has these operations.
### Added
- `warudo_object_magica` (`object.magica`): read-only MagicaCloth2 state under an object (settings, root bones, process status, team, end-bone pose) for comparing a BoneCloth that does not move with one that does.

### Fixed
- Runtime: an access-denied error while saving a request result (response, `commands.jsonl`, `.claimed` cleanup) no longer leaves the bridge busy forever; each step is guarded separately and busy is always released. `commands.jsonl` rotation now happens on the main thread right before an append instead of copy-then-truncate on a thread pool, so no log line is lost. The cleanup report field `commandLogRotated` is renamed `commandLogRotationScheduled` because rotation now happens on the next append. A request whose response could not be written keeps its `.claimed` file so a restart answers INTERRUPTED.
- Pose tools dispose the Unity `HumanPoseHandler` they create. It has no finalizer, so each `warudo_character_pose_get`, `warudo_character_pose_set` and `warudo_character_pose_save` (from=live) leaked native memory inside WARUDO until it restarted.
- A failed `warudo_asset_patch` or `warudo_node_patch` reports `PATCH_FAILED` or `PARTIAL_ROLLBACK` with the `before=` values again; the runtime wrapped the code around WARUDO's error and the reply kept only the inner message, so a half-applied patch looked like a clean failure. `warudo_component_patch` and `warudo_asset_transform` now report `PARTIAL_ROLLBACK` when they cannot put a value back, instead of dropping the rollback error.
- Runtime: text holding half of an emoji or other surrogate pair (a log line or field value cut at its length limit, or a name sent as a lone `\ud83d` escape) no longer stops the response, heartbeat or snapshot from being written; such a character is saved as U+FFFD, and the cuts no longer split a pair.
- Runtime: an access-denied error while saving a request result (response, `commands.jsonl`, `.claimed` cleanup) no longer leaves the bridge busy forever; each step is guarded separately and busy is always released. `commands.jsonl` rotation now happens on the main thread right before an append instead of copy-then-truncate on a thread pool, so no log line is lost; it rotates only while the log is still over `retention.commandLogMaxMB`, so a cleanup that measured the log before an earlier rotation cannot move a short log over the history in `commands.1.jsonl`. The cleanup report field `commandLogRotated` is renamed `commandLogRotationScheduled` because rotation now happens on the next append. A request whose response could not be written keeps its `.claimed` file so a restart answers INTERRUPTED.
- Runtime: `warudo_maintenance_cleanup` (dry run included) no longer freezes WARUDO while it scans every saved scene for pose previews still in use; the scan and deletes run on a background thread like the scheduled cleanup (400 MB of scenes took 1.3-1.6 s on the main thread).
- Pose: `hipsHeight` is now meters above the character's floor on a scaled character too (it was in the character's own units, so a character scaled 1.2 put `0.35` at 0.42 m), and the reply reports it in meters.
- Pose: `warudo_character_pose_get` and the `warudo_character_pose_set` reply now return `bodyRotation` in the frame `pose_set` takes (the hips relative to the character), so a value read back and sent again keeps the pose; they returned Unity's body-centre rotation, which differs from the hips when the spine or legs bend.
- `warudo_asset_transform` now says that scale is always local and that the local values `warudo_asset_get` and before/after report must be sent back with `space=local`; with the default world space they moved an attached asset away from its parent.
- Blendshape holds end on every scene change, including one made from WARUDO's own menu: `warudo_character_blendshape` and `warudo_character_blendshapes` no longer report the previous scene's overrides as applied to a reopened character with the same id.
- Clearing a blendshape hold after the character's model was reloaded puts the shape's earlier weight back on the new model instead of leaving it at the held value.
- `warudo_scene_open` and `warudo_scene_restore` keep the blendshape holds when the new scene fails before the current one closes, and a failed load now names the recovery snapshot in its `SCENE_OPEN_FAILED` error.
- `warudo_asset_patch`, `warudo_node_patch` and `warudo_character_ik_set` also put back the field whose write failed, and report it under `rollbackFailures` if it still differs from its earlier value.
- `warudo_asset_add` removes the new asset again when naming it or setting its source fails, and its `ASSET_ADD_FAILED` error names the recovery snapshot.
- Tool descriptions match what the runtime does: `warudo_camera_restore` says to pass `worldPosition`/`worldRotation` from `warudo_camera_get` as `position`/`rotation` (passing the read result as it is failed), `warudo_asset_types` says `warudo_asset_add` takes only `userModifiable` types, and the server instructions treat `INTERRUPTED` like `UNKNOWN`.
- CLI `call --params-file` / `--params-stdin`: a file in the ANSI code page (Windows PowerShell 5.1 `Set-Content` on a Korean or Japanese PC) is rejected instead of writing its non-ASCII text into WARUDO as U+FFFD, and UTF-16 files (5.1 `Out-File`) are read. The help notes that 5.1 pipes non-ASCII text to `--params-stdin` as `?` unless `$OutputEncoding` is UTF-8.
- Install and uninstall no longer leave an empty `Warudo_Data\.warudo-agent-bridge-staging` folder in the WARUDO install folder; the next install or uninstall also removes the one earlier versions left.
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
- `warudo_character_pose_save` with `destination=path` refuses network (UNC), device and alternate-data-stream paths: checking a UNC folder made Windows contact that host with the user's credentials.
- Animation URIs with the `character-animation://data/` prefix must name an existing file inside WARUDO's CharacterAnimations folder; `..`, drive letters and escaped forms are refused instead of being passed to WARUDO's loader.
- An absolute-value write that is retried after an unknown outcome (the bridge reloaded mid-run) marks its reply `retriedAfterUnknown` with a `beforeNote`: the first attempt may already have applied the change, so `before` can show the new values.
- Re-registering with Claude Code keeps the previous `claude mcp get` output in the backup folder before removing the entry, and a failed `claude mcp add` now prints the command to run instead of leaving the bridge unregistered without a trace.
- `uninstall` reports a bad option such as an unknown client as an error (exit code 1) instead of crashing, and `--purge` no longer fails when the home folder was never created.
- `warudo-agent.cmd` and `warudo-agent-mcp.cmd` start when the bridge home or Node path contains non-ASCII characters, such as a Korean or Japanese Windows user name: cmd.exe read the UTF-8 path in the OEM code page.
- A response that cannot be read or parsed after WARUDO picked up the request is reported as `UNKNOWN` (read state back), not as an ordinary error.
- The MCP server gives back a write lease it took when its client closes stdin, so a restarted server or another agent no longer waits for it to expire.
- WARUDO is found through the Steam registry entry when the Steam folder has non-ASCII characters: `reg.exe` output was read as UTF-8 although it is written in the console code page.
- A blank `WARUDO_AGENT_BRIDGE_HOME` means the default home on both sides; the CLI and MCP server used a folder named by the spaces while the runtime used the default.
- Preserve unrelated Codex TOML settings when comments or single-line strings contain triple quotes; correctly recognize escaped and four/five-quote multiline string endings during bridge registration/removal.
- `install`, reinstall and `uninstall --purge` no longer stop silently partway when the Windows user name (and so the bridge home) or the WARUDO folder has Korean, Japanese or Chinese letters. Node 22.21's `fs.cpSync` and Node 24.11's `fs.cpSync`/`fs.rmSync` end the process on such paths; the installer now copies and removes with calls that handle them. Backups keep links as links (a broken one no longer stops an uninstall), and `install --home` inside a folder the installer copies from is refused before any file changes.
- `install` and `doctor` find the installed WARUDO when an earlier Steam library still holds a WARUDO folder that an uninstall left behind (user characters and scenes keep it from being removed): a library with `Warudo.exe` now wins over that folder.
- `warudo_maintenance_cleanup` and the half-hourly cleanup keep running when a `retention` value in config.json means "keep forever" (a huge number or `Infinity`). The overflow used to stop every later cleanup step, including the command log rotation.
- A string read by a get tool or returned as a patch `before` value writes back exactly. Strings read back whole up to the 2048-character write limit; a longer one reads back cut short and the write refuses it instead of cutting the text. An unset string (`null`) can be written back, and a value shown as `REDACTED` is refused instead of being written literally.
- `warudo_asset_fields` reports an asset's `Source` as not writable, matching `warudo_asset_patch`, which sends it to `warudo_asset_source`.
- `warudo_analysis_capture` says what its numbers measure. The contacts height is the lowest joint centre above the floor, so a foot flat on the floor reads a few cm, not 0 (the mesh height is in `floorClearance`); the floor is the character's root height; `joints` leaves out finger base and middle joints and joints behind the camera.
- Pose preview cleanup: the saved-scene protection regex now matches the `_a`/`_b` slot names (it never did), a preview slot is no longer remembered as the idle `pose_clear` restores, preview-name checks in `pose_save` and cleanup agree on case, and pose state of characters that are in neither the open scene nor any saved scene is dropped by cleanup (the scene scan, including scenes in subfolders, runs off the main thread; listed as `orphanPoseStates`, only reported on a dry run; bridge scene snapshots count as references and protect the preview slots they name; `pose_clear` keeps the pose when the earlier idle is unknown or gone).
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
