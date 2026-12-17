/**
 * Search UI Logic
 * 负责渲染搜索框、处理输入和列表展示
 */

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

    this.init()
  }

  getHistoryIcon() {
    return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iIzY2NiI+PHBhdGggZD0iTTEzIDNmM2MyLjIxIDAgNCAxLjc5IDQgNGgwYzAtMi4yMS0xLjc5LTQtNC00cy00IDEuNzktNCA0aDAgM3YyaDJ6bS0xIDVoMnY2aC0yem0xLTEwYy00Ljk3IDAtOSA0LjAzLTkgOXM0LjAzIDkgOSA5IDktNC4wMyA5LTktNC4wMy05LTktOXptMCAxNmMtMy44NyAwLTctMy4xMy03LTdzMy4xMy03IDctNyA3IDMuMTMgNyA3LTMuMTMgNy03IDd6Ii8+PC9zdmc+'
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
    // 输入事件：150ms 防抖，避免每个字符都触发 tabs/bookmarks/history 三次查询
    this.input.addEventListener('input', (e) => {
      const query = e.target.value
      if (this.searchTimer) clearTimeout(this.searchTimer)
      if (!query) {
        this.handleSearch(query)
        return
      }
      this.searchTimer = setTimeout(() => this.handleSearch(query), 150)
    })

    // 键盘导航
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        this.moveSelection(1)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        this.moveSelection(-1)
      } else if (e.key === 'Enter') {
        e.preventDefault()
        this.executeAction()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        this.hide()
      }
    })
  }

  show() {
    if (this.isVisible) return

    this.isVisible = true
    this.container.classList.remove('hidden')
    this.input.value = ''
    this.input.focus()

    // 加载初始数据 (当前打开的标签页)
    this.loadInitialData()
  }

  hide() {
    if (!this.isVisible) return

    this.isVisible = false
    this.container.classList.add('hidden')
    // 清理在途防抖，避免隐藏后仍触发查询
    if (this.searchTimer) {
      clearTimeout(this.searchTimer)
      this.searchTimer = null
    }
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
    // 获取当前标签页；递增请求号，使在途的旧 SEARCH 响应失效
    const requestId = ++this.searchRequestId
    chrome.runtime.sendMessage({action: 'GET_ALL_TABS'}, (response) => {
      if (requestId !== this.searchRequestId || !response) return
      if (response.tabs) {
        this.renderList(
          response.tabs.map((tab) => ({
            type: 'tab',
            id: tab.id,
            title: tab.title,
            url: tab.url,
            favIconUrl: tab.favIconUrl,
          })),
        )
      }
    })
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

      // 2. 标签页结果
      if (response.tabs) {
        results.push(
          ...response.tabs.map((tab) => ({
            type: 'tab',
            id: tab.id,
            title: tab.title,
            url: tab.url,
            favIconUrl: tab.favIconUrl,
          })),
        )
      }

      // 3. 书签结果
      if (response.bookmarks) {
        results.push(
          ...response.bookmarks.map((bm) => ({
            type: 'bookmark',
            id: bm.id,
            title: bm.title,
            url: bm.url,
            favIconUrl: 'bookmark',
          })),
        )
      }

      // 4. 历史记录结果
      if (response.history) {
        results.push(
          ...response.history.map((h) => ({
            type: 'history',
            id: h.id,
            title: h.title || h.url, // 历史记录可能没有标题
            url: h.url,
            favIconUrl: 'history', // 使用历史记录图标
          })),
        )
      }

      // 5. 始终添加搜索引擎选项 (如果有查询词)
      if (query.trim()) {
        const searchItem = {
          type: 'search-engine',
          title: query, // 仅显示查询词
          url: query,
          favIconUrl: 'search',
        }

        // 如果有结果，插入到第二位 (索引1)
        if (results.length > 0) {
          results.splice(1, 0, searchItem)
        } else {
          // 如果没有结果，作为第一位
          results.push(searchItem)
        }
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

      // 图标来源：一律本地生成 / 页面自报，不发起第三方请求（Privacy First）
      let iconSrc = item.favIconUrl
      if (
        (item.type === 'bookmark' || item.type === 'history') &&
        (!iconSrc || iconSrc === 'bookmark' || iconSrc === 'history')
      ) {
        iconSrc = item.type === 'bookmark' ? this.getBookmarkIcon() : this.getHistoryIcon()
      } else if (item.type === 'search-engine') {
        iconSrc = this.getSearchIcon()
      } else if (!iconSrc || iconSrc === 'default') {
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

      // 标签页、搜索引擎与内置地址只显示标题；其余显示标题 + URL
      if (item.type !== 'tab' && item.type !== 'search-engine' && item.type !== 'internal-url') {
        const urlEl = document.createElement('div')
        urlEl.className = 'search-item-url'
        urlEl.textContent = item.url
        content.appendChild(urlEl)
      }

      const action = document.createElement('div')
      action.className = 'search-item-action'
      const actionText = document.createElement('span')
      if (item.type === 'search-engine') {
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
    } else if (item.type === 'bookmark' || item.type === 'url' || item.type === 'history') {
      const url = this.safeUrl(item.url)
      if (url) window.open(url, '_blank', 'noopener,noreferrer')
    } else if (item.type === 'internal-url') {
      this.openInternalUrl(item.url)
    } else if (item.type === 'search-engine') {
      chrome.storage.sync.get(['searchEngineUrl'], (result) => {
        const engineUrl = result.searchEngineUrl || 'https://www.google.com/search?q=%s'
        if (!engineUrl.includes('%s')) {
          console.error('搜索引擎 URL 缺少 %s 占位符')
          return
        }
        const target = this.safeUrl(engineUrl.replace('%s', encodeURIComponent(item.url)))
        if (target) window.open(target, '_blank', 'noopener,noreferrer')
      })
    }

    this.hide()
  }

  isUrl(string) {
    // 简单的 URL 检测
    if (/^https?:\/\//.test(string)) return true
    if (/^[\w.-]+\.[a-z]{2,}/.test(string)) return true
    return false
  }

  /** 识别内置/自定义协议地址（chrome://、edge://、quark://、about: 等），排除可执行/本地协议 */
  isInternalUrl(raw) {
    if (typeof raw !== 'string') return false
    const s = raw.trim()
    if (/^https?:\/\//i.test(s)) return false // http(s) 走普通 URL 分支
    if (/^(javascript|data|file|blob|vbscript|filesystem):/i.test(s)) return false
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^about:[a-z]/i.test(s)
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

  /** 图片 src 白名单：只放行 http/https/data:image，其余回退内置图标 */
  safeImageSrc(src) {
    if (typeof src !== 'string') return this.getDefaultIcon()
    if (/^(https?:\/\/|data:image\/)/i.test(src)) return src
    return this.getDefaultIcon()
  }

  getDefaultIcon() {
    return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iIzY2NiI+PHBhdGggZD0iTTEyIDJDNi40OCAyIDIgNi40OCAyIDEyczQuNDggMTAgMTAgMTAgMTAtNC40OCAxMC0xMFMxNy41MiAyIDEyIDJ6bS0xIDE3LjkzYy0zLjk1LS40OS03LTMuODUtNy03LjkzIDAtLjYyLjA4LTEuMjEuMjEtMS43OUw5IDE1djFjMCAxLjEuOSAyIDIgMnYxLjkzem02LjktMi41NGMtLjI2LS44MS0xLTEuMzktMS45LTEuMzloLTF2LTNjMC0uNTUtLjQ1LTEtMS0xSDh2LTJoMmMuNTUgMCAxLS40NSAxLTFWN2gyYzEuMSAwIDItLjkgMi0ydi0uNDFjMi45MyAxLjE5IDUgNC4wNiA1IDcuNDEgMCAyLjA4LS44IDMuOTctMi4xIDUuMzl6Ii8+PC9zdmc+'
  }

  getBookmarkIcon() {
    // 简单的书签图标 svg data url
    return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iI2NjYyI+PHBhdGggZD0iTTE3IDMzYzAgLjU1LS40NSAxLTEgMUg4Yy0uNTUgMC0xLS40NS0xLTFWN2gyYzEuMSAwIDItLjkgMi0ydi0uNDFjMi45MyAxLjE5IDUgNC4wNiA1IDcuNDEgMCAyLjA4LS44IDMuOTctMi4xIDUuMzl6IiBmaWxsPSIjRkZDMTA3IiBkPSJNMTcgM0g3YTIgMiAwIDAgMC0yIDJ2MTZsNy0zIDcgM1Y1YTIgMiAwIDAgMC0yLTJ6Ii8+PC9zdmc+'
  }
}
