/**
 * Content Script
 * 注入到每个页面，负责监听快捷键并渲染标签页切换 UI
 */

// 状态变量
let isOverlayVisible = false
let tabsList = [] // 当前渲染的子集（过滤结果）
let allTabs = [] // GET_TABS 原始数据，过滤时不再重新请求
let filterQuery = ''
let selectedIndex = 0
let overlayElement = null
let shadowRoot = null

// 键盘与 chrome.commands 两条入口共用同一去重窗口
const SEARCH_TOGGLE_DEDUPE_MS = 120
const SWITCH_TOGGLE_DEDUPE_MS = 120

/** 扩展被重载/禁用/卸载后，旧页面里的 content script 上下文失效，调用 chrome.* 会抛 "Extension context invalidated" */
function isExtensionAlive() {
  try {
    return !!(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id)
  } catch {
    return false
  }
}

/**
 * 初始化 Overlay 容器 (Shadow DOM)
 */
function initOverlay() {
  if (overlayElement || !isExtensionAlive()) return

  overlayElement = document.createElement('div')
  overlayElement.id = 'quick-tab-switcher-host'

  // 使用 Shadow DOM 隔离样式
  shadowRoot = overlayElement.attachShadow({mode: 'closed'})

  // 注入样式
  const styleLink = document.createElement('link')
  styleLink.rel = 'stylesheet'
  styleLink.href = chrome.runtime.getURL('style.css')
  shadowRoot.appendChild(styleLink)

  const container = document.createElement('div')
  container.id = 'switcher-container'
  container.className = 'hidden'
  // 样式表加载前先内联隐藏，避免首次展开闪现未样式化内容
  container.style.display = 'none'
  styleLink.addEventListener(
    'load',
    () => {
      container.style.display = ''
    },
    {once: true},
  )
  styleLink.addEventListener(
    'error',
    () => {
      container.style.display = ''
    },
    {once: true},
  )

  // 标题区域
  const titleArea = document.createElement('div')
  titleArea.id = 'switcher-title'
  titleArea.textContent = 'Quick Tab Switcher'

  // 即时过滤框
  const filterInput = document.createElement('input')
  filterInput.id = 'switcher-filter'
  filterInput.type = 'text'
  filterInput.autocomplete = 'off'
  filterInput.placeholder = chrome.i18n.getMessage('switcherFilterPlaceholder')
  filterInput.addEventListener('input', () => applyFilter(filterInput.value))

  // 列表区域
  const listArea = document.createElement('div')
  listArea.id = 'switcher-list'

  container.appendChild(titleArea)
  container.appendChild(filterInput)
  container.appendChild(listArea)
  shadowRoot.appendChild(container)

  document.body.appendChild(overlayElement)
}

/**
 * 显示切换器
 */
function showSwitcher() {
  if (isOverlayVisible) return
  // 两套 UI 层级相同，唤起切换器前先收起搜索面板，避免叠加
  hideSearchUI()

  // 请求标签页数据
  chrome.runtime.sendMessage({action: 'GET_TABS'}, (response) => {
    if (chrome.runtime.lastError) return
    if (!response || !Array.isArray(response.tabs) || response.tabs.length === 0) return

    allTabs = response.tabs
    tabsList = allTabs.slice()
    filterQuery = ''
    const filterInput = shadowRoot.getElementById('switcher-filter')
    if (filterInput) filterInput.value = ''
    // 找到当前激活的标签页索引
    const activeTab = tabsList.find((t) => t.active)
    // 默认选中下一个，如果当前是最后一个则选中第一个
    selectedIndex = activeTab ? (tabsList.indexOf(activeTab) + 1) % tabsList.length : 0

    renderTabs()

    const container = shadowRoot.getElementById('switcher-container')
    container.classList.remove('hidden')
    // 容器显示后再聚焦，display:none 状态下 focus() 不会生效
    if (filterInput) filterInput.focus()
    isOverlayVisible = true
  })
}

/**
 * 隐藏切换器并切换标签页
 */
function hideSwitcherAndSwitch() {
  if (!isOverlayVisible) return

  const container = shadowRoot.getElementById('switcher-container')
  container.classList.add('hidden')
  isOverlayVisible = false

  const targetTab = tabsList[selectedIndex]
  if (targetTab) {
    chrome.runtime.sendMessage({action: 'SWITCH_TAB', tabId: targetTab.id}, (response) => {
      // 消费响应，避免无效 tabId 被误判为成功；失败只告警不打扰用户
      if (chrome.runtime.lastError || (response && response.success === false)) {
        console.warn('切换标签页失败:', targetTab.id)
      }
    })
  }
}

/**
 * 仅隐藏切换器 (取消操作)
 */
function hideSwitcherOnly() {
  if (!isOverlayVisible) return
  const container = shadowRoot.getElementById('switcher-container')
  container.classList.add('hidden')
  isOverlayVisible = false
}

// favicon 只放行 http/https/data:image，避免 javascript: 等危险协议
function safeIconUrl(url) {
  if (typeof url !== 'string') return Shared.DEFAULT_ICON
  if (/^(https?:\/\/|data:image\/)/i.test(url)) return url
  return Shared.DEFAULT_ICON
}

/**
 * 渲染标签页列表（仅在标签数据变化时调用，构造完整 DOM）
 */
function renderTabs() {
  const listArea = shadowRoot.getElementById('switcher-list')
  listArea.innerHTML = ''

  if (tabsList.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'tab-empty'
    empty.textContent = chrome.i18n.getMessage('switcherNoMatch')
    listArea.appendChild(empty)
    return
  }

  tabsList.forEach((tab, index) => {
    const item = document.createElement('div')
    item.className = 'tab-item'
    // 鼠标点击复用键盘导航的 selectedIndex / tabsList 索引，不引入新消息 action
    item.addEventListener('click', () => {
      if (!isOverlayVisible || index < 0 || index >= tabsList.length) return
      selectedIndex = index
      hideSwitcherAndSwitch()
    })

    // --- 上半部分：缩略图 ---
    const imgContainer = document.createElement('div')
    imgContainer.className = 'tab-thumbnail'

    if (tab.thumbnail) {
      const img = document.createElement('img')
      img.src = safeIconUrl(tab.thumbnail)
      imgContainer.appendChild(img)
    } else {
      // 没有截图时显示一个占位背景，中间放一个大图标
      const icon = document.createElement('img')
      icon.src = safeIconUrl(tab.favIconUrl)
      icon.className = 'tab-favicon-large'
      icon.onerror = () => {
        icon.src = Shared.DEFAULT_ICON
      }
      imgContainer.appendChild(icon)
    }

    // --- 下半部分：信息栏 (Favicon + 标题) ---
    const infoContainer = document.createElement('div')
    infoContainer.className = 'tab-info'

    // 小 Favicon
    const favicon = document.createElement('img')
    favicon.className = 'tab-favicon-small'
    favicon.src = safeIconUrl(tab.favIconUrl)
    favicon.onerror = () => {
      favicon.src = Shared.DEFAULT_ICON
    }

    // 标题文本：URL 命中书签时优先显示书签名称，否则用页面标题
    const title = document.createElement('span')
    title.className = 'tab-title'
    title.textContent = tab.bookmarkTitle || tab.title

    // 固定星标：点击只切固定状态，不能冒泡触发卡片切换
    const pin = document.createElement('span')
    pin.className = 'fav-pin'
    pin.textContent = '★'
    pin.title = chrome.i18n.getMessage('favoriteToggle')
    pin.classList.toggle('is-favorite', !!tab.favorite)
    pin.addEventListener('click', (event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      chrome.runtime.sendMessage({action: 'TOGGLE_FAVORITE', url: tab.url}, (response) => {
        if (!response || typeof response.isFavorite !== 'boolean') return
        tab.favorite = response.isFavorite
        pin.classList.toggle('is-favorite', tab.favorite)
      })
    })

    infoContainer.appendChild(favicon)
    infoContainer.appendChild(title)
    infoContainer.appendChild(pin)

    item.appendChild(imgContainer)
    item.appendChild(infoContainer)
    listArea.appendChild(item)
  })

  updateSelection()
}

/** 选中项越界时收敛到合法范围（过滤后列表可能变短） */
function clampSelection() {
  if (tabsList.length === 0) {
    selectedIndex = 0
    return
  }
  selectedIndex = Math.max(0, Math.min(selectedIndex, tabsList.length - 1))
}

/** 按标题（书签名优先）或 URL 过滤已加载的标签页；5 条数据同步过滤，无需防抖 */
function applyFilter(raw) {
  filterQuery = String(raw || '').trim().toLowerCase()
  tabsList = filterQuery
    ? allTabs.filter((tab) => {
        const title = String(tab.bookmarkTitle || tab.title || '').toLowerCase()
        const url = String(tab.url || '').toLowerCase()
        return title.includes(filterQuery) || url.includes(filterQuery)
      })
    : allTabs.slice()
  clampSelection()
  renderTabs()
}

/**
 * 只更新选中态与滚动位置，不重建 DOM（方向键高频调用）
 */
function updateSelection() {
  const listArea = shadowRoot.getElementById('switcher-list')
  const items = listArea.children
  for (let i = 0; i < items.length; i++) {
    items[i].classList.toggle('selected', i === selectedIndex)
  }
  const selectedEl = items[selectedIndex]
  if (selectedEl) {
    selectedEl.scrollIntoView({block: 'nearest', inline: 'center', behavior: 'smooth'})
  }
}

/**
 * 更新选中项
 * @param {number} direction -1 for left, 1 for right
 */
function moveSelection(direction) {
  if (tabsList.length === 0) return
  selectedIndex = (selectedIndex + direction + tabsList.length) % tabsList.length
  updateSelection()
}

// 当前快捷键配置
let shortcuts = {
  tab: {...Shared.DEFAULT_TAB_SHORTCUT},
  search: {...Shared.DEFAULT_SEARCH_SHORTCUT},
}

// 初始化时读取配置
chrome.storage.sync.get(['shortcut', 'searchShortcut'], (result) => {
  if (Shared.isValidShortcut(result.shortcut) && !Shared.isLegacyDefault(result.shortcut, Shared.LEGACY_TAB_SHORTCUTS)) {
    shortcuts.tab = result.shortcut
  }
  if (Shared.isValidShortcut(result.searchShortcut) && !Shared.isLegacyDefault(result.searchShortcut, Shared.LEGACY_SEARCH_SHORTCUTS)) {
    shortcuts.search = result.searchShortcut
  }
})

// 监听配置变更
chrome.storage.onChanged.addListener((changes, namespace) => {
  if (namespace === 'sync') {
    if (changes.shortcut) {
      const v = changes.shortcut.newValue
      shortcuts.tab =
        Shared.isValidShortcut(v) && !Shared.isLegacyDefault(v, Shared.LEGACY_TAB_SHORTCUTS)
          ? v
          : {...Shared.DEFAULT_TAB_SHORTCUT}
    }
    if (changes.searchShortcut) {
      const v = changes.searchShortcut.newValue
      shortcuts.search =
        Shared.isValidShortcut(v) && !Shared.isLegacyDefault(v, Shared.LEGACY_SEARCH_SHORTCUTS)
          ? v
          : {...Shared.DEFAULT_SEARCH_SHORTCUT}
    }
  }
})

/**
 * 检查事件是否匹配指定快捷键
 * @param {KeyboardEvent} event
 * @param {Object} shortcutConfig
 */
function isShortcutMatch(event, shortcutConfig) {
  if (!shortcutConfig || typeof shortcutConfig !== 'object') return false
  const modifiers = Array.isArray(shortcutConfig.modifiers) ? shortcutConfig.modifiers : []
  const eventCode = typeof event.code === 'string' ? event.code : ''
  const eventKey = typeof event.key === 'string' ? event.key : ''
  const configCode = typeof shortcutConfig.code === 'string' ? shortcutConfig.code : ''
  const configKey = typeof shortcutConfig.key === 'string' ? shortcutConfig.key : ''

  // 兼容 code 与 key：只有两边都是非空字符串才比较，避免 undefined.toLowerCase() 抛错
  const keyMatch =
    (eventCode && configCode && eventCode === configCode) ||
    (eventKey && configKey && eventKey.toLowerCase() === configKey.toLowerCase())
  if (!keyMatch) return false

  // 检查修饰键
  const hasMeta = modifiers.includes('metaKey')
  const hasCtrl = modifiers.includes('ctrlKey')
  const hasAlt = modifiers.includes('altKey')
  const hasShift = modifiers.includes('shiftKey')

  return (
    event.metaKey === hasMeta && event.ctrlKey === hasCtrl && event.altKey === hasAlt && event.shiftKey === hasShift
  )
}

// 监听键盘事件（capture 阶段：先于页面自身监听器执行，可靠拦截 Cmd+D 等浏览器默认行为）
function handleKeydown(event) {
  if (!isExtensionAlive()) return
  // 1. 检查标签页切换快捷键
  if (isShortcutMatch(event, shortcuts.tab)) {
    event.preventDefault()
    if (event.repeat) return
    if (!isOverlayVisible) {
      tryToggleSwitcher() // 与 commands 通道共用去重，避免同一次按键唤出两次
    } else {
      // 如果按住修饰键再次按主键，切换到下一个
      moveSelection(1)
    }
    return
  }

  // 2. 检查搜索面板快捷键
  if (isShortcutMatch(event, shortcuts.search)) {
    event.preventDefault()
    if (event.repeat) return
    // 同一次按键可能已由 chrome.commands 触发（TOGGLE_SEARCH），统一走去重入口
    tryToggleSearch()
    return
  }

  if (isOverlayVisible) {
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      moveSelection(1)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      moveSelection(-1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      hideSwitcherAndSwitch()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      if (filterQuery) {
        const input = shadowRoot.getElementById('switcher-filter')
        if (input) input.value = ''
        applyFilter('')
      } else {
        hideSwitcherOnly()
      }
    }
  }
}

document.addEventListener('keydown', handleKeydown, true)

document.addEventListener('keyup', (event) => {
  if (!isExtensionAlive()) return
  if (isOverlayVisible) {
    // 已在输入过滤词：松开修饰键不能立刻切走，否则刚打开就误切
    if (filterQuery) return
    // 检查是否释放了必要的修饰键 (仅针对标签页切换)
    // 如果配置中包含某个修饰键，且该修饰键被释放，则触发切换
    const modifierKeys = {
      Meta: 'metaKey',
      Control: 'ctrlKey',
      Alt: 'altKey',
      Shift: 'shiftKey',
    }

    // 如果释放的键是 Tab 切换快捷键要求的修饰键之一
    if (modifierKeys[event.key] && shortcuts.tab.modifiers.includes(modifierKeys[event.key])) {
      hideSwitcherAndSwitch()
    }
  }
})

// 移除旧的 message listener
let searchUI = null
let lastSearchToggleAt = 0
let lastSwitchToggleAt = 0

/**
 * 切换器唤出去重入口：keydown 与 commands 的 TOGGLE_SWITCHER 共用。
 * 与搜索不同——切换器是"按住唤出、松开切换"，command 是瞬时事件没有 keyup 配对，
 * 故 command 通道只负责唤出，切换仍走方向键/Enter/点击卡片。
 */
function tryToggleSwitcher() {
  const now = Date.now()
  if (now - lastSwitchToggleAt < SWITCH_TOGGLE_DEDUPE_MS) return false
  lastSwitchToggleAt = now
  if (!isOverlayVisible) {
    initOverlay()
    showSwitcher()
  }
  return true
}

/** 仅隐藏搜索面板（切换器唤起时调用；实例未创建时 no-op） */
function hideSearchUI() {
  if (searchUI) searchUI.hide()
}

/** 键盘与命令两条入口共用的去重开关；命中窗口时返回 false 且不做任何 UI 变更 */
function tryToggleSearch() {
  const now = Date.now()
  if (now - lastSearchToggleAt < SEARCH_TOGGLE_DEDUPE_MS) return false
  lastSearchToggleAt = now
  toggleSearchUI()
  return true
}

function toggleSearchUI() {
  // keydown 与 TOGGLE_SEARCH 两条入口都走这里，统一先收起切换器
  hideSwitcherOnly()
  initSearchUI()
}

function initSearchUI() {
  if (!isExtensionAlive()) return
  if (!searchUI) {
    if (typeof SearchUI === 'undefined') {
      console.error('SearchUI class not found. Make sure search-ui.js is loaded.')
      return
    }
    searchUI = new SearchUI(document.body)
  }
  searchUI.toggle()
}

// chrome.commands 快捷键（在 chrome://extensions/shortcuts 手动绑定）触发
chrome.runtime.onMessage.addListener((request) => {
  if (request.action === 'TOGGLE_SEARCH') tryToggleSearch()
  else if (request.action === 'TOGGLE_SWITCHER') tryToggleSwitcher()
})

/** 窗口失焦/页面隐藏时只收起 UI，绝不触发切换（避免误切标签页） */
function closeUiOnFocusLoss() {
  if (!isExtensionAlive()) return
  hideSwitcherOnly()
  if (searchUI) searchUI.hide()
}

window.addEventListener('blur', closeUiOnFocusLoss)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) closeUiOnFocusLoss()
})
