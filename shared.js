/**
 * Shared Script
 * 集中平台判断、默认快捷键与默认图标；在 content script 与设置页注入顺序中必须排第一。
 * MV3 无 ES module import：classic script 的全局 var Shared 在同一 isolated world 内可见。
 */

var Shared = (function () {
  // 平台自适应默认快捷键：macOS 用 Command+E/D，Windows/Linux 用 Alt+E/D。
  // Windows 上 metaKey=Win 键，Win+E 被系统占用且网页收不到，故改用 Alt。
  var IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')
  var DEFAULT_TAB_SHORTCUT = IS_MAC
    ? {modifiers: ['metaKey'], key: 'e', code: 'KeyE'}
    : {modifiers: ['altKey'], key: 'e', code: 'KeyE'}
  var DEFAULT_SEARCH_SHORTCUT = IS_MAC
    ? {modifiers: ['metaKey'], key: 'd', code: 'KeyD'}
    : {modifiers: ['altKey'], key: 'd', code: 'KeyD'}

  // 视为"未自定义"的旧默认值；命中任一即迁移到当前平台默认：
  // - Option+` / Option+D（更早版本）
  // - Command+E / Command+D（旧默认，让 Windows 老用户从不可用的 Win 键自动迁移）
  var LEGACY_TAB_SHORTCUTS = [
    {modifiers: ['altKey'], key: 'Backquote', code: 'Backquote'},
    {modifiers: ['metaKey'], key: 'e', code: 'KeyE'},
  ]
  var LEGACY_SEARCH_SHORTCUTS = [
    {modifiers: ['altKey'], key: 'd', code: 'KeyD'},
    {modifiers: ['metaKey'], key: 'd', code: 'KeyD'},
  ]

  // 默认地球图标 SVG (用于 Favicon 失败或缩略图失败时的回退)
  var DEFAULT_ICON =
    'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iIzY2NiI+PHBhdGggZD0iTTEyIDJDNi40OCAyIDIgNi40OCAyIDEyczQuNDggMTAgMTAgMTAgMTAtNC40OCAxMC0xMFMxNy41MiAyIDEyIDJ6bS0xIDE3LjkzYy0zLjk1LS40OS03LTMuODUtNy03LjkzIDAtLjYyLjA4LTEuMjEuMjEtMS43OUw5IDE1djFjMCAxLjEuOSAyIDIgMnYxLjkzem02LjktMi41NGMtLjI2LS44MS0xLTEuMzktMS45LTEuMzloLTF2LTNjMC0uNTUtLjQ1LTEtMS0xSDh2LTJoMmMuNTUgMCAxLS40NSAxLTFWN2gyYzEuMSAwIDItLjkgMi0ydi0uNDFjMi45MyAxLjE5IDUgNC4wNiA1IDcuNDEgMCAyLjA4LS44IDMuOTctMi4xIDUuMzl6Ii8+PC9zdmc+'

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

  /** 比较两个快捷键是否等价：忽略 display 与 modifiers 顺序，key/code 大小写不敏感 */
  function shortcutsEqual(a, b) {
    if (!isValidShortcut(a) || !isValidShortcut(b)) return false
    if (a.key.toLowerCase() !== b.key.toLowerCase()) return false
    if (a.code.toLowerCase() !== b.code.toLowerCase()) return false
    if (a.modifiers.length !== b.modifiers.length) return false
    var seen = new Set(a.modifiers)
    return b.modifiers.every((m) => seen.has(m))
  }

  /** IME 组合期事件判定：拼音候选未确认时不得触发快捷键/搜索动作 */
  function isComposingEvent(event) {
    return !!(event && (event.isComposing || event.keyCode === 229))
  }

  return {
    IS_MAC,
    DEFAULT_TAB_SHORTCUT,
    DEFAULT_SEARCH_SHORTCUT,
    LEGACY_TAB_SHORTCUTS,
    LEGACY_SEARCH_SHORTCUTS,
    DEFAULT_ICON,
    isLegacyDefault,
    isValidShortcut,
    shortcutsEqual,
    isComposingEvent,
  }
})()
