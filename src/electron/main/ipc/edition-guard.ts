/**
 * 主进程版本门禁（EditionGuard）
 * 在 `search_free` 构建下对非白名单 IPC 通道执行主进程级硬拦截，同时显式放行基础 ASR 字幕链路。
 */

import { isSearchFreeEdition, type FireflyEdition } from '../../../shared/edition'

export interface EditionBlockedError {
  ok: false
  code: 'EDITION_NOT_SUPPORTED'
  edition: 'search_free'
  channel: string
  message: string
}

const ALLOWED_ASR_CHANNEL_PATTERNS: RegExp[] = [
  /^subtitle:asr/i,
  /^asr:/i,
  /^transcription:(start|stop|status|get|list|export)/i,
  /^media:subtitle:(get|load|extract|asr)/i
]

const BLOCKED_CHANNEL_PATTERNS: RegExp[] = [
  /^organize:/i,
  /^virtual-dir:/i,
  /^virtualDirectory:/i,
  /^plugin-center:/i,
  /^plugins:(install|uninstall|enable|disable|catalog|marketplace)/i,
  /^account:/i,
  /^auth:(login|logout|session|oauth|profile|sync)/i,
  /^license:/i,
  /^subscription:/i,
  /^entitlement:/i,
  /^external-api:/i,
  /^workflow:/i,
  /^tts:/i,
  /^voice-tts:/i,
  /^nsfw:/i,
  /^perception-nsfw:/i,
  /^subtitle:translate/i,
  /^subtitle:bilingual/i,
  /^translation:/i,
  /^backfill:(enqueue|run|resume|list)/i
]

export function isIpcChannelAllowedInEdition(channel: string, edition?: FireflyEdition): boolean {
  const isFree = edition ? edition === 'search_free' : isSearchFreeEdition()
  if (!isFree) return true
  const trimmed = String(channel || '').trim()
  if (!trimmed) return false
  if (ALLOWED_ASR_CHANNEL_PATTERNS.some(re => re.test(trimmed))) return true
  return !BLOCKED_CHANNEL_PATTERNS.some(re => re.test(trimmed))
}

export function createEditionBlockedError(channel: string): EditionBlockedError {
  return {
    ok: false,
    code: 'EDITION_NOT_SUPPORTED',
    edition: 'search_free',
    channel,
    message: `Channel "${channel}" is not available in Firefly Alight (search_free) edition.`
  }
}

export function guardIpcHandler<TArgs extends unknown[], TResult>(
  channel: string,
  handler: (...args: TArgs) => Promise<TResult> | TResult,
  edition?: FireflyEdition
): (...args: TArgs) => Promise<TResult | EditionBlockedError> {
  return async (...args: TArgs) => {
    if (!isIpcChannelAllowedInEdition(channel, edition)) {
      return createEditionBlockedError(channel)
    }
    return await handler(...args)
  }
}
