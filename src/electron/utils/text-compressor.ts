/**
 * 文本与元数据透明无损压缩工具（ADR-0038 / Task #683）
 * apps/desktop/src/electron/utils/text-compressor.ts
 *
 * 职责：
 * 1. 提供单行文本/JSON 对象的同步无损压缩（基于 Node.js 24 原生 node:zlib）
 * 2. 头部携带 1 字节算法魔数（0x00: RAW UTF-8, 0x01: Zlib Deflate）
 * 3. 具备短文本旁路机制（< 64 字节直接保留明文，防止压缩后反向膨胀）
 * 4. 具备防御性降级解码（对历史未压缩 string/Buffer 透明透传）
 * 5. 纯同步执行，可安全嵌入 SQLite 自定义函数与触发器
 */

import { deflate, deflateSync, inflate, inflateSync } from 'node:zlib'
import { promisify } from 'node:util'

const deflateAsyncDefault = promisify(deflate)
const inflateAsyncDefault = promisify(inflate)

/** 进入 libuv 线程池的异步 zlib 并发上限（4 线程默认池硬保留 50% 余量给 fs.promises 与 T1 探测） */
export const ZLIB_ASYNC_MAX_CONCURRENCY = 2

interface ZlibAsyncOps {
  deflate: (buf: Buffer, options: { level: number }) => Promise<Buffer>
  inflate: (buf: Buffer) => Promise<Buffer>
}

let zlibAsyncOpsOverride: ZlibAsyncOps | null = null

/** 仅供单测注入可控异步 zlib 实现以确定性验证并发上限 */
export function setZlibAsyncOpsForTest(ops: ZlibAsyncOps | null): void {
  zlibAsyncOpsOverride = ops
}

let activeZlibTasks = 0
const zlibWaitQueue: Array<() => void> = []

function acquireZlibSlot(): Promise<void> | null {
  if (activeZlibTasks < ZLIB_ASYNC_MAX_CONCURRENCY) {
    activeZlibTasks += 1
    return null
  }
  return new Promise<void>(resolve => {
    zlibWaitQueue.push(resolve)
  })
}

function releaseZlibSlot(): void {
  const next = zlibWaitQueue.shift()
  if (next) {
    // 槽位直接移交队头等待者，activeZlibTasks 保持不变，彻底杜绝唤醒间隙超发
    next()
  } else {
    activeZlibTasks -= 1
  }
}

async function runWithZlibLimit<T>(fn: () => Promise<T>): Promise<T> {
  const wait = acquireZlibSlot()
  if (wait) {
    await wait
  }
  try {
    return await fn()
  } finally {
    releaseZlibSlot()
  }
}

function runDeflateAsync(rawBuffer: Buffer): Promise<Buffer> {
  const op = zlibAsyncOpsOverride?.deflate ?? deflateAsyncDefault
  return runWithZlibLimit(() => op(rawBuffer, { level: 6 }) as Promise<Buffer>)
}

function runInflateAsync(payload: Buffer): Promise<Buffer> {
  const op = zlibAsyncOpsOverride?.inflate ?? inflateAsyncDefault
  return runWithZlibLimit(() => op(payload) as Promise<Buffer>)
}

function wrapWithFormatHeader(format: CompressionFormat, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(1 + payload.length)
  out[0] = format
  payload.copy(out, 1)
  return out
}

/**
 * Stage2 S-B（ADR 0063）：本模块被 utilityProcess 写进程子入口经
 * sqlite-connection-setup.ts（decompress_text SQL 函数）传递加载，
 * 故顶层严禁 electron import——开发模式判定惰性解析（语义与 worktree-env.isLocalDevRuntime 逐条等价，
 * 子进程无 electron 主 API 时按非开发模式处理，压缩保守生效）。
 */
let localDevRuntimeCache: boolean | null = null
function resolveLocalDevRuntime(): boolean {
  if (localDevRuntimeCache !== null) {
    return localDevRuntimeCache
  }
  let isPackaged = false
  let hasElectronMainApi = false
  try {
    // 惰性 require（严禁提升为顶层 import）：仅在主进程实际调用压缩旁路判定时触达 electron
    const electronModule = require('electron') as
      | { app?: { isPackaged?: boolean } }
      | string
      | undefined
    const appLike =
      electronModule && typeof electronModule === 'object' ? electronModule.app : undefined
    // R2 盲审建议 1：仅当拿到有效 electron 主 API（app 对象）才采信 isPackaged——
    // require 失败或返回路径字符串（纯 Node/npm electron 形态，如 utilityProcess 子进程）
    // 一律按非开发模式处理（压缩保守生效），兑现本模块头注释口径
    if (appLike && typeof appLike.isPackaged === 'boolean') {
      hasElectronMainApi = true
      isPackaged = appLike.isPackaged
    }
  } catch {
    hasElectronMainApi = false
  }
  if (!hasElectronMainApi) {
    localDevRuntimeCache = false
    return localDevRuntimeCache
  }
  // 一票否决制（与 worktree-env.isLocalDevRuntime 同语义）：
  // 已打包 / NODE_ENV=production|test / VITEST / IS_INTEGRATION_TEST ⇒ 绝非本地热更开发环境
  localDevRuntimeCache =
    !isPackaged &&
    !(
      process.env.NODE_ENV === 'production' ||
      process.env.NODE_ENV === 'test' ||
      !!process.env.VITEST ||
      process.env.IS_INTEGRATION_TEST === 'true'
    )
  return localDevRuntimeCache
}

/** 编码格式标识 */
export const enum CompressionFormat {
  /** 原始明文 UTF-8（短文本、不可压缩文本或开发模式） */
  RAW_UTF8 = 0x00,
  /** Zlib Deflate 压缩 */
  ZLIB_DEFLATE = 0x01
}

/** 触发压缩的最小字节长度阈值（低于此长度压缩后通常体积更大） */
const COMPRESSION_THRESHOLD_BYTES = 64

/**
 * 判断当前是否处于开发环境（未打包或非 production，支持测试显式覆盖）
 */
let devCompressionOverride: boolean | null = null

export function isCompressionDisabled(): boolean {
  if (devCompressionOverride !== null) {
    return devCompressionOverride
  }
  if (process.env.DISABLE_TEXT_COMPRESSION === 'true') {
    return true
  }
  // 测试环境默认不禁用压缩（以便单元测试能正常覆盖真实压缩率与解压算法）
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    return false
  }
  // 开发模式判定（单点事实源：已打包或测试态绝不视为开发模式）
  return resolveLocalDevRuntime()
}

/**
 * 供测试或特定场景手动切换是否禁用压缩
 */
export function setCompressionDisabled(disabled: boolean | null): void {
  devCompressionOverride = disabled
}

/**
 * 将文本字符串压缩为带格式头的 Buffer (BLOB)
 * @param text 待压缩字符串
 * @returns 压缩后的 Buffer；若输入为 null/undefined 则返回 null
 */
export function compressText(text: string | null | undefined): Buffer | null {
  if (text === null || text === undefined) {
    return null
  }
  if (typeof text !== 'string') {
    text = String(text)
  }
  if (text.trim().length === 0) {
    // Wave 2 防空头陷阱归一化：空串或纯空白统一归 NULL，不再写入 1 字节 [0x00] 占位头
    return null
  }

  const rawBuffer = Buffer.from(text, 'utf-8')

  // 1) 开发模式或短文本旁路：小于阈值或开发模式直接前置 0x00 保留明文，便于数据库直读调试
  if (isCompressionDisabled() || rawBuffer.length < COMPRESSION_THRESHOLD_BYTES) {
    const out = Buffer.allocUnsafe(1 + rawBuffer.length)
    out[0] = CompressionFormat.RAW_UTF8
    rawBuffer.copy(out, 1)
    return out
  }

  // 2) Zlib Deflate 压缩
  try {
    const compressed = deflateSync(rawBuffer, { level: 6 })
    // 如果压缩后体积反而大于或等于原始文本，退回 RAW
    if (compressed.length >= rawBuffer.length) {
      const out = Buffer.allocUnsafe(1 + rawBuffer.length)
      out[0] = CompressionFormat.RAW_UTF8
      rawBuffer.copy(out, 1)
      return out
    }

    const out = Buffer.allocUnsafe(1 + compressed.length)
    out[0] = CompressionFormat.ZLIB_DEFLATE
    compressed.copy(out, 1)
    return out
  } catch {
    // 压缩异常时安全降级为 RAW
    const out = Buffer.allocUnsafe(1 + rawBuffer.length)
    out[0] = CompressionFormat.RAW_UTF8
    rawBuffer.copy(out, 1)
    return out
  }
}

/**
 * 将 Buffer 或兼容数据解压为原始字符串
 * @param data 数据库读出的 Buffer/string/null/undefined
 * @returns 还原后的 UTF-8 字符串；空输入返回 ''
 */
export function decompressText(
  data: Buffer | string | null | undefined,
  options?: { strict?: boolean }
): string {
  if (data === null || data === undefined) {
    return ''
  }

  // 1) 兼容历史存量或测试直接注入的纯 string
  if (typeof data === 'string') {
    return data
  }

  if (!Buffer.isBuffer(data)) {
    return String(data)
  }

  if (data.length === 0) {
    return ''
  }

  const format = data[0]
  const payload = data.subarray(1)

  switch (format) {
    case CompressionFormat.RAW_UTF8:
      return payload.toString('utf-8')

    case CompressionFormat.ZLIB_DEFLATE:
      try {
        return inflateSync(payload).toString('utf-8')
      } catch (err) {
        if (options?.strict) {
          throw err
        }
        // 解压失败时尝试作为原始 Buffer 容错输出
        return payload.toString('utf-8')
      }

    default:
      // 容错：可能为未带头部头的直接 zlib 字节流或裸 UTF-8
      try {
        return inflateSync(data).toString('utf-8')
      } catch {
        return data.toString('utf-8')
      }
  }
}

/**
 * 压缩 JSON 对象为 Buffer (BLOB)
 */
export function compressJson<T>(obj: T | null | undefined): Buffer | null {
  if (obj === null || obj === undefined) {
    return null
  }
  try {
    const jsonStr = typeof obj === 'string' ? obj : JSON.stringify(obj)
    return compressText(jsonStr)
  } catch {
    return null
  }
}

/**
 * 从 Buffer (BLOB) 解压并解析为 JSON 对象
 */
export function decompressJson<T>(data: Buffer | string | null | undefined): T | undefined {
  if (data === null || data === undefined) {
    return undefined
  }
  const text = decompressText(data)
  if (!text || text.trim().length === 0) {
    return undefined
  }
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

/**
 * 异步无损文本压缩（Spec §2.2 / §3.2(2)）：
 * - null / undefined / 空串 / 开发模式 / < 64B 短文本同步短路，零 zlib 调用、零线程池 hop；
 * - 其余经模块级并发上限 ZLIB_ASYNC_MAX_CONCURRENCY(2) 信号量限流调用异步 deflate(level: 6)；
 * - 输出与同步 compressText 保持 0x00/0x01 魔数头与字节逐位等价。
 */
export function compressTextAsync(text: string | null | undefined): Promise<Buffer | null> {
  if (text === null || text === undefined) {
    return Promise.resolve(null)
  }
  if (typeof text !== 'string') {
    text = String(text)
  }
  if (text.trim().length === 0) {
    return Promise.resolve(null)
  }

  const rawBuffer = Buffer.from(text, 'utf-8')

  // 1) 开发模式或短文本同步短路：仅拼 0x00 魔数头，零 zlib 调用、零线程池 hop
  if (isCompressionDisabled() || rawBuffer.length < COMPRESSION_THRESHOLD_BYTES) {
    return Promise.resolve(wrapWithFormatHeader(CompressionFormat.RAW_UTF8, rawBuffer))
  }

  // 2) 有界 libuv 线程池异步 Zlib Deflate
  return runDeflateAsync(rawBuffer)
    .then(compressed => {
      if (compressed.length >= rawBuffer.length) {
        return wrapWithFormatHeader(CompressionFormat.RAW_UTF8, rawBuffer)
      }
      return wrapWithFormatHeader(CompressionFormat.ZLIB_DEFLATE, compressed)
    })
    .catch(() => wrapWithFormatHeader(CompressionFormat.RAW_UTF8, rawBuffer))
}

/**
 * 异步无损压缩 JSON 对象为 Buffer (BLOB)
 */
export function compressJsonAsync<T>(obj: T | null | undefined): Promise<Buffer | null> {
  if (obj === null || obj === undefined) {
    return Promise.resolve(null)
  }
  try {
    const jsonStr = typeof obj === 'string' ? obj : JSON.stringify(obj)
    return compressTextAsync(jsonStr)
  } catch {
    return Promise.resolve(null)
  }
}

/**
 * 异步将 Buffer 或兼容数据解压为原始字符串（Spec §2.2 / §3.2(2)）：
 * - null / undefined / string / 空 Buffer / 0x00 RAW_UTF8 同步短路，零线程池 hop；
 * - 0x01 ZLIB_DEFLATE 经并发上限 2 信号量限流调用异步 inflate；
 * - 默认与同步 decompressText 保持容错逐位等价；传入 `{ strict: true }` 时对损坏 ZLIB 抛错供死信隔离。
 */
export function decompressTextAsync(
  data: Buffer | string | null | undefined,
  options?: { strict?: boolean }
): Promise<string> {
  if (data === null || data === undefined) {
    return Promise.resolve('')
  }
  if (typeof data === 'string') {
    return Promise.resolve(data)
  }
  if (!Buffer.isBuffer(data)) {
    return Promise.resolve(String(data))
  }
  if (data.length === 0) {
    return Promise.resolve('')
  }

  const format = data[0]
  const payload = data.subarray(1)

  switch (format) {
    case CompressionFormat.RAW_UTF8:
      return Promise.resolve(payload.toString('utf-8'))

    case CompressionFormat.ZLIB_DEFLATE:
      return runInflateAsync(payload)
        .then(inflated => inflated.toString('utf-8'))
        .catch(err => {
          if (options?.strict) {
            throw err
          }
          return payload.toString('utf-8')
        })

    default:
      return runInflateAsync(data)
        .then(inflated => inflated.toString('utf-8'))
        .catch(() => data.toString('utf-8'))
  }
}
