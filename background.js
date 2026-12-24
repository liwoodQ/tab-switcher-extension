/**
 * Background Service Worker
 * 负责管理标签页信息、捕获截图以及处理来自 content script 的消息
 */

// 标签页截图缓存（LRU）：内存 Map + storage.session 有序信封持久化。
// worker 休眠重启会清空内存，但 session 保留；上限 20 条以控制 session 占用。
// v2 信封 {v:2, order:[tabId,...], entries:{[tabId]:dataUrl}}：order 为旧→新写序（末尾最新），
// entries 只做 payload 查表，绝不依赖其对象键枚举顺序（Object.entries 对整数键升序会打乱写序）。
const MAX_SCREENSHOT_CACHE = 20
const SCREENSHOT_KEY = 'screenshotCache'
const screenshotCache = new Map()
let screenshotRestored = false
// 保护集合低成本缓存：2 秒内复用；各类 tabs/favorites 事件置脏
let protectedIdsCache = new Set()
let protectedDirty = true
let lastProtectedRefresh = 0

/**
 * 解析 session 中的截图缓存：v2 有序信封或旧扁平 {tabId:dataUrl}。
 * 两种输入统一归一化为 {v:2, order, entries}，旧扁平按数值升序建 order，首次写回即升级 v2。
 */
function parseScreenshotCache(raw) {
  const entries = {}
  const seen = new Set()
  const order = []
  const add = (key, value) => {
    if (!/^\d+$/.test(key) || seen.has(key) || typeof value !== 'string') return
    seen.add(key)
    entries[key] = value
    order.push(Number(key))
  }
  if (raw && raw.v === 2 && Array.isArray(raw.order) && raw.entries && typeof raw.entries === 'object') {
    for (const id of raw.order) add(String(id), raw.entries[String(id)])
    // entries 漏在 order 外的键按数值升序补齐
    for (const key of Object.keys(raw.entries).sort((a, b) => Number(a) - Number(b))) {
      add(key, raw.entries[key])
    }
  } else {
    const src = raw && typeof raw === 'object' ? raw : {}
    for (const key of Object.keys(src).sort((a, b) => Number(a) - Number(b))) {
      add(key, src[key])
    }
  }
  return {v: 2, order, entries}
}

/** 持久化有序信封到 storage.session；容量不足时静默降级（内存缓存仍可用） */
async function persistScreenshotCache() {
  try {
    await chrome.storage.session.set({[SCREENSHOT_KEY]: {
      v: 2,
      order: [...screenshotCache.keys()],
      entries: Object.fromEntries(screenshotCache),
    }})
  } catch {
    // session 容量不足时静默降级
  }
}

/** 淘汰超出上限的旧条目；切换器可见的前 5 与固定项优先保留（不动内存之外状态） */
function trimScreenshotCacheInPlace(protectedIds) {
  if (screenshotCache.size <= MAX_SCREENSHOT_CACHE) return
  const prot = [...screenshotCache.keys()].filter((id) => protectedIds.has(id))
  if (prot.length >= MAX_SCREENSHOT_CACHE) {
    const keep = new Set(prot.slice(prot.length - MAX_SCREENSHOT_CACHE))
    for (const id of [...screenshotCache.keys()]) if (!keep.has(id)) screenshotCache.delete(id)
    return
  }
  for (const id of [...screenshotCache.keys()]) {
    if (screenshotCache.size <= MAX_SCREENSHOT_CACHE) break
    if (protectedIds.has(id)) continue
    screenshotCache.delete(id)
  }
}

/** 幂等地从 session 恢复写序：先按 parsed.order 补内存缺失项，再按内存原序追加本次会话条目 */
async function restoreFromSessionInPlace(protection = protectedIdsCache) {
  let upgraded = false
  try {
    const r = await chrome.storage.session.get(SCREENSHOT_KEY)
    const raw = r[SCREENSHOT_KEY]
    upgraded = !!raw && (raw.v !== 2 || !Array.isArray(raw.order) || !raw.entries || typeof raw.entries !== 'object')
    const parsed = parseScreenshotCache(raw)
    const merged = new Map()
    for (const id of parsed.order) {
      if (!screenshotCache.has(id)) merged.set(id, parsed.entries[String(id)])
    }
    for (const [id, dataUrl] of screenshotCache) merged.set(id, dataUrl)
    screenshotCache.clear()
    for (const [id, dataUrl] of merged) screenshotCache.set(id, dataUrl)
  } catch {
    // 存储不可用时静默降级
  }
  trimScreenshotCacheInPlace(protection)
  screenshotRestored = true
  // 旧扁平格式首次读取即升级写回 v2 有序信封
  if (upgraded) await persistScreenshotCache()
}

/** 所有截图缓存读-改-写串行化；首次操作前必先恢复 session 全量状态，防空 Map 覆写 */
let screenshotQueue = Promise.resolve()
async function withScreenshotQueue(mutator) {
  const run = screenshotQueue.then(async () => {
    if (!screenshotRestored) await restoreFromSessionInPlace()
    return mutator()
  })
  screenshotQueue = run.catch(() => {})
  return run
}

/** worker 重启后首次读取时恢复截图缓存 */
async function restoreScreenshotCache() {
  return withScreenshotQueue(restoreFromSessionInPlace)
}

/** 写入截图缓存并按写序持久化；与 onRemoved 共用队列，避免并发覆写与在途复活 */
async function cacheScreenshot(tabId, dataUrl) {
  if (tabId == null || typeof dataUrl !== 'string') return
  const protection = await getProtectedTabIds()
  return withScreenshotQueue(async () => {
    if (removedTabIds.has(tabId)) return
    screenshotCache.delete(tabId)
    screenshotCache.set(tabId, dataUrl)
    trimScreenshotCacheInPlace(protection)
    await persistScreenshotCache()
  })
}

/** 已关闭的 tabId：在途 capture 落盘前据此丢弃，防复活已删条目 */
const removedTabIds = new Set()

// 切换条最多展示的标签页数量（固定项优先，其余按最近访问排序）
const MAX_SWITCHER_TABS = 5
// 搜索面板空查询初始列表最少条数（最近词 + 已开 tab + 最近历史，对应 6 行列表高度）
const MIN_INITIAL_ITEMS = 6
const FAVORITE_KEY = 'favoriteTabUrls'
const MAX_FAVORITES = 10

// tabId → 固定书签名：一旦命中书签就锁定，URL 变化也不改；tab 关闭时清除。
// 用 storage.session 而非内存 Map：MV3 service worker 休眠重启后仍保留，浏览器关闭自动清空。
const TAB_BOOKMARK_KEY = 'tabBookmarkTitles'

async function getPinnedBookmarkTitles() {
  try {
    const r = await chrome.storage.session.get(TAB_BOOKMARK_KEY)
    return r[TAB_BOOKMARK_KEY] || {}
  } catch {
    return {} // 存储不可用时静默降级
  }
}

async function savePinnedBookmarkTitles(obj) {
  try {
    await chrome.storage.session.set({[TAB_BOOKMARK_KEY]: obj})
  } catch {
    // 存储不可用时静默降级
  }
}

// 所有 pinned 读-改-写串行化：onCreated/onUpdated/onRemoved 与查询消息可能并发到达，
// 交错会丢锁或复活已删锁。禁止在 withPinned 内再次调用 withPinned（不可重入）。
let pinnedQueue = Promise.resolve()

async function withPinned(mutator) {
  const run = pinnedQueue.then(async () => {
    const pinned = await getPinnedBookmarkTitles()
    const changed = await mutator(pinned)
    if (changed) await savePinnedBookmarkTitles(pinned)
    return {...pinned}
  })
  pinnedQueue = run.catch(() => {})
  return run
}

/** 显式 provenance 落锁：点书签打开/切换时把书签名绑定到 tabId，可纠正已有旧锁 */
async function pinBookmarkTitle(tabId, title) {
  if (tabId == null || typeof title !== 'string') return
  const value = title.trim().slice(0, 200)
  if (!value) return
  const key = String(tabId)
  await withPinned((pinned) => {
    if (pinned[key] === value) return false
    pinned[key] = value
    return true
  })
}

/**
 * 书签 URL 匹配键：协议与 host 小写、去路径末尾斜杠（根路径除外），
 * 保留 query 与 hash（hash 路由二次跳转、同站多 query 书签不能混淆）。
 * 非 http(s) 或解析失败返回 ''。
 */
function bookmarkKey(url) {
  if (typeof url !== 'string' || !url) return ''
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    let path = u.pathname
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${path}${u.search}${u.hash}`
  } catch {
    return ''
  }
}

/** 精确键优先；含 hash 时再查去 hash 基键（兼容 hash 路由二次跳转），绝不按 origin 兜底 */
function lookupBookmarkTitle(map, url) {
  const key = bookmarkKey(url)
  if (!key) return null
  const exact = map.get(key)
  if (exact) return exact
  const hashIdx = key.indexOf('#')
  if (hashIdx >= 0) return map.get(key.slice(0, hashIdx)) || null
  return null
}

/**
 * 读取浏览器书签，建立规范化 URL → 书签名称 映射。
 * 走 chrome.bookmarks API（Vivaldi 等 Chromium 分支读的就是其 Bookmarks 文件），扩展无法直接读本地文件。
 */
function getBookmarkTitleMap() {
  return new Promise((resolve) => {
    chrome.bookmarks.getTree((tree) => {
      const map = new Map()
      const walk = (nodes) => {
        for (const node of nodes) {
          const key = bookmarkKey(node.url)
          if (key && !map.has(key)) map.set(key, node.title)
          if (node.children) walk(node.children)
        }
      }
      walk(tree || [])
      resolve(map)
    })
  })
}

/**
 * 批量按当前 URL 规范化自动落锁（不覆盖已有锁）。
 * 已锁定的 tab 短路、不读书签树；仅 pinnedChanged 时写一次 session。
 */
async function autoPinByBookmarkUrl(tabs, bookmarkTitles) {
  return withPinned(async (pinned) => {
    const pending = (tabs || []).filter((t) => t && t.id != null && !pinned[String(t.id)])
    if (pending.length === 0) return false
    const map = bookmarkTitles || await getBookmarkTitleMap()
    let pinnedChanged = false
    for (const tab of pending) {
      const title = lookupBookmarkTitle(map, tab.url || tab.pendingUrl)
      if (title) {
        pinned[String(tab.id)] = title
        pinnedChanged = true
      }
    }
    return pinnedChanged
  })
}

/**
 * 给标签页附加显示用书签名：先补齐自动落锁，再优先取锁定值（URL 变化也保持），
 * 否则按当前 URL 查书签映射。供搜索面板的 SEARCH 与 GET_ALL_TABS 共用，与切换器心智一致。
 */
async function decorateTabsWithBookmarkTitles(tabs) {
  const bookmarkTitles = await getBookmarkTitleMap()
  const pinned = await autoPinByBookmarkUrl(tabs, bookmarkTitles)
  return tabs.map((tab) => ({
    ...tab,
    bookmarkTitle: pinned[String(tab.id)] || lookupBookmarkTitle(bookmarkTitles, tab.url) || null,
  }))
}

/** 读取固定标签页 URL；存储缺失或返回异常时按空数组处理（老数据无需迁移） */
async function getFavoriteUrls() {
  try {
    // 有些测试/降级环境里 sync.get 不回调也不返回 Promise，必须防御
    const r = (await chrome.storage.sync.get(FAVORITE_KEY)) || {}
    const arr = r[FAVORITE_KEY]
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

/** 当前窗口切换器前 5 + 跨窗口所有固定 tabId；2 秒内复用缓存，异常时保留旧集合 */
async function getProtectedTabIds() {
  if (!protectedDirty && Date.now() - lastProtectedRefresh < 2000) return protectedIdsCache
  try {
    const [tabs, favUrls] = await Promise.all([chrome.tabs.query({}), getFavoriteUrls()])
    const favSet = new Set(favUrls.map((u) => normalizeUrlForMatch(u)).filter(Boolean))
    const isFav = (t) => favSet.has(normalizeUrlForMatch(t?.url || ''))
    const ordered = [...(tabs || [])].sort(
      (a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0) || a.index - b.index,
    )
    const favFirst = [...ordered.filter(isFav), ...ordered.filter((t) => !isFav(t))]
    const currentWindow = chrome.windows?.WINDOW_ID_CURRENT ?? 1
    const top5 = favFirst
      .filter((t) => (t.windowId ?? 1) === currentWindow && t.id != null)
      .slice(0, MAX_SWITCHER_TABS)
      .map((t) => t.id)
    protectedIdsCache = new Set([...top5, ...favFirst.filter(isFav).map((t) => t.id).filter((id) => id != null)])
    lastProtectedRefresh = Date.now()
    protectedDirty = false
  } catch {
    // 查询失败时保留上一次保护集合
  }
  return protectedIdsCache
}

/** 刷新保护集合缓存（getAllTabs 已有全量 tabs/favUrls，顺手复用免二次查询） */
function refreshProtectedIdsFrom(tabs, favSet) {
  const isFav = (t) => favSet.has(normalizeUrlForMatch(t?.url || ''))
  const ordered = [...tabs].sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0) || a.index - b.index)
  const favFirst = [...ordered.filter(isFav), ...ordered.filter((t) => !isFav(t))]
  const currentWindow = chrome.windows?.WINDOW_ID_CURRENT ?? 1
  const top5 = favFirst
    .filter((t) => (t.windowId ?? 1) === currentWindow && t.id != null)
    .slice(0, MAX_SWITCHER_TABS)
    .map((t) => t.id)
  protectedIdsCache = new Set([...top5, ...favFirst.filter(isFav).map((t) => t.id).filter((id) => id != null)])
  lastProtectedRefresh = Date.now()
  protectedDirty = false
}

/**
 * 获取当前窗口最近访问的标签页（固定项优先 + MRU，最多 5 个，附带截图与书签名称）
 * @returns {Promise<Array>} 标签页对象数组
 */
async function getAllTabs() {
  const [tabs, bookmarkTitles, favUrls] = await Promise.all([
    chrome.tabs.query({currentWindow: true}),
    getBookmarkTitleMap(),
    getFavoriteUrls(),
  ])
  // worker 可能刚重启，先从 session 恢复截图缓存再读取
  await restoreScreenshotCache()
  // 按最近访问时间倒序（Chrome 121+ 的 tab.lastAccessed），同时间按窗口索引
  tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0) || a.index - b.index)
  // 固定项在前，组内仍保持 MRU 顺序；总数仍不超过 MAX_SWITCHER_TABS
  const favSet = new Set(favUrls.map((u) => normalizeUrlForMatch(u)).filter(Boolean))
  const ordered = [
    ...tabs.filter((t) => favSet.has(normalizeUrlForMatch(t.url || ''))),
    ...tabs.filter((t) => !favSet.has(normalizeUrlForMatch(t.url || ''))),
  ]
  refreshProtectedIdsFrom(tabs, favSet)
  // 切片前对全部 tab 落锁：第 6 名及以后稍后进入前 5 时仍保持书签名
  const pinned = await autoPinByBookmarkUrl(tabs, bookmarkTitles)

  return ordered.slice(0, MAX_SWITCHER_TABS).map((tab) => ({
    id: tab.id,
    title: tab.title,
    // 前端优先显示书签名，URL 再变也保持锁定值
    bookmarkTitle: pinned[String(tab.id)] || lookupBookmarkTitle(bookmarkTitles, tab.url) || null,
    url: tab.url,
    favIconUrl: tab.favIconUrl,
    active: tab.active,
    favorite: favSet.has(normalizeUrlForMatch(tab.url || '')),
    // 如果有缓存的截图，则使用截图，否则前端可以使用默认图标
    thumbnail: screenshotCache.get(tab.id) || null,
  }))
}

/**
 * 捕获预期活动标签页的截图：
 * 1) 抓前按显式 windowId 校验 active；2) 抓后再校验一次，丢弃在途切换的旧图；
 * 3) await cacheScreenshot；受限页仅记日志不重试。
 */
async function captureCurrentTab(expectedTabId, windowId) {
  const q = windowId != null ? {active: true, windowId} : {active: true, currentWindow: true}
  try {
    const first = await chrome.tabs.query(q)
    const activeTab = first?.[0]
    if (!activeTab || activeTab.id == null) return
    if (expectedTabId != null && activeTab.id !== expectedTabId) return
    if (windowId != null && activeTab.windowId != null && activeTab.windowId !== windowId) return

    // 某些页面（如 chrome://）无法捕获，会抛出错误
    // format: 'jpeg', quality: 20 以减少内存占用
    const dataUrl = await chrome.tabs.captureVisibleTab(
      windowId != null ? windowId : activeTab.windowId,
      {format: 'jpeg', quality: 20},
    )

    // 在途二次校验：resolve 期间若已切走，丢弃该截图
    const second = await chrome.tabs.query(q)
    const stillActive = second?.[0]
    if (!stillActive || stillActive.id !== activeTab.id ||
        (windowId != null && stillActive.windowId != null && stillActive.windowId !== windowId)) return

    if (dataUrl) await cacheScreenshot(activeTab.id, dataUrl)
  } catch (error) {
    console.log('无法捕获截图 (可能是受限页面):', error)
  }
}

// onActivated 与 onUpdated 共用一条 500ms 防抖 timer，天然满足每秒 2 次上限；
// 定时器绑定 activeInfo，到点前若再次切换则取消旧任务，避免错挂到「此刻」active。
let pendingCaptureTimer = null
let pendingCaptureToken = 0
function scheduleCapture(tabId, windowId, delayMs = 500) {
  if (tabId == null || removedTabIds.has(tabId)) return
  if (pendingCaptureTimer != null) clearTimeout(pendingCaptureTimer)
  const token = ++pendingCaptureToken
  pendingCaptureTimer = setTimeout(() => {
    pendingCaptureTimer = null
    if (token !== pendingCaptureToken) return
    captureCurrentTab(tabId, windowId)
  }, delayMs)
}

// 新标签页创建时按当前 URL 自动落锁（书签打开后 SPA 可能立刻改 URL，需尽早锁定）
chrome.tabs.onCreated.addListener((tab) => {
  protectedDirty = true
  if (tab && tab.id != null && (tab.url || tab.pendingUrl)) {
    autoPinByBookmarkUrl([{id: tab.id, url: tab.url || tab.pendingUrl}])
  }
})

// 监听标签页更新，加载完成时尝试截图并按书签 URL 自动落锁
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  protectedDirty = true
  if (changeInfo.status === 'complete' && tab && tab.active) {
    scheduleCapture(tab.id, tab.windowId, 500)
  }
  const url = changeInfo.url || (changeInfo.status === 'complete' && tab && tab.url)
  if (url) autoPinByBookmarkUrl([tab || {id: tabId, url}])
})

// 监听标签页激活，激活后稍作延迟截图（等待渲染），绑定 activeInfo 防交叉污染
chrome.tabs.onActivated.addListener((activeInfo) => {
  protectedDirty = true
  if (activeInfo && activeInfo.tabId != null) scheduleCapture(activeInfo.tabId, activeInfo.windowId, 500)
})

// 监听标签页关闭，清理截图缓存（内存 + session）与锁定的书签名
chrome.tabs.onRemoved.addListener((tabId) => {
  removedTabIds.add(tabId)
  protectedDirty = true
  withScreenshotQueue(async () => {
    screenshotCache.delete(tabId)
    await persistScreenshotCache()
  })
  withPinned((pinned) => {
    delete pinned[String(tabId)]
    return true
  })
})

/**
 * URL 规范化：用于"书签是否已打开"的匹配。
 * 只做保守处理——去 hash、去路径末尾斜杠（根路径除外）、协议与 host 小写；不清理 query（避免误切）。
 */
function normalizeUrlForMatch(url) {
  if (typeof url !== 'string' || !url) return ''
  try {
    const u = new URL(url)
    let path = u.pathname
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${path}${u.search}`
  } catch {
    return url.split('#')[0].replace(/\/$/, '').toLowerCase()
  }
}

/**
 * 空查询初始列表补位：按最近访问历史取 needed 条 http(s) 记录。
 * 以 normalizeUrlForMatch() 对已开 tab 及历史项自身去重；权限被拒或 API 不可用时静默降级为空数组。
 * 返回原始 HistoryItem，不附加 bookmarkTitle（历史项与书签项行为区分）。
 */
async function getRecentHistory(tabs, needed) {
  const existing = new Set(tabs.map((t) => normalizeUrlForMatch(t?.url || '')).filter(Boolean))
  const maxResults = Math.min(30, Math.max(10, needed * 3))
  try {
    if (!chrome.history?.search) return []
    // text: '' 使 chrome.history.search 按 lastVisitTime 倒序返回最近历史，无需额外排序
    const rows = await chrome.history.search({text: '', maxResults})
    const seen = new Set()
    const picked = []
    for (const h of rows || []) {
      if (typeof h?.url !== 'string' || !/^https?:\/\//i.test(h.url)) continue
      const key = normalizeUrlForMatch(h.url)
      if (!key || existing.has(key) || seen.has(key)) continue
      seen.add(key)
      picked.push(h)
      if (picked.length >= needed) break
    }
    return picked
  } catch {
    return []
  }
}

/** 激活指定标签页：若在其他窗口则同时聚焦该窗口。cb(err) 可选，回传 tabs.update 的真实结果 */
function activateTab(tabId, cb) {
  let settled = false
  const done = (err) => {
    if (settled) return
    settled = true
    if (typeof cb === 'function') cb(err || null)
  }
  chrome.tabs.update(tabId, {active: true}, (tab) => {
    if (chrome.runtime.lastError || !tab) {
      done(new Error(`activateTab failed: ${tabId}`))
      return
    }
    chrome.tabs.get(tabId, (found) => {
      if (found && found.windowId !== chrome.windows.WINDOW_ID_CURRENT) {
        chrome.windows.update(found.windowId, {focused: true})
      }
      done(null)
    })
  })
}

/** 允许通过 OPEN_URL 打开的地址：安全 scheme:// 或 about:，拒绝可执行/本地协议 */
function isOpenableInternalUrl(url) {
  if (typeof url !== 'string' || !url) return false
  if (/^(javascript|data|file|blob|vbscript|filesystem):/i.test(url)) return false
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^about:[a-z]/i.test(url)
}

// 监听来自 Content Script 的消息
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // 固定/取消固定切换器里的标签页：按规范化 URL 存储，最近固定排前，最多 10 条
  if (request.action === 'TOGGLE_FAVORITE') {
    const target = normalizeUrlForMatch(typeof request.url === 'string' ? request.url : '')
    if (!target) {
      sendResponse({favoriteUrls: [], isFavorite: false})
      return true
    }
    getFavoriteUrls().then((urls) => {
      const isFavorite = !urls.includes(target)
      const next = isFavorite ? [target, ...urls].slice(0, MAX_FAVORITES) : urls.filter((u) => u !== target)
      protectedDirty = true
      chrome.storage.sync.set({[FAVORITE_KEY]: next}, () => {
        sendResponse({favoriteUrls: next, isFavorite})
      })
    })
    return true
  }

  if (request.action === 'GET_TABS') {
    getAllTabs().then((tabs) => {
      sendResponse({tabs})
    })
    return true // 保持消息通道开启以进行异步响应
  }

  // 获取所有标签页 (用于搜索初始化)：附带书签名，与切换器/搜索结果一致；
  // 请求带 recentCount 时，若不足 MIN_INITIAL_ITEMS 条则按 URL 去重补最近历史
  if (request.action === 'GET_ALL_TABS') {
    chrome.tabs.query({}, (tabs) => {
      decorateTabsWithBookmarkTitles(tabs).then(async (decorated) => {
        const recentCount = Number.isFinite(request.recentCount)
          ? Math.max(0, Math.floor(request.recentCount)) : null
        const needed = recentCount === null ? 0 : Math.max(0, MIN_INITIAL_ITEMS - recentCount - decorated.length)
        const history = needed > 0 ? await getRecentHistory(decorated, needed) : []
        sendResponse({tabs: decorated, history})
      })
    })
    return true
  }

  // 综合搜索 (标签页 + 书签 + 历史记录)
  if (request.action === 'SEARCH') {
    const query = request.query.toLowerCase()

    Promise.all([
      // 搜索标签页（附带书签名：优先锁定值，否则当前 URL 命中书签）
      chrome.tabs.query({}).then(decorateTabsWithBookmarkTitles),
      // 搜索书签
      chrome.bookmarks.search(query),
      // 搜索历史记录
      chrome.history.search({text: query, maxResults: 10}),
    ]).then(([tabs, bookmarks, history]) => {
      // 过滤标签页：标题 / URL / 书签名任一命中
      const matchedTabs = tabs.filter(
        (tab) =>
          (tab.title && tab.title.toLowerCase().includes(query)) ||
          (tab.url && tab.url.toLowerCase().includes(query)) ||
          (tab.bookmarkTitle && tab.bookmarkTitle.toLowerCase().includes(query)),
      )

      // 过滤书签
      const matchedBookmarks = bookmarks.filter((bm) => bm.url) // 只要有 url 的书签

      // 过滤历史记录 (history.search 已经做了模糊匹配，这里简单处理)
      // 需要去重：如果历史记录已经在标签页或书签中出现，则移除
      const existingUrls = new Set([...matchedTabs.map((t) => t.url), ...matchedBookmarks.map((b) => b.url)])

      const matchedHistory = history.filter((h) => h.url && !existingUrls.has(h.url))

      sendResponse({
        tabs: matchedTabs.slice(0, 5), // 限制数量
        bookmarks: matchedBookmarks.slice(0, 5),
        history: matchedHistory.slice(0, 5),
      })
    })

    return true
  }

  // 打开内置/自定义协议地址（chrome://、edge://、quark:// 等）
  // 必须走 tabs.create：页面上下文 window.open 打不开特权页面
  if (request.action === 'OPEN_URL') {
    const url = typeof request.url === 'string' ? request.url.trim() : ''
    if (!isOpenableInternalUrl(url)) {
      sendResponse({success: false})
      return true
    }
    chrome.tabs.create({url}, (tab) => {
      sendResponse({success: !chrome.runtime.lastError && !!tab})
    })
    return true
  }

  // 书签/链接：若对应标签页已打开则切换过去，否则新建
  if (request.action === 'SWITCH_OR_OPEN_URL') {
    const url = typeof request.url === 'string' ? request.url.trim() : ''
    const title = typeof request.bookmarkTitle === 'string' ? request.bookmarkTitle.trim() : ''
    // 只接受 http/https（content 侧已用 safeUrl 校验，这里再守一层）
    if (!/^https?:\/\//i.test(url)) {
      sendResponse({switched: false, opened: false})
      return true
    }
    const target = normalizeUrlForMatch(url)
    chrome.tabs.query({}, async (tabs) => {
      const match = target ? tabs.find((t) => normalizeUrlForMatch(t.url || '') === target) : null
      if (match && match.id != null) {
        // 点书签命中已打开 tab 时，显式 provenance 纠正旧锁；锁落盘后再回包
        if (title) await pinBookmarkTitle(match.id, title)
        activateTab(match.id)
        sendResponse({switched: true, tabId: match.id})
        return
      }
      // 无匹配：新建标签页，锁必须在 sendResponse 前落盘
      chrome.tabs.create({url}, async (tab) => {
        const opened = !chrome.runtime.lastError && !!tab
        if (tab && tab.id != null && title) await pinBookmarkTitle(tab.id, title)
        sendResponse({switched: false, opened})
      })
    })
    return true
  }

  if (request.action === 'SWITCH_TAB') {
    const tabId = request.tabId
    if (!Number.isInteger(tabId) || tabId <= 0) {
      sendResponse({success: false})
      return true
    }
    activateTab(tabId, (err) => sendResponse({success: !err}))
    return true
  }
})

// 处理扩展命令快捷键（浏览器级通道，不受页面焦点所在 frame 限制）：
// - open-search：macOS 上 Command+D 是 Chrome 菜单级快捷键，网页 keydown 拦不住
// - switch-tabs：页面点击后焦点可能进入 iframe，主 frame 的 content script 收不到 keydown
// 两条命令都需用户在 chrome://extensions/shortcuts 手动绑定（Chrome 不允许自动抢占）
chrome.commands.onCommand.addListener((command) => {
  const action = command === 'open-search' ? 'TOGGLE_SEARCH' : command === 'switch-tabs' ? 'TOGGLE_SWITCHER' : null
  if (!action) return

  chrome.tabs.query({active: true, currentWindow: true}, (tabs) => {
    const tab = tabs[0]
    if (!tab || tab.id == null) return
    // 通知当前页面的 content script；受限页无 content script，忽略错误
    chrome.tabs.sendMessage(tab.id, {action}, () => {
      void chrome.runtime.lastError
    })
  })
})
