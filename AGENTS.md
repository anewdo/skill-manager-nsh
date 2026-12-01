# Skills Manager NSH 项目规则

## 项目定位

使用 nsh 构建桌面端App--Skills Manager。核心功能包括 skills.sh 市场、显式预览、安装、GitHub URL 与本地导入、单一技能库、手动更新、向 Agent 平台部署 Skill、Preset 和设置。实施顺序与各阶段范围见 `docs/plans/2026-11-11-roadmap.md`

## 技术栈

- nsh / nsh-core `0.7.2`，TSX 原生 UI，不使用 React、Web DOM 或 Tauri API。
- Rust 2024；`src/api/` 负责 nsh 接口边界，`src/core/` 负责可测试的领域与基础设施逻辑。
- SQLite（rusqlite）、serde / serde\_json、reqwest、Git CLI、SHA-256、ZIP、tokio broadcast。
- TypeScript 通过 `nativeModule("skills-manager-nsh/native")` 调用 Rust。

## 项目结构

```text
App.tsx / App.test.tsx     # nsh UI 入口（外壳、页面保活）与测试
theme.json                 # 设计令牌：Light / Dark 两套颜色与圆角，nsh.json 的 "theme" 指向它
store/                     # index.ts（应用状态与操作跟踪）、downloads.ts（下载队列）、toasts.ts
shell/                     # 侧边栏导航与全局任务指示
lib/                       # api.ts（原生 API 封装）、types.ts（前端 DTO）、errors.ts、format.ts、operation-text.ts
i18n/                      # zh_CN.ts / en.ts 文案表与 index.ts（translate、MessageKey）
components/ui/             # 基础组件（按钮、输入、分段筛选、对话框、列表行、卡片、空状态、徽标、Toast）
components/icon.tsx        # 图标集，规范见 docs/icon-usage.md
pages/<page>/              # 技能库、市场、设置：<Page>.tsx（视图）、controller.ts（状态与动作）、model.ts（纯函数）、components/
nsh.json                   # mixed 工程配置，rust = "."
Cargo.toml                 # Rust crate 配置
src/lib.rs                 # native_module 注册；无 src/main.rs
src/api/                   # native.rs：AppNative、JsError、blocking、Callback
src/core/                  # 模型、Store、路径、队列；library/、local_import/ 按职责拆分
src/core/sources/          # common.rs：来源共用类型与下载入口；GitHub、well-known、skills.sh、预览
.nsh/types/                # nsh 自动生成的声明
docs/plans/                # 已确认的产品与实施计划；当前路线图为 2026-11-11-roadmap.md
docs/progress/             # 分模块实现状态与验证记录
docs/todo/                 # 后续工作安排
```

## nsh 开发注意事项

- Rust 的 `mod.rs` 只声明模块；共享类型、常量和函数放在 `common.rs` 或 `shared.rs`，调用方直接引用具体职责模块。
- 以本机安装的 nsh 版本为准（当前 `0.7.2`），`nsh.json` 的 `"nsh"` 声明项目要求的最低版本
- 桌面窗口使用 `WindowRef` 模型：纯 TSX 入口由 `mount` 给出隐式首窗口 `"main"`，`Window.get("main")` / `currentWindow()` 取窗口，再用 `setBounds` 调整位置与尺寸；
- 查询 nsh API 或行为时，先读 `docs/NSH-DOCS-LOOKUP.md`；优先 Context7 `/longbridge/nsh`，每项最多 4 次查询，不臆造 API 或文档地址
- 原生服务通过 `#[module]` 注册；Rust snake\_case 方法会生成 TypeScript camelCase 名称
- 修改原生接口后同步更新 `lib/api.ts` 和 `lib/types.ts`，运行 `nsh check` 并核对生成声明；`.nsh/types/` 不手工编辑
- async 原生方法映射为 Promise。只读长任务使用 `nsh_core::prelude::blocking`，写操作统一进入 FIFO `OperationQueue`。
- Git、HTTP、哈希、ZIP 和批量文件 IO 不得占用 UI 引擎线程；操作事件使用 `Callback<JsonValue>.post(...)`。
- 原生错误保留 `code`、`message`、`retryable` 和可选 `details`，前端通过字段处理，不解析错误字符串。
- UI 使用 nsh 组件和 `signal` 响应式模型，不套用 React hooks 或浏览器全局对象。
- 涉及 UI 的改动必须在 nsh debug 中实际操作黄金路径和边界情况；类型检查和模板测试不能代替功能验收。
- UI验收测试要么交由用户做, 要么在真实宿主机上跑, 否则会报错

## UI 约定

- 颜色、圆角只来自 `theme.json` 的令牌。页面和外壳不写具体色值，也不写 `text-*` 字号与颜色类：文字用 `Label` 的 `variant` / `tone`，其余用 `components/ui` 的组件；页面里的 class 只负责布局（`flex-*`、`gap-*`、宽度、内边距）。
- 新的视觉样式先加到 `components/ui`，再在页面使用。直接使用 `nsh/base` 的无样式组件只应出现在 `components/ui` 和 `shell/`。
- 页面首次打开后保持挂载（`App.tsx` 的 `PageSlot`），切页只切换显示。页面状态放在各自的 `controller.ts`，共享状态放在 `store/`。
- 长列表用 `nsh` 的 `List`（虚拟化、回收行）。行内状态放在数据或以 id 为键的集合里，不放在行内创建的 signal 中。
- 把 signal 的 `set` 作为回调传给组件时包一层箭头函数（`(v) => s.set(v)`）；直接传 `s.set` 会在调用时报 `not a live signal`。
- 对话框统一用 `Modal`，操作结果统一用 `store.notify` 的 Toast，进行中的操作统一显示在侧边栏底部的任务指示里。
- `nsh test` 的无界面运行会读写真实的 `~/.skills-manager-nsh`。常驻测试只做不改变已保存设置和技能库的操作；会安装、删除或改设置的实机验收脚本放在 `temp/`，用完删除。

## 核心业务约束

- 只使用独立的 `~/.skills-manager-nsh/`，不得读取或修改原项目的 `~/.skills-manager` 数据
- Preview 只在用户显式调用时联网；启动、打开详情和列表加载不得隐式触发预览下载
- 拒绝路径逃逸、链接、特殊文件、危险 ZIP 条目、重复路径和超限归档
- 文本内容身份统一 CRLF/LF 并忽略末尾一个换行；二进制保持字节精确，哈希候选必须再经完整文件树判同
- 技能库是单一集合，目录为扁平的 `skills/<name>/`，名称全库唯一；来源只是 Skill 的属性，没有来源的 Skill 不能更新
- 同 source lineage 走更新；同内容不同来源复用安装；同名不同内容使用数字后缀（`skill-2`、`skill-3`）
- Deployment 记录是历史意图而非所有权证明：移除或覆盖 Deploy Target 中的任何内容前，必须用 `symlink_metadata` 确认磁盘现状与记录一致
- 不得静默覆盖本地修改。目录 rename 后进入不可取消提交边界，数据库失败必须恢复文件系统状态
- 仅在真实提交后发送技能库变更事件（`library-changed`）；UI 和设置页只展示已经实现的能力

## 验证与文档

完成 Rust 或接口改动后运行：

```bash
cargo fmt --check
cargo test
cargo clippy --all-targets -- -D warnings
nsh check
nsh test
```

> 测试尽量仅运行本次改动相关部分而非全量运行

安排后续任务和核对产品范围时读 `docs/plans/2026-11-11-roadmap.md`；评估已实现与未实现边界时读 `docs/progress/` 最新文档。其它文档与路线图冲突的内容以路线图为准。每个路线图阶段完成后在 `docs/progress/` 新增一份总结。
