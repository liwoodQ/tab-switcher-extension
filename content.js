/**
 * Content Script
 * 注入到每个页面，负责监听快捷键并渲染标签页切换 UI
 */

// 状态变量
let isOverlayVisible = false
let tabsList = []
let selectedIndex = 0
let overlayElement = null
let shadowRoot = null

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

  // 列表区域
  const listArea = document.createElement('div')
  listArea.id = 'switcher-list'

  container.appendChild(titleArea)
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

    tabsList = response.tabs
    // 找到当前激活的标签页索引
    const activeTab = tabsList.find((t) => t.active)
    // 默认选中下一个，如果当前是最后一个则选中第一个
    selectedIndex = activeTab ? (tabsList.indexOf(activeTab) + 1) % tabsList.length : 0

    renderTabs()

    const container = shadowRoot.getElementById('switcher-container')
    container.classList.remove('hidden')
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

// 默认地球图标 SVG (用于 Favicon 失败或缩略图失败时的回退)
const DEFAULT_ICON =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iIzY2NiI+PHBhdGggZD0iTTEyIDJDNi40OCAyIDIgNi40OCAyIDEyczQuNDggMTAgMTAgMTAgMTAtNC40OCAxMC0xMFMxNy41MiAyIDEyIDJ6bS0xIDE3LjkzYy0zLjk1LS40OS03LTMuODUtNy03LjkzIDAtLjYyLjA4LTEuMjEuMjEtMS43OUw5IDE1djFjMCAxLjEuOSAyIDIgMnYxLjkzem02LjktMi41NGMtLjI2LS44MS0xLTEuMzktMS45LTEuMzloLTF2LTNjMC0uNTUtLjQ1LTEtMS0xSDh2LTJoMmMuNTUgMCAxLS40NSAxLTFWN2gyYzEuMSAwIDItLjkgMi0ydi0uNDFjMi45MyAxLjE5IDUgNC4wNiA1IDcuNDEgMCAyLjA4LS44IDMuOTctMi4xIDUuMzl6Ii8+PC9zdmc+'

// favicon 只放行 http/https/data:image，避免 javascript: 等危险协议
function safeIconUrl(url) {
  if (typeof url !== 'string') return DEFAULT_ICON
  if (/^(https?:\/\/|data:image\/)/i.test(url)) return url
  return DEFAULT_ICON
}

/**
 * 渲染标签页列表（仅在标签数据变化时调用，构造完整 DOM）
 */
function renderTabs() {
  const listArea = shadowRoot.getElementById('switcher-list')
  listArea.innerHTML = ''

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
        icon.src = DEFAULT_ICON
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
      favicon.src = DEFAULT_ICON
    }

    // 标题文本：URL 命中书签时优先显示书签名称，否则用页面标题
    const title = document.createElement('span')
    title.className = 'tab-title'
    title.textContent = tab.bookmarkTitle || tab.title

    infoContainer.appendChild(favicon)
    infoContainer.appendChild(title)

    item.appendChild(imgContainer)
    item.appendChild(infoContainer)
    listArea.appendChild(item)
  })

  updateSelection()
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

// 平台自适应默认快捷键：macOS 用 Command+E/D，Windows/Linux 用 Alt+E/D。
// Windows 上 metaKey=Win 键，Win+E 被系统占用且网页收不到，故改用 Alt。
const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')
const DEFAULT_TAB_SHORTCUT = IS_MAC
  ? {modifiers: ['metaKey'], key: 'e', code: 'KeyE'}
  : {modifiers: ['altKey'], key: 'e', code: 'KeyE'}
const DEFAULT_SEARCH_SHORTCUT = IS_MAC
  ? {modifiers: ['metaKey'], key: 'd', code: 'KeyD'}
  : {modifiers: ['altKey'], key: 'd', code: 'KeyD'}

// 视为"未自定义"的旧默认值；命中任一即迁移到当前平台默认：
// - Option+` / Option+D（更早版本）
// - Command+E / Command+D（旧默认，让 Windows 老用户从不可用的 Win 键自动迁移）
const LEGACY_TAB_SHORTCUTS = [
  {modifiers: ['altKey'], key: 'Backquote', code: 'Backquote'},
  {modifiers: ['metaKey'], key: 'e', code: 'KeyE'},
]
const LEGACY_SEARCH_SHORTCUTS = [
  {modifiers: ['altKey'], key: 'd', code: 'KeyD'},
  {modifiers: ['metaKey'], key: 'd', code: 'KeyD'},
]

function isLegacyDefault(value, legacies) {
  return legacies.some(
    (legacy) =>
      !!value &&
      value.code === legacy.code &&
      value.key === legacy.key &&
      Array.isArray(value.modifiers) &&
      value.modifiers.length === legacy.modifiers.length &&
      value.modifiers.every((m, i) => m === legacy.modifiers[i]),
  )
}

/** 存储里的快捷键必须是完整形状，否则忽略（防浏览器 sync 数据缺失字段导致后续崩溃） */
function isValidShortcut(value) {
  return (
    !!value &&
    typeof value === 'object' &&
    Array.isArray(value.modifiers) &&
    typeof value.key === 'string' &&
    value.key.length > 0 &&
    typeof value.code === 'string' &&
    value.code.length > 0
  )
}

// 当前快捷键配置
let shortcuts = {
  tab: {...DEFAULT_TAB_SHORTCUT},
  search: {...DEFAULT_SEARCH_SHORTCUT},
}

// 初始化时读取配置
chrome.storage.sync.get(['shortcut', 'searchShortcut'], (result) => {
  if (isValidShortcut(result.shortcut) && !isLegacyDefault(result.shortcut, LEGACY_TAB_SHORTCUTS)) {
    shortcuts.tab = result.shortcut
  }
  if (isValidShortcut(result.searchShortcut) && !isLegacyDefault(result.searchShortcut, LEGACY_SEARCH_SHORTCUTS)) {
    shortcuts.search = result.searchShortcut
  }
})

// 监听配置变更
chrome.storage.onChanged.addListener((changes, namespace) => {
  if (namespace === 'sync') {
    if (changes.shortcut) {
      const v = changes.shortcut.newValue
      shortcuts.tab =
        isValidShortcut(v) && !isLegacyDefault(v, LEGACY_TAB_SHORTCUTS) ? v : {...DEFAULT_TAB_SHORTCUT}
    }
    if (changes.searchShortcut) {
      const v = changes.searchShortcut.newValue
      shortcuts.search =
        isValidShortcut(v) && !isLegacyDefault(v, LEGACY_SEARCH_SHORTCUTS) ? v : {...DEFAULT_SEARCH_SHORTCUT}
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
    if (!isOverlayVisible) {
      initOverlay() // 确保已初始化
      showSwitcher()
    } else {
      // 如果按住修饰键再次按主键，切换到下一个
      moveSelection(1)
    }
    return
  }

  // 2. 检查搜索面板快捷键
  if (isShortcutMatch(event, shortcuts.search)) {
    event.preventDefault()
    // 同一次按键可能已由 chrome.commands 触发（TOGGLE_SEARCH），避免双重 toggle
    if (Date.now() - lastSearchToggleAt < 120) return
    toggleSearchUI()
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
      hideSwitcherOnly()
    }
  }
}

document.addEventListener('keydown', handleKeydown, true)

document.addEventListener('keyup', (event) => {
  if (!isExtensionAlive()) return
  if (isOverlayVisible) {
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

/** 仅隐藏搜索面板（切换器唤起时调用；实例未创建时 no-op） */
function hideSearchUI() {
  if (searchUI) searchUI.hide()
}

function toggleSearchUI() {
  lastSearchToggleAt = Date.now()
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

// chrome.commands 快捷键（在 chrome://extensions/shortcuts 手动绑定 Command+D）触发
chrome.runtime.onMessage.addListener((request) => {
  if (request.action === 'TOGGLE_SEARCH') {
    if (Date.now() - lastSearchToggleAt < 120) return
    toggleSearchUI()
  }
})
