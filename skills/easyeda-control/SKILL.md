---
name: easyeda-control
description: Control the installed EasyEDA Standard desktop app through its Chrome DevTools Protocol port and built-in extension API. Use for opening or editing EasyEDA schematics/PCBs, placing parts, wiring, reading document JSON, exporting screenshots/SVG, or automating EasyEDA UI.
---

# EasyEDA Control

Use the `easyeda-control` MCP tools instead of shell mouse scripts. EasyEDA is an Electron app, so the plugin talks to it over CDP (default `127.0.0.1:9333`) for screenshots, DOM-aware input and JavaScript, and uses EasyEDA's own extension API (`getSource`, `applySource`, `createShape`, `editorCall`, ...) for semantic document work.

## Start

1. Call `easyeda_status`.
2. If not connected, call `easyeda_launch`. It finds the EasyEDA executable via `EASYEDA_BIN`, PATH, or common install paths and starts it with `--remote-debugging-port=9333` (`--no-sandbox` is added on Linux only).
   - Set `EASYEDA_BIN` when EasyEDA is installed somewhere unusual or not auto-detected.
   - If EasyEDA is already running without CDP, close that window first, then call `easyeda_launch`.
3. EasyEDA must be inside a schematic/PCB document, not the Start page, for the extension API to work. Open a project with UI tools if needed:
   - `easyeda_dom_snapshot` to find the project tree/button.
   - `easyeda_click` with `text` (or `double:true` on a `.tree-title` / project node).
   - `easyeda_screenshot`, then inspect the PNG with the `Read` tool.

## Vision + UI loop

- `easyeda_screenshot` writes a PNG. Read that PNG to see the window.
- `easyeda_dom_snapshot` gives visible controls with clickable center `x,y` and exact text — use it before guessing coordinates.
- `easyeda_click`: target by `text` (exact by default), `selector`, or `x,y`; `double:true` for double-click.
- `easyeda_type`: type into focused field or `selector`; `clear:true` clears first; `press_enter:true` submits.
- `easyeda_press_key`: shortcuts, e.g. `Escape`, `Enter`, `Delete`, `Control+s`, `Control+z`, `F2`.
- `easyeda_drag`, `easyeda_scroll`: real CDP mouse drag/wheel on canvas or panels.

## Semantic document tools

- `easyeda_get_source` — returns a summary of the active document by default: doc type (`1` schematic, `3` PCB), canvas, collection counts, and schematic component list (prefix, value/name, package, x/y, c_para). Use `save_to` to write full JSON to disk, `include_json:true` to return it, or `format:"svg"` to save an SVG render.
- `easyeda_apply_source` — loads EasyEDA JSON using `api('applySource', {source, createNew})`.
  - Defaults to `create_new:true` (new unsaved project tab) — safe; it will not overwrite the open project. `fitview` runs automatically after apply (set `fitview:false` to skip).
  - `create_new:false` intentionally applies to the active document and writes a backup under `~/.cache/easyeda-control/backups/` first. Do not use it on a user's cloud project unless they asked for that edit.
- `easyeda_api_call` — call an extension API action directly (`action` + `args`). Call `easyeda_api_actions` for the list.
- `easyeda_command` — call editor commands via `api('editorCall', {cmd, args})`, e.g. `fitview`, `zoom(in)`, `zoom(out)`, `file_save`, `new_schematic`, `new_PCB`.
- `easyeda_run_api_script` — run a JS function body with `api`, `$`, `tl` in scope and `return` a result. Best for batch edits/read summaries of the document object.
- `easyeda_run_js` — evaluate arbitrary page JavaScript for custom DOM/state inspection.

### EasyEDA JSON shape (short version)

- Top level: `head.docType`, `canvas` (grid/units), `itemOrder`, plus collections.
- Schematic: `schlib` (components keyed by `gge...`; each has `head` with `x/y/c_para`, `annotation` where mark `P` is prefix and mark `N` is value/name, and pins/graphics), `wire`, `junction`, `netflag`.
- PCB: layers/collections such as `TRACK`, `PAD`, `VIA`, `LIB`, `COPPERAREA`.
- Always work on a copy or a `create_new:true` tab. Save the full source JSON with `easyeda_get_source({save_to:"..."})` before major edits.

## Typical workflows

**Inspect what is open**
1. `easyeda_status` → active file title/tabs/dialogs.
2. `easyeda_get_source` → summary + component list.
3. `easyeda_screenshot` → Read PNG for visual layout.

**Modify existing schematic/PCB**
1. `easyeda_get_source({include_json:true})` or `save_to` to get the JSON.
2. Build the new JSON; verify collection keys/counts.
3. `easyeda_apply_source({source, create_new:true})` to load it in a new unsaved tab.
4. `easyeda_screenshot` + Read; fix and repeat.
5. Save only when the user asks, via UI `file_save` / `easyeda_command`.

**Place a library part (UI route)**
1. Use `easyeda_dom_snapshot`/screenshot to find the Library/LCSC search.
2. Click search, `easyeda_type` the part number, click the result, click the canvas to place.
3. Escape to end placement; inspect with screenshot.
4. Use `easyeda_get_source` to verify the new `schlib` component and its `c_para`/coordinates.

## Safety

- Never click Save / Save As or call `file_save` unless the user asked to save their project.
- Do not call `easyeda_apply_source` with `create_new:false` on an online/cloud project without explicit permission.
- Dialogs: check the `dialogs` field returned by tools and `easyeda_status`; dismiss with `easyeda_press_key({key:"Escape"})` or click OK.
- Port 9333 is bound to localhost only; keep it that way. Set `EASYEDA_CDP_PORT` / `EASYEDA_CDP_URL` / `EASYEDA_BIN` / `EASYEDA_MCP_LOG` if needed.
