# 版本与改动记录 — Tab Switcher & Search

> 仅保留最近 5 个版本；更早见 `docs/CHANGELOG-archive.md`，完整提交记录见 `git log`。最近更新：2026-12-19。

## 当前版本：v1.1.20（起步集体检：卡片点击 / Enter 确认、UI 互斥、切换结果如实返回，2026-12-19）

- 原因：README 已承诺 Press Enter 但切换器未实现；卡片有 `cursor:pointer` 却没绑 click；切换器与搜索面板同为最高层级会叠加；`SWITCH_TAB` 在无效 tabId 上仍报成功；manifest 版本长期停留在 `1.1`。
- 方案：
  - UX-01 `content.js` `renderTabs()`：每张 `.tab-item` 绑定 click，复用 `selectedIndex` / `tabsList` 调 `hideSwitcherAndSwitch()`；无选中项时安全 no-op。
  - UX-02 `content.js` `handleKeydown()`：浮层可见时 Enter → `preventDefault()` + `hideSwitcherAndSwitch()`；与搜索面板各自的 Enter 互不干扰（两者已互斥）。
  - UX-04 `content.js`：新增 `hideSearchUI()`；`showSwitcher()` 先收起搜索面板，`toggleSearchUI()`（keydown 与 `TOGGLE_SEARCH` 共用入口）先收起切换器；120ms 去重守卫保持不变。
  - FUNC-05 `content.js`：GET_TABS 回调查 `chrome.runtime.lastError`，空数组不弹浮层；SWITCH_TAB 消费返回，失败仅 `console.warn`。`background.js`：`activateTab(tabId, cb)` 改用 `tabs.update` 回调 + `lastError` 回传真实结果（cb 可选，保持 `SWITCH_OR_OPEN_URL` 兼容），`SWITCH_TAB` 据此返回 `{success}`。
  - FUNC-01：`manifest.json` 版本对齐本条；`AGENTS.md` 断言数量改为动态描述、消息协议表更新；`check.mjs` 的 DOM stub 记录事件 handler，新增 14 条起步集行为断言。
- 验证：`node check.mjs` 42/42 通过（新增 UX-01/02/04、FUNC-05/01 共 14 条断言；先补断言后改码，改动前 10 条失败、4 条预先通过）。
- 待用户手动验证：点击卡片切换、浮层显示时按 Enter 切换、切换器/搜索面板互相唤起时不叠加、无效 tab 切换不再误报成功。
- 版本归档：`v1.1.15` 按"仅保留最近 5 个版本"约定移入 `docs/CHANGELOG-archive.md`。

## 历史版本：v1.1.19（快捷键平台自适应：Windows 用 Alt+E/Alt+D，2026-12-19）

- 原因：默认快捷键硬编码为 `metaKey`（Command）；Windows 上 metaKey 是 Win 键，`Win+E` 被资源管理器占用且网页收不到，切换器完全不可用。
- 方案：
  - `content.js` / `options.js` 新增 `IS_MAC`（`navigator.platform`/`userAgent` 判断）：macOS 默认 `Command+E`/`Command+D`，Windows/Linux 默认 `Alt+E`/`Alt+D`。
  - `LEGACY_*_SHORTCUTS` 扩为数组，纳入旧 Command 默认值 → 保存过旧默认的用户自动迁移到平台默认；用户自定义值不受影响。
  - `options.js` `formatShortcut()` 按平台显示修饰键名（macOS: Command/Option，其他: Win/Alt）；`options.html` 提示文案去硬编码 Command。
  - `manifest.json` 未改：`commands.open-search` 的 suggested_key 本就是 Windows=Alt+D / mac=Command+D。
- 验证：`node check.mjs` 28/28 通过（新增 Windows/macOS 平台默认值、legacy 迁移、自定义值不误判断言）。
- 待用户手动验证：Windows 浏览器加载扩展后 `Alt+E` 唤出切换器、`Alt+D` 唤出搜索面板（搜索另可在 `chrome://extensions/shortcuts` 确认 `Open the search panel` 绑定）。

## 历史版本：v1.1.18（搜索框所有已打开标签页优先显示书签名称，2026-12-19）

- 原因：v1.1.17 只用锁定书签名（`TAB_BOOKMARK_KEY`），未被切换器锁定过的 tab 即便 URL 命中书签仍显示页面标题。
- 方案：
  - `background.js` 新增 `decorateTabsWithBookmarkTitles()`：书签名优先级 = 锁定值（URL 变化也保持）> 当前 URL 命中书签映射 > 页面标题。
  - `SEARCH` 与 `GET_ALL_TABS` 两处都调用该 helper：搜索结果与空查询初始列表都优先显示书签名。
- 验证：4 个 JS `node --check` 通过；优先级冒烟通过（未锁定用实时映射、锁定用锁定名、无书签回退，两路均可搜到）。

## 历史版本：v1.1.17（已打开标签页按锁定书签名匹配与显示，2026-12-19）

- 原因：切换器对命中书签的标签页显示锁定的书签名，但搜索框的 `SEARCH` 只按 `tab.title`/`tab.url` 匹配，用书签名搜不到已打开的标签页，且搜到后显示页面标题，心智割裂。
- 方案：
  - `background.js`：`SEARCH` 的 `Promise.all` 加入 `getPinnedBookmarkTitles()`，tab 匹配条件增加"锁定书签名命中"，返回时给 tab 附带 `bookmarkTitle`。
  - `search-ui.js`：tab 结果标题（搜索结果与初始列表两处）改为 `tab.bookmarkTitle || tab.title`，与切换器一致。
- 验证：4 个 JS `node --check` 通过；匹配冒烟 5/5（书签名"电子书"命中页面标题不相干的已打开 tab）。

## 历史版本：v1.1.16（书签结果命中已打开标签页时直接切换，2026-12-19）

- 现象：搜索到书签时，即使对应标签页已打开仍会新建标签页。
- 方案：
  - `background.js` 新增 `SWITCH_OR_OPEN_URL` 消息：按规范化 URL 在 `chrome.tabs.query({})` 中找匹配，命中则 `activateTab()` 切换（跨窗口聚焦），否则 `tabs.create()` 新建。
  - 新增 `normalizeUrlForMatch()`：去 hash、去路径末尾斜杠（根路径除外）、协议/host 小写；不清理 query（避免误切）。新增 `activateTab()` 抽出原 `SWITCH_TAB` 的跨窗口聚焦逻辑复用。
  - `search-ui.js`：`executeAction` 中 bookmark 类型改走 `SWITCH_OR_OPEN_URL`（url/history 保持 `window.open` 原行为）。
  - background 侧再守一层协议校验（仅 http/https）。
- 验证：4 个 JS `node --check` 通过；URL 规范化冒烟 6/6（hash/尾斜杠/大小写归一，query 不同不误切）。

查看更早版本（v1.1.15 及以前）见 `docs/CHANGELOG-archive.md`，完整提交记录见 `git log`。
