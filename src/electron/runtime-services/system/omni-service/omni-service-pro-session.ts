// @oss-thin-shell: Ticket 05/06 OSS stdout/stdin Pro session frame parser & snapshot pub-sub shell (crypto delegated to @pro/omni/pro-handshake)
/**
 * OmniService Pro 匿名管道握手路由、单所有者 stdout 过滤与热更回滚/熔断辅助模块
 *
 * 规格锚点：docs/specs/decision-model-ffpc-and-omni-pro-binding-spec.md §2.3 / §3.3 / §6 设计点 3/4
 */

import type { Readable } from 'node:stream'
import {
  isProHandshakeEnabled,
  isProProtocolLine,
  MAX_PRO_HANDSHAKE_LINE_BYTES,
  ProHandshakeError,
  type ProHandshakeDriver,
  type ProHandshakeFailureReason,
  type ProSessionSnapshot
} from '@pro/omni/pro-handshake'
import { parseFireflyReadyLine, type FireflyReadyFrame } from './omni-status-contract'
import { isLocalDevRuntime } from '../../../main/worktree-env'

/** 普通业务日志单行缓冲上限（64 KiB），超限截断防内存膨胀 */
export const MAX_NORMAL_STDOUT_LINE_BYTES = 64 * 1024
/** 瞬时握手失败（exit 75 / timeout）在 doStart 内的最大重试次数 */
export const MAX_PRO_HANDSHAKE_TRANSIENT_RETRIES = 2

const PRO_PREFIX_BUF = Buffer.from('FIREFLY_PRO_', 'utf-8')

/**
 * 是否阻断外部 Omni 实例采纳（覆盖启动前与崩溃后两处采纳点）：
 * - Pro 模式下默认一律阻断（严禁复用本进程未持有 sessionToken 的外部实例）
 * - 仅本地 dev 且显式配置 `FIREFLY_OMNI_ALLOW_EXTERNAL_ADOPT=1` 允许例外
 */
export function shouldSkipExternalAdoptionInPro(
  env: Record<string, string | undefined> = process.env
): boolean {
  if (!isProHandshakeEnabled()) {
    return false
  }
  if (isLocalDevRuntime() && env.FIREFLY_OMNI_ALLOW_EXTERNAL_ADOPT === '1') {
    return false
  }
  return true
}

function stripAnsiText(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

function couldBeProProtocolLine(buf: Buffer): boolean {
  if (buf.length === 0) return false
  const compareLen = Math.min(buf.length, PRO_PREFIX_BUF.length)
  return buf.subarray(0, compareLen).equals(PRO_PREFIX_BUF.subarray(0, compareLen))
}

export interface SingleOwnerStdoutRouterOptions {
  stdout: Readable | null | undefined
  handshakeDriver?: ProHandshakeDriver | null
  onReadyFrame: (frame: FireflyReadyFrame) => void
  onLogLine: (cleanLine: string) => void
}

/**
 * 宿主 `child.stdout` 唯一 `data` 监听所有者（Spec §3.3.4 / §6 设计点 4）：
 * - 按字节切分完整行，严禁将原始 `rawChunk` 送入 `logger.debug`；
 * - 协议行（`FIREFLY_PRO_*`）超 `4096B` 立即按 `protocol_violation` 终止且绝不进入日志；
 * - 普通日志单行超 `64 KiB` 截断并丢弃同行剩余字节。
 */
export function attachSingleOwnerStdoutRouter(options: SingleOwnerStdoutRouterOptions): void {
  const { stdout, handshakeDriver, onReadyFrame, onLogLine } = options
  if (!stdout) return

  let pendingChunks: Buffer[] = []
  let pendingBytes = 0
  let droppingOversizedNormalLine = false

  const takePendingBuffer = (): Buffer => {
    const merged =
      pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes)
    pendingChunks = []
    pendingBytes = 0
    return merged
  }

  const dispatchCompleteLine = (lineBuf: Buffer): void => {
    const rawByteLen = lineBuf.length
    const trimmedBuf =
      rawByteLen > 0 && lineBuf[rawByteLen - 1] === 0x0d
        ? lineBuf.subarray(0, rawByteLen - 1)
        : lineBuf
    const effectiveByteLen = trimmedBuf.length
    const rawText = trimmedBuf.toString('utf-8')

    // @pitfall: 严禁把 rawChunk 或 FIREFLY_PRO_* 协议行写入 logger.debug，防止握手帧与半包泄露进客户端日志
    if (isProProtocolLine(rawText)) {
      handshakeDriver?.feedProtocolLine(rawText, effectiveByteLen)
      return
    }

    const cleanLine = stripAnsiText(rawText)
    const readyFrame = parseFireflyReadyLine(cleanLine)
    if (readyFrame) {
      onReadyFrame(readyFrame)
    }

    const trimmedLog = cleanLine.trim()
    if (trimmedLog) {
      onLogLine(trimmedLog)
    }
  }

  stdout.on('data', (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf-8')
    let offset = 0

    while (offset < buf.length) {
      const nlIdx = buf.indexOf(0x0a, offset)

      if (droppingOversizedNormalLine) {
        if (nlIdx === -1) {
          return
        }
        droppingOversizedNormalLine = false
        offset = nlIdx + 1
        continue
      }

      if (nlIdx !== -1) {
        const seg = buf.subarray(offset, nlIdx)
        offset = nlIdx + 1
        if (pendingBytes === 0) {
          if (seg.length > MAX_NORMAL_STDOUT_LINE_BYTES && !couldBeProProtocolLine(seg)) {
            const truncated = stripAnsiText(
              seg.subarray(0, MAX_NORMAL_STDOUT_LINE_BYTES).toString('utf-8')
            ).trim()
            if (truncated) {
              onLogLine(`${truncated} [truncated]`)
            }
          } else {
            dispatchCompleteLine(seg)
          }
        } else {
          pendingChunks.push(seg)
          pendingBytes += seg.length
          const merged = takePendingBuffer()
          if (merged.length > MAX_NORMAL_STDOUT_LINE_BYTES && !couldBeProProtocolLine(merged)) {
            const truncated = stripAnsiText(
              merged.subarray(0, MAX_NORMAL_STDOUT_LINE_BYTES).toString('utf-8')
            ).trim()
            if (truncated) {
              onLogLine(`${truncated} [truncated]`)
            }
          } else {
            dispatchCompleteLine(merged)
          }
        }
        continue
      }

      // 无换行符，暂存至行缓冲并立即做协议帧 / 普通日志上限守卫
      const tail = buf.subarray(offset)
      offset = buf.length
      pendingChunks.push(tail)
      pendingBytes += tail.length

      if (pendingBytes > MAX_PRO_HANDSHAKE_LINE_BYTES) {
        const mergedPreview = takePendingBuffer()
        if (couldBeProProtocolLine(mergedPreview)) {
          // 协议行未见 \n 已超 4096B：立即按 protocol_violation 终止并丢弃同行后续分片，严禁泄漏至普通日志
          droppingOversizedNormalLine = true
          handshakeDriver?.feedProtocolLine(mergedPreview.toString('utf-8'), mergedPreview.length)
          return
        }
        if (mergedPreview.length > MAX_NORMAL_STDOUT_LINE_BYTES) {
          const truncated = stripAnsiText(
            mergedPreview.subarray(0, MAX_NORMAL_STDOUT_LINE_BYTES).toString('utf-8')
          ).trim()
          if (truncated) {
            onLogLine(`${truncated} [truncated]`)
          }
          droppingOversizedNormalLine = true
          return
        }
        pendingChunks = [mergedPreview]
        pendingBytes = mergedPreview.length
      }
    }
  })

  stdout.on('end', () => {
    if (pendingBytes > 0) {
      const trailing = takePendingBuffer()
      if (couldBeProProtocolLine(trailing)) {
        handshakeDriver?.notifyStdoutEof(true)
        return
      }
      const cleanTrailing = stripAnsiText(trailing.toString('utf-8')).trim()
      if (cleanTrailing) {
        onLogLine(cleanTrailing)
      }
    }
    handshakeDriver?.notifyStdoutEof(false)
  })
}

export interface ProHandshakeOutcomeDecision {
  action: 'retry_transient' | 'rollback_hot_slot' | 'fatal_fuse'
  reason: ProHandshakeFailureReason
  message: string
}

/**
 * 决策握手失败后的生命周期处置（纯函数，便于单测验证熔断与热更回滚边界）：
 * - 永久失配（exit 78 / protocol_violation / ack_mismatch / epoch_mismatch）：
 *   若当前运行热更槽位且未回滚过 → `rollback_hot_slot`；否则 → `fatal_fuse`（置 `fatalProBindingError`，0 重试）。
 * - 瞬时失败（exit 75 / handshake_timeout / stdin_error / process_exited）：
 *   若 `transientAttempt < MAX_PRO_HANDSHAKE_TRANSIENT_RETRIES` → `retry_transient`；否则 → `fatal_fuse`。
 */
export function classifyProHandshakeFailure(params: {
  error: unknown
  isUsingHotSlot: boolean
  alreadyRolledBackFromHotSlot: boolean
  transientRetryCount: number
}): ProHandshakeOutcomeDecision {
  const err =
    params.error instanceof ProHandshakeError
      ? params.error
      : new ProHandshakeError(
          'process_exited',
          params.error instanceof Error ? params.error.message : String(params.error)
        )

  if (err.isPermanent) {
    if (params.isUsingHotSlot && !params.alreadyRolledBackFromHotSlot) {
      return {
        action: 'rollback_hot_slot',
        reason: err.reason,
        message: err.message
      }
    }
    return {
      action: 'fatal_fuse',
      reason: err.reason,
      message: err.message
    }
  }

  if (params.transientRetryCount < MAX_PRO_HANDSHAKE_TRANSIENT_RETRIES) {
    return {
      action: 'retry_transient',
      reason: err.reason,
      message: err.message
    }
  }

  return {
    action: 'fatal_fuse',
    reason: err.reason,
    message: err.message
  }
}

export interface ProSessionSnapshotChangeEvent {
  snapshot: ProSessionSnapshot | null
  fatalProBindingError: string | null
}

export type ProSessionSnapshotListener = (event: ProSessionSnapshotChangeEvent) => void

const GLOBAL_PRO_AUTH_HEADER_PROVIDER_KEY = Symbol.for('firefly.omni.proAuthHeaderProvider')
const proSessionSnapshotListeners = new Set<ProSessionSnapshotListener>()

/**
 * 订阅 Omni Pro 会话快照变更（供 WorkerOrchestratorBridge 增量同步给 worker_threads）。
 */
export function subscribeProSessionSnapshot(listener: ProSessionSnapshotListener): () => void {
  proSessionSnapshotListeners.add(listener)
  return () => {
    proSessionSnapshotListeners.delete(listener)
  }
}

/**
 * 同步更新全局同源 Pro 鉴权头提供器并通知所有订阅者（严禁在日志输出 token）。
 */
export function notifyProSessionSnapshotChange(
  snapshot: ProSessionSnapshot | null,
  fatalProBindingError: string | null,
  headerProvider: (targetUrl: string | URL) => Record<string, string>
): void {
  const globalObj = globalThis as Record<PropertyKey, unknown>
  if (snapshot === null) {
    delete globalObj[GLOBAL_PRO_AUTH_HEADER_PROVIDER_KEY]
  } else {
    globalObj[GLOBAL_PRO_AUTH_HEADER_PROVIDER_KEY] = (targetUrl: string | URL) =>
      headerProvider(targetUrl)
  }

  const event: ProSessionSnapshotChangeEvent = { snapshot, fatalProBindingError }
  for (const listener of Array.from(proSessionSnapshotListeners)) {
    try {
      listener(event)
    } catch {
      // 单个订阅者异常不影响其他监听方
    }
  }
}
