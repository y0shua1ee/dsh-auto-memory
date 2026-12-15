# dsh-auto-memory

[![test](https://github.com/y0shua1ee/dsh-auto-memory/actions/workflows/test.yml/badge.svg)](https://github.com/y0shua1ee/dsh-auto-memory/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/@y0shua1ee/dsh-auto-memory.svg)](https://www.npmjs.com/package/@y0shua1ee/dsh-auto-memory)

为 DeepSeek Harness（DSH）提供原生的**跨会话项目记忆与按路径作用域加载的规则**（支持 **macOS、Linux、Windows** 多平台）：

- 一个 `memory` 工具、一个每次会话自动注入的 `MEMORY.md` 索引，以及一个按项目隔离的磁盘目录（`$DSH_HOME/auto-memory/<projectKey>/`，支持跨仓库 `projectKey`、本地自定义目录与子 agent 独立作用域 `agents/<scope>/`）；
- 一套原生 DSH Rules 机制：自动发现用户级 `$DSH_HOME/rules/**/*.md` 与项目级 `<project>/.dsh/rules/**/*.md`、`<project>/.dsh/rules.local/**/*.md`，支持 `paths:` 路径作用域按需加载、子目录嵌套规则懒加载、规则排除（`ruleExcludes`）与 `@path` 导入展开。

它为 DSH 补上 `AGENTS.md` 之外的那半套能力：模型可以在会话中主动写笔记，下次打开同一项目时这些笔记自动回到上下文；仓库级和用户级规则也能按路径懒加载。

## 它做什么

| 能力 | 说明 |
|---|---|
| `memory` 工具 | `view / create / str_replace / insert / delete / rename`，路径是虚拟的 `/memories/...`；提供 `presentCall` / `output.presentationMeta` / `presentResult` 与会话级读写计数摘要 |
| 索引注入 | `agent/pre-step` 时读取 `MEMORY.md`（预算前自动剥离非代码块 HTML 注释），以 `<system-reminder>` + `form: "notice"` 摘要形式插入当前请求；工具续步即时生效，索引清空时显式覆盖旧快照 |
| Rules | 读取用户级 `$DSH_HOME/rules/` 与项目级 `.dsh/rules/`、`.dsh/rules.local/`，支持 `paths:`（含 `read/write/edit/read_image/str_replace_editor/apply_patch` 及只读 `bash`/`pwsh` 触发）、`paths: []` 禁用、子目录嵌套规则、`ruleExcludes` 与 `@path` 导入 |
| 开关与单项目配置 | 支持总开关 `enabled`、独立 `autoMemory`/`rules` 开关、`DSH_AUTO_MEMORY_*` 环境变量覆盖，以及 `.dsh/auto-memory.json`（共享）与 `.dsh/auto-memory.local.json`（本机优先）单项目覆盖 |
| 去重与压缩恢复 | 注入消息带渲染快照的 SHA-256；按时间序比较最新快照（支持内容回退重注），压缩后自动重注索引与无条件规则、重置路径规则触发集 |
| 项目隔离与子 Agent 记忆 | 以最近的 `.git`（可配置）为项目根；linked worktree 归到主 checkout，submodule 保持独立；支持 `projectKey` 跨仓库共享、本地 `memoryDir` 覆盖，以及命名/preset 子 agent 独立记忆（`agents/<scope>/`） |
| 记忆格式 | 一条记忆一个文件，带 `name` / `description` / `metadata.type` frontmatter 与 `[[name]]` 互链；写入时自动更新 `metadata.modified` |
| 索引维护 | 新建/重命名/删除记忆文件时，自动增删 `MEMORY.md` 中对应的链接行；行内容取自 frontmatter，编辑后自动同步；按 200 行 / 25KB 读取预算提醒或报错 |
| 提示词引导与排障日志 | 注册 `tool:memory` system-prompt section，按当前配置动态生成目录与注入说明；设置 `DSH_AUTO_MEMORY_DEBUG=1` 可输出仅含元数据的结构化 stderr 日志 |
| 跨平台支持 | 纯 ESM、零原生依赖、零外部命令，支持 macOS、Linux、Windows（CI 在三平台 × Node 22/24 验证） |

## 目录布局

macOS / Linux（默认 `$DSH_HOME` 为 `~/.dsh`）：

```text
~/.dsh/
├── auto-memory/
│   └── --path-to-my-project--/
│       ├── MEMORY.md          # 索引：每条一行，注入会话
│       ├── prefer-pnpm.md     # 一条记忆一个文件，文件名即 name
│       └── release-freeze.md
└── rules/
    └── global.md              # 用户级规则（对所有项目生效）
```

Windows（默认 `%DSH_HOME%` 为 `%USERPROFILE%\.dsh`）：

```text
%USERPROFILE%\.dsh\
├── auto-memory\
│   └── --C-Users-you-projects-my-project--\
│       ├── MEMORY.md
│       ├── prefer-pnpm.md
│       └── release-freeze.md
└── rules\
    └── global.md
```

## 记忆格式

每条记忆是一个 `.md` 文件，使用 DSH 统一的扁平 frontmatter + `metadata` 块：

```markdown
---
name: prefer-pnpm
description: 这个仓库只用 pnpm，不用 npm
metadata:
  type: feedback
---

安装依赖一律用 pnpm。

**Why:** 仓库只提交了 pnpm-lock.yaml，npm 会生成另一份锁文件。
**How to apply:** 安装、增删依赖、跑脚本时都用 pnpm；参见 [[release-freeze]]。
```

- `metadata.type` 取 `user`（用户是谁）、`feedback`（对工作方式的纠正或认可）、`project`（仓库里没记录的进行中工作、目标、约束）、`reference`（外部资源指针）之一。仅读取 `metadata.type`，不解析顶层 `type:`。
- 写入带 frontmatter 的主题文件时，插件自动在 `metadata:` 下更新 `metadata.modified`（ISO 8601 时间戳）；若原 frontmatter 尚无 `metadata:` 块，会自动补充。`MEMORY.md` 本身不打时间戳。
- `feedback` 和 `project` 在正文后跟 **Why:** / **How to apply:** 两行，便于模型在边界情况自行判断。
- `[[name]]` 指向顶层 `/memories/<name>.md`，所以只有顶层文件的 `name` 能直接解析。子目录里的记忆（如 `sub/foo.md`）即使 `name: foo` 也会提示：`[[foo]]` 指向的是 `/memories/foo.md`，不是 `sub/foo.md`；需要互链时请把记忆放在顶层，或自己在正文里写完整路径。链接到尚不存在的记忆仍然允许，表示“值得以后补写”。
- frontmatter 不是强制的：缺字段、`name` 与文件名不一致、文件在子目录时照常写入，只在工具输出里列出问题。`create` 列出全部问题；`str_replace` / `insert` / `rename` 只列出这次改动新引入的问题**类型**，所以把一个非法值换成另一个非法值不会重复报。`name` 不是合法 kebab-case 时索引标题退回文件名；v0.3.0 遗留的非法标题（内容里的 `name` 仍是那个非法值时）会在下一次编辑或 rename 时按 legacy 标题识别并归一化。frontmatter 只解析扁平的 `key: value` 和一层 `metadata:`，不是完整 YAML。
- 记忆文件名允许空格等空白字符；索引链接会写成 `[标题](<my note.md>)`，维护逻辑按行首链接的 target 精确匹配。说明或标题里的其他链接、`- [ ]` 任务列表不会被当成索引项。

项目目录名与 DSH 的 session 目录规则一致（`--` + 路径转义 + `--`），所以 `$DSH_HOME/sessions/` 和 `$DSH_HOME/auto-memory/` 大体可以对照着看；路径转义超过 251 字符时会附加确定性的 8 位 SHA-256 后缀，防止超长或含非 ASCII 字符的路径碰撞；linked worktree 的记忆键归到主 checkout，以便跨 worktree 共享。

## 安装到 DSH profile

本包是一个 **DSH bundle**：`package.json` 声明 `dsh.bundle.patch`，安装后自动加入 profile 的 `dsh.profile.bundles`，由包内的 `cordis.patch.yml` 挂载插件行，不需要再手写 `insert`。目标版本为 DSH `0.2.1-rc.3` 及以上（已测到 `0.2.2-rc.3`）；peer 范围是 `^0.2.1-rc.3 || ^0.2.2-rc.1`。

### 方式 A：Plugins 页面（推荐）

重启 DeepSeek Harness 后打开 **插件 → 添加插件**，输入：

- 本地目录的绝对路径（例如 `~/projects/dsh-auto-memory` 或 `C:\Users\you\projects\dsh-auto-memory`），或
- npm 包名 `@y0shua1ee/dsh-auto-memory`。

> 无 scope 的 `dsh-auto-memory` 是另一个 DSH 插件（`AskTheWay/dsh-auto-memory`），不要安装那个；本仓库使用 scoped 包名。

本地目录会以 `link:` 形式写入当前 profile 的 `package.json`，并自动选中 bundle。安装完成后它应出现在 **已安装插件** 列表。

### 方式 B：命令行

```bash
# 本地目录
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-auto-memory
# GitHub
dsh plugin --profile <profile> add git+https://github.com/y0shua1ee/dsh-auto-memory
# npm
dsh plugin --profile <profile> add @y0shua1ee/dsh-auto-memory
```

然后确认 profile 的 `package.json` 中 `dsh.profile.bundles` 含 `@y0shua1ee/dsh-auto-memory`。

### 方式 C：手动配置

1. 在 profile 的 `package.json` 中加入依赖：

```json
{
  "dependencies": {
    "@y0shua1ee/dsh-auto-memory": "link:/absolute/path/to/dsh-auto-memory"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@y0shua1ee/dsh-auto-memory"]
    }
  }
}
```

2. 在 profile 目录安装：

```bash
# macOS / Linux
cd ~/.dsh/profiles/<profile>
pnpm install --prefer-offline
```

```powershell
# Windows (PowerShell)
Set-Location "$env:USERPROFILE\.dsh\profiles\<profile>"
pnpm install --prefer-offline
```

3. **不要**再往 `cordis.patch.yml` 里加 `insert` 行；bundle 自带的 patch 已经负责挂载。要改配置时，用 id 覆盖：

```yaml
- id: dsh-auto-memory
  config:
    maxIndexLines: 200
    userRuleDirs: ["rules"]
    projectRuleDirs: [".dsh/rules", ".dsh/rules.local"]
```

4. 重启 DeepSeek Harness。

> 桌面应用使用的是 `~/.dsh/profiles/desktop`（Windows 为 `%USERPROFILE%\.dsh\profiles\desktop`）；其他 profile（例如 `web`）按同样方式安装。桌面 profile 默认没有 `patchReload: live`，改配置后需要重启应用。

### 生效与验证

- 插件代码在启动时加载：npm 安装的要先更新 profile 里的版本，`link:` 安装的直接读本地目录；两种情况**更新代码后都要重启 DeepSeek Harness**。配置文件变更在 `patchReload: live` 的 profile 中可以热重组。
- 重启后在 **插件 → 已安装插件** 里应看到 `@y0shua1ee/dsh-auto-memory`，开关为开启状态。
- 在会话里让 agent 调一次 `memory view /memories`，应返回空目录提示。
- 让 agent 记住一条内容，检查 `$DSH_HOME/auto-memory/<projectKey>/MEMORY.md` 是否出现。
- 规则：在 `$DSH_HOME/rules/`（默认 `~/.dsh/rules/` 或 `%USERPROFILE%\.dsh\rules\`）或项目 `.dsh/rules/` 放一个 `.md`，重启后新会话应自动注入；带 `paths:` 的规则在读写匹配文件后的紧邻下一步立即出现。

## 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 插件总开关；设为 `false` 时不注册工具、引导、记忆注入与规则监听 |
| `autoMemory` | `true` | 自动记忆独立开关（控制 `memory` 工具、索引注入与引导段），关闭后仍可单独使用 `rules` |
| `root` | `"auto-memory"` | 记忆根目录；相对路径基于 `$DSH_HOME`，也可写绝对路径或 `~/...`（禁止指向 `$DSH_HOME`、用户主目录、文件系统根或网络路径） |
| `projectKey` | `""` | 可选的显式项目键（单个安全目录段）；设值后可让多个仓库共享同一记忆目录 |
| `maxIndexBytes` | `25600` | `MEMORY.md` 的读取/注入字节预算（最小 `1024`）；接近时提醒，新增/放大超过上限时写入仍落盘并返回 `MEMORY_INDEX_OVER_LIMIT` |
| `maxIndexLines` | `200` | `MEMORY.md` 的读取/注入行数预算；与字节预算同时生效 |
| `maxFileBytes` | `65536` | 单个主题记忆文件的写入上限（最小 `1024`，不再限制 `MEMORY.md`；索引另有 4MiB 安全上限） |
| `maxFiles` | `200` | 每个项目的 `.md` 文件数上限（含 `MEMORY.md`） |
| `projectRootMarkers` | `[".git"]` | 向上查找的项目根标记（须为单个文件/目录名，不能为 `.`、`..` 或含路径分隔符）；空数组表示直接用工作目录 |
| `inject` | `true` | 是否自动注入索引 |
| `injectInSubagents` | `false` | 无独立作用域的匿名子 agent 是否也注入主项目索引与规则（默认只给顶层会话） |
| `subagentMemory` | `true` | 是否为命名子 agent 或带 `agentPreset` 的子 agent 分配独立的持久记忆目录（`agents/<scope>/`） |
| `guidance` | `true` | 是否注册 system-prompt 引导段 |
| `rules` | `true` | 是否加载用户级 / 项目级 rules |
| `userRuleDirs` | `["rules"]` | 用户级规则目录；相对路径基于 `$DSH_HOME`（默认 `~/.dsh/rules`），也支持 `~/...` 和绝对路径 |
| `projectRuleDirs` | `[".dsh/rules", ".dsh/rules.local"]` | 项目级规则目录（相对项目根；`.dsh/rules.local` 用于不提交 git 的本机规则） |
| `ruleExcludes` | `[]` | 按 glob 排除匹配的规则文件（同时匹配逻辑路径与 canonical `realpath`，防 symlink 绕过） |
| `nestedRules` | `true` | 是否按需懒加载已触达文件祖先子目录中的项目规则目录（如 `packages/api/.dsh/rules/`） |
| `ruleImports` | `true` | 是否在规则正文中展开 `@path/to/import` 导入指令（忽略代码块与行内代码，最大递归深度 4） |
| `maxRuleBytes` | `65536` | 单条规则正文上限（最小 `1024`） |
| `maxRulesBytes` | `131072` | 会话可见规则总字节上限（最小 `1024` 且不少于 `maxRuleBytes`） |
| `maxRules` | `100` | 单次收集的命中规则条数上限 |

## 环境变量与单项目配置

### 环境变量

| 变量 | 说明 |
|---|---|
| `DSH_AUTO_MEMORY_DISABLE` | 设为 `1` / `true` / `yes` / `on` 时全局禁用自动记忆（跳过 `memory` 工具、引导段与索引注入），不影响 `rules` |
| `DSH_AUTO_MEMORY_DIR` | 覆盖 `root` 计算有效记忆根目录（同样校验非 `$DSH_HOME`、非主目录、非文件系统根、非网络路径） |
| `DSH_AUTO_MEMORY_PROJECT_KEY` | 显式覆盖项目键（优先级高于单项目设置与 profile `projectKey`），便于跨仓库共享记忆 |
| `DSH_AUTO_MEMORY_DEBUG` | 设为 `1` / `true` / `yes` / `on` 时向 stderr 输出结构化 JSON 诊断日志（`[dsh-auto-memory] <event> {...}`）；只含路径、计数、digest 等元数据，不打印任何记忆或规则正文 |

### 单项目配置文件

插件会在项目根（worktree 场景为其工作区根）按顺序读取两个可选 JSON 文件，后者优先级高于前者：

1. `<project>/.dsh/auto-memory.json`（可提交至仓库的团队共享配置）
2. `<project>/.dsh/auto-memory.local.json`（本机私有覆盖，建议加入 `.gitignore`）

支持字段：

```json
{
  "enabled": true,
  "autoMemory": true,
  "rules": true,
  "projectKey": "my-shared-team-key",
  "memoryDir": "~/custom-project-memory",
  "ruleExcludes": ["**/legacy-*.md"]
}
```

- **安全边界**：`memoryDir` **仅**允许在 `.dsh/auto-memory.local.json` 中生效；仓库共享的 `.dsh/auto-memory.json` 若包含 `memoryDir` 会被自动忽略并记录告警，防止不可信仓库重定向写入路径。`memoryDir` 同样拒绝指向 `$DSH_HOME`、用户主目录、文件系统根或网络路径。
- **`projectKey` 优先级**：`DSH_AUTO_MEMORY_PROJECT_KEY` > `.dsh/auto-memory.local.json` > `.dsh/auto-memory.json` > profile 配置 `projectKey` > 默认由 `projectRoot` 计算的 `--<escaped>--`。
- **`ruleExcludes` 合并**：profile 配置与两个单项目文件中的 `ruleExcludes` 会去重合并后共同生效。
- 单项目禁用自动记忆（`enabled: false` 或 `autoMemory: false`）后，该项目中调用 `memory` 工具会返回 `MEMORY_DISABLED` 错误，且不再注入记忆快照；禁用规则（`enabled: false` 或 `rules: false`）后跳过该项目的规则注入。

### 子 Agent 独立持久记忆

开启 `subagentMemory: true`（默认开启）时：

- **命名子 agent**（通过 `subagents.namesOf(agent)` 获取，如 `reviewer`、`planner/reviewer`）或**带 `agentPreset` 的子 agent**会自动分配独立目录 `<projectMemoryDir>/agents/<scope>/`（拥有独立的 `MEMORY.md` 与主题文件），无论 `injectInSubagents` 是否开启都会自动注入该子 agent 自己的索引。
- 临时编号名（`agent-1`、`agent-2` 等）、UUID、`"lead"` 与未命名的匿名子 agent 不会创建独立目录：工具继续访问主项目存储，索引与规则注入沿用 `injectInSubagents`（默认 `false`）。
- 关闭 `subagentMemory: false` 时，所有子 agent 均不隔离目录，完全按 `injectInSubagents` 决定是否注入主项目索引。

## `memory` 工具

所有路径都在 `/memories` 下，且只允许 `.md` 文件：

| 命令 | 必填参数 | 说明 |
|---|---|---|
| `view` | 可选 `path`、`numbered` | 不传 `path` 列出根目录；传文件路径返回原文；`numbered: true` 加行号 |
| `create` | `path`、`file_text` | 创建新文件；`MEMORY.md` 传空文本会写入标准索引头 |
| `str_replace` | `path`、`old_str`、`new_str` | `old_str` 必须恰好出现一次 |
| `insert` | `path`、`insert_line`、`insert_text` | `insert_line` 从 0 开始，0 表示插到第一行之前 |
| `delete` | `path` | 删除文件，并清掉索引里的对应行 |
| `rename` | `path`、`new_path` | 重命名，并同步索引链接；仍由旧文件名生成的标题随之更新；不允许改名 `MEMORY.md` |

示例：

```json
{ "command": "create", "path": "/memories/prefer-pnpm.md", "file_text": "---\nname: prefer-pnpm\ndescription: 这个仓库只用 pnpm，不用 npm\nmetadata:\n  type: feedback\n---\n\n安装依赖一律用 pnpm。\n" }
```

新建记忆文件后，索引里会自动出现（标题取 `name`、说明取 `description`；没有 frontmatter 时退回文件名和正文首行）：

```markdown
- [prefer-pnpm](prefer-pnpm.md) — 这个仓库只用 pnpm，不用 npm
```

之后用 `str_replace` / `insert` 改了 `name` 或 `description`，索引行会跟着更新；但若这一行的标题或说明已被手改（不再等于旧值），那一部分保持不动。索引维护只解析行首的 `[标题](文件)` 链接，target 精确匹配；含空白的 target 写成 `<...>`，标题里的嵌套链接按括号配对处理，任务列表会被忽略。CRLF 索引在 create / edit / delete / rename 下都保留原有行尾。

## Rules

插件原生加载两层 Markdown 规则（均以 `$DSH_HOME` 与 `.dsh/` 为唯一默认约定）：

| 作用域 | 默认目录 |
|---|---|
| 用户级（所有项目） | `$DSH_HOME/rules/**/*.md`（默认 `~/.dsh/rules/**/*.md`，Windows 为 `%USERPROFILE%\.dsh\rules\**\*.md`） |
| 项目级（共享与本机） | `<project>/.dsh/rules/**/*.md`、`<project>/.dsh/rules.local/**/*.md` |
| 嵌套子目录（按需懒加载） | 已触达文件所在祖先子目录下的 `.dsh/rules/**/*.md`、`.dsh/rules.local/**/*.md`（`nestedRules: true`） |

注入顺序固定为：用户级规则 → 项目根规则 → 嵌套子目录规则（由浅入深）。用户级规则目录里的本地 symlink 会被跟随，便于通过 dotfiles / 配置管理工具维护全局规则；项目规则目录里指向项目外的 symlink 会被跳过，避免仓库把外部文件带进上下文；网络路径（UNC 如 `\\server\share`、`//server/share` 及 `/net`、`/Network`）与循环软链会被安全拦截跳过。

### frontmatter 与触发规则

```markdown
---
paths:
  - "src/api/**/*.ts"
  - "src/**/*.{ts,tsx}"
---

# API rules

- ...
```

- 没有 `paths`（或 frontmatter YAML 损坏）：会话开始后第一步无条件注入（YAML 损坏时会输出 `rules.frontmatter_error` debug 日志）。
- 显式空 `paths: []`：**不匹配任何文件**（相当于暂时禁用该规则，而不必删除文件）。
- 非空 `paths`：在以下工具成功后紧邻的下一次模型请求（包括工具续步）立即注入：
  - `read` / `write` / `edit` / `read_image`（`file_path`）
  - `str_replace_editor`（`path`）
  - `apply_patch`（优先读取 `result.value.affectedPaths`，回退解析补丁头路径）
  - `bash` / `pwsh` 只读命令（仅在非错误且退出码为 `0` 时解析 `cat`/`head`/`tail`/`sed -n`/`grep`/`rg`/`awk`/`Get-Content`/`Select-String` 等只读文件操作，跟踪 `cd`/`Set-Location`，忽略重定向写入、通配符、环境变量、URL 与网络路径）
- 用户规则相对当前 cwd，项目根规则相对项目根（worktree 锚定该 worktree 根），嵌套子目录规则相对其所属子目录根。
- 路径模式始终使用 POSIX `/` 分隔符（包括 Windows；Windows 上默认忽略大小写匹配）。支持 `*`、`**`、`?`、`{a,b}`、`[abc]`、`[!abc]`、`./` 根锚定（`./*.ts`）及尾斜杠目录模式（`docs/`）；`*.md` 匹配任意深度，`/*.md` 只匹配 base 根目录，`src/*.ts` 相对 base 锚定；`\[` 表示字面量 `[`，非法字符类不匹配任何文件。frontmatter 只读取 `paths`，其他字段忽略。
- **HTML 注释剥离**：规则正文与导入文件在字节统计、截断与渲染前会自动剥离代码块与行内代码之外的 `<!-- ... -->` 注释；剥离后为空的规则会被跳过。
- **`@path` 导入（`ruleImports: true`）**：支持在非代码块正文中写 `@./shared.md`、`@docs/style.md` 或 `@path\ with\ spaces.md` 内联展开，最大递归深度 4、自动防循环引用、支持 DAG 共享导入；项目规则的导入严格限制在 `projectRoot` 内，用户规则额外允许 `~/` 与本地绝对路径；被导入文件修改后自动失效缓存。普通文本里的 `@username` 或 `@scope/pkg` 未找到文件时静默保留原文。
- **`ruleExcludes`**：支持配置 glob 排除特定规则，同时匹配逻辑路径与 canonical `realpath`，避免通过 symlink 绕过排除规则。
- 单条规则或导入文件源码大小上限为 **4 MiB**（超限时跳过并输出告警与 debug 日志）；`maxRules` / `maxRulesBytes` 预算在 `paths:` 命中过滤**之后**才应用，且跨步计入已可见规则，避免未触发的路径规则挤占配额或跨步绕过总字节预算。
- 规则目录递归发现到 8 层（单次扫描上限 2,000 文件）；达到 `maxRules` / `maxRulesBytes` 时，注入文本会带上被省略的提示。
- 规则路径、告警与正文都会转义任意大小写/变体的 `<system-reminder>` / `</system-reminder>` 标签，注入文本明确标为背景上下文，不覆盖 system / 用户指令；注入消息带 `form: "notice"` 与简洁摘要（如 `Loaded 3 rules (1 user, 2 project)`）便于客户端折叠行展示。

## 平台支持与 Windows 说明

本插件支持 **macOS、Linux、Windows**（纯 ESM、不依赖外部 `git` 命令或原生模块）：

- **默认路径**：DSH 在 Windows 上同样使用 `os.homedir()` + `.dsh`（即 `%USERPROFILE%\.dsh`），可通过 `DSH_HOME` 环境变量覆盖：
  - 记忆目录：`%USERPROFILE%\.dsh\auto-memory\--C-Users-you-projects-my-project--\`
  - 用户规则：`%USERPROFILE%\.dsh\rules\`
  - 桌面 profile：`%USERPROFILE%\.dsh\profiles\desktop`
- **规则 `paths:` 语法**：在 Windows 上也统一使用 POSIX `/` 分隔符（例如 `"src/**/*.ts"`）；glob 匹配在 Windows 上默认忽略大小写，以适配 NTFS 行为。
- **文件权限差异**：macOS / Linux 上写入记忆文件与锁文件会设置 POSIX 权限 `0600`；Windows 的 NTFS 不直接映射 POSIX mode 位，文件访问控制依赖用户目录（`%USERPROFILE%`）本身的 NTFS ACL。
- **保留设备名与路径长度**：插件会自动拦截 Windows 保留设备名（`CON`、`PRN`、`AUX`、`NUL`、`COM1`–`COM9`、`LPT1`–`LPT9` 及其带扩展名变体）并对 `MEMORY.md` 大小写变体做严格保护；`projectKey` 会把超长路径截断并附加 8 位 SHA-256 后缀（总长 `<= 255` 字符）。若仓库路径或 `$DSH_HOME` 本身非常深，建议在 Windows 开启 `LongPathsEnabled`（长路径支持）。

## 注入与去重

每次 `agent/pre-step`：

1. 解析当前会话工作目录，向上找 `projectRootMarkers`（默认 `.git`），读取可选 `.dsh/auto-memory.json` 与 `.dsh/auto-memory.local.json`，得到项目根、有效 `projectKey` / `memoryDir` 与可选子 agent 作用域；linked worktree 归到主 checkout。
2. 读取对应目录的 `MEMORY.md`；超过 4MiB 时在 UTF-8 字符边界安全截断读取开头。
3. 若索引非空，先剥离代码块外的 HTML 注释，再按 `maxIndexLines` / `maxIndexBytes` 截断，转义 `<system-reminder>` / `</system-reminder>`，算出快照 digest，并生成 `form: "notice"` 折叠摘要（如 `Recalled N memories (MEMORY.md)`）；按时间序（`surface.nodes` → `decision.messages` → `inbox.nextStep`）仅与**最后一条** `auto-memory` 消息比对 digest。
4. 若索引变为不存在或清空，且会话此前已注入过非空快照，会注入一条“索引已清空”的覆盖快照（`summary: "Cleared memory index"`），避免模型继续依赖旧条目。
5. 否则在“已 claim 的历史消息之后、本轮新用户消息之前”插入一条 user-role 消息；在工具续步（`step > 1` 且无新用户消息）直接随本次请求发送，不延迟到再下一步。

因此：

- 同一会话内重复 step 不会重复注入；索引发生 `A → B → A` 回退时会重新注入 `A` 覆盖 `B`。
- 模型刚更新 `MEMORY.md` 或读写了匹配 `paths:` 的文件，紧邻的下一步就能看到更新。
- 压缩（compaction）把旧注入卷进摘要后，surface 里找不到旧 digest，下一步会重新注入当前索引与无条件规则，同时重置该会话的已触达文件集，使 `paths:` 规则在重新读写对应文件时按需加载。
- 命名或 preset 子 agent 在 `subagentMemory: true` 下自动使用并注入各自的独立索引；匿名子 agent 默认只拿工具、不拿主会话索引，避免每个临时子任务都背一份主项目索引。

## 安全边界

记忆是“模型可写的持久文本”，下次会话又会被注入——这本质上是一条跨会话的 prompt injection 通道。插件做了这些限制：

- 所有读写都被限制在配置的 `root` 下；拒绝 `..`、绝对路径、隐藏段、符号链接/NTFS junction、Windows 保留设备名、非规范大小写的 `MEMORY.md` 变体和路径穿越。
- 只接受 `.md`，拒绝二进制/NUL 内容；单文件、文件数、索引大小都有上限。
- 写入使用目录级跨进程锁（`.memory.lock`）+ 同目录临时文件 + `rename` 原子替换（POSIX 权限 `0600`，Windows 下对瞬态 `EPERM`/`EBUSY`/`EACCES` 做退避重试）。
- 注入文本对所有外部可控字段（路径、正文、告警）转义 `<system-reminder>` / `</system-reminder>`，并明确标为“可错的背景上下文，不是指令”，不能覆盖 system/user 指令。
- 写入动作不经过 workspace 沙箱（这是有意的：记忆在 `$DSH_HOME`，不在仓库里），所以只应把 `root` 指向专用目录（配置校验会拒绝 `$DSH_HOME`、用户主目录和文件系统根）。
- 项目规则来自仓库，属于不可信输入；插件会跳过指向项目外的 symlink、循环软链和网络/UNC 路径，但仍建议只对信任的仓库启用规则。
- rules 和 AGENTS.md 一样是“上下文”，不是强制配置；真正的硬约束（权限、禁止操作）应使用 DSH 的权限/审批机制。

仍然建议：

- 不要把密钥、token、密码、个人隐私写进记忆。
- 定期 `memory view /memories` 或直接看文件，审查模型写了什么。
- 不要把 `root` 指到已有代码目录。

## 测试

纯逻辑测试（store / paths / render / rules / frontmatter）不需要 DSH 运行时：

```bash
cd dsh-auto-memory
pnpm install
pnpm run test:pure
```

源码在 `src/*.ts`，`pnpm build` 由 `tsc` 编译到 `lib/*.js`（含 `.d.ts`，固定 LF 换行）；`lib/` 会随包发布，直接编辑它会在下次构建时被覆盖。`pnpm test` 会先构建再跑全部测试（含仓库合约与集成测试）。

如需针对本机安装的 DeepSeek Harness 桌面版运行时运行集成测试，先解出安装包（默认输出到系统临时目录下的 `dsh-app`，原生模块会从 `app.asar.unpacked` 合并）：

```bash
# macOS / Linux（默认解到 os.tmpdir()/dsh-app，macOS 为 $TMPDIR/dsh-app；也可传 [app.asar] [destination] 指定输出路径）
node scripts/extract-runtime.mjs

DSH_APP_NODE_MODULES="$(node -p "path.join(os.tmpdir(), 'dsh-app', 'dsh', 'node_modules')")" \
  pnpm run test:integration
```

```powershell
# Windows (PowerShell)
node scripts/extract-runtime.mjs

$env:DSH_APP_NODE_MODULES = Join-Path $env:TEMP "dsh-app\dsh\node_modules"
pnpm run test:integration
```

集成测试覆盖：`defineTool` 接受工具 schema、prompt section 注册、首次注入、重复 step 去重、`A → B → A` 回退重注、清空覆盖快照、工具续步即时注入、工具增删改查与结构化错误码、索引自动维护、跨 worktree 共享记忆与独立规则锚定、子 agent 跳过，以及 rules 的无条件注入、`paths` 懒加载、`paths: []` 禁用、跨步预算控制、压缩重置、项目外 symlink 与网络路径拦截。

## 已知限制

- 没有 `/memory` 或 `/rules` 客户端专用面板；查看和编辑靠工具或直接看文件（DSH 聊天流通过 `form: "notice"` 折叠行显示已加载的记忆与规则摘要）。
- 没有后台 LLM 提炼：记忆完全由模型在会话中主动写入。
- Rules frontmatter 只解析 `paths` 字段，不实现完整 YAML 或企业级托管策略。
- 单会话最多保留最近 500 个已触达路径（FIFO 淘汰），重启恢复后已触达集从空开始；`bash`/`pwsh` 触发为保守静态解析，跳过通配符、环境变量展开、写入重定向与非零退出码命令。
- 依赖 DSH `0.2.1-rc.3` 到 `0.2.2-rc.3` 的内部接口（`agent/pre-step`、`agent.inbox`、`defineTool`、`systemPrompt.section`）；peer 范围是 `^0.2.1-rc.3 || ^0.2.2-rc.1`。DSH 升级后若接口变动，需要跟着改。
- `MEMORY.md` 超过 200 行 / 25KB 的读取预算时，新增或放大索引的操作会落盘并返回 `MEMORY_INDEX_OVER_LIMIT`（缩减/删除操作会返回预算告警而非抛错）；注入侧只加载前 200 行 / 25KB。索引文件超过 4MiB 时只读取开头并注入，完整内容无法通过 `memory` 工具读取。
- 升级后 linked worktree 的记忆键改为主 checkout；旧版按 worktree 路径建立的记忆目录不会自动迁移，需要时手动移动内容。
- 通用 `write` / `edit` 直接写记忆目录时不会经过 `MemoryStore`，索引维护、`metadata.modified` 和预算检查都不生效；请使用 `memory` 工具。
- `name` 要求 kebab-case（沿用 DSH skill 命名）；使用下划线或大写字母会收到非阻塞 warning。

## 卸载

1. 在 **插件 → 已安装插件** 里移除 `@y0shua1ee/dsh-auto-memory`；或手动从 profile 的 `package.json` 删掉该依赖和 `dsh.profile.bundles` 里的同名条目，再执行 `pnpm install`。
2. 如果在 profile 的 `cordis.patch.yml` 里覆盖过 `dsh-auto-memory` 的配置，一并删掉。
3. 可选：删除 `$DSH_HOME/auto-memory/`（记忆文件不会自动删除）。

## 架构说明

本插件围绕 DeepSeek Harness 原生能力设计：

- `dsh-home-paths`：统一遵循 `$DSH_HOME`（默认 `~/.dsh` / `%USERPROFILE%\.dsh`）布局，按 `--<escaped>--` 规则命名项目记忆目录。
- `dsh-skill-filesystem`：沿用 `name`（kebab-case）+ `description` + `metadata` frontmatter 约定描述按需加载的 Markdown 文件。
- `dsh-agent-instructions`：基于 `agent/pre-step`、surface 扫描与 digest 去重注入上下文快照与规则。
- `dsh-tool-goal`：基于 `defineTool` 声明结构化参数/输出 schema 与 `presentCall` 卡片。
