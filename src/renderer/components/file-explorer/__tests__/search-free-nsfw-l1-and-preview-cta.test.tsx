import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import {
  DIMENSION_CODES,
  SENSITIVE_SUB_DIMENSION_CODES,
  SENSITIVE_TAG_CODES,
  concept,
  isSensitiveSubDimensionCode,
  isSubLevelSensitiveTag
} from '@firefly/shared'
import { isIpcChannelAllowedInEdition } from '../../../../electron/main/ipc/edition-guard'

import { withEditionOverride } from '../../../../shared/edition'

const mockState = vi.hoisted(() => ({
  openExternalLink: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@app/languages', () => ({
  t: (key: string) => key
}))

vi.mock('../../../lib/external-link', () => ({
  openExternalLink: (...args: any[]) => mockState.openExternalLink(...args)
}))

import { PreviewToolbar } from '../PreviewToolbar'

describe('search_free: NSFW multi-level tag filtering, edition guard & PreviewToolbar CTA', () => {
  beforeEach(() => {
    mockState.openExternalLink.mockClear()
    ;(window as any).electronAPI = {
      getFileAnalysisResult: vi.fn().mockResolvedValue(null),
      onAnalysisQueueUpdated: vi.fn().mockReturnValue(() => {}),
      preview: { openNewWindow: vi.fn() },
      utils: { openFileWithDefaultApp: vi.fn(), launchExternalDeepLink: vi.fn() }
    }
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('keeps L1 sensitive tags and filters out all L2/L3/L4+ sensitive sub-level tags', () => {
    // 1. Sub-dimension transitive closure covers L2, L3, L4+
    expect(isSensitiveSubDimensionCode(DIMENSION_CODES.SENSITIVE_CONTENT)).toBe(false)
    expect(isSensitiveSubDimensionCode(concept('色情分级'))).toBe(true)
    expect(isSensitiveSubDimensionCode(DIMENSION_CODES.BLOODY_SUBDIVISION)).toBe(true)
    expect(isSensitiveSubDimensionCode(DIMENSION_CODES.POLITICAL_SUBDIVISION)).toBe(true)
    expect(isSensitiveSubDimensionCode(DIMENSION_CODES.VIOLATION_SUBDIVISION)).toBe(true)
    expect(isSensitiveSubDimensionCode(DIMENSION_CODES.PORNOGRAPHY_SUBGENRES)).toBe(true)
    expect(isSensitiveSubDimensionCode(DIMENSION_CODES.PHYSIOLOGICAL_BREAKDOWN_OF_DESIRE)).toBe(
      true
    )
    expect(SENSITIVE_SUB_DIMENSION_CODES.size).toBeGreaterThanOrEqual(6)

    // 2. L1 sensitive categories under SENSITIVE_CONTENT are kept
    for (const l1Code of SENSITIVE_TAG_CODES) {
      expect(
        isSubLevelSensitiveTag({
          tagCode: l1Code,
          viaParentCode: DIMENSION_CODES.SENSITIVE_CONTENT
        })
      ).toBe(false)
    }

    // 3. L2 / L3 / L4+ sensitive sub-tags are filtered out
    expect(
      isSubLevelSensitiveTag({
        tagCode: concept('软色情'),
        viaParentCode: concept('色情分级')
      })
    ).toBe(true)
    expect(
      isSubLevelSensitiveTag({
        tagCode: concept('露骨性行为'),
        viaParentCode: DIMENSION_CODES.PHYSIOLOGICAL_BREAKDOWN_OF_DESIRE
      })
    ).toBe(true)
    // Even without viaParentCode (e.g. nsfwHighConfidenceTags), intrinsic parent catches it
    expect(
      isSubLevelSensitiveTag({
        tagCode: concept('露骨性行为')
      })
    ).toBe(true)
    expect(
      isSubLevelSensitiveTag({
        tagCode: concept('断头斩首'),
        viaParentCode: DIMENSION_CODES.BLOODY_SUBDIVISION
      })
    ).toBe(true)
    // Deep materialized codePath beyond /builtin.sensitive_content/<L1> is filtered out
    expect(
      isSubLevelSensitiveTag({
        tagCode: 'custom.deep_sub',
        codePath: `/${DIMENSION_CODES.SENSITIVE_CONTENT}/${concept('色情')}/custom.deep_sub`
      })
    ).toBe(true)

    // 4. Normal non-sensitive tags are unaffected
    expect(
      isSubLevelSensitiveTag({
        tagCode: concept('图片'),
        viaParentCode: DIMENSION_CODES.FILE_TYPE
      })
    ).toBe(false)
  })

  it('allows nsfw and perception-nsfw IPC channels in search_free edition guard', () => {
    expect(isIpcChannelAllowedInEdition('nsfw:check', 'search_free')).toBe(true)
    expect(isIpcChannelAllowedInEdition('perception-nsfw:status', 'search_free')).toBe(true)
  })

  it('replaces preview title with clickable official-website CTA when file has sensitive tags in search_free', async () => {
    ;(window as any).electronAPI.getFileAnalysisResult = vi.fn().mockResolvedValue({
      dimensionTags: [
        {
          dimension: DIMENSION_CODES.SENSITIVE_CONTENT,
          level: 1,
          tags: [{ id: concept('涉政'), name: '涉政' }]
        }
      ]
    })

    const g = globalThis as Record<string, unknown>
    const prevEdition = g.__FIREFLY_EDITION__
    g.__FIREFLY_EDITION__ = 'search_free'
    try {
      render(
        <PreviewToolbar
          pageId="analyzed-directory"
          filePath={'D:\\docs\\sensitive.txt'}
          fileName="sensitive.txt"
          showSwitch={false}
          showRawText={false}
          onToggleRawText={vi.fn()}
        />
      )

      const cta = await screen.findByTestId('search-free-sensitive-classification-cta')
      expect(cta.textContent).toBe('需要精细化敏感内容分类？')
      expect(screen.queryByTestId('preview-toolbar-filename')).toBeNull()

      fireEvent.click(cta)
      expect(mockState.openExternalLink).toHaveBeenCalledTimes(1)
      expect(mockState.openExternalLink.mock.calls[0][0]).toMatch(
        /^https:\/\/(aifolder\.iocn\.cn|www\.aifolder\.net)\/\?utm_source=firefly_alight&utm_medium=upgrade_banner$/
      )
    } finally {
      if (prevEdition === undefined) delete g.__FIREFLY_EDITION__
      else g.__FIREFLY_EDITION__ = prevEdition
    }
  })

  it('keeps original filename in search_free when file has no sensitive tags', async () => {
    ;(window as any).electronAPI.getFileAnalysisResult = vi.fn().mockResolvedValue({
      dimensionTags: [
        {
          dimension: DIMENSION_CODES.FILE_TYPE,
          level: 1,
          tags: [{ id: concept('图片'), name: '图片' }]
        }
      ]
    })

    const g = globalThis as Record<string, unknown>
    const prevEdition = g.__FIREFLY_EDITION__
    g.__FIREFLY_EDITION__ = 'search_free'
    try {
      render(
        <PreviewToolbar
          pageId="analyzed-directory"
          filePath={'D:\\docs\\normal.txt'}
          fileName="normal.txt"
          showSwitch={false}
          showRawText={false}
          onToggleRawText={vi.fn()}
        />
      )

      await waitFor(() => {
        expect((window as any).electronAPI.getFileAnalysisResult).toHaveBeenCalledWith(
          'D:\\docs\\normal.txt'
        )
      })
      expect(screen.getByTestId('preview-toolbar-filename').textContent).toBe('normal.txt')
      expect(screen.queryByTestId('search-free-sensitive-classification-cta')).toBeNull()
    } finally {
      if (prevEdition === undefined) delete g.__FIREFLY_EDITION__
      else g.__FIREFLY_EDITION__ = prevEdition
    }
  })

  it('keeps original filename in full edition even when file has sensitive tags', () => {
    const getResultSpy = vi.fn().mockResolvedValue({
      dimensionTags: [
        {
          dimension: DIMENSION_CODES.SENSITIVE_CONTENT,
          level: 1,
          tags: [{ id: concept('色情'), name: '色情' }]
        }
      ]
    })
    ;(window as any).electronAPI.getFileAnalysisResult = getResultSpy

    withEditionOverride('full', () => {
      render(
        <PreviewToolbar
          pageId="analyzed-directory"
          filePath={'D:\\docs\\sensitive.txt'}
          fileName="sensitive.txt"
          showSwitch={false}
          showRawText={false}
          onToggleRawText={vi.fn()}
        />
      )
    })

    expect(screen.getByTestId('preview-toolbar-filename').textContent).toBe('sensitive.txt')
    expect(screen.queryByTestId('search-free-sensitive-classification-cta')).toBeNull()
    expect(getResultSpy).not.toHaveBeenCalled()
  })
})
