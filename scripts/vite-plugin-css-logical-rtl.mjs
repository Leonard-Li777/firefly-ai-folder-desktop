/**
 * Vite 编译期 CSS 物理方向属性 → CSS Logical Properties 自动转换插件（零依赖）。
 *
 * 设计目标：
 * - 在严格不修改 .tsx 业务组件的前提下，将 Tailwind v4 及普通 CSS 中的物理方向属性
 *   （margin-left/right、padding-left/right、left/right、border-l/r、rounded-l/r、
 *   text-align: left/right、float/clear 等）原地转换为标准 CSS 逻辑属性。
 * - 0% CSS 体积膨胀、0 选择器特异性抬升、其余 LTR 语种 100% 像素等价。
 *
 * 安全豁免机制：
 * 1. 自动跳过 @keyframes / @-webkit-keyframes 块内声明，不破坏物理动画。
 * 2. 自动跳过 left/right 居中表达式（50%、calc(1/2 * 100%)、calc(50% +/- ...)），保护居中浮层与弹窗。
 * 3. 支持 /* rtl:ignore *\/ 与 /*! rtl:ignore *\/ 注释逃生舱（生产构建建议用 /*! rtl:ignore *\/ 以防压缩器剥离）。
 */

const PHYSICAL_PROP_MAP = new Map([
  ['margin-left', 'margin-inline-start'],
  ['margin-right', 'margin-inline-end'],
  ['padding-left', 'padding-inline-start'],
  ['padding-right', 'padding-inline-end'],
  ['left', 'inset-inline-start'],
  ['right', 'inset-inline-end'],
  ['border-left', 'border-inline-start'],
  ['border-left-width', 'border-inline-start-width'],
  ['border-left-style', 'border-inline-start-style'],
  ['border-left-color', 'border-inline-start-color'],
  ['border-right', 'border-inline-end'],
  ['border-right-width', 'border-inline-end-width'],
  ['border-right-style', 'border-inline-end-style'],
  ['border-right-color', 'border-inline-end-color'],
  ['border-top-left-radius', 'border-start-start-radius'],
  ['border-bottom-left-radius', 'border-end-start-radius'],
  ['border-top-right-radius', 'border-start-end-radius'],
  ['border-bottom-right-radius', 'border-end-end-radius'],
  ['scroll-margin-left', 'scroll-margin-inline-start'],
  ['scroll-margin-right', 'scroll-margin-inline-end'],
  ['scroll-padding-left', 'scroll-padding-inline-start'],
  ['scroll-padding-right', 'scroll-padding-inline-end']
])

const VALUE_KEYWORD_MAP = new Map([
  ['text-align', { left: 'start', right: 'end' }],
  ['float', { left: 'inline-start', right: 'inline-end' }],
  ['clear', { left: 'inline-start', right: 'inline-end' }]
])

const RTL_IGNORE_RE = /\/\*!?\s*rtl:ignore\s*\*\//i

/**
 * 线性时间判断 left/right 是否为居中表达式（50%、calc(1/2 * 100%)、calc(50% +/- ...)），
 * 避免复杂正则回溯并兼容嵌套括号如 calc(50% - var(--offset))。
 */
function isCenterInsetValue(normalized) {
  if (normalized === '50%') return true
  if (!normalized.startsWith('calc(') || !normalized.endsWith(')')) return false
  const inner = normalized.slice(5, -1).trim()
  if (
    inner === '50%' ||
    inner.startsWith('50% ') ||
    inner.startsWith('50%+') ||
    inner.startsWith('50%-')
  ) {
    return true
  }
  const compact = inner.replace(/\s+/g, '')
  return compact === '1/2*100%' || compact === '100%*1/2'
}

/**
 * 去除注释与尾部 !important 后归一化属性值，用于判断 left/right 居中表达式豁免。
 */
function normalizeValueForCheck(rawValue) {
  return rawValue
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/!important\s*$/i, '')
    .trim()
    .toLowerCase()
}

/**
 * 转换单条 CSS 声明（不含末尾分号或右大括号）。
 */
function transformDeclaration(segment, ignoreNext) {
  if (ignoreNext || RTL_IGNORE_RE.test(segment)) {
    return segment
  }

  // 在字符串、转义、括号与注释之外寻找首个冒号
  let colonIdx = -1
  let parenDepth = 0
  let quote = ''
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote) {
      if (ch === '\\') {
        i++
      } else if (ch === quote) {
        quote = ''
      }
      continue
    }
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '/' && segment[i + 1] === '*') {
      const end = segment.indexOf('*/', i + 2)
      if (end === -1) break
      i = end + 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '(') {
      parenDepth++
      continue
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--
      continue
    }
    if (ch === ':' && parenDepth === 0) {
      colonIdx = i
      break
    }
  }

  if (colonIdx === -1) return segment

  const rawProp = segment.slice(0, colonIdx)
  const rawValue = segment.slice(colonIdx + 1)

  // 剥离属性名前的空白与注释，保留原始前缀格式
  const propMatch = rawProp.match(/^([\s\S]*?)([a-zA-Z_-][a-zA-Z0-9_-]*)(\s*)$/)
  if (!propMatch) return segment

  const [, leading, propName, trailing] = propMatch
  const lowerProp = propName.toLowerCase()

  // 跳过自定义变量与 at-rule
  if (lowerProp.startsWith('--') || leading.trimStart().startsWith('@')) {
    return segment
  }

  // 1. 属性名映射（如 margin-left -> margin-inline-start）
  const logicalProp = PHYSICAL_PROP_MAP.get(lowerProp)
  if (logicalProp) {
    // left/right 居中表达式豁免：保护 left-1/2 -translate-x-1/2 居中布局（兼容 dev calc(1/2 * 100%) 与 build 50%）
    if (lowerProp === 'left' || lowerProp === 'right') {
      const normalized = normalizeValueForCheck(rawValue)
      if (isCenterInsetValue(normalized)) {
        return segment
      }
    }
    return `${leading}${logicalProp}${trailing}:${rawValue}`
  }

  // 2. 属性值关键字映射（如 text-align: left -> text-align: start）
  const valueMap = VALUE_KEYWORD_MAP.get(lowerProp)
  if (valueMap) {
    const valMatch = rawValue.match(/^(\s*)(left|right)(\s*(?:!important)?\s*)$/i)
    if (valMatch) {
      const [, vLead, keyword, vTrail] = valMatch
      const mapped = valueMap[keyword.toLowerCase()]
      if (mapped) {
        return `${rawProp}:${vLead}${mapped}${vTrail}`
      }
    }
  }

  return segment
}

/**
 * 将编译后的 CSS 字符串中的物理方向声明原地转换为 CSS Logical Properties。
 * @param {string} css
 * @returns {string}
 */
export function transformCssToLogical(css) {
  if (!css || typeof css !== 'string') return css

  const out = []
  /** @type {Array<{ isKeyframes: boolean, ignoreBlock: boolean }>} */
  const stack = []
  let stmtStart = 0
  let parenDepth = 0
  let quote = ''
  let pendingIgnore = false

  const isInSkippedBlock = () => stack.some(s => s.isKeyframes || s.ignoreBlock)

  for (let i = 0; i < css.length; i++) {
    const ch = css[i]

    if (quote) {
      if (ch === '\\') {
        i++
      } else if (ch === quote) {
        quote = ''
      }
      continue
    }

    // 跳过引号外的 CSS 转义（如 Tailwind 任意值选择器 .before\:content-\[\'\'\]）
    if (ch === '\\') {
      i++
      continue
    }

    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      if (end === -1) break
      const commentText = css.slice(i, end + 2)
      if (RTL_IGNORE_RE.test(commentText)) {
        pendingIgnore = true
      }
      i = end + 1
      continue
    }

    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }

    if (ch === '(') {
      parenDepth++
      continue
    }

    if (ch === ')') {
      if (parenDepth > 0) parenDepth--
      continue
    }

    if (parenDepth > 0) continue

    if (ch === '{') {
      const prelude = css.slice(stmtStart, i)
      const trimmedPrelude = prelude
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .trim()
        .toLowerCase()
      const isKeyframes = /^@(?:-webkit-|-moz-|-o-)?keyframes\b/.test(trimmedPrelude)
      const ignoreBlock = pendingIgnore || RTL_IGNORE_RE.test(prelude)
      stack.push({ isKeyframes, ignoreBlock })
      out.push(prelude, '{')
      stmtStart = i + 1
      pendingIgnore = false
      continue
    }

    if (ch === ';' || ch === '}') {
      const segment = css.slice(stmtStart, i)
      if (stack.length > 0 && !isInSkippedBlock()) {
        out.push(transformDeclaration(segment, pendingIgnore))
      } else {
        out.push(segment)
      }
      out.push(ch)
      if (ch === '}' && stack.length > 0) {
        stack.pop()
      }
      stmtStart = i + 1
      pendingIgnore = false
      continue
    }
  }

  if (stmtStart < css.length) {
    out.push(css.slice(stmtStart))
  }

  return out.join('')
}

const EXCLUDED_CSS_QUERY_RE = /[?&](?:worker|sharedworker|raw|url|commonjs-proxy)\b/

/**
 * Vite 插件：在 Tailwind v4（enforce: 'pre'）与 vite:css 编译后、vite:css-post 打包前，
 * 将 CSS 物理方向属性原地逻辑化（不设 enforce: 'post'，避免在 vite:css-post 转 JS 后才介入）。
 */
export function cssLogicalRtlPlugin() {
  return {
    name: 'ff-css-logical-rtl',
    transform(code, id) {
      if (EXCLUDED_CSS_QUERY_RE.test(id)) return null
      const cleanId = id.split('?')[0]
      if (!cleanId.endsWith('.css')) return null
      const transformed = transformCssToLogical(code)
      if (transformed === code) return null
      return {
        code: transformed,
        map: null
      }
    }
  }
}

export default cssLogicalRtlPlugin
