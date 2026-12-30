/**
 * 全端统一的「区域 + 语言」受众与社群判定工具
 *
 * 收口所有需要结合时区区域（AppRegion）与界面语言（activeLanguage）的差异化判定：
 * 1. Alight 首次欢迎向导公众号口令门禁：中国大陆时区（cn）且界面语言为中文；
 * 2. 顶部社群按钮与「关于」弹窗社区入口：非中国大陆时区（intl）且界面语言非中文 -> 国际社群（Telegram）；
 *    其余（中国大陆时区，或海外中文用户）-> 国内社群（微信群 / 中文频道）。
 */

import { normalizePrimaryLanguage } from '../../shared/full-edition-url'
import type { AppRegion } from './app-region'

/**
 * 判断语言码是否为中文（涵盖 zh / zh-CN / zh-TW / zh-HK / zh-MO / zh-SG 等）
 */
export function isChineseLanguage(lang?: string | null): boolean {
  return normalizePrimaryLanguage(lang) === 'zh'
}

/**
 * 判断 Alight（search_free）是否需要展示「关注公众号填口令」步骤：
 * 仅在无云端账号版本（search_free）、中国大陆时区（cn）且用户所选语言为中文时触发。
 */
export function shouldRequireAlightOaPasscode(params: {
  hasCloudAccount: boolean
  region: AppRegion
  language?: string | null
}): boolean {
  if (params.hasCloudAccount) return false
  return params.region === 'cn' && isChineseLanguage(params.language)
}

/**
 * 判断社群入口是否应切换为国际版形态（Telegram 二维码与国际频道）：
 * 仅当时区非中国大陆（intl）且用户当前语言非中文时返回 true。
 */
export function shouldUseIntlCommunity(params: {
  region: AppRegion
  language?: string | null
}): boolean {
  return params.region !== 'cn' && !isChineseLanguage(params.language)
}

/**
 * 判断社群入口是否使用国内中文形态（微信群 / 中文频道 / 知乎圈子）
 */
export function shouldUseCnCommunity(params: {
  region: AppRegion
  language?: string | null
}): boolean {
  return !shouldUseIntlCommunity(params)
}
