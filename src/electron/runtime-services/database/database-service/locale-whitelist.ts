/**
 * 标签别名 locale 白名单校验（纯 Node 模块，零 electron / electron-conf 依赖）
 *
 * 从 database.ts 就地剥离：database.ts 顶层 `import { app } from 'electron'`，
 * Stage2 S-B `AnalysisDbWriterProcess`（utilityProcess 子进程入口）必须复用
 * `normalizeSupportedLocale` 但严禁把 electron 主进程模块卷入子进程加载链，
 * 故本函数与白名单常量下沉至此纯模块，database.ts 保持原导出路径兼容 re-export。
 *
 * @doc-anchor: docs/specs/stage2-analysis-pipeline-worker-optimization-spec.md#2-进程线程三层拓扑唯一基座裁决
 */

import { SUPPORTED_LANGUAGES_KEY, LogCategory, logger } from '@firefly/shared'

/**
 * 语言白名单兜底 locale（Issue 02：单表 tag_aliases 后 locale 为普通列值，仍须白名单校验防脏值入库）
 */
export const TAG_ALIASES_FALLBACK_LOCALE = 'en-US'

/** 未知 locale 去重告警缓存容量上限（满额后静默抑制新增告警且不清空，防日志洪泛与内存无限增长） */
const MAX_WARNED_UNKNOWN_LOCALES = 32

/** 告警日志中未知 locale 展示的最大 Unicode 码点数 */
const MAX_LOGGED_LOCALE_CODEPOINTS = 32

/** ASCII 控制字符匹配正则（日志防注入清洗） */
// eslint-disable-next-line no-control-regex
const ASCII_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g

/** BCP-47 合法标签结构校验（主语言 2-3 位字母 + 可选 1-8 位字母数字子标签，拦截 zh-/zh--CN/含控制字符脏输入） */
const BCP47_SUBTAG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/

/**
 * 从单一事实源 SUPPORTED_LANGUAGES_KEY 派生只读 Set/Map，彻底杜绝普通对象查找引发的
 * `__proto__` / `constructor` / `toString` 原型链污染及双源漂移。
 */
const SUPPORTED_SET: ReadonlySet<string> = new Set<string>(SUPPORTED_LANGUAGES_KEY)

const LOWERCASE_SUPPORTED_MAP: ReadonlyMap<string, string> = new Map<string, string>(
  SUPPORTED_LANGUAGES_KEY.map(code => [code.trim().replace(/_/g, '-').toLowerCase(), code])
)

const PRIMARY_LANG_LOCALE_MAP: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>()
  for (const code of SUPPORTED_LANGUAGES_KEY) {
    const primary = code.trim().replace(/_/g, '-').toLowerCase().split('-')[0]
    // 遵循 SUPPORTED_LANGUAGES_KEY 声明顺序，首次出现的主语言子标签绑定至该规范 locale
    if (primary && !map.has(primary)) {
      map.set(primary, code)
    }
  }
  return map
})()

/** 有界未知 locale 告警去重集合（上限 MAX_WARNED_UNKNOWN_LOCALES） */
const warnedUnknownLocales = new Set<string>()

/**
 * 将任意未知输入安全转换为待清洗字符串，避免 Object.create(null) / Symbol 触发隐式转换异常
 */
function stringifyRawLocale(locale: unknown): string {
  if (typeof locale === 'string') {
    return locale
  }
  if (locale === null) {
    return 'null'
  }
  if (locale === undefined) {
    return 'undefined'
  }
  try {
    return String(locale)
  } catch {
    try {
      return Object.prototype.toString.call(locale)
    } catch {
      return '[unserializable]'
    }
  }
}

/**
 * 清洗 ASCII 控制字符并按 Unicode 码点安全截断（避免切断 emoji / UTF-16 代理对）。
 * 先按 2×码点上限预切 UTF-16 窗口，再通过 Array.from 按码点截取，兼顾 O(1) 内存与代理对完整性。
 */
function sanitizeLocaleForLog(locale: unknown): string {
  const cleaned = stringifyRawLocale(locale).replace(ASCII_CONTROL_CHARS_RE, '')
  const boundedWindow = cleaned.slice(0, MAX_LOGGED_LOCALE_CODEPOINTS * 2)
  return Array.from(boundedWindow).slice(0, MAX_LOGGED_LOCALE_CODEPOINTS).join('')
}

/**
 * 有界去重输出未知 locale 告警
 */
function warnUnknownLocale(locale: unknown): void {
  if (warnedUnknownLocales.size >= MAX_WARNED_UNKNOWN_LOCALES) {
    return
  }
  const safeDisplay = sanitizeLocaleForLog(locale)
  const dedupKey =
    typeof locale === 'string' ? `s:${safeDisplay}` : `n:${typeof locale}:${safeDisplay}`
  if (warnedUnknownLocales.has(dedupKey)) {
    return
  }
  warnedUnknownLocales.add(dedupKey)
  logger.warn(
    LogCategory.DATABASE,
    `非法语言 locale "${safeDisplay}"，别名 locale 回退 ${TAG_ALIASES_FALLBACK_LOCALE}`
  )
}

/**
 * 校验并归一标签别名 locale。
 * 4 步解析流水线：
 * 1. 快路径：精确命中 SUPPORTED_SET 原样返回；
 * 2. 大小写/下划线规范精确匹配（如 pt_pt -> pt-PT、zh_CN -> zh-CN）；
 * 3. 主语言子标签折叠并经 SUPPORTED_SET.has 二次核验（覆盖裸码、地区变体及三段式 BCP-47 如 zh-Hans-CN）；
 * 4. 兜底回退 en-US 并经有界去重与控制字符清洗/码点安全截断后记 warn。
 * 单表 tag_aliases 下 locale 是普通列，本函数只做白名单校验，不再拼表名（杜绝 SQL 注入面）。
 * @param locale 如 zh-CN、zh、zh-Hans-CN、pt_pt
 */
export function normalizeSupportedLocale(locale: unknown): string {
  if (typeof locale !== 'string' || !locale.trim()) {
    warnUnknownLocale(locale)
    return TAG_ALIASES_FALLBACK_LOCALE
  }

  // Step 1（快路径）：精确命中受控白名单
  if (SUPPORTED_SET.has(locale)) {
    return locale
  }

  // Step 2（大小写/下划线规范精确匹配）
  const normalized = locale.trim().replace(/_/g, '-').toLowerCase()
  const exactNormalized = LOWERCASE_SUPPORTED_MAP.get(normalized)
  if (exactNormalized !== undefined && SUPPORTED_SET.has(exactNormalized)) {
    return exactNormalized
  }

  // Step 3（主语言子标签归一化 + BCP-47 结构校验 + SUPPORTED_SET 二次核验）
  if (BCP47_SUBTAG_RE.test(normalized)) {
    const primary = normalized.split('-')[0]
    const folded = primary ? PRIMARY_LANG_LOCALE_MAP.get(primary) : undefined
    if (folded !== undefined && SUPPORTED_SET.has(folded)) {
      return folded
    }
  }

  // Step 4（非法兜底 + 有界去重与日志清洗）
  warnUnknownLocale(locale)
  return TAG_ALIASES_FALLBACK_LOCALE
}

/** 汉字 Unicode 范围（与 build-semantic-pack.ts R-E 守门及 core-engine 写入闸对齐） */
const CJK_HAN_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
/** 裸机器码前缀（严禁把受控码/扩展码当作可读 lemma 写入 tag_aliases） */
const MACHINE_CODE_LEMMA_REGEX = /^(?:omw|hownet|builtin|_ext|dim)\./i

/**
 * 写入侧严格语言隔离闸：校验待写入 tag_aliases 的 lemma 是否允许落入目标 locale。
 * 非中/日语言（如 en-US、ko-KR、de-DE 等）严禁写入含汉字的 lemma 或裸受控码。
 */
export function isAliasLemmaAllowedForLocale(locale: string, lemma: string): boolean {
  if (typeof lemma !== 'string') return false
  const trimmed = lemma.trim()
  if (!trimmed) return false
  if (MACHINE_CODE_LEMMA_REGEX.test(trimmed)) return false
  const lowerLocale = (locale || '').trim().toLowerCase()
  const allowsHan =
    lowerLocale.startsWith('zh') ||
    lowerLocale.startsWith('cmn') ||
    lowerLocale.startsWith('ja') ||
    lowerLocale.startsWith('jpn')
  if (!allowsHan && CJK_HAN_REGEX.test(trimmed)) {
    return false
  }
  return true
}
