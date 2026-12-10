# agy-hud

[![E2E](https://github.com/icebear0828/agy-hud/actions/workflows/e2e.yml/badge.svg?branch=main)](https://github.com/icebear0828/agy-hud/actions/workflows/e2e.yml)
[![Release](https://img.shields.io/github/v/release/icebear0828/agy-hud)](https://github.com/icebear0828/agy-hud/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](#license)

> **Antigravity CLI (`agy`)** 的实时 statusline HUD 插件。每个 step 结束自动刷新，展示会话信息、Token 用量和**真实账号 Quota**（与 `/usage` 命令数据一致）。
>
> 每次 push 都会在 **macOS · Linux · Windows** 三平台 CI 矩阵跑 install + HUD 渲染验证——上面绿徽章 = 当前可用。

[English](./README.md)

---

## 显示效果

agy-hud 支持四种额度（Quota）显示模式：**Table 模式**（默认）、**Compact（紧凑）模式**（内联额度 + 按 Provider 分组迷你条）、**Models 模式**（单模型双列对比）与 **Adaptive（自适应）模式**（可选开启的宽度自适应无框两行排版，兼容 `cmux` 及窄/宽终端）。

### Table 模式（默认）
按 Provider 汇聚 2×2 展示配额周期（`Google 5h/week` 与 `Claude 5h/week`，存在独立池时自动追加 `Argon` 行），并在底部同时展示 **与模型/缓存率无关的配额池可用美元预算（`≈ 可用费用`）** 与 **当前模型等效 Token 容量（`≈ 估算`）**，结合每日自动同步的上游 Gemini 官方费率与 `transcript.jsonl` 逐轮真实累计账本，切换模型时总额度费用保持恒定、Token 容量自动按单价换算。

```
icebear2451@gmail.com │ agy-hud │ ⎇ main │ Gemini 4 Carbon(H) │ Google AI Ultra │ Today $123.23 | Week $378.34
⚿ Tokens 29.2M (in: 1.2M, out: 186k, cache: 27.8M) │ cache 98.6% (221.4k/224.6k) │ ⛁ 224.6k/1M [██░░░░░░░░] 22%
1 MEMORY.md │ 1 hooks
  ───────────────────────────────────────────────────────────────────
  Google 5h   [█████░]  83% ~2h4m  │ Claude 5h   [██████] 100% ~4h59m
  Google week [███░░░]  49% ~4d9h  │ Claude week [██████] 100% ~4d0h
  ≈ 可用费用 (Google): 5h ~$163.01/$196.49 │ 周 ~$362.25/$732.44
  ≈ 估算 (Gemini 4 Carbon): 5h ~544M/655M tok │ 周 ~1.2B/2.4B tok
```

### Compact（紧凑）模式
极度节省空间，将当前模型的最紧配额百分比、重置倒计时、可用/总美元预算及估算 Token 容量直接嵌入第 2 行末尾，并在下方展示按家族去重的迷你进度条。

```
icebear2451@gmail.com │ agy-hud │ ⎇ main │ Gemini 4 Carbon(H) │ Google AI Ultra
⚿ Tokens 29.2M │ ⛁ 224.6k/1M [██░░░░░░░░] 22% │ Quota: 49% ~4d9h (~$362.25/$732.44 · ~1.2B/2.4B)
1 MEMORY.md │ 1 hooks
Anthropic: Opus███ Sonnet███ │ OpenAI: GPT███ │ Google: Carbon██░
```

### Adaptive（自适应）模式（可选）
面向 `cmux` 及不同列宽终端设计的宽度自适应两行排版：第一行为纯文本元数据（模型、会话模式徽章、目录/Git、精简套餐名与运行时角标），第二行为单行无边框统一进度条（上下文窗口 + 各 Provider 5h/周配额），并根据终端宽度（或 `display.maxWidth`）自动整洁折行。

```
[Neon ◑ xhigh] [plan] │ my-repo git:(main) │ Ultra │ 1 agent · 2 bg
Context ████░░░░ 25% (250k/1M) │ Google 5h ███████░ 85% · wk ███████░ 90% │ Claude 5h ████████ 100% · wk ████░░░░ 50%
```

### 布局结构说明
- **第一行**（身份与费用层）：当前活跃登录邮箱/用户名、工作目录、Git 分支、模型缩写名（如 `Gemini 4 Carbon(H)`、`Gemini 4 Neon(XH)`、`Sonnet 5.5(H)`）、套餐等级，以及可选的逐轮真实累计等效 API 费用（`Cost` / `Today` / `Week`）与生成速率。
- **第二行**（资源层）：会话逐轮真实累计 Token 明细（`in`、`out`、`cache`——缓存为零时自动隐藏）、可选的单轮缓存命中率徽章、当前上下文窗口进度条；Compact 模式下附带当前模型紧约束配额、可用美元预算与估算 Token 容量。
- **第三行**（元数据层）：项目记忆文件（`AGENTS.md` / `GEMINI.md` / `CLAUDE.md` / `MEMORY.md`）、Rules、MCP、Hooks——**只显示非零项**；全部为零时整行省略。
- **额度、可用费用与容量估算行**：真实 5h / 周剩余配额百分比及重置倒计时（`~2h4m`、`~4d9h`），下方展示 `≈ 可用费用`（当前配额池剩余/总额度美元预算，跨模型切换保持一致）与 `≈ 估算`（当前模型剩余/总可用 Token 反推估算，带 `*` 表示本周期掉点未满 2% 时使用的上一周期/历史日志先验值）。

---

## 安装

一条命令搞定（在普通 shell 里跑，**不要**在已打开的 `agy` 会话里跑）：

**macOS / Linux**：
```bash
bash <(curl -fsSL https://raw.githubusercontent.com/icebear0828/agy-hud/main/scripts/install.sh)
```

**Windows PowerShell**：
```powershell
irm https://raw.githubusercontent.com/icebear0828/agy-hud/main/scripts/install.ps1 | iex
```

**Windows CMD**：
```cmd
powershell -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/icebear0828/agy-hud/main/scripts/install.ps1 | iex"
```

该安装脚本会：
1. 干净地重新安装插件（`agy plugin uninstall` + `agy plugin install`）。
2. 下载 HUD 运行所需的 runtime 到 `~/.gemini/antigravity-cli/agy-hud-runtime/`。
3. 将 `statusLine.command` 写入到 `~/.gemini/antigravity-cli/settings.json`。

重新打开一个 `agy` 会话，终端底部便会显示 HUD 状态栏。

**幂等性**——任何时候重跑同一命令都能修复配置偏移、更新版本或清空旧版残留。

### 为什么单跑 `agy plugin install` 不够？

`agy plugin install https://github.com/icebear0828/agy-hud.git` 只会把仓库克隆到 `~/.gemini/config/plugins/agy-hud` 并注册声明式内容（`plugin.json` 与 `hud-config` skill），**`agy` 在安装插件时不会执行任何 JS 代码，也不会修改 `~/.gemini/antigravity-cli/settings.json` 中的 `statusLine.command`**。`install.sh` 会把这两步原子化一次做完。

### 两步原生安装（无需访问 `raw.githubusercontent.com`）

由于 `agy plugin install` 已经把完整仓库克隆到了本地 `~/.gemini/config/plugins/agy-hud`，当网络访问 `raw.githubusercontent.com` 不稳定时，可以直接执行本地克隆目录里的 `bootstrap.js`：

**macOS / Linux**：
```bash
agy plugin uninstall agy-hud 2>/dev/null || true
agy plugin install https://github.com/icebear0828/agy-hud.git
node ~/.gemini/config/plugins/agy-hud/scripts/bootstrap.js
```

**Windows PowerShell**：
```powershell
agy plugin uninstall agy-hud 2>$null
agy plugin install https://github.com/icebear0828/agy-hud.git
node "$env:USERPROFILE\.gemini\config\plugins\agy-hud\scripts\bootstrap.js"
```

### 交互式配置向导与自更新

```bash
# 启动终端交互式配置向导（切换主题、模式、费用/容量显示、语言等）
node ~/.gemini/antigravity-cli/agy-hud-runtime/runtime/bin/agy-hud.js --config

# 原地拉取最新版本并更新 runtime
node ~/.gemini/antigravity-cli/agy-hud-runtime/runtime/bin/agy-hud.js --update
```

### Fork 镜像/自建仓库安装

**macOS / Linux**：
```bash
AGY_HUD_REPO_RAW=https://raw.githubusercontent.com/your-fork/agy-hud/main \
AGY_HUD_REPO_URL=https://github.com/your-fork/agy-hud.git \
  bash <(curl -fsSL "$AGY_HUD_REPO_RAW/scripts/install.sh")
```

**Windows PowerShell**：
```powershell
$env:AGY_HUD_REPO_RAW = 'https://raw.githubusercontent.com/your-fork/agy-hud/main'
$env:AGY_HUD_REPO_URL = 'https://github.com/your-fork/agy-hud.git'
irm "$env:AGY_HUD_REPO_RAW/scripts/install.ps1" | iex
```

---

## 验证

跑完安装或 bootstrap 后：

```bash
# settings.statusLine 应当正确指向 runtime 路径
cat ~/.gemini/antigravity-cli/settings.json | grep statusLine -A2

# 直接手动运行 HUD 入口文件，应当能看到输出的状态行
node ~/.gemini/antigravity-cli/agy-hud-runtime/runtime/bin/agy-hud.js
```

若额度行显示 `Antigravity token expired`，只需刷新你的 `agy` 登录状态（`agy login`）即可，这**不是**安装程序失败。

Windows PowerShell 验证命令：

```powershell
Get-Content "$env:USERPROFILE\.gemini\antigravity-cli\settings.json"
& "$env:USERPROFILE\.gemini\antigravity-cli\agy-hud-runtime\runtime\bin\agy-hud.cmd"
```

---

## 诊断

```bash
# 检查 token 及 quota cache（额度缓存）的本地状态
node scripts/diagnose-auth.js

# 追踪 agy 自身 statusLine 执行器的错误日志
ls -t ~/.gemini/antigravity-cli/log/cli-*.log | head -1 | xargs tail -50 | grep statusline
```

最常见的故障是 `statusline_runner.go: failure N/30` —— 这表示 `settings.json` 中配置的 `statusLine.command` 指向了一个不存在的路径。重新跑一次 bootstrap 安装流程即可。

---

## 卸载

**macOS / Linux**：
```bash
bash <(curl -fsSL https://raw.githubusercontent.com/icebear0828/agy-hud/main/uninstall.sh)
```

**Windows PowerShell**：
```powershell
irm https://raw.githubusercontent.com/icebear0828/agy-hud/main/uninstall.ps1 | iex
```

**Windows CMD**：
```cmd
powershell -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/icebear0828/agy-hud/main/uninstall.ps1 | iex"
```

如果您已克隆了本仓库，也可以在根目录下直接执行：`bash uninstall.sh` 或 `.\uninstall.ps1`。

卸载命令会：
1. 清除 `settings.json` 中的 `statusLine` 配置（同时保留一份名为 `.bak` 的备份文件）。
2. 删除 `~/.gemini/antigravity-cli/agy-hud-runtime/`。
3. 卸载已注册的插件（`agy plugin uninstall agy-hud`）。
4. 清理所有数据根目录及临时目录下的 payload、错误日志、临时 Token 镜像和 quota cache 缓存文件。

---

## 配置（可选）

可以运行 `node ~/.gemini/antigravity-cli/agy-hud-runtime/runtime/bin/agy-hud.js --config` 打开终端交互向导、在 `agy` 对话中直接让 Agent 帮你配置（内置 `hud-config` skill），或手动编辑配置文件：
- **全局持久化配置**（升级不丢失）：`~/.gemini/antigravity-cli/agy-hud.config.json`
- **项目级局部覆盖**：`./agy-hud.config.json`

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

### 配置项说明
- **`theme`**：定制 HUD 各组件的前景颜色（`primary`、`secondary`、`warning`、`critical`）。支持终端 ANSI 标准色（`green`、`gray`、`yellow`、`red`、`blue`、`magenta`、`cyan`）。
- **`display`**：
  - `quotaStyle`：额度显示样式，可选 `"table"`（默认 2×2 Provider 表格）、`"compact"`（内联单模型额度 + 迷你进度条）、`"models"`（单模型双列对齐）或 `"adaptive"`（宽度自适应两行排版：纯文本元数据行 + 单行无边框统一进度条，兼容 cmux 等终端并支持模式/运行时徽章及 `maxWidth`）。
  - `showModeBadges`：在 `"adaptive"` 模式下显示会话模式徽章（`[plan]`、`[auto]`、`[accept-edits]`、`[sandbox]`、`@agent`、`[vim]`，默认 `true`）。
  - `showRuntimeBadges`：在 `"adaptive"` 模式下显示运行时状态角标（`agents`、`bg`、`art`、`queued`、`confirm?`、`>200k`，默认 `true`）。
  - `compactPlanName`：在 `"adaptive"` 模式下精简订阅档位名称（如 `Google AI Ultra` → `Ultra`，默认 `true`）。
  - `maxWidth`：`"adaptive"` 模式手动指定折行宽度（省略时自动检测终端列宽）。
  - `showTokenBar`：是否展示第 2 行 Token 用量明细。
  - `showBreadcrumbs`：是否展示工作区记忆文件/面包屑。
  - `showGitBranch`：是否显示当前 Git 分支。
  - `showGitStatus`：是否在分支旁显示工作区状态角标（`+` 已暂存、`*` 已修改、`?` 未跟踪、`↑N`/`↓N` 领先/落后提交数，默认 `true`）。
  - `showCurrentDir`：是否显示当前工作目录名。
  - `showAddedDirs`：是否展示通过 `--add-dir` 或 `/add-dir` 追加的工作区目录（默认 `true`）。
  - `showAddedDirBranches`：是否在追加目录后括号内展示其 Git 分支名（默认 `true`）。
  - `maxAddedDirs`：行内最多展示的追加目录数量，超出部分折叠为 `+N`（默认 `2`）。
  - `showUsername`：是否在第一行显示活跃账号邮箱/用户名。
  - `username`：自定义显示名称以覆盖登录邮箱或系统用户名。
  - `showQuotaBudget`：是否展示 5h 与周配额池可用/总美元预算（`≈ 可用费用` / `≈ Budget`，默认开启 `true`，跨模型切换保持一致）。
  - `showQuotaCapacity`：是否展示 5h 与周配额 Token 容量反推估算（`≈ 估算` / `≈ Est`，默认开启 `true`）。
  - `showOrchestratorModels`：使用 Orchestrator 路由模型时，从 `settings.json` 展开为 `[Planner → Executor]` 双模型徽章，并依据 `transcript.jsonl` 高亮当前活跃角色（默认 `true`）。
  - `showTurnCacheHitRate`：是否在第 2 行显示单轮 Prompt 缓存命中率徽章。
  - `showImageQuota`：是否在第 2 行显示生图模型配额进度条。
  - `showSpeed`：是否显示 Token 输出生成速率（`out: X tok/s`）。
  - `showCost`：是否显示当前会话按轮增量等效 API 费用（`Cost $X`）。
  - `showDailyCost`：是否显示今日累计等效 API 费用（`Today $X`）。
  - `showWeeklyCost`：是否显示本周累计等效 API 费用（`Week $X`）。
  - `breadcrumbCount`：面包屑最多展示的项数。
  - `useNerdFonts`：设为 `true` 时启用 [Nerd Fonts](https://www.nerdfonts.com/) 开发者图标。
  - `columnWidth`：`"models"` 模式下每列宽度（默认 `40`）。
- **`thresholds`**：资源使用占比警戒线阈值（`0.0` 到 `1.0`），分别对应黄色警告和红色紧急状态。
- **`language`**：语言偏好选项（`"auto"`，`"en"`，`"zh"`）。

---

## 目录结构

```
agy-hud/
├── plugin.json                # {"name":"agy-hud"} — agy 插件标记文件
├── gemini-extension.json      # agy 远程安装验证器强制要求
├── skills/hud-config/SKILL.md # 内置 HUD 交互式配置 Agent Skill
├── runtime/                   # bootstrap 安装到 ~/.gemini/.../agy-hud-runtime/runtime/
│   ├── bin/agy-hud.js         # statusLine 入口（stdin JSON → ANSI HUD、--config、--update）
│   ├── config-wizard.js       # HUD 终端交互配置向导（--config）
│   ├── config.js              # 默认/全局/局部配置文件加载与写入器
│   ├── cost.js                # 模型费率表与按轮增量费用计算
│   ├── daily-cost.js          # 会话/今日/本周单调增量费用账本
│   ├── encoding.js            # 控制台编码与 Unicode 检测器
│   ├── parser.js              # 工作区元数据、transcript 日志与实时 stdin 配额解析
│   ├── paths.js               # 跨平台路径解析工具集
│   ├── pricing.json           # 自动同步的上游 Gemini 模型定价表
│   ├── quota-capacity.js      # 5h 与周配额 Token 容量估算器及 v3 账本
│   ├── quota.js               # SWR 额度获取主协调器
│   ├── quota/                 # 额度与身份认证子模块
│   │   ├── cache.js           # 原子化 JSON 缓存读写（v3 schema + stdin 落盘）
│   │   ├── cloud.js           # 云端配额与 OIDC 权威邮箱 HTTP 客户端
│   │   ├── models.js          # API 配额标准化与多窗口观察合并
│   │   └── token.js           # macOS Keychain、Windows 凭据管理器、Linux keyring 与文件令牌发现
│   ├── renderer.js            # HUD 界面排版主协调器
│   ├── renderer/              # ANSI 终端渲染子模块
│   │   ├── format.js          # 配色、模型缩写、大数进位及重置时长格式化
│   │   ├── lang.js            # 多语言（中文/英文）及本地化诊断支持
│   │   └── quota-render.js    # Provider 表格、单模型双列、紧凑迷你条与 ≈ Est 行渲染
│   ├── speed.js               # Token 输出生成速率计算
│   ├── statusline-installer.js# 向 settings.json 写入 statusLine 命令及 Windows shim
│   ├── uninstall.js           # 清理与卸载 HUD 运行时文件
│   └── update-checker.js      # 后台检查新版本与动态同步 Gemini 定价表
├── scripts/
│   ├── install.sh             # 一行安装入口 — macOS/Linux
│   ├── install.ps1            # 一行安装入口 — Windows PowerShell
│   ├── bootstrap.sh           # 修复用入口（被 install.sh 调用）
│   ├── bootstrap.js           # 实际下载 + 配置逻辑
│   ├── configure-utf8.ps1     # 可选：Windows UTF-8 终端配置与 Git 编码助手
│   ├── sync-pricing.mjs       # 上游 Gemini 模型定价同步脚本
│   ├── verify-display.js      # E2E：安装 + 引导 + 起 PTY agy 并断言 HUD 渲染
│   └── diagnose-auth.js
├── tests/unit/                # 模块化单元测试目录 (node --test)
├── .github/workflows/
│   ├── e2e.yml                # 跨平台 CI 自动化矩阵
│   └── sync-pricing.yml       # 每日自动拉取上游 Gemini 定价并提 PR
└── release.sh                 # npm test → E2E 检查 → 打包 zip → Github Release
```

---

## 跨平台说明

**macOS Keychain 与 Linux Keyring**：在 macOS 上，`agy` 将 OAuth 凭据存放在登录钥匙串（`service="gemini"`、`account="antigravity"`），HUD 通过 `/usr/bin/security` 直接读取实时令牌并通过 OIDC userinfo 解析当前活跃账号邮箱；在 Linux 上支持读取 D-Bus Secret Service（`keyring`）并维护短效缓存镜像。

**Windows UTF-8 终端助手**：如果您的 Windows 控制台不在 UTF-8 代码页下且您希望获得漂亮的 Unicode 框线/进度条显示，请运行：

```powershell
irm https://raw.githubusercontent.com/icebear0828/agy-hud/main/scripts/configure-utf8.ps1 | iex
```

该脚本会在您的 PowerShell 配置文件中追加 UTF-8 代码页的初始化脚本，并设定 Git 全局文件名的 UTF-8 编码支持。该命令是幂等的，运行完毕后需要重启 PowerShell。

**Windows Token 刷新机制**：Antigravity CLI 将 OAuth 的凭据（`refresh_token` / `access_token`）存放于系统的凭据管理器（Credential Manager）中（`gemini:antigravity` / `LegacyGeneric:target=gemini:antigravity`）。本 HUD 会优先使用系统临时目录中的 `agy-hud-token.json` 短效缓存。当 fast path 发现文件凭据过期或缺失，将触发分离的后台读取进程去拉取并刷新凭据，下一次渲染时会自动加载。注意，agy-hud 自身**不参与**凭据更换换取 Access Token，若凭据管理器中的 Token 彻底过期，需要您在宿主终端中先行运行 `agy login`。

**Token 文件回退路径**（按如下顺序搜索候选）：
- `~/.gemini/antigravity-cli/antigravity-oauth-token`
- `$XDG_DATA_HOME/antigravity-cli/antigravity-oauth-token`
- `$APPDATA/antigravity-cli/antigravity-oauth-token`
- `$LOCALAPPDATA/antigravity-cli/antigravity-oauth-token`

---

## CI 验证保障

每次 push 到 `main` 分支都会触发 [.github/workflows/e2e.yml](./.github/workflows/e2e.yml) 执行三平台（Linux / macOS / Windows）CI 流程：

| 操作系统 | install.sh 成功运行 | bootstrap 写入 settings.json | HUD 独立命令正确生成状态行 |
|----|------|------|------|
| ubuntu-latest | ✅ | ✅ | ✅ |
| macos-latest  | ✅ | ✅ | ✅ |
| windows-latest | ✅ | ✅ | ✅ |

每次 CI 运行都会上传如下产物（保留 14 天）：

| 产物名称 | 分配平台 | 内容说明 |
|---|---|---|
| `e2e-<os>` | 包含全部三个系统 | 诊断日志 `e2e-report.json` + `agy-hud-pty-*.log`（富 ANSI 颜色转义代码的文件，`cat` 它即可在本地模拟看到带颜色 HUD） |
| `hud-screenshot-<os>` | ubuntu 与 macos | `hud-ascii-<os>.png` 和 `hud-unicode-<os>.png`，由 [charm.sh `freeze`](https://github.com/charmbracelet/freeze) 生成，您可以下载后直接用图片查看器预览渲染效果。 |

CI 在**无授权模式（no-auth）**下运行，只断言独立命令能正确输出状态行。带真实 Token 与账户数据的全套 E2E 集成验证通过 `release.sh` 在开发者本机进行。

---

## 已知问题

- **Windows 平台 PNG 截图限制**：CI 会使用 [charm.sh `freeze`](https://github.com/charmbracelet/freeze) 对 macOS 与 Linux 的渲染结果截图并上传，但 Windows 的 `freeze v0.2.2` 在各种传参方式下都会抛出 `No input` 错误，属于上游 Windows 兼容性 bug，因此对 Windows 仅收集 ANSI 字符日志以供 E2E 审查（下载 `e2e-windows-latest` 后 `cat` 查看）。

---

## License

MIT
