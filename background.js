/**
 * Background Service Worker
 * 负责管理标签页信息、捕获截图以及处理来自 content script 的消息
 */

// 标签页截图缓存（LRU）：内存 Map + storage.session 持久化。
// worker 休眠重启会清空内存，但 session 保留；上限 20 条以控制 session 占用。
const MAX_SCREENSHOT_CACHE = 20
const SCREENSHOT_KEY = 'screenshotCache'
const screenshotCache = new Map()

/** 从 storage.session 恢复截图缓存（worker 重启后首次读取时调用） */
async function restoreScreenshotCache() {
  try {
    const r = await chrome.storage.session.get(SCREENSHOT_KEY)
    const obj = r[SCREENSHOT_KEY] || {}
    // 只补内存里没有的，保留本次会话刚抓的新截图
    for (const [k, v] of Object.entries(obj)) {
      const id = Number(k)
      if (!screenshotCache.has(id)) screenshotCache.set(id, v)
    }
  } catch {
    // 存储不可用时静默降级
  }
}

/** 写入截图缓存并在容量内持久化到 storage.session */
async function cacheScreenshot(tabId, dataUrl) {
  // 先删后插，保证最新条目排在 Map 末尾
  screenshotCache.delete(tabId)
  screenshotCache.set(tabId, dataUrl)
  while (screenshotCache.size > MAX_SCREENSHOT_CACHE) {
    screenshotCache.delete(screenshotCache.keys().next().value)
  }
  try {
    await chrome.storage.session.set({[SCREENSHOT_KEY]: Object.fromEntries(screenshotCache)})
  } catch {
    // session 容量不足时静默降级：内存缓存仍可用
  }
}

// 切换条最多展示的标签页数量（固定项优先，其余按最近访问排序）
const MAX_SWITCHER_TABS = 5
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
 * 捕获当前活动标签页的截图
 * 注意：只能捕获当前可见的标签页
 */
async function captureCurrentTab() {
  try {
    const tabs = await chrome.tabs.query({active: true, currentWindow: true})
    if (tabs.length === 0) return

    const activeTab = tabs[0]

    // 某些页面（如 chrome://）无法捕获，会抛出错误
    // format: 'jpeg', quality: 20 以减少内存占用
    const dataUrl = await chrome.tabs.captureVisibleTab(null, {format: 'jpeg', quality: 20})

    if (dataUrl) {
      cacheScreenshot(activeTab.id, dataUrl)
    }
  } catch (error) {
    console.log('无法捕获截图 (可能是受限页面):', error)
  }
}

// 新标签页创建时按当前 URL 自动落锁（书签打开后 SPA 可能立刻改 URL，需尽早锁定）
chrome.tabs.onCreated.addListener((tab) => {
  if (tab && tab.id != null && (tab.url || tab.pendingUrl)) {
    autoPinByBookmarkUrl([{id: tab.id, url: tab.url || tab.pendingUrl}])
  }
})

// 监听标签页更新，加载完成时尝试截图并按书签 URL 自动落锁
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.active) {
    captureCurrentTab()
  }
  const url = changeInfo.url || (changeInfo.status === 'complete' && tab && tab.url)
  if (url) autoPinByBookmarkUrl([tab || {id: tabId, url}])
})

// 监听标签页激活，激活后稍作延迟截图（等待渲染）
chrome.tabs.onActivated.addListener((activeInfo) => {
  setTimeout(() => {
    captureCurrentTab()
  }, 500)
})

// 监听标签页关闭，清理截图缓存（内存 + session）与锁定的书签名
chrome.tabs.onRemoved.addListener((tabId) => {
  screenshotCache.delete(tabId)
  chrome.storage.session.get(SCREENSHOT_KEY).then((r) => {
    const obj = r[SCREENSHOT_KEY] || {}
    if (String(tabId) in obj) {
      delete obj[String(tabId)]
      chrome.storage.session.set({[SCREENSHOT_KEY]: obj}).catch(() => {})
    }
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

  // 获取所有标签页 (用于搜索初始化)：附带书签名，与切换器/搜索结果一致
  if (request.action === 'GET_ALL_TABS') {
    chrome.tabs.query({}, (tabs) => {
      decorateTabsWithBookmarkTitles(tabs).then((decorated) => {
        sendResponse({tabs: decorated})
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
