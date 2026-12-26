# Skills Manager NSH 项目规则

## 项目定位

使用 nsh 构建桌面端App--Skills Manager。核心功能包括 skills.sh 市场、显式预览、安装、GitHub URL 与本地导入、单一技能库、手动更新、向 Agent 平台部署 Skill、预设组合(Preset) 和设置。

## 技术栈

- nsh / nsh-core `0.11.0`
- Rust 2024；`ext/skills-manager-nsh-native/src/api/` 负责 nsh 接口边界，`ext/skills-manager-nsh-native/src/core/` 负责可测试的领域与基础设施逻辑。
- SQLite（rusqlite）、serde / serde\_json、reqwest、Git CLI、SHA-256、ZIP、tokio mpsc。

## 项目结构

```text
App.tsx                    # nsh UI 入口（外壳、页面保活）
theme.json                 # 设计令牌：Light / Dark 两套颜色与圆角，nsh.json 的 "theme" 指向它
nsh.json                   # mixed 工程配置，dependencies 指向 ext/ 下的原生 crate
assets/                    # 被 TSX 导入的图片资源
src/store/                 # index.ts（应用状态与操作跟踪）、downloads.ts（下载队列）、toasts.ts
src/shell/                 # 侧边栏导航与全局任务指示
src/lib/                   # api.ts（原生 API 封装）、types.ts（前端 DTO）、errors.ts、format.ts、operation-text.ts
src/i18n/                  # zh_CN.ts / en.ts 文案表与 index.ts（translate、MessageKey）
src/components/ui/         # 基础组件（按钮、输入、分段筛选、对话框、列表行、卡片、空状态、徽标、Toast）
src/components/icon.tsx    # 图标集，规范见 docs/icon-usage.md
src/pages/<page>/          # 技能库、市场、设置：<Page>.tsx（视图）、controller.ts（状态与动作）、model.ts（纯函数）、components/
ext/skills-manager-nsh-native/              # 应用自己的 Rust nshm crate
ext/skills-manager-nsh-native/Cargo.toml    # Rust crate 配置
ext/skills-manager-nsh-native/src/lib.rs    # native_module 注册；无 src/main.rs
ext/skills-manager-nsh-native/src/api/      # native.rs：AppNative、JsError、blocking、Callback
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

- 颜色、圆角只来自 `theme.json` 的令牌。页面和外壳不写具体色值，也不写 `text-*` 字号与颜色类：文字用 `Label` 的 `variant` / `tone`，其余用 `src/components/ui` 的组件；页面里的 class 只负责布局（`flex-*`、`gap-*`、宽度、内边距）。
- 新的视觉样式先加到 `src/components/ui`，再在页面使用。直接使用 `nsh/base` 的无样式组件只应出现在 `src/components/ui` 和 `src/shell/`。
- 页面首次打开后保持挂载（`App.tsx` 的 `PageSlot`），切页只切换显示。页面状态放在各自的 `controller.ts`，共享状态放在 `src/store/`。
- 长列表用 `nsh` 的 `List`（虚拟化、回收行）。
- 对话框统一用 `Modal`，操作结果统一用 `store.notify` 的 Toast，进行中的操作统一显示在侧边栏底部的任务指示里。
- `nsh test` 的无界面运行会读写真实的 `~/.skills-manager-nsh`。常驻测试只做不改变已保存设置和技能库的操作；会安装、删除或改设置的实机验收脚本放在 `temp/`，用完删除。

## 验证与文档

完成 Rust 或接口改动后记得运行fmt和clippy以及check。Rust crate 位于 `ext/skills-manager-nsh-native/`，Cargo 命令在该目录执行或传入 `--manifest-path ext/skills-manager-nsh-native/Cargo.toml`。

> 测试尽量仅运行本次改动相关部分而非全量运行
