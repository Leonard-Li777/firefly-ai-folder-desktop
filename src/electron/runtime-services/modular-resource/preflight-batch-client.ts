/**
 * Omni Rust 单源只读批量预检客户端 (Spec v1.9 §2.2 & §3.4 / Ticket 04)
 *
 * 独立无环底层模块：严禁静态导入 `modular-resource-service-core.ts` 或 `offline-package-service.ts`，
 * 供 `offline-package-service.ts`、`bundle-promoter.ts`、`compat-reconcile-coordinator.ts` 及
 * `modular-resource-preflight.ts` 安全复用。
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as childProcess from 'child_process'
import {
  logger,
  LogCategory,
  ResourceLocator,
  isPathEqual,
  isSubPath,
  BUILTIN_PLUGIN_CATALOG_META,
  getOfflineImportUserErrorMessage,
  type BuiltinSharedResourceId,
  type OfflineImportUserErrorCode,
  type PreflightBatchItem,
  type PreflightBatchRequest,
  type PreflightBatchResponse,
  type VisualVocabHashPolicy
} from '@firefly/shared'

const PREFLIGHT_OUTPUT_MAX_BYTES = 1024 * 1024 // 1 MiB 输出体积硬上限
const DEFAULT_PREFLIGHT_RETRY_DELAY_MS = 300

export type PreflightBatchFn = (req: PreflightBatchRequest) => Promise<PreflightBatchResponse>

export class PreflightBatchError extends Error {
  public readonly userErrorCode: OfflineImportUserErrorCode
  public readonly diagnosticCode: string

  constructor(
    userErrorCode: OfflineImportUserErrorCode,
    diagnosticCode: string,
    internalMessage?: string
  ) {
    super(internalMessage || getOfflineImportUserErrorMessage(userErrorCode))
    this.name = 'PreflightBatchError'
    this.userErrorCode = userErrorCode
    this.diagnosticCode = diagnosticCode
  }
}

export interface PreflightBatchOptions {
  /** 测试接缝：注入自定义预检执行器，跳过真实子进程调用 (Spec §4.1) */
  preflightFn?: PreflightBatchFn
  /** 可选指定候选可执行文件路径列表（严格覆盖默认候选链，主要用于单测隔离） */
  candidateExecutables?: string[]
  /** 可选指定首选可执行文件路径（置于默认候选链首位，不达标时自动回退至热更槽位与随包基线引擎） */
  preferredExecutable?: string
  /** 可选覆盖超时毫秒数（默认 min(30_000 + 5_000 * items.length, 120_000)） */
  timeoutMs?: number
  /** 首次 LOCAL_RUNTIME_UNAVAILABLE 自动退避重试延迟毫秒数（默认 300ms） */
  retryDelayMs?: number
  /** 可选注入只读 --help 能力探针（单测用） */
  probeHelpFn?: (exePath: string) => Promise<string>
  /** 可选限制全部待检目录均位于 pluginsRoot 内（防路径逃逸符号链接） */
  pluginsRoot?: string
}

/** 进程级测试接缝覆盖（供上层集成单测使用，生产代码禁止设置） */
let testPreflightBatchOverride: PreflightBatchFn | null = null

export function setPreflightBatchFnForTest(fn: PreflightBatchFn | null): void {
  testPreflightBatchOverride = fn
}

/** 能力探针缓存：`exePath:mtimeMs:size -> boolean` */
const preflightCapabilityCache = new Map<string, boolean>()

export function clearPreflightCapabilityCache(): void {
  preflightCapabilityCache.clear()
}

/**
 * 依据 `BUILTIN_PLUGIN_CATALOG_META` 构造单个 `PreflightBatchItem`（单一事实源，零手工漂移）。
 */
export function buildPreflightBatchItem(resourceId: string, dir: string): PreflightBatchItem {
  const meta = (
    BUILTIN_PLUGIN_CATALOG_META as Record<
      string,
      (typeof BUILTIN_PLUGIN_CATALOG_META)[BuiltinSharedResourceId] | undefined
    >
  )[resourceId]

  const item: PreflightBatchItem = {
    resourceId,
    dir,
    requiredFileGroups: meta ? meta.requiredFileGroups : [],
    minPrimaryFileBytes: meta ? meta.minPrimaryFileBytes : 0
  }

  if (meta?.visualVocabMeta && typeof meta.encoderId === 'number') {
    item.visualVocabExpected = {
      encoderId: meta.encoderId,
      expectedSchemaVersion: 2,
      expectedDomainOrderVersion: 2,
      expectedBakeRevision: meta.visualVocabMeta.bakeRevision,
      minBakeRevision: meta.visualVocabMeta.minBakeRevision,
      encoderDigestPrefix: meta.visualVocabMeta.encoderDigestPrefix,
      recommendedMatrixSha256: meta.visualVocabMeta.matrixSha256,
      recommendedMetaSha256: meta.visualVocabMeta.metaSha256
    }
  }

  return item
}

/**
 * 计算批量预检超时时间：`min(30_000 + 5_000 * items.length, 120_000) ms`
 */
export function computePreflightTimeoutMs(itemCount: number): number {
  return Math.min(30_000 + 5_000 * Math.max(0, itemCount), 120_000)
}

/**
 * 强杀子进程及其整个进程组（Windows `taskkill /T /F`，Unix `-pgid`）。
 */
async function killProcessTree(pid: number): Promise<void> {
  if (!pid || pid <= 0) return
  if (process.platform === 'win32') {
    await new Promise<void>(resolve => {
      childProcess.execFile(
        'taskkill',
        ['/T', '/F', '/PID', String(pid)],
        { windowsHide: true, timeout: 5_000 },
        () => resolve()
      )
    })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // ignore already exited
    }
  }
}

/**
 * 只读探针检测目标二进制是否支持 `--preflight-batch`（严禁向旧版二进制盲发新旗标）。
 */
async function probeBinarySupportsPreflightBatch(
  exePath: string,
  probeHelpFn?: (exePath: string) => Promise<string>
): Promise<boolean> {
  if (!exePath || !fs.existsSync(exePath)) return false

  let cacheKey = exePath
  try {
    const st = fs.statSync(exePath)
    cacheKey = `${exePath}:${st.mtimeMs}:${st.size}`
  } catch {
    return false
  }

  if (!probeHelpFn && preflightCapabilityCache.has(cacheKey)) {
    return preflightCapabilityCache.get(cacheKey)!
  }

  let helpOutput = ''
  try {
    if (probeHelpFn) {
      helpOutput = await probeHelpFn(exePath)
    } else {
      helpOutput = await new Promise<string>((resolve, reject) => {
        childProcess.execFile(
          exePath,
          ['--help'],
          { timeout: 5_000, windowsHide: true, maxBuffer: 512 * 1024 },
          (err, stdout, stderr) => {
            const combined = `${stdout || ''}\n${stderr || ''}`
            if (err && !combined.trim()) {
              reject(err)
              return
            }
            resolve(combined)
          }
        )
      })
    }
  } catch {
    return false
  }

  const supported = /--preflight-batch\b/.test(helpOutput)
  if (!probeHelpFn) {
    preflightCapabilityCache.set(cacheKey, supported)
  }
  return supported
}

/**
 * 解析支持 `--preflight-batch` 的首个候选二进制：
 * 生产/非本地开发态优先检查热更槽位（经只读 `engineHotUpdateService.getEngineState('firefly-omni')` 元数据与 `--help` 探针），
 * 本地开发态默认跳过远端热更槽位以直接命中本地编译产物；热更槽位不达标时顺延优先激活随包基线引擎。
 */
async function resolvePreflightCapableExecutable(
  opts?: PreflightBatchOptions
): Promise<string | null> {
  const candidates: string[] = []
  const push = (p?: string | null) => {
    if (!p) return
    const resolved = path.resolve(p)
    if (!candidates.includes(resolved) && fs.existsSync(resolved)) {
      candidates.push(resolved)
    }
  }

  if (opts?.candidateExecutables && opts.candidateExecutables.length > 0) {
    for (const c of opts.candidateExecutables) push(c)
  } else {
    if (opts?.preferredExecutable) {
      push(opts.preferredExecutable)
    }
    try {
      const [{ engineHotUpdateService }, { shouldBypassDevHotEngine }] = await Promise.all([
        import('../system/engine-hot-update-service'),
        import('../../main/worktree-env')
      ])
      if (!shouldBypassDevHotEngine()) {
        const state = engineHotUpdateService.getEngineState('firefly-omni')
        if (state?.activeSlot?.slotDir) {
          const exeName = process.platform === 'win32' ? 'firefly-omni.exe' : 'firefly-omni'
          push(path.join(state.activeSlot.slotDir, exeName))
        }
        push(engineHotUpdateService.getActiveExecutableOverride('firefly-omni'))
      }
    } catch {
      // ignore if engineHotUpdateService unavailable in isolated unit tests
    }

    try {
      const { omniService } = await import('../system/omni-service')
      push(omniService?.resolveOmniExecutable?.())
    } catch {
      // ignore
    }

    try {
      push(
        ResourceLocator.resolveBin('omni/firefly-omni', { useShortPath: false }) ||
          ResourceLocator.resolveBin('firefly-omni', { useShortPath: false })
      )
    } catch {
      // ignore
    }
  }

  for (const exePath of candidates) {
    if (await probeBinarySupportsPreflightBatch(exePath, opts?.probeHelpFn)) {
      return exePath
    }
  }

  return null
}

/**
 * 校验批量预检响应是否满足与请求 `items` 的严格 1-to-1 `resourceId` 双射以及无 `request_invalid`。
 */
export function validatePreflightBatchResponse(
  req: PreflightBatchRequest,
  res: PreflightBatchResponse
): PreflightBatchResponse {
  if (!res || typeof res !== 'object' || !Array.isArray(res.results)) {
    throw new PreflightBatchError(
      'LOCAL_RUNTIME_UNAVAILABLE',
      'PREFLIGHT_INVALID_OUTPUT',
      '预检输出缺少合法 results 数组'
    )
  }

  if (res.overallCompatState === 'request_invalid') {
    throw new PreflightBatchError(
      'LOCAL_RUNTIME_UNAVAILABLE',
      'REQUEST_INVALID',
      '批量预检请求参数校验失败 (overallCompatState=request_invalid)'
    )
  }

  const expectedIds = new Set(req.items.map(i => i.resourceId))
  if (expectedIds.size !== req.items.length) {
    throw new PreflightBatchError(
      'LOCAL_RUNTIME_UNAVAILABLE',
      'REQUEST_INVALID',
      '批量预检请求包含重复 resourceId'
    )
  }

  if (res.results.length !== expectedIds.size) {
    throw new PreflightBatchError(
      'LOCAL_RUNTIME_UNAVAILABLE',
      'PREFLIGHT_BIJECTION_MISMATCH',
      `预检结果数量与请求不匹配 (expected=${expectedIds.size}, actual=${res.results.length})`
    )
  }

  const VALID_COMPAT_STATES = new Set([
    'current',
    'compatible_outdated',
    'incompatible',
    'request_invalid'
  ])
  const seenIds = new Set<string>()
  for (const item of res.results) {
    if (!item || typeof item.resourceId !== 'string' || !expectedIds.has(item.resourceId)) {
      throw new PreflightBatchError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'PREFLIGHT_BIJECTION_MISMATCH',
        `预检结果包含未知 resourceId: ${String(item?.resourceId)}`
      )
    }
    if (!VALID_COMPAT_STATES.has(item.compatState)) {
      throw new PreflightBatchError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'PREFLIGHT_INVALID_OUTPUT',
        `预检结果包含非法 compatState (${item.resourceId}): ${String(item.compatState)}`
      )
    }
    if (seenIds.has(item.resourceId)) {
      throw new PreflightBatchError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'PREFLIGHT_BIJECTION_MISMATCH',
        `预检结果包含重复 resourceId: ${item.resourceId}`
      )
    }
    seenIds.add(item.resourceId)

    if (item.compatState === 'request_invalid') {
      throw new PreflightBatchError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'REQUEST_INVALID',
        `预检单项请求参数非法 (${item.resourceId}): ${item.diagnosticCode || item.message || ''}`
      )
    }
  }

  return res
}

/**
 * 校验待检目录路径均位于 `pluginsRoot` 内并拒绝逃逸符号链接。
 */
function assertItemsWithinPluginsRoot(req: PreflightBatchRequest, pluginsRoot: string): void {
  const realRoot = fs.existsSync(pluginsRoot)
    ? fs.realpathSync(pluginsRoot)
    : path.resolve(pluginsRoot)

  for (const item of req.items) {
    const resolvedDir = path.resolve(item.dir)
    if (!isPathEqual(resolvedDir, realRoot) && !isSubPath(resolvedDir, realRoot)) {
      throw new PreflightBatchError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'REQUEST_INVALID',
        `待检路径越界 pluginsRoot: ${item.resourceId}`
      )
    }
    if (fs.existsSync(resolvedDir)) {
      const realDir = fs.realpathSync(resolvedDir)
      if (!isPathEqual(realDir, realRoot) && !isSubPath(realDir, realRoot)) {
        throw new PreflightBatchError(
          'LOCAL_RUNTIME_UNAVAILABLE',
          'REQUEST_INVALID',
          `待检路径存在逃逸符号链接: ${item.resourceId}`
        )
      }
    }
  }
}

async function runSinglePreflightAttempt(
  req: PreflightBatchRequest,
  opts?: PreflightBatchOptions
): Promise<PreflightBatchResponse> {
  if (opts?.pluginsRoot) {
    assertItemsWithinPluginsRoot(req, opts.pluginsRoot)
  }

  const injected = opts?.preflightFn ?? testPreflightBatchOverride
  if (injected) {
    const raw = await injected(req)
    return validatePreflightBatchResponse(req, raw)
  }

  const exePath = await resolvePreflightCapableExecutable(opts)
  if (!exePath) {
    throw new PreflightBatchError(
      'LOCAL_RUNTIME_UNAVAILABLE',
      'PREFLIGHT_BINARY_UNSUPPORTED',
      '未找到支持 --preflight-batch 的本地 Omni 引擎可执行文件'
    )
  }

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ff-preflight-'))
  const reqPath = path.join(tmpDir, 'req.json')
  const resPath = path.join(tmpDir, 'res.json')
  const timeoutMs = opts?.timeoutMs ?? computePreflightTimeoutMs(req.items.length)

  try {
    await fs.promises.writeFile(reqPath, JSON.stringify(req, null, 2), 'utf-8')

    const exitResult = await new Promise<{
      code: number | null
      signal: NodeJS.Signals | null
      timedOut: boolean
      stderr: string
      spawnError?: Error
    }>(resolve => {
      let settled = false
      let timedOut = false
      let stderrBuf = ''
      let timer: NodeJS.Timeout | null = null

      const finish = (result: {
        code: number | null
        signal: NodeJS.Signals | null
        timedOut: boolean
        stderr: string
        spawnError?: Error
      }) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve(result)
      }

      const child = childProcess.spawn(
        exePath,
        ['--preflight-batch', reqPath, '--output', resPath],
        {
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32'
        }
      )

      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (stderrBuf.length < 4096) {
          stderrBuf += chunk.toString()
        }
      })

      child.on('error', err => {
        finish({ code: null, signal: null, timedOut: false, stderr: stderrBuf, spawnError: err })
      })

      child.on('close', (code, signal) => {
        finish({ code, signal, timedOut, stderr: stderrBuf })
      })

      timer = setTimeout(() => {
        timedOut = true
        const pid = child.pid
        void killProcessTree(pid || 0).finally(() => {
          setTimeout(() => {
            finish({ code: null, signal: 'SIGKILL', timedOut: true, stderr: stderrBuf })
          }, 1_500).unref?.()
        })
      }, timeoutMs)
    })

    if (exitResult.spawnError) {
      throw new PreflightBatchError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'PREFLIGHT_SPAWN_FAILED',
        `预检子进程启动失败: ${exitResult.spawnError.message}`
      )
    }

    if (exitResult.timedOut) {
      throw new PreflightBatchError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'PREFLIGHT_TIMEOUT',
        `批量预检超时 (${timeoutMs}ms)`
      )
    }

    if (exitResult.code !== 0) {
      throw new PreflightBatchError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'PREFLIGHT_NON_ZERO_EXIT',
        `批量预检非零退出 (exitCode=${String(exitResult.code)}, stderr=${exitResult.stderr.slice(0, 300)})`
      )
    }

    if (!fs.existsSync(resPath)) {
      throw new PreflightBatchError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'PREFLIGHT_INVALID_OUTPUT',
        '批量预检未生成输出文件'
      )
    }

    const stat = await fs.promises.stat(resPath)
    if (stat.size > PREFLIGHT_OUTPUT_MAX_BYTES) {
      throw new PreflightBatchError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'PREFLIGHT_INVALID_OUTPUT',
        `批量预检输出超限 (${stat.size} bytes > ${PREFLIGHT_OUTPUT_MAX_BYTES})`
      )
    }

    let parsed: PreflightBatchResponse
    try {
      const rawText = await fs.promises.readFile(resPath, 'utf-8')
      parsed = JSON.parse(rawText) as PreflightBatchResponse
    } catch (parseErr: any) {
      throw new PreflightBatchError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'PREFLIGHT_INVALID_OUTPUT',
        `批量预检输出 JSON 解析失败: ${parseErr?.message || String(parseErr)}`
      )
    }

    return validatePreflightBatchResponse(req, parsed)
  } finally {
    try {
      await fs.promises.rm(tmpDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * 调用 Omni Rust 单源只读批量预检 (`omni-server --preflight-batch`)。
 * 首次遭遇 `LOCAL_RUNTIME_UNAVAILABLE` 自动退避重试 1 次；仍失败则抛出 `PreflightBatchError`。
 */
export async function runPreflightBatch(
  req: PreflightBatchRequest,
  opts?: PreflightBatchOptions
): Promise<PreflightBatchResponse> {
  if (!req.items || req.items.length === 0) {
    return { overallCompatState: 'current', results: [] }
  }

  const retryDelayMs = opts?.retryDelayMs ?? DEFAULT_PREFLIGHT_RETRY_DELAY_MS

  try {
    return await runSinglePreflightAttempt(req, opts)
  } catch (err: unknown) {
    const isRuntimeUnavailable =
      err instanceof PreflightBatchError && err.userErrorCode === 'LOCAL_RUNTIME_UNAVAILABLE'
    if (!isRuntimeUnavailable) {
      throw err
    }

    logger.warn(
      LogCategory.SYSTEM,
      `[ModularResourcePreflight] 批量预检首次遇 LOCAL_RUNTIME_UNAVAILABLE (${err.diagnosticCode})，${retryDelayMs}ms 后自动重试 1 次`
    )
    if (retryDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, retryDelayMs))
    }
    return await runSinglePreflightAttempt(req, opts)
  }
}

export function buildPreflightBatchRequest(
  entries: Array<{ resourceId: string; dir: string }>,
  hashPolicy: VisualVocabHashPolicy = 'strict'
): PreflightBatchRequest {
  return {
    hashPolicy,
    items: entries.map(e => buildPreflightBatchItem(e.resourceId, e.dir))
  }
}
