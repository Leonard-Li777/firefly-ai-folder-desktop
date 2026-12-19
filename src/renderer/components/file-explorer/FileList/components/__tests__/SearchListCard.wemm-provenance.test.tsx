// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen } from '@testing-library/react'
import { SearchListCard, resolveSearchProvenanceBadges } from '../SearchListCard'
import type { FileType } from '../../types'
import { useSearchStore } from '../../../../../stores/search-store'

vi.mock('@app/languages', () => ({
  default: {},
  i18nScope: { activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  t: (key: string, params?: Record<string, unknown>) => {
    if (params && typeof params === 'object') {
      let res = key
      for (const k in params) {
        res = res.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]))
      }
      return res
    }
    return key
  }
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (params && typeof params === 'object') {
        let res = key
        for (const k in params) {
          res = res.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]))
        }
        return res
      }
      return key
    },
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('../../../../common/SystemFileIcon', () => ({
  SystemFileIcon: (props: any) => (
    <div data-testid="system-file-icon" data-path={props.path}>
      ICON
    </div>
  )
}))

vi.mock('../../../common/Toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }
}))

const mockT = (k: string, params?: Record<string, unknown>) => {
  if (!params) return k
  return Object.entries(params).reduce(
    (acc, [key, val]) => acc.replace(new RegExp(`\\{${key}\\}`, 'g'), String(val)),
    k
  )
}

function makeBaseFile(overrides: Partial<FileType> = {}): FileType {
  return {
    name: 'demo.mp4',
    path: 'D:\\videos\\demo.mp4',
    isDirectory: false,
    size: 1024,
    mtime: Date.now(),
    ctime: Date.now(),
    extension: '.mp4',
    category: 'video',
    ...overrides
  }
}

describe('Ticket 03: SearchListCard WeMM Provenance & Stage 3 Badges', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSearchStore.getState().clearGlobalSearch()
    ;(window as any).electronAPI = {
      ...((window as any).electronAPI || {}),
      getFileThumbnail: vi.fn().mockResolvedValue(null)
    }
  })

  it('AC-1: Gemma (0.62) + WeMM (0.79) renders 音画召回 79% and hover tooltip includes both route scores without speech text', () => {
    const file = makeBaseFile({
      matchType: 'semantic',
      similarity: 0.79,
      searchProvenance: {
        activeVectorRoutes: [4, 5],
        gemmaRank: 2,
        gemmaScore: 0.62,
        wemmAvRank: 1,
        wemmAvScore: 0.79
      },
      matchedChunks: [
        {
          chunkIndex: 3,
          startSec: 40,
          endSec: 60,
          similarity: 0.79,
          source: 'wemm_av'
        }
      ]
    })

    const resolved = resolveSearchProvenanceBadges(file, mockT)
    expect(resolved.badges.length).toBeLessThanOrEqual(2)
    expect(resolved.badges[0]?.key).toBe('wemm_av')
    expect(resolved.badges[0]?.label).toContain('79%')
    expect(resolved.badges[0]?.tooltip).toContain('79%')
    expect(resolved.badges[0]?.tooltip).toContain('62%')

    render(
      <SearchListCard
        item={file}
        isSelected={false}
        onItemClick={vi.fn()}
        onItemContextMenu={vi.fn()}
        onItemDoubleClick={vi.fn()}
        formatFileSize={s => `${s || 0} B`}
        searchKeyword="钢琴演奏"
      />
    )

    const wemmBadge = screen.getByTestId('search-provenance-badge-wemm_av')
    expect(wemmBadge.textContent).toContain('音画召回 79%')
    expect(wemmBadge.getAttribute('title')).toContain('62%')
    expect(wemmBadge.getAttribute('title')).toContain('79%')
  })

  it('AC-1: pure Stage 3 lexical hit (stage3Kind=both) renders 画面+台词 with NO percentage and [mm:ss] snippet', () => {
    const file = makeBaseFile({
      matchType: 'content',
      similarity: undefined,
      searchProvenance: {
        activeVectorRoutes: [4],
        stage3TextMatch: {
          kind: 'both',
          startSec: 80,
          endSec: 100,
          snippet: '钢琴独奏现场掌声雷动'
        }
      },
      matchedChunks: [
        {
          chunkIndex: 1,
          startSec: 10,
          endSec: 20,
          similarity: 0.5,
          source: 'gemma'
        },
        {
          chunkIndex: 2,
          startSec: 30,
          endSec: 40,
          similarity: 0.6,
          source: 'chunk_tag',
          tagCode: 'omw.1234.n'
        },
        {
          chunkIndex: 4,
          startSec: 80,
          endSec: 100,
          similarity: 0,
          source: 'stage3_speech',
          stage3Kind: 'both',
          snippet: '钢琴独奏现场掌声雷动'
        }
      ]
    })

    const resolved = resolveSearchProvenanceBadges(file, mockT)
    expect(resolved.badges.some(b => b.key === 'stage3_text')).toBe(true)
    const s3Badge = resolved.badges.find(b => b.key === 'stage3_text')!
    expect(s3Badge.label).toBe('画面+台词')
    expect(s3Badge.label).not.toMatch(/%/)
    expect(s3Badge.tooltip).not.toContain('钢琴独奏现场掌声雷动')

    render(
      <SearchListCard
        item={file}
        isSelected={false}
        onItemClick={vi.fn()}
        onItemContextMenu={vi.fn()}
        onItemDoubleClick={vi.fn()}
        formatFileSize={s => `${s || 0} B`}
        searchKeyword="钢琴"
      />
    )

    const badgeEl = screen.getByTestId('search-provenance-badge-stage3_text')
    expect(badgeEl.textContent).toContain('画面+台词')
    expect(badgeEl.textContent).not.toMatch(/%/)

    const snippetEl = screen.getByTestId('search-stage3-snippet')
    expect(snippetEl.textContent).toContain('[01:20]')
    expect(snippetEl.textContent).toContain('钢琴独奏现场掌声雷动')
  })

  it('AC-1: applies ph-mask to Stage 3 snippet when file.isPrivate === true', () => {
    const file = makeBaseFile({
      isPrivate: true,
      matchType: 'content',
      searchProvenance: {
        activeVectorRoutes: [4],
        stage3TextMatch: {
          kind: 'speech',
          startSec: 15,
          endSec: 30,
          snippet: '私密对话内容不应明文暴露'
        }
      },
      matchedChunks: [
        {
          chunkIndex: 1,
          startSec: 15,
          endSec: 30,
          similarity: 0,
          source: 'stage3_speech',
          stage3Kind: 'speech',
          snippet: '私密对话内容不应明文暴露'
        }
      ]
    })

    render(
      <SearchListCard
        item={file}
        isSelected={false}
        onItemClick={vi.fn()}
        onItemContextMenu={vi.fn()}
        onItemDoubleClick={vi.fn()}
        formatFileSize={s => `${s || 0} B`}
        searchKeyword="私密"
      />
    )

    const snippetEl = screen.getByTestId('search-stage3-snippet')
    expect(snippetEl.className).toContain('ph-mask')
  })
})

describe('Ticket 03: useSearchStore 4-State Epoch Machine', () => {
  beforeEach(() => {
    useSearchStore.getState().clearGlobalSearch()
  })

  it('preserves old status as stale on new epoch Phase 1, updates on Phase 2, rejects out-of-order old epoch, and clears on terminal null', () => {
    const store = useSearchStore.getState()

    // Epoch 1 Phase 2: wave_active degradation
    store.setWemmSearchStatus(
      1,
      {
        activeRoutes: [4],
        degradationReason: 'wave_active',
        waveWorkspaceId: 42
      },
      false
    )
    let state = useSearchStore.getState().wemmSearchStatusState
    expect(state?.requestEpoch).toBe(1)
    expect(state?.stale).toBe(false)
    expect(state?.status?.degradationReason).toBe('wave_active')

    // Epoch 2 Phase 1 (status === undefined, non-terminal): preserves old epoch 1 status as stale
    useSearchStore.getState().setWemmSearchStatus(2, undefined, false)
    state = useSearchStore.getState().wemmSearchStatusState
    expect(state?.requestEpoch).toBe(1)
    expect(state?.pendingEpoch).toBe(2)
    expect(state?.stale).toBe(true)
    expect(state?.status?.degradationReason).toBe('wave_active')

    // Out-of-order late Epoch 1 terminal frame MUST be rejected while Epoch 2 is pending
    useSearchStore.getState().setWemmSearchStatus(1, null, true)
    state = useSearchStore.getState().wemmSearchStatusState
    expect(state?.pendingEpoch).toBe(2)
    expect(state?.status?.degradationReason).toBe('wave_active')

    // Epoch 2 Phase 2: WeMM recovered [4, 5], also resets dismissed flag
    useSearchStore.getState().dismissWemmDegradedBanner()
    expect(useSearchStore.getState().wemmDegradedBannerDismissed).toBe(true)

    useSearchStore.getState().setWemmSearchStatus(
      2,
      {
        activeRoutes: [4, 5],
        degradationReason: undefined
      },
      true
    )
    state = useSearchStore.getState().wemmSearchStatusState
    expect(state?.requestEpoch).toBe(2)
    expect(state?.stale).toBe(false)
    expect(state?.status?.activeRoutes).toEqual([4, 5])
    expect(useSearchStore.getState().wemmDegradedBannerDismissed).toBe(false)

    // Epoch 3 Phase 1 -> terminal cancelled/failed clears stale immediately
    useSearchStore.getState().setWemmSearchStatus(3, undefined, false)
    useSearchStore.getState().setWemmSearchStatus(3, null, true)
    state = useSearchStore.getState().wemmSearchStatusState
    expect(state).toBeNull()
  })
})
