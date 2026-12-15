import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let tempRootDir = ''
let tempUserDataDir = ''
let tempConfigsDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => {
      if (name === 'userData') return tempUserDataDir
      if (name === 'temp') return tempRootDir
      return tempUserDataDir
    })
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf<T extends Record<string, unknown>> {
    private data: Record<string, unknown>
    constructor(options?: { defaults?: Record<string, unknown> }) {
      this.data = options?.defaults ? structuredClone(options.defaults) : {}
    }
    get store(): T {
      return this.data as T
    }
    get(keyPath: string): unknown {
      return keyPath
        .split('.')
        .reduce<any>((acc, seg) => (acc == null ? undefined : acc[seg]), this.data)
    }
    set(keyPath: string, value: unknown): void {
      const segs = keyPath.split('.')
      let cur: any = this.data
      for (let i = 0; i < segs.length - 1; i++) {
        if (!cur[segs[i]] || typeof cur[segs[i]] !== 'object') cur[segs[i]] = {}
        cur = cur[segs[i]]
      }
      cur[segs[segs.length - 1]] = value
    }
    has(keyPath: string): boolean {
      return this.get(keyPath) !== undefined
    }
    delete(keyPath: string): void {
      const segs = keyPath.split('.')
      let cur: any = this.data
      for (let i = 0; i < segs.length - 1; i++) {
        if (!cur[segs[i]] || typeof cur[segs[i]] !== 'object') return
        cur = cur[segs[i]]
      }
      delete cur[segs[segs.length - 1]]
    }
  }
}))

vi.mock('@firefly/electron-llamaIndex-service', () => ({
  AIServiceConfigManager: class MockAIServiceConfigManager {
    constructor(_orchestrator: unknown) {}
    async getAIServiceConfig() {
      return { mode: 'local', local: {} }
    }
    getModelConfig() {
      return null
    }
  },
  llamaModelManager: {
    getMultiModalModelConfig: vi.fn(async () => null),
    getModelPath: vi.fn(async () => null)
  }
}))

import { logger, ResourceLocator } from '@firefly/shared'
import { ConfigOrchestrator } from '../config-orchestrator'

describe('ConfigOrchestrator 无库态本地 system-config_<lang>.json 读取', () => {
  beforeEach(() => {
    tempRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-config-orch-'))
    tempUserDataDir = path.join(tempRootDir, 'userData')
    tempConfigsDir = path.join(tempRootDir, 'configs')
    fs.mkdirSync(tempUserDataDir, { recursive: true })
    fs.mkdirSync(tempConfigsDir, { recursive: true })

    fs.writeFileSync(
      path.join(tempConfigsDir, 'system-config_zh-CN.json'),
      JSON.stringify({
        latestNews: [{ text: '中文公告一' }, { text: '中文公告二', url: 'https://example.com/zh' }],
        nextVersion: { version: '4.1.2', releaseNotes: ['说明A'], forceUpdate: false }
      }),
      'utf-8'
    )
    fs.writeFileSync(
      path.join(tempConfigsDir, 'system-config_en-US.json'),
      JSON.stringify({
        latestNews: [{ text: 'English News 1', url: 'https://example.com/en' }],
        nextVersion: { version: '4.1.2', releaseNotes: ['Note A'], forceUpdate: false }
      }),
      'utf-8'
    )

    vi.spyOn(ResourceLocator, 'resolveConfig').mockImplementation((configName?: string) =>
      configName ? path.join(tempConfigsDir, configName) : tempConfigsDir
    )
    ConfigOrchestrator.__dangerouslyResetForTests()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    ConfigOrchestrator.__dangerouslyResetForTests()
    if (tempRootDir && fs.existsSync(tempRootDir)) {
      fs.rmSync(tempRootDir, { recursive: true, force: true })
    }
  })

  it('未注册 ConfigDbManager 时，getValue / getConfig / getFlattenedConfig 应读取当前语种 system-config', () => {
    const orchestrator = ConfigOrchestrator.getInstance()

    expect(orchestrator.getValue('LATEST_NEWS')).toEqual([
      { text: '中文公告一' },
      { text: '中文公告二', url: 'https://example.com/zh' }
    ])
    expect(orchestrator.getConfig().LATEST_NEWS).toEqual([
      { text: '中文公告一' },
      { text: '中文公告二', url: 'https://example.com/zh' }
    ])
    expect(orchestrator.getFlattenedConfig().LATEST_NEWS).toEqual([
      { text: '中文公告一' },
      { text: '中文公告二', url: 'https://example.com/zh' }
    ])
    expect(orchestrator.getValue('NEXT_VERSION')).toEqual({
      version: '4.1.2',
      releaseNotes: ['说明A'],
      forceUpdate: false
    })
  })

  it('无库态切换 DEFAULT_LANGUAGE 时，应自动刷新缓存并通过 unified-change 下发新语种 LATEST_NEWS', async () => {
    const orchestrator = ConfigOrchestrator.getInstance()
    const emittedPayloads: Array<Record<string, unknown>> = []
    orchestrator.on('unified-change', (flatConfig: Record<string, unknown>) => {
      emittedPayloads.push(flatConfig)
    })

    // 先触发 zh-CN 缓存
    expect(orchestrator.getValue('LATEST_NEWS')).toHaveLength(2)

    // 切换语言为 en-US
    await orchestrator.updateValue('DEFAULT_LANGUAGE', 'en-US')

    expect(orchestrator.getValue('LATEST_NEWS')).toEqual([
      { text: 'English News 1', url: 'https://example.com/en' }
    ])
    expect(emittedPayloads.length).toBeGreaterThan(0)
    expect(emittedPayloads[emittedPayloads.length - 1].LATEST_NEWS).toEqual([
      { text: 'English News 1', url: 'https://example.com/en' }
    ])
  })

  it('目标语种缺少 system-config 文件时，应回退到 system-config_zh-CN.json', async () => {
    const orchestrator = ConfigOrchestrator.getInstance()
    await orchestrator.updateValue('DEFAULT_LANGUAGE', 'zh-TW')

    expect(orchestrator.getValue('LATEST_NEWS')).toEqual([
      { text: '中文公告一' },
      { text: '中文公告二', url: 'https://example.com/zh' }
    ])
  })

  it('本地配置文件缺失或 JSON 损坏时，必须显式 logger.warn 且回退空数组默认值', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    fs.writeFileSync(path.join(tempConfigsDir, 'system-config_zh-CN.json'), '{bad json', 'utf-8')

    const orchestrator = ConfigOrchestrator.getInstance()
    expect(orchestrator.getValue('LATEST_NEWS')).toEqual([])
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  it('注册 ConfigDbManager 后（登录建库态），ConfigDbManager 返回值应优先于本地预置 JSON', () => {
    const orchestrator = ConfigOrchestrator.getInstance()
    const cloudNews = [{ text: '云端最新公告', url: 'https://example.com/cloud' }]

    ConfigOrchestrator.registerConfigDbManager({
      getAppValue: vi.fn(() => undefined),
      getSystemValue: vi.fn((key: string) => (key === 'LATEST_NEWS' ? cloudNews : undefined))
    } as any)

    expect(orchestrator.getValue('LATEST_NEWS')).toEqual(cloudNews)
    expect(orchestrator.getConfig().LATEST_NEWS).toEqual(cloudNews)
  })
})
