/**
 * Ticket 22 (P1-3) & Ticket 03 (P1-2): ModuleSizeCalculator 与 module-size-worker 单元测试
 * 覆盖：
 * - lstat 语义（不跟随 symlink）、mtime 指纹缓存命中/失效、Worker 失败异步回退与 logger.warn
 * - Worker 源码零非 `node:` 值导入守卫、兜底常量与 `@firefly/shared` 严格一致
 * - Worker 路径与主进程降级回退路径透传 `readyMarkerFilename` / `legacyReadyMarkerPrefix`
 * - 真实 `worker_threads` 执行零 `Cannot find module 'electron'` 与构建产物 `module-size-worker.js` 依赖守卫
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import { builtinModules } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { Worker } from 'node:worker_threads'
import { LEGACY_READY_MARKER_PREFIX, READY_MARKER_FILENAME, logger } from '@firefly/shared'
import { ModuleSizeCalculator } from '../module-size-calculator'
import {
  calculateSharedModulesBytes,
  DEFAULT_LEGACY_READY_MARKER_PREFIX,
  DEFAULT_READY_MARKER_FILENAME,
  type ModuleSizeWorkerInMessage,
  type ModuleSizeWorkerOutMessage
} from '../workers/module-size-worker'

const BUILTIN_MODULE_SET = new Set([
  ...builtinModules,
  ...builtinModules.map(mod => (mod.startsWith('node:') ? mod.slice(5) : `node:${mod}`))
])

function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1')
}

function extractValueSpecifiers(source: string): string[] {
  const cleaned = stripJsComments(source)
  const specifiers: string[] = []

  // 静态 import（排除纯 `import type`）
  const staticImportRe = /(?:^|\n)\s*import\s+(?!type\b)[\s\S]*?\bfrom\s*['"]([^'"]+)['"]/g
  for (const match of cleaned.matchAll(staticImportRe)) {
    specifiers.push(match[1])
  }

  // 副作用 import `'...'`
  const sideEffectImportRe = /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g
  for (const match of cleaned.matchAll(sideEffectImportRe)) {
    specifiers.push(match[1])
  }

  // 值级 re-export（排除 `export type ... from`）
  const reExportRe = /(?:^|\n)\s*export\s+(?!type\b)[\s\S]*?\bfrom\s*['"]([^'"]+)['"]/g
  for (const match of cleaned.matchAll(reExportRe)) {
    specifiers.push(match[1])
  }

  // require('...')
  const requireRe = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const match of cleaned.matchAll(requireRe)) {
    specifiers.push(match[1])
  }

  // 动态 import('...')
  const dynamicImportRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const match of cleaned.matchAll(dynamicImportRe)) {
    specifiers.push(match[1])
  }

  return specifiers
}

function runRealWorkerScript(
  scriptPath: string,
  payload: ModuleSizeWorkerInMessage,
  isTs: boolean
): Promise<Record<string, number>> {
  return new Promise((resolve, reject) => {
    let settled = false
    const worker = new Worker(scriptPath, {
      execArgv: isTs ? ['--import', 'tsx'] : []
    })
    const timer = setTimeout(() => {
      finish(() => reject(new Error('module-size-worker test timeout')))
    }, 15_000)

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate()
      fn()
    }

    worker.on('message', (msg: ModuleSizeWorkerOutMessage) => {
      if (msg.type === 'DONE') {
        finish(() => resolve(msg.moduleBytes))
      } else {
        finish(() => reject(new Error(msg.message)))
      }
    })
    worker.on('error', err => finish(() => reject(err)))
    worker.on('exit', code => {
      if (code !== 0) {
        finish(() => reject(new Error(`worker exited with code ${code}`)))
      }
    })
    worker.postMessage(payload)
  })
}

describe('ModuleSizeCalculator & module-size-worker (Ticket 22 / P1-3)', () => {
  let tempRoot: string
  let sharedDir: string

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-mod-size-'))
    sharedDir = path.join(tempRoot, '_shared')
    fs.mkdirSync(sharedDir, { recursive: true })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  function createReadyModule(modId: string, payloadBytes: number): string {
    const modDir = path.join(sharedDir, modId)
    fs.mkdirSync(modDir, { recursive: true })
    const markerPath = path.join(modDir, READY_MARKER_FILENAME)
    fs.writeFileSync(markerPath, JSON.stringify({ ready: true }))
    const weightsPath = path.join(modDir, 'weights.bin')
    fs.writeFileSync(weightsPath, Buffer.alloc(payloadBytes, 1))
    // 跳过 .part / .deleting-* 临时条目
    fs.writeFileSync(path.join(modDir, 'temp.part'), Buffer.alloc(999, 2))
    fs.mkdirSync(path.join(modDir, '.deleting-old'), { recursive: true })
    fs.writeFileSync(path.join(modDir, '.deleting-old', 'old.bin'), Buffer.alloc(888, 3))
    return modDir
  }

  it('统计已就绪模块真实字节数并跳过临时目录/文件与未就绪目录', async () => {
    createReadyModule('mod-a', 1024)
    // 未就绪目录（无 ready marker）不应计入
    const unreadyDir = path.join(sharedDir, 'mod-unready')
    fs.mkdirSync(unreadyDir, { recursive: true })
    fs.writeFileSync(path.join(unreadyDir, 'partial.bin'), Buffer.alloc(4096, 4))

    const expectedMarkerSize = fs.statSync(
      path.join(sharedDir, 'mod-a', READY_MARKER_FILENAME)
    ).size
    const calculator = new ModuleSizeCalculator(async (dir, mods) =>
      calculateSharedModulesBytes(dir, mods)
    )

    const bytes = await calculator.calculateUsedBytes(tempRoot)
    expect(bytes).toBe(1024 + expectedMarkerSize)
  })

  it('严格遵循 lstat 语义：不跟随目录/文件符号链接倍数统计', async () => {
    const modDir = createReadyModule('mod-sym', 512)
    const externalFile = path.join(tempRoot, 'outside.bin')
    fs.writeFileSync(externalFile, Buffer.alloc(8192, 5))

    let symlinkCreated = false
    try {
      fs.symlinkSync(externalFile, path.join(modDir, 'link.bin'), 'file')
      symlinkCreated = true
    } catch {
      // Windows 无管理员/开发者模式权限时可能禁止创建符号链接，跳过断言
    }

    if (symlinkCreated) {
      const markerSize = fs.statSync(path.join(modDir, READY_MARKER_FILENAME)).size
      const res = await calculateSharedModulesBytes(sharedDir, ['mod-sym'])
      expect(res['mod-sym']).toBe(512 + markerSize)
    }
  })

  it('未变动时命中缓存（Worker 派发次数不增长），目录变动或 invalidate 后重算新值', async () => {
    const modDir = createReadyModule('mod-cache', 1000)
    const markerSize = fs.statSync(path.join(modDir, READY_MARKER_FILENAME)).size

    const calculator = new ModuleSizeCalculator(async (dir, mods) =>
      calculateSharedModulesBytes(dir, mods)
    )

    const first = await calculator.calculateUsedBytes(tempRoot)
    expect(first).toBe(1000 + markerSize)
    expect(calculator.getStats().workerDispatchCount).toBe(1)

    // 第二次未变动应直接命中缓存
    const second = await calculator.calculateUsedBytes(tempRoot)
    expect(second).toBe(1000 + markerSize)
    expect(calculator.getStats().workerDispatchCount).toBe(1)
    expect(calculator.getStats().cacheHitCount).toBe(1)

    // 新增文件 + 更新目录 mtime（模拟模块替换/扩容）
    fs.writeFileSync(path.join(modDir, 'extra.bin'), Buffer.alloc(500, 7))
    const futureTime = new Date(Date.now() + 5000)
    fs.utimesSync(modDir, futureTime, futureTime)

    const third = await calculator.calculateUsedBytes(tempRoot)
    expect(third).toBe(1500 + markerSize)
    expect(calculator.getStats().workerDispatchCount).toBe(2)

    // 显式 invalidate 后应再次重算
    calculator.invalidate('mod-cache')
    const fourth = await calculator.calculateUsedBytes(tempRoot)
    expect(fourth).toBe(1500 + markerSize)
    expect(calculator.getStats().workerDispatchCount).toBe(3)
  })

  it('Worker 不可用或抛错时 logger.warn 并回退主进程异步统计（禁止返回 0 冒充）', async () => {
    const modDir = createReadyModule('mod-fallback', 2048)
    const markerSize = fs.statSync(path.join(modDir, READY_MARKER_FILENAME)).size
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    const failingCalculator = new ModuleSizeCalculator(async () => {
      throw new Error('simulated worker crash')
    })

    const bytes = await failingCalculator.calculateUsedBytes(tempRoot)
    expect(bytes).toBe(2048 + markerSize)
    expect(failingCalculator.getStats().fallbackCount).toBe(1)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('回退主进程异步统计')
    )
  })

  it('AC-5: module-size-worker.ts 源码零非 node: 值导入，且兜底默认值与 @firefly/shared 导出严格一致', () => {
    // 1. 兜底默认值与 @firefly/shared 权威导出严格相等，防止双源漂移
    expect(DEFAULT_READY_MARKER_FILENAME).toBe(READY_MARKER_FILENAME)
    expect(DEFAULT_LEGACY_READY_MARKER_PREFIX).toBe(LEGACY_READY_MARKER_PREFIX)

    // 2. 源码静态扫描：禁止任何 @firefly/shared、electron 或非 node: 内置模块的值级导入
    const workerSrcPath = path.resolve(__dirname, '../workers/module-size-worker.ts')
    const workerSrc = fs.readFileSync(workerSrcPath, 'utf8')
    const valueSpecifiers = extractValueSpecifiers(workerSrc)

    expect(valueSpecifiers.length).toBeGreaterThan(0)
    for (const spec of valueSpecifiers) {
      expect(spec.startsWith('node:')).toBe(true)
      expect(BUILTIN_MODULE_SET.has(spec)).toBe(true)
    }
    expect(valueSpecifiers).not.toContain('@firefly/shared')
    expect(valueSpecifiers).not.toContain('electron')
  })

  it('AC-5: Worker 路径与主进程回退路径均正确透传并消费 readyMarkerFilename 与 legacyReadyMarkerPrefix', async () => {
    // 1. 验证 ModuleSizeCalculator 向 workerExecutor 显式透传权威常量
    const modDir = createReadyModule('mod-pass-through', 768)
    const markerSize = fs.statSync(path.join(modDir, READY_MARKER_FILENAME)).size
    const receivedOptions: Array<{
      readyMarkerFilename?: string
      legacyReadyMarkerPrefix?: string
    }> = []

    const calculator = new ModuleSizeCalculator(async (dir, mods, opts) => {
      receivedOptions.push(opts ?? {})
      return calculateSharedModulesBytes(dir, mods, opts)
    })

    const usedBytes = await calculator.calculateUsedBytes(tempRoot)
    expect(usedBytes).toBe(768 + markerSize)
    expect(receivedOptions).toEqual([
      {
        readyMarkerFilename: READY_MARKER_FILENAME,
        legacyReadyMarkerPrefix: LEGACY_READY_MARKER_PREFIX
      }
    ])

    // 2. 验证 calculateSharedModulesBytes 消费自定义 options（含 legacy prefix）
    const customDir = path.join(sharedDir, 'mod-custom-ready')
    fs.mkdirSync(customDir, { recursive: true })
    fs.writeFileSync(path.join(customDir, '.custom-ready.json'), JSON.stringify({ ok: true }))
    fs.writeFileSync(path.join(customDir, 'model.bin'), Buffer.alloc(600, 9))

    const customLegacyDir = path.join(sharedDir, 'mod-custom-legacy')
    fs.mkdirSync(customLegacyDir, { recursive: true })
    fs.writeFileSync(path.join(customLegacyDir, '.custom-legacy-v1.json'), '{}')
    fs.writeFileSync(path.join(customLegacyDir, 'weights.bin'), Buffer.alloc(400, 8))

    const customRes = await calculateSharedModulesBytes(
      sharedDir,
      ['mod-pass-through', 'mod-custom-ready', 'mod-custom-legacy'],
      {
        readyMarkerFilename: '.custom-ready.json',
        legacyReadyMarkerPrefix: '.custom-legacy-'
      }
    )

    expect(customRes['mod-pass-through']).toBeUndefined()
    expect(customRes['mod-custom-ready']).toBe(
      600 + fs.statSync(path.join(customDir, '.custom-ready.json')).size
    )
    expect(customRes['mod-custom-legacy']).toBe(
      400 + fs.statSync(path.join(customLegacyDir, '.custom-legacy-v1.json')).size
    )

    // 3. 验证主进程回退路径支持 legacy ready 标记文件并正确计算字节数
    const legacyDir = path.join(sharedDir, 'mod-legacy-fallback')
    fs.mkdirSync(legacyDir, { recursive: true })
    const legacyMarkerName = `${LEGACY_READY_MARKER_PREFIX}v1.json`
    fs.writeFileSync(path.join(legacyDir, legacyMarkerName), JSON.stringify({ ready: true }))
    fs.writeFileSync(path.join(legacyDir, 'data.bin'), Buffer.alloc(320, 6))
    const legacyMarkerSize = fs.statSync(path.join(legacyDir, legacyMarkerName)).size

    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const fallbackCalculator = new ModuleSizeCalculator(async () => {
      throw new Error('force fallback')
    })

    const fallbackTotal = await fallbackCalculator.calculateUsedBytes(tempRoot)
    expect(fallbackTotal).toBe(768 + markerSize + 320 + legacyMarkerSize)
    expect(fallbackCalculator.getStats().fallbackCount).toBe(1)
  })

  it('AC-5: 真实 worker_threads 执行不报 Cannot find module electron 并正确透传 ready 标记', async () => {
    const modDir = createReadyModule('mod-real-worker', 1234)
    const markerSize = fs.statSync(path.join(modDir, READY_MARKER_FILENAME)).size

    const legacyDir = path.join(sharedDir, 'mod-real-legacy')
    fs.mkdirSync(legacyDir, { recursive: true })
    const legacyMarkerName = `${LEGACY_READY_MARKER_PREFIX}legacy.json`
    fs.writeFileSync(path.join(legacyDir, legacyMarkerName), JSON.stringify({ ok: true }))
    fs.writeFileSync(path.join(legacyDir, 'payload.bin'), Buffer.alloc(500, 4))
    const legacyMarkerSize = fs.statSync(path.join(legacyDir, legacyMarkerName)).size

    // 优先测试构建产物 out_build/main/module-size-worker.js，未构建时测试源码 module-size-worker.ts
    const desktopRoot = path.resolve(__dirname, '../../../../..')
    const builtWorkerPath = path.join(desktopRoot, 'out_build', 'main', 'module-size-worker.js')
    const hasBuiltWorker = fs.existsSync(builtWorkerPath)
    const targetScript = hasBuiltWorker
      ? builtWorkerPath
      : path.resolve(__dirname, '../workers/module-size-worker.ts')

    const result = await runRealWorkerScript(
      targetScript,
      {
        type: 'CALCULATE',
        sharedDir,
        targetModules: ['mod-real-worker', 'mod-real-legacy'],
        readyMarkerFilename: READY_MARKER_FILENAME,
        legacyReadyMarkerPrefix: LEGACY_READY_MARKER_PREFIX
      },
      !hasBuiltWorker
    )

    expect(result['mod-real-worker']).toBe(1234 + markerSize)
    expect(result['mod-real-legacy']).toBe(500 + legacyMarkerSize)

    // 验证 Worker 线程真实消费自定义透传的 readyMarkerFilename 与 legacyReadyMarkerPrefix
    const customWorkerDir = path.join(sharedDir, 'mod-real-custom')
    fs.mkdirSync(customWorkerDir, { recursive: true })
    fs.writeFileSync(path.join(customWorkerDir, '.alt-ready.json'), '{}')
    fs.writeFileSync(path.join(customWorkerDir, 'bin.dat'), Buffer.alloc(256, 2))

    const customResult = await runRealWorkerScript(
      targetScript,
      {
        type: 'CALCULATE',
        sharedDir,
        targetModules: ['mod-real-worker', 'mod-real-custom'],
        readyMarkerFilename: '.alt-ready.json',
        legacyReadyMarkerPrefix: '.alt-legacy-'
      },
      !hasBuiltWorker
    )

    expect(customResult['mod-real-worker']).toBeUndefined()
    expect(customResult['mod-real-custom']).toBe(
      256 + fs.statSync(path.join(customWorkerDir, '.alt-ready.json')).size
    )
  })

  it('AC-5: 构建产物 out_build/main/module-size-worker.js 静态依赖守卫仅允许 Node 内置模块', () => {
    const desktopRoot = path.resolve(__dirname, '../../../../..')
    const builtWorkerPath = path.join(desktopRoot, 'out_build', 'main', 'module-size-worker.js')
    if (!fs.existsSync(builtWorkerPath)) {
      return
    }

    const builtContent = fs.readFileSync(builtWorkerPath, 'utf8')
    const externalSpecifiers = extractValueSpecifiers(builtContent)

    expect(externalSpecifiers.length).toBeGreaterThan(0)
    for (const spec of externalSpecifiers) {
      expect(BUILTIN_MODULE_SET.has(spec)).toBe(true)
    }
    expect(builtContent).not.toMatch(/require\s*\(\s*['"]electron['"]\s*\)/)
    expect(builtContent).not.toMatch(/protected-[a-zA-Z0-9_-]+\.jsc?/)
  })
})
