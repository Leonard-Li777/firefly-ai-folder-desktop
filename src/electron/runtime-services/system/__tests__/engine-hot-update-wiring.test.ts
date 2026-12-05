import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  HOT_ENGINE_DOMAIN,
  canonicalJsonUtf8,
  OMNI_VCRT_CORE_DLLS,
  OMNI_NATIVE_RUNTIME_QUARTET,
  PE_MACHINE_AMD64,
  type HotEngineEnvelope,
  type HotEnginePayload
} from '@firefly/shared'
import {
  EngineHotUpdateService,
  ensureAppLocalVcrt,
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
    fs.rmSync(tmpDir, { recursive: true, force: true })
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
    fs.writeFileSync(
      path.join(bundledRoot, 'build', 'extraResources', 'bin', 'tool.exe'),
      'tool-bytes'
    )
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
    const packedEngExe = path.join(engExeDir, 'firefly-ai-engine.exe')
    fs.writeFileSync(packedEngExe, 'eng-exe')
    fs.writeFileSync(path.join(extraResRoot, 'bin', 'tool.exe'), 'tool')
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
    fs.mkdirSync(path.join(idleSlotDir, 'bin'), { recursive: true })
    fs.mkdirSync(path.join(idleSlotDir, 'model'), { recursive: true })
    fs.writeFileSync(path.join(idleSlotDir, 'firefly-ai-engine.exe'), 'eng-exe')
    fs.writeFileSync(path.join(idleSlotDir, 'bin', 'tool.exe'), 'tool')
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
    fs.mkdirSync(dlDir, { recursive: true })
    fs.writeFileSync(path.join(slotDir, 'firefly-ai-engine.exe'), 'eng-exe')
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

    const res = await (svc as any).ensureSlotCompanionsReady(
      'firefly-ai-engine',
      slotDir,
      bundledEngDir,
      'win32'
    )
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

    // 二级目录布局：slotDir/bin/firefly-ai-engine.exe + slotDir/bin/llama-model-download（带旧版 14.29 CRT）
    const slotDir = path.join(tmpDir, 'eng-slot-nested-bin')
    const dlDir = path.join(slotDir, 'bin', 'llama-model-download')
    fs.mkdirSync(dlDir, { recursive: true })
    fs.mkdirSync(path.join(slotDir, 'bin', 'model'), { recursive: true })
    fs.writeFileSync(path.join(slotDir, 'bin', 'firefly-ai-engine.exe'), 'eng-exe')
    fs.writeFileSync(path.join(slotDir, 'bin', 'model', 'model_zh.json'), '{"models":[]}')
    fs.writeFileSync(path.join(dlDir, 'llama-model-download.exe'), 'lmd-exe')
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      fs.writeFileSync(path.join(dlDir, dll), vcrtOld)
    }

    // 1) 只读门禁必须识别旧版 14.29 CRT 并拒绝放行
    expect((await verifyEngineDownloaderVcrtInSlot(slotDir, 'win32')).ok).toBe(false)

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
    expect((await verifyEngineDownloaderVcrtInSlot(slotDir, 'win32')).ok).toBe(true)
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      expect(fs.readFileSync(path.join(dlDir, dll)).toString('utf8')).toContain('FALLBACK-1444')
    }
  })
})
