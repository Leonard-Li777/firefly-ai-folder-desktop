import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  HOT_ENGINE_DOMAIN,
  canonicalJsonUtf8,
  detectEngineLayout,
  OMNI_VCRT_CORE_DLLS,
  OMNI_NATIVE_RUNTIME_QUARTET,
  PE_MACHINE_AMD64,
  type HotEngineEnvelope,
  type HotEnginePayload
} from '@firefly/shared'
import {
  EngineHotUpdateService,
  SLOT_META_FILENAME,
  ensureAppLocalVcrt,
  extractArchiveSafe,
  isDeterministicPackageDefectError,
  isTransientIoError,
  readPeMachineSafe,
  replaceDirectory,
  unwrapSingleTopLevelDirIfNeeded,
  verifyBaselineCompanions,
  verifyEngineDownloaderVcrtInSlot
} from '../engine-hot-update-service'

function buildTestPeBuffer(opts: {
  major: number
  minor: number
  build?: number
  rev?: number
  machine?: number
  tag?: string
}): Buffer {
  const { major, minor, build = 35211, rev = 0, machine = PE_MACHINE_AMD64, tag = '' } = opts
  const buf = Buffer.alloc(0x600)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  view.setUint16(0, 0x5a4d, true)
  const peOffset = 0x80
  view.setUint32(0x3c, peOffset, true)
  view.setUint32(peOffset, 0x00004550, true)
  const coff = peOffset + 4
  view.setUint16(coff, machine, true)
  view.setUint16(coff + 2, 1, true)
  const isPe32Plus = machine === PE_MACHINE_AMD64
  const optSize = isPe32Plus ? 240 : 224
  view.setUint16(coff + 16, optSize, true)
  const opt = coff + 20
  view.setUint16(opt, isPe32Plus ? 0x20b : 0x10b, true)
  const dataDirStart = opt + (isPe32Plus ? 112 : 96)
  view.setUint32(dataDirStart - 4, 16, true)
  view.setUint32(dataDirStart + 2 * 8, 0x2000, true)
  view.setUint32(dataDirStart + 2 * 8 + 4, 0x200, true)
  const sec = opt + optSize
  view.setUint32(sec + 8, 0x300, true)
  view.setUint32(sec + 12, 0x2000, true)
  view.setUint32(sec + 16, 0x300, true)
  view.setUint32(sec + 20, 0x200, true)
  const rsrc = 0x200
  view.setUint16(rsrc + 14, 1, true)
  view.setUint32(rsrc + 16, 16, true)
  view.setUint32(rsrc + 20, 0x80000020, true)
  view.setUint16(rsrc + 0x20 + 14, 1, true)
  view.setUint32(rsrc + 0x20 + 16, 1, true)
  view.setUint32(rsrc + 0x20 + 20, 0x80000040, true)
  view.setUint16(rsrc + 0x40 + 14, 1, true)
  view.setUint32(rsrc + 0x40 + 16, 0x0409, true)
  view.setUint32(rsrc + 0x40 + 20, 0x60, true)
  view.setUint32(rsrc + 0x60, 0x2080, true)
  view.setUint32(rsrc + 0x60 + 4, 96, true)
  const verOff = rsrc + 0x80
  view.setUint16(verOff, 96, true)
  view.setUint16(verOff + 2, 52, true)
  const key = 'VS_VERSION_INFO'
  for (let i = 0; i < key.length; i++) {
    view.setUint16(verOff + 6 + i * 2, key.charCodeAt(i), true)
  }
  view.setUint16(verOff + 36, 0, true)
  const fixed = verOff + 40
  view.setUint32(fixed, 0xfeef04bd, true)
  view.setUint32(fixed + 4, 0x00010000, true)
  view.setUint32(fixed + 8, ((major & 0xffff) << 16) | (minor & 0xffff), true)
  view.setUint32(fixed + 12, ((build & 0xffff) << 16) | (rev & 0xffff), true)
  if (tag) {
    buf.write(tag, 0x500, 'utf8')
  }
  return buf
}

describe('EngineHotUpdateService runtime wiring', () => {
  let tmpDir: string
  let stateFilePath: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-hot-wiring-'))
    stateFilePath = path.join(tmpDir, 'hot-engines', 'state.json')
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('activates hot slot executable override on successful swap and rolls back on probe failure', async () => {
    const populateValidOmniSlot = (dir: string, exeContent: string) => {
      fs.mkdirSync(dir, { recursive: true })
      const exeName = process.platform === 'win32' ? 'firefly-omni.exe' : 'firefly-omni'
      const exePath = path.join(dir, exeName)
      fs.writeFileSync(exePath, exeContent, 'utf8')
      if (process.platform === 'win32') {
        for (const dll of OMNI_NATIVE_RUNTIME_QUARTET) {
          fs.writeFileSync(path.join(dir, dll), buildTestPeBuffer({ major: 1, minor: 24 }))
        }
        for (const dll of OMNI_VCRT_CORE_DLLS) {
          fs.writeFileSync(path.join(dir, dll), buildTestPeBuffer({ major: 14, minor: 44 }))
        }
      }
      return exePath
    }

    const slotDir = path.join(tmpDir, 'slot-v2')
    const exePath = populateValidOmniSlot(slotDir, 'stub-binary')

    const svc = new EngineHotUpdateService({
      stateFilePath,
      desktopVersion: '4.1.0'
    })

    const calls: string[] = []
    svc.registerRuntimeAdapter('firefly-omni', {
      stop: async () => {
        calls.push('stop')
      },
      start: async () => {
        calls.push('start')
        return true
      },
      probe: async () => {
        calls.push('probe')
        return true
      }
    })

    const res = await svc.hotSwapEngine('firefly-omni', {
      version: '0.2.0',
      sha256: 'a'.repeat(64),
      slotDir,
      installedAt: new Date().toISOString()
    })

    expect(res.swapped).toBe(true)
    expect(calls).toEqual(['stop', 'start', 'probe'])
    expect(svc.getActiveExecutableOverride('firefly-omni')).toBe(exePath)
    expect(fs.existsSync(stateFilePath)).toBe(true)

    // Probe failure triggers automatic rollback to bundled baseline
    let probeCalls = 0
    svc.registerRuntimeAdapter('firefly-omni', {
      stop: async () => {},
      start: async () => true,
      probe: async () => {
        probeCalls++
        // First probe (new slot) fails; second probe (rolled-back baseline) succeeds
        return probeCalls > 1
      }
    })

    const badSlotDir = path.join(tmpDir, 'slot-v3-bad')
    populateValidOmniSlot(badSlotDir, 'bad-binary')

    const failRes = await svc.hotSwapEngine('firefly-omni', {
      version: '0.3.0',
      sha256: 'b'.repeat(64),
      slotDir: badSlotDir,
      installedAt: new Date().toISOString()
    })
    expect(failRes.swapped).toBe(false)
    expect(failRes.rolledBackToBaseline).toBe(true)
  })

  it('sets needsShellUpgrade flag when signed envelope requires newer minDesktopVersion', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const payload: HotEnginePayload = {
      engineId: 'firefly-ai-engine',
      version: '2.0.0',
      minDesktopVersion: '5.0.0',
      revokedVersions: [],
      platforms: {
        'win32-x64': { name: 'a.zip', sha256: 'c'.repeat(64), size: 100, uncompressedSize: 200 },
        'darwin-arm64': {
          name: 'b.tar.gz',
          sha256: 'c'.repeat(64),
          size: 100,
          uncompressedSize: 200
        },
        'darwin-x64': {
          name: 'c.tar.gz',
          sha256: 'c'.repeat(64),
          size: 100,
          uncompressedSize: 200
        },
        'linux-x64': { name: 'd.tar.gz', sha256: 'c'.repeat(64), size: 100, uncompressedSize: 200 },
        'linux-arm64': {
          name: 'e.tar.gz',
          sha256: 'c'.repeat(64),
          size: 100,
          uncompressedSize: 200
        }
      }
    }
    const unsigned = {
      schemaVersion: 1 as const,
      domain: HOT_ENGINE_DOMAIN,
      engineId: 'firefly-ai-engine' as const,
      seq: 1,
      issuedAt: new Date().toISOString(),
      payload
    }
    const sig = crypto.sign(null, canonicalJsonUtf8(unsigned), privPem).toString('base64url')
    const envelope: HotEngineEnvelope = { ...unsigned, signature: sig }

    const svc = new EngineHotUpdateService({
      stateFilePath,
      desktopVersion: '4.1.0',
      fetchEnvelope: vi.fn().mockResolvedValue(envelope)
    })

    const outcome = await svc.checkAndApplyHotUpdate('firefly-ai-engine', {
      bundledVersion: '1.0.0',
      publicKeyPem: pubPem
    })

    expect(outcome.action).toBe('needs_shell_upgrade')
    expect(svc.getShellUpgradeFlags().needsShellUpgrade).toBe(true)
  })

  it('defaultPrepareSlot rejects tampered archive with ERR_HOT_ARCHIVE_SHA256_MISMATCH', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const payload: HotEnginePayload = {
      engineId: 'firefly-ai-engine',
      version: '2.1.0',
      minDesktopVersion: '4.0.0',
      revokedVersions: [],
      platforms: {
        'win32-x64': { name: 'eng.zip', sha256: 'd'.repeat(64), size: 100, uncompressedSize: 200 },
        'darwin-arm64': {
          name: 'eng.tar.gz',
          sha256: 'd'.repeat(64),
          size: 100,
          uncompressedSize: 200
        },
        'darwin-x64': {
          name: 'eng.tar.gz',
          sha256: 'd'.repeat(64),
          size: 100,
          uncompressedSize: 200
        },
        'linux-x64': {
          name: 'eng.tar.gz',
          sha256: 'd'.repeat(64),
          size: 100,
          uncompressedSize: 200
        },
        'linux-arm64': {
          name: 'eng.tar.gz',
          sha256: 'd'.repeat(64),
          size: 100,
          uncompressedSize: 200
        }
      }
    }
    const unsigned = {
      schemaVersion: 1 as const,
      domain: HOT_ENGINE_DOMAIN,
      engineId: 'firefly-ai-engine' as const,
      seq: 2,
      issuedAt: new Date().toISOString(),
      payload
    }
    const sig = crypto.sign(null, canonicalJsonUtf8(unsigned), privPem).toString('base64url')
    const envelope: HotEngineEnvelope = { ...unsigned, signature: sig }

    const svc = new EngineHotUpdateService({
      stateFilePath,
      desktopVersion: '4.1.0',
      fetchEnvelope: vi.fn().mockResolvedValue(envelope),
      downloadArchive: async (_name, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.writeFileSync(dest, 'corrupted-bytes', 'utf8')
      }
    })

    await expect(svc.defaultPrepareSlot('firefly-ai-engine', envelope)).rejects.toThrow(
      /ERR_HOT_ARCHIVE_SHA256_MISMATCH/
    )
    expect(pubPem.length).toBeGreaterThan(0)
  })

  it('AC-01 & AC-02: Omni Staging 自愈、CPU ORT major.minor 配对防呆、DML+DirectML 不可拆、旧 CRT 整套原子替换与 AV 重试', async () => {
    const bundledRoot = path.join(tmpDir, 'bundled')
    const bundledOmniDir = path.join(bundledRoot, 'bin', 'omni')
    fs.mkdirSync(bundledOmniDir, { recursive: true })
    fs.writeFileSync(path.join(bundledOmniDir, 'firefly-omni.exe'), 'base-exe')
    fs.writeFileSync(
      path.join(bundledOmniDir, 'onnxruntime.dll'),
      buildTestPeBuffer({ major: 1, minor: 24, tag: 'BASE_ORT' })
    )
    fs.writeFileSync(
      path.join(bundledOmniDir, 'onnxruntime_dml.dll'),
      buildTestPeBuffer({ major: 1, minor: 24, tag: 'BASE_DML' })
    )
    fs.writeFileSync(
      path.join(bundledOmniDir, 'DirectML.dll'),
      buildTestPeBuffer({ major: 1, minor: 15, tag: 'BASE_DIRECTML' })
    )
    fs.writeFileSync(
      path.join(bundledOmniDir, 'sherpa-onnx-c-api.dll'),
      buildTestPeBuffer({ major: 1, minor: 10, tag: 'BASE_SHERPA' })
    )
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      fs.writeFileSync(
        path.join(bundledOmniDir, dll),
        buildTestPeBuffer({ major: 14, minor: 44, tag: 'BASE_VCRT' })
      )
    }

    // 1) 同 major.minor 缺 DML + 带旧 14.29 CRT：整套原子升级 CRT + 整对借用 DML+DirectML，不覆盖归档已有 onnxruntime.dll
    const archiveBytes = Buffer.from('fake-omni-zip-bytes')
    const archiveSha = crypto.createHash('sha256').update(archiveBytes).digest('hex')
    let renameAttempts = 0
    const svc = new EngineHotUpdateService({
      stateFilePath,
      desktopVersion: '4.1.0',
      bundledResourcesDir: bundledRoot,
      platform: 'win32',
      avBackoffMs: [1, 1],
      downloadArchive: async (_name, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.writeFileSync(dest, archiveBytes)
      },
      extractArchive: (_archive, targetDir) => {
        fs.mkdirSync(targetDir, { recursive: true })
        fs.writeFileSync(path.join(targetDir, 'firefly-omni.exe'), 'slot-exe')
        fs.writeFileSync(
          path.join(targetDir, 'onnxruntime.dll'),
          buildTestPeBuffer({ major: 1, minor: 24, build: 999, tag: 'SLOT_ORT_KEEP' })
        )
        fs.writeFileSync(
          path.join(targetDir, 'sherpa-onnx-c-api.dll'),
          buildTestPeBuffer({ major: 1, minor: 10, tag: 'SLOT_SHERPA_KEEP' })
        )
        // 塞入一个旧版 14.29 CRT 验证整套原子单调升级
        fs.writeFileSync(
          path.join(targetDir, 'msvcp140.dll'),
          buildTestPeBuffer({ major: 14, minor: 29 })
        )
      },
      renameFn: (src, dst) => {
        renameAttempts++
        if (renameAttempts === 1) {
          throw Object.assign(new Error('AV busy'), { code: 'EPERM' })
        }
        fs.renameSync(src, dst)
      }
    })

    const platformKey = `${process.platform}-${process.arch}` as any
    const env: HotEngineEnvelope = {
      schemaVersion: 1,
      domain: HOT_ENGINE_DOMAIN,
      engineId: 'firefly-omni',
      seq: 1,
      issuedAt: new Date().toISOString(),
      signature: 'sig',
      payload: {
        engineId: 'firefly-omni',
        version: '0.2.0',
        minDesktopVersion: '4.0.0',
        revokedVersions: [],
        platforms: {
          [platformKey]: {
            name: 'omni.zip',
            sha256: archiveSha,
            size: archiveBytes.length,
            uncompressedSize: 1024
          }
        }
      }
    }

    const slot = await svc.defaultPrepareSlot('firefly-omni', env)
    expect(slot.sha256).toBe(archiveSha)
    expect(renameAttempts).toBeGreaterThanOrEqual(2)
    for (const req of [...OMNI_NATIVE_RUNTIME_QUARTET, ...OMNI_VCRT_CORE_DLLS]) {
      expect(fs.existsSync(path.join(slot.slotDir, req))).toBe(true)
    }
    // 归档自带有效 onnxruntime.dll 字节 100% 未被覆盖
    expect(
      fs.readFileSync(path.join(slot.slotDir, 'onnxruntime.dll')).includes('SLOT_ORT_KEEP')
    ).toBe(true)

    // 2) CPU ORT major.minor 不一致 (1.25 vs 1.24) -> 抛 ERR_COMPANION_ABI_MISMATCH，不留 .s-* 残留
    const mismatchSvc = new EngineHotUpdateService({
      stateFilePath,
      desktopVersion: '4.1.0',
      bundledResourcesDir: bundledRoot,
      platform: 'win32',
      avBackoffMs: [1],
      downloadArchive: async (_name, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.writeFileSync(dest, archiveBytes)
      },
      extractArchive: (_archive, targetDir) => {
        fs.mkdirSync(targetDir, { recursive: true })
        fs.writeFileSync(path.join(targetDir, 'firefly-omni.exe'), 'slot-exe')
        fs.writeFileSync(
          path.join(targetDir, 'onnxruntime.dll'),
          buildTestPeBuffer({ major: 1, minor: 25 })
        )
      }
    })
    await expect(mismatchSvc.defaultPrepareSlot('firefly-omni', env)).rejects.toThrow(
      /ERR_COMPANION_ABI_MISMATCH/
    )

    // 3) Phase 2 payload.closure === 'self-contained'：仅 verify 不 heal，缺件直接 Fail-Closed
    const selfContainedEnv: HotEngineEnvelope = {
      ...env,
      payload: { ...env.payload, version: '0.2.1', closure: 'self-contained' }
    }
    await expect(svc.defaultPrepareSlot('firefly-omni', selfContainedEnv)).rejects.toThrow(
      /ERR_COMPANION_CLOSURE_FAILED/
    )
  })

  it('AC-04 & AC-05 & AC-06: Engine 文件级补缺、复检门控/运行态对齐、基线 DEGRADED_BASELINE 终态、分级负缓存与 state.json 损坏降级', async () => {
    const bundledRoot = path.join(tmpDir, 'bundled-eng')
    fs.mkdirSync(path.join(bundledRoot, 'build', 'extraResources', 'bin'), { recursive: true })
    fs.mkdirSync(path.join(bundledRoot, 'build', 'extraResources', 'model'), { recursive: true })
    fs.mkdirSync(path.join(bundledRoot, 'build', 'extraResources', 'bin', 'fastfetch'), {
      recursive: true
    })
    fs.mkdirSync(path.join(bundledRoot, 'build', 'extraResources', 'bin', 'llama-model-download'), {
      recursive: true
    })
    fs.writeFileSync(
      path.join(bundledRoot, 'build', 'extraResources', 'bin', 'tool.exe'),
      'tool-bytes'
    )
    fs.writeFileSync(
      path.join(bundledRoot, 'build', 'extraResources', 'bin', 'fastfetch', 'fastfetch.exe'),
      'ff-bytes'
    )
    fs.writeFileSync(
      path.join(
        bundledRoot,
        'build',
        'extraResources',
        'bin',
        'llama-model-download',
        'llama-model-download.exe'
      ),
      'lmd-bytes'
    )
    const vcrtForEng = buildTestPeBuffer({ major: 14, minor: 44, tag: 'ENG-1444' })
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      fs.writeFileSync(
        path.join(bundledRoot, 'build', 'extraResources', 'bin', 'llama-model-download', dll),
        vcrtForEng
      )
    }
    fs.writeFileSync(path.join(bundledRoot, 'build', 'extraResources', 'bin', '.gitkeep'), '')
    fs.writeFileSync(
      path.join(bundledRoot, 'build', 'extraResources', 'model', 'model_zh.json'),
      '{"models":[{"id":"a"}]}'
    )
    fs.writeFileSync(
      path.join(bundledRoot, 'build', 'extraResources', 'model', 'model_en.json'),
      '{"models":[{"id":"b"}]}'
    )

    // 1) Engine 文件级补缺：保留已有有效 model_zh.json，补齐缺失的 model_en.json 与 bin/tool.exe
    const engSlot = path.join(tmpDir, 'eng-slot')
    fs.mkdirSync(path.join(engSlot, 'model'), { recursive: true })
    fs.writeFileSync(path.join(engSlot, 'firefly-ai-engine.exe'), 'eng-exe')
    fs.writeFileSync(
      path.join(engSlot, 'model', 'model_zh.json'),
      '{"models":[{"id":"custom-keep"}]}'
    )
    const engSvc = new EngineHotUpdateService({
      stateFilePath,
      desktopVersion: '4.1.0',
      bundledResourcesDir: bundledRoot,
      platform: 'win32'
    })
    const healRes = await engSvc.ensureSlotCompanionsReady('firefly-ai-engine', engSlot)
    expect(healRes.ok).toBe(true)
    expect(fs.readFileSync(path.join(engSlot, 'model', 'model_zh.json'), 'utf8')).toContain(
      'custom-keep'
    )
    expect(fs.existsSync(path.join(engSlot, 'model', 'model_en.json'))).toBe(true)
    expect(fs.existsSync(path.join(engSlot, 'bin', 'tool.exe'))).toBe(true)

    // 2) verifyBaselineCompanions + rollbackToBaseline 基线损坏 -> DEGRADED_BASELINE 且 hasBrokenEngine=true
    const badBaseDir = path.join(tmpDir, 'bad-baseline')
    fs.mkdirSync(badBaseDir, { recursive: true })
    const badBaseExe = path.join(badBaseDir, 'firefly-omni.exe')
    fs.writeFileSync(badBaseExe, 'base-exe')
    expect((await verifyBaselineCompanions('firefly-omni', badBaseExe, 'win32')).ok).toBe(false)

    const degradedSvc = new EngineHotUpdateService({
      stateFilePath: path.join(tmpDir, 'hot-degraded', 'state.json'),
      desktopVersion: '4.1.0',
      platform: 'win32',
      resolveBaselineExe: () => badBaseExe
    })
    let startCalls = 0
    degradedSvc.registerRuntimeAdapter('firefly-omni', {
      stop: async () => {},
      start: async () => {
        startCalls++
        return false
      },
      probe: async () => false,
      isRunning: () => true
    })
    const degRes = await degradedSvc.hotSwapEngine('firefly-omni', {
      version: '0.3.0',
      sha256: 'e'.repeat(64),
      slotDir: path.join(tmpDir, 'missing-slot'),
      installedAt: new Date().toISOString()
    })
    expect(degRes.terminalState).toBe('DEGRADED_BASELINE')
    expect(degRes.errorCode).toBe('ERR_BASELINE_DEGRADED')
    // 回滚阶段未再次调用 adapter.start()
    expect(startCalls).toBe(1)
    expect(degradedSvc.getShellUpgradeFlags().hasBrokenEngine).toBe(true)

    // 3) 启动复检门控（完成前 override=null）+ 复检慢于基线 spawn 时的运行态对齐
    const alignedStatePath = path.join(tmpDir, 'hot-reconcile', 'state.json')
    fs.mkdirSync(path.dirname(alignedStatePath), { recursive: true })
    fs.writeFileSync(
      alignedStatePath,
      JSON.stringify({
        schemaVersion: 1,
        desktopAppVersion: '4.1.0',
        engines: {
          'firefly-omni': {
            activeSlot: null,
            previousSlot: null,
            pendingSlot: null,
            lastSeq: 0,
            lastPayloadHash: null,
            consecutiveFailures: 0,
            nextRetryAt: null,
            needsShellUpgrade: false,
            bootFailuresByKey: {},
            dmlFallbackAttemptedKey: null,
            rejectedVersions: [],
            terminalState: 'Dormant'
          },
          'firefly-ai-engine': {
            activeSlot: {
              version: '1.1.0',
              sha256: 'f'.repeat(64),
              slotDir: engSlot,
              installedAt: new Date().toISOString()
            },
            previousSlot: null,
            pendingSlot: null,
            lastSeq: 1,
            lastPayloadHash: 'h',
            consecutiveFailures: 0,
            nextRetryAt: null,
            needsShellUpgrade: false,
            bootFailuresByKey: {},
            dmlFallbackAttemptedKey: null,
            rejectedVersions: [],
            terminalState: 'idle'
          }
        }
      })
    )
    const recSvc = new EngineHotUpdateService({
      stateFilePath: alignedStatePath,
      desktopVersion: '4.1.0',
      bundledResourcesDir: bundledRoot,
      platform: 'win32'
    })
    // 复检前恒返 null
    expect(recSvc.getActiveExecutableOverride('firefly-ai-engine')).toBeNull()
    let alignedSwapped = false
    recSvc.registerRuntimeAdapter('firefly-ai-engine', {
      stop: async () => {},
      start: async () => {
        alignedSwapped = true
        return true
      },
      probe: async () => true,
      isRunning: () => true,
      getRunningExecutablePath: () => path.join(bundledRoot, 'firefly-ai-engine.exe')
    })
    await recSvc.reconcileActiveSlotsOnStartup()
    expect(recSvc.getActiveExecutableOverride('firefly-ai-engine')).toBe(
      path.join(engSlot, 'firefly-ai-engine.exe')
    )
    expect(alignedSwapped).toBe(true)

    // 4) state.json 损坏降级无 active 不抛错 + ensureAppLocalVcrt 基线不足拒判
    const corruptStatePath = path.join(tmpDir, 'hot-corrupt', 'state.json')
    fs.mkdirSync(path.dirname(corruptStatePath), { recursive: true })
    fs.writeFileSync(corruptStatePath, '{corrupted-json')
    const corruptSvc = new EngineHotUpdateService({
      stateFilePath: corruptStatePath,
      desktopVersion: '4.1.0'
    })
    expect(corruptSvc.getEngineState('firefly-omni').activeSlot).toBeNull()
    expect((await ensureAppLocalVcrt(tmpDir, path.join(tmpDir, 'nonexistent'))).ok).toBe(false)
  })

  it('边界与负缓存回归：分级负缓存、信封变更重置、缺失 build-identity、非运行态切槽、复检失败不删目录与真实打包目录基线自检', async () => {
    // 1) 真实打包目录布局：extraResources/bin/firefly-ai-engine/firefly-ai-engine.exe + 共享 ../../{bin,model}
    const extraResRoot = path.join(tmpDir, 'extraResources')
    const engExeDir = path.join(extraResRoot, 'bin', 'firefly-ai-engine')
    const sharedModelDir = path.join(extraResRoot, 'model')
    fs.mkdirSync(engExeDir, { recursive: true })
    fs.mkdirSync(sharedModelDir, { recursive: true })
    fs.mkdirSync(path.join(extraResRoot, 'bin', 'fastfetch'), { recursive: true })
    fs.mkdirSync(path.join(extraResRoot, 'bin', 'llama-model-download'), { recursive: true })
    const packedEngExe = path.join(engExeDir, 'firefly-ai-engine.exe')
    fs.writeFileSync(packedEngExe, 'eng-exe')
    fs.writeFileSync(path.join(extraResRoot, 'bin', 'tool.exe'), 'tool')
    fs.writeFileSync(path.join(extraResRoot, 'bin', 'fastfetch', 'fastfetch.exe'), 'ff')
    fs.writeFileSync(
      path.join(extraResRoot, 'bin', 'llama-model-download', 'llama-model-download.exe'),
      'lmd'
    )
    fs.writeFileSync(path.join(sharedModelDir, 'model_zh.json'), '{"models":[]}')
    expect((await verifyBaselineCompanions('firefly-ai-engine', packedEngExe, 'win32')).ok).toBe(
      true
    )

    // 2) build-identity.json 缺失 -> 跳过热更且绝不回退 '0.0.0'
    const noIdSvc = new EngineHotUpdateService({
      stateFilePath: path.join(tmpDir, 'no-id', 'state.json'),
      desktopVersion: '4.1.0',
      buildIdentityPath: path.join(tmpDir, 'nonexistent-build-identity.json'),
      platform: 'win32'
    })
    const noIdRes = await noIdSvc.checkAndApplyHotUpdate('firefly-omni')
    expect(noIdRes.action).toBe('skipped_or_rejected')
    expect(noIdRes.reason).toBe('missing_bundled_version')

    // 3) 非运行态切槽（isRunning: () => false）：仅更新 activeSlot/override，不调用 start()/probe()
    const idleSlotDir = path.join(tmpDir, 'idle-eng-slot')
    fs.mkdirSync(path.join(idleSlotDir, 'bin', 'fastfetch'), { recursive: true })
    fs.mkdirSync(path.join(idleSlotDir, 'bin', 'llama-model-download'), { recursive: true })
    fs.mkdirSync(path.join(idleSlotDir, 'model'), { recursive: true })
    fs.writeFileSync(path.join(idleSlotDir, 'firefly-ai-engine.exe'), 'eng-exe')
    fs.writeFileSync(path.join(idleSlotDir, 'bin', 'tool.exe'), 'tool')
    fs.writeFileSync(path.join(idleSlotDir, 'bin', 'fastfetch', 'fastfetch.exe'), 'ff')
    fs.writeFileSync(
      path.join(idleSlotDir, 'bin', 'llama-model-download', 'llama-model-download.exe'),
      'lmd'
    )
    const idleVcrt = buildTestPeBuffer({ major: 14, minor: 44, tag: 'IDLE-1444' })
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      fs.writeFileSync(path.join(idleSlotDir, 'bin', 'llama-model-download', dll), idleVcrt)
    }
    fs.writeFileSync(path.join(idleSlotDir, 'model', 'model_zh.json'), '{"models":[]}')
    const idleSvc = new EngineHotUpdateService({
      stateFilePath: path.join(tmpDir, 'idle-swap', 'state.json'),
      desktopVersion: '4.1.0',
      platform: 'win32'
    })
    const idleCalls: string[] = []
    idleSvc.registerRuntimeAdapter('firefly-ai-engine', {
      stop: async () => {
        idleCalls.push('stop')
      },
      start: async () => {
        idleCalls.push('start')
        return true
      },
      probe: async () => {
        idleCalls.push('probe')
        return true
      },
      isRunning: () => false
    })
    const idleSwap = await idleSvc.hotSwapEngine('firefly-ai-engine', {
      version: '1.2.0',
      sha256: 'a'.repeat(64),
      slotDir: idleSlotDir,
      installedAt: new Date().toISOString()
    })
    expect(idleSwap.swapped).toBe(true)
    expect(idleCalls).toEqual([])
    expect(idleSvc.getActiveExecutableOverride('firefly-ai-engine')).toBe(
      path.join(idleSlotDir, 'firefly-ai-engine.exe')
    )

    // 4) 启动复检失败：仅摘除 activeSlot 与 override，绝不物理删除槽位目录
    const brokenSlotDir = path.join(tmpDir, 'broken-active-slot')
    fs.mkdirSync(brokenSlotDir, { recursive: true })
    fs.writeFileSync(path.join(brokenSlotDir, 'firefly-ai-engine.exe'), 'eng-exe')
    // 故意缺少 model/model_*.json 与 bin/
    const brokenStatePath = path.join(tmpDir, 'broken-reconcile', 'state.json')
    fs.mkdirSync(path.dirname(brokenStatePath), { recursive: true })
    fs.writeFileSync(
      brokenStatePath,
      JSON.stringify({
        schemaVersion: 1,
        desktopAppVersion: '4.1.0',
        engines: {
          'firefly-omni': {
            activeSlot: null,
            previousSlot: null,
            pendingSlot: null,
            lastSeq: 0,
            lastPayloadHash: null,
            consecutiveFailures: 0,
            nextRetryAt: null,
            needsShellUpgrade: false,
            bootFailuresByKey: {},
            dmlFallbackAttemptedKey: null,
            rejectedVersions: [],
            terminalState: 'Dormant'
          },
          'firefly-ai-engine': {
            activeSlot: {
              version: '1.3.0',
              sha256: 'b'.repeat(64),
              slotDir: brokenSlotDir,
              installedAt: new Date().toISOString()
            },
            previousSlot: null,
            pendingSlot: null,
            lastSeq: 1,
            lastPayloadHash: 'h',
            consecutiveFailures: 0,
            nextRetryAt: null,
            needsShellUpgrade: false,
            bootFailuresByKey: {},
            dmlFallbackAttemptedKey: null,
            rejectedVersions: [],
            terminalState: 'idle'
          }
        }
      })
    )
    const brokenRecSvc = new EngineHotUpdateService({
      stateFilePath: brokenStatePath,
      desktopVersion: '4.1.0',
      bundledResourcesDir: path.join(tmpDir, 'nonexistent-bundled'),
      platform: 'win32'
    })
    await brokenRecSvc.reconcileActiveSlotsOnStartup()
    expect(brokenRecSvc.getEngineState('firefly-ai-engine').activeSlot).toBeNull()
    expect(brokenRecSvc.getActiveExecutableOverride('firefly-ai-engine')).toBeNull()
    expect(fs.existsSync(brokenSlotDir)).toBe(true)

    // 5) 分级负缓存：contractFailure 不被 manual 绕过；transientFailure 支持 manual 绕过；信封 version/sha 变化立即重置
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const signEnv = (ver: string, sha: string, seq: number): HotEngineEnvelope => {
      const unsigned = {
        schemaVersion: 1 as const,
        domain: HOT_ENGINE_DOMAIN,
        engineId: 'firefly-ai-engine' as const,
        seq,
        issuedAt: new Date().toISOString(),
        payload: {
          engineId: 'firefly-ai-engine' as const,
          version: ver,
          minDesktopVersion: '4.0.0',
          revokedVersions: [],
          platforms: {
            'win32-x64': { name: 'eng.zip', sha256: sha, size: 100, uncompressedSize: 200 }
          }
        }
      }
      const sig = crypto.sign(null, canonicalJsonUtf8(unsigned), privPem).toString('base64url')
      return { ...unsigned, signature: sig }
    }

    let currentEnv = signEnv('2.0.0', '1'.repeat(64), 1)
    let prepareMode: 'contract' | 'transient' | 'ok' = 'contract'
    let prepareCalls = 0
    const negSvc = new EngineHotUpdateService({
      stateFilePath: path.join(tmpDir, 'neg-cache', 'state.json'),
      desktopVersion: '4.1.0',
      platform: 'win32',
      fetchEnvelope: async () => currentEnv
    })
    const runCheck = (nowMs: number, manual = false) =>
      negSvc.checkAndApplyHotUpdate('firefly-ai-engine', {
        bundledVersion: '1.0.0',
        publicKeyPem: pubPem,
        nowMs,
        manual,
        prepareSlot: async () => {
          prepareCalls++
          if (prepareMode === 'contract') {
            throw Object.assign(new Error('ERR_COMPANION_ABI_MISMATCH: test'), {
              code: 'ERR_COMPANION_ABI_MISMATCH'
            })
          }
          if (prepareMode === 'transient') {
            throw Object.assign(new Error('EPERM: av lock'), { code: 'EPERM' })
          }
          return {
            version: currentEnv.payload.version,
            sha256: '2'.repeat(64),
            slotDir: idleSlotDir,
            installedAt: new Date().toISOString()
          }
        }
      })

    const t0 = 1_700_000_000_000
    await expect(runCheck(t0)).rejects.toThrow(/ERR_COMPANION_ABI_MISMATCH/)
    // contractFailure 在 6h 内即使 manual=true 也拒绝绕过
    const blockedManual = await runCheck(t0 + 60_000, true)
    expect(blockedManual.action).toBe('skipped_or_rejected')
    expect(blockedManual.reason).toBe('negative_cache_contractFailure')
    expect(prepareCalls).toBe(1)

    // 切换信封 version/sha -> 负缓存立即重置并进入新一轮 prepare
    currentEnv = signEnv('2.0.1', '2'.repeat(64), 2)
    prepareMode = 'transient'
    await expect(runCheck(t0 + 60_000)).rejects.toThrow(/EPERM/)
    expect(prepareCalls).toBe(2)

    // transientFailure 5m 内自动检查被拦截，但 manual=true 允许绕过
    const blockedAuto = await runCheck(t0 + 120_000, false)
    expect(blockedAuto.reason).toBe('negative_cache_transientFailure')
    prepareMode = 'ok'
    negSvc.registerRuntimeAdapter('firefly-ai-engine', {
      stop: async () => {},
      start: async () => true,
      probe: async () => true,
      isRunning: () => false
    })
    const bypassed = await runCheck(t0 + 120_000, true)
    expect(bypassed.action).toBe('swapped')
    expect(prepareCalls).toBe(3)
  })

  it('firefly-ai-engine 热更槽位内 llama-model-download 携带旧版 <14.40 CRT 时由 ensureAppLocalVcrt 单调替换', async () => {
    const bundledResDir = path.join(tmpDir, 'bundled-res-eng-vcrt')
    const bundledOmniDir = path.join(bundledResDir, 'bin', 'omni')
    const bundledEngDir = path.join(bundledResDir, 'bin', 'firefly-ai-engine')
    fs.mkdirSync(bundledOmniDir, { recursive: true })
    fs.mkdirSync(path.join(bundledEngDir, 'build', 'extraResources', 'model'), { recursive: true })
    fs.writeFileSync(
      path.join(bundledEngDir, 'build', 'extraResources', 'model', 'model_zh.json'),
      '{"models":[]}'
    )
    const vcrtNew = buildTestPeBuffer({ major: 14, minor: 44, tag: 'NEW-1444' })
    const vcrtOld = buildTestPeBuffer({ major: 14, minor: 29, tag: 'OLD-1429' })
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      fs.writeFileSync(path.join(bundledOmniDir, dll), vcrtNew)
    }

    // 热更槽位自带 llama-model-download.exe 及旧版 14.29 CRT
    const slotDir = path.join(tmpDir, 'eng-slot-old-vcrt')
    const dlDir = path.join(slotDir, 'bin', 'llama-model-download')
    const ffDir = path.join(slotDir, 'bin', 'fastfetch')
    fs.mkdirSync(dlDir, { recursive: true })
    fs.mkdirSync(ffDir, { recursive: true })
    fs.writeFileSync(path.join(slotDir, 'firefly-ai-engine.exe'), 'eng-exe')
    fs.writeFileSync(path.join(ffDir, 'fastfetch.exe'), 'ff-exe')
    fs.writeFileSync(path.join(dlDir, 'llama-model-download.exe'), 'lmd-exe')
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      fs.writeFileSync(path.join(dlDir, dll), vcrtOld)
    }

    const svc = new EngineHotUpdateService({
      stateFilePath: path.join(tmpDir, 'eng-vcrt-state', 'state.json'),
      desktopVersion: '4.1.0',
      platform: 'win32',
      bundledResourcesDir: bundledResDir
    })

    const res = await svc.ensureSlotCompanionsReady('firefly-ai-engine', slotDir, {
      bundledResourcesDir: bundledEngDir,
      platform: 'win32'
    })
    expect(res.ok).toBe(true)
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      const content = fs.readFileSync(path.join(dlDir, dll)).toString('utf8')
      expect(content).toContain('NEW-1444')
    }
  })

  it('P1/P2 回归：二级目录布局、空 omni 源回退与旧槽复检拦截 llama-model-download 旧 CRT 并自愈', async () => {
    const bundledResDir = path.join(tmpDir, 'bundled-res-p1p2')
    // 故意制造空的 bin/omni 目录，验证 vcrtSourceDir 不会短路命中而是回退到 bundledEngDir 内的合法 CRT
    fs.mkdirSync(path.join(bundledResDir, 'bin', 'omni'), { recursive: true })
    const bundledEngDir = path.join(bundledResDir, 'bin', 'firefly-ai-engine')
    const bundledDlDir = path.join(
      bundledEngDir,
      'build',
      'extraResources',
      'bin',
      'llama-model-download'
    )
    fs.mkdirSync(bundledDlDir, { recursive: true })
    fs.mkdirSync(path.join(bundledEngDir, 'build', 'extraResources', 'model'), { recursive: true })
    fs.writeFileSync(
      path.join(bundledEngDir, 'build', 'extraResources', 'model', 'model_zh.json'),
      '{"models":[]}'
    )
    const vcrtNew = buildTestPeBuffer({ major: 14, minor: 44, tag: 'FALLBACK-1444' })
    const vcrtOld = buildTestPeBuffer({ major: 14, minor: 29, tag: 'OLD-1429' })
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      fs.writeFileSync(path.join(bundledDlDir, dll), vcrtNew)
    }

    // 二级目录布局：slotDir/bin/firefly-ai-engine.exe + slotDir/bin/{fastfetch,llama-model-download}（带旧版 14.29 CRT）
    const slotDir = path.join(tmpDir, 'eng-slot-nested-bin')
    const dlDir = path.join(slotDir, 'bin', 'llama-model-download')
    const ffDir = path.join(slotDir, 'bin', 'fastfetch')
    fs.mkdirSync(dlDir, { recursive: true })
    fs.mkdirSync(ffDir, { recursive: true })
    fs.mkdirSync(path.join(slotDir, 'bin', 'model'), { recursive: true })
    fs.writeFileSync(path.join(slotDir, 'bin', 'firefly-ai-engine.exe'), 'eng-exe')
    fs.writeFileSync(path.join(slotDir, 'bin', 'model', 'model_zh.json'), '{"models":[]}')
    fs.writeFileSync(path.join(ffDir, 'fastfetch.exe'), 'ff-exe')
    fs.writeFileSync(path.join(dlDir, 'llama-model-download.exe'), 'lmd-exe')
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      fs.writeFileSync(path.join(dlDir, dll), vcrtOld)
    }

    // 1) 只读门禁必须识别旧版 14.29 CRT 并拒绝放行
    const detectedLayout = detectEngineLayout(slotDir, 'win32')
    expect(detectedLayout).toBe('flat')
    expect((await verifyEngineDownloaderVcrtInSlot(slotDir, 'win32', detectedLayout)).ok).toBe(
      false
    )

    // 2) 启动期 reconcileActiveSlotsOnStartup 不得短路，必须触发 ensureSlotCompanionsReady 自愈
    const statePath = path.join(tmpDir, 'p1p2-reconcile', 'state.json')
    fs.mkdirSync(path.dirname(statePath), { recursive: true })
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        schemaVersion: 1,
        desktopAppVersion: '4.1.0',
        engines: {
          'firefly-omni': {
            activeSlot: null,
            previousSlot: null,
            pendingSlot: null,
            lastSeq: 0,
            lastPayloadHash: null,
            consecutiveFailures: 0,
            nextRetryAt: 0,
            needsShellUpgrade: false,
            bootFailuresByKey: {},
            dmlFallbackAttemptedKey: null,
            rejectedVersions: [],
            terminalState: 'idle'
          },
          'firefly-ai-engine': {
            activeSlot: {
              version: '1.1.0',
              sha256: 'c'.repeat(64),
              slotDir,
              installedAt: new Date().toISOString()
            },
            previousSlot: null,
            pendingSlot: null,
            lastSeq: 1,
            lastPayloadHash: null,
            consecutiveFailures: 0,
            nextRetryAt: 0,
            needsShellUpgrade: false,
            bootFailuresByKey: {},
            dmlFallbackAttemptedKey: null,
            rejectedVersions: [],
            terminalState: 'idle'
          }
        }
      })
    )

    const svc = new EngineHotUpdateService({
      stateFilePath: statePath,
      desktopVersion: '4.1.0',
      platform: 'win32',
      bundledResourcesDir: bundledResDir
    })
    await svc.reconcileActiveSlotsOnStartup()

    // 自愈后只读门禁通过，且 4 件核心 CRT 已从回退源替换为 14.44
    expect((await verifyEngineDownloaderVcrtInSlot(slotDir, 'win32', detectedLayout)).ok).toBe(true)
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      expect(fs.readFileSync(path.join(dlDir, dll)).toString('utf8')).toContain('FALLBACK-1444')
    }
  })

  // ============================================================================
  // Ticket 09 / AC-6 全量回归：extractArchiveSafe、失败分类、semver 选择、repair_superseded、.old-* recover-first、超时终止
  // ============================================================================

  /** 纯 Node 构造未压缩（STORE）标准 ZIP，支持自定义 rawName 与 Unix externalAttributes（构造病态夹具） */
  function buildRawZipBuffer(
    entries: Array<{ name: string; content?: Buffer | string; externalAttributes?: number }>
  ): Buffer {
    const crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      }
      crcTable[n] = c >>> 0
    }
    const crc32 = (buf: Buffer): number => {
      let c = 0xffffffff
      for (let i = 0; i < buf.length; i++) {
        c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
      }
      return (c ^ 0xffffffff) >>> 0
    }

    const localParts: Buffer[] = []
    const cdParts: Buffer[] = []
    let offset = 0

    for (const ent of entries) {
      const nameBuf = Buffer.from(ent.name, 'utf8')
      const dataBuf =
        ent.content === undefined
          ? Buffer.alloc(0)
          : Buffer.isBuffer(ent.content)
            ? ent.content
            : Buffer.from(ent.content, 'utf8')
      const crc = crc32(dataBuf)
      const isUtf8 = /[^\x00-\x7F]/.test(ent.name)
      const gpFlag = isUtf8 ? 0x0800 : 0x0000
      const extAttr = ent.externalAttributes ?? (ent.name.endsWith('/') ? 0x41ed0010 : 0x81a40000)

      const lh = Buffer.alloc(30)
      lh.writeUInt32LE(0x04034b50, 0)
      lh.writeUInt16LE(20, 4)
      lh.writeUInt16LE(gpFlag, 6)
      lh.writeUInt16LE(0, 8) // STORE
      lh.writeUInt16LE(0, 10)
      lh.writeUInt16LE(0, 12)
      lh.writeUInt32LE(crc, 14)
      lh.writeUInt32LE(dataBuf.length, 18)
      lh.writeUInt32LE(dataBuf.length, 22)
      lh.writeUInt16LE(nameBuf.length, 26)
      lh.writeUInt16LE(0, 28)

      localParts.push(lh, nameBuf, dataBuf)

      const cd = Buffer.alloc(46)
      cd.writeUInt32LE(0x02014b50, 0)
      cd.writeUInt16LE(0x031e, 4) // Unix creator
      cd.writeUInt16LE(20, 6)
      cd.writeUInt16LE(gpFlag, 8)
      cd.writeUInt16LE(0, 10)
      cd.writeUInt16LE(0, 12)
      cd.writeUInt16LE(0, 14)
      cd.writeUInt32LE(crc, 16)
      cd.writeUInt32LE(dataBuf.length, 20)
      cd.writeUInt32LE(dataBuf.length, 24)
      cd.writeUInt16LE(nameBuf.length, 28)
      cd.writeUInt16LE(0, 30)
      cd.writeUInt16LE(0, 32)
      cd.writeUInt16LE(0, 34)
      cd.writeUInt16LE(0, 36)
      cd.writeUInt32LE(extAttr >>> 0, 38)
      cd.writeUInt32LE(offset, 42)

      cdParts.push(cd, nameBuf)
      offset += lh.length + nameBuf.length + dataBuf.length
    }

    const cdBuf = Buffer.concat(cdParts)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(entries.length, 8)
    eocd.writeUInt16LE(entries.length, 10)
    eocd.writeUInt32LE(cdBuf.length, 12)
    eocd.writeUInt32LE(offset, 16)
    eocd.writeUInt16LE(0, 20)

    return Buffer.concat([...localParts, cdBuf, eocd])
  }

  it('AC-6: verifyEngineDownloaderVcrtInSlot 非 Windows 短路 ok:true，Windows 缺 layout 抛错、null/空下载器必返 ok:false', async () => {
    const emptySlot = path.join(tmpDir, 'empty-dl-slot')
    fs.mkdirSync(emptySlot, { recursive: true })
    fs.writeFileSync(path.join(emptySlot, 'firefly-ai-engine.exe'), 'eng')

    // 1) 非 Windows 首行短路 ok: true（不要求传 layout）
    expect((await verifyEngineDownloaderVcrtInSlot(emptySlot, 'darwin')).ok).toBe(true)
    expect((await verifyEngineDownloaderVcrtInSlot(emptySlot, 'linux')).ok).toBe(true)

    // 2) Windows 未传 layout 触发运行时断言抛错
    await expect(verifyEngineDownloaderVcrtInSlot(emptySlot, 'win32')).rejects.toThrow(
      /ERR_VCRT_LAYOUT_REQUIRED/
    )

    // 3) Windows 传入 null（未命中规范布局 / 空下载器目录）必返 ok: false
    const nullRes = await verifyEngineDownloaderVcrtInSlot(emptySlot, 'win32', null)
    expect(nullRes.ok).toBe(false)
    expect(nullRes.errors.join(' ')).toContain('llama-model-download.exe')
  })

  it('AC-6: extractArchiveSafe 主路径 [test]/中文路径、PS 5.1 回退 ASCII 成功（含 PSModulePath 污染）与非 ASCII/超长路径/病态向量拦截', async () => {
    // 1) tar.exe 主路径支持 [test] 括号目录与中文文件名
    const bracketDir = path.join(tmpDir, '[test]-中文目录')
    fs.mkdirSync(bracketDir, { recursive: true })
    const mainZip = path.join(bracketDir, 'payload.zip')
    fs.writeFileSync(
      mainZip,
      buildRawZipBuffer([
        { name: 'app/[test]/hello.txt', content: 'hello-bracket' },
        { name: '中文子目录/配置.json', content: '{"ok":true}' }
      ])
    )
    const mainDest = path.join(bracketDir, 'extracted-main')
    await extractArchiveSafe(mainZip, mainDest)
    expect(fs.readFileSync(path.join(mainDest, 'app', '[test]', 'hello.txt'), 'utf8')).toBe(
      'hello-bracket'
    )
    expect(fs.readFileSync(path.join(mainDest, '中文子目录', '配置.json'), 'utf8')).toBe(
      '{"ok":true}'
    )

    // 2) PowerShell 5.1 回退（强制 resolveWinTarExe -> null）在 PSModulePath 污染下解压 ASCII ZIP 成功
    const origPsMod = process.env.PSModulePath
    const origPsModUpper = process.env.PSMODULEPATH
    process.env.PSModulePath = 'C:\\NonExistent\\Polluted\\Modules'
    process.env.PSMODULEPATH = 'C:\\NonExistent\\Polluted\\Upper'
    try {
      const asciiZip = path.join(tmpDir, 'ps-ascii.zip')
      fs.writeFileSync(
        asciiZip,
        buildRawZipBuffer([{ name: 'bin/app.txt', content: 'ps-fallback-ok' }])
      )
      const psDest = path.join(tmpDir, 'extracted-ps-ascii')
      await extractArchiveSafe(asciiZip, psDest, {
        platform: 'win32',
        resolveWinTarExe: () => null
      })
      expect(fs.readFileSync(path.join(psDest, 'bin', 'app.txt'), 'utf8')).toBe('ps-fallback-ok')
    } finally {
      if (origPsMod === undefined) delete process.env.PSModulePath
      else process.env.PSModulePath = origPsMod
      if (origPsModUpper === undefined) delete process.env.PSMODULEPATH
      else process.env.PSMODULEPATH = origPsModUpper
    }

    // 3) PS 5.1 回退遇非 ASCII 条目拒绝并抛 ARCHIVE_NON_ASCII_PS_FALLBACK（且归类为非确定性回退限制）
    const nonAsciiZip = path.join(tmpDir, 'ps-non-ascii.zip')
    fs.writeFileSync(nonAsciiZip, buildRawZipBuffer([{ name: '中文/file.txt', content: 'data' }]))
    let nonAsciiErr: any = null
    try {
      await extractArchiveSafe(nonAsciiZip, path.join(tmpDir, 'extracted-ps-non-ascii'), {
        platform: 'win32',
        resolveWinTarExe: () => null
      })
    } catch (e) {
      nonAsciiErr = e
    }
    expect(nonAsciiErr?.code).toBe('ARCHIVE_NON_ASCII_PS_FALLBACK')
    expect(isTransientIoError(nonAsciiErr)).toBe(true)
    expect(isDeterministicPackageDefectError(nonAsciiErr)).toBe(false)

    // 4) PS 5.1 回退路径 > 240 字符抛 ARCHIVE_PATH_TOO_LONG
    const longRel = `${'a'.repeat(120)}/${'b'.repeat(120)}/file.txt`
    const longZip = path.join(tmpDir, 'ps-long.zip')
    fs.writeFileSync(longZip, buildRawZipBuffer([{ name: longRel, content: 'x' }]))
    await expect(
      extractArchiveSafe(longZip, path.join(tmpDir, 'extracted-ps-long'), {
        platform: 'win32',
        resolveWinTarExe: () => null
      })
    ).rejects.toMatchObject({ code: 'ARCHIVE_PATH_TOO_LONG' })

    // 5) 病态夹具矩阵：空包、仅 __MACOSX、../、..\、盘符、UNC、ADS、保留设备名、尾点、symlink、大小写碰撞
    const pathologicalCases: Array<{
      label: string
      entries: Array<{ name: string; content?: string; externalAttributes?: number }>
      expectedCode: RegExp
    }> = [
      { label: 'empty-zip', entries: [], expectedCode: /ERR_ARCHIVE_EMPTY_OUTPUT/ },
      {
        label: 'only-macosx',
        entries: [{ name: '__MACOSX/._foo', content: 'x' }],
        expectedCode: /ERR_ARCHIVE_EMPTY_OUTPUT/
      },
      {
        label: 'dotdot-posix',
        entries: [{ name: '../evil.txt', content: 'x' }],
        expectedCode: /ERR_ARCHIVE_PATH_VIOLATION/
      },
      {
        label: 'dotdot-win',
        entries: [{ name: '..\\evil.txt', content: 'x' }],
        expectedCode: /ERR_ARCHIVE_PATH_VIOLATION/
      },
      {
        label: 'drive-letter',
        entries: [{ name: 'C:evil.txt', content: 'x' }],
        expectedCode: /ERR_ARCHIVE_PATH_VIOLATION/
      },
      {
        label: 'unc-path',
        entries: [{ name: '\\\\server\\share\\a.txt', content: 'x' }],
        expectedCode: /ERR_ARCHIVE_PATH_VIOLATION/
      },
      {
        label: 'ntfs-ads',
        entries: [{ name: 'foo.txt:stream', content: 'x' }],
        expectedCode: /ERR_ARCHIVE_PATH_VIOLATION/
      },
      {
        label: 'reserved-device',
        entries: [{ name: 'CON.txt', content: 'x' }],
        expectedCode: /ERR_ARCHIVE_PATH_VIOLATION/
      },
      {
        label: 'trailing-dot',
        entries: [{ name: 'bad.', content: 'x' }],
        expectedCode: /ERR_ARCHIVE_PATH_VIOLATION/
      },
      {
        label: 'unix-symlink',
        entries: [{ name: 'link.txt', content: 'target', externalAttributes: 0xa1ff0000 }],
        expectedCode: /ERR_ARCHIVE_UNSAFE_ENTRY/
      },
      {
        label: 'win-reparse-point',
        entries: [{ name: 'junction.txt', content: 'target', externalAttributes: 0x00000400 }],
        expectedCode: /ERR_ARCHIVE_UNSAFE_ENTRY/
      },
      {
        label: 'case-collision',
        entries: [
          { name: 'App.txt', content: '1' },
          { name: 'app.txt', content: '2' }
        ],
        expectedCode: /ERR_ARCHIVE_PATH_VIOLATION/
      }
    ]

    for (const tc of pathologicalCases) {
      const zPath = path.join(tmpDir, `bad-${tc.label}.zip`)
      fs.writeFileSync(zPath, buildRawZipBuffer(tc.entries))
      await expect(
        extractArchiveSafe(zPath, path.join(tmpDir, `out-${tc.label}`), { platform: 'win32' }),
        `pathological case failed: ${tc.label}`
      ).rejects.toThrow(tc.expectedCode)
    }

    // 6) 部分解压条目数不闭合（模拟 AV 隔离删文件）
    const partialZip = path.join(tmpDir, 'partial.zip')
    fs.writeFileSync(
      partialZip,
      buildRawZipBuffer([
        { name: 'a.txt', content: 'aaa' },
        { name: 'b.txt', content: 'bbb' }
      ])
    )
    await expect(
      extractArchiveSafe(partialZip, path.join(tmpDir, 'out-partial'), {
        onAfterExtractBeforeVerify: async stageDir => {
          fs.unlinkSync(path.join(stageDir, 'b.txt'))
        }
      })
    ).rejects.toMatchObject({ code: 'ERR_ARCHIVE_ENTRY_COUNT_MISMATCH' })
  })

  it('AC-6: replaceDirectory 覆盖三步 swap、回滚失败保留唯一 oldPath、只读文件清理与超时子进程终止', async () => {
    // 1) 覆盖既有目录三步 swap + 清理含只读文件的旧目录
    const existingTarget = path.join(tmpDir, 'swap-target')
    fs.mkdirSync(existingTarget, { recursive: true })
    const roFile = path.join(existingTarget, 'readonly.txt')
    fs.writeFileSync(roFile, 'old-v1')
    fs.chmodSync(roFile, 0o444)

    const newZip = path.join(tmpDir, 'swap-v2.zip')
    fs.writeFileSync(newZip, buildRawZipBuffer([{ name: 'data.txt', content: 'new-v2' }]))
    await extractArchiveSafe(newZip, existingTarget)
    expect(fs.readFileSync(path.join(existingTarget, 'data.txt'), 'utf8')).toBe('new-v2')
    expect(fs.existsSync(roFile)).toBe(false)

    // 2) replaceDirectory 第二步失败且回滚也失败时，保留唯一恢复副本 oldPath 绝不删除
    const rbTarget = path.join(tmpDir, 'rollback-target')
    const rbTemp = path.join(tmpDir, 'rollback-temp')
    fs.mkdirSync(rbTarget, { recursive: true })
    fs.mkdirSync(rbTemp, { recursive: true })
    fs.writeFileSync(path.join(rbTarget, 'keep.txt'), 'sole-copy')
    fs.writeFileSync(path.join(rbTemp, 'new.txt'), 'new-copy')
    let renameStep = 0
    let rbErr: any = null
    try {
      await replaceDirectory(rbTemp, rbTarget, {
        backoffMs: [1],
        renameFn: async (src, dst) => {
          renameStep++
          if (renameStep === 1) {
            await fs.promises.rename(src, dst) // target -> oldPath 成功
            return
          }
          // Step 2 (temp -> target) 与 Step 3 rollback (old -> target) 均失败
          throw Object.assign(new Error('injected-fatal-rename-fail'), { code: 'EIO' })
        }
      })
    } catch (e) {
      rbErr = e
    }
    expect(rbErr?.code).toBe('ERR_REPLACE_DIR_ROLLBACK_FAILED')
    expect(rbErr?.oldPath).toBeTruthy()
    expect(fs.existsSync(rbErr.oldPath)).toBe(true)
    expect(fs.readFileSync(path.join(rbErr.oldPath, 'keep.txt'), 'utf8')).toBe('sole-copy')

    // 3) 超时终止契约：拉起真实慢子进程（node sleep 30s），在 150ms 超时后终止并清理临时目录
    const slowZip = path.join(tmpDir, 'slow-timeout.zip')
    fs.writeFileSync(slowZip, buildRawZipBuffer([{ name: 'a.txt', content: 'ok' }]))
    const timeoutTarget = path.join(tmpDir, 'timeout-target')
    await expect(
      extractArchiveSafe(slowZip, timeoutTarget, {
        platform: 'win32',
        timeoutMs: 150,
        graceMs: 200,
        killWaitMs: 200,
        resolveWinTarExe: () => process.execPath,
        spawnFn: async (_cmd, _args, opts) => {
          const { spawnCommandWithTimeout } = await import('../engine-hot-update-service')
          return spawnCommandWithTimeout(
            process.execPath,
            ['-e', 'setTimeout(() => {}, 30000)'],
            opts
          )
        }
      })
    ).rejects.toMatchObject({ code: 'ERR_ARCHIVE_TIMEOUT' })
    expect(fs.existsSync(timeoutTarget)).toBe(false)
    const leftoverTemps = fs.readdirSync(tmpDir).filter(n => n.startsWith('timeout-target.tmp-'))
    expect(leftoverTemps).toEqual([])
  })

  it('AC-6: PS 回退错误不持久化 7 天拉黑，确定性包缺陷持久化 7 天且可随远端变更失效', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const signEnv = (ver: string, sha: string, seq: number): HotEngineEnvelope => {
      const unsigned = {
        schemaVersion: 1 as const,
        domain: HOT_ENGINE_DOMAIN,
        engineId: 'firefly-ai-engine' as const,
        seq,
        issuedAt: new Date().toISOString(),
        payload: {
          engineId: 'firefly-ai-engine' as const,
          version: ver,
          minDesktopVersion: '4.0.0',
          revokedVersions: [],
          platforms: {
            'win32-x64': { name: 'eng.zip', sha256: sha, size: 123, uncompressedSize: 456 }
          }
        }
      }
      const sig = crypto.sign(null, canonicalJsonUtf8(unsigned), privPem).toString('base64url')
      return { ...unsigned, signature: sig }
    }

    const statePath = path.join(tmpDir, 'defect-persist', 'state.json')
    let activeEnv = signEnv('2.1.0', 'a'.repeat(64), 1)

    const svc1 = new EngineHotUpdateService({
      stateFilePath: statePath,
      desktopVersion: '4.1.0',
      platform: 'win32',
      fetchEnvelope: async () => activeEnv
    })

    // 1) PS 回退三类错误（非 ASCII / 路径超长 / ExternalAttributes 缺失）绝不写入持久化 7 天拉黑
    for (const psCode of [
      'ARCHIVE_NON_ASCII_PS_FALLBACK',
      'ARCHIVE_PATH_TOO_LONG',
      'ARCHIVE_PS_EXTERNAL_ATTRIBUTES_MISSING'
    ]) {
      const t0 = 1_800_000_000_000
      await expect(
        svc1.checkAndApplyHotUpdate('firefly-ai-engine', {
          bundledVersion: '1.0.0',
          publicKeyPem: pubPem,
          manual: true,
          nowMs: t0,
          prepareSlot: async () => {
            throw Object.assign(new Error(`${psCode}: fallback unsupported`), { code: psCode })
          }
        })
      ).rejects.toThrow(psCode)
      expect(svc1.getNegativeCacheEntry('firefly-ai-engine')?.kind).toBe('transientFailure')
      expect(svc1.getDefectivePackages('firefly-ai-engine')).toEqual([])
    }

    // 2) 包级确定性缺陷（ERR_ARCHIVE_PATH_VIOLATION）持久化 7 天，跨新实例拦截，7 天后或远端 SHA 变更后失效
    const tDefect = 1_800_000_000_000
    await expect(
      svc1.checkAndApplyHotUpdate('firefly-ai-engine', {
        bundledVersion: '1.0.0',
        publicKeyPem: pubPem,
        manual: true,
        nowMs: tDefect,
        prepareSlot: async () => {
          throw Object.assign(new Error('ERR_ARCHIVE_PATH_VIOLATION: ../evil'), {
            code: 'ERR_ARCHIVE_PATH_VIOLATION',
            deterministicDefect: true
          })
        }
      })
    ).rejects.toThrow('ERR_ARCHIVE_PATH_VIOLATION')
    expect(svc1.getDefectivePackages('firefly-ai-engine').length).toBe(1)

    // 重建新实例（清空进程内 negativeCache）：6 天内仍被 persisted_defective_package 拦截
    const svc2 = new EngineHotUpdateService({
      stateFilePath: statePath,
      desktopVersion: '4.1.0',
      platform: 'win32',
      fetchEnvelope: async () => activeEnv
    })
    const blockedPersisted = await svc2.checkAndApplyHotUpdate('firefly-ai-engine', {
      bundledVersion: '1.0.0',
      publicKeyPem: pubPem,
      manual: true,
      nowMs: tDefect + 6 * 24 * 60 * 60 * 1000
    })
    expect(blockedPersisted.action).toBe('skipped_or_rejected')
    expect(blockedPersisted.reason).toBe('persisted_defective_package')

    // 超过 7 天 TTL 后自动失效放行
    const afterTtl = await svc2.checkAndApplyHotUpdate('firefly-ai-engine', {
      bundledVersion: '1.0.0',
      publicKeyPem: pubPem,
      nowMs: tDefect + 8 * 24 * 60 * 60 * 1000
    })
    expect(afterTtl.action).toBe('ready_to_swap')
  })

  it('AC-6: 启动对账永不 reject、semver 候选选择（高版本胜 / 平手取内置）、repair_superseded 与 .old-* recover-first', async () => {
    const vcrtGood = buildTestPeBuffer({ major: 14, minor: 44, tag: 'GOOD-1444' })
    const makeValidEngineSlot = (dir: string, version: string, sha: string) => {
      fs.mkdirSync(path.join(dir, 'bin', 'fastfetch'), { recursive: true })
      fs.mkdirSync(path.join(dir, 'bin', 'llama-model-download'), { recursive: true })
      fs.mkdirSync(path.join(dir, 'model'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'firefly-ai-engine.exe'), 'eng-exe')
      fs.writeFileSync(path.join(dir, 'bin', 'fastfetch', 'fastfetch.exe'), 'ff-exe')
      fs.writeFileSync(
        path.join(dir, 'bin', 'llama-model-download', 'llama-model-download.exe'),
        'lmd-exe'
      )
      for (const dll of OMNI_VCRT_CORE_DLLS) {
        fs.writeFileSync(path.join(dir, 'bin', 'llama-model-download', dll), vcrtGood)
      }
      fs.writeFileSync(path.join(dir, 'model', 'model_zh.json'), '{"models":[]}')
      fs.writeFileSync(
        path.join(dir, SLOT_META_FILENAME),
        JSON.stringify({
          version,
          sha256: sha,
          platform: 'win32',
          arch: process.arch,
          installedAt: new Date().toISOString()
        })
      )
    }

    // 1) semver 选择：活动槽 1.5.0 损坏，历史槽有 1.2.0 与 1.4.0，内置 1.3.0 -> 必须选最高版本 1.4.0
    const root1 = path.join(tmpDir, 'reconcile-semver')
    const slotsRoot1 = path.join(root1, 'slots')
    const engSlots1 = path.join(slotsRoot1, 'firefly-ai-engine')
    const brokenActive = path.join(engSlots1, '1.5.0-deadbeef')
    const hist12 = path.join(engSlots1, 'slot-a')
    const hist14 = path.join(engSlots1, 'slot-b')
    fs.mkdirSync(brokenActive, { recursive: true })
    fs.writeFileSync(path.join(brokenActive, 'firefly-ai-engine.exe'), 'broken')
    makeValidEngineSlot(hist12, '1.2.0', '2'.repeat(64))
    makeValidEngineSlot(hist14, '1.4.0', '4'.repeat(64))

    const bundled1 = path.join(root1, 'bundled')
    const bundledExe1 = path.join(bundled1, 'bin', 'firefly-ai-engine', 'firefly-ai-engine.exe')
    fs.mkdirSync(path.dirname(bundledExe1), { recursive: true })
    fs.mkdirSync(path.join(bundled1, 'bin', 'fastfetch'), { recursive: true })
    fs.mkdirSync(path.join(bundled1, 'bin', 'llama-model-download'), { recursive: true })
    fs.mkdirSync(path.join(bundled1, 'model'), { recursive: true })
    fs.writeFileSync(bundledExe1, 'base-exe')
    fs.writeFileSync(path.join(bundled1, 'bin', 'fastfetch', 'fastfetch.exe'), 'ff')
    fs.writeFileSync(
      path.join(bundled1, 'bin', 'llama-model-download', 'llama-model-download.exe'),
      'lmd'
    )
    fs.writeFileSync(path.join(bundled1, 'model', 'model_zh.json'), '{"models":[]}')
    const idPath1 = path.join(root1, 'build-identity.json')
    fs.writeFileSync(idPath1, JSON.stringify({ bundledEngines: { 'firefly-ai-engine': '1.3.0' } }))

    const statePath1 = path.join(root1, 'state.json')
    const initialBrokenStateJson = JSON.stringify({
      schemaVersion: 1,
      desktopAppVersion: '4.1.0',
      engines: {
        'firefly-omni': {
          activeSlot: null,
          previousSlot: null,
          pendingSlot: null,
          lastSeq: 0,
          lastPayloadHash: null,
          consecutiveFailures: 0,
          nextRetryAt: null,
          needsShellUpgrade: false,
          bootFailuresByKey: {},
          dmlFallbackAttemptedKey: null,
          rejectedVersions: [],
          terminalState: 'Dormant'
        },
        'firefly-ai-engine': {
          activeSlot: {
            version: '1.5.0',
            sha256: '5'.repeat(64),
            slotDir: brokenActive,
            installedAt: new Date().toISOString()
          },
          previousSlot: null,
          pendingSlot: null,
          lastSeq: 1,
          lastPayloadHash: null,
          consecutiveFailures: 0,
          nextRetryAt: null,
          needsShellUpgrade: false,
          bootFailuresByKey: {},
          dmlFallbackAttemptedKey: null,
          rejectedVersions: [],
          terminalState: 'idle'
        }
      }
    })
    fs.writeFileSync(statePath1, initialBrokenStateJson)

    // 同时放入孤立的 .old-<8hex>（目标 X 缺失）与已存在目标 Y 的过期 .old-<8hex> 验证 recover-first
    const orphanOld = path.join(engSlots1, 'recovered-slot.old-1234abcd')
    fs.mkdirSync(orphanOld, { recursive: true })
    fs.writeFileSync(path.join(orphanOld, 'marker.txt'), 'alive')

    const existingY = path.join(engSlots1, 'existing-y')
    const staleOldY = path.join(engSlots1, 'existing-y.old-deadbeef')
    fs.mkdirSync(existingY, { recursive: true })
    fs.mkdirSync(staleOldY, { recursive: true })
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000)
    fs.utimesSync(staleOldY, oldTime, oldTime)

    const recSvc1 = new EngineHotUpdateService({
      stateFilePath: statePath1,
      slotsRootDir: slotsRoot1,
      desktopVersion: '4.1.0',
      platform: 'win32',
      bundledResourcesDir: bundled1,
      buildIdentityPath: idPath1,
      resolveBaselineExe: () => bundledExe1
    })
    await expect(recSvc1.reconcileActiveSlotsOnStartup()).resolves.toBeUndefined()
    // 选中最高 semver 1.4.0
    expect(recSvc1.getEngineState('firefly-ai-engine').activeSlot?.version).toBe('1.4.0')
    expect(recSvc1.getEngineState('firefly-ai-engine').activeSlot?.slotDir).toBe(hist14)
    // recover-first 恢复了孤立的 recovered-slot，清理了已存在目标的过期 existing-y.old-deadbeef
    expect(fs.existsSync(path.join(engSlots1, 'recovered-slot', 'marker.txt'))).toBe(true)
    expect(fs.existsSync(orphanOld)).toBe(false)
    expect(fs.existsSync(staleOldY)).toBe(false)

    // 2) 同版本平手取内置（历史槽 1.4.0 vs 内置 1.4.0 -> 优先内置 USING_BUNDLED）
    fs.writeFileSync(idPath1, JSON.stringify({ bundledEngines: { 'firefly-ai-engine': '1.4.0' } }))
    const statePath2 = path.join(root1, 'state-tie.json')
    fs.writeFileSync(statePath2, initialBrokenStateJson)
    const recSvcTie = new EngineHotUpdateService({
      stateFilePath: statePath2,
      slotsRootDir: slotsRoot1,
      desktopVersion: '4.1.0',
      platform: 'win32',
      bundledResourcesDir: bundled1,
      buildIdentityPath: idPath1,
      resolveBaselineExe: () => bundledExe1
    })
    await recSvcTie.reconcileActiveSlotsOnStartup()
    expect(recSvcTie.getEngineState('firefly-ai-engine').activeSlot).toBeNull()
    expect(recSvcTie.getEngineState('firefly-ai-engine').terminalState).toBe('USING_BUNDLED')

    // 3) repair_superseded：后台修复期间活动槽已被更高版本覆盖，提交前丢弃并记 repair_superseded
    const newerSlotDir = path.join(engSlots1, '1.6.0-newslot')
    makeValidEngineSlot(newerSlotDir, '1.6.0', '6'.repeat(64))
    recSvc1.registerRuntimeAdapter('firefly-ai-engine', {
      stop: async () => {},
      start: async () => true,
      probe: async () => true,
      isRunning: () => false
    })
    const repairOutcome = await recSvc1.enqueueBackgroundRepair(
      'firefly-ai-engine',
      async () => {
        // 模拟修复执行期间活动指针已被外部热更切换到更高版本 1.6.0
        recSvc1.getEngineState('firefly-ai-engine').activeSlot = {
          version: '1.6.0',
          sha256: '6'.repeat(64),
          slotDir: newerSlotDir,
          installedAt: new Date().toISOString()
        }
        return {
          version: '1.4.1',
          sha256: '7'.repeat(64),
          slotDir: hist14,
          installedAt: new Date().toISOString()
        }
      },
      '1.4.1'
    )
    expect(repairOutcome.status).toBe('repair_superseded')
    expect(recSvc1.getEngineState('firefly-ai-engine').activeSlot?.version).toBe('1.6.0')
  })

  it('回归: 无 RT_VERSION 资源的合法 AMD64 PE DLL (如 sherpa-onnx-c-api.dll) 可通过 Omni 四件套校验与原子借用', async () => {
    // 构造不含 RT_VERSION 资源目录但拥有完整 DOS/PE/COFF/Section 表的合法 AMD64 PE
    const buildVersionlessPe = (machine = PE_MACHINE_AMD64, truncate = false): Buffer => {
      const buf = Buffer.alloc(truncate ? 0x280 : 0x400)
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
      view.setUint16(0, 0x5a4d, true) // MZ
      const peOffset = 0x80
      view.setUint32(0x3c, peOffset, true)
      view.setUint32(peOffset, 0x00004550, true) // PE\0\0
      const coff = peOffset + 4
      view.setUint16(coff, machine, true)
      view.setUint16(coff + 2, 1, true) // 1 section
      const isPe32Plus = machine === PE_MACHINE_AMD64
      const optSize = isPe32Plus ? 240 : 224
      view.setUint16(coff + 16, optSize, true)
      const opt = coff + 20
      view.setUint16(opt, isPe32Plus ? 0x20b : 0x10b, true)
      const sec = opt + optSize
      view.setUint32(sec + 8, 0x200, true)
      view.setUint32(sec + 12, 0x2000, true)
      view.setUint32(sec + 16, 0x200, true) // rawDataSize
      view.setUint32(sec + 20, 0x200, true) // rawDataPtr -> ends at 0x400
      return buf
    }

    const root = path.join(tmpDir, 'omni-versionless-sherpa')
    const bundledRoot = path.join(root, 'bundled')
    const bundledOmniDir = path.join(bundledRoot, 'bin', 'omni')
    fs.mkdirSync(bundledOmniDir, { recursive: true })
    const slotDir = path.join(root, 'slot')
    fs.mkdirSync(slotDir, { recursive: true })

    const vcrtPe = buildTestPeBuffer({ major: 14, minor: 42 })
    const ortPe = buildTestPeBuffer({ major: 1, minor: 22 })
    const sherpaVersionlessPe = buildVersionlessPe(PE_MACHINE_AMD64, false)
    const truncatedPe = buildVersionlessPe(PE_MACHINE_AMD64, true)

    for (const dll of OMNI_VCRT_CORE_DLLS) {
      fs.writeFileSync(path.join(bundledOmniDir, dll), vcrtPe)
    }
    fs.writeFileSync(path.join(bundledOmniDir, 'onnxruntime.dll'), ortPe)
    fs.writeFileSync(path.join(bundledOmniDir, 'onnxruntime_dml.dll'), ortPe)
    fs.writeFileSync(path.join(bundledOmniDir, 'DirectML.dll'), ortPe)
    fs.writeFileSync(path.join(bundledOmniDir, 'sherpa-onnx-c-api.dll'), sherpaVersionlessPe)

    // 1) 验证 readPeMachineSafe 对无版本资源 PE 返回 AMD64，对截断 PE / AMD64+PE32 畸形头返回 null
    const truncPath = path.join(root, 'truncated.dll')
    fs.writeFileSync(truncPath, truncatedPe)
    const malformedPe = buildVersionlessPe(PE_MACHINE_AMD64, false)
    // 将 optMagic 篡改为 PE32 (0x10b)，制造 AMD64 + PE32 畸形头
    malformedPe.writeUInt16LE(0x10b, 0x80 + 24)
    const malformedPath = path.join(root, 'malformed.dll')
    fs.writeFileSync(malformedPath, malformedPe)
    expect(await readPeMachineSafe(path.join(bundledOmniDir, 'sherpa-onnx-c-api.dll'))).toBe(
      PE_MACHINE_AMD64
    )
    expect(await readPeMachineSafe(truncPath)).toBeNull()
    expect(await readPeMachineSafe(malformedPath)).toBeNull()

    // 2) 槽位缺少 sherpa-onnx-c-api.dll 时，应能从 bundledOmniDir 原子借用并通过校验
    fs.writeFileSync(path.join(slotDir, 'firefly-omni.exe'), ortPe)
    fs.writeFileSync(path.join(slotDir, 'onnxruntime.dll'), ortPe)
    fs.writeFileSync(path.join(slotDir, 'onnxruntime_dml.dll'), ortPe)
    fs.writeFileSync(path.join(slotDir, 'DirectML.dll'), ortPe)
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      fs.writeFileSync(path.join(slotDir, dll), vcrtPe)
    }

    const svc = new EngineHotUpdateService({
      stateFilePath: path.join(root, 'state.json'),
      slotsRootDir: path.join(root, 'slots'),
      desktopVersion: '4.1.4',
      platform: 'win32',
      bundledResourcesDir: bundledRoot
    })
    const res = await svc.ensureSlotCompanionsReady('firefly-omni', slotDir)
    expect(res.ok).toBe(true)
    expect(res.repairedFiles).toContain('sherpa-onnx-c-api.dll')
    expect(fs.existsSync(path.join(slotDir, 'sherpa-onnx-c-api.dll'))).toBe(true)

    // 3) 槽位已有合法无版本资源的 sherpa-onnx-c-api.dll 时，不应重复判定为缺失/损坏
    const res2 = await svc.ensureSlotCompanionsReady('firefly-omni', slotDir)
    expect(res2.ok).toBe(true)
    expect(res2.repairedFiles).toEqual([])
  })

  it('回归: 归档包含单顶层包装目录 (如 firefly-ai-engine-windows-x64/) 时自动原子剥离并定位主可执行文件', async () => {
    const root = path.join(tmpDir, 'engine-single-wrapper-dir')
    const stagingDir = path.join(root, '.s-abc123')
    const wrappedDir = path.join(stagingDir, 'firefly-ai-engine-windows-x64')
    fs.mkdirSync(path.join(wrappedDir, 'build', 'extraResources', 'bin', 'fastfetch'), {
      recursive: true
    })
    fs.writeFileSync(path.join(wrappedDir, 'firefly-ai-engine.exe'), 'exe-bin')
    fs.writeFileSync(
      path.join(wrappedDir, 'build', 'extraResources', 'bin', 'fastfetch', 'fastfetch.exe'),
      'ff-bin'
    )
    // 伴随常见归档噪音文件不应阻断单顶层目录判定
    fs.writeFileSync(path.join(stagingDir, '.DS_Store'), 'noise')

    const unwrapped = await unwrapSingleTopLevelDirIfNeeded(
      'firefly-ai-engine',
      stagingDir,
      'win32'
    )
    expect(unwrapped).toBe(true)
    expect(fs.existsSync(path.join(stagingDir, 'firefly-ai-engine.exe'))).toBe(true)
    expect(
      fs.existsSync(
        path.join(stagingDir, 'build', 'extraResources', 'bin', 'fastfetch', 'fastfetch.exe')
      )
    ).toBe(true)
    expect(fs.existsSync(path.join(stagingDir, 'firefly-ai-engine-windows-x64'))).toBe(false)

    // 2) 第三步 rename 失败时必须回滚恢复原 stagingDir 与子目录，不丢失已解压内容
    const rbRoot = path.join(tmpDir, 'engine-unwrap-rollback')
    const rbStaging = path.join(rbRoot, '.s-rb123')
    const rbWrapped = path.join(rbStaging, 'firefly-ai-engine-windows-x64')
    fs.mkdirSync(rbWrapped, { recursive: true })
    fs.writeFileSync(path.join(rbWrapped, 'firefly-ai-engine.exe'), 'exe-keep')

    let step = 0
    await expect(
      unwrapSingleTopLevelDirIfNeeded('firefly-ai-engine', rbStaging, 'win32', {
        backoffMs: [1],
        renameFn: async (src, dst) => {
          step++
          if (step === 3) {
            throw Object.assign(new Error('injected-step3-fail'), { code: 'EIO' })
          }
          await fs.promises.rename(src, dst)
        }
      })
    ).rejects.toThrow(/injected-step3-fail/)
    expect(fs.readFileSync(path.join(rbWrapped, 'firefly-ai-engine.exe'), 'utf8')).toBe('exe-keep')

    // 3) defaultPrepareSlot 端到端：归档内包一层 firefly-ai-engine-windows-x64/ 时自动剥离并通过闭包校验
    const e2eRoot = path.join(tmpDir, 'engine-e2e-wrapped')
    const bundledRoot = path.join(e2eRoot, 'bundled')
    const vcrtDir = path.join(bundledRoot, 'bin', 'omni')
    fs.mkdirSync(vcrtDir, { recursive: true })
    const vcrtGood = buildTestPeBuffer({ major: 14, minor: 44 })
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      fs.writeFileSync(path.join(vcrtDir, dll), vcrtGood)
    }
    const archiveBytes = Buffer.from('wrapped-engine-zip-bytes')
    const archiveSha = crypto.createHash('sha256').update(archiveBytes).digest('hex')
    const platformKey = `${process.platform}-${process.arch}` as any
    const e2eSvc = new EngineHotUpdateService({
      stateFilePath: path.join(e2eRoot, 'state.json'),
      slotsRootDir: path.join(e2eRoot, 'slots'),
      desktopVersion: '4.1.4',
      platform: 'win32',
      bundledResourcesDir: bundledRoot,
      downloadArchive: async (_name, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.writeFileSync(dest, archiveBytes)
      },
      extractArchive: (_archive, targetDir) => {
        const inner = path.join(targetDir, 'firefly-ai-engine-windows-x64')
        fs.mkdirSync(path.join(inner, 'build', 'extraResources', 'bin', 'fastfetch'), {
          recursive: true
        })
        fs.mkdirSync(path.join(inner, 'build', 'extraResources', 'bin', 'llama-model-download'), {
          recursive: true
        })
        fs.mkdirSync(path.join(inner, 'model'), { recursive: true })
        fs.writeFileSync(path.join(inner, 'firefly-ai-engine.exe'), 'eng-exe')
        fs.writeFileSync(
          path.join(inner, 'build', 'extraResources', 'bin', 'fastfetch', 'fastfetch.exe'),
          'ff-exe'
        )
        fs.writeFileSync(
          path.join(
            inner,
            'build',
            'extraResources',
            'bin',
            'llama-model-download',
            'llama-model-download.exe'
          ),
          'lmd-exe'
        )
        fs.writeFileSync(path.join(inner, 'model', 'model_zh.json'), '{"models":[]}')
      }
    })
    const e2eEnv: HotEngineEnvelope = {
      schemaVersion: 1,
      domain: HOT_ENGINE_DOMAIN,
      engineId: 'firefly-ai-engine',
      seq: 1,
      issuedAt: new Date().toISOString(),
      signature: 'sig',
      payload: {
        engineId: 'firefly-ai-engine',
        version: '1.0.10',
        minDesktopVersion: '4.0.0',
        revokedVersions: [],
        platforms: {
          [platformKey]: {
            name: 'firefly-ai-engine-windows-x64.zip',
            sha256: archiveSha,
            size: archiveBytes.length,
            uncompressedSize: 1024
          }
        }
      }
    }
    const prepared = await e2eSvc.defaultPrepareSlot('firefly-ai-engine', e2eEnv)
    expect(fs.existsSync(path.join(prepared.slotDir, 'firefly-ai-engine.exe'))).toBe(true)
    expect(fs.existsSync(path.join(prepared.slotDir, 'firefly-ai-engine-windows-x64'))).toBe(false)
  })

  it('reconcileActiveSlotsOnStartup: 桌面升版后内置引擎版本不低于历史热更槽位时立即切回内置引擎', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-upgrade-startup-reconcile-'))
    try {
      const bundledDir = path.join(root, 'bundled')
      const bundledExe = path.join(bundledDir, 'bin', 'firefly-ai-engine', 'firefly-ai-engine.exe')
      fs.mkdirSync(path.dirname(bundledExe), { recursive: true })
      fs.writeFileSync(bundledExe, 'bundled-v1.0.16')

      const idPath = path.join(bundledDir, 'configs', 'build-identity.json')
      fs.mkdirSync(path.dirname(idPath), { recursive: true })
      fs.writeFileSync(
        idPath,
        JSON.stringify({
          schemaVersion: 2,
          version: '4.3.0',
          bundledEngines: {
            'firefly-omni': '0.1.20',
            'firefly-ai-engine': '1.0.16'
          }
        })
      )

      const slotsRoot = path.join(root, 'slots')
      const oldSlotDir = path.join(slotsRoot, 'firefly-ai-engine', 'v1.0.13-5d9fecda')
      fs.mkdirSync(oldSlotDir, { recursive: true })
      fs.writeFileSync(path.join(oldSlotDir, 'firefly-ai-engine.exe'), 'old-v1.0.13')

      const statePath = path.join(root, 'state.json')
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          schemaVersion: 1,
          desktopAppVersion: '4.2.0',
          engines: {
            'firefly-omni': {
              activeSlot: null,
              previousSlot: null,
              pendingSlot: null,
              lastSeq: 0,
              lastPayloadHash: null,
              consecutiveFailures: 0,
              nextRetryAt: null,
              needsShellUpgrade: false,
              bootFailuresByKey: {},
              dmlFallbackAttemptedKey: null,
              rejectedVersions: [],
              terminalState: 'Dormant'
            },
            'firefly-ai-engine': {
              activeSlot: {
                version: 'v1.0.13',
                sha256: 'a'.repeat(64),
                slotDir: oldSlotDir,
                installedAt: new Date().toISOString()
              },
              previousSlot: null,
              pendingSlot: null,
              lastSeq: 29,
              lastPayloadHash: null,
              consecutiveFailures: 0,
              nextRetryAt: null,
              needsShellUpgrade: true,
              bootFailuresByKey: {},
              dmlFallbackAttemptedKey: null,
              rejectedVersions: [],
              terminalState: 'idle'
            }
          }
        })
      )

      const svc = new EngineHotUpdateService({
        stateFilePath: statePath,
        slotsRootDir: slotsRoot,
        desktopVersion: '4.3.0',
        platform: 'win32',
        bundledResourcesDir: bundledDir,
        buildIdentityPath: idPath,
        resolveBaselineExe: () => bundledExe
      })

      await svc.reconcileActiveSlotsOnStartup()
      expect(svc.getEngineState('firefly-ai-engine').activeSlot).toBeNull()
      expect(svc.getActiveExecutableOverride('firefly-ai-engine')).toBeNull()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
