// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { SettingsCategory } from '@firefly/types'

vi.mock('@app/languages', () => ({
  t: (str: string) => str,
  default: { t: (str: string) => str }
}))

vi.mock('../../../common/Toast', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn()
  }
}))

import { CandidatesView } from '../components/CandidatesView'
import { useSettingsStore } from '../../../../stores/settings-store'
import { useEngineStore } from '../../../../stores/engine-store'

describe('CandidatesView 生成式引擎不可用引导', () => {
  beforeEach(() => {
    useSettingsStore.setState({
      config: { aiServiceMode: 'local' } as any,
      getConfigValue: ((key: string) => (key === 'AI_SERVICE_MODE' ? 'local' : undefined)) as any,
      openSettings: vi.fn()
    } as any)
    useEngineStore.setState({
      snapshot: null
    } as any)
  })

  it('本地生成式引擎未安装模型（needs_model）时，展示启用萤核AI引擎或云端AI引擎的友好引导卡而非失败报错卡', () => {
    const openSettingsSpy = vi.fn()
    useSettingsStore.setState({ openSettings: openSettingsSpy } as any)
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        backend: 'cuda',
        modelCount: 0,
        hasInstalledEngines: true,
        setupState: 'needs_model',
        raw: { status: 'stopped' }
      }
    })

    const onSwitchToExternalAi = vi.fn()
    render(
      <CandidatesView
        candidates={[]}
        isLoading={false}
        organizeMode="fine-organize"
        onSelectCandidate={vi.fn()}
        onRegenerate={vi.fn()}
        onSwitchToExternalAi={onSwitchToExternalAi}
      />
    )

    expect(screen.getByTestId('candidates-engine-unavailable-card')).toBeTruthy()
    expect(screen.getByText('请先启用生成式 AI 引擎')).toBeTruthy()
    expect(screen.getByText(/萤核AI引擎.*云端AI引擎/)).toBeTruthy()
    expect(screen.queryByText('推荐方案生成失败')).toBeNull()

    fireEvent.click(screen.getByText('前往设置'))
    expect(openSettingsSpy).toHaveBeenCalledWith(SettingsCategory.AI_ENGINE_CONFIG)
  })

  it('生成式引擎就绪但确实未生成候选方案时，保留原有「推荐方案生成失败」兜底卡', () => {
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        backend: 'cuda',
        modelCount: 1,
        hasInstalledEngines: true,
        setupState: 'ready',
        raw: { status: 'ready' }
      }
    })

    render(
      <CandidatesView
        candidates={[]}
        isLoading={false}
        organizeMode="fine-organize"
        onSelectCandidate={vi.fn()}
        onRegenerate={vi.fn()}
      />
    )

    expect(screen.queryByTestId('candidates-engine-unavailable-card')).toBeNull()
    expect(screen.getByText('推荐方案生成失败')).toBeTruthy()
  })
})
