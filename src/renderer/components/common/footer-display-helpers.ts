import { ErrorNormalizer } from '@firefly/shared'

/**
 * 构建时注入的环境标识原始值（"区域 - 环境 - 分支"）
 * 使用 typeof 守卫：配置变更后 dev server 未重启时 define 未注入，
 * 裸标识符会抛 ReferenceError，typeof 检查则安全返回空串
 */
const DEV_BUILD_LABEL_RAW: string = typeof __BUILD_LABEL__ !== 'undefined' ? __BUILD_LABEL__ : ''

/**
 * 将构建时注入的 __BUILD_LABEL__ 映射为本地化显示文案
 * 例如 "INTL - development - pay" → "国际版 - 开发 - pay"
 *
 * t() 是构建期字符串提取宏，只接受静态字符串字面量、不支持运行时变量，
 * 因此 region/env 映射不能写成 t(查表结果)，必须在函数作用域内用静态 t('...') 逐条返回。
 */
export function getDevBuildLabel(t: (s: string) => string): string {
  const parts = (DEV_BUILD_LABEL_RAW || '').split(' - ')
  if (parts.length < 3) return DEV_BUILD_LABEL_RAW
  // 区域 → 本地化显示名
  const regionLabels: Record<string, string> = { CN: t('国内版'), INTL: t('国际版') }
  // 构建环境 → 本地化显示名
  const envLabels: Record<string, string> = {
    development: t('开发'),
    canary: t('灰度'),
    production: t('生产')
  }
  const region = regionLabels[parts[0]] || parts[0]
  const env = envLabels[parts[1]] || parts[1]
  const branch = parts.slice(2).join(' - ')
  return `${region} - ${env} - ${branch}`
}

/**
 * 过滤底层工程术语与英文堆栈串，杜绝将 GGUF / llama-server / ONNX / n_gpu_layers / Step B1 / tok/s / AbortError 等技术黑话透传到 Footer
 */
export function hasTechnicalJargon(text: string): boolean {
  return (
    /\b(?:GGUF|llama-server|ONNX\w*|Error|Exception|Errno|ECONN\w*|ETIMEDOUT|panic|stack backtrace|n_gpu_layers|Step\s*B1|AbortError|REQUEST_TIMEOUT|partial\s+offload|ctx_size)\b/i.test(
      text
    ) || /\btok\/s\b/i.test(text)
  )
}

/**
 * 从归一化错误结果中挑选面向用户的友好大白话文案，阻断底层技术术语透传
 */
export function pickFriendlyErrorText(
  normalized: ReturnType<typeof ErrorNormalizer.normalize>,
  completeInfo: ReturnType<typeof ErrorNormalizer.getCompleteErrorInfo>
): string | null {
  const isKnownType = Boolean(normalized.code) && normalized.code !== 'UNKNOWN_ERROR'
  const rawDetails = typeof normalized.details === 'string' ? normalized.details.trim() : ''
  const hasReadableChineseMessage =
    rawDetails.length > 0 && /[\u4e00-\u9fa5]/.test(rawDetails) && !hasTechnicalJargon(rawDetails)
  const msg =
    (isKnownType ? completeInfo.userMessage : null) ||
    (hasReadableChineseMessage ? rawDetails : null) ||
    completeInfo.userMessage
  return typeof msg === 'string' && msg.trim() ? msg.trim() : null
}
