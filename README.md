# EasyEDA Control

MCP server + agent skill for controlling the **EasyEDA Standard desktop app** through its Chrome DevTools Protocol (CDP) port and built-in extension API.

It gives an agent screenshots, DOM-aware clicks/typing/dragging, and semantic schematic/PCB document access (`getSource`, `applySource`, `createShape`, `editorCall`, ...).

## Features

- **Local CDP bridge** — connects to EasyEDA on `127.0.0.1:9333` (configurable); can launch EasyEDA with remote debugging enabled.
- **Vision + UI tools** — screenshots, visible-control snapshots, click/type/key/scroll/drag via real CDP input events.
- **Semantic document tools** — read/write EasyEDA schematic/PCB JSON through EasyEDA's own extension API, call editor commands, run API scripts.
- **Safe apply** — `easyeda_apply_source` defaults to opening a new unsaved tab (`create_new: true`); editing the active document requires `create_new: false` and writes a backup under `~/.cache/easyeda-control/backups/` first.
- **Zero npm dependencies** — Node.js built-ins and global `fetch`/`WebSocket` only.

## Requirements

- **Node.js 22+** (uses global `WebSocket` and `fetch`; tested on Node 26).
- **EasyEDA Standard desktop** (the Electron app). EasyEDA web-only in a normal browser is not supported.
- An MCP client such as ZCode. The bundled skill (`skills/easyeda-control/SKILL.md`) documents the workflow and safety rules.
- Linux is the tested platform. Windows/macOS use the same Electron app and CDP flags; set `EASYEDA_BIN` if auto-detection misses your install.

## Install

### ZCode

Plugin metadata is in `.zcode-plugin/plugin.json` and the skill is in `skills/easyeda-control/`. Clone this repo and add it through your ZCode local plugin marketplace, or configure the MCP server manually as below.

### Any MCP client

Clone the repo and configure the server (stdio transport):

```json
{
  "mcpServers": {
    "easyeda-control": {
      "command": "node",
      "args": ["/absolute/path/to/easyeda-control/servers/easyeda_mcp.mjs"],
      "env": {
        "EASYEDA_BIN": "/absolute/path/to/easyeda"
      }
    }
  }
}
```

### EasyEDA executable and CDP

`easyeda_launch` starts EasyEDA with `--remote-debugging-port=<port>`. It finds the executable in this order:

1. `EASYEDA_BIN` environment variable (set this for non-standard installs, AppImages, or custom launchers).
2. Executable on `PATH` (`easyeda`, `EasyEDA`, `easyeda.exe`, `EasyEDA.exe`).
3. Common install locations:
   - Linux: `/opt/easyeda/easyeda`, `/opt/EasyEDA/easyeda`, `/usr/bin/easyeda`, `/usr/local/bin/easyeda`, `~/.local/bin/easyeda`
   - macOS: `/Applications/EasyEDA.app/Contents/MacOS/EasyEDA` (and lowercase variant)
   - Windows: `%LOCALAPPDATA%\Programs\easyeda\EasyEDA.exe`, `%ProgramFiles%\EasyEDA\EasyEDA.exe` (and related variants)

If EasyEDA is already running **without** CDP, close it first, then call `easyeda_launch`. The launcher adds `--no-sandbox` on Linux only.

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `EASYEDA_BIN` | auto-detected | EasyEDA desktop executable path |
| `EASYEDA_CDP_PORT` | `9333` | Local CDP port |
| `EASYEDA_CDP_URL` | `http://127.0.0.1:<port>` | Full CDP base URL |
| `EASYEDA_MCP_LOG` | `<tmpdir>/easyeda-mcp.log` | Log file for launched EasyEDA instances |

## Tools

| Tool | Purpose |
| --- | --- |
| `easyeda_status` | Check CDP connection, active document title/tabs, dialogs, process |
| `easyeda_launch` | Start EasyEDA with CDP enabled if not connected |
| `easyeda_screenshot` | Capture the EasyEDA window to a PNG |
| `easyeda_dom_snapshot` | List visible UI controls with clickable coordinates/text |
| `easyeda_click` | Click by text, selector, or x/y (real CDP mouse events) |
| `easyeda_type` | Type into a field/selector |
| `easyeda_press_key` | Press a key or chord (`Control+s`, `Enter`, ...) |
| `easyeda_scroll` | Mouse-wheel scroll UI/canvas |
| `easyeda_drag` | Drag between viewport coordinates with real mouse events |
| `easyeda_get_source` | Read active document summary, full JSON, or SVG |
| `easyeda_apply_source` | Load EasyEDA JSON via built-in `applySource` API |
| `easyeda_api_call` | Invoke an EasyEDA extension API action (`getSource`, `applySource`, `createShape`, `deleteShapes`, `select`, `moveObjs`, `editorCall`, ...) |
| `easyeda_command` | Invoke editor commands (`fitview`, `zoom(in)`, `new_schematic`, `file_save`, ...) |
| `easyeda_run_api_script` | Run JS with `api`, `$`, `tl` in scope |
| `easyeda_run_js` | Evaluate arbitrary page JavaScript |
| `easyeda_api_actions` | List common EasyEDA extension API actions and argument shapes |

See [`skills/easyeda-control/SKILL.md`](skills/easyeda-control/SKILL.md) for the full workflow, JSON shape notes, and safety rules.

## Typical workflow

1. `easyeda_status` → if not connected, `easyeda_launch`.
2. Open a schematic/PCB document (use `easyeda_dom_snapshot` + `easyeda_click` for the project tree if needed).
3. Inspect: `easyeda_get_source` for summary/JSON, `easyeda_screenshot` + image inspection for layout.
4. Edit: build new JSON, then `easyeda_apply_source({source, create_new: true})` to load a new unsaved tab; or use UI/API tools for smaller edits.
5. Verify with `easyeda_get_source` / screenshot. Save only when the user asks.

## Safety

- CDP is bound to localhost by default. Do **not** expose the CDP port to a network: it grants full control of the EasyEDA renderer.
- Never click Save / Save As or call `file_save` unless the user asked to save their project.
- Do not call `easyeda_apply_source` with `create_new: false` on an online/cloud project without explicit permission. That path writes a backup under `~/.cache/easyeda-control/backups/` first.
- `easyeda_run_js` executes arbitrary JavaScript in the EasyEDA renderer; treat it as a privileged debug tool.
- Check the `dialogs` field from status/snapshot tools before acting; dismiss with `Escape` or click OK.

## Tests

```bash
node tests/smoke.mjs
```

The smoke test starts the MCP server, performs the initialize/tools-list handshake, and verifies `easyeda_status` degrades cleanly when EasyEDA/CDP is not reachable. It does not require EasyEDA. Live UI/document behavior requires the desktop app.

## Limitations

- Targets the Electron **EasyEDA Standard desktop** app; web-only EasyEDA in a browser is not supported, and EasyEDA Pro's layout/API differs.
- DOM selectors and extension API behavior can change between EasyEDA releases; UI tools are best-effort and should be checked with `easyeda_dom_snapshot`/screenshots.
- Auto-detection covers common Linux/macOS/Windows paths; use `EASYEDA_BIN` for anything else.
- Live launches were tested on Linux; Windows/macOS launch flags and paths are best-effort and not CI-tested.
- Process detection uses `pgrep` (Linux); other platforms still work but may not detect an existing non-CDP EasyEDA process.

## License

MIT — see [LICENSE](LICENSE).
