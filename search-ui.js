/**
 * Search UI Logic
 * 负责渲染搜索框、处理输入和列表展示
 */

// 搜索引擎缺省模板：旧数据缺 %s 时回退到这里，避免搜索入口彻底失效
const DEFAULT_SEARCH_ENGINE_URL = 'https://www.google.com/search?q=%s'

// 最近搜索词：storage.session，浏览器关闭自动清空；最新在前，上限 10
const RECENT_SEARCH_KEY = 'recentSearchTerms'
const RECENT_SEARCH_MAX = 10
// 空查询初始列表最少展示条数（最近词 + 全部 tab + 最近历史，对应 6 行列表高度）
const MIN_INITIAL_ITEMS = 6

// 常用浏览器内置页面（chrome:// 地址；分支浏览器直开失败时由 aliasInternalUrl 按前缀重试）
const INTERNAL_PAGES = [
  {url: 'chrome://extensions', zh: '扩展程序', en: 'Extensions', keywords: ['extensions', 'ext', '扩展', '扩展程序', '插件']},
  {url: 'chrome://extensions/shortcuts', zh: '扩展快捷键', en: 'Extension shortcuts', keywords: ['shortcuts', 'keyboard shortcuts', '扩展快捷键', '快捷键']},
  {url: 'chrome://settings', zh: '设置', en: 'Settings', keywords: ['settings', '设置']},
  {url: 'chrome://history', zh: '历史记录', en: 'History', keywords: ['history', '历史', '历史记录']},
  {url: 'chrome://downloads', zh: '下载内容', en: 'Downloads', keywords: ['downloads', '下载']},
  {url: 'chrome://bookmarks', zh: '书签管理器', en: 'Bookmarks', keywords: ['bookmarks', '书签', '书签管理']},
  {url: 'chrome://version', zh: '版本信息', en: 'Version', keywords: ['version', '版本', '版本信息']},
  {url: 'chrome://flags', zh: '实验性功能', en: 'Flags', keywords: ['flags', '实验', '实验性功能']},
  {url: 'chrome://settings/passwords', zh: '密码管理', en: 'Passwords', keywords: ['passwords', 'password', '密码', '密码管理']},
  {url: 'chrome://settings/searchEngines', zh: '搜索引擎设置', en: 'Search engines', keywords: ['search engines', 'searchengines', '搜索引擎', '搜索引擎设置']},
  {url: 'chrome://newtab', zh: '新标签页', en: 'New Tab', keywords: ['newtab', 'new tab', '新标签页']},
]

class SearchUI {
  constructor(root) {
    this.root = root
    this.isVisible = false
    this.items = []
    this.selectedIndex = 0
    this.container = null
    this.input = null
    this.list = null
    this.searchTimer = null
    this.searchRequestId = 0
    this.isComposing = false

    this.init()
  }

  getHistoryIcon() {
    return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iIzljYTNhZiI+PHBhdGggZD0iTTEzIDNjLTQuOTcgMC05IDQuMDMtOSA5SDFsMy44OSAzLjg5LjA3LjE0TDkgMTJINmMwLTMuODcgMy4xMy03IDctN3M3IDMuMTMgNyA3LTMuMTMgNy03IDdjLTEuOTMgMC0zLjY4LS43OS00Ljk0LTIuMDZsLTEuNDIgMS40MkM4LjI3IDE5Ljk5IDEwLjUxIDIxIDEzIDIxYzQuOTcgMCA5LTQuMDMgOS05cy00LjAzLTktOS05em0tMSA1djVsNC4yOCAyLjU0LjcyLTEuMjEtMy41LTIuMDhWOEgxMnoiLz48L3N2Zz4='
  }

  getSearchIcon() {
    return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iIzY2NiI+PHBhdGggZD0iTTE1LjUgMTRoLS43OWwtLjI4LS4yN0E2LjQ3MSA2LjQ3MSAwIDAgMCAxNiA5LjUgNi41IDYuNSAwIDEgMCA5LjUgMTZjMS42MSAwIDMuMDktLjU5IDQuMjMtMS41N2wuMjcuMjh2Ljc5bDUgNC45OUwyMC40OSAxOWwtNC45OS01em0tNiAwQzcuMDEgMTQgNSAxMS45OSA1IDkuNVM3LjAxIDUgOS41IDUgMTQgNy4wMSAxNCA5LjUgMTEuOTkgMTQgOS41IDE0eiIvPjwvc3ZnPg=='
  }

  init() {
    // 创建容器
    this.container = document.createElement('div')
    this.container.id = 'search-container'
    this.container.className = 'hidden'
    // 样式表加载前先内联隐藏：.hidden 类要等 search.css 生效，
    // 否则首次展开会闪现未样式化的巨大搜索图标
    this.container.style.display = 'none'

    // 注入样式
    const styleLink = document.createElement('link')
    styleLink.rel = 'stylesheet'
    styleLink.href = chrome.runtime.getURL('search.css')
    styleLink.addEventListener(
      'load',
      () => {
        this.container.style.display = ''
        if (this.isVisible) this.input.focus()
      },
      {once: true},
    )
    styleLink.addEventListener(
      'error',
      () => {
        this.container.style.display = ''
      },
      {once: true},
    )
    this.root.appendChild(styleLink)

    // 构建 HTML 结构（静态模板，不含任何不可信数据）
    this.container.innerHTML = `
      <div class="search-header">
        <svg class="search-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"></path>
        </svg>
        <input type="text" id="search-input" placeholder="${chrome.i18n.getMessage('searchPlaceholder')}" autocomplete="off">
      </div>
      <div id="search-list"></div>
    `

    this.root.appendChild(this.container)

    this.input = this.container.querySelector('#search-input')
    this.list = this.container.querySelector('#search-list')

    this.bindEvents()
  }

  bindEvents() {
    // IME 组合开始：取消在途防抖，避免已计时的拼音中间态被提交
    this.input.addEventListener('compositionstart', () => {
      this.isComposing = true
      if (this.searchTimer) {
        clearTimeout(this.searchTimer)
        this.searchTimer = null
      }
    })

    // 组合结束：以 input.value（而非 e.data）作为最终词，走同一 150ms 防抖
    this.input.addEventListener('compositionend', () => {
      this.isComposing = false
      this.scheduleSearch(this.input.value)
    })

    // 输入事件：150ms 防抖；组合期跳过，兼容 Chromium 与 WebKit 的 input/compositionend 顺序差异
    this.input.addEventListener('input', (e) => {
      if (this.isComposing || Shared.isComposingEvent(e)) return
      this.scheduleSearch(e.target.value)
    })

    // 键盘导航：IME 组合期不拦截 Enter / 方向键，交由输入法确认候选词
    this.input.addEventListener('keydown', (e) => {
      if (this.isComposing || Shared.isComposingEvent(e)) return
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        this.moveSelection(1)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        this.moveSelection(-1)
      } else if (e.key === 'Enter') {
        e.preventDefault()
        this.executeAction()
      }
    })
  }

  /** 输入调度：150ms 防抖，空查询立即重载初始列表；input 与 compositionend 共用 */
  scheduleSearch(query) {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer)
      this.searchTimer = null
    }
    if (!query) {
      this.handleSearch(query)
      return
    }
    this.searchTimer = setTimeout(() => this.handleSearch(query), 150)
  }

  show() {
    if (this.isVisible) return

    this.isVisible = true
    this.isComposing = false
    this.container.classList.remove('hidden')
    this.input.value = ''
    // commands 从 iframe 唤出时焦点可能仍留在页面，先聚焦主 frame 再聚焦输入框
    window.focus()
    this.input.focus()

    // 加载初始数据 (当前打开的标签页)
    this.loadInitialData()
  }

  hide() {
    if (!this.isVisible) return

    this.isVisible = false
    this.isComposing = false
    this.container.classList.add('hidden')
    // 清理在途防抖，避免隐藏后仍触发查询
    if (this.searchTimer) {
      clearTimeout(this.searchTimer)
      this.searchTimer = null
    }
    // 使隐藏后在途的 INIT / SEARCH 响应失效，不触发 renderList
    this.searchRequestId++
    // 聚焦回主页面
    window.focus()
  }

  toggle() {
    if (this.isVisible) {
      this.hide()
    } else {
      this.show()
    }
  }

  async loadInitialData() {
    // 递增请求号，使在途的旧 SEARCH / 最近词响应失效
    const requestId = ++this.searchRequestId
    let sessionResponse
    try {
      sessionResponse = await chrome.storage.session.get(RECENT_SEARCH_KEY)
    } catch {
      sessionResponse = {}
    }
    if (requestId !== this.searchRequestId) return
    const stored = (sessionResponse && sessionResponse[RECENT_SEARCH_KEY]) || []
    const recent = Array.isArray(stored) ? stored : []
    const validTerms = recent.filter((term) => typeof term === 'string' && term.trim())
    const tabResponse = await new Promise((resolve) =>
      chrome.runtime.sendMessage({action: 'GET_ALL_TABS', recentCount: validTerms.length}, resolve))
    if (requestId !== this.searchRequestId || !tabResponse) return
    const tabs = Array.isArray(tabResponse.tabs) ? tabResponse.tabs : []
    const history = Array.isArray(tabResponse.history) ? tabResponse.history : []
    const needHistory = Math.max(0, MIN_INITIAL_ITEMS - validTerms.length - tabs.length)
    this.renderList([
      ...validTerms.map((term) => ({
        type: 'recent-term',
        title: term,
        url: term,
        favIconUrl: this.getHistoryIcon(),
      })),
      ...tabs.map((tab) => ({
        type: 'tab',
        id: tab.id,
        title: tab.bookmarkTitle || tab.title,
        url: tab.url,
        favIconUrl: tab.favIconUrl,
      })),
      ...history.slice(0, needHistory).map((h) => ({
        type: 'history',
        id: h.id,
        title: h.title || h.url,
        url: h.url,
        favIconUrl: this.getFaviconUrl(h.url),
      })),
    ])
  }

  /** 用户真正提交网页搜索时写入最近词：trim、忽略大小写去重、最新在前、上限 10 */
  async saveRecentSearch(term) {
    if (typeof term !== 'string') return
    const value = term.trim()
    if (!value) return
    try {
      const r = (await chrome.storage.session.get(RECENT_SEARCH_KEY)) || {}
      const prev = Array.isArray(r[RECENT_SEARCH_KEY]) ? r[RECENT_SEARCH_KEY] : []
      const lower = value.toLowerCase()
      const next = [
        value,
        ...prev.filter((t) => typeof t === 'string' && t.trim() && t.trim().toLowerCase() !== lower),
      ].slice(0, RECENT_SEARCH_MAX)
      await chrome.storage.session.set({[RECENT_SEARCH_KEY]: next})
    } catch {
      // session 不可用时静默降级，不影响搜索本身
    }
  }

  async handleSearch(query) {
    if (!query) {
      this.loadInitialData()
      return
    }

    // 防抖期间的过期响应直接丢弃，避免旧结果覆盖新结果
    const requestId = ++this.searchRequestId

    // 搜索标签页和书签
    chrome.runtime.sendMessage({action: 'SEARCH', query}, (response) => {
      if (requestId !== this.searchRequestId || !response) return
      const results = []

      // 1. 内置页面地址（chrome://…、edge://…、quark://…、about:…）优先，直接提供打开项
      if (this.isInternalUrl(query)) {
        results.push({
          type: 'internal-url',
          title: query,
          url: query,
          favIconUrl: 'default',
        })
      } else if (this.isUrl(query)) {
        // 普通 URL，添加打开选项
        results.push({
          type: 'url',
          title: query,
          url: query,
          favIconUrl: 'default', // 使用默认图标
        })
      }

      // 2. 常用内置页面匹配（优先级高于标签页）
      if (query.trim()) {
        const seenUrls = new Set(results.filter((r) => r.type === 'internal-url').map((r) => r.url))
        for (const item of this.matchInternalPages(query)) {
          if (!seenUrls.has(item.url)) results.push(item)
        }
      }

      // 3. 标签页结果
      if (response.tabs) {
        results.push(
          ...response.tabs.map((tab) => ({
            type: 'tab',
            id: tab.id,
            title: tab.bookmarkTitle || tab.title,
            url: tab.url,
            favIconUrl: tab.favIconUrl,
          })),
        )
      }

      // 4. 书签结果
      if (response.bookmarks) {
        results.push(
          ...response.bookmarks.map((bm) => ({
            type: 'bookmark',
            id: bm.id,
            title: bm.title,
            url: bm.url,
            favIconUrl: this.getFaviconUrl(bm.url),
          })),
        )
      }

      // 5. 历史记录结果
      if (response.history) {
        results.push(
          ...response.history.map((h) => ({
            type: 'history',
            id: h.id,
            title: h.title || h.url, // 历史记录可能没有标题
            url: h.url,
            favIconUrl: this.getFaviconUrl(h.url),
          })),
        )
      }

      // 6. 网页搜索固定排在最后
      if (query.trim()) {
        results.push({
          type: 'search-engine',
          title: query, // 仅显示查询词
          url: query,
          favIconUrl: 'search',
        })
      }

      this.renderList(results)
    })
  }

  renderList(items) {
    this.items = items
    this.selectedIndex = 0
    this.list.innerHTML = ''

    if (items.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'search-item'
      empty.style.justifyContent = 'center'
      empty.style.color = '#9ca3af'
      empty.textContent = chrome.i18n.getMessage('noResults')
      this.list.appendChild(empty)
      return
    }

    items.forEach((item, index) => {
      const el = document.createElement('div')
      el.className = `search-item ${index === 0 ? 'selected' : ''}`

      // 图标来源：站点 favicon 走 Chrome 内置服务（本地缓存，不发第三方请求），其余本地生成
      let iconSrc = item.favIconUrl
      if (item.type === 'search-engine') {
        iconSrc = this.getSearchIcon()
      } else if (!iconSrc || iconSrc === 'default' || iconSrc === 'bookmark' || iconSrc === 'history') {
        // 兼容旧标记值（bookmark/history）：取不到 favicon 时回退地球图标
        iconSrc = this.getDefaultIcon()
      }

      // 用 DOM API 逐个设置，杜绝 innerHTML 属性注入（XSS）
      const icon = document.createElement('img')
      icon.className = 'search-item-icon'
      icon.src = this.safeImageSrc(iconSrc)
      icon.onerror = () => {
        icon.src = this.getDefaultIcon()
      }

      const content = document.createElement('div')
      content.className = 'search-item-content'

      const title = document.createElement('div')
      title.className = 'search-item-title'
      title.textContent = item.title
      content.appendChild(title)

      // 标签页/搜索引擎只显示标题；内置地址在标题与 URL 不同时附带 URL；其余显示标题 + URL
      if (
        item.type !== 'tab' &&
        item.type !== 'search-engine' &&
        item.type !== 'recent-term' &&
        (item.type !== 'internal-url' || item.title !== item.url)
      ) {
        const urlEl = document.createElement('div')
        urlEl.className = 'search-item-url'
        urlEl.textContent = item.url
        content.appendChild(urlEl)
      }

      const action = document.createElement('div')
      action.className = 'search-item-action'
      const actionText = document.createElement('span')
      if (item.type === 'recent-term') {
        actionText.textContent = chrome.i18n.getMessage('searchAgain')
      } else if (item.type === 'search-engine') {
        actionText.textContent = chrome.i18n.getMessage('searchWeb')
      } else if (
        item.type === 'bookmark' ||
        item.type === 'url' ||
        item.type === 'history' ||
        item.type === 'internal-url'
      ) {
        actionText.textContent = chrome.i18n.getMessage('openLink')
      } else {
        actionText.textContent = chrome.i18n.getMessage('switchToTab')
      }
      action.appendChild(actionText)

      // 静态箭头 SVG：常量内容，用 createElementNS 构建
      const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      arrow.setAttribute('class', 'action-arrow')
      arrow.setAttribute('fill', 'none')
      arrow.setAttribute('stroke', 'currentColor')
      arrow.setAttribute('viewBox', '0 0 24 24')
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      path.setAttribute('stroke-linecap', 'round')
      path.setAttribute('stroke-linejoin', 'round')
      path.setAttribute('stroke-width', '2')
      path.setAttribute('d', 'M14 5l7 7m0 0l-7 7m7-7H3')
      arrow.appendChild(path)
      action.appendChild(arrow)

      el.appendChild(icon)
      el.appendChild(content)

      // 右侧来源标记：书签/历史项常驻显示来源图标（action 提示仍为 hover/选中才显示）
      if (item.type === 'bookmark' || item.type === 'history') {
        const badge = document.createElement('div')
        badge.className = 'source-badge'
        const badgeIcon = document.createElement('img')
        badgeIcon.src = item.type === 'bookmark' ? this.getBookmarkIcon() : this.getHistoryIcon()
        badgeIcon.onerror = () => badge.remove() // 图标异常时不留破图
        badge.appendChild(badgeIcon)
        el.appendChild(badge)
      }

      el.appendChild(action)

      el.addEventListener('click', () => {
        this.selectedIndex = index
        this.executeAction()
      })

      this.list.appendChild(el)
    })
  }

  moveSelection(direction) {
    if (this.items.length === 0) return

    const items = this.list.children
    items[this.selectedIndex].classList.remove('selected')

    this.selectedIndex = (this.selectedIndex + direction + this.items.length) % this.items.length

    const newSelected = items[this.selectedIndex]
    newSelected.classList.add('selected')
    newSelected.scrollIntoView({block: 'nearest'})
  }

  executeAction() {
    const item = this.items[this.selectedIndex]
    if (!item) return

    if (item.type === 'tab') {
      chrome.runtime.sendMessage({action: 'SWITCH_TAB', tabId: item.id})
    } else if (item.type === 'bookmark' || item.type === 'history') {
      // 历史项与书签项行为一致：已在标签页打开则切换过去，否则新建
      // 书签项附带 provenance 书签名，供后台显式落锁（SPA 路由改 URL 后仍保持）
      const url = this.safeUrl(item.url)
      if (url) {
        const msg = {action: 'SWITCH_OR_OPEN_URL', url}
        if (item.type === 'bookmark' && typeof item.title === 'string' && item.title.trim()) {
          msg.bookmarkTitle = item.title.trim()
        }
        chrome.runtime.sendMessage(msg)
      }
    } else if (item.type === 'url') {
      // 用户手输地址保持直接新开窗口
      const url = this.safeUrl(item.url)
      if (url) window.open(url, '_blank', 'noopener,noreferrer')
    } else if (item.type === 'internal-url') {
      this.openInternalUrl(item.url)
    } else if (item.type === 'search-engine') {
      chrome.storage.sync.get(['searchEngineUrl'], (result) => {
        const configured = result.searchEngineUrl
        const engineUrl = typeof configured === 'string' && configured.includes('%s')
          ? configured
          : DEFAULT_SEARCH_ENGINE_URL
        const target = this.safeUrl(engineUrl.replace('%s', encodeURIComponent(item.url)))
        if (target) {
          this.saveRecentSearch(item.url)
          window.open(target, '_blank', 'noopener,noreferrer')
        }
      })
    } else if (item.type === 'recent-term') {
      // 回填搜索词并重新检索；term 是文本，不能走 safeUrl，也不能关掉面板
      this.input.value = item.title
      this.input.focus()
      this.handleSearch(item.title)
      return
    }

    this.hide()
  }

  isUrl(string) {
    if (typeof string !== 'string') return false
    const value = string.trim()
    // 内嵌空白不可能是合法地址，先挡掉再分别校验带协议与裸域名两种形态
    if (!value || /\s/.test(value)) return false
    if (/^https?:\/\//i.test(value)) {
      try {
        const parsed = new URL(value)
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !!parsed.hostname
      } catch {
        return false
      }
    }
    // 裸域名：结尾必须落在 TLD（至少 2 位）或 TLD + 端口/路径/查询/锚点上
    return /^(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$/i.test(value)
  }

  /** 识别内置/自定义协议地址（chrome://、edge://、quark://、about: 等），排除可执行/本地协议 */
  isInternalUrl(raw) {
    if (typeof raw !== 'string') return false
    const s = raw.trim()
    if (/^https?:\/\//i.test(s)) return false // http(s) 走普通 URL 分支
    if (/^(javascript|data|file|blob|vbscript|filesystem):/i.test(s)) return false
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^about:[a-z]/i.test(s)
  }

  /** 匹配常用内置页面：按标题/别名/URL 片段，前缀命中优先，最多 5 条 */
  matchInternalPages(query) {
    const q = query.trim().toLowerCase()
    if (!q) return []
    const uiLang = (chrome.i18n.getUILanguage ? chrome.i18n.getUILanguage() : navigator.language || '').toLowerCase()
    const isZh = uiLang.startsWith('zh')

    const hits = []
    for (const page of INTERNAL_PAGES) {
      const title = isZh ? page.zh : page.en
      const fields = [page.url, page.zh, page.en, ...page.keywords].map((s) => s.toLowerCase())
      if (!fields.some((f) => f.includes(q))) continue
      hits.push({page, title, prefix: fields.some((f) => f.startsWith(q))})
    }
    hits.sort((a, b) => Number(b.prefix) - Number(a.prefix))

    return hits.slice(0, 5).map(({page, title}) => ({
      type: 'internal-url',
      title,
      url: page.url,
      favIconUrl: 'default',
    }))
  }

  /**
   * 打开内置地址：先直开；失败时按当前浏览器品牌猜测 scheme 别名兜底。
   * Chromium 无 API 读取各分支私有 scheme，(chrome:// → edge:// 等) 仅为启发式。
   */
  openInternalUrl(url, retried = false) {
    chrome.runtime.sendMessage({action: 'OPEN_URL', url}, (response) => {
      if (response && response.success) return
      if (retried) return
      const alias = this.aliasInternalUrl(url)
      if (alias && alias !== url) this.openInternalUrl(alias, true)
    })
  }

  /** chrome:// 前缀 → 当前浏览器分支 scheme（凭 UA 猜测，不保证目标页存在） */
  aliasInternalUrl(url) {
    if (!/^chrome:\/\//i.test(url)) return null
    const ua = navigator.userAgent
    let prefix = null
    if (/Edg\//.test(ua)) prefix = 'edge'
    else if (/OPR\//.test(ua)) prefix = 'opera'
    else if (/Quark/i.test(ua)) prefix = 'quark'
    else if (/Vivaldi/i.test(ua)) prefix = 'vivaldi'
    else if (/YaBrowser/i.test(ua)) prefix = 'browser'
    if (!prefix) return null
    return url.replace(/^chrome:\/\//i, `${prefix}://`)
  }

  /** 只放行 http/https；拒绝 javascript:/data:/file: 等危险协议；无协议默认补 https */
  safeUrl(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null
    let url = raw.trim()
    if (!/^https?:\/\//i.test(url)) {
      // 含其他协议头（javascript:/data:/file: 等）一律拒绝
      if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return null
      url = 'https://' + url
    }
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      return parsed.href
    } catch {
      return null
    }
  }

  /**
   * Chrome 内置 favicon 服务：从浏览器本地缓存读取站点图标，不发第三方请求（Privacy First）。
   * 需在 manifest 的 web_accessible_resources 暴露 _favicon/*。
   * 返回 null 表示无有效 URL（如 file: 等），renderList 会回退默认图标。
   */
  getFaviconUrl(url) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null
    return chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(url)}&size=32`)
  }

  /** 图片 src 白名单：放行 http/https、扩展内置 favicon、data:image，其余回退内置图标 */
  safeImageSrc(src) {
    if (typeof src !== 'string') return this.getDefaultIcon()
    if (/^(https?:\/\/|chrome-extension:\/\/|data:image\/)/i.test(src)) return src
    return this.getDefaultIcon()
  }

  getDefaultIcon() {
    return Shared.DEFAULT_ICON
  }

  getBookmarkIcon() {
    // 简单的书签图标 svg data url
    return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iIzljYTNhZiI+PHBhdGggZD0iTTE3IDNIN2MtMS4xIDAtMS45OS45LTEuOTkgMkw1IDIxbDctMyA3IDNWNWMwLTEuMS0uOS0yLTItMnoiLz48L3N2Zz4='
  }
}
