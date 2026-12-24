# CODING_STANDARDS.md — Tab Switcher & Search

Review 阶段读这份。实现阶段的导航见 `AGENTS.md`。机械性约束由 `check.mjs` 自动拦截，这里只放需要判断的规则。

## 渲染与安全

- 不可信数据（标题、URL、favicon、历史项）一律用 DOM API（`textContent` / `setAttribute` / `createElementNS`）渲染；拼进 `innerHTML` 会被 check.mjs 拒绝。
- 图片 src 走 `safeImageSrc()` 白名单（http/https、`chrome-extension://`、data:image）；跳转 URL 走 `safeUrl()` 白名单；`window.open` 带 `noopener,noreferrer`。
- content script 入口（`handleKeydown`、`keyup`、`initOverlay`、`initSearchUI`）先调 `isExtensionAlive()`；扩展重载后旧页面残留的旧脚本访问 `chrome.*` 会抛 `Extension context invalidated`，静默退出。
- `storage.sync` 读到的 `shortcut` / `searchShortcut` 必须过 `isValidShortcut()`（缺 key/code/modifiers 回退默认）；`isShortcutMatch()` 对 `event.key`/`event.code`/config 字段做字符串类型保护，不得直接 `.toLowerCase()`。
- 新增 chrome API 调用时确认 `manifest.json` 有对应 permission；`host_permissions: <all_urls>` 是 `captureVisibleTab` 的硬性要求，不可删。

## 异步与数据流

- 搜索输入有 150ms 防抖 + `searchRequestId` 丢弃过期响应；新增异步查询沿用此模式。
- IME 组合态统一用 `Shared.isComposingEvent()` 判定：组合期 `input` 不发起 `SEARCH`、input `keydown` 不 `preventDefault` 也不执行动作、`content.js:handleKeydown` 入口短路；最终查询在 `compositionend` 后以 `input.value`（不读 `e.data`）走同一 150ms 防抖，兼容 Chromium/WebKit 事件顺序，不加额外的确认后时间抑制窗。
- service worker 会休眠重启：需要跨重启存活的状态放 `chrome.storage.session`（截图缓存 `SCREENSHOT_KEY`、书签名锁定 `TAB_BOOKMARK_KEY`），不要只用内存 Map。
- 标签页相关操作集中在 `background.js`；content script 只发消息，不直接调 `chrome.tabs.*`。

## UI 与隐私

- 搜索面板 UI 全程不发第三方网络请求：书签/历史左侧 favicon 走 Chrome 内置 `chrome-extension://<id>/_favicon/`（读本地缓存，需 manifest 暴露 `_favicon/*`），右侧 `source-badge` 为内置 SVG 来源标记；不要引入 favicon 外链服务。
- 样式保持玻璃拟态：`rgba(255,255,255,0.6)` + `backdrop-filter: blur(25px) saturate(180%)` + 白色内描边；选中态用低饱和蓝 `rgba(59,130,246,0.12)`，避免实心高亮。
- 所有可见文案走 `chrome.i18n.getMessage()`，`en` 与 `zh_CN` 两个 locale 同步维护（`check.mjs` 校验键一致）。
- 不加构建工具、框架或第三方依赖，保持即载即用。

## 提交

- 提交信息用英文短句，形如 `UI Polish: ...` / `Fix ...`。
- pre-commit 会跑 `node check.mjs`；自检失败时先修，不要跳过 hook。
