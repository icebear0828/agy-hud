# agy-hud

[![E2E](https://github.com/icebear0828/agy-hud/actions/workflows/e2e.yml/badge.svg?branch=main)](https://github.com/icebear0828/agy-hud/actions/workflows/e2e.yml)
[![Release](https://img.shields.io/github/v/release/icebear0828/agy-hud)](https://github.com/icebear0828/agy-hud/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](#license)

> Real-time statusline HUD plugin for **Antigravity CLI (`agy`)**. Refreshes after every step with session info, detailed token breakdown, workspace context, and **real account quota** (matches `/usage` numbers).
>
> CI verifies install + HUD render on **macOS, Linux, Windows** on every push — green badge above means it works.

[简体中文](./README_zh.md)

---

## What it looks like

agy-hud supports four quota display modes: **Table Mode** (default), **Compact Mode** (inline quota + provider-grouped mini bars), **Models Mode** (per-model 2-column grid), and **Adaptive Mode** (opt-in width-aware 2-row layout with bracketless gauges, compatible with `cmux` and narrow/wide terminals).

### Table Mode (Default)
2x2 provider quota overview (`Google 5h/week` & `Claude 5h/week`, plus dedicated `Argon` row when present), paired with **model-invariant available USD quota budget (`≈ Budget`)** and **active-model 5h & weekly token capacity (`≈ Est`)** calibrated from your actual burn rate and upstream Gemini pricing.

```
icebear2451@gmail.com │ agy-hud │ ⎇ main │ Gemini 4 Carbon(H) │ Google AI Ultra │ Today $123.23 | Week $378.34
⚿ Tokens 29.2M (in: 1.2M, out: 186k, cache: 27.8M) │ cache 98.6% (221.4k/224.6k) │ ⛁ 224.6k/1M [██░░░░░░░░] 22%
1 MEMORY.md │ 1 hooks
  ───────────────────────────────────────────────────────────────────
  Google 5h   [█████░]  83% ~2h4m  │ Claude 5h   [██████] 100% ~4h59m
  Google week [███░░░]  49% ~4d9h  │ Claude week [██████] 100% ~4d0h
  ≈ Budget (Google): 5h ~$163.01/$196.49 │ week ~$362.25/$732.44
  ≈ Est (Gemini 4 Carbon): 5h ~544M/655M tok │ week ~1.2B/2.4B tok
```

### Compact Mode
Space-efficient layout that embeds the active model's critical quota window, available USD budget, and estimated remaining/total token capacity directly on line 2, with deduplicated provider mini bars below.

```
icebear2451@gmail.com │ agy-hud │ ⎇ main │ Gemini 4 Carbon(H) │ Google AI Ultra
⚿ Tokens 29.2M │ ⛁ 224.6k/1M [██░░░░░░░░] 22% │ Quota: 49% ~4d9h (~$362.25/$732.44 · ~1.2B/2.4B)
1 MEMORY.md │ 1 hooks
Anthropic: Opus███ Sonnet███ │ OpenAI: GPT███ │ Google: Carbon██░
```

### Adaptive Mode (Opt-in)
Width-aware 2-row layout designed for `cmux` and narrow or wide terminals: a pure-text metadata row (model, session mode badges, workspace/Git, compact plan name, runtime counters) paired with a single unified bracketless gauge row (context window + provider 5h/weekly quotas), automatically wrapping cleanly to terminal width (or `display.maxWidth`).

```
[Neon ◑ xhigh] [plan] │ my-repo git:(main) │ Ultra │ 1 agent · 2 bg
Context ████░░░░ 25% (250k/1M) │ Google 5h ███████░ 85% · wk ███████░ 90% │ Claude 5h ████████ 100% · wk ████░░░░ 50%
```

### Layout breakdown
- **Line 1** (identity & spend): Active account email/username, current directory, Git branch, abbreviated active model (`Gemini 4 Carbon(H)`, `Gemini 4 Neon(XH)`, `Sonnet 5.5(H)`, etc.), subscription tier, optional cumulative API-equivalent spend (`Cost` / `Today` / `Week`), and output speed.
- **Line 2** (resources): Cumulative session token breakdown (`in`, `out`, `cache` — hidden when zero), optional per-turn cache hit rate badge, current context window progress bar, and (in Compact Mode) active model binding quota + USD budget & token capacity estimate.
- **Line 3** (metadata): Project memory file (`AGENTS.md` / `GEMINI.md` / `CLAUDE.md` / `MEMORY.md`), rules, MCPs, hooks — **only non-zero items shown**; omitted when all are zero.
- **Quota, budget & capacity rows**: Authoritative 5-hour and weekly quota percentages with reset countdowns (`~2h4m`, `~4d9h`), followed by `≈ Budget` available/total USD quota budget for the active provider pool (invariant across model switches & cache ratios) and `≈ Est` remaining/total token capacity for the active model (`*` indicates prior-cycle or cold-start backfilled estimate before ≥2% live drop).

---

## Install

One command, in a normal shell (NOT inside an active `agy` session):

**macOS / Linux**:
```bash
bash <(curl -fsSL https://raw.githubusercontent.com/icebear0828/agy-hud/main/scripts/install.sh)
```

**Windows PowerShell**:
```powershell
irm https://raw.githubusercontent.com/icebear0828/agy-hud/main/scripts/install.ps1 | iex
```

**Windows CMD**:
```cmd
powershell -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/icebear0828/agy-hud/main/scripts/install.ps1 | iex"
```

This installer:
1. Cleanly re-installs the plugin (`agy plugin uninstall` + `agy plugin install`).
2. Downloads the HUD runtime to `~/.gemini/antigravity-cli/agy-hud-runtime/`.
3. Writes `statusLine.command` into `~/.gemini/antigravity-cli/settings.json`.

Open a fresh `agy` session — the HUD appears at the bottom of the terminal.

**Idempotent** — re-run the same command anytime to repair drift, upgrade, or clean stale files left by older versions.

### Why not `agy plugin install` alone?

`agy plugin install https://github.com/icebear0828/agy-hud.git` stages the declarative plugin bundle (`plugin.json` + the `hud-config` skill) under `~/.gemini/config/plugins/agy-hud`, **but `agy` never executes JavaScript during plugin install and never writes `statusLine.command` into `settings.json`**. `install.sh` runs both `agy plugin install` and `bootstrap.js` atomically.

### Two-step native install (no `raw.githubusercontent.com` needed)

Because `agy plugin install` clones the full repository locally into `~/.gemini/config/plugins/agy-hud`, you can run `bootstrap.js` directly from that cloned directory (useful when `raw.githubusercontent.com` is blocked or unstable):

**macOS / Linux**:
```bash
agy plugin uninstall agy-hud 2>/dev/null || true
agy plugin install https://github.com/icebear0828/agy-hud.git
node ~/.gemini/config/plugins/agy-hud/scripts/bootstrap.js
```

**Windows PowerShell**:
```powershell
agy plugin uninstall agy-hud 2>$null
agy plugin install https://github.com/icebear0828/agy-hud.git
node "$env:USERPROFILE\.gemini\config\plugins\agy-hud\scripts\bootstrap.js"
```

### Updating & Interactive Config Wizard

```bash
# Launch interactive TUI configuration wizard (theme, mode, toggles, language)
node ~/.gemini/antigravity-cli/agy-hud-runtime/runtime/bin/agy-hud.js --config

# Self-update runtime in place
node ~/.gemini/antigravity-cli/agy-hud-runtime/runtime/bin/agy-hud.js --update
```

### For forks / mirrors

**macOS / Linux**:
```bash
AGY_HUD_REPO_RAW=https://raw.githubusercontent.com/your-fork/agy-hud/main \
AGY_HUD_REPO_URL=https://github.com/your-fork/agy-hud.git \
  bash <(curl -fsSL "$AGY_HUD_REPO_RAW/scripts/install.sh")
```

**Windows PowerShell**:
```powershell
$env:AGY_HUD_REPO_RAW = 'https://raw.githubusercontent.com/your-fork/agy-hud/main'
$env:AGY_HUD_REPO_URL = 'https://github.com/your-fork/agy-hud.git'
irm "$env:AGY_HUD_REPO_RAW/scripts/install.ps1" | iex
```

---

## Verify

After bootstrap:

```bash
# settings.statusLine should point at the runtime
cat ~/.gemini/antigravity-cli/settings.json | grep statusLine -A2

# Direct HUD invocation should print the HUD status lines
node ~/.gemini/antigravity-cli/agy-hud-runtime/runtime/bin/agy-hud.js
```

If quota rows show `Antigravity token expired`, refresh your `agy` login. That is **not** a bootstrap failure.

Windows PowerShell:

```powershell
Get-Content "$env:USERPROFILE\.gemini\antigravity-cli\settings.json"
& "$env:USERPROFILE\.gemini\antigravity-cli\agy-hud-runtime\runtime\bin\agy-hud.cmd"
```

---

## Diagnose

```bash
# Inspect token + quota cache state
node scripts/diagnose-auth.js

# Tail agy's own statusLine runner errors
ls -t ~/.gemini/antigravity-cli/log/cli-*.log | head -1 | xargs tail -50 | grep statusline
```

The most common failure mode is `statusline_runner.go: failure N/30` — that means `statusLine.command` in `settings.json` points to a path that no longer exists. Re-run bootstrap.

---

## Uninstall

**macOS / Linux**:
```bash
bash <(curl -fsSL https://raw.githubusercontent.com/icebear0828/agy-hud/main/uninstall.sh)
```

**Windows PowerShell**:
```powershell
irm https://raw.githubusercontent.com/icebear0828/agy-hud/main/uninstall.ps1 | iex
```

**Windows CMD**:
```cmd
powershell -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/icebear0828/agy-hud/main/uninstall.ps1 | iex"
```

Or, if you have the repo cloned: `bash uninstall.sh` / `.\uninstall.ps1`.

This:
1. Clears `settings.json` `statusLine` (with `.bak` of the original).
2. Removes `~/.gemini/antigravity-cli/agy-hud-runtime/`.
3. Removes the staged plugin (`agy plugin uninstall agy-hud`).
4. Cleans payload, error log, tmp token mirror, and quota cache files across all roots and tmp directories.

---

## Configuration

Run `node ~/.gemini/antigravity-cli/agy-hud-runtime/runtime/bin/agy-hud.js --config` for an interactive terminal wizard, ask the agent inside `agy` to configure your HUD (via the bundled `hud-config` skill), or edit JSON directly:
- **Global config** (persists across upgrades): `~/.gemini/antigravity-cli/agy-hud.config.json`
- **Workspace override**: `./agy-hud.config.json`

```json
{
  "theme": {
    "primary": "green",
    "secondary": "gray",
    "warning": "yellow",
    "critical": "red"
  },
  "display": {
    "quotaStyle": "table",
    "showTokenBar": true,
    "showBreadcrumbs": true,
    "showGitBranch": true,
    "showGitStatus": true,
    "showCurrentDir": true,
    "showAddedDirs": true,
    "showAddedDirBranches": true,
    "maxAddedDirs": 2,
    "showUsername": true,
    "username": "",
    "showQuotaBudget": true,
    "showQuotaCapacity": true,
    "showOrchestratorModels": true,
    "showTurnCacheHitRate": false,
    "showImageQuota": false,
    "showModeBadges": true,
    "showRuntimeBadges": true,
    "compactPlanName": true,
    "showSpeed": false,
    "showCost": false,
    "showDailyCost": false,
    "showWeeklyCost": false,
    "breadcrumbCount": 3,
    "useNerdFonts": false,
    "columnWidth": 40
  },
  "thresholds": {
    "warning": 0.7,
    "critical": 0.9
  },
  "language": "auto"
}
```

### Configuration fields
- **`theme`**: Map of HUD component colors (`primary`, `secondary`, `warning`, `critical`). Supports standard terminal colors (`green`, `gray`, `yellow`, `red`, `blue`, `magenta`, `cyan`).
- **`display`**:
  - `quotaStyle`: `"table"` (default 2x2 provider layout), `"compact"` (inline quota + provider mini bars), `"models"` (per-model 2-column grid), or `"adaptive"` (width-aware 2-row layout: pure-text metadata row + single unified bracketless gauge row, with optional mode/runtime badges and `maxWidth` override).
  - `showModeBadges`: In `"adaptive"` mode, display active session mode badges (`[plan]`, `[auto]`, `[accept-edits]`, `[sandbox]`, `@agent`, `[vim]`; default `true`).
  - `showRuntimeBadges`: In `"adaptive"` mode, display live runtime counters (`agents`, `bg`, `art`, `queued`, `confirm?`, `>200k`; default `true`).
  - `compactPlanName`: In `"adaptive"` mode, shorten plan labels (`Google AI Ultra` → `Ultra`, `Google AI Pro` → `Pro`, etc.; default `true`).
  - `maxWidth`: Optional explicit column width override for `"adaptive"` wrapping (auto-detected when omitted).
  - `showTokenBar`: Whether to display the token breakdown on line 2.
  - `showBreadcrumbs`: Whether to display workspace memory / file breadcrumbs.
  - `showGitBranch`: Whether to display the current Git branch.
  - `showGitStatus`: Whether to display Git working-tree indicators (`+` staged, `*` modified, `?` untracked, `↑N`/`↓N` ahead/behind; default `true`).
  - `showCurrentDir`: Whether to display the base name of the current working directory.
  - `showAddedDirs`: Whether to display additional workspaces added via `--add-dir` or `/add-dir` (default `true`).
  - `showAddedDirBranches`: Whether to show each added workspace's Git branch in parentheses (default `true`).
  - `maxAddedDirs`: Maximum number of added workspaces displayed inline before collapsing extras into `+N` (default `2`).
  - `showUsername`: Whether to display the active account email/username on line 1.
  - `username`: Custom label overriding the resolved active account email/username.
  - `showQuotaBudget`: Whether to display 5h & weekly available/total USD quota budget (`≈ Budget`, default `true`), invariant across model switches.
  - `showQuotaCapacity`: Whether to display 5h & weekly token capacity estimates (`≈ Est`, default `true`).
  - `showOrchestratorModels`: When running an Orchestrator model, expand it into `[Planner → Executor]` from `settings.json` and highlight the active role from `transcript.jsonl` (default `true`).
  - `showTurnCacheHitRate`: Whether to display the per-turn prompt cache hit rate badge on line 2.
  - `showImageQuota`: Whether to display the image generation model quota bar on line 2.
  - `showSpeed`: Whether to display output token generation speed (`out: X tok/s`).
  - `showCost`: Whether to display incremental current-session API-equivalent cost (`Cost $X`).
  - `showDailyCost`: Whether to display today's accumulated API-equivalent cost (`Today $X`).
  - `showWeeklyCost`: Whether to display this week's accumulated API-equivalent cost (`Week $X`).
  - `breadcrumbCount`: Number of items to show in breadcrumbs.
  - `useNerdFonts`: Set to `true` to use developer glyphs from [Nerd Fonts](https://www.nerdfonts.com/).
  - `columnWidth`: Column width for `"models"` quota layout (defaults to `40`).
- **`thresholds`**: Threshold values (`0.0` to `1.0`) for warning and critical usage colors.
- **`language`**: Language preference (`"auto"`, `"en"`, `"zh"`).

---

## File structure

```
agy-hud/
├── plugin.json                # {"name":"agy-hud"} — agy plugin marker
├── gemini-extension.json      # required by agy's remote-install validator
├── skills/hud-config/SKILL.md # bundled agent skill for interactive HUD config
├── runtime/                   # installed by bootstrap to ~/.gemini/.../agy-hud-runtime/runtime/
│   ├── bin/agy-hud.js         # statusLine entry (stdin JSON → ANSI HUD, --config, --update)
│   ├── config-wizard.js       # interactive TUI configuration wizard (--config)
│   ├── config.js              # bundled + global + workspace config loader & writer
│   ├── cost.js                # model pricing table & incremental delta cost helpers
│   ├── daily-cost.js          # monotonic per-turn session/daily/weekly cost ledger
│   ├── encoding.js            # console encoding & Unicode detector
│   ├── parser.js              # workspace metadata, transcript & live stdin quota parser
│   ├── paths.js               # cross-platform path resolution helpers
│   ├── pricing.json           # auto-synced upstream Gemini model pricing table
│   ├── quota-capacity.js      # 5h & weekly token capacity estimator & v3 ledger
│   ├── quota.js               # SWR quota orchestrator
│   ├── quota/                 # quota & auth submodules
│   │   ├── cache.js           # atomic JSON caching (v3 schema + stdin persistence)
│   │   ├── cloud.js           # cloud quota & OIDC userinfo email HTTP clients
│   │   ├── models.js          # quota normalizer & multi-window merging
│   │   └── token.js           # macOS Keychain, Windows CredMan, Linux keyring & file tokens
│   ├── renderer.js            # HUD layout orchestrator
│   ├── renderer/              # ANSI rendering submodules
│   │   ├── format.js          # colors, model abbreviations, token/duration formatting
│   │   ├── lang.js            # internationalization (zh/en auto-detection)
│   │   └── quota-render.js    # provider table, model columns, compact bars & ≈ Est line
│   ├── speed.js               # token output speed calculation
│   ├── statusline-installer.js# writes settings.json statusLine settings & Windows shims
│   ├── uninstall.js           # cleans and purges runtime files
│   └── update-checker.js      # background release & dynamic Gemini pricing sync
├── scripts/
│   ├── install.sh             # one-command installer — macOS/Linux
│   ├── install.ps1            # one-command installer — Windows PowerShell
│   ├── bootstrap.sh           # repair-only entry (called by install.sh)
│   ├── bootstrap.js           # actual download + configure logic
│   ├── configure-utf8.ps1     # optional Windows UTF-8 profile + Git encoding helper
│   ├── sync-pricing.mjs       # upstream Gemini model pricing sync script
│   ├── verify-display.js      # E2E: install + bootstrap + PTY-spawn agy + assert HUD
│   └── diagnose-auth.js
├── tests/unit/                # modular unit tests (node --test)
├── .github/workflows/
│   ├── e2e.yml                # cross-platform CI matrix
│   └── sync-pricing.yml       # daily upstream Gemini pricing sync PR workflow
└── release.sh                 # npm test → E2E gate → zip → gh release
```

---

## Cross-platform notes

**macOS Keychain & Linux Keyring**: On macOS, `agy` stores its OAuth credentials in the login Keychain (`service="gemini"`, `account="antigravity"`); `agy-hud` reads live credentials directly via `/usr/bin/security` and resolves the authoritative active account email via OIDC userinfo. On Linux, it supports D-Bus Secret Service (`keyring`) with a short-lived cache mirror.

**Windows UTF-8 helper**: If your terminal is on a non-UTF-8 codepage and you want Unicode bars/borders by default, run:

```powershell
irm https://raw.githubusercontent.com/icebear0828/agy-hud/main/scripts/configure-utf8.ps1 | iex
```

This appends a guarded UTF-8 encoding block to your PowerShell profile and sets Git's global UTF-8 filename/log options. It is idempotent and safe to re-run. Restart PowerShell after it finishes.

**Windows token refresh**: Antigravity CLI stores OAuth `refresh_token` + `access_token` in Credential Manager (`gemini:antigravity` / `LegacyGeneric:target=gemini:antigravity`). The HUD prefers a short-lived `agy-hud-token.json` mirror in tmp. When the fast path only sees a missing/expired file token, it triggers a detached background read; the next render uses the refreshed token. agy-hud does **not** swap RT for access tokens — if the Credential Manager access token is expired, refresh agy's login first.

**File token fallback paths** (searched in order):
- `~/.gemini/antigravity-cli/antigravity-oauth-token`
- `$XDG_DATA_HOME/antigravity-cli/antigravity-oauth-token`
- `$APPDATA/antigravity-cli/antigravity-oauth-token`
- `$LOCALAPPDATA/antigravity-cli/antigravity-oauth-token`

---

## Verified by CI

Every push to `main` runs [.github/workflows/e2e.yml](./.github/workflows/e2e.yml) against a 3-OS matrix:

| OS | install.sh runs | bootstrap writes settings.json | HUD command renders status lines |
|----|------|------|------|
| ubuntu-latest | ✅ | ✅ | ✅ |
| macos-latest  | ✅ | ✅ | ✅ |
| windows-latest | ✅ | ✅ | ✅ |

Each run uploads (14-day retention):

| Artifact | Per-OS | Contents |
|---|---|---|
| `e2e-<os>` | all 3 | `e2e-report.json` (diagnostic: `ok`, `hudVisible`, `staleCleaned`, …) + `agy-hud-pty-*.log` (raw ANSI bytes — `cat` to see the HUD render with colors) |
| `hud-screenshot-<os>` | ubuntu + macos | `hud-ascii-<os>.png` + `hud-unicode-<os>.png` rendered via [charm.sh `freeze`](https://github.com/charmbracelet/freeze). PNG visual evidence — download and open. |

CI runs in **no-auth mode**: it asserts the standalone HUD command renders the status lines. The full "HUD visible inside a live `agy` session with model-step trigger" check runs on dev machines (with real OAuth) via `release.sh`'s built-in E2E gate.

---

## Known issues

- **Windows PNG screenshot**: every CI run uploads `hud-ascii-*.png` and `hud-unicode-*.png` for macOS + Linux via [charm.sh `freeze`](https://github.com/charmbracelet/freeze). Windows is skipped — `freeze v0.2.2` errors `No input` for every invocation form (positional file, `--execute`, UTF-8 file via `.WriteAllText`) we tried; it's an upstream Windows bug. Windows reviewers still get the raw ANSI bytes via the `e2e-windows-latest` artifact (`cat` it to see the HUD with colors).

> **Note for Windows users**: The HUD auto-detects your active console codepage. If it's a non-UTF-8 codepage like `cp936` (GBK) or `cp1252`, the progress bar will fall back to ASCII characters (`#`) to prevent encoding corruption.
>
> If you force Unicode rendering (e.g. by setting `display.unicode: true` in your configuration) while the active codepage is not UTF-8, you may see garbled text or `?` replacement characters.
>
> **How to enable beautiful Unicode progress bars and borders on Windows:**
> 1. **PowerShell helper (Recommended)**: Run `irm https://raw.githubusercontent.com/icebear0828/agy-hud/main/scripts/configure-utf8.ps1 | iex`, then restart PowerShell.
> 2. **Per Session**: Run `chcp 65001` once in your Command Prompt / PowerShell window before opening `agy`.
> 3. **System-wide UTF-8 (Permanent)**:
>    - Go to Windows Settings -> **Time & language** -> **Language & region** -> **Administrative language settings**.
>    - Click **Change system locale**.
>    - Check **"Beta: Use Unicode UTF-8 for worldwide language support"** and restart your computer.
>    - This forces all terminal sessions to use UTF-8 (`cp65001`) natively.

---

## License

MIT
