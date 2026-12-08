import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

const testDirs = vi.hoisted(() => {
  const fsMod = require('node:fs') as typeof import('node:fs')
  const osMod = require('node:os') as typeof import('node:os')
  const pathMod = require('node:path') as typeof import('node:path')
  const tmpRoot = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'ff-lazy-userdata-'))
  const preBootstrapDir = pathMod.join(tmpRoot, 'pre-bootstrap')
  const postBootstrapDir = pathMod.join(tmpRoot, 'firefly-ai-folder_v4_development_wt')
  return { tmpRoot, preBootstrapDir, postBootstrapDir, currentUserDataDir: preBootstrapDir }
})

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => {
      if (name === 'userData') return testDirs.currentUserDataDir
      return testDirs.tmpRoot
    }),
    getAppPath: vi.fn(() => testDirs.tmpRoot),
    isPackaged: false
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf<T extends Record<string, any>> {
    public store: T
    constructor(opts?: { defaults?: T }) {
      this.store = (opts?.defaults ? { ...opts.defaults } : {}) as T
    }
    get() {
      return undefined
    }
    set() {}
    has() {
      return false
    }
    delete() {}
  }
}))

import { LogLevel } from '@firefly/types'
import { platformAdapter } from '@firefly/electron-llamaIndex-service'
import { loggingService } from '../logging-service'
import { systemHealthService } from '../system-health-service'
import { processReaper } from '../../../main/process-reaper'

describe('顶层单例 userData 惰性解析（防早于 initWorktreeEnvironment 固化）', () => {
  afterAll(() => {
    fs.rmSync(testDirs.tmpRoot, { recursive: true, force: true })
  })

  it('模块加载期不向未隔离目录预建 logs/，且切换 userData 后 4 个单例均实时生效', async () => {
    // 1. 模块加载期严禁向 preBootstrapDir 提前创建 logs/ 目录
    expect(fs.existsSync(path.join(testDirs.preBootstrapDir, 'logs'))).toBe(false)

    // 2. 模拟 initWorktreeEnvironment() 重定向 userData
    testDirs.currentUserDataDir = testDirs.postBootstrapDir

    // PlatformAdapter 动态返回新 userData
    expect(path.resolve(platformAdapter.getAppDataPath())).toBe(
      path.resolve(testDirs.postBootstrapDir)
    )

    // LoggingService 动态解析日志路径且在非 filePath / 回传默认配置更新后仍保持惰性
    expect(path.resolve((loggingService as any).config.filePath)).toBe(
      path.resolve(path.join(testDirs.postBootstrapDir, 'logs', 'app.log'))
    )
    loggingService.updateConfig({ ...(loggingService as any).config, enableConsole: false })

    // SystemHealthService 动态解析健康日志路径且 updateConfig 后保持惰性
    expect(path.resolve((systemHealthService as any).config.logging.filePath)).toBe(
      path.resolve(path.join(testDirs.postBootstrapDir, 'logs', 'system-health.log'))
    )
    systemHealthService.updateConfig({
      logging: { ...(systemHealthService as any).config.logging, enableConsole: false }
    })

    // 再次切换 userData（验证 updateConfig 后动态 getter 未被扁平化锁死）
    const nextUserDataDir = path.join(testDirs.tmpRoot, 'firefly-ai-folder_v4_next')
    testDirs.currentUserDataDir = nextUserDataDir
    expect(path.resolve((loggingService as any).config.filePath)).toBe(
      path.resolve(path.join(nextUserDataDir, 'logs', 'app.log'))
    )
    expect(path.resolve((systemHealthService as any).config.logging.filePath)).toBe(
      path.resolve(path.join(nextUserDataDir, 'logs', 'system-health.log'))
    )

    // 冷目录（尚无 logs/）下异步刷盘与健康日志写入均可正常落盘，且旧 preBootstrapDir 仍无 logs/
    loggingService.info('SYSTEM' as any, 'lazy userdata async write check')
    await loggingService.flush()
    expect(fs.existsSync(path.join(nextUserDataDir, 'logs', 'app.log'))).toBe(true)

    systemHealthService.log(LogLevel.ERROR, 'system-health', 'lazy health log check')
    expect(fs.existsSync(path.join(nextUserDataDir, 'logs', 'system-health.log'))).toBe(true)
    expect(fs.existsSync(path.join(testDirs.preBootstrapDir, 'logs'))).toBe(false)

    // ProcessReaper 动态解析 runtime-pids.json 路径
    expect(path.resolve((processReaper as any).resolveLockFilePath())).toBe(
      path.resolve(path.join(nextUserDataDir, 'runtime-pids.json'))
    )
  })
})
