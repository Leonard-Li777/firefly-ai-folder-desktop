import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

let currentUserDataDir = path.join('C:', 'Users', 'test', 'AppData', 'Roaming', 'pre-bootstrap-dir')
let currentTempDir = path.join('C:', 'Users', 'test', 'AppData', 'Local', 'Temp')

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => {
      if (name === 'userData') return currentUserDataDir
      if (name === 'temp') return currentTempDir
      return currentUserDataDir
    })
  }
}))

import { defaultUnifiedConfig, getDefaultUnifiedConfig } from '../config.default'

describe('config.default 惰性路径解析与母包 productName 不变量 (ADR-0083)', () => {
  it('模块加载早于 initWorktreeEnvironment() 时，严禁把默认插件/日志/资源目录冻结到旧 userData', () => {
    const unifiedUserData = path.join(
      'C:',
      'Users',
      'test',
      'AppData',
      'Roaming',
      'firefly-ai-folder_v4'
    )
    currentUserDataDir = unifiedUserData

    const dynamicConfig = getDefaultUnifiedConfig()
    expect(dynamicConfig.paths.PLUGIN_MODULES_PATH).toBe(path.join(unifiedUserData, 'modules'))
    expect(dynamicConfig.paths.LOG_PATH).toBe(path.join(unifiedUserData, 'logs'))
    expect(dynamicConfig.paths.COMMON_RESOURCE_PATH).toBe(path.join(unifiedUserData, 'resources'))

    // 兼容视图 defaultUnifiedConfig.paths 同样必须反映最新 userData，且保持可枚举/可序列化
    expect(defaultUnifiedConfig.paths.PLUGIN_MODULES_PATH).toBe(
      path.join(unifiedUserData, 'modules')
    )
    expect(defaultUnifiedConfig.paths.LOG_PATH).toBe(path.join(unifiedUserData, 'logs'))
    expect(defaultUnifiedConfig.paths.COMMON_RESOURCE_PATH).toBe(
      path.join(unifiedUserData, 'resources')
    )
    const serialized = JSON.parse(JSON.stringify(defaultUnifiedConfig.paths)) as Record<
      string,
      string
    >
    expect(serialized.PLUGIN_MODULES_PATH).toBe(path.join(unifiedUserData, 'modules'))
    expect({ ...defaultUnifiedConfig.paths }.PLUGIN_MODULES_PATH).toBe(
      path.join(unifiedUserData, 'modules')
    )
  })

  it('package.json 的 productName 必须为统一母包名称 firefly-ai-folder_v4（不含 _cn/_intl 后缀）', () => {
    const pkgPath = path.resolve(__dirname, '../../../../package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { productName?: string }
    expect(pkg.productName).toBe('firefly-ai-folder_v4')
  })
})
