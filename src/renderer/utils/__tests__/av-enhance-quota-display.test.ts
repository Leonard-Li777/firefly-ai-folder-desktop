import { describe, expect, it } from 'vitest'
import {
  formatAvEnhanceQuotaDisplay,
  resolveAvEnhanceQuotaDisplayFromTierConstants
} from '../av-enhance-quota-display'

describe('Ticket 06: Desktop 渲染层影音深度增强配额展示 Helper', () => {
  it('正常值与非整分钟规整格式化', () => {
    expect(formatAvEnhanceQuotaDisplay({ freeCapRatio: 0.6, freeMaxCapSec: 300 })).toEqual({
      freeCapPercent: 60,
      freeMaxMinutes: '5'
    })
    expect(formatAvEnhanceQuotaDisplay({ freeCapRatio: 0.75, freeMaxCapSec: 450 })).toEqual({
      freeCapPercent: 75,
      freeMaxMinutes: '7.5'
    })
  })

  it('缺失与非法值 (NaN / <= 0 / > 1) 优雅回退 60% / 5 分钟，严禁 NaN 泄漏', () => {
    expect(formatAvEnhanceQuotaDisplay(undefined)).toEqual({
      freeCapPercent: 60,
      freeMaxMinutes: '5'
    })
    expect(
      formatAvEnhanceQuotaDisplay({ freeCapRatio: Number.NaN, freeMaxCapSec: -10 })
    ).toEqual({
      freeCapPercent: 60,
      freeMaxMinutes: '5'
    })
    expect(formatAvEnhanceQuotaDisplay({ freeCapRatio: 1.2, freeMaxCapSec: 0 })).toEqual({
      freeCapPercent: 60,
      freeMaxMinutes: '5'
    })
  })

  it('TIER_CONSTANTS 变更与主进程 ResolvedWeMMConfig 优先覆盖联动', () => {
    const tc1 = {
      tierLimits: {
        free: { av_enhance_cap_ratio: 0.4, av_enhance_max_cap_sec: 180 }
      }
    }
    expect(resolveAvEnhanceQuotaDisplayFromTierConstants(tc1)).toEqual({
      freeCapPercent: 40,
      freeMaxMinutes: '3'
    })

    // 主进程 IPC ResolvedWeMMConfig 存在时优先采用
    expect(
      resolveAvEnhanceQuotaDisplayFromTierConstants(tc1, {
        freeCapRatio: 0.8,
        freeMaxCapSec: 600
      })
    ).toEqual({
      freeCapPercent: 80,
      freeMaxMinutes: '10'
    })
  })
})
