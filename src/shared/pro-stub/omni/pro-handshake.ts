/**
 * 开源版（OSS / CE）Pro 握手存根模块
 *
 * 与 `pro/src/omni/pro-handshake.ts` 保持导出签名 100% 同构：
 * - `isProHandshakeEnabled()` 恒返 `false`
 * - `attachAuthHeader` / `getProAuthHeaders` 为纯 no-op
 * - 不包含任何密钥分片或 AEAD 握手实现
 */

export const MAX_PRO_HANDSHAKE_LINE_BYTES = 4096
export const PRO_HANDSHAKE_WAIT_HELLO_MS = 8000
export const PRO_HANDSHAKE_WAIT_READY_MS = 8000
export const PRO_HANDSHAKE_VERSION = 1
export const PRO_HANDSHAKE_HELLO_PREFIX = 'FIREFLY_PRO_HELLO:'
export const PRO_HANDSHAKE_READY_PREFIX = 'FIREFLY_PRO_READY:'

export type ProHandshakeFailureReason =
  | 'protocol_violation'
  | 'ack_mismatch'
  | 'epoch_mismatch'
  | 'handshake_timeout'
  | 'stdin_error'
  | 'process_exited'

export interface ProSessionSnapshot {
  readonly generation: number
  readonly baseUrl: string
  readonly origin: string
  readonly sessionToken: string | null
}

export interface ProHandshakeHelloFrame {
  v: number
  nonce_o_hex: string
  key_epoch: number
}

export interface ProHandshakeAuthEnvelope {
  type: 'desktop_auth'
  v: number
  salt_d_hex: string
  ct_b64: string
}

export interface ProHandshakeReadyFrame {
  v: number
  ack_hex: string
}

export interface ProHandshakeKeyOverride {
  handshakeKey: Buffer
  desktopHalfKey: Buffer
  expectedKeyEpoch: number
  saltDHex?: string
  sessionTokenHex?: string
}

export interface ProHandshakeSessionResult {
  sessionToken: string
  keyEpoch: number
  ackHex: string
  nonceOHex: string
  saltDHex: string
}

export class ProHandshakeError extends Error {
  readonly reason: ProHandshakeFailureReason
  readonly isPermanent: boolean

  constructor(reason: ProHandshakeFailureReason, message: string) {
    super(message)
    this.name = 'ProHandshakeError'
    this.reason = reason
    this.isPermanent =
      reason === 'protocol_violation' || reason === 'ack_mismatch' || reason === 'epoch_mismatch'
  }
}

export interface ProHandshakeDriver {
  feedProtocolLine(line: string, byteLength?: number): void
  notifyStdoutEof(hasTrailingPartial: boolean): void
  notifyProcessExit(code: number | null, signal: NodeJS.Signals | null): void
  waitForCompletion(): Promise<ProHandshakeSessionResult>
  dispose(): void
}

export interface ProHandshakeDriverOptions {
  stdin: NodeJS.WritableStream | null | undefined
  waitHelloTimeoutMs?: number
  waitReadyTimeoutMs?: number
  onBeforeTerminate?: (reason: ProHandshakeFailureReason) => void
  keyOverride?: ProHandshakeKeyOverride
}

export function isProHandshakeEnabled(): boolean {
  return false
}

export function isProProtocolLine(_line: string): boolean {
  return false
}

export function getExpectedKeyEpoch(): number {
  return 0
}

export function createProHandshakeDriver(_options: ProHandshakeDriverOptions): ProHandshakeDriver {
  return {
    feedProtocolLine: () => {},
    notifyStdoutEof: () => {},
    notifyProcessExit: () => {},
    waitForCompletion: () =>
      Promise.reject(new ProHandshakeError('protocol_violation', 'PRO_HANDSHAKE_DISABLED_IN_OSS')),
    dispose: () => {}
  }
}

export function createProSessionSnapshot(
  generation: number,
  baseUrl: string,
  sessionToken: string | null
): ProSessionSnapshot {
  const origin = new URL(baseUrl).origin
  return Object.freeze({
    generation,
    baseUrl,
    origin,
    sessionToken
  })
}

export function isSameOriginUrl(targetUrl: string | URL, snapshotOrigin: string): boolean {
  try {
    const parsed = targetUrl instanceof URL ? targetUrl : new URL(targetUrl)
    return parsed.origin === snapshotOrigin
  } catch {
    return false
  }
}

export function attachAuthHeader(
  _targetUrl: string | URL,
  init: RequestInit | undefined,
  _snapshot: ProSessionSnapshot | null
): RequestInit {
  return init ?? {}
}

export function getProAuthHeaders(
  _targetUrl: string | URL,
  _snapshot: ProSessionSnapshot | null
): Record<string, string> {
  return {}
}
