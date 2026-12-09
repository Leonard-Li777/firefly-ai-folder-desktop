import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  normalizeRegion,
  getBuildRegion,
  getSharedSchemaName,
  ERR_REGION_UNRESOLVED
} from '@firefly/shared'

describe('schema-utils: 严格区域路由与禁止静默回落 CN (Spec §2.1)', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.APP_REGION
    delete process.env.BUILD_REGION
    delete process.env.FF_IS_PACKAGED
    delete process.env.WORKTREE_NAME
    process.env.APP_ENV = 'development'
    process.env.SCHEMA_VERSION = 'v4'
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('无 options.region、无 APP_REGION 且无 BUILD_REGION 时，显式抛出 ERR_REGION_UNRESOLVED（严禁回落 CN）', () => {
    expect(() => getBuildRegion()).toThrowError(ERR_REGION_UNRESOLVED)
    expect(() => normalizeRegion()).toThrowError(ERR_REGION_UNRESOLVED)
    expect(() => getSharedSchemaName()).toThrowError(ERR_REGION_UNRESOLVED)
  })

  it('优先级：显式 options.region > process.env.APP_REGION > 非打包态 process.env.BUILD_REGION', () => {
    process.env.FF_IS_PACKAGED = '0'
    process.env.BUILD_REGION = 'CN'
    process.env.APP_REGION = 'intl'

    expect(getBuildRegion()).toBe('intl')
    expect(getSharedSchemaName()).toBe('aifolder_v4_intl_development')
    expect(getSharedSchemaName({ region: 'cn' })).toBe('aifolder_v4_cn_development')
    expect(normalizeRegion('GLOBAL')).toBe('intl')
  })

  it('非打包开发态允许在缺少 APP_REGION 时回退至 BUILD_REGION', () => {
    process.env.FF_IS_PACKAGED = '0'
    process.env.BUILD_REGION = 'CN'

    expect(getBuildRegion()).toBe('cn')
    expect(getSharedSchemaName()).toBe('aifolder_v4_cn_development')
  })

  it('生产打包态 (FF_IS_PACKAGED=1) 严禁读取 BUILD_REGION，未确认时抛 ERR_REGION_UNRESOLVED', () => {
    process.env.FF_IS_PACKAGED = '1'
    process.env.BUILD_REGION = 'CN'

    expect(() => getBuildRegion()).toThrowError(ERR_REGION_UNRESOLVED)
    expect(() => getSharedSchemaName()).toThrowError(ERR_REGION_UNRESOLVED)

    // 仅主进程确认后写入 APP_REGION 才合法；且生产打包态 (FF_IS_PACKAGED=1) 严禁落回 development Schema
    process.env.APP_REGION = 'intl'
    expect(getBuildRegion()).toBe('intl')
    expect(getSharedSchemaName()).toBe('aifolder_v4_intl_production')
  })

  it('生产打包态 (FF_IS_PACKAGED=1) 未注入 APP_ENV/NODE_ENV 时必须归位 production Schema（防止线上 PGRST202）', () => {
    process.env.FF_IS_PACKAGED = '1'
    delete process.env.APP_ENV
    delete process.env.NODE_ENV
    delete process.env.IS_E2E_TEST
    process.env.APP_REGION = 'cn'
    expect(getSharedSchemaName()).toBe('aifolder_v4_cn_production')

    process.env.APP_ENV = 'canary'
    expect(getSharedSchemaName()).toBe('aifolder_v4_cn_canary')
  })

  it('Layer 2 Test-Profile 打包态仅在 IS_E2E_TEST=true 且 APP_ENV=development 时允许解析 development Schema', () => {
    process.env.FF_IS_PACKAGED = '1'
    process.env.APP_ENV = 'development'
    process.env.APP_REGION = 'intl'
    delete process.env.IS_E2E_TEST
    expect(getSharedSchemaName()).toBe('aifolder_v4_intl_production')

    process.env.IS_E2E_TEST = 'true'
    expect(getSharedSchemaName()).toBe('aifolder_v4_intl_development')
    expect(getSharedSchemaName({ region: 'cn' })).toBe('aifolder_v4_cn_development')
  })

  it('非法区域字符串显式抛出 ERR_REGION_UNRESOLVED（不静默归为 intl 或 cn）', () => {
    expect(() => normalizeRegion('mars')).toThrowError(ERR_REGION_UNRESOLVED)
  })

  it('在无 process 运行时（如浏览器/渲染侧）下，显式传入 options.region 正常工作，省略时抛 ERR_REGION_UNRESOLVED', () => {
    vi.stubGlobal('process', undefined)
    try {
      expect(normalizeRegion('CN')).toBe('cn')
      expect(getSharedSchemaName({ region: 'intl', env: 'production' })).toBe(
        'aifolder_v4_intl_production'
      )
      expect(() => getBuildRegion()).toThrowError(ERR_REGION_UNRESOLVED)
      expect(() => getSharedSchemaName()).toThrowError(ERR_REGION_UNRESOLVED)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
