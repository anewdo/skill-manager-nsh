# 常见问题速查

开发中反复出现的问题与处理方式，按条目记录。

## nsh 组件中从 props 派生的值只计算一次

**现象**

store 或父组件的数据已经更新，但界面局部保持旧状态。例如技能库中 Skill 已部署到 Agent，列表行却不显示 Agent 图标，重命名按钮也仍可点击；删除确认框直接读取 store，能正确显示被 1 个 Agent 使用。

**原因**

nsh 组件函数只在挂载时执行一次，JSX 属性通过 getter 响应式更新。组件顶层用 `const` 计算出的派生值只在初始化时求值一次，之后 props 变化不会重新计算：

```tsx
const deployed = props.deployed.length > 0;
const shown = props.deployed.slice(0, MAX_DEPLOYED_ICONS);
```

**处理方式**

把依赖 props 的派生值写成函数，在 JSX 表达式、`If` 条件、`Each of` 和文案中调用，让读取发生在响应式求值时：

```tsx
const deployed = () => props.deployed.length > 0;
const shown = () => props.deployed.slice(0, MAX_DEPLOYED_ICONS);
const rest = () => props.deployed.length - shown().length;
```

参考 `pages/library/components/SkillItem.tsx` 的 `DeploymentIcons`、`SkillActions`，以及 `pages/agents/Agents.tsx` 的 `DeploymentRow`。

**排查要点**

- 组件顶层只保留静态配置；任何来自 props、signal 或 computed 的值，在 JSX 之外使用时都要通过函数或 `computed` 延迟求值。
- 列表行内状态随数据变化时，检查是否在组件初始化时缓存了派生结果。
