# AGENTS.md — Tab Switcher & Search 扩展

给后续 AI agent 的项目指引。动代码前先读这份，review 阶段读 `CODING_STANDARDS.md`，改动历史与当前版本见 `CHANGELOG.md` 顶部。改完跑 `node check.mjs`。

## 1. 项目定位

Chrome / Edge 的 Manifest V3 扩展，键盘驱动的**标签页切换器 + 全能搜索面板**。纯原生 JS，无构建步骤、无依赖、无 npm。搜索在本地完成，只有用户主动触发联网搜索时才发外部请求。仓库根就是本目录，`main` 分支，远端 `origin/main`。

## 2. 加载与调试

1. `chrome://extensions` → 打开「开发者模式」→「加载已解压的扩展程序」→ 选本目录。
2. 改 JS/CSS 后，回到扩展页点该扩展的**重新加载**按钮，再刷新测试页面（content script 不会热更新）。
3. 后台日志：扩展页点「Service Worker」打开 DevTools；前端日志在普通页面控制台。
4. 改完跑 `node check.mjs`（断言数量以脚本实际输出为准，pre-commit 自动执行）；UI 交互仍需按 §6 手动验证。

## 3. 文件职责

| 文件 | 作用 |
|---|---|
| `manifest.json` | MV3 配置；权限、content script 注入、web accessible 资源、options 页 |
| `background.js` | Service Worker：标签页查询、截图缓存、综合搜索、切 tab；**所有 chrome.* 敏感 API 都在这里** |
| `shared.js` | 全局 `Shared`：平台判断、默认/旧快捷键、默认图标、校验与比较工具；content script 与 options 页都必须先于其他脚本注入 |
| `content.js` | 注入每个页面：快捷键监听、切换器浮层（closed Shadow DOM）、搜索面板入口 |
| `search-ui.js` | `SearchUI` 类：搜索框渲染、结果列表、键盘导航、执行动作 |
| `options.html` / `options.js` | 设置页：快捷键录制、搜索引擎 URL、i18n |
| `style.css` / `search.css` | 两套 UI 样式，玻璃拟态风格 |
| `_locales/{en,zh_CN}/messages.json` | 国际化文案，`manifest.default_locale = en` |
| `icon*.png` / `*.svg` / `fix_icons.py` / `convert_icons.html` | 图标生成与转换工具 |

## 4. 架构要点

- **UI 隔离**：切换器用 `attachShadow({mode: 'closed'})`，样式通过 `<link>` 引 `chrome.runtime.getURL('style.css')`；搜索面板则直接挂在 `document.body`，引 `search.css`。两套机制不同，别混用。
- **消息协议**（content → background，均为 `chrome.runtime.sendMessage`）：

  | action | 返回 | 用途 |
  |---|---|---|
  | `GET_TABS` | `{tabs}`（含 screenshot 缩略图、favicon、active、`bookmarkTitle`） | 打开切换器 |
  | `GET_ALL_TABS` | `{tabs, history}` | 搜索面板初始数据（tab 附带 `bookmarkTitle`；请求带 `recentCount`，不足 6 条时按规范化 URL 去重补最近历史） |
  | `SEARCH` | `{tabs, bookmarks, history}` 各最多 5 条 | 综合搜索，URL 去重；tab 匹配含锁定书签名，tab 附带 `bookmarkTitle` |
  | `SWITCH_TAB` | `{success}`（真实反映切换结果，依据 `chrome.tabs.update` 的 `lastError`） | 切 tab，跨窗口时聚焦窗口（走 `activateTab()`，无效 tabId 返回 `false`） |
  | `SWITCH_OR_OPEN_URL` | `{switched, opened}` | 书签与历史记录结果共用：按 `normalizeUrlForMatch()` 匹配已打开 tab，命中则切换，否则新建；书签项可附 `bookmarkTitle` 作为显式 provenance 落锁；用户手输 url 项仍走 `window.open` |
  | `TOGGLE_FAVORITE` | `{favoriteUrls, isFavorite}` | 固定/取消固定切换器里的 tab：后台按 `normalizeUrlForMatch()` 增删 `favoriteTabUrls`，最近固定排前、上限 10；关闭 tab 不清理 |
  | `OPEN_URL` | `{success}` | `chrome.tabs.create` 打开内置/自定义协议地址（`chrome://`、`edge://`、`quark://`、`about:` 等） |

  反向消息（background → content）：`TOGGLE_SEARCH`、`TOGGLE_SWITCHER`，由 `chrome.commands` 的 `open-search` / `switch-tabs` 命令触发（background 用 `chrome.tabs.sendMessage` 发给当前 tab），content 收到后分别调用 `tryToggleSearch()` / `tryToggleSwitcher()`（去重守卫在这两个入口）。**切换器必须保留 commands 通道**：页面点击后焦点可能进入 iframe，主 frame 的 content script 收不到 keydown，只有浏览器级 commands 能唤出。commands 唤出切换器时 `showSwitcher()` 通过 `window.focus()` + `#switcher-container`（`tabindex='-1'`）`focus()` 把焦点拉回主 frame，与 `search-ui.js:show()` 对称；否则后续 Enter/Escape/松开修饰键 keyup 仍被 iframe 吞掉。

  新增 action 时两处都要改：`background.js` 的 `onMessage` 与调用方。异步响应必须 `return true`。
- **存储键**：`chrome.storage.sync`：`shortcut`（切换器）、`searchShortcut`（搜索面板）、`searchEngineUrl`（默认 `https://www.google.com/search?q=%s`）、`favoriteTabUrls`（固定 tab 的规范化 URL，最多 10，缺失回 `[]`）；`chrome.storage.session`：`tabBookmarkTitles`（`TAB_BOOKMARK_KEY`，`tabId → 书签名`）、`screenshotCache`（`SCREENSHOT_KEY`，v2 有序信封 `{v:2, order, entries}`，`order` 为旧→新 tabId 数组显式保序、`entries` 仅作 payload 查表，兼容旧扁平 `{tabId:dataUrl}` 并首次写回升级，上限 20）、`recentSearchTerms`（最近搜索词，最多 10，浏览器关闭清空）。content 页监听 `storage.onChanged` 实时更新快捷键。
- **快捷键默认值（平台自适应）**：macOS 为 `Command + E` 切换、`Command + D` 搜索；Windows/Linux 为 `Alt + E` 切换、`Alt + D` 搜索。检测用 `navigator.platform`/`userAgent`（`IS_MAC`）。唯一定义处是 `shared.js` 的 `IS_MAC` / `DEFAULT_*` / `LEGACY_*`；`content.js`、`options.js`、`search-ui.js` 都引用 `Shared.*`，`README.md` 文案与之保持一致。
  - Windows 上 `metaKey` 是 Win 键：`Win+E` 被资源管理器占用、网页收不到，故改用 `altKey`。旧 Command 默认值（`LEGACY_*_SHORTCUTS`）视为未自定义，自动迁移到平台默认；用户自定义值不受影响。
  - `options.js` 的 `formatShortcut()` 也按平台显示修饰键名（macOS: Command/Option，其他: Win/Alt）。
  - 切换键走 content script `keydown`（capture 阶段）+ `preventDefault()`；`keyup` 释放对应修饰键时切换（`modifierKeys` 映射已含 Alt）。
  - **macOS 上 `Command + D` 是 Chrome 菜单级快捷键（Bookmark This Tab…），网页 `keydown` 拦不住**（`preventDefault` 无效）。因此搜索另走 `manifest.json` 的 `commands.open-search`（`chrome.commands`），用户在 `chrome://extensions/shortcuts` 手动把它绑成 `Command + D` 后由 Chrome 路由到扩展。Chrome 不允许安装时自动抢占该键，只能手动绑。
  - **切换器同样有 commands 兜底**（`commands.switch-tabs`）：页面点击后焦点若进入 iframe，主 frame 的 content script 收不到 `keydown`，此时只有浏览器级 commands 能唤出。command 是瞬时事件、无 keydown/keyup 配对，只负责唤出；焦点拉回主 frame 后松开修饰键的 keyup 同样可达并触发切换，方向键/Enter/点击卡片照常工作，无需额外 command 路径处理。两条入口走 `tryToggleSwitcher()` 120ms 去重。若 Command+E 被浏览器保留无法绑定，需在 `chrome://extensions/shortcuts` 手动设。
  - `keydown` 与 command 对同一按键有 120ms 去重守卫（`SEARCH_TOGGLE_DEDUPE_MS` + `lastSearchToggleAt`），两条入口统一走 `tryToggleSearch()`，防止双重 toggle；`event.repeat` 直接忽略。
  - 搜索面板全局 Escape 统一在 `content.js:handleKeydown`（document capture）处理，不依赖 `#search-input` 焦点，也不在 `search-ui.js` 重复绑定；搜索面板无遮罩、切换器无过滤输入框。
  - **IME 组合态防护**：中文拼音等输入法候选未确认时（`event.isComposing || event.keyCode === 229`，统一由 `Shared.isComposingEvent()` 判定），`content.js:handleKeydown` 入口直接短路（Esc 交还输入法取消候选词，不误关面板/切换器）；`search-ui.js` 维护 `isComposing` 状态机——`compositionstart` 置位并取消在途防抖，`compositionend` 复位并以 `input.value`（不读 `e.data`）经 `scheduleSearch()` 走同一 150ms 防抖，组合期 `input` 不发起 `SEARCH`、input `keydown` 不 `preventDefault` 也不 `executeAction()`；兼容 Chromium（`input` 先于 `compositionend`）与 WebKit（`compositionend` 先于最终 `input`）顺序；`show()`/`hide()` 复位组合态。
  - 受限页（`chrome://`、Web Store）不注入 content script，快捷键不生效。
  - 旧默认值（Option+` / Option+D）存储会被 `isLegacyDefault()` 判定为未自定义并迁移到新默认，用户自定义值不受影响。
- **切换器数据源**：`GET_TABS` → `background.js` 的 `getAllTabs()` 按 `tab.lastAccessed`（Chrome 121+）倒序取 **最近 5 个**（`MAX_SWITCHER_TABS = 5`）；落锁发生在 `slice(0, 5)` 之前，对全部 tab 生效。`GET_ALL_TABS`（搜索面板初始列表）不过滤、保持全部标签页。切换器选中默认为当前 active 的下一项（MRU 第 2 项）。切换卡片标题优先取 `bookmarkTitle`（URL 命中书签时），否则取页面标题。搜索面板空查询初始列表 = 最近词 + 全部 tab，不足 6 条（`MIN_INITIAL_ITEMS = 6`）由后台按 `normalizeUrlForMatch()` 对已开 tab 去重后补最近 http(s) 历史。
- **书签映射**：`background.js` 的 `getBookmarkTitleMap()` 用 `chrome.bookmarks.getTree()` 递归建 `规范化 URL → 书签名称`（同名键取首次出现）。匹配键 `bookmarkKey()` 仅对 http(s) 生效：协议/host 小写、去路径末尾斜杠（根路径除外），**保留 query 与 hash**；`lookupBookmarkTitle()` 先精确匹配，含 `#` 时再退到去 hash 基键（兼容 hash 路由二次跳转），**绝不按 origin 兜底**（同域名多书签会串名）。Vivaldi 等 Chromium 分支的 `Bookmarks` 文件（`~/Library/Application Support/Vivaldi/Default/Bookmarks`，标准 Chromium JSON）由 API 读取，扩展**不能直接读本地文件**。搜索结果右侧的 `source-badge` 对 bookmark/history 项常驻显示来源图标（独立于 hover 才显的 action 提示）。
- **书签名锁定**：`chrome.storage.session` 的 `TAB_BOOKMARK_KEY`（`tabId → 书签名`）一旦落锁，该 tab 的 URL/标题再变也保持锁定名。三条落锁入口：① **显式 provenance**——`search-ui.js` 点书签项发 `SWITCH_OR_OPEN_URL` 时附 `bookmarkTitle`，后台在 `sendResponse` 前用 `pinBookmarkTitle()` 落锁（可纠正旧锁），覆盖 SPA 立即改 pathname 的场景；② **规范化自动落锁**——`chrome.tabs.onCreated` / `onUpdated`（`changeInfo.url` 或 `status:'complete'`）按 `autoPinByBookmarkUrl()` 批量落锁；③ **查询侧补齐**——`GET_TABS` / `GET_ALL_TABS` / `SEARCH` 在切片或返回前调用同一 helper，保证第 6 名及以后与搜索侧也落锁。自动落锁**不覆盖已有锁**，已锁定 tab 短路不读书签树；所有读写经 `withPinned()` 串行化读-改-写防并发丢锁/复活；**仅 `chrome.tabs.onRemoved` 时清除**。用 `storage.session` 而非内存 Map，是为了 MV3 worker 休眠重启不丢、浏览器关闭自动清空。
- **内置地址直开**：搜索词符合 `scheme://...`（非 http/https）或 `about:xxx` 时生成 `internal-url` 项 → `executeAction` 发 `OPEN_URL` → `background.js` 用 `chrome.tabs.create` 打开（页面 `window.open` 打不开特权页）。`javascript:/data:/file:/blob:/vbscript:/filesystem:` 在 content 与 background 双侧拒绝。直开失败时 `aliasInternalUrl()` 按 UA 猜分支前缀（Edg→edge、OPR→opera、Quark→quark、Vivaldi→vivaldi、YaBrowser→browser）重试一次。**Chromium 无 API 枚举或读取浏览器私有 scheme 表**，前缀映射仅启发式。
- **常用内置页面清单**：`search-ui.js` 顶部 `INTERNAL_PAGES`（11 条，`chrome://` 地址 + 中英标题 + 关键词），`matchInternalPages()` 按标题/别名/URL 片段匹配（前缀命中优先，最多 5 条）；结果顺序：URL 直开项 → **内置页面匹配（在标签页之前）** → 标签页 → 书签 → 历史记录 → **网页搜索（固定最后）**。扩展条目只加数据行，不改排序逻辑。
- **截图**：`captureVisibleTab` 在页面 `complete` 或 tab 激活后 500ms 抓取，jpeg quality 20。`onActivated` 与 `onUpdated` 共用一条 500ms 防抖 timer（绑定 `activeInfo`，天然满足每秒 2 次上限）；`captureCurrentTab(expectedTabId, windowId)` 传显式 `windowId`，抓前按 `{active, windowId}` 校验、抓后再校验一次，在途切换丢弃旧图，**绝不传 `null` 抓「此刻」active**。缓存用内存 `Map` + `chrome.storage.session`（`SCREENSHOT_KEY`）v2 有序信封 `{v:2, order, entries}` 持久化，上限 20 条（`MAX_SCREENSHOT_CACHE`）：`order` 显式保旧→新写序、不依赖 `Object.entries` 整数键升序，兼容旧扁平并首次写回升级；所有写入与 `onRemoved` 清理经 `withScreenshotQueue` 串行化并 `await` 持久化，首次操作前 `restoreFromSessionInPlace()` 幂等恢复全量写序（防 worker 重启后空 Map 覆写 session），`removedTabIds` 防在途 capture 复活已删 tab。淘汰时 `getProtectedTabIds()`（当前窗口切换器前 5 = favorites 优先 + MRU，加上跨窗口所有固定项，2 秒缓存 + 事件置脏）优先保护，仅淘汰其余最旧条目；保护数 >20 时仍严格受上限约束。`getAllTabs()` 读截图前先 `restoreScreenshotCache()`，worker 休眠重启后截图不丢；`chrome://` 等受限页抛错仅记日志不重试。
- **权限**：`host_permissions: <all_urls>` 是 `captureVisibleTab` 截普通网页的硬性要求，**不可删**；`activeTab` 不触发安装警告、保留。勿引入未使用的权限（如 `scripting`）。

## 5. 项目约定

Review 阶段的规则见 `CODING_STANDARDS.md`（渲染安全、异步数据流、UI 隐私、提交规范）。机械性约束由 `node check.mjs` 自动拦截，pre-commit 会跑。

## 6. 改动后检查清单（UI 交互，自动断言之外）

1. 切换器：快捷键唤出 → 方向键选 → 松开修饰键 / 按 `Enter` / 点击卡片切 tab，`Escape` 取消。
2. 搜索：空查询列出最近词 + 全部 tab，不足 6 条补最近历史；输入后按标签/书签/ history/联网分组出现；方向键 + Enter 执行。
3. 两套 UI 互斥：切换器显示时按搜索键应只剩搜索面板，反向同理；`Alt+D` 连按仍只切换一次（120ms 去重）。
4. 设置页：录制快捷键 → 保存 → 重开页面确认生效；搜索引擎 `%s` 占位符可用。
5. 搜索任意焦点按 Escape 关闭；切换器无过滤框，按住唤出/松开即切。
6. 焦点在子 iframe 中时由 `Cmd+E`（Windows/Linux `Alt+E`）唤出切换器，确认 `e`/方向键移动、松开修饰键或 Enter 切换、Escape 取消均正常，且无焦点环残留。
7. 中文拼音输入法：搜索框输入拼音期间不出现拼音搜索项、不触发 SEARCH；Enter 确认候选词仅让中文生效且不关面板，再按 Enter 用最终中文执行搜索并记入最近搜索词；Esc 取消候选词不关闭搜索面板/切换器；非 IME 下 Enter/方向键/Esc 行为不变。

## 7. 已知限制（非缺陷）

- `captureVisibleTab` 只能截当前活动可见标签页；`chrome://`、扩展页、`data:` 等受限页抛错后回退 favicon 大图、不重试，属预期行为；抓图频率受 500ms 防抖约束（每秒最多 2 次）。
- `Command + D` 需用户一次性在 `chrome://extensions/shortcuts` 手动绑定 `Open the search panel` = ⌘D（Chrome 平台限制，扩展无法自动绑定，也无法从代码设置）；未绑定时 `Cmd+D` 仍是浏览器书签。
- 书签结果 URL 命中已打开 tab 时走 `SWITCH_OR_OPEN_URL` 直接切换；匹配基于规范化 URL（去 hash/尾斜杠/大小写），query 不同不误切。非从本扩展书签项打开、且首次 URL 未命中书签的 pathname 路由 SPA，后续 URL 变化不会再自动落锁（没有显式 provenance，也无法从变换后的 URL 反推原始书签）。
- 只能固定切换器里出现的 tab；**搜索结果里的 tab 不支持固定**（固定入口只在切换器卡片上）。固定按 URL 语义保存，关闭再打开仍保持固定。
