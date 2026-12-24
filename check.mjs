#!/usr/bin/env node
/**
 * 零依赖自检：加载真实源码做断言，覆盖本扩展历次踩过的坑。
 * 运行：node check.mjs   （pre-commit 会自动调用）
 * 不通过时 exit 1，打印 FAIL 明细。
 */
import fs from 'node:fs'
import vm from 'node:vm'
import {execFileSync} from 'node:child_process'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const results = []
const ok = (name, pass, detail = '') => results.push({name, pass: !!pass, detail})
const safeOk = (name, fn) => {
  try {
    const r = fn()
    if (Array.isArray(r)) ok(name, r[0], r[1] || '')
    else ok(name, !!r)
  } catch (e) {
    ok(name, false, e.message)
  }
}
const safeOkAsync = async (name, fn) => {
  try {
    const r = await fn()
    if (Array.isArray(r)) ok(name, r[0], r[1] || '')
    else ok(name, !!r)
  } catch (e) {
    ok(name, false, e.message)
  }
}
// 主沙箱可观测的浏览器调用（批次 A 行为断言用）
const sentMessages = []
const openCalls = []
let storageReply = {}

// ---- 1. 语法检查（五个 JS）----
for (const f of ['shared.js', 'background.js', 'content.js', 'search-ui.js', 'options.js']) {
  try {
    execFileSync(process.execPath, ['--check', path.join(ROOT, f)], {stdio: 'pipe'})
    ok(`syntax: ${f}`, true)
  } catch (e) {
    ok(`syntax: ${f}`, false, String(e.stderr || e.message).slice(0, 200))
  }
}

// ---- 2. manifest 合法性 + 权限白名单 ----
let manifest = null
try {
  manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'))
  ok('manifest: JSON 合法', true)
} catch (e) {
  ok('manifest: JSON 合法', false, e.message)
}
if (manifest) {
  const ALLOWED = ['tabs', 'storage', 'activeTab', 'bookmarks', 'history']
  const extra = (manifest.permissions || []).filter((p) => !ALLOWED.includes(p))
  ok('manifest: 权限未膨胀', extra.length === 0, extra.length ? `多余权限: ${extra.join(',')}` : '')
  ok('manifest: MV3', manifest.manifest_version === 3)
  const war = manifest.web_accessible_resources?.[0]?.resources || []
  ok('manifest: 暴露 _favicon/*（书签 favicon 依赖）', war.includes('_favicon/*'))
  ok('manifest: 声明 commands.open-search（macOS Cmd+D 依赖）', !!manifest.commands?.['open-search'])
}

// ---- 3. 用 vm 加载真实源码（mock 浏览器 API）----
const chrome = {
  storage: {
    sync: {get: (_k, cb) => cb && cb(storageReply)},
    onChanged: {addListener() {}},
    session: {get: () => Promise.resolve({}), set: () => Promise.resolve()},
  },
  runtime: {
    onMessage: {addListener() {}},
    onCommand: {addListener() {}},
    sendMessage: (msg) => { sentMessages.push(msg) },
    getURL: (p) => `chrome-extension://fake/${p}`,
    lastError: undefined,
  },
  tabs: {
    query: (_a, cb) => cb && cb([]),
    create: (_p, cb) => cb && cb({id: 999}),
    onCreated: {addListener() {}},
    onUpdated: {addListener() {}},
    onActivated: {addListener() {}},
    onRemoved: {addListener() {}},
  },
  bookmarks: {getTree: (cb) => cb && cb([]), search: () => Promise.resolve([])},
  history: {search: () => Promise.resolve([])},
  commands: {onCommand: {addListener() {}}},
  windows: {WINDOW_ID_CURRENT: 1},
  i18n: {getMessage: (k) => k, getUILanguage: () => 'zh-CN'},
}
const stubEl = () => ({
  style: {}, textContent: '', value: '', placeholder: '', listeners: {},
  classList: {add() {}, remove() {}, toggle() {}, contains: () => false},
  appendChild() {}, setAttribute() {},
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
  querySelector: () => stubEl(),
  contains: () => false, blur() {}, focus() {},
})
const document = {
  addEventListener() {},
  getElementById: () => stubEl(),
  querySelectorAll: () => [],
  createElement: () => stubEl(),
  createTextNode: (text) => ({nodeType: 3, textContent: String(text)}),
  hidden: false,
  body: {appendChild() {}},
}
// background.js 运行在 service worker，content.js/search-ui.js 运行在页面隔离世界：
// 分两个沙箱加载，避免同名顶层常量（如 MIN_INITIAL_ITEMS）在合并沙箱里误报重复声明
const ctxOptions = {
  chrome, document, console,
  window: {focus() {}, addEventListener() {}, open: (...args) => openCalls.push(args)},
  navigator: {platform: 'Win32', userAgent: 'Mozilla/5.0 Chrome/120 Safari/537.36'},
  URL, Map, Set, Promise, Object, Array, JSON, String, Number, Date, Math, RegExp, Error,
  setTimeout, clearTimeout,
}
const ctx = vm.createContext({...ctxOptions})
const bgCtx = vm.createContext({...ctxOptions})
let loaded = true
for (const [f, sandbox] of [
  ['shared.js', ctx], ['content.js', ctx], ['search-ui.js', ctx], ['background.js', bgCtx],
]) {
  try {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, {filename: f})
  } catch (e) {
    ok(`vm load: ${f}`, false, e.message)
    loaded = false
  }
}
ok('vm 加载真实源码', loaded)

// 从沙箱取函数（顶层 class 需 runInContext 取值）
const get = (expr) => vm.runInContext(expr, ctx)
const bgGet = (expr) => vm.runInContext(expr, bgCtx)
let SearchUI = null
try { SearchUI = get('SearchUI') } catch { /* noop */ }

// ---- 4. SVG 图标合法性（抓历史 bug：双 d 属性 / 非法 path 命令 f）----
if (SearchUI) {
  const VALID_CMD = /[MmLlHhVvCcSsQqTtAaZz]/
  for (const [name, method] of [
    ['bookmark', 'getBookmarkIcon'],
    ['history', 'getHistoryIcon'],
    ['default', 'getDefaultIcon'],
    ['search', 'getSearchIcon'],
  ]) {
    try {
      const dataUrl = SearchUI.prototype[method].call({})
      const svg = Buffer.from(String(dataUrl).replace(/^data:image\/svg\+xml;base64,/, ''), 'base64').toString()
      const dCount = (svg.match(/ d="/g) || []).length
      const pathCount = (svg.match(/<path/g) || []).length
      // 提取 d 属性值，检查是否有非法命令字母（小写 f 曾导致历史图标破裂）
      const dVal = (svg.match(/ d="([^"]*)"/) || [])[1] || ''
      const badCmd = [...dVal].find((c) => /[a-z]/.test(c) && !VALID_CMD.test(c))
      ok(
        `SVG ${name}: 单 path 单 d 且命令合法`,
        pathCount === 1 && dCount === 1 && !badCmd,
        `path=${pathCount} d=${dCount} badCmd=${badCmd || '-'}`,
      )
    } catch (e) {
      ok(`SVG ${name}: 可解码`, false, e.message)
    }
  }
}

// ---- 5. isShortcutMatch 边界（抓 Vivaldi 崩溃：undefined.toLowerCase）----
if (loaded) {
  const fn = get('isShortcutMatch')
  const ev = (o = {}) => Object.assign({metaKey: false, ctrlKey: false, altKey: false, shiftKey: false}, o)
  const cfg = {modifiers: ['metaKey'], key: 'd', code: 'KeyD'}
  const cases = [
    ['正常 Cmd+D', fn(ev({code: 'KeyD', key: 'd', metaKey: true}), cfg), true],
    ['event.key 缺失', fn(ev({code: 'KeyD', metaKey: true}), cfg), true],
    ['config 缺 key', fn(ev({code: 'KeyD', metaKey: true}), {modifiers: ['metaKey'], code: 'KeyD'}), true],
    ['空事件', fn(ev({}), {modifiers: ['metaKey']}), false],
    ['config undefined', fn(ev({code: 'KeyA'}), undefined), false],
  ]
  let pass = 0
  for (const [name, got, want] of cases) {
    if (got === want) pass++
  }
  ok('isShortcutMatch: 边界输入不抛错且判定正确', pass === cases.length, `${pass}/${cases.length}`)
}

// ---- 5b. 平台自适应默认快捷键（Windows=Alt, macOS=Command）----
if (loaded) {
  const tab = get('Shared.DEFAULT_TAB_SHORTCUT')
  const search = get('Shared.DEFAULT_SEARCH_SHORTCUT')
  ok('Windows 默认切换键 Alt+E',
    tab.modifiers.length === 1 && tab.modifiers[0] === 'altKey' && tab.code === 'KeyE',
    JSON.stringify(tab))
  ok('Windows 默认搜索键 Alt+D',
    search.modifiers.length === 1 && search.modifiers[0] === 'altKey' && search.code === 'KeyD',
    JSON.stringify(search))
  // 迁移：旧 Command 默认值被判为 legacy，应回落到平台默认
  const legacy = get('Shared.isLegacyDefault')
  ok('旧 Command 默认值被识别为 legacy（触发迁移）',
    legacy({modifiers: ['metaKey'], key: 'e', code: 'KeyE'}, get('Shared.LEGACY_TAB_SHORTCUTS')) === true &&
    legacy({modifiers: ['metaKey'], key: 'd', code: 'KeyD'}, get('Shared.LEGACY_SEARCH_SHORTCUTS')) === true)
  // 用户自定义值不应被误判为 legacy
  ok('用户自定义快捷键不被误判为 legacy',
    legacy({modifiers: ['ctrlKey'], key: 'k', code: 'KeyK'}, get('Shared.LEGACY_TAB_SHORTCUTS')) === false)
}

// ---- 5c. macOS 平台走 Command 默认 ----
{
  try {
    const macCtx = vm.createContext({
      chrome, document, console,
      window: {focus() {}, addEventListener() {}},
      navigator: {platform: 'MacIntel', userAgent: 'Mozilla/5.0 Chrome/120 Safari/537.36'},
      URL, Map, Set, Promise, Object, Array, JSON, String, Number, Date, Math, RegExp, Error,
      setTimeout, clearTimeout,
    })
    // IS_MAC 在加载时求值，shared.js 必须先于 content.js
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'shared.js'), 'utf8'), macCtx, {filename: 'shared.js(mac)'})
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8'), macCtx, {filename: 'content.js(mac)'})
    const macTab = vm.runInContext('Shared.DEFAULT_TAB_SHORTCUT', macCtx)
    const macSearch = vm.runInContext('Shared.DEFAULT_SEARCH_SHORTCUT', macCtx)
    ok('macOS 默认切换键 Command+E',
      macTab.modifiers[0] === 'metaKey' && macTab.code === 'KeyE', JSON.stringify(macTab))
    ok('macOS 默认搜索键 Command+D',
      macSearch.modifiers[0] === 'metaKey' && macSearch.code === 'KeyD', JSON.stringify(macSearch))
  } catch (e) {
    ok('macOS 平台默认值', false, e.message)
  }
}

// ---- 6. safeUrl / safeImageSrc 白名单 ----
if (SearchUI) {
  // 提供一个带 getDefaultIcon 的 this，供 safeImageSrc 拒绝分支回退
  const self = {getDefaultIcon: () => SearchUI.prototype.getDefaultIcon.call({})}
  const safeUrl = (input) => SearchUI.prototype.safeUrl.call(self, input)
  const urlCases = [
    ['javascript:alert(1)', null], ['data:text/html,x', null], ['file:///etc/passwd', null],
    ['example.com', 'https://example.com/'], ['https://a.com/x?q=1', 'https://a.com/x?q=1'],
  ]
  let pass = 0
  for (const [input, want] of urlCases) if (safeUrl(input) === want) pass++
  ok('safeUrl: 危险协议拒绝 / 无协议补 https', pass === urlCases.length, `${pass}/${urlCases.length}`)

  const safeImage = (input) => SearchUI.prototype.safeImageSrc.call(self, input)
  ok('safeImageSrc: 放行扩展内置 favicon', safeImage('chrome-extension://abc/_favicon/?pageUrl=x').startsWith('chrome-extension://'))
  ok('safeImageSrc: 拒绝 javascript:', !safeImage('javascript:alert(1)').startsWith('javascript:'))
}

// ---- 7. normalizeUrlForMatch（抓误切：query 不同不应匹配）----
if (loaded) {
  const norm = bgGet('normalizeUrlForMatch')
  const pairs = [
    ['https://meoo.com/#/a', 'https://meoo.com/', true],
    ['https://MEOO.com/', 'https://meoo.com', true],
    ['https://meoo.com/page/', 'https://meoo.com/page', true],
    ['https://meoo.com/page?x=1', 'https://meoo.com/page?x=2', false],
  ]
  let pass = 0
  for (const [a, b, want] of pairs) if ((norm(a) === norm(b)) === want) pass++
  ok('normalizeUrlForMatch: hash/尾斜杠/大小写归一，query 不误切', pass === pairs.length, `${pass}/${pairs.length}`)
}

// ---- 8. isValidShortcut 形状校验（抓 sync 数据缺字段）----
for (const f of ['content.js', 'options.js']) {
  try {
    const c = vm.createContext({chrome, document, console, window: {focus() {}, addEventListener() {}}, navigator: {platform: 'Win32'}, URL, Map, Set, Promise, Object, Array, JSON, String, Number, Date, Math, RegExp, Error, setTimeout})
    // 两个脚本都引用 Shared，必须先加载共享脚本
    for (const dep of ['shared.js', f]) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, dep), 'utf8'), c, {filename: dep})
    }
    const valid = vm.runInContext('Shared.isValidShortcut', c)
    ok(`${f}: isValidShortcut 拒绝缺字段`,
      valid({modifiers: ['metaKey'], code: 'KeyD'}) === false && valid(null) === false &&
      valid({modifiers: ['metaKey'], key: 'd', code: 'KeyD'}) === true)
  } catch (e) {
    ok(`${f}: isValidShortcut 校验`, false, e.message)
  }
}

// ---- 8b. FUNC-02/03：共享脚本 shared.js 抽取 ----
{
  const read = (f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8') } catch { return '' } }
  const srcShared = read('shared.js')
  const srcContent = read('content.js')
  const srcOptions = read('options.js')
  const srcSearchUI = read('search-ui.js')

  let shared = null
  try { shared = get('Shared') } catch { /* noop */ }
  const KEYS = [
    'IS_MAC', 'DEFAULT_TAB_SHORTCUT', 'DEFAULT_SEARCH_SHORTCUT',
    'LEGACY_TAB_SHORTCUTS', 'LEGACY_SEARCH_SHORTCUTS', 'DEFAULT_ICON',
    'isLegacyDefault', 'isValidShortcut', 'shortcutsEqual',
  ]
  ok('Shared: 九个共享字段全部导出',
    !!shared && KEYS.every((k) => k in shared),
    shared ? KEYS.filter((k) => !(k in shared)).join(',') : 'Shared 未定义')

  const shape = (s) => !!s && typeof s === 'object' && !('display' in s) &&
    Array.isArray(s.modifiers) && typeof s.key === 'string' && typeof s.code === 'string'
  ok('Shared: 默认值/旧值/图标/工具函数形状正确（默认值无 display）',
    !!shared && shape(shared.DEFAULT_TAB_SHORTCUT) && shape(shared.DEFAULT_SEARCH_SHORTCUT) &&
    Array.isArray(shared.LEGACY_TAB_SHORTCUTS) && Array.isArray(shared.LEGACY_SEARCH_SHORTCUTS) &&
    typeof shared.IS_MAC === 'boolean' && typeof shared.DEFAULT_ICON === 'string' &&
    shared.DEFAULT_ICON.startsWith('data:image/svg+xml;base64,') &&
    ['isLegacyDefault', 'isValidShortcut', 'shortcutsEqual'].every((k) => typeof shared[k] === 'function'))

  const eq = shared && shared.shortcutsEqual
  ok('Shared.shortcutsEqual: 忽略 display/修饰键顺序，key/code 大小写不敏感',
    typeof eq === 'function' &&
    eq({modifiers: ['altKey', 'shiftKey'], key: 'E', code: 'KeyE', display: 'Alt + E'},
      {modifiers: ['shiftKey', 'altKey'], key: 'e', code: 'keye'}) === true &&
    eq({modifiers: ['altKey'], key: 'e', code: 'KeyE'},
      {modifiers: ['metaKey'], key: 'e', code: 'KeyE'}) === false)

  // 从 Shared 反推 base64，避免 check.mjs 里再存一份 546 字符副本
  const iconB64 = shared && typeof shared.DEFAULT_ICON === 'string'
    ? shared.DEFAULT_ICON.replace(/^data:image\/svg\+xml;base64,/, '') : ''
  for (const [name, src] of [['content.js', srcContent], ['options.js', srcOptions]]) {
    const banned = ['const IS_MAC =', 'function isValidShortcut', 'function isLegacyDefault', 'const DEFAULT_ICON =']
    if (iconB64) banned.push(iconB64)
    const hits = banned.filter((s) => src.includes(s))
    ok(`${name}: 共享常量/函数与图标 base64 已移除`, hits.length === 0, hits.map((s) => s.slice(0, 40)).join(','))
    ok(`${name}: 引用统一走 Shared.`, src.includes('Shared.'))
  }

  ok('DEFAULT_ICON base64 在 shared/content/search-ui 三文件只出现一次',
    !!iconB64 && [srcShared, srcContent, srcSearchUI].reduce((n, s) => n + s.split(iconB64).length - 1, 0) === 1)

  let jsOrder = []
  try { jsOrder = JSON.parse(read('manifest.json')).content_scripts?.[0]?.js || [] } catch { /* noop */ }
  const iShared = jsOrder.indexOf('shared.js')
  ok('manifest: 注入顺序 shared.js < search-ui.js < content.js',
    iShared === 0 && iShared < jsOrder.indexOf('search-ui.js') &&
    jsOrder.indexOf('search-ui.js') < jsOrder.indexOf('content.js'), jsOrder.join(','))
  const html = read('options.html')
  const iHtmlShared = html.indexOf('<script src="shared.js"></script>')
  const iHtmlOptions = html.indexOf('<script src="options.js"></script>')
  ok('options.html: shared.js 脚本先于 options.js',
    iHtmlShared >= 0 && iHtmlOptions >= 0 && iHtmlShared < iHtmlOptions,
    `shared=${iHtmlShared} options=${iHtmlOptions}`)

  try {
    ok('DEFAULT_ICON: Shared 与 SearchUI.getDefaultIcon 一致',
      !!shared && !!SearchUI && shared.DEFAULT_ICON === SearchUI.prototype.getDefaultIcon.call({}))
  } catch (e) {
    ok('DEFAULT_ICON: Shared 与 SearchUI.getDefaultIcon 一致', false, e.message)
  }
}

// ---- 9. locale 键一致（i18n 同步）----
try {
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/en/messages.json'), 'utf8'))
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/zh_CN/messages.json'), 'utf8'))
  const diff = Object.keys(en).filter((k) => !(k in zh)).concat(Object.keys(zh).filter((k) => !(k in en)))
  ok('locales: en/zh_CN 键一致', diff.length === 0, diff.join(','))
} catch (e) {
  ok('locales: 可读取', false, e.message)
}

// ---- 10. 起步集行为断言（UX-01/02/04、FUNC-05/01）----
const SRC_CONTENT = fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8')
const SRC_BACKGROUND = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8')

/** 可记录事件与子元素的最小 DOM stub（仅用于行为断言，不参与页面渲染） */
const findEl = (root, sel) => {
  const byId = sel.startsWith('#')
  const key = sel.slice(1)
  const match = (el) => (byId ? el.id === key : String(el.className).split(/\s+/).includes(key))
  for (const child of root.children || []) {
    if (match(child)) return child
    const hit = findEl(child, sel)
    if (hit) return hit
  }
  return null
}
let lastFocused = null
const makeEl = (tag = 'div') => {
  // 真实 DOM 里 className 与 classList 是同一份状态：统一在 classes Set 维护
  const classes = new Set()
  const el = {
    tagName: tag.toUpperCase(), id: '',
    // className 赋值与 classList 增删双向同步（产品代码两种写法都用到）
    get className() { return [...classes].join(' ') },
    set className(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)) },
    // 真实 DOM 的 innerHTML='' 会清空子节点，stub 同步该行为
    get innerHTML() { return this._html || '' },
    set innerHTML(v) { this._html = String(v); if (!this._html) this.children.length = 0 },
    style: {}, textContent: '', value: '', placeholder: '',
    listeners: {}, children: [],
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : !!force
        if (on) classes.add(c)
        else classes.delete(c)
        return on
      },
    },
    appendChild(child) { this.children.push(child); return child },
    attributes: {},
    setAttribute(k, v) { this.attributes[k] = String(v) },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
    removeEventListener() {},
    getElementById(id) { return findEl(this, `#${id}`) },
    querySelector(sel) { return findEl(this, sel) || makeEl() },
    attachShadow() { this.shadowRoot = makeEl('shadow'); return this.shadowRoot },
    scrollIntoView() {},
    focus() { lastFocused = this },
    blur() { if (lastFocused === this) lastFocused = null },
    contains() { return false },
  }
  return el
}
const keyEvent = (key, extra = {}) => Object.assign({
  key, code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
  preventDefault() { this.defaultPrevented = true },
}, extra)

const sampleTabs = [
  {id: 1, title: 'Alpha', url: 'https://a.com', active: true, lastAccessed: 300},
  {id: 2, title: 'Beta', url: 'https://b.com', lastAccessed: 200},
  {id: 3, title: 'Gamma', url: 'https://g.com', lastAccessed: 100},
]

/** 加载 content.js（可选一并加载 search-ui.js），提供可观测的 chrome / DOM 桩 */
const contentHarness = ({tabs = [], lastError, loadSearchUI = false, switchOk = true, favorites = [], onGetTabs = '', focusInIframe = false} = {}) => {
  lastFocused = null
  const sent = []
  const windowListeners = {}
  let onMessage = null
  let iframeFocused = !!focusInIframe
  let windowFocusCalls = 0
  const cch = {
    id: 'fake', lastError: undefined,
    onMessage: {addListener(fn) { onMessage = fn }}, onCommand: {addListener() {}},
    getURL: (p) => `chrome-extension://fake/${p}`,
    sendMessage(msg, cb) {
      sent.push(msg)
      if (typeof cb !== 'function') return
      if (msg.action === 'GET_TABS') {
        if (onGetTabs) vm.runInContext(onGetTabs, c)
        cch.lastError = lastError
        cb({tabs})
        cch.lastError = undefined
      } else if (msg.action === 'GET_ALL_TABS') {
        cb({tabs: []})
      } else if (msg.action === 'SWITCH_TAB') {
        cb({success: switchOk})
      } else if (msg.action === 'TOGGLE_FAVORITE') {
        const url = typeof msg.url === 'string' ? msg.url : ''
        const idx = favorites.indexOf(url)
        const isFavorite = idx < 0
        if (isFavorite) favorites.unshift(url)
        else favorites.splice(idx, 1)
        cb({favoriteUrls: favorites.slice(), isFavorite})
      }
    },
  }
  const chromeMock = {
    runtime: cch,
    storage: {
      sync: {get: (_k, cb) => cb && cb({})},
      onChanged: {addListener() {}},
      session: {get: () => Promise.resolve({}), set: () => Promise.resolve()},
    },
    i18n: {getMessage: (k) => k},
  }
  const documentMock = {
    body: makeEl('body'), listeners: {}, hidden: false,
    get activeElement() { return lastFocused },
    createElement: (tag) => makeEl(tag),
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
  }
  const c = vm.createContext({
    chrome: chromeMock, document: documentMock, console,
    window: {
      focus() { windowFocusCalls++; iframeFocused = false },
      addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn) },
      open: (...args) => openCalls.push(args),
    },
    navigator: {platform: 'Win32', userAgent: 'Chrome/120'},
    URL, Map, Set, Promise, Object, Array, JSON, String, Number, Date, Math, RegExp, Error,
    setTimeout, clearTimeout,
  })
  // 共享脚本必须最先加载：content.js / search-ui.js 均在顶层引用 Shared
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'shared.js'), 'utf8'), c, {filename: 'shared.js(test)'})
  if (loadSearchUI) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'search-ui.js'), 'utf8'), c, {filename: 'search-ui.js(test)'})
  }
  vm.runInContext(SRC_CONTENT, c, {filename: 'content.js(test)'})
  const h = {
    sent, favorites,
    run: (expr) => vm.runInContext(expr, c),
    container: () => vm.runInContext('overlayElement.shadowRoot.getElementById("switcher-container")', c),
    fireRuntime: (req) => onMessage && onMessage(req, {}, () => {}),
    fireWindow: (type) => (windowListeners[type] || []).forEach((fn) => fn()),
    fireDocument: (type, ev) => (documentMock.listeners[type] || []).forEach((fn) => fn(ev)),
    setHidden: (v) => { documentMock.hidden = !!v },
    focused: () => lastFocused,
    windowFocusCalls: () => windowFocusCalls,
    setIframeFocused: (v) => { iframeFocused = !!v },
    isIframeFocused: () => iframeFocused,
    fireKeyWhenFocused: (type, ev) => {
      if (iframeFocused) return false
      h.fireDocument(type, ev)
      return true
    },
    styleLink: () => vm.runInContext('overlayElement.shadowRoot.children[0]', c),
  }
  return h
}

// FUNC-02/03：content 侧危险协议回退必须使用共享图标
try {
  const h = contentHarness()
  ok('safeIconUrl: javascript: 回退 Shared.DEFAULT_ICON',
    h.run('safeIconUrl')('javascript:x') === get('Shared.DEFAULT_ICON'))
} catch (e) {
  ok('safeIconUrl: javascript: 回退 Shared.DEFAULT_ICON', false, e.message)
}

// UX-01：卡片 click 绑定 + 点击切换
try {
  const h = contentHarness({tabs: [{id: 11, title: 'A'}, {id: 22, title: 'B'}]})
  h.run('initOverlay()')
  h.run('showSwitcher()')
  const cards = h.run('overlayElement.shadowRoot.getElementById("switcher-list").children')
  const bound = cards.length === 2 && cards.every((el) => (el.listeners.click || []).length > 0)
  ok('UX-01: 每张切换卡片绑定 click handler', bound, `cards=${cards.length}`)
  let clicked = false
  if (bound) {
    cards[1].listeners.click[0]()
    clicked = h.sent.some((m) => m.action === 'SWITCH_TAB' && m.tabId === 22) &&
      h.run('isOverlayVisible') === false && h.container().classList.contains('hidden')
  }
  ok('UX-01: 点击卡片切到对应 tab 并关闭浮层', clicked)
} catch (e) {
  ok('UX-01: 卡片点击切换', false, e.message)
}

// UX-02：浮层可见时 Enter 确认；无选中项 no-op
try {
  const h = contentHarness({tabs: [{id: 11, active: true}, {id: 22}]})
  h.run('initOverlay()')
  h.run('showSwitcher()')
  const ev = keyEvent('Enter')
  h.run('handleKeydown')(ev)
  ok('UX-02: Enter 切到选中项并阻止默认行为',
    h.sent.some((m) => m.action === 'SWITCH_TAB' && m.tabId === 22) &&
    ev.defaultPrevented === true && h.run('isOverlayVisible') === false)
  h.run('tabsList = []')
  h.run('isOverlayVisible = true')
  h.sent.length = 0
  h.run('handleKeydown')(keyEvent('Enter'))
  ok('UX-02: 无选中项按 Enter 不发 SWITCH_TAB',
    !h.sent.some((m) => m.action === 'SWITCH_TAB'))
} catch (e) {
  ok('UX-02: Enter 确认', false, e.message)
}

// UX-04：两套 UI 互斥 + 搜索去重守卫
try {
  const h = contentHarness({tabs: [{id: 11}, {id: 22}], loadSearchUI: true})
  h.run('initOverlay()')
  h.run('showSwitcher()')
  const searchEv = () => keyEvent('d', {code: 'KeyD', altKey: true})
  h.run('handleKeydown')(searchEv())
  ok('UX-04: 搜索键唤起时先隐藏切换器',
    h.run('!!searchUI && searchUI.isVisible === true') &&
    h.run('isOverlayVisible') === false && h.container().classList.contains('hidden'))
  h.run('handleKeydown')(searchEv())
  ok('UX-04: 搜索 120ms 去重守卫仍生效', h.run('searchUI.isVisible') === true)
  h.sent.length = 0
  h.run('handleKeydown')(keyEvent('e', {code: 'KeyE', altKey: true}))
  ok('UX-04: 切换键唤起时先隐藏搜索面板',
    h.run('!!searchUI && searchUI.isVisible === false') &&
    h.run('isOverlayVisible') === true &&
    h.sent.some((m) => m.action === 'GET_TABS'))
} catch (e) {
  ok('UX-04: 两套 UI 互斥', false, e.message)
}

// FUNC-05：content 侧 GET_TABS 错误路径
try {
  const failedTabs = contentHarness({tabs: [{id: 1}], lastError: {message: 'boom'}})
  failedTabs.run('initOverlay()')
  failedTabs.run('showSwitcher()')
  ok('FUNC-05: GET_TABS lastError 时不弹浮层',
    failedTabs.run('isOverlayVisible') === false &&
    failedTabs.container().classList.contains('hidden'))
  const emptyTabs = contentHarness({tabs: []})
  emptyTabs.run('initOverlay()')
  emptyTabs.run('showSwitcher()')
  ok('FUNC-05: GET_TABS 空数组不弹浮层',
    emptyTabs.run('isOverlayVisible') === false &&
    emptyTabs.container().classList.contains('hidden'))
} catch (e) {
  ok('FUNC-05: content GET_TABS 错误路径', false, e.message)
}

// FUNC-05：background 侧 SWITCH_TAB 真实结果 + activateTab 兼容性
try {
  const bg = (() => {
    let onMessage = null
    const cch = {
      lastError: undefined,
      onMessage: {addListener(fn) { onMessage = fn }},
      onCommand: {addListener() {}}, sendMessage() {}, getURL: (p) => p,
    }
    const cm = {
      runtime: cch,
      commands: {onCommand: {addListener() {}}},
      storage: {
        sync: {get() {}},
        session: {get: () => Promise.resolve({}), set: () => Promise.resolve()},
        onChanged: {addListener() {}},
      },
      tabs: {
        onCreated: {addListener() {}},
        onUpdated: {addListener() {}}, onActivated: {addListener() {}}, onRemoved: {addListener() {}},
        query: (_q, cb) => cb([{id: 7, url: 'https://a.com', windowId: 1, active: true}]),
        create: (_p, cb) => cb && cb({id: 999}),
        update(tabId, _opts, cb) {
          if (tabId === 999) {
            cch.lastError = {message: 'No tab with id: 999'}
            if (cb) cb(undefined)
            cch.lastError = undefined
          } else if (cb) cb({id: tabId})
        },
        get: (tabId, cb) => cb({id: tabId, windowId: 1}),
      },
      windows: {WINDOW_ID_CURRENT: 1, update() {}},
      bookmarks: {getTree: (cb) => cb([]), search: () => Promise.resolve([])},
      history: {search: () => Promise.resolve([])},
      i18n: {getMessage: (k) => k},
    }
    const c = vm.createContext({
      chrome: cm, console, navigator: {platform: 'Win32'},
      URL, Map, Set, Promise, Object, Array, JSON, String, Number, Date, Math, RegExp, Error, setTimeout,
    })
    vm.runInContext(SRC_BACKGROUND, c, {filename: 'background.js(test)'})
    return {onMessage}
  })()
  let resp
  const ask = (request) => { bg.onMessage(request, {}, (r) => { resp = r }) }
  ask({action: 'SWITCH_TAB', tabId: 999})
  ok('FUNC-05: SWITCH_TAB 无效 tabId → success:false', resp && resp.success === false, JSON.stringify(resp))
  ask({action: 'SWITCH_TAB', tabId: 7})
  ok('FUNC-05: SWITCH_TAB 有效 tabId → success:true', resp && resp.success === true, JSON.stringify(resp))
  ask({action: 'SWITCH_TAB'})
  ok('FUNC-05: SWITCH_TAB 缺 tabId → success:false', resp && resp.success === false, JSON.stringify(resp))
  ask({action: 'SWITCH_OR_OPEN_URL', url: 'https://a.com'})
  ok('FUNC-05: activateTab 新签名兼容 SWITCH_OR_OPEN_URL', resp && resp.switched === true, JSON.stringify(resp))
} catch (e) {
  ok('FUNC-05: background SWITCH_TAB 结果', false, e.message)
}

// FUNC-01：版本一致性
try {
  const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')
  const top = (changelog.match(/^## 当前版本：v([\d.]+)/m) || [])[1]
  ok('FUNC-01: manifest 版本与 CHANGELOG 顶部一致',
    !!manifest && manifest.version === top,
    `manifest=${manifest ? manifest.version : '-'} changelog=${top || '-'}`)
} catch (e) {
  ok('FUNC-01: 版本一致性', false, e.message)
}

// ---- 10b. 批次 A 修复断言（UX-06 / FUNC-06 / FUNC-07 / FUNC-04 / FUNC-08 / UX-03 / UX-05）----
const SRC_SHARED = fs.readFileSync(path.join(ROOT, 'shared.js'), 'utf8')
const SRC_SEARCH_UI = fs.readFileSync(path.join(ROOT, 'search-ui.js'), 'utf8')
const SRC_OPTIONS = fs.readFileSync(path.join(ROOT, 'options.js'), 'utf8')
const SRC_HTML = fs.readFileSync(path.join(ROOT, 'options.html'), 'utf8')
const SRC_SEARCH_CSS = fs.readFileSync(path.join(ROOT, 'search.css'), 'utf8')

// UX-06：i18n 新键与硬编码清理
{
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/en/messages.json'), 'utf8'))
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/zh_CN/messages.json'), 'utf8'))
  const newKeys = ['needModifierKey', 'shortcutTabHint', 'shortcutSearchHint', 'engineUrlInvalid']
  ok('UX-06/FUNC-06: 四个新 i18n 键 en/zh 双写', newKeys.every((k) => !!en[k]?.message && !!zh[k]?.message))
  ok('UX-06: en 新文案无 CJK 字面量', newKeys.every((k) => !/[\u4e00-\u9fff]/.test(en[k]?.message || '')))
  ok('UX-06: 两处 hint 带 i18n id 且保留中文降级',
    SRC_HTML.includes('id="i18n-shortcutTabHint"') && SRC_HTML.includes('id="i18n-shortcutSearchHint"') &&
    /id="i18n-shortcutTabHint"[^>]*>[\s\S]*?[\u4e00-\u9fff]/.test(SRC_HTML) &&
    /id="i18n-shortcutSearchHint"[^>]*>[\s\S]*?[\u4e00-\u9fff]/.test(SRC_HTML))
  ok('UX-06: 录制提示改走 i18n，源码无硬编码提示',
    SRC_OPTIONS.includes("getMessage('needModifierKey')") && !SRC_OPTIONS.includes('请包含至少一个修饰键'))
  ok('UX-06: applyI18n 跳过 engineHint 且不用 innerHTML',
    SRC_OPTIONS.includes("'i18n-searchEngineHint'") && SRC_OPTIONS.includes('renderEngineHint') &&
    !/\.innerHTML\s*=/.test(SRC_OPTIONS))
  safeOk('FUNC-06: options.html 含 .status.error 红色样式', () =>
    /\.status\.error\s*\{[^}]*#b91c1c[^}]*#fef2f2/.test(SRC_HTML))
  safeOk('UX-03: search.css 已移除遮罩且保留限定作用域 .hidden', () =>
    !SRC_SEARCH_CSS.includes('#search-backdrop') &&
    !/z-index:\s*2147483646/.test(SRC_SEARCH_CSS) &&
    /#search-container\.hidden\s*\{[^}]*display:\s*none\s*!important/.test(SRC_SEARCH_CSS) &&
    !/(?:^|\n)\s*\.hidden\s*\{/.test(SRC_SEARCH_CSS))
}

/** options.js 沙箱：可观测 classList / storage.set / 定时器，i18n 读真实 en 文案 */
const optionsHarness = () => {
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/en/messages.json'), 'utf8'))
  const setCalls = []
  const timers = []
  const documentListeners = {}
  const els = {}
  const mk = (id) => {
    const classes = new Set()
    return {
      id, textContent: '', value: '', placeholder: '', style: {}, listeners: {}, children: [],
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : !!force
          if (on) classes.add(c)
          else classes.delete(c)
          return on
        },
        contains: (c) => classes.has(c),
      },
      appendChild(child) { this.children.push(child); return child },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
      querySelector(sel) { return els[sel.slice(1)] || null },
      focus() { this.focused = true }, blur() {},
    }
  }
  for (const id of [
    'recorder-tab', 'shortcut-display-tab', 'recorder-search', 'shortcut-display-search',
    'save', 'status', 'i18n-saved', 'search-engine-url', 'i18n-searchEngineHint',
  ]) els[id] = mk(id)
  const documentMock = {
    getElementById: (id) => els[id] || null,
    querySelectorAll: () => [],
    createElement: (tag) => mk(`created-${tag}`),
    createTextNode: (text) => ({nodeType: 3, textContent: String(text)}),
    addEventListener(type, fn) { (documentListeners[type] ||= []).push(fn) }, title: '',
  }
  const chromeMock = {
    i18n: {getMessage: (k) => (en[k] && en[k].message) || '', getUILanguage: () => 'en'},
    storage: {
      sync: {get: (_k, cb) => cb && cb({}), set: (data, cb) => { setCalls.push(data); if (cb) cb() }},
    },
  }
  const c = vm.createContext({
    chrome: chromeMock, document: documentMock, console,
    navigator: {platform: 'Win32', userAgent: 'Chrome/120'},
    URL, Map, Set, Promise, Object, Array, JSON, String, Number, Date, Math, RegExp, Error,
    setTimeout: (fn, ms) => { timers.push({fn, ms}); return timers.length }, clearTimeout: () => {},
  })
  vm.runInContext(SRC_SHARED, c, {filename: 'shared.js(test)'})
  vm.runInContext(SRC_OPTIONS, c, {filename: 'options.js(test)'})
  return {
    els, setCalls, timers, en,
    run: (expr) => vm.runInContext(expr, c),
    clickSave: () => els.save.listeners.click[0](),
    fireDocument: (type, ev) => (documentListeners[type] || []).forEach((fn) => fn(ev)),
  }
}

safeOk('UX-06: applyI18n 把 %s 重建为 span.kbd-key', () => {
  const h = optionsHarness()
  const hint = h.els['i18n-searchEngineHint']
  const spans = hint.children.filter((n) => n.className === 'kbd-key')
  const texts = hint.children.filter((n) => n.nodeType === 3)
  return [
    spans.length === 1 && spans[0].textContent === '%s' &&
    texts.some((n) => n.textContent.includes('placeholder')),
    `spans=${spans.length} texts=${texts.length}`,
  ]
})

safeOk('FUNC-06: isValidEngineUrl 用例表', () => {
  const valid = optionsHarness().run('isValidEngineUrl')
  const cases = [
    ['', true], ['https://a.com/?q=%s', true], ['https://%s.example.com', true],
    ['https://a.com/?q=x', false], ['javascript:alert(%s)', false], ['https://', false],
  ]
  const bad = cases.filter(([input, want]) => valid(input) !== want)
  return [bad.length === 0, JSON.stringify(bad)]
})

safeOk('FUNC-06: showStatus 错误态/成功态与 2s 定时器', () => {
  const h = optionsHarness()
  h.run('showStatus')('oops', true)
  const err = h.els.status.classList.contains('error') && h.els.status.classList.contains('show') &&
    h.els['i18n-saved'].textContent === 'oops' && h.timers.some((t) => t.ms === 2000)
  h.run('showStatus')('done', false)
  const okState = !h.els.status.classList.contains('error') && h.els['i18n-saved'].textContent === 'done'
  return [err && okState, `err=${err} ok=${okState}`]
})

safeOk('FUNC-06: 非法引擎 URL 不写 sync 且聚焦输入框', () => {
  const h = optionsHarness()
  h.els['search-engine-url'].value = 'https://a.com/?q=x'
  h.clickSave()
  return [
    h.setCalls.length === 0 && h.els['search-engine-url'].focused === true &&
    h.els['i18n-saved'].textContent === h.en.engineUrlInvalid.message &&
    h.els.status.classList.contains('error'),
    `setCalls=${h.setCalls.length}`,
  ]
})

safeOk('FUNC-06: 合法引擎 URL 写 sync 并提示成功', () => {
  const h = optionsHarness()
  h.els['search-engine-url'].value = 'https://a.com/?q=%s'
  h.clickSave()
  return [
    h.setCalls.length === 1 && h.setCalls[0].searchEngineUrl === 'https://a.com/?q=%s' &&
    h.els['i18n-saved'].textContent === h.en.saved.message && !h.els.status.classList.contains('error'),
    `setCalls=${h.setCalls.length}`,
  ]
})

safeOk('FUNC-07: isUrl 锚定结尾用例表', () => {
  const isUrl = SearchUI.prototype.isUrl.bind({})
  const cases = [
    ['https://example.com', true], ['http://a.com:8080/p?q=1', true],
    ['EXAMPLE.COM', true], ['sub.example.com:8080/a/b?q=1', true], ['  example.com  ', true],
    ['', false], ['   ', false], ['example.com extra', false], ['https://example.com/x y', false],
    ['javascript:alert(1)', false], ['https://', false], ['a.b', false], ['foo', false],
  ]
  const bad = cases.filter(([input, want]) => isUrl(input) !== want)
  return [bad.length === 0, JSON.stringify(bad)]
})

safeOk('FUNC-04: history 项走 SWITCH_OR_OPEN_URL，不调 window.open', () => {
  sentMessages.length = 0
  openCalls.length = 0
  const self = {
    items: [{type: 'history', id: 1, url: 'https://h.com/x'}], selectedIndex: 0,
    safeUrl: SearchUI.prototype.safeUrl, hide() {},
  }
  SearchUI.prototype.executeAction.call(self)
  return [
    sentMessages.some((m) => m.action === 'SWITCH_OR_OPEN_URL' && m.url === 'https://h.com/x') && openCalls.length === 0,
    `${JSON.stringify(sentMessages)} opens=${openCalls.length}`,
  ]
})

safeOk('FUNC-04: 用户手输 url 项仍用 window.open', () => {
  sentMessages.length = 0
  openCalls.length = 0
  const self = {
    items: [{type: 'url', url: 'https://u.com'}], selectedIndex: 0,
    safeUrl: SearchUI.prototype.safeUrl, hide() {},
  }
  SearchUI.prototype.executeAction.call(self)
  return [openCalls.length === 1 && !sentMessages.some((m) => m.action === 'SWITCH_OR_OPEN_URL'), `opens=${JSON.stringify(openCalls)}`]
})

safeOk('FUNC-06: 搜索引擎旧数据缺 %s 时回退默认 URL', () => {
  sentMessages.length = 0
  openCalls.length = 0
  const self = {
    items: [{type: 'search-engine', url: 'hi'}], selectedIndex: 0,
    safeUrl: SearchUI.prototype.safeUrl, hide() {}, saveRecentSearch() {},
  }
  try {
    storageReply = {searchEngineUrl: 'https://old.example/?q=abc'}
    SearchUI.prototype.executeAction.call(self)
    const badString = openCalls.length === 1 && openCalls[0][0].includes('google.com/search?q=hi')
    openCalls.length = 0
    storageReply = {searchEngineUrl: {bad: 'shape'}}
    SearchUI.prototype.executeAction.call(self)
    const badShape = openCalls.length === 1 && openCalls[0][0].includes('google.com/search?q=hi')
    return [badString && badShape, JSON.stringify(openCalls)]
  } finally {
    storageReply = {}
  }
})

safeOk('FUNC-08: 去重常量/repeat 守卫已落地', () =>
  SRC_CONTENT.includes('const SEARCH_TOGGLE_DEDUPE_MS = 120') &&
  SRC_CONTENT.includes('if (event.repeat) return') &&
  /function tryToggleSearch\(\)/.test(SRC_CONTENT) &&
  !/function toggleSearchUI\(\)\s*\{\s*lastSearchToggleAt/.test(SRC_CONTENT))

safeOk('FUNC-08: tryToggleSearch 两入口互抑制', () => {
  const h = contentHarness()
  h.run('lastSearchToggleAt = 0')
  h.run('__toggleCalls = 0')
  h.run('toggleSearchUI = function () { __toggleCalls++ }')
  const first = h.run('tryToggleSearch()')
  const second = h.run('tryToggleSearch()')
  h.fireRuntime({action: 'TOGGLE_SEARCH'})
  const calls = h.run('__toggleCalls')
  return [first === true && second === false && calls === 1, `first=${first} second=${second} calls=${calls}`]
})

safeOk('FUNC-08: event.repeat 不触发切换/搜索', () => {
  const h = contentHarness()
  h.run('lastSearchToggleAt = 0')
  h.run('__toggleCalls = 0')
  h.run('toggleSearchUI = function () { __toggleCalls++ }')
  h.run('handleKeydown')(keyEvent('d', {code: 'KeyD', altKey: true, repeat: true}))
  h.run('handleKeydown')(keyEvent('e', {code: 'KeyE', altKey: true, repeat: true}))
  const calls = h.run('__toggleCalls')
  return [calls === 0 && h.run('isOverlayVisible') === false, `calls=${calls}`]
})

/** search-ui.js 沙箱：可观测 document 监听、搜索请求与可控防抖定时器 */
const searchUIHarness = ({
  tabs = [], recentTerms = [], history = [], holdGetAllTabs = false, holdSearch = false,
} = {}) => {
  const root = makeEl('div')
  const sent = []
  const opens = []
  const sessionStore = {recentSearchTerms: recentTerms.slice()}
  const documentListeners = {}
  const pendingGetAllTabs = []
  const pendingSearch = []
  let timers = []
  let nextTimerId = 1
  const fakeSetTimeout = (fn, delay) => {
    const id = nextTimerId++
    timers.push({id, at: Date.now() + (Number(delay) || 0), fn})
    return id
  }
  const fakeClearTimeout = (id) => { timers = timers.filter((t) => t.id !== id) }
  const tick = async (ms = 0) => {
    const target = Date.now() + ms
    for (;;) {
      const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (!due) break
      timers = timers.filter((t) => t !== due)
      due.fn()
      await Promise.resolve()
    }
  }
  const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
  const chromeMock = {
    id: 'fake',
    runtime: {
      getURL: (p) => `chrome-extension://fake/${String(p).replace(/^\//, '')}`,
      sendMessage: (msg, cb) => {
        sent.push(msg)
        if (msg.action === 'GET_ALL_TABS') {
          const response = {tabs: tabs.slice(), history: history.slice()}
          if (holdGetAllTabs) pendingGetAllTabs.push(cb)
          else if (cb) cb(response)
        } else if (msg.action === 'SEARCH') {
          const response = {tabs: tabs.slice(), bookmarks: [], history: []}
          if (holdSearch) pendingSearch.push(cb)
          else if (cb) cb(response)
        } else if (cb) cb({})
      },
      onMessage: {addListener() {}},
    },
    i18n: {getMessage: (k) => k, getUILanguage: () => 'en'},
    storage: {
      sync: {get: (_k, cb) => cb && cb({})},
      session: {
        get: (key) => Promise.resolve({[key]: sessionStore[key]}),
        set: (obj) => { Object.assign(sessionStore, obj); return Promise.resolve() },
      },
    },
  }
  const c = vm.createContext({
    chrome: chromeMock,
    document: {
      createElement: (tag) => makeEl(tag), createElementNS: () => makeEl(),
      addEventListener(type, fn) { (documentListeners[type] ||= []).push(fn) }, body: root,
    },
    console,
    window: {focus() {}, open: (...args) => opens.push(args), addEventListener() {}},
    navigator: {platform: 'Win32', userAgent: 'Chrome/120', language: 'en'},
    URL, Map, Set, Promise, Object, Array, JSON, String, Number, Date, Math, RegExp, Error,
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
  })
  vm.runInContext(SRC_SHARED, c, {filename: 'shared.js(test)'})
  vm.runInContext(SRC_SEARCH_UI, c, {filename: 'search-ui.js(test)'})
  const ui = vm.runInContext('new SearchUI(document.body)', c)
  return {
    root, ui, sent, opens, sessionStore, documentListeners, flush, tick,
    fireDocument: (type, ev) => (documentListeners[type] || []).forEach((fn) => fn(ev)),
    fireInput: (value, extra = {}) => (ui.input.listeners.input || []).forEach((fn) => fn({target: {value}, ...extra})),
    fireComposition: (type, value, extra = {}) => {
      ui.input.value = value
      const ev = {target: {value}, ...extra}
      ;(ui.input.listeners[type] || []).forEach((fn) => fn(ev))
      return ev
    },
    fireKeydown: (key, extra = {}) => {
      const ev = keyEvent(key, extra)
      ;(ui.input.listeners.keydown || []).forEach((fn) => fn(ev))
      return ev
    },
    releaseGetAllTabs: (response = {tabs: tabs.slice(), history: history.slice()}) => {
      const cb = pendingGetAllTabs.shift()
      if (cb) cb(response)
    },
    releaseSearch: (response = {tabs: tabs.slice(), bookmarks: [], history: []}) => {
      const cb = pendingSearch.shift()
      if (cb) cb(response)
    },
  }
}

safeOk('UX-03: 搜索面板不创建遮罩元素', () => {
  const h = searchUIHarness()
  return [
    h.root.children.every((el) => el.id !== 'search-backdrop') && !SRC_SEARCH_UI.includes('search-backdrop'),
    `children=${h.root.children.map((el) => el.id).join(',')}`,
  ]
})

safeOk('UX-03: 扩展失效时 document ESC 不关闭搜索且不抛错', () => {
  const h = contentHarness({loadSearchUI: true})
  h.run('initOverlay()')
  h.run('toggleSearchUI()')
  h.run('isExtensionAlive = () => false')
  const ev = keyEvent('Escape')
  h.fireDocument('keydown', ev)
  return [
    h.run('searchUI.isVisible') === true && ev.defaultPrevented !== true,
    `visible=${h.run('searchUI.isVisible')} prevented=${ev.defaultPrevented}`,
  ]
})

safeOk('UX-03: 任意焦点下 Escape 关闭搜索面板', () => {
  const h = contentHarness({tabs: sampleTabs, loadSearchUI: true})
  h.run('initOverlay()')
  h.run('toggleSearchUI()')
  h.run('document.body.focus()')
  const focusedOutside = h.focused() !== h.run('searchUI.input')
  const ev = keyEvent('Escape')
  h.fireDocument('keydown', ev)
  const visible = h.run('searchUI.isVisible')
  return [
    focusedOutside && visible === false &&
    h.run('searchUI.container.classList.contains("hidden")') === true &&
    ev.defaultPrevented === true && !h.sent.some((m) => m.action === 'SWITCH_TAB'),
    `focusOutside=${focusedOutside} visible=${visible} prevented=${ev.defaultPrevented}`,
  ]
})

safeOk('UX-03: 搜索面板 Escape 单一入口（input 级无重复监听，SearchUI 不自行注册 document 监听）', () => {
  const h = searchUIHarness()
  const inputEsc = (h.ui.input.listeners.keydown || []).some((fn) => fn.toString().includes('Escape'))
  return [
    !SRC_SEARCH_UI.includes("e.key === 'Escape'") &&
    !('keydown' in h.documentListeners) && !inputEsc,
    `inputEsc=${inputEsc} documentListeners=${Object.keys(h.documentListeners).join(',')}`,
  ]
})

safeOk('UX-03: 搜索 ESC 与切换器 ESC 优先级/互斥', () => {
  const h = contentHarness({tabs: sampleTabs, loadSearchUI: true})
  h.run('initOverlay()')
  h.run('toggleSearchUI()')
  h.sent.length = 0
  h.fireDocument('keydown', keyEvent('Escape'))
  const searchClosed = h.run('searchUI.isVisible') === false && h.run('isOverlayVisible') === false &&
    !h.sent.some((m) => m.action === 'SWITCH_TAB')
  h.run('lastSwitchToggleAt = 0')
  h.run('handleKeydown')(keyEvent('e', {code: 'KeyE', altKey: true}))
  const switchShown = h.run('isOverlayVisible') === true && h.run('searchUI.isVisible') === false
  h.sent.length = 0
  h.fireDocument('keydown', keyEvent('Escape'))
  const switchClosed = h.run('isOverlayVisible') === false &&
    h.run('searchUI.isVisible') === false && !h.sent.some((m) => m.action === 'SWITCH_TAB')
  return [
    searchClosed && switchShown && switchClosed,
    `searchClosed=${searchClosed} switchShown=${switchShown} switchClosed=${switchClosed}`,
  ]
})

safeOk('清理: 切换器打开途中切到搜索，过期 GET_TABS 不叠加', () => {
  const h = contentHarness({tabs: sampleTabs, loadSearchUI: true, onGetTabs: 'toggleSearchUI()'})
  h.run('initOverlay()')
  h.run('toggleSearchUI()')
  h.run('showSwitcher()')
  return [
    h.run('isOverlayVisible') === false && h.run('searchUI.isVisible') === true &&
    h.container().classList.contains('hidden'),
    `switcher=${h.run('isOverlayVisible')} search=${h.run('searchUI.isVisible')}`,
  ]
})

safeOk('UX-05: blur/visibilitychange 关闭两套 UI 且不切 tab', () => {
  const h = contentHarness({tabs: [{id: 1}], loadSearchUI: true})
  h.run('initOverlay()')
  h.run('showSwitcher()')
  h.run('toggleSearchUI()')
  h.fireWindow('blur')
  const afterBlur = h.run('isOverlayVisible') === false && h.run('searchUI.isVisible') === false &&
    !h.sent.some((m) => m.action === 'SWITCH_TAB')
  h.run('initOverlay()')
  h.run('showSwitcher()')
  h.sent.length = 0
  h.setHidden(true)
  h.fireDocument('visibilitychange')
  const afterVis = h.run('isOverlayVisible') === false && !h.sent.some((m) => m.action === 'SWITCH_TAB')
  return [afterBlur && afterVis, `blur=${afterBlur} vis=${afterVis}`]
})

// ---- 10c. 批次 B 新功能断言（NEW-01 / NEW-02 / NEW-03 / NEW-04）----
const SRC_STYLE = fs.readFileSync(path.join(ROOT, 'style.css'), 'utf8')
const SRC_AGENTS = fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8')
{
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/en/messages.json'), 'utf8'))
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/zh_CN/messages.json'), 'utf8'))
  const newKeys = ['favoriteToggle', 'searchAgain', 'shortcutConflict']
  ok('批次B: 三个留存 i18n 键 en/zh 双写且 en 无 CJK，过滤键已删除',
    newKeys.every((k) => !!en[k]?.message && !!zh[k]?.message && !/[\u4e00-\u9fff]/.test(en[k].message)) &&
    !('switcherFilterPlaceholder' in en) && !('switcherNoMatch' in en) &&
    !('switcherFilterPlaceholder' in zh) && !('switcherNoMatch' in zh))
  ok('批次B: AGENTS.md 记录 TOGGLE_FAVORITE 与搜索结果不可固定的限制',
    SRC_AGENTS.includes('TOGGLE_FAVORITE') &&
    /搜索结果[\s\S]{0,80}固定/.test(SRC_AGENTS))
  safeOk('清理: style.css 无过滤框/空结果样式但保留固定星标', () =>
    !SRC_STYLE.includes('#switcher-filter') && !SRC_STYLE.includes('.tab-empty') && SRC_STYLE.includes('.fav-pin'))
}

/** background.js 沙箱：可注入 favorites、书签树、有状态 session，并模拟 tabs 事件与队列收敛 */
const backgroundHarness = ({
  tabs = [], favorites = [], brokenSyncGet = false, bookmarkNodes = [],
  captureResult, captureError, captureHook, holdCapture = false,
  historyItems = [], historyError = null,
} = {}) => {
  let onMessage = null
  let onCreated = null
  let onUpdated = null
  let onActivated = null
  let onRemoved = null
  const store = {favoriteTabUrls: favorites.slice()}
  const sessionStore = {}
  const liveTabs = tabs.map((t) => ({...t}))
  let nextTabId = Math.max(0, ...liveTabs.map((t) => Number(t.id) || 0)) + 1
  const cloneSession = (key) => JSON.parse(JSON.stringify(sessionStore[key]))
  const cch = {
    lastError: undefined,
    onMessage: {addListener(fn) { onMessage = fn }},
    onCommand: {addListener() {}}, sendMessage() {}, getURL: (p) => p,
  }
  const captureCalls = []
  const historyCalls = []
  const captureCfg = {result: captureResult, error: captureError, hook: captureHook, hold: holdCapture}
  let releasePendingCapture = null
  const releaseCapture = () => {
    if (releasePendingCapture) {
      const fn = releasePendingCapture
      releasePendingCapture = null
      fn()
    }
  }
  const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve() }
  // 由 now 驱动的可控假时钟：execute 期间 background.js 的 setTimeout/Date.now 全走这里
  let now = 0
  let timers = []
  let nextTimerId = 1
  const fakeSetTimeout = (fn, delay) => {
    const id = nextTimerId++
    timers.push({id, at: now + (Number(delay) || 0), fn})
    return id
  }
  const fakeClearTimeout = (id) => { timers = timers.filter((t) => t.id !== id) }
  class FakeDate extends Date {
    static now() { return now }
  }
  const cm = {
    runtime: cch,
    commands: {onCommand: {addListener() {}}},
    storage: {
      sync: {
        get: (key, cb) => {
          if (brokenSyncGet) return undefined
          const value = typeof key === 'string' ? {[key]: store[key]} : {...store}
          if (cb) cb(value)
          return Promise.resolve(value)
        },
        set: (obj, cb) => { Object.assign(store, obj); if (cb) cb(); return Promise.resolve() },
      },
      session: {
        // 深拷贝以对齐 chrome.storage.session.get 的快照语义，避免共享 order/entries 引用掩盖竞态
        get: (key) => Promise.resolve(typeof key === 'string'
          ? (key in sessionStore ? {[key]: cloneSession(key)} : {})
          : Object.fromEntries(Object.keys(sessionStore).map((k) => [k, cloneSession(k)]))),
        set: (obj) => { Object.assign(sessionStore, obj); return Promise.resolve() },
      },
      onChanged: {addListener() {}},
    },
    tabs: {
      onCreated: {addListener(fn) { onCreated = fn }},
      onUpdated: {addListener(fn) { onUpdated = fn }},
      onActivated: {addListener(fn) { onActivated = fn }},
      onRemoved: {addListener(fn) { onRemoved = fn }},
      // 异步返回且在实际读取时取 liveTabs：对齐真实 chrome.tabs.query 与 onRemoved 的时序
      query: (q, cb) => Promise.resolve().then(() => {
        let list = liveTabs.map((t) => ({...t}))
        if (q && typeof q === 'object') {
          if (q.windowId != null) list = list.filter((t) => (t.windowId ?? 1) === q.windowId)
          else if (q.currentWindow) list = list.filter((t) => (t.windowId ?? 1) === 1)
          if (q.active !== undefined) list = list.filter((t) => !!t.active === !!q.active)
          if (q.id != null) list = list.filter((t) => t.id === q.id)
        }
        if (cb) cb(list)
        return list
      }),
      captureVisibleTab: (windowId, options) => {
        const activeTab = liveTabs.find((t) => t.active === true &&
          (windowId == null || (t.windowId ?? 1) === windowId))
        const call = {windowId, options, tabId: activeTab ? activeTab.id : null, at: now}
        captureCalls.push(call)
        return (async () => {
          if (captureCfg.hook) captureCfg.hook(call, activeTab)
          if (captureCfg.hold) {
            await new Promise((resolve) => { releasePendingCapture = resolve })
          }
          await Promise.resolve()
          if (captureCfg.error) throw captureCfg.error
          const res = captureCfg.result !== undefined ? captureCfg.result : `data:image/jpeg;base64,cap-${call.tabId}`
          return typeof res === 'function' ? res(call.tabId) : res
        })()
      },
      create: (props, cb) => {
        const tab = {
          id: nextTabId++, url: props.url, title: '',
          active: true, index: liveTabs.length, windowId: 1,
        }
        liveTabs.push(tab)
        if (cb) cb({...tab})
        if (onCreated) onCreated({...tab})
        return Promise.resolve({...tab})
      },
      update: (tabId, opts, cb) => {
        const tab = liveTabs.find((t) => t.id === tabId)
        if (tab && opts && 'active' in opts) tab.active = !!opts.active
        const res = tab ? {...tab} : undefined
        if (cb) cb(res)
        return Promise.resolve(res)
      },
      get: (tabId, cb) => {
        const tab = liveTabs.find((t) => t.id === tabId) || {id: tabId, windowId: 1}
        const res = {...tab}
        if (cb) cb(res)
        return Promise.resolve(res)
      },
    },
    windows: {WINDOW_ID_CURRENT: 1, update() {}},
    bookmarks: {getTree: (cb) => cb && cb(bookmarkNodes), search: () => Promise.resolve([])},
    history: {
      search: (q) => {
        historyCalls.push(q)
        return historyError ? Promise.reject(historyError) : Promise.resolve(historyItems.map((h) => ({...h})))
      },
    },
    i18n: {getMessage: (k) => k},
  }
  let context = null
  const install = () => {
    timers = []
    releasePendingCapture = null
    context = vm.createContext({
      chrome: cm, console, navigator: {platform: 'Win32'},
      URL, Map, Set, Promise, Object, Array, JSON, String, Number, Date: FakeDate,
      Math, RegExp, Error, setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
    })
    vm.runInContext(SRC_BACKGROUND, context, {filename: 'background.js(test)'})
  }
  install()
  const whitebox = (name) => vm.runInContext(`typeof ${name} === 'function' ? ${name} : null`, context)
  const handle = {
    store, sessionStore, liveTabs, captureCalls, captureCfg, historyCalls,
    ask: (request) => new Promise((resolve) => {
      // 未实现的 action 不回包时也要收敛，避免红阶段 top-level await 挂住（用外层真实定时器）
      const timer = setTimeout(() => resolve(undefined), 50)
      onMessage(request, {}, (r) => { clearTimeout(timer); resolve(r) })
    }),
    flush,
    tick: async (ms = 0) => {
      const target = now + ms
      for (;;) {
        const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0]
        if (!due) break
        timers = timers.filter((t) => t !== due)
        now = Math.max(now, due.at)
        due.fn()
        await flush()
      }
      now = target
      await flush()
    },
    restartWorker: () => install(),
    releaseCapture,
    setCaptureOptions: (opts) => Object.assign(captureCfg, opts),
    fireCreated: (tab) => onCreated && onCreated(tab),
    fireUpdated: (tabId, changeInfo, tab) => onUpdated && onUpdated(tabId, changeInfo, tab),
    fireActivated: (activeInfo) => {
      const wid = activeInfo && activeInfo.windowId != null ? activeInfo.windowId : null
      for (const t of liveTabs) {
        if (wid == null || (t.windowId ?? 1) === wid) t.active = false
      }
      const target = liveTabs.find((t) => t.id === activeInfo?.tabId)
      if (target) {
        target.active = true
        target.lastAccessed = now
      }
      if (onActivated) onActivated(activeInfo)
    },
    fireRemoved: (tabId, info) => {
      const idx = liveTabs.findIndex((t) => t.id === tabId)
      if (idx >= 0) liveTabs.splice(idx, 1)
      if (onRemoved) onRemoved(tabId, info || {})
    },
    setTabUrl: (tabId, url, title) => {
      const tab = liveTabs.find((t) => t.id === tabId)
      if (!tab) return null
      if (url !== undefined) tab.url = url
      if (title !== undefined) tab.title = title
      return {...tab}
    },
    get cacheScreenshot() { return whitebox('cacheScreenshot') },
    get parseScreenshotCache() { return whitebox('parseScreenshotCache') },
    get getProtectedTabIds() { return whitebox('getProtectedTabIds') },
  }
  return handle
}

await safeOkAsync('NEW-03: GET_TABS 固定项优先且带 favorite 标记', async () => {
  const bg = backgroundHarness({tabs: sampleTabs, favorites: ['https://b.com/']})
  const r = await bg.ask({action: 'GET_TABS'})
  const order = r.tabs.map((t) => t.id).join(',')
  return [
    order === '2,1,3' && r.tabs.every((t) => typeof t.favorite === 'boolean') &&
    r.tabs[0].favorite === true && r.tabs[1].favorite === false,
    `order=${order}`,
  ]
})

await safeOkAsync('NEW-03: TOGGLE_FAVORITE 增删与归一化去重', async () => {
  const bg = backgroundHarness({tabs: sampleTabs})
  const added = await bg.ask({action: 'TOGGLE_FAVORITE', url: 'https://a.com'})
  const removed = await bg.ask({action: 'TOGGLE_FAVORITE', url: 'https://a.com/'})
  return [
    added.isFavorite === true && added.favoriteUrls.join(',') === 'https://a.com/' &&
    removed.isFavorite === false && removed.favoriteUrls.length === 0 &&
    bg.store.favoriteTabUrls.length === 0,
    `${JSON.stringify(added)} ${JSON.stringify(removed)}`,
  ]
})

await safeOkAsync('NEW-03: sync.get 无返回值时 GET_TABS 仍正常（旧夹具防御）', async () => {
  const bg = backgroundHarness({tabs: sampleTabs, brokenSyncGet: true})
  const r = await bg.ask({action: 'GET_TABS'})
  return [r.tabs.length === 3 && r.tabs.every((t) => t.favorite === false), `n=${r.tabs?.length}`]
})

// ---- 10e. PIN-01~14：SPA 路由下书签名锁定（显式 provenance + 规范化自动落锁）----
const PIN_BOOKMARK = {title: '我的工作台', url: 'https://app.example.com/'}

/** 模拟「点书签打开 → SPA 改 URL/title → 打开切换器」完整链路 */
const runSpaScenario = async (spaUrl, spaTitle) => {
  const bg = backgroundHarness({bookmarkNodes: [PIN_BOOKMARK]})
  const open = await bg.ask({action: 'SWITCH_OR_OPEN_URL', url: PIN_BOOKMARK.url, bookmarkTitle: PIN_BOOKMARK.title})
  const tab = bg.liveTabs[bg.liveTabs.length - 1]
  if (!tab) return {open, title: null, pinned: null, pageTitle: null}
  const changed = bg.setTabUrl(tab.id, spaUrl, spaTitle)
  bg.fireUpdated(tab.id, {url: spaUrl, status: 'complete'}, changed)
  await bg.flush()
  const r = await bg.ask({action: 'GET_TABS'})
  return {
    open,
    title: r?.tabs?.[0]?.bookmarkTitle ?? null,
    pageTitle: r?.tabs?.[0]?.title ?? null,
    pinned: bg.sessionStore.tabBookmarkTitles?.[String(tab.id)] ?? null,
  }
}

await safeOkAsync('PIN-01: 书签打开后 SPA 改 hash 与标题仍显示书签名', async () => {
  const r = await runSpaScenario('https://app.example.com/#/dashboard', 'Dashboard')
  return [
    r.title === '我的工作台' && r.pinned === '我的工作台' && r.pageTitle === 'Dashboard',
    JSON.stringify(r),
  ]
})

await safeOkAsync('PIN-02: SPA 改 pathname 路由仍显示书签名（显式 provenance）', async () => {
  const r = await runSpaScenario('https://app.example.com/workspace/42', 'Workspace 42')
  return [
    r.title === '我的工作台' && r.pinned === '我的工作台' && r.pageTitle === 'Workspace 42',
    JSON.stringify(r),
  ]
})

safeOk('PIN-03: search-ui.js bookmark 项带 bookmarkTitle，history 项不带', () => {
  sentMessages.length = 0
  openCalls.length = 0
  const self = {
    items: [{type: 'bookmark', title: ' 我的工作台 ', url: 'https://app.example.com/'}],
    selectedIndex: 0, safeUrl: SearchUI.prototype.safeUrl, hide() {},
  }
  SearchUI.prototype.executeAction.call(self)
  const bm = sentMessages.find((m) => m.action === 'SWITCH_OR_OPEN_URL')
  sentMessages.length = 0
  self.items = [{type: 'history', title: '历史页', url: 'https://h.com/x'}]
  SearchUI.prototype.executeAction.call(self)
  const hist = sentMessages.find((m) => m.action === 'SWITCH_OR_OPEN_URL')
  return [
    !!bm && bm.bookmarkTitle === '我的工作台' && !!hist && !('bookmarkTitle' in hist),
    `bm=${JSON.stringify(bm)} hist=${JSON.stringify(hist)}`,
  ]
})

await safeOkAsync('PIN-04: onUpdated(status:complete) 对未锁定 tab 按书签 URL 自动落锁', async () => {
  const bg = backgroundHarness({
    tabs: [{id: 1, url: 'https://a.com', title: 'A'}],
    bookmarkNodes: [{title: '站点A', url: 'https://a.com'}],
  })
  bg.fireUpdated(1, {status: 'complete'}, {...bg.liveTabs[0]})
  await bg.flush()
  return [
    bg.sessionStore.tabBookmarkTitles?.['1'] === '站点A',
    `pinned=${JSON.stringify(bg.sessionStore.tabBookmarkTitles)}`,
  ]
})

await safeOkAsync('PIN-05: onCreated 对命中书签的 tab 自动落锁', async () => {
  const bg = backgroundHarness({bookmarkNodes: [{title: '站点A', url: 'https://a.com'}]})
  bg.fireCreated({id: 5, url: 'https://a.com'})
  await bg.flush()
  return [
    bg.sessionStore.tabBookmarkTitles?.['5'] === '站点A',
    `pinned=${JSON.stringify(bg.sessionStore.tabBookmarkTitles)}`,
  ]
})

await safeOkAsync('PIN-06: 尾斜杠差异 https://a.com 书签 ↔ https://a.com/ tab 命中', async () => {
  const bg = backgroundHarness({
    tabs: [{id: 1, url: 'https://a.com/', title: 'A', lastAccessed: 100}],
    bookmarkNodes: [{title: '站点A', url: 'https://a.com'}],
  })
  const r = await bg.ask({action: 'GET_TABS'})
  return [
    r?.tabs?.[0]?.bookmarkTitle === '站点A' && bg.sessionStore.tabBookmarkTitles?.['1'] === '站点A',
    `title=${r?.tabs?.[0]?.bookmarkTitle} pinned=${JSON.stringify(bg.sessionStore.tabBookmarkTitles)}`,
  ]
})

await safeOkAsync('PIN-07: 同域名多书签按路径区分，/other 不套 origin 兜底', async () => {
  const bg = backgroundHarness({
    tabs: [
      {id: 1, url: 'https://a.com', title: 'Home', lastAccessed: 300},
      {id: 2, url: 'https://a.com/settings', title: 'Settings', lastAccessed: 200},
      {id: 3, url: 'https://a.com/other', title: 'Other', lastAccessed: 100},
    ],
    bookmarkNodes: [{title: '工作台', url: 'https://a.com'}, {title: '设置', url: 'https://a.com/settings'}],
  })
  const r = await bg.ask({action: 'GET_TABS'})
  const byId = Object.fromEntries((r?.tabs || []).map((t) => [t.id, t.bookmarkTitle]))
  return [
    byId[1] === '工作台' && byId[2] === '设置' && byId[3] === null &&
    !('3' in (bg.sessionStore.tabBookmarkTitles || {})),
    JSON.stringify(byId),
  ]
})

await safeOkAsync('PIN-08: 同站多 hash 书签互不覆盖', async () => {
  const bg = backgroundHarness({
    tabs: [
      {id: 1, url: 'https://a.com/#/a', title: 'Page A', lastAccessed: 200},
      {id: 2, url: 'https://a.com/#/b', title: 'Page B', lastAccessed: 100},
    ],
    bookmarkNodes: [{title: 'A页', url: 'https://a.com/#/a'}, {title: 'B页', url: 'https://a.com/#/b'}],
  })
  const r = await bg.ask({action: 'GET_TABS'})
  const byId = Object.fromEntries((r?.tabs || []).map((t) => [t.id, t.bookmarkTitle]))
  return [byId[1] === 'A页' && byId[2] === 'B页', JSON.stringify(byId)]
})

await safeOkAsync('PIN-09: query 不同不命中书签', async () => {
  const bg = backgroundHarness({
    tabs: [
      {id: 1, url: 'https://a.com/?tab=1', title: 'L1', lastAccessed: 200},
      {id: 2, url: 'https://a.com/?tab=2', title: 'L2', lastAccessed: 100},
    ],
    bookmarkNodes: [{title: '列表1', url: 'https://a.com/?tab=1'}],
  })
  const r = await bg.ask({action: 'GET_TABS'})
  const byId = Object.fromEntries((r?.tabs || []).map((t) => [t.id, t.bookmarkTitle]))
  return [byId[1] === '列表1' && byId[2] === null, JSON.stringify(byId)]
})

await safeOkAsync('PIN-10: 第 6 名及以后 tab 也通过 GET_TABS 落锁', async () => {
  const tabs = []
  const bookmarkNodes = []
  for (let i = 1; i <= 7; i++) {
    tabs.push({id: i, url: `https://a.com/p${i}`, title: `P${i}`, lastAccessed: 900 - i * 100})
    bookmarkNodes.push({title: `书签${i}`, url: `https://a.com/p${i}`})
  }
  const bg = backgroundHarness({tabs, bookmarkNodes})
  const r = await bg.ask({action: 'GET_TABS'})
  return [
    r?.tabs?.length === 5 && bg.sessionStore.tabBookmarkTitles?.['7'] === '书签7' &&
    Object.keys(bg.sessionStore.tabBookmarkTitles || {}).length === 7,
    `shown=${r?.tabs?.length} pinned=${JSON.stringify(bg.sessionStore.tabBookmarkTitles)}`,
  ]
})

await safeOkAsync('PIN-11: GET_ALL_TABS 与 SEARCH 查询侧也补齐落锁', async () => {
  const nodes = [{title: '站点A', url: 'https://a.com'}]
  const bg1 = backgroundHarness({tabs: [{id: 1, url: 'https://a.com', title: 'A'}], bookmarkNodes: nodes})
  const all = await bg1.ask({action: 'GET_ALL_TABS'})
  const bg2 = backgroundHarness({tabs: [{id: 2, url: 'https://a.com', title: 'A'}], bookmarkNodes: nodes})
  const searched = await bg2.ask({action: 'SEARCH', query: '站点A'})
  return [
    all?.tabs?.[0]?.bookmarkTitle === '站点A' && bg1.sessionStore.tabBookmarkTitles?.['1'] === '站点A' &&
    searched?.tabs?.[0]?.bookmarkTitle === '站点A' && bg2.sessionStore.tabBookmarkTitles?.['2'] === '站点A',
    `all=${JSON.stringify(bg1.sessionStore.tabBookmarkTitles)} search=${JSON.stringify(bg2.sessionStore.tabBookmarkTitles)}`,
  ]
})

await safeOkAsync('PIN-12: 已有锁不被自动落锁覆盖；显式 provenance 可纠正锁', async () => {
  const bg = backgroundHarness({
    tabs: [{id: 1, url: 'https://a.com', title: 'A', lastAccessed: 100}],
    bookmarkNodes: [{title: '站点A', url: 'https://a.com'}],
  })
  bg.sessionStore.tabBookmarkTitles = {'1': '自定义锁'}
  const before = await bg.ask({action: 'GET_TABS'})
  const kept = before?.tabs?.[0]?.bookmarkTitle === '自定义锁' &&
    bg.sessionStore.tabBookmarkTitles?.['1'] === '自定义锁'
  const switched = await bg.ask({action: 'SWITCH_OR_OPEN_URL', url: 'https://a.com', bookmarkTitle: '站点A'})
  const after = await bg.ask({action: 'GET_TABS'})
  const corrected = switched?.switched === true && after?.tabs?.[0]?.bookmarkTitle === '站点A' &&
    bg.sessionStore.tabBookmarkTitles?.['1'] === '站点A'
  return [kept && corrected, `kept=${kept} corrected=${corrected}`]
})

await safeOkAsync('PIN-13: onRemoved 清理 + 与 GET_TABS/onUpdated 并发不丢失/不复活', async () => {
  const bg = backgroundHarness({
    tabs: [
      {id: 1, url: 'https://a.com', title: 'A', lastAccessed: 300},
      {id: 2, url: 'https://b.com', title: 'B', lastAccessed: 200},
    ],
    bookmarkNodes: [{title: '站点A', url: 'https://a.com'}, {title: '站点B', url: 'https://b.com'}],
  })
  const tab1 = {...bg.liveTabs[0]}
  const tab2 = {...bg.liveTabs[1]}
  // 先并发触发 onUpdated 与 GET_TABS：两者经同一队列落锁且不丢失
  await Promise.all([
    Promise.resolve().then(() => bg.fireUpdated(1, {status: 'complete'}, tab1)),
    bg.ask({action: 'GET_TABS'}),
  ])
  await bg.flush()
  const bothPinned = bg.sessionStore.tabBookmarkTitles?.['1'] === '站点A' &&
    bg.sessionStore.tabBookmarkTitles?.['2'] === '站点B'
  // onRemoved 与 onUpdated/GET_TABS 并发：删除后不得被并发查询复活，另一 tab 锁不丢
  await Promise.all([
    Promise.resolve().then(() => bg.fireRemoved(1)),
    Promise.resolve().then(() => bg.fireUpdated(2, {status: 'complete'}, tab2)),
    bg.ask({action: 'GET_TABS'}),
  ])
  await bg.flush()
  const cleaned = bothPinned && !('1' in (bg.sessionStore.tabBookmarkTitles || {})) &&
    bg.sessionStore.tabBookmarkTitles?.['2'] === '站点B'
  return [bothPinned && cleaned,
    `bothPinned=${bothPinned} cleaned=${cleaned} pinned=${JSON.stringify(bg.sessionStore.tabBookmarkTitles)}`]
})

safeOk('PIN-14: AGENTS.md 存储键清单含 TAB_BOOKMARK_KEY 与 SCREENSHOT_KEY', () =>
  SRC_AGENTS.includes('TAB_BOOKMARK_KEY') && SRC_AGENTS.includes('SCREENSHOT_KEY') &&
  SRC_AGENTS.includes('tabBookmarkTitles') && SRC_AGENTS.includes('screenshotCache'))

safeOk('NEW-03: 固定星标点击阻止冒泡且不切 tab', () => {
  const h = contentHarness({tabs: [{id: 1, title: 'A', url: 'https://a.com', favorite: false}]})
  h.run('initOverlay()')
  h.run('showSwitcher()')
  const pin = h.run('overlayElement.shadowRoot.getElementById("switcher-list").children[0].querySelector(".fav-pin")')
  if (!pin) return [false, '未找到 .fav-pin']
  let stopped = false
  pin.listeners.click[0]({stopPropagation() { stopped = true }})
  const msg = h.sent.find((m) => m.action === 'TOGGLE_FAVORITE')
  return [
    stopped && !!msg && msg.url === 'https://a.com' && h.run('isOverlayVisible') === true &&
    h.run('tabsList[0].favorite') === true,
    `stopped=${stopped} msg=${JSON.stringify(msg)}`,
  ]
})

safeOk('清理: 切换器不创建过滤框且无 applyFilter/filterQuery', () => {
  const h = contentHarness({tabs: sampleTabs})
  h.run('initOverlay()')
  h.run('showSwitcher()')
  return [
    h.run('overlayElement.shadowRoot.getElementById("switcher-filter")') === null &&
    !SRC_CONTENT.includes('applyFilter') && !SRC_CONTENT.includes('filterQuery') &&
    !SRC_CONTENT.includes('switcher-filter'),
    `filterEl=${h.run('overlayElement.shadowRoot.getElementById("switcher-filter")')}`,
  ]
})

safeOk('清理: 无过滤框后按默认选中项 Enter 切换正常', () => {
  const h = contentHarness({tabs: sampleTabs})
  h.run('initOverlay()')
  h.run('showSwitcher()')
  const selected = h.run('selectedIndex')
  const ev = keyEvent('Enter')
  h.run('handleKeydown')(ev)
  return [
    selected === 1 && h.sent.some((m) => m.action === 'SWITCH_TAB' && m.tabId === 2) &&
    h.run('isOverlayVisible') === false && h.container().classList.contains('hidden') &&
    ev.defaultPrevented === true,
    `selected=${selected}`,
  ]
})

safeOk('清理: 切换器 Escape 一次关闭且松开修饰键恢复正常切换', () => {
  const h = contentHarness({tabs: sampleTabs})
  h.run('initOverlay()')
  h.run('lastSwitchToggleAt = 0')
  h.run('handleKeydown')(keyEvent('e', {code: 'KeyE', altKey: true}))
  const shown1 = h.run('isOverlayVisible')
  h.fireDocument('keyup', keyEvent('Alt'))
  const switched = h.sent.some((m) => m.action === 'SWITCH_TAB' && m.tabId === 2)
  h.run('lastSwitchToggleAt = 0')
  h.run('handleKeydown')(keyEvent('e', {code: 'KeyE', altKey: true}))
  const shown2 = h.run('isOverlayVisible')
  h.sent.length = 0
  h.run('handleKeydown')(keyEvent('Escape'))
  return [
    shown1 === true && switched && shown2 === true &&
    h.run('isOverlayVisible') === false && !h.sent.some((m) => m.action === 'SWITCH_TAB'),
    `shown1=${shown1} switched=${switched} shown2=${shown2}`,
  ]
})

await safeOkAsync('NEW-04: 最近词写入 trim/去重/上限 10', async () => {
  const h = searchUIHarness()
  await h.ui.saveRecentSearch('  Foo  ')
  await h.ui.saveRecentSearch('foo')
  await h.ui.saveRecentSearch('Bar')
  const list = h.sessionStore.recentSearchTerms
  // 忽略大小写去重：后提交的 'foo' 取代先前的 'Foo'，保留最新拼写
  const dedup = list.join(',') === 'Bar,foo'
  const big = searchUIHarness()
  for (let i = 0; i < 12; i++) await big.ui.saveRecentSearch(`term${i}`)
  return [dedup && big.sessionStore.recentSearchTerms.length === 10 && big.sessionStore.recentSearchTerms[0] === 'term11', JSON.stringify(list)]
})

await safeOkAsync('NEW-04: 空查询先列最近词，再列标签页', async () => {
  const h = searchUIHarness({tabs: [{id: 7, title: 'Tab7', url: 'https://t.com'}], recentTerms: ['Foo', 'Bar']})
  await h.ui.loadInitialData()
  const types = h.ui.items.map((i) => i.type).join(',')
  return [
    types === 'recent-term,recent-term,tab' && h.ui.items[0].title === 'Foo',
    `types=${types}`,
  ]
})

safeOk('NEW-04: 点击最近词回填输入并重搜，不关闭面板', () => {
  const h = searchUIHarness()
  h.ui.items = [{type: 'recent-term', title: 'Foo', url: 'Foo'}]
  h.ui.selectedIndex = 0
  h.ui.isVisible = true
  h.ui.input.value = 'stale'
  h.ui.executeAction()
  return [
    h.ui.isVisible === true && h.ui.input.value === 'Foo' && h.sent.some((m) => m.action === 'SEARCH' && m.query === 'Foo'),
    `visible=${h.ui.isVisible} value=${h.ui.input.value}`,
  ]
})

safeOk('NEW-04: 最近词项不显示 URL 行、不加来源徽标', () =>
  SRC_SEARCH_UI.includes("item.type !== 'recent-term'") &&
  /item\.type === 'recent-term'[\s\S]{0,120}searchAgain/.test(SRC_SEARCH_UI) &&
  !/item\.type === 'bookmark' \|\| item\.type === 'recent-term'/.test(SRC_SEARCH_UI))

// ---- INIT：空查询不足 6 条时按最近历史补齐（MIN_INITIAL_ITEMS = 6）----
const initHistory = (n) => Array.from({length: n}, (_, i) => ({
  id: i + 1, title: `H${i + 1}`, url: `https://h${i + 1}.com/`,
}))

await safeOkAsync('INIT-01: 空查询不足 6 条时补最近历史到 6 条并带 recentCount', async () => {
  const h = searchUIHarness({
    tabs: [{id: 7, title: 'Tab7', url: 'https://t.com'}],
    recentTerms: ['Foo', 'Bar'],
    history: initHistory(5),
  })
  await h.ui.loadInitialData()
  const types = h.ui.items.map((i) => i.type).join(',')
  const msg = h.sent.find((m) => m.action === 'GET_ALL_TABS')
  return [
    h.ui.items.length === 6 &&
    types === 'recent-term,recent-term,tab,history,history,history' &&
    msg?.recentCount === 2,
    `types=${types} sent=${JSON.stringify(msg)}`,
  ]
})

await safeOkAsync('INIT-02: 后台按规范化 URL 对已开 tab 与历史去重且仅取 http(s)', async () => {
  const bg = backgroundHarness({
    tabs: [{id: 1, url: 'https://Example.com/a/', title: 'A'}],
    historyItems: [
      {id: 1, url: 'https://example.com/a#sec'},
      {id: 2, url: 'https://example.com/a?x=1'},
      {id: 3, url: 'https://other.com/'},
      {id: 4, url: 'https://other.com/#frag'},
      {id: 5, url: 'file:///tmp/x'},
      {id: 6, url: 'chrome://settings'},
      {id: 7, url: 'https://third.com/'},
    ],
  })
  const r = await bg.ask({action: 'GET_ALL_TABS', recentCount: 2})
  const urls = (r?.history || []).map((h) => h.url)
  const q = bg.historyCalls[0]
  return [
    urls.join(',') === 'https://example.com/a?x=1,https://other.com/,https://third.com/' &&
    q?.text === '' && q?.maxResults <= 30,
    `urls=${JSON.stringify(urls)} calls=${JSON.stringify(bg.historyCalls)}`,
  ]
})

await safeOkAsync('INIT-03: 初始列表已满 6 条时不查历史', async () => {
  const h = searchUIHarness({
    tabs: Array.from({length: 3}, (_, i) => ({id: i + 1, title: `T${i}`, url: `https://t${i}.com`})),
    recentTerms: ['a', 'b', 'c'],
    history: initHistory(5),
  })
  await h.ui.loadInitialData()
  const types = h.ui.items.map((i) => i.type).join(',')
  const bg = backgroundHarness({
    tabs: Array.from({length: 3}, (_, i) => ({id: i + 1, title: `T${i}`, url: `https://t${i}.com`})),
    historyItems: initHistory(5),
  })
  await bg.ask({action: 'GET_ALL_TABS', recentCount: 3})
  return [
    h.ui.items.length === 6 && !types.includes('history') && bg.historyCalls.length === 0,
    `types=${types} historyCalls=${bg.historyCalls.length}`,
  ]
})

await safeOkAsync('INIT-04: 补齐的历史项字段完整且不带 bookmarkTitle', async () => {
  const h = searchUIHarness({
    tabs: [{id: 7, title: 'Tab7', url: 'https://t.com'}],
    recentTerms: ['Foo', 'Bar'],
    history: initHistory(5),
  })
  await h.ui.loadInitialData()
  const item = h.ui.items[3]
  h.sent.length = 0
  h.ui.isVisible = true
  h.ui.selectedIndex = 3
  h.ui.executeAction()
  const msg = h.sent.find((m) => m.action === 'SWITCH_OR_OPEN_URL')
  return [
    item?.type === 'history' && item.id != null && !!item.title && !!item.url &&
    !('bookmarkTitle' in item) &&
    typeof item.favIconUrl === 'string' &&
    item.favIconUrl.startsWith('chrome-extension://fake/_favicon/') &&
    !!msg && !('bookmarkTitle' in msg),
    `item=${JSON.stringify(item)} msg=${JSON.stringify(msg)}`,
  ]
})

await safeOkAsync('INIT-05: 隐藏后旧 GET_ALL_TABS 响应不覆盖新列表', async () => {
  const h = searchUIHarness({holdGetAllTabs: true})
  h.ui.show()
  await h.flush()
  h.ui.hide()
  h.ui.show()
  await h.flush()
  h.releaseGetAllTabs({
    tabs: [{id: 91, title: 'OldTab', url: 'https://old.com'}],
    history: [{id: 91, title: 'OldHist', url: 'https://oldh.com'}],
  })
  h.releaseGetAllTabs({
    tabs: [{id: 92, title: 'NewTab', url: 'https://new.com'}],
    history: [{id: 92, title: 'NewHist', url: 'https://newh.com'}],
  })
  await h.flush()
  const urls = h.ui.items.map((i) => i.url).join(',')
  return [
    urls === 'https://new.com,https://newh.com' && h.ui.items.length === 2,
    `urls=${urls}`,
  ]
})

await safeOkAsync('INIT-06: 清空输入后旧 SEARCH 响应不覆盖初始列表', async () => {
  const h = searchUIHarness({
    tabs: [{id: 7, title: 'Tab7', url: 'https://t.com'}],
    recentTerms: ['Foo'],
    history: initHistory(4),
    holdSearch: true,
  })
  h.fireInput('foo')
  await h.tick(150)
  h.fireInput('')
  await h.flush()
  const initial = h.ui.items.map((i) => i.type).join(',')
  h.releaseSearch({tabs: [{id: 99, title: 'Old', url: 'https://old.com'}], bookmarks: [], history: []})
  await h.flush()
  const after = h.ui.items.map((i) => i.type).join(',')
  return [
    h.sent.some((m) => m.action === 'SEARCH' && m.query === 'foo') &&
    initial === 'recent-term,tab,history,history,history,history' && after === initial,
    `initial=${initial} after=${after}`,
  ]
})

await safeOkAsync('INIT-07: 历史权限被拒时降级返回完整 tabs 且 history 为空', async () => {
  let unhandled = 0
  const onUnhandled = () => { unhandled++ }
  process.on('unhandledRejection', onUnhandled)
  try {
    const bg = backgroundHarness({
      tabs: [{id: 1, title: 'A', url: 'https://a.com'}],
      historyError: new Error('denied'),
    })
    const r = await bg.ask({action: 'GET_ALL_TABS', recentCount: 1})
    await new Promise((resolve) => setImmediate(resolve))
    return [
      r?.tabs?.length === 1 && Array.isArray(r.history) && r.history.length === 0 && unhandled === 0,
      `tabs=${r?.tabs?.length} history=${JSON.stringify(r?.history)} unhandled=${unhandled}`,
    ]
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

safeOk('INIT-08: MIN_INITIAL_ITEMS 常量与 AGENTS.md 协议一致', () => {
  const row = SRC_AGENTS.split('\n').find((l) => l.includes('`GET_ALL_TABS`'))
  return [
    SRC_BACKGROUND.includes('MIN_INITIAL_ITEMS = 6') &&
    SRC_SEARCH_UI.includes('MIN_INITIAL_ITEMS = 6') &&
    !!row && row.includes('recentCount') && row.includes('history'),
    `row=${row || 'missing'}`,
  ]
})

// ---- 10e. 中文拼音输入法组合态防护（IME-01~10）----
await safeOkAsync('IME-01: composition 期间 input 不触发 SEARCH', async () => {
  const h = searchUIHarness()
  h.fireComposition('compositionstart', '')
  h.fireInput('pin', {isComposing: true})
  h.fireInput('pinyin', {isComposing: true})
  await h.tick(500)
  const searches = h.sent.filter((m) => m.action === 'SEARCH')
  return [
    h.ui.isComposing === true && h.ui.searchTimer === null && searches.length === 0,
    `isComposing=${h.ui.isComposing} timer=${h.ui.searchTimer} searches=${searches.length}`,
  ]
})

await safeOkAsync('IME-02: composition 期间 Enter 不 executeAction / 不 window.open / 不写 recentSearchTerms', async () => {
  const h = searchUIHarness()
  h.ui.isVisible = true
  h.fireComposition('compositionstart', '')
  h.fireInput('pin', {isComposing: true})
  await h.tick(150)
  h.ui.items = [{type: 'search-engine', title: 'pin', url: 'pin', favIconUrl: 'search'}]
  h.ui.selectedIndex = 0
  const ev = h.fireKeydown('Enter', {isComposing: true, keyCode: 229})
  await h.flush()
  return [
    h.opens.length === 0 && h.sessionStore.recentSearchTerms.length === 0 &&
      h.ui.isVisible === true && ev.defaultPrevented !== true,
    `opens=${h.opens.length} recent=${JSON.stringify(h.sessionStore.recentSearchTerms)} visible=${h.ui.isVisible} prevented=${ev.defaultPrevented}`,
  ]
})

await safeOkAsync('IME-03: compositionend 后按最终中文查询（Chromium 顺序、去重）', async () => {
  const h = searchUIHarness()
  h.fireComposition('compositionstart', '')
  h.fireInput('pin', {isComposing: true})
  h.fireComposition('compositionend', '中文')
  h.fireInput('中文', {isComposing: false})
  await h.tick(150)
  const queries = h.sent.filter((m) => m.action === 'SEARCH').map((m) => m.query)
  return [
    h.ui.isComposing === false && queries.join(',') === '中文',
    `isComposing=${h.ui.isComposing} queries=${JSON.stringify(queries)}`,
  ]
})

await safeOkAsync('IME-04: compositionend 后按最终中文查询（WebKit 顺序）', async () => {
  const h = searchUIHarness()
  h.fireComposition('compositionstart', '')
  h.fireInput('pin', {isComposing: true})
  h.fireInput('中文', {isComposing: true})
  h.fireComposition('compositionend', '中文')
  await h.tick(150)
  const queries = h.sent.filter((m) => m.action === 'SEARCH').map((m) => m.query)
  return [queries.join(',') === '中文', `queries=${JSON.stringify(queries)}`]
})

await safeOkAsync('IME-05: compositionend 后首次 Enter 正常执行中文搜索', async () => {
  const h = searchUIHarness()
  h.ui.isVisible = true
  h.fireComposition('compositionstart', '')
  h.fireInput('zhong', {isComposing: true})
  h.fireComposition('compositionend', '中文')
  await h.tick(150)
  const ev = h.fireKeydown('Enter', {keyCode: 13, isComposing: false})
  await h.flush()
  return [
    h.opens.length === 1 && h.opens[0][0].includes(encodeURIComponent('中文')) &&
      h.sessionStore.recentSearchTerms[0] === '中文' && h.ui.isVisible === false &&
      ev.defaultPrevented === true,
    `opens=${JSON.stringify(h.opens)} recent=${JSON.stringify(h.sessionStore.recentSearchTerms)} visible=${h.ui.isVisible} prevented=${ev.defaultPrevented}`,
  ]
})

safeOk('IME-06: composition 期间 Esc 不关闭搜索面板、正常 Esc 仍关闭', () => {
  const h = contentHarness({tabs: sampleTabs, loadSearchUI: true})
  h.run('initOverlay()')
  h.run('toggleSearchUI()')
  const imeEsc = keyEvent('Escape', {isComposing: true, keyCode: 229})
  h.fireDocument('keydown', imeEsc)
  const kept = h.run('searchUI.isVisible') === true && imeEsc.defaultPrevented !== true
  const normalEsc = keyEvent('Escape', {keyCode: 27})
  h.fireDocument('keydown', normalEsc)
  const closed = h.run('searchUI.isVisible') === false && normalEsc.defaultPrevented === true
  return [kept && closed, `kept=${kept} closed=${closed}`]
})

safeOk('IME-07: composition 期间切换器 Esc 不误关、正常 Esc 仍关闭', () => {
  const h = contentHarness({tabs: sampleTabs})
  h.run('initOverlay()')
  h.run('showSwitcher()')
  h.fireDocument('keydown', keyEvent('Escape', {isComposing: true, keyCode: 229}))
  const kept = h.run('isOverlayVisible') === true &&
    !h.sent.some((m) => m.action === 'SWITCH_TAB')
  h.fireDocument('keydown', keyEvent('Escape', {keyCode: 27}))
  const closed = h.run('isOverlayVisible') === false
  return [kept && closed, `kept=${kept} closed=${closed}`]
})

await safeOkAsync('IME-08: 非 composition 状态 Enter / 方向键仍正常执行', async () => {
  const h = searchUIHarness({tabs: [{id: 1, title: 'Hello Tab', url: 'https://hello.com'}]})
  h.fireInput('hello')
  await h.tick(150)
  h.ui.isVisible = true
  const down = h.fireKeydown('ArrowDown')
  const up = h.fireKeydown('ArrowUp')
  const back = h.ui.selectedIndex
  const down2 = h.fireKeydown('ArrowDown')
  const idx = h.ui.selectedIndex
  const ev = h.fireKeydown('Enter')
  await h.flush()
  return [
    down.defaultPrevented === true && up.defaultPrevented === true &&
      down2.defaultPrevented === true && idx === 1 && back === 0 &&
      h.opens.length === 1 && h.sessionStore.recentSearchTerms[0] === 'hello' &&
      h.ui.isVisible === false && ev.defaultPrevented === true,
    `idx=${idx} back=${back} opens=${h.opens.length} recent=${JSON.stringify(h.sessionStore.recentSearchTerms)} visible=${h.ui.isVisible}`,
  ]
})

safeOk('IME-09: composition 期间 Enter/方向键不拦截', () => {
  const h = searchUIHarness()
  h.fireComposition('compositionstart', '')
  h.fireInput('ni', {isComposing: true})
  h.ui.items = [{type: 'tab', id: 1}, {type: 'search-engine', url: 'ni'}]
  h.ui.selectedIndex = 0
  h.ui.isVisible = true
  const down = h.fireKeydown('ArrowDown', {isComposing: true, keyCode: 229})
  const up = h.fireKeydown('ArrowUp', {isComposing: true, keyCode: 229})
  const enter = h.fireKeydown('Enter', {isComposing: true, keyCode: 229})
  return [
    down.defaultPrevented !== true && up.defaultPrevented !== true &&
      enter.defaultPrevented !== true && h.ui.selectedIndex === 0 &&
      h.ui.isVisible === true && h.opens.length === 0,
    `prevented=${[down, up, enter].map((e) => e.defaultPrevented)} idx=${h.ui.selectedIndex} opens=${h.opens.length}`,
  ]
})

await safeOkAsync('IME-10: compositionstart 取消在途防抖', async () => {
  const h = searchUIHarness()
  h.fireInput('pin')
  h.fireComposition('compositionstart', 'pin')
  await h.tick(500)
  const queries = h.sent.filter((m) => m.action === 'SEARCH').map((m) => m.query)
  return [
    queries.length === 0 && h.ui.searchTimer === null,
    `queries=${JSON.stringify(queries)} timer=${h.ui.searchTimer}`,
  ]
})

safeOk('NEW-01: 录制检测到冲突时保留录制态且不改另一快捷键', () => {
  const h = optionsHarness()
  h.run('startRecording')('tab')
  h.run('shortcuts.search = {modifiers: ["altKey"], key: "e", code: "KeyE", display: "Alt + E"}')
  const before = h.run('JSON.stringify(shortcuts)')
  h.fireDocument('keydown', {
    key: 'e', code: 'KeyE', altKey: true, metaKey: false, ctrlKey: false, shiftKey: false,
    preventDefault() {}, stopPropagation() {},
  })
  return [
    h.els['shortcut-display-tab'].textContent === h.en.shortcutConflict.message &&
    h.run('JSON.stringify(shortcuts)') === before && h.run('recordingTarget') === 'tab',
    `display=${h.els['shortcut-display-tab'].textContent}`,
  ]
})

safeOk('NEW-01: 无冲突录制仍然写入并完成；保存时冲突不写 sync', () => {
  const h = optionsHarness()
  h.run('startRecording')('tab')
  h.fireDocument('keydown', {
    key: 'k', code: 'KeyK', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false,
    preventDefault() {}, stopPropagation() {},
  })
  const recorded = h.run('recordingTarget') === null && h.run('shortcuts.tab.code') === 'KeyK'
  const saveH = optionsHarness()
  saveH.run('shortcuts.search = {...shortcuts.tab}')
  saveH.clickSave()
  const guarded = saveH.setCalls.length === 0 &&
    saveH.els['i18n-saved'].textContent === saveH.en.shortcutConflict.message &&
    saveH.els.status.classList.contains('error')
  return [recorded && guarded, `recorded=${recorded} guarded=${guarded}`]
})

// ---- 10d. 切换器双通道（BUG: 切换 tab 后点空白处，focus 离开主 frame 导致 keydown 收不到）----
// 修复思路：切换器补 chrome.commands 通道（与搜索框对称），两条入口共用 120ms 去重
try {
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'))
  const sw = m.commands?.['switch-tabs']
  ok('COMMAND-01: manifest 声明 commands.switch-tabs',
    !!sw && sw.suggested_key?.mac === 'Command+E' && sw.suggested_key?.default === 'Alt+E',
    JSON.stringify(sw))
} catch (e) {
  ok('COMMAND-01: manifest 声明 commands.switch-tabs', false, e.message)
}

safeOk('COMMAND-02: content 处理 TOGGLE_SWITCHER 且通过 tryToggleSwitcher 去重', () => {
  const h = contentHarness({tabs: [{id: 11, title: 'A', url: 'https://a.com'}, {id: 22, title: 'B', url: 'https://b.com'}]})
  const hasFn = typeof h.run('tryToggleSwitcher') === 'function'
  const hasDedupe = h.run('SWITCH_TOGGLE_DEDUPE_MS') === 120
  // command 入口唤出切换器：发 TOGGLE_SWITCHER 后容器可见
  h.fireRuntime({action: 'TOGGLE_SWITCHER'})
  const visible = h.container().classList.contains('hidden') === false
  // 120ms 内第二次 command 被去重：不重复触发（状态仍可见，且无新 GET_TABS 请求）
  const sentBefore = h.sent.filter((m) => m.action === 'GET_TABS').length
  h.fireRuntime({action: 'TOGGLE_SWITCHER'})
  const sentAfter = h.sent.filter((m) => m.action === 'GET_TABS').length
  const deduped = sentBefore === sentAfter
  return [hasFn && hasDedupe && visible && deduped,
    `fn=${hasFn} dedupe=${hasDedupe} visible=${visible} requests=${sentBefore}->${sentAfter}`]
})

// ---- 10e. FOCUS-01~06：commands 从 iframe 唤出切换器后恢复主 frame 焦点 ----
safeOk('FOCUS-01: 容器可程序化聚焦（tabindex=-1），:focus 样式不动 .hidden', () => {
  const h = contentHarness({tabs: sampleTabs})
  h.run('initOverlay()')
  const tabindex = h.container().getAttribute('tabindex')
  const focusRule = SRC_STYLE.match(/#switcher-container:focus\s*\{([^}]*)\}/)
  const focusClean = !!focusRule && !/\bdisplay\s*:/.test(focusRule[1])
  const hiddenIntact = /\.hidden\s*\{[^}]*display\s*:\s*none\s*!important/.test(SRC_STYLE)
  return [tabindex === '-1' && focusClean && hiddenIntact,
    `tabindex=${tabindex} focusRule=${!!focusRule} focusClean=${focusClean} hiddenIntact=${hiddenIntact}`]
})

safeOk('FOCUS-02: commands 从 iframe 唤出时拉回主 frame 并聚焦容器', () => {
  const h = contentHarness({tabs: sampleTabs, focusInIframe: true})
  h.fireRuntime({action: 'TOGGLE_SWITCHER'})
  const winFocus = h.windowFocusCalls() >= 1
  const iframe = h.isIframeFocused() === false
  const focused = h.focused() === h.container()
  const visible = h.run('isOverlayVisible') === true && !h.container().classList.contains('hidden')
  return [winFocus && iframe && focused && visible,
    `windowFocus=${h.windowFocusCalls()} iframeFocused=${h.isIframeFocused()} focused=${focused} visible=${visible}`]
})

safeOk('FOCUS-03: commands 唤出后 Enter 可达并切到选中项', () => {
  const h = contentHarness({tabs: sampleTabs, focusInIframe: true})
  h.fireRuntime({action: 'TOGGLE_SWITCHER'})
  const ev = keyEvent('Enter')
  const delivered = h.fireKeyWhenFocused('keydown', ev)
  const switched = h.sent.some((m) => m.action === 'SWITCH_TAB' && m.tabId === 2)
  const closed = h.run('isOverlayVisible') === false
  return [delivered && switched && closed && ev.defaultPrevented === true,
    `delivered=${delivered} switched=${switched} closed=${closed} prevented=${ev.defaultPrevented}`]
})

safeOk('FOCUS-04: commands 唤出后 Escape 与松开修饰键 keyup 均可达', () => {
  const h = contentHarness({tabs: sampleTabs, focusInIframe: true})
  const modNames = {metaKey: 'Meta', ctrlKey: 'Control', altKey: 'Alt', shiftKey: 'Shift'}
  h.fireRuntime({action: 'TOGGLE_SWITCHER'})
  const escDelivered = h.fireKeyWhenFocused('keydown', keyEvent('Escape'))
  const escClosed = h.run('isOverlayVisible') === false && !h.sent.some((m) => m.action === 'SWITCH_TAB')
  h.setIframeFocused(true)
  h.run('lastSwitchToggleAt = 0') // 跨过 120ms command 去重窗口
  h.fireRuntime({action: 'TOGGLE_SWITCHER'})
  h.sent.length = 0
  const mod = modNames[h.run('shortcuts.tab.modifiers[0]')]
  const upDelivered = h.fireKeyWhenFocused('keyup', keyEvent(mod))
  const upSwitched = h.sent.some((m) => m.action === 'SWITCH_TAB' && m.tabId === 2)
  const upClosed = h.run('isOverlayVisible') === false
  return [escDelivered && escClosed && upDelivered && upSwitched && upClosed,
    `esc=${escDelivered}/${escClosed} keyup(${mod})=${upDelivered}/${upSwitched}/${upClosed}`]
})

safeOk('FOCUS-05: 焦点拉回不破坏切换快捷键语义与 command 去重', () => {
  const h = contentHarness({tabs: sampleTabs, focusInIframe: true})
  h.fireRuntime({action: 'TOGGLE_SWITCHER'})
  const before = h.run('selectedIndex')
  const delivered = h.fireKeyWhenFocused('keydown', keyEvent('e', {code: 'KeyE', altKey: true}))
  const moved = h.run('selectedIndex') === (before + 1) % sampleTabs.length
  const stillVisible = h.run('isOverlayVisible') === true
  const noSwitch = !h.sent.some((m) => m.action === 'SWITCH_TAB')
  const reqBefore = h.sent.filter((m) => m.action === 'GET_TABS').length
  h.fireRuntime({action: 'TOGGLE_SWITCHER'})
  const reqAfter = h.sent.filter((m) => m.action === 'GET_TABS').length
  return [delivered && moved && stillVisible && noSwitch && reqBefore === reqAfter,
    `delivered=${delivered} idx=${before}->${h.run('selectedIndex')} visible=${stillVisible} reqs=${reqBefore}->${reqAfter}`]
})

safeOk('FOCUS-06: GET_TABS 早于样式表加载完成时仍恢复焦点', () => {
  const h = contentHarness({tabs: sampleTabs, focusInIframe: true})
  h.run('initOverlay()')
  h.run('showSwitcher()')
  const hiddenBefore = h.container().style.display === 'none'
  h.styleLink().listeners.load[0]()
  const shown = h.container().style.display === ''
  const focused = h.focused() === h.container()
  return [hiddenBefore && shown && focused,
    `hiddenBefore=${hiddenBefore} shown=${shown} focused=${focused}`]
})

safeOk('COMMAND-03: background onCommand 同时分发 switch-tabs 与 open-search', () => {
  let handler = null
  let sentTo = []
  const cch = {
    lastError: undefined,
    onMessage: {addListener() {}},
    onCommand: {addListener(fn) { handler = fn }},
    getURL: (p) => p,
    sendMessage: () => {},
  }
  const c = vm.createContext({
    chrome: {
      runtime: cch,
      storage: {sync: {get: (_k, cb) => cb && cb({})}, onChanged: {addListener() {}}, session: {get: () => Promise.resolve({}), set: () => Promise.resolve()}},
      tabs: {query: (_q, cb) => cb && cb([{id: 7}]), sendMessage: (id, msg) => sentTo.push(msg), onCreated: {addListener() {}}, onUpdated: {addListener() {}}, onActivated: {addListener() {}}, onRemoved: {addListener() {}}, update: () => {}, get: () => {}, create: () => {}},
      bookmarks: {getTree: (cb) => cb && cb([]), search: () => Promise.resolve([])},
      history: {search: () => Promise.resolve([])},
      commands: {onCommand: {addListener(fn) { handler = fn }}},
      windows: {WINDOW_ID_CURRENT: 1},
    },
    document: {addEventListener() {}, createElement: () => makeEl(), body: {appendChild() {}}},
    window: {focus() {}, addEventListener() {}},
    navigator: {platform: 'MacIntel', userAgent: 'Chrome/120'},
    console, URL, Map, Set, Promise, Object, Array, JSON, String, Number, Date, Math, RegExp, Error,
    setTimeout, clearTimeout,
  })
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'shared.js'), 'utf8'), c, {filename: 'shared.js(test)'})
  vm.runInContext(SRC_BACKGROUND, c, {filename: 'background.js(test)'})
  const installed = typeof handler === 'function'
  if (installed) {
    handler('switch-tabs')
    handler('open-search')
    handler('unknown-command')
  }
  const actions = sentTo.map((m) => m.action)
  const okDist = actions.filter((a) => a === 'TOGGLE_SWITCHER').length === 1 &&
    actions.filter((a) => a === 'TOGGLE_SEARCH').length === 1 && actions.length === 2
  return [installed && okDist, `installed=${installed} actions=${actions.join(',')}`]
})

// ---- 10f. CAP-01~CAP-12：缩略图交叉污染 / 并发竞态 / MRU 前 5 与固定项保护 ----
const capCache = (bg) => bg.sessionStore.screenshotCache
const capEntries = (bg) => {
  const raw = capCache(bg)
  return raw && raw.v === 2 ? (raw.entries || {}) : (raw || {})
}
const capOrder = (bg) => {
  const raw = capCache(bg)
  return raw && raw.v === 2 ? raw.order : Object.keys(raw || {}).map(Number)
}
const capGet = (bg, id) => capEntries(bg)[String(id)]
const capHas = (bg, id) => Object.prototype.hasOwnProperty.call(capEntries(bg), String(id))
const capTabs = (n, {windowId = 1, favorites = [], active = 1} = {}) => Array.from({length: n}, (_, i) => ({
  id: i + 1, windowId, index: i, active: i + 1 === active,
  url: `https://t${i + 1}.com/`, title: `T${i + 1}`,
  lastAccessed: favorites.includes(i + 1) ? 10 : 1000 - i,
}))

await safeOkAsync('CAP-01: P0 交叉污染 — 500ms 定时器绑定 activeInfo 且抓前校验 active', async () => {
  const bg = backgroundHarness({tabs: capTabs(2)})
  bg.fireActivated({tabId: 1, windowId: 1})
  await bg.tick(300)
  bg.fireActivated({tabId: 2, windowId: 1})
  await bg.tick(500)
  const first = bg.captureCalls.length === 1 && capGet(bg, 2) === 'data:image/jpeg;base64,cap-2' && !capHas(bg, 1)
  const bg2 = backgroundHarness({tabs: capTabs(2)})
  bg2.fireActivated({tabId: 1, windowId: 1})
  // 只改 active 不发 activated：500ms 到点不得给旧 tab 写图
  bg2.liveTabs[0].active = false
  bg2.liveTabs[1].active = true
  await bg2.tick(500)
  const second = bg2.captureCalls.length === 0 && !capHas(bg2, 1) && !capHas(bg2, 2)
  return [first && second,
    `calls=${bg.captureCalls.length} cache=${JSON.stringify(capCache(bg))} calls2=${bg2.captureCalls.length}`]
})

await safeOkAsync('CAP-02: P0 显式 windowId — 跨窗口激活只抓目标窗口', async () => {
  const bg = backgroundHarness({tabs: [
    {id: 10, windowId: 1, active: true, index: 0, url: 'https://a.com/', lastAccessed: 100},
    {id: 20, windowId: 2, active: false, index: 0, url: 'https://b.com/', lastAccessed: 50},
  ]})
  bg.fireActivated({tabId: 20, windowId: 2})
  await bg.tick(500)
  return [
    bg.captureCalls.length === 1 && bg.captureCalls[0].windowId === 2 &&
    capGet(bg, 20) === 'data:image/jpeg;base64,cap-20' && !capHas(bg, 10),
    `calls=${JSON.stringify(bg.captureCalls)} cache=${JSON.stringify(capCache(bg))}`,
  ]
})

await safeOkAsync('CAP-03: P0 在途切换 — captureVisibleTab resolve 后二次校验 active', async () => {
  let bg
  bg = backgroundHarness({
    tabs: capTabs(2),
    captureHook: () => {
      for (const t of bg.liveTabs) t.active = false
      bg.liveTabs[1].active = true
    },
  })
  bg.fireActivated({tabId: 1, windowId: 1})
  await bg.tick(500)
  return [bg.captureCalls.length === 1 && !capHas(bg, 1), `cache=${JSON.stringify(capCache(bg))}`]
})

await safeOkAsync('CAP-04: P1 并发写 — 三次 cacheScreenshot 均落盘且 order 与 entries 一致', async () => {
  const bg = backgroundHarness()
  await Promise.all([1, 2, 3].map((id) => bg.cacheScreenshot(id, `d${id}`)))
  await bg.flush()
  const order = capOrder(bg)
  const keys = Object.keys(capEntries(bg)).map(Number)
  return [
    [1, 2, 3].every((id) => capGet(bg, id) === `d${id}`) &&
    order.length === 3 && order.join(',') === keys.join(','),
    `order=${JSON.stringify(order)} entries=${JSON.stringify(Object.keys(capEntries(bg)))}`,
  ]
})

await safeOkAsync('CAP-05: P1 重启恢复写序 — 非升序 order 保留且新抓追加末尾', async () => {
  const bg = backgroundHarness()
  bg.sessionStore.screenshotCache = {v: 2, order: [5, 2, 9], entries: {'5': 'd5', '2': 'd2', '9': 'd9'}}
  bg.restartWorker()
  await bg.cacheScreenshot(4, 'd4')
  await bg.flush()
  const order = capOrder(bg)
  return [Array.isArray(order) && order.slice(0, 4).join(',') === '5,2,9,4',
    `order=${JSON.stringify(order)}`]
})

await safeOkAsync('CAP-06: P1 旧扁平兼容 — 读出缩略图、升级 v2 且重启后保序', async () => {
  const bg = backgroundHarness({tabs: capTabs(9)})
  bg.sessionStore.screenshotCache = {'5': 'd5', '2': 'd2', '9': 'd9'}
  const r = await bg.ask({action: 'GET_TABS'})
  const got = Object.fromEntries((r?.tabs || []).map((t) => [t.id, t.thumbnail]))
  // GET_TABS 仅返回切换器前 5 项（2、5 在内），9 的 payload 从升级后的 session 校验
  const upgraded = capCache(bg)?.v === 2 && capOrder(bg).join(',') === '2,5,9' &&
    capGet(bg, 2) === 'd2' && capGet(bg, 5) === 'd5' && capGet(bg, 9) === 'd9'
  bg.restartWorker()
  const r2 = await bg.ask({action: 'GET_TABS'})
  const got2 = Object.fromEntries((r2?.tabs || []).map((t) => [t.id, t.thumbnail]))
  const upgradedAfterRestart = capCache(bg)?.v === 2 && capOrder(bg).join(',') === '2,5,9' &&
    capGet(bg, 2) === 'd2' && capGet(bg, 5) === 'd5' && capGet(bg, 9) === 'd9'
  return [
    got[5] === 'd5' && got[2] === 'd2' && upgraded && got2[5] === 'd5' && got2[2] === 'd2' &&
    upgradedAfterRestart,
    `got=${JSON.stringify(got)} upgraded=${upgraded} after=${upgradedAfterRestart} cache=${JSON.stringify(capCache(bg))}`,
  ]
})

await safeOkAsync('CAP-07: P1 onRemoved 不复活 — capture 在途时删 tab 不回写且其它条目不丢', async () => {
  const bg = backgroundHarness({tabs: capTabs(2), holdCapture: true})
  await bg.cacheScreenshot(2, 'd2')
  bg.fireActivated({tabId: 1, windowId: 1})
  await bg.tick(500)
  bg.fireRemoved(1)
  bg.releaseCapture()
  await bg.flush()
  return [!capHas(bg, 1) && capGet(bg, 2) === 'd2', `cache=${JSON.stringify(capCache(bg))}`]
})

await safeOkAsync('CAP-08: P2 上限 20 — 连续写 25 条不超容', async () => {
  const bg = backgroundHarness()
  for (let i = 1; i <= 25; i++) await bg.cacheScreenshot(i, `d${i}`)
  const order = capOrder(bg)
  return [
    order.length <= 20 && Object.keys(capEntries(bg)).length <= 20,
    `order=${order.length} entries=${Object.keys(capEntries(bg)).length}`,
  ]
})

await safeOkAsync('CAP-09: P2 MRU 前 5 保护 — 新抓 3 张只淘汰最旧非保护项', async () => {
  const tabs = capTabs(23).map((t) => ({
    ...t, lastAccessed: t.id <= 5 ? 1000 - t.id : 100 - t.id,
  }))
  const bg = backgroundHarness({tabs})
  bg.sessionStore.screenshotCache = {
    v: 2,
    order: Array.from({length: 20}, (_, i) => i + 1),
    entries: Object.fromEntries(Array.from({length: 20}, (_, i) => [String(i + 1), `d${i + 1}`])),
  }
  for (const id of [21, 22, 23]) await bg.cacheScreenshot(id, `d${id}`)
  const keep = [1, 2, 3, 4, 5].every((id) => capGet(bg, id) === `d${id}`)
  const evicted = [6, 7, 8].every((id) => !capHas(bg, id))
  return [keep && evicted && capOrder(bg).length <= 20,
    `keep=${keep} evicted=${evicted} order=${JSON.stringify(capOrder(bg))}`]
})

await safeOkAsync('CAP-10: P2 固定项保护 — 低 MRU 固定 tab 截屏不被淘汰', async () => {
  const favUrl = 'https://fav30.com/'
  const tabs = capTabs(30, {favorites: [30]}).map((t) => t.id === 30 ? {...t, url: favUrl} : t)
  const bg = backgroundHarness({tabs, favorites: ['https://fav30.com']})
  await bg.cacheScreenshot(30, 'd30')
  for (let i = 1; i <= 25; i++) await bg.cacheScreenshot(i, `d${i}`)
  return [capGet(bg, 30) === 'd30' && capOrder(bg).length <= 20,
    `d30=${capGet(bg, 30)} order=${JSON.stringify(capOrder(bg))}`]
})

await safeOkAsync('CAP-11: P2 保护数 >20 — 仍受上限约束且保留最近 20 个', async () => {
  const favorites = Array.from({length: 25}, (_, i) => `https://p${i + 1}.com`)
  const tabs = favorites.map((url, i) => ({
    id: i + 1, windowId: 1, index: i, active: i === 24, url: `${url}/`,
    title: `P${i + 1}`, lastAccessed: 100 - i,
  }))
  const bg = backgroundHarness({tabs, favorites})
  for (let i = 1; i <= 25; i++) await bg.cacheScreenshot(i, `d${i}`)
  const order = capOrder(bg)
  return [order.length <= 20 && order.join(',') === Array.from({length: 20}, (_, i) => i + 6).join(','),
    `order=${JSON.stringify(order)}`]
})

await safeOkAsync('CAP-12: 受限页 — captureVisibleTab 抛错不重试、无写入、无未处理拒绝', async () => {
  let unhandled = 0
  const onUnhandled = () => { unhandled++ }
  process.on('unhandledRejection', onUnhandled)
  try {
    const bg = backgroundHarness({
      tabs: capTabs(1), captureError: new Error('restricted page'),
    })
    bg.fireActivated({tabId: 1, windowId: 1})
    await bg.tick(500)
    await new Promise((resolve) => setImmediate(resolve))
    return [
      bg.captureCalls.length === 1 && !capHas(bg, 1) && unhandled === 0,
      `calls=${bg.captureCalls.length} cache=${JSON.stringify(capCache(bg))} unhandled=${unhandled}`,
    ]
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

// ---- 汇总 ----
const failed = results.filter((r) => !r.pass)
for (const r of results) {
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ' — ' + r.detail : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length) process.exit(1)
