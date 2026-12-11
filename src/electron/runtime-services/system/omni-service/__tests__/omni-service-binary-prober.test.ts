// @vitest-environment node
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => os.tmpdir() },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  shell: {}
}))

vi.mock('../../../main/worktree-env', () => ({
  isLocalDevRuntime: () => true
}))

vi.mock('../engine-hot-update-service', () => ({
  engineHotUpdateService: { getActiveExecutableOverride: () => null }
}))

import {
  omniProberCheckBinaryUpdated,
  sortDevCargoCandidatesByMtime
} from '../omni-service-binary-prober'

describe('omni-service-binary-prober 开发态按 mtime 择新与热更新防遮蔽', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('当 target/debug 比历史残留的 target/release 更新时，debug 必须排在首位', () => {
    const releaseExe = 'D:\\repo\\apps\\omni\\target\\release\\firefly-omni.exe'
    const debugExe = 'D:\\repo\\apps\\omni\\target\\debug\\firefly-omni.exe'
    const extraExe = 'D:\\repo\\apps\\desktop\\build\\extraResources\\bin\\omni\\firefly-omni.exe'

    const mtimes: Record<string, number> = {
      [releaseExe]: 1_000,
      [debugExe]: 2_000,
      [extraExe]: 9_999
    }

    const ordered = sortDevCargoCandidatesByMtime(
      [releaseExe, debugExe, extraExe],
      p => mtimes[p] ?? null
    )
    expect(ordered).toEqual([debugExe, releaseExe, extraExe])
  })

  it('当 target/release 更新或 mtime 相等时，release 保持首位', () => {
    const releaseExe = 'D:\\repo\\apps\\omni\\target\\release\\firefly-omni.exe'
    const debugExe = 'D:\\repo\\apps\\omni\\target\\debug\\firefly-omni.exe'
    const extraExe = 'D:\\repo\\apps\\desktop\\build\\extraResources\\bin\\omni\\firefly-omni.exe'

    expect(
      sortDevCargoCandidatesByMtime([releaseExe, debugExe, extraExe], p =>
        p === releaseExe ? 3_000 : 2_000
      )
    ).toEqual([releaseExe, debugExe, extraExe])

    expect(sortDevCargoCandidatesByMtime([releaseExe, debugExe, extraExe], () => 2_000)).toEqual([
      releaseExe,
      debugExe,
      extraExe
    ])
  })

  it('checkBinaryUpdated 必须每轮刷新候选缓存，并在部署锁释放且防抖 3s 后触发重启', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-prober-test-'))
    tempDirs.push(tmp)

    const debugDir = path.join(tmp, 'target', 'debug')
    const releaseDir = path.join(tmp, 'target', 'release')
    fs.mkdirSync(debugDir, { recursive: true })
    fs.mkdirSync(releaseDir, { recursive: true })

    const releaseExe = path.join(releaseDir, 'firefly-omni.exe')
    const debugExe = path.join(debugDir, 'firefly-omni.exe')
    fs.writeFileSync(releaseExe, 'old-release')
    fs.writeFileSync(debugExe, 'new-debug')

    let currentExe = releaseExe
    const invalidateSpy = vi.fn(() => {
      currentExe = debugExe
    })
    const restartSpy = vi.fn(async () => {})

    const host: any = {
      isStarting: false,
      process: null,
      lastSpawnedAt: 0,
      spawnedBinarySignature: `${path.resolve(releaseExe)}|1000:11`,
      pendingUpdateSignature: null,
      pendingUpdateSince: 0,
      restartAttempts: 3,
      invalidateExecutableProbeCache: invalidateSpy,
      resolveOmniExecutable: () => currentExe,
      binarySignature: (p: string) => {
        const st = fs.statSync(p)
        return `${path.resolve(p)}|${st.mtimeMs}:${st.size}`
      },
      restart: restartSpy
    }

    // 1. 存在 .omni-deploy.lock 时不得触发重启
    const lockFile = path.join(debugDir, '.omni-deploy.lock')
    fs.writeFileSync(lockFile, 'locked')
    await omniProberCheckBinaryUpdated(host)
    expect(invalidateSpy).toHaveBeenCalledTimes(1)
    expect(restartSpy).not.toHaveBeenCalled()
    expect(host.pendingUpdateSignature).toBeNull()

    // 2. 释放锁后首次检测到新产物，进入 3s 防抖
    fs.unlinkSync(lockFile)
    await omniProberCheckBinaryUpdated(host)
    expect(host.pendingUpdateSignature).toContain(path.resolve(debugExe))
    expect(restartSpy).not.toHaveBeenCalled()

    // 3. 超过 3s 防抖窗口后正式触发 restart()
    host.pendingUpdateSince = Date.now() - 4_000
    await omniProberCheckBinaryUpdated(host)
    expect(restartSpy).toHaveBeenCalledTimes(1)
    expect(host.restartAttempts).toBe(0)
    expect(host.spawnedBinarySignature).toContain(path.resolve(debugExe))
  })
})
