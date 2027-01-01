# Icon 使用规范

## 1. 方案

图标由 `nsh-icon` 绘制：`nsh.json` 依赖 `nsh-icon`（`<Icon>` 组件）与 `nsh-icon-lucide`（Lucide 图标集），两者都是 crates.io 上的 nshm，由 `nsh add` 安装并锁在 `nsh.lock`。

通用封装在 [ui/icon.tsx](../src/components/ui/icon.tsx)，并从 `components/ui` 统一导出：`Icon` 包装 `nsh-icon` 的 `<Icon>`，`icon` prop 直接接收 `nsh-icon-lucide` 导出的图标常量，`color` 映射到 theme token 对应的 `text-*` class（默认 `muted-foreground`）。页面、外壳和业务组件统一从 `components/ui` 导入 `Icon`，不直接 import `nsh-icon`，也不自行写 `text-*` 颜色类。`ui` 内部控件从 `./icon` 导入。

`nsh-icon-lucide` 的每个导出都是独立的 SVG `data:` URI 常量，打包器只保留被 import 的图标，未使用的导出会被裁掉，不需要集中登记图标表。

图标用 `currentColor` 描边，颜色随浅色 / 深色主题 token 变化。

图标来源只允许现成图标集（`nsh-icon-lucide`，Lucide ISC License）；禁止手绘图标。唯一的例外是品牌图标：Lucide 不含品牌图标

## 2. 使用方式

```tsx
import { Trash } from "nsh-icon-lucide";
import { Icon } from "../../components/ui";

<Icon icon={Trash} color="destructive" size={14} accessibilityLabel="删除" />
```

<br />

## 3. 新增图标

1. 在 <https://lucide.dev/icons/> 查图标名称，例如 `chevron-down`。
2. 在 `nsh-icon-lucide` 的导出里找同名常量（Lucide 名转 PascalCase，如 `chevron-down` → `ChevronDown`）
3. 在使用它的文件里从 `"nsh-icon-lucide"` 导入该常量，传给 `Icon` 或 `ui` 组件的 `icon` prop

品牌图标在 `brand-icons.ts` 里以 `fill="currentColor"`、24×24（`viewBox="0 0 24 24"`）的 `data:` URI 常量导出（参考 `githubMark`），再像 Lucide 常量一样传给 `icon`。

## 4. 硬性约束

- 图标内容只能取自 `nsh-icon-lucide` 或 `brand-icons.ts` 的品牌常量，不手绘、不修改路径数据。
- 图标必须是单色（`currentColor`）；需要填充的品牌字形用 `fill="currentColor"`。多色图标不支持。
- 逻辑尺寸固定 24×24（`viewBox="0 0 24 24"`），显示尺寸由 `Icon` 的 `size` 控制，保证任意尺寸清晰。
- 页面、外壳和业务组件不写 `text-*` 颜色类，图标配色通过 `Icon` 的 `color` 指定。
