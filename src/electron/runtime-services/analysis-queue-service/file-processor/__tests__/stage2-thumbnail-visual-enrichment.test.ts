import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  shouldEnrichPerceptionFromThumbnail,
  mergeThumbnailPerceptionResult,
  enrichPerceptionFromThumbnailIfNeeded,
  hasStage2ThumbnailVisualOutput
} from '../stage2-thumbnail-visual-enrichment'
import { buildAppliedCapabilities } from '../stage-shared'
import type { AnydocResult } from '../../../system/anydoc-service'

vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => 'gemma_unified'
    })
  }
}))

describe('stage2-thumbnail-visual-enrichment', () => {
  const tempFiles: string[] = []

  afterEach(() => {
    for (const f of tempFiles.splice(0)) {
      try {
        fs.unlinkSync(f)
      } catch {
        // ignore
      }
    }
  })

  function createTempThumb(): string {
    const p = path.join(
      os.tmpdir(),
      `ff-thumb-test-${Date.now()}-${Math.random().toString(36).slice(2)}.webp`
    )
    fs.writeFileSync(p, Buffer.from('RIFF....WEBP'))
    tempFiles.push(p)
    return p
  }

  describe('shouldEnrichPerceptionFromThumbnail', () => {
    it('returns true for 3D/CAD/design/font assets with thumbnail and empty primary visual_tags', () => {
      for (const filePath of [
        '/ws/red_cube_blue_cylinder.step',
        '/ws/curve_geom_plate.igs',
        '/ws/blender_default.blend',
        '/ws/duck.glb',
        '/ws/business_cards_template.idml',
        '/ws/Haru.moc3',
        '/ws/Roboto-Regular.ttf'
      ]) {
        expect(
          shouldEnrichPerceptionFromThumbnail({
            filePath,
            isImage: false,
            isVideo: false,
            resolvedThumbAbsPath: '/cas/thumb.webp',
            anydocResult: {
              content: '',
              assets: [],
              perception: {
                file_path: filePath,
                mime_type: 'application/octet-stream',
                file_size: 100,
                markdown_content: '',
                metadata: {},
                visual_tags: [],
                audio_events: []
              }
            }
          })
        ).toBe(true)
      }
    })

    it('returns false when primary Omni perception already produced visual_tags (e.g. .fig)', () => {
      expect(
        shouldEnrichPerceptionFromThumbnail({
          filePath: '/ws/sample_ui_design.fig',
          isImage: false,
          isVideo: false,
          resolvedThumbAbsPath: '/cas/thumb.webp',
          anydocResult: {
            content: '',
            assets: [],
            perception: {
              file_path: '/ws/sample_ui_design.fig',
              mime_type: 'application/octet-stream',
              file_size: 100,
              markdown_content: '',
              metadata: {},
              visual_tags: [{ tag: 'UI设计', tag_code: 'builtin.ui_design', confidence: 0.9 }],
              audio_events: []
            }
          }
        })
      ).toBe(false)
    })

    it('returns false for standard images, videos, non-visual files, or missing thumbnail', () => {
      expect(
        shouldEnrichPerceptionFromThumbnail({
          filePath: '/ws/photo.jpg',
          isImage: true,
          isVideo: false,
          resolvedThumbAbsPath: '/cas/thumb.webp',
          anydocResult: { content: '', assets: [] }
        })
      ).toBe(false)
      expect(
        shouldEnrichPerceptionFromThumbnail({
          filePath: '/ws/clip.mp4',
          isImage: false,
          isVideo: true,
          resolvedThumbAbsPath: '/cas/thumb.webp',
          anydocResult: { content: '', assets: [] }
        })
      ).toBe(false)
      expect(
        shouldEnrichPerceptionFromThumbnail({
          filePath: '/ws/notes.txt',
          isImage: false,
          isVideo: false,
          resolvedThumbAbsPath: '/cas/thumb.webp',
          anydocResult: { content: '', assets: [] }
        })
      ).toBe(false)
      expect(
        shouldEnrichPerceptionFromThumbnail({
          filePath: '/ws/red_cube_blue_cylinder.step',
          isImage: false,
          isVideo: false,
          resolvedThumbAbsPath: undefined,
          anydocResult: { content: '', assets: [] }
        })
      ).toBe(false)
    })
  })

  describe('mergeThumbnailPerceptionResult', () => {
    it('merges visual_tags, fused_tags, OCR, 5W smart_name/description, and fallback vector while preserving primary metadata', () => {
      const primary: AnydocResult = {
        content: '',
        assets: [],
        metadata: { author: 'CAD_USER', binary_info: { format: 'blend' } },
        perception: {
          file_path: '/ws/blender_default.blend',
          mime_type: 'application/octet-stream',
          file_size: 800000,
          markdown_content: '',
          metadata: { author: 'CAD_USER' },
          author: 'CAD_USER',
          fact_tags: [{ tag: '3D模型', tag_code: 'builtin.3d_model', confidence: 0.9 }],
          visual_tags: [],
          audio_events: [],
          smart_name: '搅拌器不履行责任.blend',
          content_description: '旧的文件名直译描述'
        }
      }
      const thumb: AnydocResult = {
        content: '',
        assets: [],
        ocrText: 'Aa Bb Cc 字体预览',
        perception: {
          file_path: '/cas/thumb.webp',
          mime_type: 'image/webp',
          file_size: 5966,
          markdown_content: '',
          metadata: {},
          ocr_text: 'Aa Bb Cc 字体预览',
          visual_tags: [
            { tag: '3D渲染', tag_code: 'builtin.3d_render', confidence: 0.92 },
            { tag: '立方体', tag_code: 'builtin.cube', confidence: 0.86 }
          ],
          fused_tags: [{ tag: '三维几何体', tag_code: 'builtin.3d_geometry', confidence: 0.88 }],
          smart_name: '灰白3D立方体模型',
          content_description: '包含单个灰色三维立方体的基础建模场景',
          winning_hypothesis: { prompt_text: '3D立方体建模场景', confidence: 0.89 },
          embedding_dense: [0.1, 0.2, 0.3],
          embedding_encoder_id: 'clip-v1',
          content_rating: 'safe',
          audio_events: []
        }
      }

      const res = mergeThumbnailPerceptionResult({
        anydocResult: primary,
        thumbResult: thumb,
        contentResult: {
          content: '',
          metadata: { author: 'CAD_USER', one_sentence_desc: '旧描述', smart_name: '旧名' }
        },
        nsfwEffectivelyEnabled: true
      })

      expect(res.enriched).toBe(true)
      expect(res.anydocResult.perception?.visual_tags).toHaveLength(2)
      expect(res.anydocResult.perception?.fused_tags).toHaveLength(1)
      expect(res.anydocResult.perception?.fact_tags).toHaveLength(1)
      expect(res.anydocResult.perception?.author).toBe('CAD_USER')
      expect(res.anydocResult.perception?.smart_name).toBe('灰白3D立方体模型')
      expect(res.anydocResult.perception?.content_description).toBe(
        '包含单个灰色三维立方体的基础建模场景'
      )
      expect(res.contentResult.metadata.one_sentence_desc).toBeUndefined()
      expect(res.contentResult.metadata.smart_name).toBe('灰白3D立方体模型')
      expect(res.contentResult.metadata.content_rating).toBe('safe')
      expect(res.anydocResult.ocrText).toBe('Aa Bb Cc 字体预览')
      expect(res.contentResult.content).toBe('Aa Bb Cc 字体预览')
      expect(res.anydocResult.perception?.embedding_dense).toEqual([0.1, 0.2, 0.3])
      expect(res.anydocResult.perception?.embedding_encoder_id).toBe('clip-v1')
    })

    it('does not overwrite primary vector or existing non-empty content, and omits NSFW when disabled', () => {
      const primary: AnydocResult = {
        content: 'ISO-10303-21; HEADER; ...',
        assets: [],
        perception: {
          file_path: '/ws/red_cube_blue_cylinder.step',
          mime_type: 'text/plain',
          file_size: 18000,
          markdown_content: 'ISO-10303-21; HEADER; ...',
          metadata: {},
          visual_tags: [],
          audio_events: [],
          vector_saved: true
        }
      }
      const thumb: AnydocResult = {
        content: '',
        assets: [],
        ocrText: 'STEP CAD',
        perception: {
          file_path: '/cas/thumb.webp',
          mime_type: 'image/webp',
          file_size: 8012,
          markdown_content: '',
          metadata: {},
          visual_tags: [{ tag: 'CAD模型', tag_code: 'builtin.cad_model', confidence: 0.91 }],
          embedding_dense: [0.9, 0.8],
          content_rating: 'safe',
          nsfw_tags: ['none'],
          audio_events: []
        }
      }

      const res = mergeThumbnailPerceptionResult({
        anydocResult: primary,
        thumbResult: thumb,
        contentResult: { content: 'ISO-10303-21; HEADER; ...', metadata: {} },
        nsfwEffectivelyEnabled: false
      })

      expect(res.enriched).toBe(true)
      expect(res.contentResult.content).toBe('ISO-10303-21; HEADER; ...')
      expect(res.anydocResult.ocrText).toBe('STEP CAD')
      expect(res.anydocResult.perception?.embedding_dense).toBeUndefined()
      expect(res.contentResult.metadata.content_rating).toBeUndefined()
      expect(res.contentResult.metadata.nsfw_tags).toBeUndefined()
    })
  })

  describe('enrichPerceptionFromThumbnailIfNeeded', () => {
    it('calls perceiveFn with thumbnail path and merges visual tags cleanly', async () => {
      const thumbPath = createTempThumb()
      const perceiveFn = vi.fn().mockResolvedValue({
        content: '',
        assets: [],
        perception: {
          file_path: thumbPath,
          mime_type: 'image/webp',
          file_size: 12,
          markdown_content: '',
          metadata: {},
          visual_tags: [{ tag: '三维模型', tag_code: 'builtin.3d_model', confidence: 0.93 }],
          smart_name: '红色方块与蓝色圆柱CAD模型',
          content_description: '包含红色立方体与蓝色圆柱体的三维CAD装配体',
          audio_events: []
        }
      } satisfies AnydocResult)

      const out = await enrichPerceptionFromThumbnailIfNeeded({
        filePath: '/ws/red_cube_blue_cylinder.step',
        itemName: 'red_cube_blue_cylinder.step',
        isImage: false,
        isVideo: false,
        resolvedThumbAbsPath: thumbPath,
        anydocResult: { content: 'ISO-10303', assets: [] },
        contentResult: { content: 'ISO-10303', metadata: {} },
        language: 'zh-CN',
        enableImageOcr: true,
        ocrModelSize: 'small',
        nsfwEffectivelyEnabled: false,
        faceEffectivelyEnabled: false,
        skip5wSynthesis: false,
        perceiveFn
      })

      expect(perceiveFn).toHaveBeenCalledTimes(1)
      expect(perceiveFn).toHaveBeenCalledWith(
        thumbPath,
        expect.objectContaining({
          enableVisualTags: true,
          generateThumbnail: false,
          enableAudioTranscript: false,
          enableTextAnalysis: false,
          skip5wSynthesis: false
        })
      )
      expect(perceiveFn.mock.calls[0][1].fileFingerprint).toBeUndefined()
      expect(out.enriched).toBe(true)
      expect(out.anydocResult.perception?.visual_tags).toHaveLength(1)
      expect(out.anydocResult.perception?.smart_name).toBe('红色方块与蓝色圆柱CAD模型')
    })

    it('gracefully degrades on non-abort perceive error', async () => {
      const thumbPath = createTempThumb()
      const perceiveFn = vi.fn().mockRejectedValue(new Error('omni busy'))

      const out = await enrichPerceptionFromThumbnailIfNeeded({
        filePath: '/ws/blender_default.blend',
        itemName: 'blender_default.blend',
        isImage: false,
        isVideo: false,
        resolvedThumbAbsPath: thumbPath,
        anydocResult: { content: '', assets: [] },
        contentResult: { content: '', metadata: {} },
        language: 'zh-CN',
        enableImageOcr: true,
        ocrModelSize: 'small',
        nsfwEffectivelyEnabled: false,
        faceEffectivelyEnabled: false,
        skip5wSynthesis: false,
        perceiveFn
      })

      expect(out.enriched).toBe(false)
    })
  })

  describe('hasStage2ThumbnailVisualOutput & buildAppliedCapabilities', () => {
    it('sets visualTagsApplied=true in Stage 2 for .fig and enriched .step/.blend with thumbnail', () => {
      const hasOutput = hasStage2ThumbnailVisualOutput({
        filePath: '/ws/sample_ui_design.fig',
        isImage: false,
        isVideo: false,
        hasThumbnail: true,
        anydocResult: {
          content: '',
          assets: [],
          perception: {
            file_path: '/ws/sample_ui_design.fig',
            mime_type: 'application/octet-stream',
            file_size: 100,
            markdown_content: '',
            metadata: {},
            visual_tags: [{ tag: 'UI设计', tag_code: 'builtin.ui_design', confidence: 0.9 }],
            audio_events: []
          }
        }
      })
      expect(hasOutput).toBe(true)

      const caps = buildAppliedCapabilities({
        ocrModelSize: 'small',
        asrEffectivelyEnabled: false,
        enableOfficeCover: true,
        analysisStage: 2,
        isImage: false,
        isVideo: false,
        videoVisualAnalysisEnabled: false,
        nsfwEffectivelyEnabled: true,
        hasThumbnail: true,
        hasRendererThumbnailVisualOutput: hasOutput
      })
      expect(caps.visualTagsApplied).toBe(true)
      expect(caps.nsfwApplied).toBe(true)
    })

    it('keeps visualTagsApplied=false when thumbnail is missing or visual output is empty', () => {
      expect(
        hasStage2ThumbnailVisualOutput({
          filePath: '/ws/red_cube_blue_cylinder.step',
          isImage: false,
          isVideo: false,
          hasThumbnail: false,
          anydocResult: { content: '', assets: [] }
        })
      ).toBe(false)

      expect(
        hasStage2ThumbnailVisualOutput({
          filePath: '/ws/red_cube_blue_cylinder.step',
          isImage: false,
          isVideo: false,
          hasThumbnail: true,
          anydocResult: {
            content: 'ISO-10303',
            assets: [],
            perception: {
              file_path: '/ws/red_cube_blue_cylinder.step',
              mime_type: 'text/plain',
              file_size: 100,
              markdown_content: '',
              metadata: {},
              visual_tags: [],
              audio_events: []
            }
          }
        })
      ).toBe(false)
    })
  })
})
