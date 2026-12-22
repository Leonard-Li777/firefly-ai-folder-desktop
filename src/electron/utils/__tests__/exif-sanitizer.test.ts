import { describe, expect, it } from 'vitest'
import {
  NSFW_PERCEPTION_PIPELINE_VERSION,
  extractPerceptionSnapshot,
  mergePerceptionIntoContentMeta,
  readPerceptionFromContentMeta,
  sanitizePureFileExif,
  stripAnalysisFieldsInPlace
} from '../exif-sanitizer'

describe('exif-sanitizer', () => {
  it('sanitizePureFileExif 仅保留 exiftool 与文件原生元数据，彻底剔除所有分析与感知产物', () => {
    const dirty = {
      // 文件原生 / exiftool 元数据（必须保留）
      Make: 'Sony',
      Model: 'ILCE-7M4',
      ImageWidth: 967,
      ImageHeight: 544,
      Duration: '0:03:32',
      MIMEType: 'video/mp4',
      AudioSampleRate: 44100,
      Encoder: 'Lavf58.20.100',
      Description: 'exiftool 原生描述',
      Keywords: 'exiftool 原生关键词',
      // 嵌套原生容器（应展平到顶层且不残留 exiftool.* / video.* / magika.*）
      exiftool: { MajorBrand: 'isom' },
      video: { duration_seconds: 212, duration_formatted: '00:03:32' },
      magika: { label: 'mp4', mime_type: 'video/mp4' },
      // AI / Omni 分析产物（必须彻底剥离）
      visual_tags: ['露骨性行为', '色情', 'R-18'],
      fused_tags: ['露骨性行为', '燃烧'],
      fused_tags_authoritative: true,
      clip_high_confidence_tags: ['马', '骑马'],
      audio_events: ['custom.audio.techno'],
      visual_tags_provenance: { 鼻羁: 'visual', 流畅360P: 'physical' },
      nsfw_tags: ['R-18', '色情'],
      sensitive_types: ['色情'],
      content_rating: 'r18',
      nsfw_completeness: 'complete',
      security_level: '保密',
      mosaic_level: 2,
      mosaic_detail: '无码',
      has_mosaic: true,
      mosaic_status: 'heavy',
      watermark_detail: '有水印',
      has_watermark: true,
      winning_hypothesis: { prompt_text: 'test' },
      smart_name: '[视频]测试',
      description: '[LGOGDTAEL] AI 摘要描述',
      structured_summary: { what: '骑马' },
      keywords: ['燃烧', '骑马'],
      name_slots: { topic: '骑马' },
      origin_source: '本地创建',
      text_stats: { chars: 120 },
      ocr_pages_processed: 2,
      asr: '转录文本',
      detected_language: 'zh',
      extractor: 'omni',
      video_truncated: false,
      audio_truncated: false,
      embedding_dense: [0.1, 0.2]
    }

    const clean = sanitizePureFileExif(dirty)
    expect(clean).toEqual({
      Make: 'Sony',
      Model: 'ILCE-7M4',
      ImageWidth: 967,
      ImageHeight: 544,
      Duration: '0:03:32',
      MIMEType: 'video/mp4',
      AudioSampleRate: 44100,
      Encoder: 'Lavf58.20.100',
      Description: 'exiftool 原生描述',
      Keywords: 'exiftool 原生关键词',
      MajorBrand: 'isom',
      duration_seconds: 212,
      duration_formatted: '00:03:32'
    })
  })

  it('extractPerceptionSnapshot 与 mergePerceptionIntoContentMeta 保留 meta 既有字段并在 replace=true 时清空旧感知残留', () => {
    const existingMeta = JSON.stringify({
      naming_template_id: 'tpl_1',
      perception: {
        content_rating: 'r18',
        nsfw_tags: ['R-18', '色情'],
        visual_tags: ['露骨性行为']
      }
    })

    const freshSnapshot = extractPerceptionSnapshot({
      ImageWidth: 967,
      visual_tags: ['骑马', '燃烧'],
      fused_tags: ['燃烧'],
      nsfw_tags: [],
      sensitive_types: [],
      nsfw_completeness: 'partial',
      has_audio_stream: true
    })

    expect(freshSnapshot.ImageWidth).toBeUndefined()
    expect(freshSnapshot.content_rating).toBeUndefined()

    const replaced = mergePerceptionIntoContentMeta(existingMeta, freshSnapshot, true)
    const parsed = JSON.parse(replaced)
    expect(parsed.naming_template_id).toBe('tpl_1')
    expect(readPerceptionFromContentMeta(replaced)).toEqual({
      visual_tags: ['骑马', '燃烧'],
      fused_tags: ['燃烧'],
      nsfw_tags: [],
      sensitive_types: [],
      nsfw_completeness: 'partial',
      has_audio_stream: true
    })
  })

  it('stripAnalysisFieldsInPlace 原地剥离分析产物并保留原生字段', () => {
    const meta: Record<string, any> = {
      ImageWidth: 1920,
      Duration: '0:03:32',
      visual_tags: ['骑马'],
      visual_tags_provenance: { 骑马: 'visual' },
      nsfw_tags: ['R-18'],
      audio_events: ['custom.audio.techno']
    }
    stripAnalysisFieldsInPlace(meta)
    expect(meta).toEqual({
      ImageWidth: 1920,
      Duration: '0:03:32'
    })
  })

  it('PERCEPTION_META_KEYS 白名单完整保留 pipeline_version，且 sanitizePureFileExif 剥离之防止泄露至 exif', () => {
    const rawMetadata = {
      ImageWidth: 1024,
      content_rating: 'r18',
      nsfw_tags: ['R-18', '二次元色情'],
      pipeline_version: NSFW_PERCEPTION_PIPELINE_VERSION
    }

    const pureExif = sanitizePureFileExif(rawMetadata)
    expect(pureExif).toEqual({ ImageWidth: 1024 })
    expect(pureExif?.pipeline_version).toBeUndefined()

    const snapshot = extractPerceptionSnapshot(rawMetadata)
    expect(snapshot.pipeline_version).toBe(NSFW_PERCEPTION_PIPELINE_VERSION)

    const merged = mergePerceptionIntoContentMeta(
      JSON.stringify({ naming_template_id: 'tpl_2' }),
      snapshot,
      true
    )
    const perception = readPerceptionFromContentMeta(merged)
    expect(perception.pipeline_version).toBe(NSFW_PERCEPTION_PIPELINE_VERSION)
    expect(perception.nsfw_tags).toEqual(['R-18', '二次元色情'])
  })
})
