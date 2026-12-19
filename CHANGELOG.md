# 版本与改动记录 — Tab Switcher & Search

> 仅保留最近 5 个版本；更早见 `docs/CHANGELOG-archive.md`，完整提交记录见 `git log`。最近更新：2026-12-19。

## 当前版本：v1.1.18（搜索框所有已打开标签页优先显示书签名称，2026-12-19）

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

查看更早版本（v1.1.13 及以前）见 `docs/CHANGELOG-archive.md`，完整提交记录见 `git log`。
