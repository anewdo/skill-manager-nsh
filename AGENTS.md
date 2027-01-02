# Skills Manager NSH 项目规则

## 项目定位

使用 nsh 构建桌面端App--Skills Manager。核心功能包括 skills.sh 市场、显式预览、安装、GitHub URL 与本地导入、单一技能库、手动更新、向 Agent 平台部署 Skill、预设组合(Preset) 和设置。

## 技术栈

- nsh / nsh-core `0.12.0`
- Rust 2024；`ext/skills-manager-nsh-native/src/api/` 负责 nsh 接口边界，`ext/skills-manager-nsh-native/src/core/` 负责可测试的领域与基础设施逻辑。
- SQLite（rusqlite）、serde / serde\_json、reqwest、Git CLI、SHA-256、ZIP、tokio mpsc。

## 项目结构

```text
App.tsx                    # nsh UI 入口（外壳、页面保活）
theme.json                 # 设计令牌：Light / Dark 两套颜色与圆角，nsh.json 的 "theme" 指向它
nsh.json                   # mixed 工程配置，dependencies 指向 ext/ 下的原生 crate
assets/                    # 被 TSX 导入的图片资源
src/store/                 # index.ts（应用状态与操作跟踪）、downloads.ts（任务队列）、toasts.ts、notifications.ts
src/shell/                 # 侧边栏导航、底部状态栏与通知中心
src/lib/                   # api.ts（参数转换、摘要用途和临时任务）、types.ts（前端 DTO）、errors.ts、format.ts、operation-text.ts
src/i18n/                  # zh_CN.ts / en.ts 文案表与 index.ts（translate、MessageKey）
src/components/ui/         # shadcn 式通用 UI 层：包装 nsh/base 无样式原语与 nsh-icon（ui/icon.tsx），提供带主题令牌、variant/size/slot 的通用控件
src/components/            # 跨页面业务组件：组合 ui 组件与领域类型/store（如 agent-brand.tsx、skill-detail-modal.tsx）；品牌图标 data URI 在 brand-icons.ts
src/pages/<page>/          # 技能库、市场、设置等：<Page>.tsx（视图）、controller.ts（状态与动作）、model.ts（纯函数）、components/（本页组件）
ext/skills-manager-nsh-native/              # 应用自己的 Rust nshm crate
ext/skills-manager-nsh-native/Cargo.toml    # Rust crate 配置
ext/skills-manager-nsh-native/src/lib.rs    # native_module 注册；无 src/main.rs
ext/skills-manager-nsh-native/src/api/      # native.rs 共享运行环境与错误处理，tasks.rs 管理任务，agents.rs 负责 Agent 配置和单项部署
ext/skills-manager-nsh-native/src/core/     # 模型、Store、路径、取消令牌（tasks.rs）；library/、local_import/ 按职责拆分
ext/skills-manager-nsh-native/src/core/sources/ # common.rs：来源共用类型与下载入口；GitHub、well-known、skills.sh、预览
.nsh/types/                # nsh 自动生成的声明
```

## nsh 开发注意事项

- Rust 的 `mod.rs` 只声明模块；共享类型、常量和函数放在 `common.rs` 或 `shared.rs`，调用方直接引用具体职责模块。
- 以本机安装的 nsh 版本为准，`nsh.json` 的 `"nsh"` 声明项目要求的最低版本
- 查询 nsh API 或行为时，先读 `docs/NSH-DOCS-LOOKUP.md`
- 原生服务通过 `#[module]` 注册；Rust snake\_case 方法会生成 TypeScript camelCase 名称
- async 原生方法映射为 Promise。只读长任务使用 `nsh_core::prelude::blocking`；TSX 队列负责队列调度与写锁，原生写原语按所属任务的取消令牌执行。
- Git、HTTP、哈希、ZIP 和批量文件 IO 不得占用 UI 引擎线程；操作事件使用 `Callback<JsonValue>.post(...)`。
- 原生错误保留 `code`、`message`、`retryable` 和可选 `details`，前端通过字段处理，不解析错误字符串。
- 除非难以手工触发, 否则一般UI测试交给用户; 纯UI层改动不编写, 不运行任何测试.

## 响应式约定

- nsh 的响应式图禁止在 effect 或组件体内写 signal：会触发 `a signal was written in an effect` 警告并重跑整张图（debug 构建可见）。signal 写入只发生在事件回调或异步回调里。
- 跟随另一个 signal 的值用 `computed`；需要本地编辑、源变更后自动重算的值用 `linkedSignal`。
- 对事件或操作结果的反应写在触发点：UI 监听器里，或操作的终态回调 `onTerminal`（`store.startOperation` / `queue.start`）里，不要用 effect 轮询 `store.operation(id)`。
- 异步加载用 `resource`：source 返回 null/undefined/false 时自动跳过并取消在途加载，`mutate` 写本地值，`refetch` 重载，`error()` 读失败。
- 必须在 effect 内启动副作用并写状态时，把写入包进 `untracked(() => ...)`，effect 里只保留需要追踪的读取。

## UI 约定

### 组件分层与目录归属

- 三层职责：`nsh/base` 提供无样式行为原语（焦点、键盘导航、浮层定位、Esc 关闭、无障碍语义，类似 Radix）；`src/components/ui/` 封装这些原语并定义产品视觉语言（shadcn/ui 模式）；页面、`shell` 与业务组件组合 `ui` 控件完成领域流程。
- `src/components/ui/` 只放领域无关的通用控件（按钮、输入、选择器、Tabs、对话框、Popover、Tooltip、列表行、卡片、空状态、徽标等）。自检标准：props 由通用值、回调、文案和插槽组成，不 import `store`、页面 `controller`、领域 DTO（如 `SkillDetail`、`Agent`）或具体业务 i18n key。
- 带领域含义或组合了领域操作的组件归业务组件：只服务当前页面的放 `src/pages/<page>/components/`（如 `MarketCard`、`ProjectSelect`）；被多个页面引用的放 `src/components/`（如 `AgentBrand`、`SkillDetailModal`）。新组件默认写在所属页面 `components/`，出现第二个页面的真实引用后再提升到 `src/components/`。组件目录由抽象层级决定，引用次数只驱动业务组件跨页上移。

### `ui` 封装与 `nsh/base` 边界

- 交互控件和浮层在 `src/components/ui/` 内优先包装对应的 `nsh/base` 组件（`Button`、`Input`、`Select`、`Tabs`、`Dialog`、`Popover`、`Tooltip`、`Switch`、`Sheet` 等），保留其行为与无障碍契约，并完整覆盖 hover / active / focus-visible / selected / checked / disabled 状态和过渡动效。
- `src/components/ui/index.ts` 统一导出 `ui` 组件与公开类型；页面、`src/components/` 和 `src/shell/` 从该入口导入控件。`ui` 缺少通用原语（如 `Popover`、`Tooltip`、垂直导航 `NavList`）时，先在 `ui` 补好封装并导出，再供页面和外壳使用；纯逻辑管理器（如 `store` 中的 `ToastManager`）可直接调用 `nsh/base`。
- 需要新外观或新交互时，优先给 `ui` 组件扩展 `variant` / `size` / `tone` 或具名插槽（`children`、`trigger`、`footer` 等）；`ui` 组件的 `class` 参数只接收布局类（宽度、`flex-*`、外边距等）。多个控件共用的视觉片段（如输入框与下拉触发器的边框、背景、hover 样式）提取为 `ui` 内部共享的 class 常量。
- 颜色、圆角只来自 `theme.json` 的令牌。页面、外壳和业务组件不写具体色值，也不写 `text-*` 字号与颜色类：文字用 `Label` 的 `variant` / `tone`，其余用 `src/components/ui` 的组件；页面里的 class 只负责布局（`flex-*`、`gap-*`、宽度、内边距）。

### 页面与反馈

- 页面首次打开后保持挂载（`App.tsx` 的 `PageSlot`），切页只切换显示。页面状态放在各自的 `controller.ts`，共享状态放在 `src/store/`。
- 长列表用 `nsh` 的 `List`（虚拟化、回收行）；小规模固定内容用 `Scroll` + `Each`。
- 简短结果用 `store.toast`，需要确认的结果用 `store.notify`。底部状态栏左侧管理任务，右侧铃铛管理通知。详情与确认用 `Modal`，见[操作反馈规范](docs/reference/feedback.md)。
- `nsh test` 的无界面运行会读写真实的 `~/.skills-manager-nsh`。常驻测试只做不改变已保存设置和技能库的操作；会安装、删除或改设置的实机验收脚本放在 `temp/`，用完删除。

## 验证与文档

完成 Rust 或接口改动后记得运行fmt和clippy以及check。Rust crate 位于 `ext/skills-manager-nsh-native/`，Cargo 命令在该目录执行或传入 `--manifest-path ext/skills-manager-nsh-native/Cargo.toml`。

> 测试尽量仅运行本次改动相关部分而非全量运行
