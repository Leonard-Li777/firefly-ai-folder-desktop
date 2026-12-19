import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import {
  AvEnhanceSetupService,
  DEFAULT_WEMM_LATEST_FALLBACK_URL,
  DEFAULT_WEMM_LATEST_URL,
  WemmModelsLockManager,
  WEMM_MODEL_DOWNLOAD_BLOCK_SIZE,
  buildGithubReleaseRuntimeFallbackUrl,
  defaultFetchJsonSafe,
  isPrivateOrLoopbackHost,
  selectRuntimeBackend,
  validateHttpsUrlNoSsrf,
  validateModelDownloadUrl,
  validateModelsDir,
  type AvEnhanceDaoModuleId,
  type AvEnhanceSetupDaoAdapter,
  type AvEnhanceSetupEngineAdapter,
  type LatestServersManifest,
  type WeMMModelsLockFile,
  type WeMMModelManifestFileEntry,
  type WemmEngineProfileSnapshot
} from '../av-enhance-setup-service'
import type { ModuleInstallState } from '../../database/dao/modular-resource-dao'

function sha256Of(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function createFakeDao(): AvEnhanceSetupDaoAdapter & {
  states: Map<AvEnhanceDaoModuleId, ModuleInstallState>
  pendingDeletes: Map<AvEnhanceDaoModuleId, string[]>
  writeHistory: Array<{ id: AvEnhanceDaoModuleId; state: ModuleInstallState }>
} {
  const states = new Map<AvEnhanceDaoModuleId, ModuleInstallState>()
  const pendingDeletes = new Map<AvEnhanceDaoModuleId, string[]>()
  const writeHistory: Array<{ id: AvEnhanceDaoModuleId; state: ModuleInstallState }> = []
  return {
    states,
    pendingDeletes,
    writeHistory,
    getInstallStateSync: id => states.get(id) ?? 'not_installed',
    updateInstallStateSync: (id, state) => {
      // 模拟 SQLite CHECK 约束：严禁向 builtin_modules.install_state 写入非法 'pending_delete'
      if ((state as string) === 'pending_delete') {
        throw new Error('SQLITE_CONSTRAINT_CHECK: builtin_modules.install_state')
      }
      states.set(id, state)
      writeHistory.push({ id, state })
    },
    activateExclusiveModuleSync: id => {
      states.set(id, 'active')
      writeHistory.push({ id, state: 'active' })
    },
    hasPendingDeleteSync: id => (pendingDeletes.get(id)?.length ?? 0) > 0,
    markPendingDeleteSync: (id, targetPath) => {
      const list = pendingDeletes.get(id) ?? []
      if (!list.includes(targetPath)) list.push(targetPath)
      pendingDeletes.set(id, list)
    },
    clearPendingDeleteSync: id => {
      pendingDeletes.delete(id)
    },
    getPendingDeletePathsSync: id => [...(pendingDeletes.get(id) ?? [])]
  }
}

function makeFixtureRelease(files: Record<string, Buffer>) {
  const roleOf = (name: string): WeMMModelManifestFileEntry['role'] =>
    name.includes('mmproj') ? 'mmproj' : name.includes('audio') ? 'audio' : 'language'
  const lockEntries: WeMMModelManifestFileEntry[] = Object.entries(files).map(([name, buf]) => ({
    role: roleOf(name),
    name,
    size: buf.length,
    sha256: sha256Of(buf)
  }))
  const modelsLock: WeMMModelsLockFile = {
    schemaVersion: 1,
    models: {
      av_embed: {
        hf: { repo: 'firefly/wemm-omni-0.9b', revision: 'rev-embed-1' },
        modelscope: { repo: 'firefly/wemm-omni-0.9b', revision: 'rev-embed-1' },
        files: lockEntries
      },
      av_video: {
        hf: { repo: 'firefly/wemm-video-2b', revision: 'rev-video-1' },
        modelscope: { repo: 'firefly/wemm-video-2b', revision: 'rev-video-1' },
        files: lockEntries
      }
    }
  }
  const modelsLockRaw = JSON.stringify(modelsLock)
  const modelsLockSha = sha256Of(modelsLockRaw)
  const runtimeZipBuf = Buffer.from('fake-runtime-zip-payload')
  const runtimeZipSha = sha256Of(runtimeZipBuf)
  const serverEntries = {
    'win32-x64-vulkan': {
      name: 'wemm-win-x64-vulkan.zip',
      serverApi: 1,
      url: 'https://download.iocn.cn/wemm-servers/1.0.0/wemm-win-x64-vulkan.zip',
      sha256: runtimeZipSha,
      size: runtimeZipBuf.length,
      unpackedSize: 1024 * 1024
    },
    'win32-x64-cuda': {
      name: 'wemm-win-x64-cuda.zip',
      serverApi: 1,
      url: 'https://download.iocn.cn/wemm-servers/1.0.0/wemm-win-x64-cuda.zip',
      sha256: runtimeZipSha,
      size: runtimeZipBuf.length,
      unpackedSize: 2 * 1024 * 1024,
      minDriver: '528.33',
      computeCapability: { min: '7.5', max: '9.0' }
    }
  }
  const latest: LatestServersManifest = {
    schemaVersion: 1,
    version: '1.0.0',
    minEngineVersion: '1.0.0',
    updatedAt: '2026-12-16T00:00:00Z',
    modelsLock: {
      url: `https://download.iocn.cn/wemm-servers/wemm-models.${modelsLockSha.slice(0, 8)}.lock.json`,
      sha256: modelsLockSha
    },
    servers: {
      'wemm-embed-server': serverEntries,
      'wemm-video-server': serverEntries
    }
  }
  return { latest, modelsLock, modelsLockRaw, runtimeZipBuf, runtimeZipSha }
}

describe('AvEnhanceSetupService & WemmModelsLockManager (Ticket 05)', () => {
  let tmpRoot: string
  let userDataDir: string
  let modelsDir: string

  beforeEach(async () => {
    tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wemm-setup-test-'))
    userDataDir = path.join(tmpRoot, 'userdata')
    modelsDir = path.join(tmpRoot, 'models')
    await fs.promises.mkdir(userDataDir, { recursive: true })
    await fs.promises.mkdir(modelsDir, { recursive: true })
  })

  afterEach(async () => {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true })
  })

  it('WemmModelsLockManager: 互斥抢占、活进程超 60s 不回收、ACCESS_DENIED 保守不回收、死进程 rename-epoch 回收', async () => {
    const fakeNow = 1_000_000
    const lockPath = path.join(userDataDir, 'run', 'wemm-models.lock')
    const mgrA = new WemmModelsLockManager({
      lockPath,
      now: () => fakeNow,
      pid: 1111,
      probeProcess: () => 'alive'
    })
    const handleA = await mgrA.acquire('download')
    expect(handleA).not.toBeNull()

    // 同一时间活进程持有锁 -> 抢占失败
    const mgrBAlive = new WemmModelsLockManager({
      lockPath,
      now: () => fakeNow + 120_000,
      pid: 2222,
      probeProcess: () => 'alive'
    })
    expect(await mgrBAlive.acquire('download')).toBeNull()

    // ACCESS_DENIED -> 保守视为存活不回收
    const mgrBDenied = new WemmModelsLockManager({
      lockPath,
      now: () => fakeNow + 120_000,
      pid: 2222,
      probeProcess: () => 'access_denied'
    })
    expect(await mgrBDenied.acquire('download')).toBeNull()

    // 进程已死但未满 60s -> 不提前回收
    const mgrBDeadEarly = new WemmModelsLockManager({
      lockPath,
      now: () => fakeNow + 30_000,
      pid: 2222,
      probeProcess: () => 'dead'
    })
    expect(await mgrBDeadEarly.acquire('download')).toBeNull()

    // 进程已死且超 60s -> rename-epoch 原子回收成功
    const mgrBDeadStale = new WemmModelsLockManager({
      lockPath,
      now: () => fakeNow + 65_000,
      pid: 2222,
      probeProcess: () => 'dead'
    })
    const handleB = await mgrBDeadStale.acquire('download')
    expect(handleB).not.toBeNull()
    expect(await mgrA.verifyOwnership(handleA!)).toBe(false)
    expect(await mgrBDeadStale.verifyOwnership(handleB!)).toBe(true)

    await mgrBDeadStale.release(handleB!)
  })

  it('硬件选型遵循 latest.json 字段：仅匹配 minDriver 与 computeCapability 范围才选 CUDA，否则回退 Vulkan', () => {
    const { latest } = makeFixtureRelease({ 'language-Q6_K.gguf': Buffer.from('a') })
    const entries = latest.servers['wemm-embed-server']!
    const pickOk = selectRuntimeBackend(entries, {
      nvidiaDriverVersion: '551.23',
      cudaComputeCapability: '8.6'
    })
    expect(pickOk?.backend).toBe('cuda')

    const pickLowDriver = selectRuntimeBackend(entries, {
      nvidiaDriverVersion: '512.00',
      cudaComputeCapability: '8.6'
    })
    expect(pickLowDriver?.backend).toBe('vulkan')

    const pickHighCc = selectRuntimeBackend(entries, {
      nvidiaDriverVersion: '560.00',
      cudaComputeCapability: '12.0'
    })
    expect(pickHighCc?.backend).toBe('vulkan')
  })

  it('URL 安全白名单与 models_dir 合法性校验', async () => {
    expect(validateModelDownloadUrl('https://huggingface.co/a/b')).toBe(true)
    expect(validateModelDownloadUrl('https://modelscope.cn/a/b')).toBe(true)
    expect(validateModelDownloadUrl('http://huggingface.co/a/b')).toBe(false)
    expect(validateModelDownloadUrl('https://evil.example.com/a/b')).toBe(false)
    expect(await validateModelsDir(modelsDir)).toBe(true)
    expect(await validateModelsDir(path.parse(modelsDir).root)).toBe(false)
  })

  it('端到端安装：Stage 0→0.5→1→2 传 blockSize=32MiB、写边车与 WeMMModelManifestV1、WAL 原子提交、单飞幂等', async () => {
    const files = {
      'language-Q6_K.gguf': Buffer.from('lang-q6k-bytes'),
      'mmproj.gguf': Buffer.from('mmproj-bytes'),
      'audio.gguf': Buffer.from('audio-bytes')
    }
    const { latest, modelsLockRaw, runtimeZipBuf } = makeFixtureRelease(files)
    const dao = createFakeDao()
    const observedBlockSizes: number[] = []

    const engine: AvEnhanceSetupEngineAdapter = {
      isBinaryAvailable: () => true,
      ensureManagedTokenHost: vi.fn(async () => ({ ok: true as const })),
      fetchWemmProfile: vi.fn(async () => ({
        ok: true,
        status: 200,
        data: {
          modelsDir,
          engineVersion: '1.2.0'
        } as WemmEngineProfileSnapshot
      })),
      deleteWeMMModels: vi.fn(async () => ({ ok: true, status: 200 }))
    }

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao,
      engine,
      fetchJson: async url => {
        if (url.endsWith('latest.json')) {
          return { ok: true, status: 200, data: latest as any, rawText: JSON.stringify(latest) }
        }
        return {
          ok: true,
          status: 200,
          data: JSON.parse(modelsLockRaw),
          rawText: modelsLockRaw
        }
      },
      downloadChunked: async opts => {
        if (opts.blockSize) observedBlockSizes.push(opts.blockSize)
        await fs.promises.mkdir(path.dirname(opts.destPath), { recursive: true })
        const matchedName = Object.keys(files).find(k => opts.destPath.endsWith(k))
        const payload = matchedName ? files[matchedName as keyof typeof files] : runtimeZipBuf
        await fs.promises.writeFile(opts.destPath, payload)
        opts.onProgress?.({
          receivedBytes: payload.length,
          totalBytes: payload.length,
          percent: 100
        })
        return {
          success: true,
          localPath: opts.destPath,
          downloadedBytes: payload.length,
          actualSha256: sha256Of(payload)
        }
      },
      extractArchive: async (_zipPath, destDir) => {
        await fs.promises.mkdir(destDir, { recursive: true })
        await fs.promises.writeFile(path.join(destDir, 'llama-server.exe'), 'bin')
      },
      checkDiskSpaceFn: () => ({
        sufficient: true,
        availableBytes: 50 * 1024 ** 3,
        requiredBytes: 1
      })
    })

    // 并发单飞调用：两次 install('av_embed') 应复用同一个 Promise
    const [r1, r2] = await Promise.all([svc.install('av_embed'), svc.install('av_embed')])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    // Stage 2 必须传递 32 MiB 块大小
    expect(observedBlockSizes.length).toBeGreaterThanOrEqual(3)
    expect(observedBlockSizes.every(b => b === WEMM_MODEL_DOWNLOAD_BLOCK_SIZE)).toBe(true)

    // 校验最终目录包含三文件与 WeMMModelManifestV1
    const finalDir = path.join(modelsDir, '_wemm', 'av_embed')
    const manifestRaw = await fs.promises.readFile(path.join(finalDir, 'manifest.json'), 'utf8')
    const manifest = JSON.parse(manifestRaw)
    expect(manifest.schemaVersion).toBe(1)
    expect(manifest.moduleId).toBe('av_embed')
    expect(manifest.files.map((f: any) => f.name)).toEqual([
      'language-Q6_K.gguf',
      'mmproj.gguf',
      'audio.gguf'
    ])
    expect(dao.states.get('wemm-stage2-omni-0.9b')).toBe('active')
    svc.dispose()
  })

  it('HTTP 407 代理认证失败时立即快败（不重切第二源），且目标目录零脏文件', async () => {
    const files = {
      'language-Q6_K.gguf': Buffer.from('lang-q6k'),
      'mmproj.gguf': Buffer.from('mmproj'),
      'audio.gguf': Buffer.from('audio')
    }
    const { latest, modelsLockRaw, runtimeZipBuf } = makeFixtureRelease(files)
    const dao = createFakeDao()
    let modelDownloadAttempts = 0

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: {
            modelsDir,
            engineVersion: '1.2.0'
          }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      },
      fetchJson: async url => {
        if (url.endsWith('latest.json')) {
          return { ok: true, status: 200, data: latest as any, rawText: JSON.stringify(latest) }
        }
        return { ok: true, status: 200, data: JSON.parse(modelsLockRaw), rawText: modelsLockRaw }
      },
      downloadChunked: async opts => {
        if (opts.destPath.endsWith('.zip')) {
          await fs.promises.mkdir(path.dirname(opts.destPath), { recursive: true })
          await fs.promises.writeFile(opts.destPath, runtimeZipBuf)
          return {
            success: true,
            localPath: opts.destPath,
            downloadedBytes: runtimeZipBuf.length,
            actualSha256: sha256Of(runtimeZipBuf)
          }
        }
        modelDownloadAttempts += 1
        return {
          success: false,
          errorCode: 'HTTP_407',
          errorMessage: '407 Proxy Authentication Required'
        }
      },
      extractArchive: async (_zipPath, destDir) => {
        await fs.promises.mkdir(destDir, { recursive: true })
      },
      checkDiskSpaceFn: () => ({
        sufficient: true,
        availableBytes: 50 * 1024 ** 3,
        requiredBytes: 1
      })
    })

    const res = await svc.install('av_embed')
    expect(res.ok).toBe(false)
    expect(res.errorCode).toBe('ERR_PROXY_AUTH_REQUIRED')
    expect(modelDownloadAttempts).toBe(1)
    expect(fs.existsSync(path.join(modelsDir, '_wemm', 'av_embed'))).toBe(false)
    svc.dispose()
  })

  it('卸载 Tombstone：Windows 文件占用时写 builtin_modules=not_installed + resource_downloads=pending_delete，零 CHECK 违规，后续安装被闸门拒绝', async () => {
    const dao = createFakeDao()
    dao.states.set('wemm-stage2-omni-0.9b', 'active')
    const runtimeDir = path.join(userDataDir, 'wemm-runtimes', 'wemm-embed-server')
    await fs.promises.mkdir(runtimeDir, { recursive: true })
    await fs.promises.writeFile(path.join(runtimeDir, 'wemm-embed-server.exe'), 'locked-dll')

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: {
            modelsDir,
            engineVersion: '1.2.0',
            focusState: 'free'
          }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      },
      removeDirFn: async () => false
    })

    const res = await svc.uninstall('av_embed')
    expect(res.ok).toBe(true)
    expect(res.state.hasPendingDelete).toBe(true)
    expect(dao.states.get('wemm-stage2-omni-0.9b')).toBe('not_installed')
    expect(dao.hasPendingDeleteSync('wemm-stage2-omni-0.9b')).toBe(true)

    const installBlocked = await svc.install('av_embed')
    expect(installBlocked.ok).toBe(false)
    expect(installBlocked.errorCode).toBe('ERR_PENDING_DELETE_LOCKED')
    svc.dispose()
  })

  it('powerMonitor resume 唤醒失锁保护：若锁被外部回收则立即中止在途下载', async () => {
    let resumeCb: (() => void) | null = null
    const files = {
      'language-Q6_K.gguf': Buffer.from('lang-q6k'),
      'mmproj.gguf': Buffer.from('mmproj'),
      'audio.gguf': Buffer.from('audio')
    }
    const { latest, modelsLockRaw, runtimeZipBuf } = makeFixtureRelease(files)
    const dao = createFakeDao()
    const lockPath = path.join(userDataDir, 'run', 'wemm-models.lock')

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao,
      subscribePowerResume: cb => {
        resumeCb = cb
        return () => {
          resumeCb = null
        }
      },
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: {
            modelsDir,
            engineVersion: '1.2.0'
          }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      },
      fetchJson: async url => {
        if (url.endsWith('latest.json')) {
          return { ok: true, status: 200, data: latest as any, rawText: JSON.stringify(latest) }
        }
        return { ok: true, status: 200, data: JSON.parse(modelsLockRaw), rawText: modelsLockRaw }
      },
      downloadChunked: async opts => {
        if (opts.destPath.endsWith('.zip')) {
          await fs.promises.mkdir(path.dirname(opts.destPath), { recursive: true })
          await fs.promises.writeFile(opts.destPath, runtimeZipBuf)
          return {
            success: true,
            localPath: opts.destPath,
            downloadedBytes: runtimeZipBuf.length,
            actualSha256: sha256Of(runtimeZipBuf)
          }
        }
        await fs.promises.writeFile(
          lockPath,
          JSON.stringify({
            pid: 99999,
            processStartTime: 1,
            executableName: 'other.exe',
            purpose: 'download',
            heartbeatAt: Date.now(),
            epoch: 'other-epoch'
          }),
          'utf8'
        )
        resumeCb?.()
        await new Promise(resolve => setTimeout(resolve, 30))
        if (opts.signal?.aborted) {
          return { success: false, errorCode: 'ABORTED', errorMessage: 'ERR_LOCK_LOST' }
        }
        return { success: false, errorCode: 'UNEXPECTED' }
      },
      extractArchive: async (_zipPath, destDir) => {
        await fs.promises.mkdir(destDir, { recursive: true })
      },
      checkDiskSpaceFn: () => ({
        sufficient: true,
        availableBytes: 50 * 1024 ** 3,
        requiredBytes: 1
      })
    })

    const res = await svc.install('av_embed')
    expect(res.ok).toBe(false)
    expect(res.errorCode).toBe('ERR_LOCK_LOST')
    svc.dispose()
  })

  it('defaultFetchJsonSafe: 拦截 HTTP 降级、私网 SSRF、>5 跳重定向以及 HTTP 407 立即快败', async () => {
    expect(isPrivateOrLoopbackHost('127.0.0.1')).toBe(true)
    expect(isPrivateOrLoopbackHost('localhost')).toBe(true)
    expect(isPrivateOrLoopbackHost('10.0.0.5')).toBe(true)
    expect(isPrivateOrLoopbackHost('172.16.0.1')).toBe(true)
    expect(isPrivateOrLoopbackHost('192.168.1.1')).toBe(true)
    expect(isPrivateOrLoopbackHost('169.254.169.254')).toBe(true)
    expect(isPrivateOrLoopbackHost('0.0.0.0')).toBe(true)
    expect(isPrivateOrLoopbackHost('[::1]')).toBe(true)
    expect(isPrivateOrLoopbackHost('[fe80::1]')).toBe(true)
    expect(isPrivateOrLoopbackHost('[fc00::1]')).toBe(true)
    expect(isPrivateOrLoopbackHost('download.iocn.cn')).toBe(false)

    expect(validateHttpsUrlNoSsrf('http://download.iocn.cn/a.json').ok).toBe(false)
    expect(validateHttpsUrlNoSsrf('https://127.0.0.1/a.json').ok).toBe(false)
    expect(validateHttpsUrlNoSsrf('https://download.iocn.cn/a.json').ok).toBe(true)

    // 1) 重定向到 HTTP 降级 -> 立即拦截
    const fetchDowngrade = vi.fn(async () => ({
      status: 302,
      ok: false,
      headers: new Headers({ location: 'http://download.iocn.cn/downgraded.json' }),
      text: async () => ''
    })) as unknown as typeof fetch
    const r1 = await defaultFetchJsonSafe(
      'https://download.iocn.cn/latest.json',
      undefined,
      fetchDowngrade
    )
    expect(r1.ok).toBe(false)
    expect(fetchDowngrade).toHaveBeenCalledTimes(1)

    // 2) 重定向到私网 SSRF -> 立即拦截
    const fetchSsrf = vi.fn(async () => ({
      status: 302,
      ok: false,
      headers: new Headers({ location: 'https://169.254.169.254/latest/meta-data' }),
      text: async () => ''
    })) as unknown as typeof fetch
    const r2 = await defaultFetchJsonSafe(
      'https://download.iocn.cn/latest.json',
      undefined,
      fetchSsrf
    )
    expect(r2.ok).toBe(false)
    expect(fetchSsrf).toHaveBeenCalledTimes(1)

    // 3) 超过 WEMM_MAX_REDIRECTS (5) 跳 -> 快败
    let hop = 0
    const fetchTooMany = vi.fn(async () => {
      hop++
      return {
        status: 302,
        ok: false,
        headers: new Headers({ location: `https://download.iocn.cn/hop-${hop}.json` }),
        text: async () => ''
      }
    }) as unknown as typeof fetch
    const r3 = await defaultFetchJsonSafe(
      'https://download.iocn.cn/latest.json',
      undefined,
      fetchTooMany
    )
    expect(r3.ok).toBe(false)
    expect(fetchTooMany).toHaveBeenCalledTimes(6)

    // 4) HTTP 407 -> 立即快败返回 status: 407
    const fetch407 = vi.fn(async () => ({
      status: 407,
      ok: false,
      headers: new Headers(),
      text: async () => 'Proxy Auth Required'
    })) as unknown as typeof fetch
    const r4 = await defaultFetchJsonSafe(
      'https://download.iocn.cn/latest.json',
      undefined,
      fetch407
    )
    expect(r4).toEqual({ ok: false, status: 407 })
    expect(fetch407).toHaveBeenCalledTimes(1)
  })

  it('WemmModelsLockManager.renewHeartbeat: 休眠超 60s 自动标记 lost 并拒绝覆盖磁盘锁', async () => {
    let fakeNow = 2_000_000
    const lockPath = path.join(userDataDir, 'run', 'wemm-models.lock')
    const mgr = new WemmModelsLockManager({
      lockPath,
      now: () => fakeNow,
      pid: 3333,
      probeProcess: () => 'alive'
    })
    const handle = await mgr.acquire('download')
    expect(handle).not.toBeNull()

    // 正常 10s 续约成功
    fakeNow += 10_000
    expect(await mgr.renewHeartbeat(handle!)).toBe(true)
    expect(handle!.lost).toBe(false)

    // 模拟系统休眠 65s 后唤醒：必须立即失锁且不覆盖磁盘文件
    const beforeRaw = await fs.promises.readFile(lockPath, 'utf8')
    fakeNow += 65_000
    expect(await mgr.renewHeartbeat(handle!)).toBe(false)
    expect(handle!.lost).toBe(true)
    const afterRaw = await fs.promises.readFile(lockPath, 'utf8')
    expect(afterRaw).toBe(beforeRaw)
  })

  it('uninstall 并发单飞互斥与持锁校验，以及 getSetupState 空闲态实时回读 DAO', async () => {
    const dao = createFakeDao()
    dao.states.set('wemm-stage2-omni-0.9b', 'not_installed')

    let releaseDelete: (() => void) | null = null
    const deleteGate = new Promise<void>(resolve => {
      releaseDelete = resolve
    })

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: { modelsDir, engineVersion: '1.2.0', focusState: 'free' }
        }),
        deleteWeMMModels: async () => {
          await deleteGate
          return { ok: true, status: 200 }
        }
      }
    })

    // 1) 空闲态外部更新 DAO 后，getSetupState 必须实时回读最新状态
    expect(svc.getSetupState('av_embed').installState).toBe('not_installed')
    dao.states.set('wemm-stage2-omni-0.9b', 'active')
    dao.markPendingDeleteSync('wemm-stage2-omni-0.9b', '/tmp/stale-runtime')
    const synced = svc.getSetupState('av_embed')
    expect(synced.installState).toBe('active')
    expect(synced.hasPendingDelete).toBe(true)
    dao.clearPendingDeleteSync('wemm-stage2-omni-0.9b')

    // 2) 并发 uninstall 单飞互斥：第二次调用立即返回 ERR_UNINSTALL_BUSY
    const firstUninstall = svc.uninstall('av_embed')
    const secondUninstall = await svc.uninstall('av_embed')
    expect(secondUninstall.ok).toBe(false)
    expect(secondUninstall.errorCode).toBe('ERR_UNINSTALL_BUSY')

    releaseDelete?.()
    const firstRes = await firstUninstall
    expect(firstRes.ok).toBe(true)

    // 3) 锁被外部活进程持有时，uninstall 必须返回 ERR_LOCK_HELD 且不执行删除
    const lockPath = path.join(userDataDir, 'run', 'wemm-models.lock')
    const externalMgr = new WemmModelsLockManager({
      lockPath,
      pid: process.pid,
      probeProcess: () => 'alive'
    })
    const externalHandle = await externalMgr.acquire('download')
    expect(externalHandle).not.toBeNull()

    const blockedByLock = await svc.uninstall('av_embed')
    expect(blockedByLock.ok).toBe(false)
    expect(blockedByLock.errorCode).toBe('ERR_LOCK_HELD')

    await externalMgr.release(externalHandle!)
    svc.dispose()
  })

  it('downloadChunked 抛网络异常时自动切换备用源成功，抛 407 异常时立即快败不切源', async () => {
    const files = {
      'language-Q6_K.gguf': Buffer.from('lang-q6k-fallback'),
      'mmproj.gguf': Buffer.from('mmproj-fallback'),
      'audio.gguf': Buffer.from('audio-fallback')
    }
    const { latest, modelsLockRaw, runtimeZipBuf } = makeFixtureRelease(files)

    // 1) 首选源（modelscope）抛出网络超时异常 -> 自动切换备用源（hf-mirror）成功
    const dao1 = createFakeDao()
    const attemptedModelUrls: string[] = []
    const svc1 = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      appRegion: 'cn',
      dao: dao1,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: { modelsDir, engineVersion: '1.2.0', focusState: 'free' }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      },
      fetchJson: async url => {
        if (url.endsWith('latest.json')) {
          return { ok: true, status: 200, data: latest as any, rawText: JSON.stringify(latest) }
        }
        return {
          ok: true,
          status: 200,
          data: JSON.parse(modelsLockRaw),
          rawText: modelsLockRaw
        }
      },
      downloadChunked: async opts => {
        const targetUrl = opts.urls[0]
        if (opts.taskId.startsWith('wemm-runtime-')) {
          await fs.promises.mkdir(path.dirname(opts.destPath), { recursive: true })
          await fs.promises.writeFile(opts.destPath, runtimeZipBuf)
          return {
            success: true,
            filePath: opts.destPath,
            bytesDownloaded: runtimeZipBuf.length,
            sha256: opts.expectedSha256 || ''
          }
        }
        attemptedModelUrls.push(targetUrl)
        if (targetUrl.includes('modelscope.cn')) {
          throw new Error('ECONNRESET: socket hang up')
        }
        const fileName = path.basename(opts.destPath) as keyof typeof files
        const buf = files[fileName]
        await fs.promises.mkdir(path.dirname(opts.destPath), { recursive: true })
        await fs.promises.writeFile(opts.destPath, buf)
        return {
          success: true,
          filePath: opts.destPath,
          bytesDownloaded: buf.length,
          sha256: sha256Of(buf)
        }
      },
      extractArchive: async (_zip, destDir) => {
        await fs.promises.mkdir(destDir, { recursive: true })
      },
      checkDiskSpaceFn: () => ({
        sufficient: true,
        availableBytes: 50 * 1024 ** 3,
        requiredBytes: 1024
      })
    })

    const res1 = await svc1.install('av_embed')
    expect(res1.ok).toBe(true)
    expect(dao1.states.get('wemm-stage2-omni-0.9b')).toBe('active')
    expect(attemptedModelUrls.some(u => u.includes('modelscope.cn'))).toBe(true)
    expect(attemptedModelUrls.some(u => u.includes('hf-mirror.com'))).toBe(true)
    svc1.dispose()

    // 2) 首选源抛出 HTTP 407 代理鉴权异常 -> 立即快败 ERR_PROXY_AUTH_REQUIRED，绝不切换备用源
    const dao2 = createFakeDao()
    const attempted407Urls: string[] = []
    const svc2 = new AvEnhanceSetupService({
      userDataPath: path.join(tmpRoot, 'userdata-407'),
      appRegion: 'cn',
      dao: dao2,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: { modelsDir, engineVersion: '1.2.0', focusState: 'free' }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      },
      fetchJson: async url => {
        if (url.endsWith('latest.json')) {
          return { ok: true, status: 200, data: latest as any, rawText: JSON.stringify(latest) }
        }
        return {
          ok: true,
          status: 200,
          data: JSON.parse(modelsLockRaw),
          rawText: modelsLockRaw
        }
      },
      downloadChunked: async opts => {
        if (opts.taskId.startsWith('wemm-runtime-')) {
          await fs.promises.mkdir(path.dirname(opts.destPath), { recursive: true })
          await fs.promises.writeFile(opts.destPath, runtimeZipBuf)
          return {
            success: true,
            filePath: opts.destPath,
            bytesDownloaded: runtimeZipBuf.length,
            sha256: opts.expectedSha256 || ''
          }
        }
        attempted407Urls.push(opts.urls[0])
        const err407: any = new Error('HTTP_407_PROXY_AUTH_REQUIRED')
        err407.errorCode = 'HTTP_407'
        throw err407
      },
      extractArchive: async (_zip, destDir) => {
        await fs.promises.mkdir(destDir, { recursive: true })
      },
      checkDiskSpaceFn: () => ({
        sufficient: true,
        availableBytes: 50 * 1024 ** 3,
        requiredBytes: 1024
      })
    })

    const res2 = await svc2.install('av_embed')
    expect(res2.ok).toBe(false)
    expect(res2.errorCode).toBe('ERR_PROXY_AUTH_REQUIRED')
    expect(attempted407Urls).toHaveLength(1)
    expect(attempted407Urls[0]).toContain('modelscope.cn')
    svc2.dispose()
  })

  it('reconcileOnStartup: 跳过在途任务、清理崩溃残留 downloading 并清扫可删的 pending_delete', async () => {
    const dao = createFakeDao()
    const stalePendingDir = path.join(tmpRoot, 'stale-runtime-dir')
    await fs.promises.mkdir(stalePendingDir, { recursive: true })

    // av_embed 处于在途任务（应被跳过），av_video 残留 downloading + pending_delete（应被清扫复位）
    dao.states.set('wemm-stage2-omni-0.9b', 'downloading')
    dao.states.set('wemm-stage3-video-2b', 'downloading')
    dao.markPendingDeleteSync('wemm-stage3-video-2b', stalePendingDir)

    let releaseInFlight: (() => void) | null = null
    const inFlightGate = new Promise<void>(resolve => {
      releaseInFlight = resolve
    })

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async opts => {
          if (opts.explicit) {
            await inFlightGate
            return { ok: false, code: 'start_failed' }
          }
          return { ok: true }
        },
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: {
            modelsDir,
            engineVersion: '1.2.0',
            embedRuntimeReady: false,
            embedModelReady: false,
            videoRuntimeReady: false,
            videoModelReady: false
          }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      },
      removeDirFn: async dirPath => {
        await fs.promises.rm(dirPath, { recursive: true, force: true })
        return true
      }
    })

    // 启动一个在途 av_embed 安装任务
    const inFlightInstall = svc.install('av_embed')
    await svc.reconcileOnStartup()

    // av_embed 在途，未被 reconcile 覆写
    expect(dao.states.get('wemm-stage2-omni-0.9b')).toBe('downloading')
    // av_video 残留 downloading 已复位为 not_installed，且 pending_delete 目录与记录均已清空
    expect(dao.states.get('wemm-stage3-video-2b')).toBe('not_installed')
    expect(dao.hasPendingDeleteSync('wemm-stage3-video-2b')).toBe(false)
    expect(fs.existsSync(stalePendingDir)).toBe(false)
    expect(svc.getSetupState('av_video').hasPendingDelete).toBe(false)

    releaseInFlight?.()
    await inFlightInstall
    svc.dispose()
  })

  it('reconcileOnStartup: 引擎滞后就绪与延迟开库时自动补跑并自愈为 active，且支持单飞去重与 dispose 退订', async () => {
    const dao = createFakeDao()
    dao.states.set('wemm-stage2-omni-0.9b', 'not_installed')
    dao.states.set('wemm-stage3-video-2b', 'downloading')

    let daoReady = false
    let engineOnline = false
    let profileCalls = 0
    let engineReadyCb: (() => void) | null = null
    let unsubscribed = false

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao: {
        ...dao,
        isReadySync: () => daoReady
      },
      subscribeEngineReady: cb => {
        engineReadyCb = cb
        return () => {
          unsubscribed = true
          engineReadyCb = null
        }
      },
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () =>
          engineOnline ? { ok: true } : { ok: false, code: 'engine_offline' },
        fetchWemmProfile: async () => {
          profileCalls++
          return {
            ok: true,
            status: 200,
            data: {
              modelsDir,
              engineVersion: '1.2.0',
              embedRuntimeReady: true,
              embedModelReady: true,
              videoRuntimeReady: true,
              videoModelReady: true
            }
          }
        },
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      }
    })

    // 1. 启动瞬间：库未就绪且引擎未就绪 -> 静默跳过，不标记已对账
    await svc.reconcileOnStartup()
    expect(svc.hasReconciledStartup()).toBe(false)
    expect(profileCalls).toBe(0)

    // 2. 库已开但引擎尚未在线 -> 仍跳过，不标记已对账
    daoReady = true
    await svc.reconcileOnStartup()
    expect(svc.hasReconciledStartup()).toBe(false)
    expect(profileCalls).toBe(0)

    // 3. 引擎上线触发 subscribeEngineReady 回调（并发重入时单飞去重）
    engineOnline = true
    engineReadyCb?.()
    await Promise.all([svc.reconcileOnStartup(), svc.reconcileOnStartup()])

    expect(svc.hasReconciledStartup()).toBe(true)
    expect(profileCalls).toBe(1)
    expect(dao.states.get('wemm-stage2-omni-0.9b')).toBe('active')
    expect(dao.states.get('wemm-stage3-video-2b')).toBe('active')

    svc.dispose()
    expect(unsubscribed).toBe(true)
  })

  it('reconcileOnStartup: 在途失败对账期间触发 engineReady 时不丢唤醒，自动补跑并自愈为 active', async () => {
    const dao = createFakeDao()
    dao.states.set('wemm-stage2-omni-0.9b', 'not_installed')
    dao.states.set('wemm-stage3-video-2b', 'downloading')

    let engineReadyCb: (() => void) | null = null
    let attempt = 0
    let releaseFirstAttempt: (() => void) | null = null
    const firstAttemptGate = new Promise<void>(resolve => {
      releaseFirstAttempt = resolve
    })

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao,
      subscribeEngineReady: cb => {
        engineReadyCb = cb
        return () => {
          engineReadyCb = null
        }
      },
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => {
          attempt++
          if (attempt === 1) {
            await firstAttemptGate
            return { ok: false, code: 'engine_offline' }
          }
          return { ok: true }
        },
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: {
            modelsDir,
            engineVersion: '1.2.0',
            embedRuntimeReady: true,
            embedModelReady: true,
            videoRuntimeReady: true,
            videoModelReady: true
          }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      }
    })

    // 首次对账在途且即将返回失败
    const firstRun = svc.reconcileOnStartup()
    await Promise.resolve()

    // 在途期间引擎上线触发上升沿 -> 登记 reconcilePending，不丢唤醒
    engineReadyCb?.()
    releaseFirstAttempt?.()
    await firstRun
    // 不再手动调用 reconcileOnStartup，等待 finally 自动拉起的补跑自行收敛
    await vi.waitFor(() => {
      expect(svc.hasReconciledStartup()).toBe(true)
    })

    expect(attempt).toBe(2)
    expect(dao.states.get('wemm-stage2-omni-0.9b')).toBe('active')
    expect(dao.states.get('wemm-stage3-video-2b')).toBe('active')
    svc.dispose()
  })

  it('reconcileOnStartup: 失败冷却期内跳过非强制重试，force=true 可穿透冷却', async () => {
    const dao = createFakeDao()
    dao.states.set('wemm-stage2-omni-0.9b', 'not_installed')
    dao.states.set('wemm-stage3-video-2b', 'not_installed')

    let ensureCalls = 0
    let shouldSucceed = false

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => {
          ensureCalls++
          return shouldSucceed ? { ok: true } : { ok: false, code: 'engine_offline' }
        },
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: {
            modelsDir,
            engineVersion: '1.2.0',
            embedRuntimeReady: true,
            embedModelReady: true,
            videoRuntimeReady: false,
            videoModelReady: false
          }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      }
    })

    // 首次失败 -> 进入 5s 冷却期
    await svc.reconcileOnStartup()
    expect(ensureCalls).toBe(1)
    expect(svc.hasReconciledStartup()).toBe(false)

    // 冷却期内非强制重试 -> 直接短路，不重复探活
    shouldSucceed = true
    await svc.reconcileOnStartup()
    expect(ensureCalls).toBe(1)

    // force: true 穿透冷却并自愈
    await svc.reconcileOnStartup({ force: true })
    expect(ensureCalls).toBe(2)
    expect(svc.hasReconciledStartup('av_embed')).toBe(true)
    expect(svc.hasReconciledStartup('av_video')).toBe(true)
    expect(dao.states.get('wemm-stage2-omni-0.9b')).toBe('active')
    svc.dispose()
  })

  it('reconcileOnStartup: 探测抛异常 reject 时同样进入 5s 冷却期，force=true 可穿透恢复', async () => {
    const dao = createFakeDao()
    dao.states.set('wemm-stage2-omni-0.9b', 'not_installed')
    dao.states.set('wemm-stage3-video-2b', 'not_installed')

    let ensureCalls = 0
    let shouldThrow = true

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => {
          ensureCalls++
          if (shouldThrow) {
            throw new Error('ECONNREFUSED')
          }
          return { ok: true }
        },
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: {
            modelsDir,
            engineVersion: '1.2.0',
            embedRuntimeReady: true,
            embedModelReady: true,
            videoRuntimeReady: true,
            videoModelReady: true
          }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      }
    })

    await expect(svc.reconcileOnStartup()).rejects.toThrow('ECONNREFUSED')
    expect(ensureCalls).toBe(1)

    // 冷却期内非强制重试直接短路，不重复抛错
    shouldThrow = false
    await svc.reconcileOnStartup()
    expect(ensureCalls).toBe(1)

    // force: true 穿透冷却并完成自愈
    await svc.reconcileOnStartup({ force: true })
    expect(ensureCalls).toBe(2)
    expect(svc.hasReconciledStartup()).toBe(true)
    expect(dao.states.get('wemm-stage2-omni-0.9b')).toBe('active')
    expect(dao.states.get('wemm-stage3-video-2b')).toBe('active')
    svc.dispose()
  })

  it('dispose: 在途对账被 disposed 守卫截断不写 DAO，且退订回调抛错相互隔离', async () => {
    const dao = createFakeDao()
    dao.states.set('wemm-stage2-omni-0.9b', 'not_installed')
    dao.states.set('wemm-stage3-video-2b', 'not_installed')

    let releaseProfile: (() => void) | null = null
    const profileGate = new Promise<void>(resolve => {
      releaseProfile = resolve
    })
    let powerUnsubCalled = false
    let engineUnsubCalled = false

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao,
      subscribePowerResume: () => () => {
        powerUnsubCalled = true
        throw new Error('power unsub boom')
      },
      subscribeEngineReady: () => () => {
        engineUnsubCalled = true
        throw new Error('engine unsub boom')
      },
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => {
          await profileGate
          return {
            ok: true,
            status: 200,
            data: {
              modelsDir,
              engineVersion: '1.2.0',
              embedRuntimeReady: true,
              embedModelReady: true,
              videoRuntimeReady: true,
              videoModelReady: true
            }
          }
        },
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      }
    })

    const inFlightReconcile = svc.reconcileOnStartup()
    await Promise.resolve()

    // 在途对账尚未返回时调用 dispose：不抛错且两边退订均被执行
    expect(() => svc.dispose()).not.toThrow()
    expect(powerUnsubCalled).toBe(true)
    expect(engineUnsubCalled).toBe(true)

    releaseProfile?.()
    await inFlightReconcile

    // disposed 后不得覆写 DAO 也不得标记已对账
    expect(dao.states.get('wemm-stage2-omni-0.9b')).toBe('not_installed')
    expect(dao.states.get('wemm-stage3-video-2b')).toBe('not_installed')
    expect(svc.hasReconciledStartup()).toBe(false)
  })

  it('runUninstallPipeline: 轮询遇 401 触发 forceTakeover 自愈并重发 requestStopWeMMFocus 后成功卸载', async () => {
    const dao = createFakeDao()
    dao.states.set('wemm-stage2-omni-0.9b', 'active')

    const ensureHostCalls: Array<{ explicit: boolean; forceTakeover?: boolean }> = []
    let stopFocusCalls = 0
    let profileCalls = 0

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao,
      uninstallFreePollIntervalMs: 5,
      uninstallFreeWaitTimeoutMs: 500,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async opts => {
          ensureHostCalls.push(opts)
          return { ok: true }
        },
        requestStopWeMMFocus: async () => {
          stopFocusCalls++
          return true
        },
        fetchWemmProfile: async () => {
          profileCalls++
          if (profileCalls === 1) {
            return { ok: false, status: 401 }
          }
          return {
            ok: true,
            status: 200,
            data: { modelsDir, engineVersion: '1.2.0', focusState: 'free' }
          }
        },
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      }
    })

    const res = await svc.uninstall('av_embed')
    expect(res.ok).toBe(true)
    expect(ensureHostCalls).toEqual([{ explicit: true }, { explicit: true, forceTakeover: true }])
    expect(stopFocusCalls).toBe(2)
    expect(dao.states.get('wemm-stage2-omni-0.9b')).toBe('not_installed')
    svc.dispose()
  })

  it('双源回退: R2 latest.json 404 时自动回退 GitHub Release，且 runtime 下载传入 R2 + GitHub Release 双源 URL', async () => {
    const dao = createFakeDao()
    const files = {
      'language-Q6_K.gguf': Buffer.from('lang-q6k'),
      'mmproj.gguf': Buffer.from('mmproj'),
      'audio.gguf': Buffer.from('audio')
    }
    const { latest, modelsLockRaw, runtimeZipBuf } = makeFixtureRelease(files)
    const fetchedUrls: string[] = []
    const runtimeDownloadUrls: string[][] = []

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      dao,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: { modelsDir, engineVersion: '1.2.0', focusState: 'free' }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      },
      fetchJson: async url => {
        fetchedUrls.push(url)
        if (url === DEFAULT_WEMM_LATEST_URL) {
          return { ok: false, status: 404 }
        }
        if (url === DEFAULT_WEMM_LATEST_FALLBACK_URL) {
          return { ok: true, status: 200, data: latest as any, rawText: JSON.stringify(latest) }
        }
        return { ok: true, status: 200, data: JSON.parse(modelsLockRaw), rawText: modelsLockRaw }
      },
      downloadChunked: async opts => {
        await fs.promises.mkdir(path.dirname(opts.destPath), { recursive: true })
        if (opts.taskId.startsWith('wemm-runtime-')) {
          runtimeDownloadUrls.push(opts.urls)
          expect(opts.httpsOnly).toBe(true)
          await fs.promises.writeFile(opts.destPath, runtimeZipBuf)
          return {
            success: true,
            localPath: opts.destPath,
            downloadedBytes: runtimeZipBuf.length,
            actualSha256: sha256Of(runtimeZipBuf)
          }
        }
        const matchedName = Object.keys(files).find(k => opts.destPath.endsWith(k))
        const buf = matchedName ? files[matchedName as keyof typeof files] : Buffer.from('')
        await fs.promises.writeFile(opts.destPath, buf)
        return {
          success: true,
          localPath: opts.destPath,
          downloadedBytes: buf.length,
          actualSha256: sha256Of(buf)
        }
      },
      extractArchive: async (_zip, destDir) => {
        await fs.promises.mkdir(destDir, { recursive: true })
        await fs.promises.writeFile(path.join(destDir, 'llama-server.exe'), 'bin')
      },
      checkDiskSpaceFn: () => ({
        sufficient: true,
        availableBytes: 50 * 1024 ** 3,
        requiredBytes: 1024
      })
    })

    const res = await svc.install('av_embed')
    expect(res.ok).toBe(true)
    expect(fetchedUrls[0]).toBe(DEFAULT_WEMM_LATEST_URL)
    expect(fetchedUrls[1]).toBe(DEFAULT_WEMM_LATEST_FALLBACK_URL)
    expect(runtimeDownloadUrls).toHaveLength(1)
    expect(runtimeDownloadUrls[0]).toEqual([
      latest.servers['wemm-embed-server']['win32-x64-vulkan'].url,
      buildGithubReleaseRuntimeFallbackUrl(
        latest.version,
        latest.servers['wemm-embed-server']['win32-x64-vulkan'].name
      )
    ])
    expect(runtimeDownloadUrls[0][1]).toContain('/releases/download/wemm-servers-v1.0.0/')
    svc.dispose()
  })

  it('开发态本地环回校验: 默认严格拒绝 127.0.0.1/localhost，仅 allowDevLoopback=true 放行本地环回且仍拒绝私网 IP', () => {
    const localUrl = 'http://127.0.0.1:18420/wemm-servers/latest.json'
    const localhostUrl = 'http://localhost:18420/wemm-servers/latest.json'
    const lanUrl = 'http://192.168.1.20:18420/wemm-servers/latest.json'

    expect(validateHttpsUrlNoSsrf(localUrl).ok).toBe(false)
    expect(validateModelDownloadUrl(localUrl)).toBe(false)
    expect(validateModelDownloadUrl(localhostUrl)).toBe(false)

    expect(validateHttpsUrlNoSsrf(localUrl, { allowDevLoopback: true }).ok).toBe(true)
    expect(validateModelDownloadUrl(localUrl, { allowDevLoopback: true })).toBe(true)
    expect(validateModelDownloadUrl(localhostUrl, { allowDevLoopback: true })).toBe(true)

    expect(validateHttpsUrlNoSsrf(lanUrl, { allowDevLoopback: true }).ok).toBe(false)
    expect(validateModelDownloadUrl(lanUrl, { allowDevLoopback: true })).toBe(false)
  })

  it('实时速率透传与无 modelscope 时的 HF/hf-mirror 探速择优', async () => {
    const dao = createFakeDao()
    const files = {
      'language-Q6_K.gguf': Buffer.from('lang-q6k'),
      'mmproj.gguf': Buffer.from('mmproj'),
      'audio.gguf': Buffer.from('audio')
    }
    const { latest, modelsLockRaw, runtimeZipBuf } = makeFixtureRelease(files)
    const lockObj = JSON.parse(modelsLockRaw)
    lockObj.models.av_embed.modelscope = null
    const lockNoMsRaw = JSON.stringify(lockObj)
    latest.modelsLock.sha256 = sha256Of(lockNoMsRaw)

    const observedSpeeds: number[] = []
    const probedBatches: string[][] = []
    const chosenModelUrls: string[] = []

    const svc = new AvEnhanceSetupService({
      userDataPath: userDataDir,
      appRegion: 'cn',
      dao,
      onStateChanged: state => {
        if (typeof state.speedBytesPerSec === 'number' && state.speedBytesPerSec > 0) {
          observedSpeeds.push(state.speedBytesPerSec)
        }
      },
      probeModelSourceOrder: async urls => {
        probedBatches.push(urls)
        // 模拟 huggingface.co 探速胜出，排到首位
        return [...urls].reverse()
      },
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: { modelsDir, engineVersion: '1.2.0', focusState: 'free' }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      },
      fetchJson: async url => {
        if (url.endsWith('latest.json')) {
          return { ok: true, status: 200, data: latest as any, rawText: JSON.stringify(latest) }
        }
        return { ok: true, status: 200, data: lockObj, rawText: lockNoMsRaw }
      },
      downloadChunked: async opts => {
        await fs.promises.mkdir(path.dirname(opts.destPath), { recursive: true })
        if (opts.taskId.startsWith('wemm-runtime-')) {
          opts.onProgress?.({
            receivedBytes: runtimeZipBuf.length,
            totalBytes: runtimeZipBuf.length,
            percent: 100,
            speed: 12_500_000
          })
          await fs.promises.writeFile(opts.destPath, runtimeZipBuf)
          return {
            success: true,
            localPath: opts.destPath,
            downloadedBytes: runtimeZipBuf.length,
            actualSha256: sha256Of(runtimeZipBuf)
          }
        }
        chosenModelUrls.push(opts.urls[0])
        const matchedName = Object.keys(files).find(k => opts.destPath.endsWith(k))
        const buf = matchedName ? files[matchedName as keyof typeof files] : Buffer.from('')
        opts.onProgress?.({
          receivedBytes: buf.length,
          totalBytes: buf.length,
          percent: 100,
          speed: 8_400_000
        })
        await fs.promises.writeFile(opts.destPath, buf)
        return {
          success: true,
          localPath: opts.destPath,
          downloadedBytes: buf.length,
          actualSha256: sha256Of(buf)
        }
      },
      extractArchive: async (_zip, destDir) => {
        await fs.promises.mkdir(destDir, { recursive: true })
        await fs.promises.writeFile(path.join(destDir, 'llama-server.exe'), 'bin')
      },
      checkDiskSpaceFn: () => ({
        sufficient: true,
        availableBytes: 50 * 1024 ** 3,
        requiredBytes: 1024
      })
    })

    const res = await svc.install('av_embed')
    expect(res.ok).toBe(true)
    expect(probedBatches.length).toBe(3)
    expect(probedBatches[0][0]).toContain('hf-mirror.com')
    expect(probedBatches[0][1]).toContain('huggingface.co')
    expect(chosenModelUrls.every(u => u.includes('huggingface.co'))).toBe(true)
    expect(observedSpeeds).toContain(12_500_000)
    expect(observedSpeeds).toContain(8_400_000)
    expect(svc.getSetupState('av_embed').speedBytesPerSec).toBe(0)
    svc.dispose()
  })

  it('启动期版本比对：本地 .checkpoint.json 与远端 latest.json 版本不一致时标记 runtimeUpdateAvailable=true，一致时为 false', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wemm-update-check-'))
    const embedDir = path.join(tmpDir, 'wemm-runtimes', 'wemm-embed-server')
    const videoDir = path.join(tmpDir, 'wemm-runtimes', 'wemm-video-server')
    fs.mkdirSync(embedDir, { recursive: true })
    fs.mkdirSync(videoDir, { recursive: true })

    fs.writeFileSync(
      path.join(embedDir, '.checkpoint.json'),
      JSON.stringify({
        zipSha256: 'a'.repeat(64),
        version: 'v1.0.0',
        serverApi: 1,
        backend: 'vulkan',
        unpackedSize: 1024
      }),
      'utf8'
    )
    fs.writeFileSync(
      path.join(videoDir, '.checkpoint.json'),
      JSON.stringify({
        zipSha256: 'b'.repeat(64),
        version: 'v1.1.0',
        serverApi: 1,
        backend: 'vulkan',
        unpackedSize: 2048
      }),
      'utf8'
    )

    const dao = createFakeDao()
    dao.updateInstallStateSync('wemm-stage2-omni-0.9b', 'active')
    dao.updateInstallStateSync('wemm-stage3-video-2b', 'active')
    const svc = new AvEnhanceSetupService({
      userDataPath: tmpDir,
      dao,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: {
            modelsDir: path.join(tmpDir, 'models'),
            embedRuntimeReady: true,
            embedModelReady: true,
            videoRuntimeReady: true,
            videoModelReady: true
          }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      },
      fetchJson: async () => ({
        ok: true,
        status: 200,
        data: {
          schemaVersion: 1,
          version: 'v1.1.0',
          updatedAt: new Date().toISOString(),
          modelsLock: {
            url: 'https://download.iocn.cn/wemm-servers/wemm-models.12345678.lock.json',
            sha256: 'c'.repeat(64)
          },
          servers: {
            'wemm-embed-server': {
              'win32-x64-vulkan': {
                name: 'wemm-embed-server-v1.1.0-win32-vulkan-x64.zip',
                serverApi: 1,
                size: 512,
                unpackedSize: 1024,
                sha256: 'd'.repeat(64),
                url: 'https://download.iocn.cn/wemm-servers/v1.1.0/wemm-embed-server-v1.1.0-win32-vulkan-x64.zip'
              }
            },
            'wemm-video-server': {
              'win32-x64-vulkan': {
                name: 'wemm-video-server-v1.1.0-win32-vulkan-x64.zip',
                serverApi: 1,
                size: 1024,
                unpackedSize: 2048,
                sha256: 'b'.repeat(64),
                url: 'https://download.iocn.cn/wemm-servers/v1.1.0/wemm-video-server-v1.1.0-win32-vulkan-x64.zip'
              }
            }
          }
        } as any
      })
    })

    await svc.checkForRuntimeUpdates()

    const embedState = svc.getSetupState('av_embed')
    expect(embedState.installedRuntimeVersion).toBe('v1.0.0')
    expect(embedState.latestRuntimeVersion).toBe('v1.1.0')
    expect(embedState.runtimeUpdateAvailable).toBe(true)

    const videoState = svc.getSetupState('av_video')
    expect(videoState.installedRuntimeVersion).toBe('v1.1.0')
    expect(videoState.latestRuntimeVersion).toBe('v1.1.0')
    expect(videoState.runtimeUpdateAvailable).toBe(false)

    svc.dispose()
  })

  it('checkForRuntimeUpdates: 引擎版本低于 minEngineVersion 时不置更新提示，缺失 sha256 不阻断后续模块检测', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wemm-ver-guard-'))
    const embedDir = path.join(tmpDir, 'wemm-runtimes', 'wemm-embed-server')
    const videoDir = path.join(tmpDir, 'wemm-runtimes', 'wemm-video-server')
    fs.mkdirSync(embedDir, { recursive: true })
    fs.mkdirSync(videoDir, { recursive: true })
    fs.writeFileSync(
      path.join(embedDir, '.checkpoint.json'),
      JSON.stringify({
        zipSha256: 'a'.repeat(64),
        version: 'v1.0.0',
        serverApi: 1,
        backend: 'vulkan',
        unpackedSize: 1024
      }),
      'utf8'
    )
    fs.writeFileSync(
      path.join(videoDir, '.checkpoint.json'),
      JSON.stringify({
        zipSha256: 'b'.repeat(64),
        version: 'v1.0.0',
        serverApi: 1,
        backend: 'vulkan',
        unpackedSize: 2048
      }),
      'utf8'
    )

    const dao = createFakeDao()
    dao.updateInstallStateSync('wemm-stage2-omni-0.9b', 'active')
    dao.updateInstallStateSync('wemm-stage3-video-2b', 'active')

    // 1. minEngineVersion 高于当前引擎版本 -> runtimeUpdateAvailable 必须为 false
    const svcLowEngine = new AvEnhanceSetupService({
      userDataPath: tmpDir,
      dao,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: {
            modelsDir: path.join(tmpDir, 'models'),
            engineVersion: '4.1.0',
            embedRuntimeReady: true,
            embedModelReady: true,
            videoRuntimeReady: true,
            videoModelReady: true
          }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      },
      fetchJson: async () => ({
        ok: true,
        status: 200,
        data: {
          schemaVersion: 1,
          version: 'v2.0.0',
          minEngineVersion: '5.0.0',
          updatedAt: new Date().toISOString(),
          modelsLock: {
            url: 'https://download.iocn.cn/wemm-servers/wemm-models.12345678.lock.json',
            sha256: 'c'.repeat(64)
          },
          servers: {
            'wemm-embed-server': {
              'win32-x64-vulkan': {
                name: 'wemm-embed-server-v2.0.0-win32-vulkan-x64.zip',
                serverApi: 1,
                size: 512,
                unpackedSize: 1024,
                sha256: 'd'.repeat(64),
                url: 'https://download.iocn.cn/wemm-servers/v2.0.0/wemm-embed-server-v2.0.0-win32-vulkan-x64.zip'
              }
            }
          }
        } as any
      })
    })
    await svcLowEngine.checkForRuntimeUpdates()
    expect(svcLowEngine.getSetupState('av_embed').runtimeUpdateAvailable).toBe(false)
    svcLowEngine.dispose()

    // 2. embed 条目缺失 sha256 不抛 TypeError，仍正常检测第二个模块 av_video
    const svcPartialSha = new AvEnhanceSetupService({
      userDataPath: tmpDir,
      dao,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: {
            modelsDir: path.join(tmpDir, 'models'),
            engineVersion: '5.0.0',
            embedRuntimeReady: true,
            embedModelReady: true,
            videoRuntimeReady: true,
            videoModelReady: true
          }
        }),
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      },
      fetchJson: async () => ({
        ok: true,
        status: 200,
        data: {
          schemaVersion: 1,
          version: 'v1.2.0',
          updatedAt: new Date().toISOString(),
          modelsLock: {
            url: 'https://download.iocn.cn/wemm-servers/wemm-models.12345678.lock.json',
            sha256: 'c'.repeat(64)
          },
          servers: {
            'wemm-embed-server': {
              'win32-x64-vulkan': {
                name: 'wemm-embed-server-v1.2.0-win32-vulkan-x64.zip',
                serverApi: 1,
                size: 512,
                unpackedSize: 1024,
                sha256: undefined,
                url: 'https://download.iocn.cn/wemm-servers/v1.2.0/wemm-embed-server-v1.2.0-win32-vulkan-x64.zip'
              }
            },
            'wemm-video-server': {
              'win32-x64-vulkan': {
                name: 'wemm-video-server-v1.2.0-win32-vulkan-x64.zip',
                serverApi: 1,
                size: 1024,
                unpackedSize: 2048,
                sha256: 'e'.repeat(64),
                url: 'https://download.iocn.cn/wemm-servers/v1.2.0/wemm-video-server-v1.2.0-win32-vulkan-x64.zip'
              }
            }
          }
        } as any
      })
    })
    await svcPartialSha.checkForRuntimeUpdates()
    expect(svcPartialSha.getSetupState('av_embed').runtimeUpdateAvailable).not.toBe(true)
    expect(svcPartialSha.getSetupState('av_video').runtimeUpdateAvailable).toBe(true)
    svcPartialSha.dispose()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('运行组件热更新：先本地下载解压（不中断运行中任务），完成后立即停波次/释放焦点并等待 free 再原子切换', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wemm-hot-update-'))
    const modelsDir = path.join(tmpDir, 'models')
    fs.mkdirSync(modelsDir, { recursive: true })
    const dao = createFakeDao()
    dao.states.set('wemm-stage2-omni-0.9b', 'active')

    const files = {
      'language-Q6_K.gguf': Buffer.from('lang-q6k'),
      'mmproj.gguf': Buffer.from('mmproj'),
      'audio.gguf': Buffer.from('audio')
    }
    const { latest, modelsLockRaw, runtimeZipBuf } = makeFixtureRelease(files)
    const callOrder: string[] = []
    let currentFocusState: 'held' | 'free' = 'held'

    const svc = new AvEnhanceSetupService({
      userDataPath: tmpDir,
      dao,
      uninstallFreePollIntervalMs: 5,
      engine: {
        isBinaryAvailable: () => true,
        ensureManagedTokenHost: async () => ({ ok: true }),
        fetchWemmProfile: async () => ({
          ok: true,
          status: 200,
          data: {
            modelsDir,
            engineVersion: '1.2.0',
            focusState: currentFocusState
          }
        }),
        pauseActiveWeMMWave: async () => {
          callOrder.push('pauseActiveWeMMWave')
        },
        requestStopWeMMFocus: async () => {
          callOrder.push('requestStopWeMMFocus')
          currentFocusState = 'free'
          return true
        },
        deleteWeMMModels: async () => ({ ok: true, status: 200 })
      },
      fetchJson: async url => {
        if (url.includes('latest.json')) {
          return { ok: true, status: 200, data: latest as any, rawText: JSON.stringify(latest) }
        }
        return {
          ok: true,
          status: 200,
          data: JSON.parse(modelsLockRaw),
          rawText: modelsLockRaw
        }
      },
      downloadChunked: async opts => {
        if (opts.taskId.startsWith('wemm-runtime-')) {
          callOrder.push('download_runtime')
          // 下载期间不应提前停服，且已安装组件的 install_state 必须保持 active（不降级为 downloading 阻断用户启动增强）
          expect(currentFocusState).toBe('held')
          expect(dao.states.get('wemm-stage2-omni-0.9b')).toBe('active')
          expect(svc.getSetupState('av_embed').installState).toBe('active')
          await fs.promises.mkdir(path.dirname(opts.destPath), { recursive: true })
          await fs.promises.writeFile(opts.destPath, runtimeZipBuf)
          return {
            success: true,
            localPath: opts.destPath,
            downloadedBytes: runtimeZipBuf.length,
            actualSha256: sha256Of(runtimeZipBuf)
          }
        }
        const matchedName = Object.keys(files).find(k => opts.destPath.endsWith(k))
        const buf = matchedName ? files[matchedName as keyof typeof files] : Buffer.from('')
        await fs.promises.mkdir(path.dirname(opts.destPath), { recursive: true })
        await fs.promises.writeFile(opts.destPath, buf)
        return {
          success: true,
          localPath: opts.destPath,
          downloadedBytes: buf.length,
          actualSha256: sha256Of(buf)
        }
      },
      extractArchive: async (_zip, destDir) => {
        callOrder.push('extract_runtime')
        // 解压期间仍不应提前停服
        expect(currentFocusState).toBe('held')
        await fs.promises.mkdir(destDir, { recursive: true })
        await fs.promises.writeFile(path.join(destDir, 'llama-server.exe'), 'v2')
      },
      atomicSwitchFn: async (stagingDir, targetDir) => {
        if (targetDir.includes('wemm-runtimes')) {
          callOrder.push('atomic_switch_runtime')
          expect(currentFocusState).toBe('free')
        }
        await fs.promises.rm(targetDir, { recursive: true, force: true }).catch(() => {})
        await fs.promises.mkdir(path.dirname(targetDir), { recursive: true })
        await fs.promises.rename(stagingDir, targetDir)
      },
      checkDiskSpaceFn: () => ({
        sufficient: true,
        availableBytes: 50 * 1024 ** 3,
        requiredBytes: 1024
      })
    })

    const res = await svc.install('av_embed')
    expect(res.errorCode).toBeUndefined()
    expect(res.ok).toBe(true)
    expect(callOrder).toEqual([
      'download_runtime',
      'extract_runtime',
      'pauseActiveWeMMWave',
      'requestStopWeMMFocus',
      'atomic_switch_runtime'
    ])
    svc.dispose()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })
})
