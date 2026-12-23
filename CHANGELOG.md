# 版本与改动记录 — Tab Switcher & Search

> 仅保留最近 5 个版本；更早见 `docs/CHANGELOG-archive.md`，完整提交记录见 `git log`。最近更新：2026-12-23。

## 当前版本：v1.1.25（移除搜索遮罩与切换器过滤框，修复任意焦点 ESC 关闭，2026-12-23）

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

## 历史版本：v1.1.23（切换器补 commands 通道，修复焦点离开主 frame 后无法唤出，2026-12-21）

- 现象：切换器切完 tab 后，页面空白处点一下鼠标，切换器无法唤出；搜索框仍能唤出；搜索框开一次再取消后切换器恢复正常。
- 根因：切换器只有 content script 的 `keydown` 单通道，焦点进入 iframe/非主 frame 后主 frame 收不到按键；搜索框有 `keydown` + `chrome.commands` 双通道，浏览器级 commands 不受 frame 限制，且其 `input.focus()` 把焦点拉回主 frame，故开关一次后切换器恢复。
- 方案：
  - `manifest.json`：新增 `commands.switch-tabs`（mac `Command+E` / 其他 `Alt+E`）。
  - `background.js`：`onCommand` 同时分发 `switch-tabs` → `TOGGLE_SWITCHER` 与 `open-search` → `TOGGLE_SEARCH`。
  - `content.js`：新增 `tryToggleSwitcher()` 与 `SWITCH_TOGGLE_DEDUPE_MS = 120`；keydown 与 TOGGLE_SWITCHER 两条入口共用去重。command 是瞬时事件无 keyup 配对，只负责唤出，切换仍走方向键/Enter/点击卡片。
  - `check.mjs`：先补 3 条断言（红阶段 93/96），改码后 96/96；顺带修正 DOM stub 中 `className` 与 `classList` 双向同步。
- 待用户手动验证：在 `chrome://extensions/shortcuts` 把 **Show the tab switcher** 绑为 `⌘E`（若被保留无法绑则换 `⌥E`）→ 切完 tab 点空白处 → `⌘E` 应能唤出；按住修饰键连按主键仍只移动一项不重复唤出。
- 版本归档：`v1.1.18` 按"仅保留最近 5 个版本"约定移入 `docs/CHANGELOG-archive.md`。

## 历史版本：v1.1.22（批次 B：固定常用 tab + 切换器过滤 + 最近搜索词 + 冲突检测，2026-12-19）

- 原因：切换器只能按 MRU 展示，常用标签页位置不稳；5 个 tab 里找目标只能靠方向键；搜索记录无法复用上次搜索词；设置页两组快捷键可录成同一组合导致互抢。
- 方案：
  - NEW-03 固定常用 tab：`chrome.storage.sync` 新增 `favoriteTabUrls`（规范化 URL，去重、上限 10、最近固定排前）；`background.js` 新增 `getFavoriteUrls()`（对 sync 异常/无返回防御回 `[]`）与 `TOGGLE_FAVORITE` 消息；`getAllTabs()` 固定项在前、组内保持 MRU，总数仍 ≤ 5，返回对象新增 `favorite` 标记；`content.js` 卡片加星标 `.fav-pin`（点击 `stopPropagation()`，不误切 tab）。按 URL 语义存储，关闭 tab 不清理；只能固定切换器里的 tab。
  - NEW-02 切换器过滤：`content.js` 新增 `allTabs` / `filterQuery`，`tabsList` 仍是当前渲染子集；`initOverlay()` 插入 `#switcher-filter`，`applyFilter()` 按标题（书签名优先）或 URL 同步过滤，`clampSelection()` 防越界；`keyup` 在过滤态抑制松开修饰键切换；`Escape` 先清过滤再关闭；空结果显示 `.tab-empty`。
  - NEW-04 最近搜索词：`chrome.storage.session` 新增 `recentSearchTerms`（最新在前、忽略大小写去重、上限 10）；`saveRecentSearch()` 仅在真正提交网页搜索时写入；`loadInitialData()` 并行取 `GET_ALL_TABS` 与最近词，`recent-term` 项排在 tab 前；点击回填输入并重搜、提前 `return` 不关面板。
  - NEW-01 录制冲突检测：`options.js` 录制时用 `Shared.shortcutsEqual()` 与另一组比较，冲突显示 `shortcutConflict` 并保留录制态；保存前再守一层，冲突走 `showStatus(..., true)` 不写 sync。
  - i18n 新增 5 键：`favoriteToggle` / `switcherFilterPlaceholder` / `switcherNoMatch` / `searchAgain` / `shortcutConflict`（en/zh_CN 双写）。
- 验证：`node check.mjs` **93/93** 通过（新增 16 条断言，覆盖固定排序与标记、TOGGLE_FAVORITE 增删归一化、sync 无返回防御、星标阻止冒泡、过滤同步 DOM/Enter/空结果/Escape/keyup 抑制、最近词去重上限/顺序/回填不关面板、录制与保存冲突；先补断言后改码，补断言阶段 77/93）。
- 待用户手动验证：切换器点星标固定/取消且不误切、固定项排最前、关闭再开仍固定；输入过滤词后方向键/Enter/点击切到过滤后的正确 tab、松手不误切；搜索面板空查询显示最近词、点击回填重搜不关面板；设置页录制冲突提示与保存拦截；中英文新文案显示。
- 版本归档：`v1.1.17` 按"仅保留最近 5 个版本"约定移入 `docs/CHANGELOG-archive.md`。

## 历史版本：v1.1.21（批次 A：共享脚本抽取 + 8 项体验/健壮性修复，2026-12-19）

- 原因：`IS_MAC` / `DEFAULT_*` / `LEGACY_*` / 校验函数与默认图标在 `content.js`、`options.js`、`search-ui.js` 中重复；设置页仍有硬编码中文提示与 `%s` 纯文本；搜索引擎 URL 无校验且旧数据缺 `%s` 时搜索入口失效；`isUrl()` 未锚定结尾；历史项与书签项同 URL 行为不一致；键盘与 `chrome.commands` 双通道去重不足；搜索面板无法点击外部关闭；窗口失焦后两套 UI 残留；全局 `.hidden` 样式会误伤宿主页面。
- 方案：
  - FUNC-02/03：新增 `shared.js`，集中导出 `IS_MAC` / 默认与旧快捷键 / `DEFAULT_ICON` / `isLegacyDefault` / `isValidShortcut` / `shortcutsEqual`；`manifest.json` 与 `options.html` 均把 `shared.js` 放在第一位，三处引用改为 `Shared.*`。
  - UX-06：新增 `needModifierKey` / `shortcutTabHint` / `shortcutSearchHint` 三个 i18n 键；设置页两处 hint 走 i18n 并保留中文降级；`renderEngineHint()` 用 DOM 节点重建 `%s` 为 `span.kbd-key`，不用 `innerHTML`。
  - FUNC-06：`isValidEngineUrl()` 校验空值/ `%s` / http(s) 协议；`showStatus()` 统一成功/错误反馈（`.status.error` 红色样式、2 秒复用计时器），非法 URL 不写 sync；搜索引擎旧数据缺 `%s` 或非字符串时回退 Google 默认模板。
  - FUNC-07：`isUrl()` 重写为 trim + 空白拒绝 + `new URL` 校验带协议地址 + 裸域名正则锚定结尾，保留端口/路径/查询/大写 TLD。
  - FUNC-04：历史项与书签项合并走 `SWITCH_OR_OPEN_URL`，用户手输 `url` 项仍保持 `window.open`。
  - FUNC-08：新增 `tryToggleSearch()` 与 `SEARCH_TOGGLE_DEDUPE_MS = 120`，键盘与 `TOGGLE_SEARCH` 两条入口共用去重；tab/search 分支均加 `event.repeat` 守卫。
  - UX-03：搜索面板新增 `#search-backdrop`，点击遮罩关闭，扩展失效时走防御式守卫；`search.css` 加遮罩层级与隐藏规则（作用域限定为 `#search-backdrop.hidden, #search-container.hidden`）。
  - UX-05：窗口 `blur` / `visibilitychange` 触发 `closeUiOnFocusLoss()`，只收起两套 UI，绝不调用 `hideSwitcherAndSwitch()`。
- 验证：`node check.mjs` **77/77** 通过（新增 22 条断言，覆盖 i18n 双写/CJK 扫描、URL 校验与保存反馈、`isUrl` 13 用例、history/url 分支、双通道去重与 repeat、遮罩与失焦行为、CSS 作用域；先补断言后改码，补断言阶段 58/77）。
- 待用户手动验证：设置页中英文文案与 `%s` 胶囊样式、合法/非法引擎 URL 的保存反馈、历史项切到已打开 tab、遮罩点击关闭、窗口失焦时当前 tab 不被误切、按住快捷键不重复弹 UI、宿主页面 `.hidden` 元素不被误隐藏。
- 版本归档：`v1.1.16` 按"仅保留最近 5 个版本"约定移入 `docs/CHANGELOG-archive.md`。

查看更早版本（v1.1.20 及以前）见 `docs/CHANGELOG-archive.md`，完整提交记录见 `git log`。
