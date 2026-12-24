# 版本与改动记录 — Tab Switcher & Search

> 仅保留最近 5 个版本；更早见 `docs/CHANGELOG-archive.md`，完整提交记录见 `git log`。最近更新：2026-12-24。

## 当前版本：v1.1.28（修复 commands 唤出切换器后焦点留在 iframe，2026-12-24）

- 现象：焦点在子 iframe 中时，Cmd+E 经 `chrome.commands` 唤出切换器后，再按 `e` 不能移动、Enter/Escape 都没反应，切换器一直停在那里；鼠标点击卡片可以切换。
- 根因：主 frame 的 `document` capture 监听（`keydown`/`keyup`）收不到焦点仍在子 iframe 时的后续按键；v1.1.25 删除过滤输入框时顺带删掉了 `showSwitcher()` 中把焦点拉回主 frame 的副作用，而同次提交给 `search-ui.js:show()` 补了 `window.focus()` + `input.focus()`，导致两套 UI 行为不对称。
- 方案（与 `search-ui.js:show()` 对称，不改 commands/快捷键语义与隐藏路径）：
  - `content.js`：`initOverlay()` 给 `#switcher-container` 设 `tabindex='-1'`（只供程序化聚焦，不进 Tab 顺序）；`showSwitcher()` 先 `window.focus()` 拉回顶层 frame，`GET_TABS` 回调容器显示后 `container.focus()`；`styleLink` 的 `load`/`error` 回调在 `isOverlayVisible` 时补 `container.focus()`，覆盖 GET_TABS 早于样式表加载的竞态。
  - `style.css`：新增 `#switcher-container:focus { outline: none; }` 消除焦点环，不动 `.hidden` 限定作用域。
  - `check.mjs`：`makeEl` 补 `setAttribute`/`getAttribute`，`contentHarness` 补 `focusInIframe`/`windowFocusCalls`/`setIframeFocused`/`isIframeFocused`/`fireKeyWhenFocused`/`styleLink` 与 `document.activeElement`；新增 FOCUS-01~06 断言。
  - `AGENTS.md`：同步焦点恢复协议与手动验证项。
- 验证：先改断言确认红阶段 **134/140**（6 条 FOCUS 全部失败）；改码后 **140/140** 全绿，`git diff --check` 通过，4 个 JS `node --check` 通过，原 134 条断言无回归。
- 待用户手动验证：让焦点进入子 iframe（如嵌入编辑器/表单）后按 `Cmd+E`（Windows/Linux `Alt+E`）唤出切换器，确认按 `e`/方向键移动、松开修饰键或 `Enter` 切换、`Escape` 取消均正常；首次加载页面样式表尚未就绪时唤出也不丢焦点、无焦点环残留。
- 版本归档：`v1.1.23` 按"仅保留最近 5 个版本"约定移入 `docs/CHANGELOG-archive.md`。

## 历史版本：v1.1.27（空查询不足 6 条补最近历史，2026-12-24）

- 现象：搜索面板空查询时，最近搜索词与已打开 tab 合计不足 6 条时列表下方大片空白（`search.css` 列表固定 260px = 6 行 × 40px + 5 × 4px gap）。
- 方案（扩展 `GET_ALL_TABS`，不新增 action）：
  - `search-ui.js`：`MIN_INITIAL_ITEMS = 6`；`hide()` 自增 `searchRequestId` 作废旧响应；`loadInitialData()` 先读 `storage.session` 的 `recentSearchTerms` 得 `validTerms`，再发 `{action:'GET_ALL_TABS', recentCount: validTerms.length}`，单次响应原子渲染「最近词 + 全部 tab + 最近历史」，历史项不附 `bookmarkTitle`。
  - `background.js`：`MIN_INITIAL_ITEMS = 6`；新增 `getRecentHistory(tabs, needed)`，`chrome.history.search({text:'', maxResults})`（`maxResults = min(30, max(10, needed*3))`）按最近访问取历史，仅放行 http(s)，用 `normalizeUrlForMatch()` 对已开 tab 与历史项自身去重，权限被拒或 API 不可用时降级为 `[]`；`GET_ALL_TABS` 按 `recentCount` 计算缺额并一次返回 `{tabs, history}`，无 `recentCount` 时保持原行为。
  - `check.mjs`：`searchUIHarness` 支持 `history`/`holdGetAllTabs`/`holdSearch` 与可控假定时器，`backgroundHarness` 支持 `historyItems`/`historyError`/`historyCalls`；主沙箱按内容脚本与 service worker 隔离分两个 vm context；新增 INIT-01~INIT-08 断言。
  - `AGENTS.md`：同步 `GET_ALL_TABS` 协议、数据源与检查清单。
- 验证：先改断言确认红阶段 **127/134**（7 条 INIT 失败：01/02/04/05/06/07/08）；改码后 **134/134** 全绿，`git diff --check` 通过，原 126 条断言无回归。
- 待用户手动验证：清空最近搜索词、只开 1~2 个 tab 时唤出搜索面板，确认列表补满 6 条且历史项不重复已开 tab、点击历史项能切换/打开；已有 ≥6 条时不出现历史补位；关闭再快速打开搜索面板不出现旧列表闪回；未授予历史权限时仍正常显示最近词与已开 tab。
- 版本归档：`v1.1.22` 按"仅保留最近 5 个版本"约定移入 `docs/CHANGELOG-archive.md`。

## 历史版本：v1.1.26（修复缩略图交叉污染、缓存竞态并保护 MRU 前 5/固定项，2026-12-24）

- 现象：切换器 5 张卡片中只有最近激活的 2 张显示缩略图，其余 3 张回退 favicon 大图（部分失效）；快速切换或多窗口交叉时缩略图错挂到别的 tab。
- 根因：
  - `onActivated` 的 500ms 定时器不绑定 `activeInfo`，到点用 `captureVisibleTab(null)` 抓「此刻」active 且默认当前窗口，快速切换/多窗口交叉污染错挂。
  - `cacheScreenshot` 未 `await`，与 `onRemoved` 无锁读-改-写同一 `session` 键；`Object.fromEntries(Map)` 整数键在 worker 重启 `Object.entries` 时按数值升序枚举，导致写序失真与并发覆写。
  - 纯 FIFO 淘汰不保护切换器可见的 5 张卡与固定项，新截图一多就把可见卡片冲掉。
- 方案（P0/P1/P2 全做，上限 `MAX_SCREENSHOT_CACHE = 20` 保持不变）：
  - P0：`onActivated` 与 `onUpdated` 共用一条 500ms 防抖 timer（天然满足每秒 2 次上限），绑定 `activeInfo`；`captureCurrentTab(expectedTabId, windowId)` 按显式 `windowId` 查询并在 `captureVisibleTab` 前后双重校验 active，在途切换直接丢弃，受限页仅记日志不重试。
  - P1：`session` 改为 v2 有序信封 `{v:2, order, entries}`，`order` 显式保序、兼容并首次写回升级旧扁平格式；`withScreenshotQueue` 串行化写入与 `onRemoved` 清理，`restoreFromSessionInPlace()` 在任何写操作前幂等恢复全量写序；`removedTabIds` 防在途 capture 复活已删 tab。
  - P2：`getProtectedTabIds()` 计算切换器前 5（当前窗口 favorites 优先 + MRU）+ 跨窗口固定项，2 秒缓存并在各 tabs/favorites 事件置脏；`trimScreenshotCacheInPlace()` 淘汰时优先保护这些 tab，保护数超过 20 时仍严格受上限约束。
  - `check.mjs`：`backgroundHarness` 补 `onActivated`、`captureVisibleTab` 记录/钩子、可控假时钟与 `tick()`、`fireActivated()`、query 过滤、深拷贝 `cloneSession`、`restartWorker()` 与白盒导出；新增 CAP-01~CAP-12 断言。
- 验证：先改断言确认红阶段 **118/126**（8 条 CAP 失败：01/02/03/05/06/07/09/10）；改码后 **126/126** 全绿，`git diff --check` 通过，`withPinned()` 与 PIN-01~PIN-14 一字未动。
- 待用户手动验证：快速连续切换多个标签页、跨窗口切换后唤出切换器，确认前 5 张卡片缩略图与当前可见页面一一对应且不串图；关闭 tab 后不残留缩略图；打开切换器前让 20 条以上截图填满缓存，确认当前可见 5 张与固定项仍显示缩略图；`chrome://` 等受限页回退 favicon 不报错。
- 版本归档：`v1.1.21` 按"仅保留最近 5 个版本"约定移入 `docs/CHANGELOG-archive.md`。

## 历史版本：v1.1.25（移除搜索遮罩与切换器过滤框，修复任意焦点 ESC 关闭，2026-12-23）

- 现象：搜索面板弹起时整页灰色遮罩挡住页面内容；焦点不在 `#search-input` 时按 Escape 关不掉搜索面板；切换器多了过滤输入框，与「按住唤出、方向键选择、松开即切」的简洁交互相冲突。
- 根因：
  - 搜索面板关闭有两条路径（input 级 Escape 与 `#search-backdrop` 点击遮罩）；焦点移出输入框后两条路径都收不到事件。
  - 切换器在 v1.1.22 引入 `allTabs` / `filterQuery` / `#switcher-filter` / `applyFilter()`，Escape 与 keyup 都需按过滤态分支。
  - `showSwitcher()` 的异步 `GET_TABS` 回调缺请求号守卫，在途期间切到搜索后旧回调仍会弹出切换器叠加。
- 方案：
  - `search-ui.js` / `search.css`：移除 `#search-backdrop` DOM、点击监听与遮罩样式；删除 input 级 Escape 分支；`show()` 在 `input.focus()` 前补 `window.focus()` 与 `hide()` 对称；保留 `#search-container.hidden` 限定作用域与玻璃拟态。
  - `content.js`：`handleKeydown`（document capture）统一处理 Escape —— 切换器可见时一次关闭并 `return`，否则搜索面板可见时 `searchUI.hide()` 并 `return`，不依赖输入框焦点；`isExtensionAlive()` 入口守卫保留。
  - `content.js` / `style.css` / `_locales`：移除 `#switcher-filter`、`allTabs`、`filterQuery`、`clampSelection()`、`applyFilter()`、`.tab-empty` 空态及 `switcherFilterPlaceholder` / `switcherNoMatch` 两键；保留 `.fav-pin` 与 `TOGGLE_FAVORITE`、最近搜索词与其余 i18n 键。
  - `content.js`：新增 `switcherRequestId`，`showSwitcher()` 取号并在 `GET_TABS` 回调入口校验，`hideSwitcherOnly()` 首行自增作废在途请求。
  - `check.mjs`：`makeEl` 补焦点跟踪，`searchUIHarness` 记录 `documentListeners`；替换遮罩/过滤相关旧断言，新增任意焦点 Escape、Escape 单一入口、两 UI ESC 优先级互斥、过期 `GET_TABS` 不叠加等断言。
- 验证：先改断言确认红阶段 **105/114**（9 条失败：search.css 遮罩、遮罩 DOM、任意焦点 Escape、Escape 单一入口、ESC 优先级/互斥、过期 GET_TABS 叠加、i18n 留存键、style.css 清理、过滤框清理）；改码后 **114/114** 全绿，`git diff --check` 通过。
- 待用户手动验证：搜索面板弹起后无灰罩、点页面空白处不关闭；把焦点移到页面其它元素后按 Escape 能关闭搜索；切换器按住修饰键唤出、方向键选择、松开即切且无过滤输入框；切换器打开途中切到搜索只显示搜索面板；点击星标固定/取消固定且不误切 tab。
- 版本归档：`v1.1.20` 按"仅保留最近 5 个版本"约定移入 `docs/CHANGELOG-archive.md`。

## 历史版本：v1.1.24（修复 SPA 路由导致切换器书签名丢失，2026-12-23）

- 现象：从搜索面板点书签打开新标签页后，现代路由 SPA 在域名不变的情况下立刻改写 URL（hash 或 pathname）与页面标题；切换器显示的名称不再是书签名称，而是回退成页面标题。
- 根因：
  - C1 主因：书签项走 `SWITCH_OR_OPEN_URL` 只传 `url`，`chrome.tabs.create` 回调丢弃 `tab.id` 且未写 `TAB_BOOKMARK_KEY`；SPA 改 URL/title 后，惰性落锁时已查不到原始书签 URL，只能回退 `tab.title`。
  - C2：`getBookmarkTitleMap()` 用原始 `node.url` 建键、查找用原始 `tab.url` 精确匹配，`safeUrl` 补 `/`、hash/尾斜杠差异都会失配。
  - 加重 C3（`decorateTabsWithBookmarkTitles` 只读不写）与 C4（`getAllTabs` 先 `slice(0,5)` 再落锁）。
  - 明确否决按 origin 兜底：同域名多书签会串名；pathname 路由 SPA 唯一可靠解是显式 provenance 落锁。
- 方案：
  - `search-ui.js`：bookmark 项在 `SWITCH_OR_OPEN_URL` 中附 `bookmarkTitle: item.title.trim()`，history 项保持不变。
  - `background.js`：新增 `withPinned()` 串行读-改-写队列、`pinBookmarkTitle()` 显式落锁、`autoPinByBookmarkUrl()` 批量自动落锁；新增 `bookmarkKey()`（保留 query/hash、去尾斜杠）与 `lookupBookmarkTitle()`（精确优先、hash 退回基键、不按 origin 兜底）；`getAllTabs()` 在切片前对全部 tab 落锁、`decorateTabsWithBookmarkTitles()` 补齐落锁；新增 `chrome.tabs.onCreated` 与 `onUpdated` 自动落锁；`onRemoved` 纳入同一队列；`SWITCH_OR_OPEN_URL` 在 `sendResponse` 前落盘（命中已有 tab 时可纠正旧锁）。
  - `check.mjs`：`backgroundHarness` 升级为有状态 session + 书签树 + tabs 事件捕获 + 队列收敛 `flush()`；新增 PIN-01~PIN-14 断言（核心回归、pathname 路由、provenance 传递、onCreated/onUpdated、尾斜杠、同域名/多 hash/query 护栏、第 6 名及以后、查询侧补齐、已有锁保护、并发清理、AGENTS 存储键清单）。
  - `AGENTS.md`：同步存储键清单、三条落锁入口与已知限制。
- 验证：先补断言确认红阶段 **100/110**（10 条 PIN 失败：01/02/03/04/05/06/10/11/12/14）；改码后 **110/110** 全绿。
- 待用户手动验证：搜索面板点书签「我的工作台」打开新标签页 → SPA 跳到 `#/dashboard` 或 `/workspace/42` → 唤出切换器与搜索面板均仍显示「我的工作台」；同域名不同书签（`/`、`/settings`、`?tab=1`、多 `#`）互不串名；关闭该 tab 后重开不残留旧锁。
- 版本归档：`v1.1.19` 按"仅保留最近 5 个版本"约定移入 `docs/CHANGELOG-archive.md`。

查看更早版本（v1.1.23 及以前）见 `docs/CHANGELOG-archive.md`，完整提交记录见 `git log`。
