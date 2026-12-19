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

// ---- 1. 语法检查（四个 JS）----
for (const f of ['background.js', 'content.js', 'search-ui.js', 'options.js']) {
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
    sync: {get: (_k, cb) => cb && cb({})},
    onChanged: {addListener() {}},
    session: {get: () => Promise.resolve({}), set: () => Promise.resolve()},
  },
  runtime: {
    onMessage: {addListener() {}},
    onCommand: {addListener() {}},
    sendMessage: () => {},
    getURL: (p) => `chrome-extension://fake/${p}`,
    lastError: undefined,
  },
  tabs: {
    query: (_a, cb) => cb && cb([]),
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
  style: {}, textContent: '', value: '', placeholder: '',
  classList: {add() {}, remove() {}, toggle() {}, contains: () => false},
  appendChild() {}, setAttribute() {}, addEventListener() {}, querySelector: () => stubEl(),
  contains: () => false, blur() {}, focus() {},
})
const document = {
  addEventListener() {},
  getElementById: () => stubEl(),
  querySelectorAll: () => [],
  createElement: () => stubEl(),
  body: {appendChild() {}},
}
const ctx = vm.createContext({
  chrome, document, console,
  navigator: {platform: 'Win32', userAgent: 'Mozilla/5.0 Chrome/120 Safari/537.36'},
  URL, Map, Set, Promise, Object, Array, JSON, String, Number, Date, Math, RegExp, Error,
  setTimeout, clearTimeout,
})
let loaded = true
for (const f of ['background.js', 'content.js', 'search-ui.js']) {
  try {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, {filename: f})
  } catch (e) {
    ok(`vm load: ${f}`, false, e.message)
    loaded = false
  }
}
ok('vm 加载真实源码', loaded)

// 从沙箱取函数（顶层 class 需 runInContext 取值）
const get = (expr) => vm.runInContext(expr, ctx)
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
  const tab = get('DEFAULT_TAB_SHORTCUT')
  const search = get('DEFAULT_SEARCH_SHORTCUT')
  ok('Windows 默认切换键 Alt+E',
    tab.modifiers.length === 1 && tab.modifiers[0] === 'altKey' && tab.code === 'KeyE',
    JSON.stringify(tab))
  ok('Windows 默认搜索键 Alt+D',
    search.modifiers.length === 1 && search.modifiers[0] === 'altKey' && search.code === 'KeyD',
    JSON.stringify(search))
  // 迁移：旧 Command 默认值被判为 legacy，应回落到平台默认
  const legacy = get('isLegacyDefault')
  ok('旧 Command 默认值被识别为 legacy（触发迁移）',
    legacy({modifiers: ['metaKey'], key: 'e', code: 'KeyE'}, get('LEGACY_TAB_SHORTCUTS')) === true &&
    legacy({modifiers: ['metaKey'], key: 'd', code: 'KeyD'}, get('LEGACY_SEARCH_SHORTCUTS')) === true)
  // 用户自定义值不应被误判为 legacy
  ok('用户自定义快捷键不被误判为 legacy',
    legacy({modifiers: ['ctrlKey'], key: 'k', code: 'KeyK'}, get('LEGACY_TAB_SHORTCUTS')) === false)
}

// ---- 5c. macOS 平台走 Command 默认 ----
{
  try {
    const macCtx = vm.createContext({
      chrome, document, console,
      navigator: {platform: 'MacIntel', userAgent: 'Mozilla/5.0 Chrome/120 Safari/537.36'},
      URL, Map, Set, Promise, Object, Array, JSON, String, Number, Date, Math, RegExp, Error,
      setTimeout, clearTimeout,
    })
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8'), macCtx, {filename: 'content.js(mac)'})
    const macTab = vm.runInContext('DEFAULT_TAB_SHORTCUT', macCtx)
    const macSearch = vm.runInContext('DEFAULT_SEARCH_SHORTCUT', macCtx)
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
  const norm = get('normalizeUrlForMatch')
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
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8')
    const c = vm.createContext({chrome, document, console, navigator: {platform: 'Win32'}, URL, Map, Set, Promise, Object, Array, JSON, String, Number, Date, Math, RegExp, Error, setTimeout})
    vm.runInContext(src, c, {filename: f})
    const valid = vm.runInContext('isValidShortcut', c)
    ok(`${f}: isValidShortcut 拒绝缺字段`,
      valid({modifiers: ['metaKey'], code: 'KeyD'}) === false && valid(null) === false &&
      valid({modifiers: ['metaKey'], key: 'd', code: 'KeyD'}) === true)
  } catch (e) {
    ok(`${f}: isValidShortcut 校验`, false, e.message)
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

// ---- 汇总 ----
const failed = results.filter((r) => !r.pass)
for (const r of results) {
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ' — ' + r.detail : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length) process.exit(1)
