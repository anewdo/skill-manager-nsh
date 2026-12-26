# nsh 文档/API 查询指南（Agent 专用）

查到 nsh API 时的优先级：**官方 MCP 文档工具 → Context7 → GitHub 原文**。前一层查不到（无此页面/网络不通/未接入）再降级，不要跳级。

如果遭遇 GitHub 访问失败请尝试利用本地代理 `127.0.0.1:7897` 进行访问。

视情况选择方式1, 2进行文档查阅.

## 1. 官方 MCP 文档服务（NSH Preview）

服务器 `https://mcp.nsh.dev`，无需账号/密钥。提供两个工具：`docs`（版本化文档）和 `preview`（在对话里运行可交互预览）。**查文档只用 `docs`**。

- 未加载 / 当前会话没有该工具: 用context7

### 用法要点

参数含义以工具描述为准（`topic` / `section` / `topics` / `version`）。以下是文档之外实测得到的注意点：

- 一个任务取一次总览确认主题名即可；之后直接按 `topic` 单页、必要时用 `section` 缩到单个 `##` 小节，多个页面合并进一次 `topics`。总览约 12 KB，单组件页约 2–11 KB。
- `docs` **没有关键词全文检索**，只认目录里的主题名与小节名；写错时只返回 `No page matches "xxx"`，不给候选。先看总览或整页返回的小节标题再精确取。
- 长页（> 40 KB）不传 `section` 时默认只返回开头与目录。
- `latest` 是服务器当前版本（见 `curl -s https://mcp.nsh.dev/health`），可用版本列在同一响应里；查项目 API 时传项目 `nsh` 版本（本项目 `0.11.0`）以对齐。

## 2. 次选：Context7

MCP 不可用或页面缺失时使用。库 ID 已知，跳过 resolve，直接查：

```bash
npx -y ctx7@latest docs /longbridge/nsh "<完整英文问题，含组件/API 名>"
```

- 每个任务最多 3 次调用；query 写具体（如 "DataTable sorting pagination props"），不写单词。
- 备用 ID：`/websites/nsh_dev`、`/websites/deepwiki_longbridge_nsh`。
- 仅当怀疑 ID 失效时才执行 `npx -y ctx7@latest library nsh "<query>"`。

## 3. 兜底：GitHub 官方文档原文

1. 总索引（先查这里定位文件）：`https://nsh.dev/llms.txt`
2. 原文优先取 raw：`https://raw.githubusercontent.com/longbridge/nsh/main/website/<路径>`
3. raw 失败（DNS/网络）时改用 WebFetch 抓 `https://github.com/longbridge/nsh/blob/main/website/<路径>`。

路径规则（`website/` 下）：

| 查什么          | 路径                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------- |
| 概念/CLI/样式/布局 | `docs/<主题>.md`（cli、styling、tailwind、layout、lists、rust、project-structure）                        |
| 组件 API/Props | `elements/<组件名>.md`（kebab-case，如 `button`、`data-table`、`date-picker`、`nav-stack`、`rich-editor`） |
| 运行时模块/样式参考   | `modules/<模块>.md`（nsh、nsh-base、nsh-desktop、nsh-list、tailwind-reference、style-reference）         |

组件/模块完整清单：用 GitHub API 列目录：

```bash
curl -s "https://api.github.com/repos/longbridge/nsh/contents/website/elements" | grep '"name"'
curl -s "https://api.github.com/repos/longbridge/nsh/contents/website/modules" | grep '"name"'
```

## 4. 禁止事项

- 不猜 URL：`nsh.dev/docs/elements` 等聚合页不存在（404），组件文档只在 `elements/` 单文件路径。
- 不猜 MCP 的 topic 名或参数名，按总览清单与实际返回的小节标题调用；`preview` 只用于在对话里演示 UI，本地项目开发仍用 `nsh` CLI（`nsh check` / `nsh run` / `nsh test`），不要用它替代。
- 查不到就明说，不凭训练数据编造 nsh API（项目极新，训练数据不可靠）。
