# 版本与改动记录 — Tab Switcher & Search

> 基于 git 历史（`b4269e9` → `3e1c889`）与当前源码整理。最近更新：2026-12-17。

## 当前版本：v1.1

Manifest V3，`default_locale: en`，支持 Chrome / Edge。

### 功能清单

| 模块 | 能力 |
|---|---|
| 快速切换 | 快捷键唤出当前窗口标签页浮层，带缩略图/大 favicon + 标题栏；方向键选择，松开修饰键或 Enter 切换，Esc 取消 |
| 全能搜索 | 快捷键唤出搜索面板，聚合标签页、书签、历史记录，本地匹配；URL 去重，各源最多 5 条 |
| 联网兜底 | 无本地结果时走可配置搜索引擎，`%s` 为关键词占位符，默认 Google；输入 URL 可直接打开 |
| 键盘导航 | 两套 UI 均支持方向键 + Enter + Esc |
| 自定义 | 设置页录制两组快捷键、配置搜索引擎；`chrome.storage.sync` 同步，content 页实时响应变更 |
| 国际化 | `en` / `zh_CN` 两套文案 |
| 隐私 | 搜索在本地设备完成（联网搜索为显式主动行为） |

### 快捷键（以源码为准）

| 功能 | 默认值 | 配置键 |
|---|---|---|
| 唤出标签切换器 | `Option + \`` | `shortcut` |
| 唤出搜索面板 | `Option + D` | `searchShortcut` |

> `README.md` 已于 2026-12-17 修正为与源码一致；`options.html` 的占位文本仍是旧值（不影响运行）。

## 改动历史

| 版本 | 日期 | 提交 | 摘要 |
|---|---|---|---|
| v1.1 | 2026-01-22 | `3e1c889` | UI Polish：切换器与搜索面板玻璃拟态美化 |
| v1.0 | 2026-01-22 | `b4269e9` | Initial commit：完整功能基线 |

### v1.1 — UI Polish（`3e1c889`）

仅改样式，无逻辑变更。`search.css` +56/−31，`style.css` +26/−8。

**切换器（`style.css`）**
- 背景 `#ffffff` → `rgba(255,255,255,0.6)` + `backdrop-filter: blur(25px) saturate(180%)`，玻璃拟态。
- 阴影由黑描边改为白色内描边 + 半透明白边框；保留 24px 大圆角。
- 选中项：`#eef2ff` 实底 → `rgba(59,130,246,0.12)` 低饱和蓝；边框/光晕同步降饱和。
- 缩略图占位背景改为极淡黑透明。

**搜索面板（`search.css`）**
- 同样改为玻璃背景 + 内描边，圆角 12px → 16px。
- 输入框：`#f9fafb` → `rgba(0,0,0,0.03)`，聚焦时半透明蓝光晕。
- 选中项：`#5f9ea0` 实心白字 → 低饱和浅蓝 + 保留原文字色；选中标题加深为 `#1e40af`，URL 变 `#60a5fa`。
- 操作提示（Switch / Open / Search）默认隐藏，仅 hover 或选中时淡入。
- 列表 hover / 圆角 / 过渡动画同步柔化。

### v1.0 — Initial commit（`b4269e9`）

一次性提交全部功能骨架：MV3 manifest、后台服务、content script、搜索 UI、设置页、图标、中英本地化。此后仓库无功能提交，只有上述一次 UI 打磨。

## 已知问题与待办

| 项 | 说明 | 优先级 |
|---|---|---|
| ~~README 快捷键不符~~ | 2026-12-17 已修正为 `Option+\`` / `Option+D` | 已解决 |
| 隐私表述张力 | 书签/历史 favicon 请求 `google.com/s2/favicons`，与 README「Privacy First」冲突 | 中 |
| 截图缓存策略 | 超过 50 条直接清空而非 LRU；仅能抓可见 tab，`chrome://` 受限页跳过大图回退 favicon | 低 |
| 开发产物 | 根目录 `.history/`（Trae 快照）、`.trae/`、`tab-switcher-extension.cpgz` 打包备份未纳入版本管理 | 低 |
