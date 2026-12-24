# 变更记录归档 — Tab Switcher & Search

> v1.1.24 及更早版本。当前版本见仓库根 `CHANGELOG.md`。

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

## 历史版本：v1.1.20（起步集体检：卡片点击 / Enter 确认、UI 互斥、切换结果如实返回，2026-12-19）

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
  - `search-ui.js`：`executeAction` 中 bookmark 类型改走 `SWITCH_OR_OPEN_URL`（url/history 保持 `window.open` 原行为；v1.1.21 起 history 也改为与该消息一致，仅用户手输 url 项保留 `window.open`）。
  - background 侧再守一层协议校验（仅 http/https）。
- 验证：4 个 JS `node --check` 通过；URL 规范化冒烟 6/6（hash/尾斜杠/大小写归一，query 不同不误切）。

## 历史版本：v1.1.15（书签/历史结果左侧显示站点 favicon，2026-12-19）

- 现象：书签/历史结果左侧与右侧都是来源图标（书签/历史），重复。
- 方案：左侧改用 Chrome 内置 favicon 服务 `chrome-extension://<id>/_favicon/?pageUrl=...&size=32`（读浏览器本地缓存，**不发第三方请求**）；右侧 `source-badge` 保留来源标记，职责分离。
  - `manifest.json`：`web_accessible_resources` 加 `_favicon/*`。
  - `search-ui.js`：新增 `getFaviconUrl()`（仅 http/https 返回 URL，`file:`/`about:` 返回 null 回退地球）；书签/历史结果 `favIconUrl` 改用它；`renderList` 图标逻辑移除 bookmark/history 来源图标覆盖；`safeImageSrc()` 放行 `chrome-extension://`。
- 限制：`file://` 书签无 favicon（内置服务不支持），回退地球图标；`https://` 正常。
- 验证：4 个 JS `node --check` 通过；manifest JSON 合法；favicon URL 生成与白名单冒烟通过。

## 历史版本：v1.1.14（搜索面板尺寸调整，2026-12-18）

- `search.css`：宽度 600px → 780px（+30%）；`top: 20%` → `25%`（下移）；结果列表由 `max-height: 400px` 改为固定 `height: 260px`（行高 40px × 6 + 间距 4px × 5），`.search-item` 固定行高 40px + `flex-shrink: 0`，保证固定展示 6 行。
- 仅样式调整，无逻辑变更。

## 历史版本：v1.1.13（截图缓存持久化，修复 worker 休眠后缩略图丢失，2026-12-18）

- 现象：切换器缩略图一开始有，过一会儿全部变默认 favicon。
- 根因：`screenshotCache` 是纯内存 Map，MV3 service worker 空闲约 30 秒休眠重启后清空。
- 方案：截图缓存改为内存 Map + `chrome.storage.session`（`SCREENSHOT_KEY`）持久化；上限从 50 降到 20 控制 session 占用；`getAllTabs()` 读截图前先 `restoreScreenshotCache()`（worker 重启后恢复），`onRemoved` 同时清内存与 session。
- 验证：`node --check` 通过；冒烟模拟 worker 重启（内存清空 → session 恢复 2 张 → 关闭 tab 清理）。
- 已知限制：`captureVisibleTab` 只能抓当前活动 tab，非活动 tab 从一开始就没有缩略图（回退 favicon），属设计限制；本次修复的是“已有截图 worker 重启后丢失”。

## 历史版本：v1.1.12（切换器书签名锁定，URL 变化不再掉名，2026-12-18）

- 现象：切换器标签一开始显示书签名，tab 内导航到非书签 URL 后掉回页面标题。
- 方案：`background.js` 新增 `tabId → 书签名` 锁定缓存，存 `chrome.storage.session`（MV3 worker 休眠重启不丢、浏览器关闭自动清空）。`getAllTabs()` 优先取锁定值，仅当该 tab 未锁定且当前 URL 命中书签时写入一次；之后 URL 再变也保持锁定名。`chrome.tabs.onRemoved` 同时清理截图缓存与锁定项。
- 验证：`node --check` 通过；冒烟覆盖首次命中→写入、URL 两次变化→仍保持、tab 关闭→清除。
- 文件：`background.js`、`AGENTS.md`

## 历史版本：v1.1.11（修复书签/历史来源图标显示破图，2026-12-18）

- 现象：搜索结果右侧的 bookmark/history 来源图标显示为浏览器破图；左侧同类图标因有 `onerror` 回退成地球，掩盖了问题。
- 根因：`getBookmarkIcon()` 的内嵌 SVG 中 `<path>` 有**两个 `d` 属性**（非法 XML）；`getHistoryIcon()` 的路径数据含非法命令（`M13 3f3c...` 中的 `f`）。两个 base64 从旧版起就是坏的，此前未被察觉。
- 修复：用标准 Material 图标路径重写两个 base64（书签 `bookmark`、历史 `history`，统一 `#9ca3af`），右侧 `source-badge` 的 img 加 `onerror` 兜底（异常时移除 badge，不留破图）。
- 验证：`node --check` 通过；解码后两个 SVG 均为单一 `<path>` + 单一 `d` 属性，形状合法；旧坏数据已无残留。

## 历史版本：v1.1.10（搜索结果右侧来源图标 + 切换器显示书签名称，2026-12-18）

- `search-ui.js` / `search.css`：结果项右侧新增 `source-badge`，bookmark/history 项常驻显示书签/历史小图标（左侧图标保留；右侧 `Open →` 提示仍为 hover/选中才显）。
- `background.js`：新增 `getBookmarkTitleMap()`（`chrome.bookmarks.getTree()` 递归建 URL→书签名称，重复 URL 取首次）；`getAllTabs()` 并发取书签映射，为每个 tab 附加 `bookmarkTitle`。
- `content.js`：切换卡片标题改为 `tab.bookmarkTitle || tab.title`，URL 命中书签时显示书签名称。
- 说明：Vivaldi 书签文件 `~/Library/Application Support/Vivaldi/Default/Bookmarks` 为标准 Chromium JSON（`roots` 递归 `children`、`type:"url"` 带 `name`/`url`），扩展无权直读本地文件，改用 `chrome.bookmarks` API（返回字段为 `title`）。
- 验证：4 个 JS `node --check` 通过；用真实 Vivaldi 书签文件冒烟：477 个 URL 节点，roots 完整，映射命中正确。

## 历史版本：v1.1.9（修复 Vivaldi 报错：isShortcutMatch TypeError + 扩展上下文失效，2026-12-17）

- `content.js` `isShortcutMatch()`：`event.key` / `event.code` / `shortcutConfig.{key,code,modifiers}` 均先做类型保护，只有非空字符串才 `.toLowerCase()` / 比较；畸形配置/空事件返回 `false`，不再抛 `Cannot read properties of undefined (reading 'toLowerCase')`。
- `content.js` 新增 `isValidShortcut()`：`storage.sync` 的 `shortcut`/`searchShortcut`（首次读取 + `onChanged`）必须为 `{modifiers: [], key: non-empty string, code: non-empty string}`，否则回退默认；`options.js` 同步校验（防坏数据在 `formatShortcut` 崩）。
- `content.js` 新增 `isExtensionAlive()`（检查 `chrome.runtime.id`）；`handleKeydown`、`keyup`、`initOverlay`、`initSearchUI` 入口检查，扩展重载/禁用后旧页面的旧脚本不再抛 `Uncaught Error: Extension context invalidated`（原 `content.js:28` 的 `chrome.runtime.getURL`）。
- 验证：4 个 JS `node --check` 通过；冒烟覆盖 `event.key` 缺失、config 缺 `key`、config 为 undefined、空事件、正常 `Cmd+D`。

## 历史版本：v1.1.8（内置页面匹配优先级提到标签页前，2026-12-17）

- `search-ui.js` `handleSearch` 重排：`URL 直开项 → 内置页面匹配 → 标签页 → 书签 → 历史记录 → 网页搜索（仍固定最后）`。
- 其余逻辑不变（`matchInternalPages()` 去重、最多 5 条、前缀命中优先）。

## 历史版本：v1.1.7（常用内置页面加入搜索匹配，排序倒数第二、网页搜索置底，2026-12-17）

- `search-ui.js` 顶部新增 `INTERNAL_PAGES`：11 条常用内置页（扩展程序、扩展快捷键、设置、历史记录、下载内容、书签管理器、版本信息、实验性功能、密码管理、搜索引擎设置、新标签页），各带中英标题与关键词。
- 新增 `matchInternalPages()`：按标题/别名/URL 片段 `includes` 匹配，前缀命中优先，最多返回 5 条；中文界面用中文标题（`chrome.i18n.getUILanguage()` 判断 zh）。
- `handleSearch` 结果顺序改为：URL 直开项（如有）→ 标签页 → 书签 → 历史记录 → **内置页面匹配（倒数第二）** → **网页搜索（固定最后）**；原"Web 搜索插索引 1"逻辑移除。内置页结果与已出现的 `internal-url` URL 去重。
- `renderList`：`internal-url` 且标题与 URL 不同时，补显示 URL 第二行（标题即 URL 的直开项仍只显示一行）。

## 历史版本：v1.1.6（搜索框支持内置地址直开：chrome://、edge://、quark:// 等，2026-12-17）

- 限制说明：Chromium 无 API 读取/枚举浏览器内置页面与私有 scheme 映射（Quark 等分支的 `quark://` 为编译期硬编码），无法自动发现，只能支持用户输入后打开。
- `search-ui.js`：新增 `isInternalUrl()`（`scheme://` 非 http/https、`about:xxx`；排除 `javascript:/data:/file:/blob:/vbscript:/filesystem:`）；`handleSearch` 命中时生成 `internal-url` 项（优先于普通 URL 项）；`renderList` 该项只显标题、动作文案 Open。
- `search-ui.js`：`executeAction` 的 `internal-url` 走 `openInternalUrl()` → `OPEN_URL` 消息；失败时 `aliasInternalUrl()` 按 UA 猜前缀重试一次（Edg→edge、OPR→opera、Quark→quark、Vivaldi→vivaldi、YaBrowser→browser）。
- `background.js`：新增 `isOpenableInternalUrl()`（同白名单）与 `OPEN_URL` 消息处理 → `chrome.tabs.create({url})`，返回 `{success}`（`chrome.runtime.lastError` 判失败）。
- 验证：4 个 JS `node --check` 通过；`isInternalUrl` 11/11 冒烟通过；UA 别名（Edge/Quark/Chrome）结果符合预期。

## 历史版本：v1.1.5（修复首次展开搜索/切换器闪现未样式化内容，2026-12-17）

- 现象：新标签页首次按 `⌘D` 时闪出一个巨大放大镜图标，再次触发不再出现（每开新标签页复现）。
- 根因：`SearchUI` 惰性构造时才注入 `search.css` `<link>`，CSS 异步加载前 `.hidden` 规则尚未生效，内联 SVG 以默认 300×150 尺寸渲染。`content.js` 的 `initOverlay()` 对 `style.css` 有同类竞态（仅首次）。
- 修复：`search-ui.js` `init()` 与 `content.js` `initOverlay()` 给容器加内联 `display: none`，CSS `<link>` 的 `load`/`error` 事件后再置空（搜索面板加载完成且 `isVisible` 时补 `this.input.focus()`）。
- 文件：`search-ui.js`、`content.js`

## 历史版本：v1.1.4（切换器 UI 整体放大 30%，2026-12-17）

仅 `style.css` 切换器尺寸 ×1.3：卡片 144→188px，缩略图高度 90→117px，信息栏 30→39px，大 favicon 32→42px，小 favicon 14→18px，标题 12→16px；容器 padding 20→26px、圆角 24→30px，卡片圆角 12→16px，列表 gap 12→16px。搜索面板未动。

## 历史版本：v1.1.3（macOS Cmd+D 走 commands 通道 + 切换器 MRU 前 5，2026-12-17）

| 项 | 内容 |
|---|---|
| 修复 | 实测 macOS 上 `Command + D` 仍触发 Chrome 书签。原因是 macOS 的 `Cmd+D` 是 Cocoa 菜单级快捷键（Bookmark This Tab…），先于网页拿到按键，content script 的 `keydown + preventDefault` 拦不住（v1.1.2 判断错误）。 |
| 方案 | `manifest.json` 增加 `commands.open-search`（mac 建议键 `Command+D`，default `Alt+D`）；`background.js` 的 `chrome.commands.onCommand` 给当前 tab 的 content script 发 `TOGGLE_SEARCH`；content.js 收到后 `toggleSearchUI()`。与 keydown 有 120ms 去重守卫。 |
| 用户动作 | Chrome 不允许扩展安装时自动抢占书签快捷键 → 需在 `chrome://extensions/shortcuts` 把 **Open the search panel** 手动设为 `⌘D`（一次即可）。 |
| 切换器 | `background.js` 的 `getAllTabs()` 改为按 `tab.lastAccessed`（Chrome 121+）倒序取最近 5 个（`MAX_SWITCHER_TABS = 5`）；`GET_ALL_TABS` 搜索初始列表不受影响。 |
| 文件 | `manifest.json`、`background.js`、`content.js`、`README.md`、`AGENTS.md` |

## 历史版本：v1.1.2（默认快捷键改为 Command+E / Command+D，2026-12-17）

| 功能 | 默认值 | 配置键 |
|---|---|---|
| 唤出标签切换器 | `Command + E` | `shortcut` |
| 唤出搜索面板 | `Command + D` | `searchShortcut` |

- `keydown` 监听升到 **capture 阶段**；`Cmd+E` 在普通网页可生效。
- ~~`Cmd+D` 在普通网页可覆盖 Chrome「添加书签」~~ —— 该结论仅对 Windows/Linux 的 `Ctrl+D` 成立，macOS `Cmd+D` 无效，见 v1.1.3。
- 存储迁移：旧默认（`Option + \`` / `Option + D`）经 `isLegacyDefault()` 判定为未自定义，自动改用新默认；用户自定义值保留。
- 改动文件：`content.js`、`options.js`、`options.html`、`README.md`、`AGENTS.md`。

## 历史版本：v1.1.1（安全与性能加固，2026-12-17）

代码修复，无 manifest 版本号变更（仍为 1.1）。修复清单：

| 类别 | 文件 | 修复内容 | 严重度 |
|---|---|---|---|
| 安全/XSS | `search-ui.js` | `renderList` 由 `innerHTML` 字符串拼接改为 DOM API 构建；新增 `safeImageSrc()` 图片 src 白名单 | 🔴 高 |
| 隐私 | `search-ui.js` | 移除书签/历史 favicon 的 `google.com/s2` 外链请求，改用内置 SVG，兑现 Privacy First | 🟠 中 |
| 安全/跳转 | `search-ui.js` | 新增 `safeUrl()` 协议白名单（仅 http/https），`window.open` 加 `noopener,noreferrer`，搜索引擎 URL 校验 `%s` 占位符 | 🟡 低 |
| 安全/权限 | `manifest.json` + `content.js` | 删除未使用的 `scripting` 权限；favicon src 同样过白名单 | 🟡 低 |
| 性能 | `content.js` | 切换器 `renderTabs` 拆分出 `updateSelection`，方向键只切 class 不重建 DOM | 🟠 中 |
| 性能 | `search-ui.js` | 搜索输入加 150ms 防抖 + `searchRequestId` 丢弃过期响应 | 🟠 中 |
| 健壮性 | `background.js` | 截图缓存由「超 50 条全清」改为 Map LRU 淘汰 | 低 |
| 文档 | `options.html` | 快捷键占位文本对齐为 `Option + ~` / `Option + D` | 低 |

验证：`node --check` 四个 JS 文件全通过，manifest JSON 合法，`safeUrl` 7/7 冒烟用例通过，LRU 淘汰顺序正确。无旧代码残留。

## 历史版本：v1.1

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
| 唤出标签切换器 | `Command + E` | `shortcut` |
| 唤出搜索面板 | `Command + D` | `searchShortcut` |

> 快捷键默认值在 v1.1.2 由 `Option + \`` / `Option + D` 改为上表值；`README.md`、`options.html` 同步。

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

全部安全问题已在 v1.1.1 修复。剩余为平台限制与工程债，非缺陷：

| 项 | 说明 | 状态 |
|---|---|---|
| ~~README 快捷键不符~~ | 2026-12-17 已修正；v1.1.2 改为 `Command+E` / `Command+D` | 已解决 |
| ~~XSS / 隐私外链 / URL 协议 / 权限过度~~ | 2026-12-17 v1.1.1 已修复 | 已解决 |
| 受限页快捷键 | `chrome://`、Web Store 等不注入 content script，`Cmd+D` 仍为原生书签 | 平台限制 |
| 截图可见性限制 | 仅能抓当前可见 tab，`chrome://` / 扩展页 / `data:` 受限页回退 favicon | 平台限制 |
| 缓存随 worker 终止 | MV3 service worker 空闲后终止，截图缓存清空后逐页重抓 | 平台限制 |
| 无自动化测试 | 依赖手动检查清单（见 AGENTS.md §6） | 工程债 |
| 开发产物 | 仓库根外层 `.history/`、`.trae/`、`tab-switcher-extension.cpgz` 未纳入版本管理 | 低 |

## 历史版本：v1.1.18（搜索框所有已打开标签页优先显示书签名称，2026-12-19）

- 原因：v1.1.17 只用锁定书签名（`TAB_BOOKMARK_KEY`），未被切换器锁定过的 tab 即便 URL 命中书签仍显示页面标题。
- 方案：
  - `background.js` 新增 `decorateTabsWithBookmarkTitles()`：书签名优先级 = 锁定值（URL 变化也保持）> 当前 URL 命中书签映射 > 页面标题。
  - `SEARCH` 与 `GET_ALL_TABS` 两处都调用该 helper：搜索结果与空查询初始列表都优先显示书签名。
- 验证：4 个 JS `node --check` 通过；优先级冒烟通过（未锁定用实时映射、锁定用锁定名、无书签回退，两路均可搜到）。

## 历史版本：v1.1.19（快捷键平台自适应：Windows 用 Alt+E/Alt+D，2026-12-19）

- 原因：默认快捷键硬编码为 `metaKey`（Command）；Windows 上 metaKey 是 Win 键，`Win+E` 被资源管理器占用且网页收不到，切换器完全不可用。
- 方案：
  - `content.js` / `options.js` 新增 `IS_MAC`（`navigator.platform`/`userAgent` 判断）：macOS 默认 `Command+E`/`Command+D`，Windows/Linux 默认 `Alt+E`/`Alt+D`。
  - `LEGACY_*_SHORTCUTS` 扩为数组，纳入旧 Command 默认值 → 保存过旧默认的用户自动迁移到平台默认；用户自定义值不受影响。
  - `options.js` `formatShortcut()` 按平台显示修饰键名（macOS: Command/Option，其他: Win/Alt）；`options.html` 提示文案去硬编码 Command。
  - `manifest.json` 未改：`commands.open-search` 的 suggested_key 本就是 Windows=Alt+D / mac=Command+D。
- 验证：`node check.mjs` 28/28 通过（新增 Windows/macOS 平台默认值、legacy 迁移、自定义值不误判断言）。
- 待用户手动验证：Windows 浏览器加载扩展后 `Alt+E` 唤出切换器、`Alt+D` 唤出搜索面板（搜索另可在 `chrome://extensions/shortcuts` 确认 `Open the search panel` 绑定）。
