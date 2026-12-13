/**
 * Ticket 05: Desktop 脏退出双哨兵、15s 延迟异步体检、FTS 分级重建与核心损坏零 EBUSY 隔离闭环单测
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Database from 'better-sqlite3'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return undefined
    }
    set() {}
  }
}))
vi.mock('fix-path', () => ({ default: () => {} }))
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/firefly-t05-test', on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  shell: { openExternal: vi.fn() }
}))

import {
  _resetDirtyExitSentinelForTesting,
  clearSessionSentinelsSync,
  confirmAndQuarantineCorruptDb,
  getSessionSentinelPaths,
  handleRuntimeSqliteCorruptionError,
  initSessionSentinelsOnStartup,
  MAX_CORRUPT_RELAUNCH_COUNT,
  runAsyncDbQuickCheck,
  scheduleDirtyExitQuickCheck
} from '../dirty-exit-sentinel'
import { DatabaseQuarantinedError, DB_QUARANTINED_CODE } from '../database-service'
import { GENESIS_V1_SCHEMA } from '../database'
import {
  FTS_BODY_VACUUM_PENDING_KEY,
  runIncrementalVacuumIfNeeded,
  runPhaseBVacuum
} from '../fts-body-upgrade'

describe('Ticket 05: 脏退出双哨兵与损坏隔离闭环', () => {
  let tmpDir: string

  beforeEach(() => {
    _resetDirtyExitSentinelForTesting()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-t05-sentinel-'))
  })

  afterEach(() => {
    _resetDirtyExitSentinelForTesting()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('双哨兵状态转移：未拿单实例锁绝不写删、正常双清、.alive 切换 .checking、.checking 残留继续触发 15s 体检', async () => {
    const { alivePath, checkingPath } = getSessionSentinelPaths(tmpDir)

    // 1. 第二实例（无单实例锁）严禁写/删哨兵
    fs.writeFileSync(alivePath, '{"pid":999}', 'utf8')
    const secondInst = initSessionSentinelsOnStartup(tmpDir, { singleInstanceLockHeld: false })
    expect(secondInst.wroteAlive).toBe(false)
    expect(secondInst.reason).toBe('no_single_instance_lock')
    clearSessionSentinelsSync(tmpDir, { singleInstanceLockHeld: false })
    expect(fs.existsSync(alivePath)).toBe(true)

    // 2. 合法实例启动：检测到 .session.alive 残留 → 原子切换为 .session.alive.checking 并写新 .session.alive
    const dirtyRes = initSessionSentinelsOnStartup(tmpDir, {
      singleInstanceLockHeld: true,
      forceReinit: true
    })
    expect(dirtyRes.dirtyExitDetected).toBe(true)
    expect(dirtyRes.reason).toBe('alive_residual')
    expect(fs.existsSync(checkingPath)).toBe(true)
    expect(fs.existsSync(alivePath)).toBe(true)

    // 3. 上次体检中途再崩溃（遗留 .session.alive.checking）→ 下次启动仍正确识别并触发延迟体检
    _resetDirtyExitSentinelForTesting()
    fs.unlinkSync(alivePath)
    const checkingResidual = initSessionSentinelsOnStartup(tmpDir, {
      singleInstanceLockHeld: true,
      forceReinit: true
    })
    expect(checkingResidual.dirtyExitDetected).toBe(true)
    expect(checkingResidual.reason).toBe('checking_residual')
    expect(fs.existsSync(checkingPath)).toBe(true)
    expect(fs.existsSync(alivePath)).toBe(true)

    // 验证 scheduleDirtyExitQuickCheck 触发异步体检并清理 .checking
    const quickCheckDb = vi.fn().mockResolvedValue({ status: 'ok' })
    let ranResolve!: () => void
    const ranPromise = new Promise<void>(r => {
      ranResolve = r
    })
    scheduleDirtyExitQuickCheck(
      {
        dbPath: path.join(tmpDir, 'main.db'),
        userDataDir: tmpDir,
        isGenesisComplete: () => true,
        setIntegrityCheckRunning: running => {
          if (!running) ranResolve()
        },
        quickCheckDb,
        triggerFtsBodyRebuild: vi.fn(() => true),
        setQuarantined: vi.fn(),
        setOmniQuarantineDispatchBlocked: vi.fn(),
        releaseTaxonomyDb: vi.fn(async () => 0),
        pauseAnalysisQueue: vi.fn(),
        notifyRepairRequired: vi.fn()
      },
      { delayMs: 10 }
    )
    await ranPromise
    expect(quickCheckDb).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(checkingPath)).toBe(false)
    expect(fs.existsSync(alivePath)).toBe(true)

    // 4. 正常退出 / 更新器 quitAndInstall 同步清理双哨兵
    fs.writeFileSync(checkingPath, 'stale', 'utf8')
    clearSessionSentinelsSync(tmpDir, { singleInstanceLockHeld: true })
    expect(fs.existsSync(alivePath)).toBe(false)
    expect(fs.existsSync(checkingPath)).toBe(false)
  })

  it('isIntegrityCheckRunning 读写解耦：体检中正常 WAL 写入不阻断，仅 VACUUM/incremental_vacuum 延后；退避重试 3 次后清理 .checking 不回退主线程', async () => {
    const dbPath = path.join(tmpDir, 'wal.db')
    const db = new Database(dbPath)
    try {
      db.pragma('auto_vacuum = INCREMENTAL')
      db.pragma('journal_mode = WAL')
      db.exec(GENESIS_V1_SCHEMA)
      db.prepare(`UPDATE system_config SET value = '1' WHERE key = ?`).run(
        FTS_BODY_VACUUM_PENDING_KEY
      )

      const { checkingPath } = getSessionSentinelPaths(tmpDir)
      fs.writeFileSync(checkingPath, '1', 'utf8')

      let integrityRunning = false
      const sleepDelays: number[] = []
      const quickCheckDb = vi.fn().mockImplementation(async () => {
        expect(integrityRunning).toBe(true)
        // 体检进行中：正常 WAL 写入不受阻断
        db.prepare('INSERT OR IGNORE INTO files (file_fingerprint, extension) VALUES (?, ?)').run(
          `fp-during-check-${sleepDelays.length}`,
          '.txt'
        )
        // 体检进行中：Phase B VACUUM 与 incremental_vacuum 必须被延后
        const vacRes = await runPhaseBVacuum({
          db,
          dbPath,
          isIntegrityCheckRunning: () => integrityRunning,
          acquireMaintenanceLock: () => true,
          releaseMaintenanceLock: () => {},
          releaseTaxonomyDb: async () => {},
          forceIgnoreThrottle: true
        })
        expect(vacRes.executed).toBe(false)
        expect(vacRes.skippedReason).toBe('integrity_check_running')
        expect(
          runIncrementalVacuumIfNeeded(db, {
            isIntegrityCheckRunning: () => integrityRunning,
            acquireMaintenanceLock: () => true,
            releaseMaintenanceLock: () => {}
          })
        ).toEqual({ executed: false, skippedReason: 'integrity_check_running' })

        return { status: 'busy_or_unavailable', error_detail: 'omni_busy' }
      })

      const outcome = await runAsyncDbQuickCheck({
        dbPath,
        userDataDir: tmpDir,
        isGenesisComplete: () => true,
        setIntegrityCheckRunning: v => {
          integrityRunning = v
        },
        quickCheckDb,
        triggerFtsBodyRebuild: vi.fn(() => true),
        setQuarantined: vi.fn(),
        setOmniQuarantineDispatchBlocked: vi.fn(),
        releaseTaxonomyDb: vi.fn(async () => 0),
        pauseAnalysisQueue: vi.fn(),
        notifyRepairRequired: vi.fn(),
        retryBackoffsMs: [30_000, 60_000, 120_000],
        sleepFn: async ms => {
          sleepDelays.push(ms)
        }
      })

      expect(integrityRunning).toBe(false)
      expect(outcome.status).toBe('busy_or_unavailable')
      expect(outcome.action).toBe('exhausted_retries')
      expect(outcome.attempts).toBe(4) // 首次 + 3 次退避重试
      expect(sleepDelays).toEqual([30_000, 60_000, 120_000])
      expect(fs.existsSync(checkingPath)).toBe(false)
    } finally {
      db.close()
    }
  })

  it('genesis_complete !== 1 时跳过异步体检交由创世自愈', async () => {
    const { checkingPath } = getSessionSentinelPaths(tmpDir)
    fs.writeFileSync(checkingPath, '1', 'utf8')
    const quickCheckDb = vi.fn()
    const outcome = await runAsyncDbQuickCheck({
      dbPath: path.join(tmpDir, 'incomplete.db'),
      userDataDir: tmpDir,
      isGenesisComplete: () => false,
      setIntegrityCheckRunning: vi.fn(),
      quickCheckDb,
      triggerFtsBodyRebuild: vi.fn(() => true),
      setQuarantined: vi.fn(),
      setOmniQuarantineDispatchBlocked: vi.fn(),
      releaseTaxonomyDb: vi.fn(async () => 0),
      pauseAnalysisQueue: vi.fn(),
      notifyRepairRequired: vi.fn()
    })
    expect(outcome.status).toBe('skipped_genesis_incomplete')
    expect(quickCheckDb).not.toHaveBeenCalled()
    expect(fs.existsSync(checkingPath)).toBe(false)
  })

  it('FTS 分级重建：fts_index_corrupt 仅触发 FTS 重建，绝不写熔断、绝不隔离主库', async () => {
    const triggerFtsBodyRebuild = vi.fn(() => true)
    const setQuarantined = vi.fn()
    const setOmniBlocked = vi.fn()
    const pauseQueue = vi.fn()

    const outcome = await runAsyncDbQuickCheck({
      dbPath: path.join(tmpDir, 'fts-bad.db'),
      userDataDir: tmpDir,
      isGenesisComplete: () => true,
      setIntegrityCheckRunning: vi.fn(),
      quickCheckDb: vi.fn().mockResolvedValue({
        status: 'fts_index_corrupt',
        error_detail: 'fts5 shadow table mismatch'
      }),
      triggerFtsBodyRebuild,
      setQuarantined,
      setOmniQuarantineDispatchBlocked: setOmniBlocked,
      releaseTaxonomyDb: vi.fn(async () => 0),
      pauseAnalysisQueue: pauseQueue,
      notifyRepairRequired: vi.fn()
    })

    expect(outcome.status).toBe('fts_index_corrupt')
    expect(outcome.action).toBe('fts_rebuilt')
    expect(triggerFtsBodyRebuild).toHaveBeenCalledWith('fts_index_corrupt')
    expect(setQuarantined).not.toHaveBeenCalled()
    expect(setOmniBlocked).not.toHaveBeenCalled()
    expect(pauseQueue).not.toHaveBeenCalled()
  })

  it('核心表损坏隔离闭环：路径不匹配忽略、路径匹配写熔断 + 停派发 Omni + 确认后停 Omni/关库/原子隔离三件套零 EBUSY + 重启封顶', async () => {
    const dbPath = path.join(tmpDir, 'corrupt-main.db')
    fs.writeFileSync(dbPath, 'corrupt-db-bytes', 'utf8')
    fs.writeFileSync(`${dbPath}-wal`, 'corrupt-wal-bytes', 'utf8')
    fs.writeFileSync(`${dbPath}-shm`, 'corrupt-shm-bytes', 'utf8')

    // 1. 路径不匹配的 corrupt 响应安全忽略
    const staleQuarantine = vi.fn()
    const staleOutcome = await runAsyncDbQuickCheck({
      dbPath,
      userDataDir: tmpDir,
      isGenesisComplete: () => true,
      setIntegrityCheckRunning: vi.fn(),
      quickCheckDb: vi.fn().mockResolvedValue({
        status: 'corrupt',
        real_path: path.join(tmpDir, 'other-region.db')
      }),
      triggerFtsBodyRebuild: vi.fn(() => true),
      setQuarantined: staleQuarantine,
      setOmniQuarantineDispatchBlocked: vi.fn(),
      releaseTaxonomyDb: vi.fn(async () => 0),
      pauseAnalysisQueue: vi.fn(),
      notifyRepairRequired: vi.fn()
    })
    expect(staleOutcome.status).toBe('stale_path_ignored')
    expect(staleQuarantine).not.toHaveBeenCalled()

    // 1.5 缺失 real_path 的 corrupt 响应同样 fail-closed 忽略
    const missingPathOutcome = await runAsyncDbQuickCheck({
      dbPath,
      userDataDir: tmpDir,
      isGenesisComplete: () => true,
      setIntegrityCheckRunning: vi.fn(),
      quickCheckDb: vi.fn().mockResolvedValue({
        status: 'corrupt'
      }),
      triggerFtsBodyRebuild: vi.fn(() => true),
      setQuarantined: staleQuarantine,
      setOmniQuarantineDispatchBlocked: vi.fn(),
      releaseTaxonomyDb: vi.fn(async () => 0),
      pauseAnalysisQueue: vi.fn(),
      notifyRepairRequired: vi.fn()
    })
    expect(missingPathOutcome.status).toBe('stale_path_ignored')
    expect(staleQuarantine).not.toHaveBeenCalled()

    // 2. 运行期反应式钩子捕获 SQLITE_CORRUPT → 触发核心表损坏写熔断与修复引导
    let isQuarantined = false
    const callOrder: string[] = []
    const runtimeErr = Object.assign(new Error('database disk image is malformed'), {
      code: 'SQLITE_CORRUPT'
    })
    const reactiveOutcome = await handleRuntimeSqliteCorruptionError(runtimeErr, {
      dbPath,
      userDataDir: tmpDir,
      isGenesisComplete: () => true,
      setIntegrityCheckRunning: vi.fn(),
      quickCheckDb: vi.fn().mockResolvedValue({
        status: 'corrupt',
        real_path: dbPath,
        error_detail: 'btree page 42 corrupt'
      }),
      triggerFtsBodyRebuild: vi.fn(() => true),
      setQuarantined: v => {
        isQuarantined = v
        callOrder.push('setQuarantined')
      },
      setOmniQuarantineDispatchBlocked: v => {
        if (v) callOrder.push('blockOmniDispatch')
      },
      releaseTaxonomyDb: async () => {
        callOrder.push('releaseTaxonomyDb')
        return 1
      },
      pauseAnalysisQueue: () => {
        callOrder.push('pauseAnalysisQueue')
      },
      notifyRepairRequired: () => {
        callOrder.push('notifyRepairRequired')
      }
    })
    expect(reactiveOutcome?.status).toBe('corrupt')
    expect(reactiveOutcome?.action).toBe('quarantined_pending_confirm')
    expect(isQuarantined).toBe(true)
    expect(callOrder).toEqual([
      'setQuarantined',
      'blockOmniDispatch',
      'releaseTaxonomyDb',
      'pauseAnalysisQueue',
      'notifyRepairRequired'
    ])

    // 验证 DatabaseQuarantinedError 强类型结构与 IPC 序列化契约
    const qErr = new DatabaseQuarantinedError()
    expect(qErr.code).toBe(DB_QUARANTINED_CODE)
    expect(qErr.toIpcError()).toMatchObject({
      ok: false,
      code: 'DB_QUARANTINED',
      repairHint: 'restart_or_restore'
    })

    // 3. 用户确认后：releaseTaxonomyDb 失败/超时 → 必须先 stopOmniService() 再 closeDatabase() 再原子隔离三件套
    const confirmOrder: string[] = []
    const relaunchApp = vi.fn(() => {
      confirmOrder.push('relaunchApp')
    })
    const confirmRes = await confirmAndQuarantineCorruptDb({
      dbPath,
      userDataDir: tmpDir,
      releaseTaxonomyDb: async () => {
        confirmOrder.push('releaseTaxonomyDb')
        throw new Error('release timeout')
      },
      stopOmniService: async () => {
        confirmOrder.push('stopOmniService')
      },
      closeDatabase: async () => {
        confirmOrder.push('closeDatabase')
      },
      relaunchApp,
      releaseTimeoutMs: 50
    })

    expect(confirmRes.stoppedOmniFallback).toBe(true)
    expect(confirmRes.relaunched).toBe(true)
    expect(confirmRes.relaunchCapped).toBe(false)
    expect(confirmRes.quarantinedPaths).toHaveLength(3)
    expect(fs.existsSync(dbPath)).toBe(false)
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false)
    expect(fs.existsSync(`${dbPath}-shm`)).toBe(false)
    expect(confirmRes.quarantinedPaths.every(p => fs.existsSync(p))).toBe(true)
    expect(confirmOrder).toEqual([
      'releaseTaxonomyDb',
      'stopOmniService',
      'closeDatabase',
      'relaunchApp'
    ])

    // 4. 自动重启封顶验证（超过 MAX_CORRUPT_RELAUNCH_COUNT 次后不再重启）
    for (let i = 1; i < MAX_CORRUPT_RELAUNCH_COUNT; i++) {
      fs.writeFileSync(dbPath, `corrupt-${i}`, 'utf8')
      const res = await confirmAndQuarantineCorruptDb({
        dbPath,
        userDataDir: tmpDir,
        releaseTaxonomyDb: async () => 1,
        stopOmniService: async () => {},
        closeDatabase: async () => {},
        relaunchApp
      })
      expect(res.relaunched).toBe(true)
    }
    fs.writeFileSync(dbPath, 'corrupt-capped', 'utf8')
    const cappedRes = await confirmAndQuarantineCorruptDb({
      dbPath,
      userDataDir: tmpDir,
      releaseTaxonomyDb: async () => 1,
      stopOmniService: async () => {},
      closeDatabase: async () => {},
      relaunchApp
    })
    expect(cappedRes.relaunched).toBe(false)
    expect(cappedRes.relaunchCapped).toBe(true)
  })

  it('confirmAndQuarantineCorruptDb 并发双击单飞去重 & 退出期 AnydocService.perceive/extract 静默短路', async () => {
    const dbPath = path.join(tmpDir, 'single-flight.db')
    fs.writeFileSync(dbPath, 'corrupt-bytes', 'utf8')
    let releaseCalls = 0
    const [r1, r2] = await Promise.all([
      confirmAndQuarantineCorruptDb({
        dbPath,
        userDataDir: tmpDir,
        releaseTaxonomyDb: async () => {
          releaseCalls += 1
          await new Promise(resolve => setTimeout(resolve, 25))
          return 1
        },
        stopOmniService: async () => {},
        closeDatabase: async () => {},
        relaunchApp: () => {}
      }),
      confirmAndQuarantineCorruptDb({
        dbPath,
        userDataDir: tmpDir,
        releaseTaxonomyDb: async () => {
          releaseCalls += 1
          return 1
        },
        stopOmniService: async () => {},
        closeDatabase: async () => {},
        relaunchApp: () => {}
      })
    ])
    expect(releaseCalls).toBe(1)
    expect(r1).toEqual(r2)

    // 退出期 AnydocService 静默短路验证（零 /api/extract 降级、零异常抛出）
    const { processReaper } = await import('../../../main/process-reaper')
    const { anydocService } = await import('../../system/anydoc-service')
    const { omniService } = await import('../../system/omni-service')
    const quittingSpy = vi.spyOn(processReaper, 'isQuittingState').mockReturnValue(true)
    const extractSpy = vi.spyOn(omniService, 'extract')
    const perceiveSpy = vi.spyOn(omniService, 'perceive')
    try {
      const extractRes = await anydocService.extract('/tmp/nonexistent-quit-test.txt')
      expect(extractRes).toEqual({ content: '', assets: [] })
      const perceiveRes = await anydocService.perceive('/tmp/nonexistent-quit-test.txt')
      expect(perceiveRes).toEqual({ content: '', assets: [] })
      expect(extractSpy).not.toHaveBeenCalled()
      expect(perceiveSpy).not.toHaveBeenCalled()
    } finally {
      quittingSpy.mockRestore()
      extractSpy.mockRestore()
      perceiveSpy.mockRestore()
    }
  })
})
