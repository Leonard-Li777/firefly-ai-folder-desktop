import { describe, expect, it } from 'vitest'
import {
  extractPerceptionSnapshot,
  mergePerceptionIntoContentMeta,
  readPerceptionFromContentMeta,
  sanitizePureFileExif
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
      // AI / Omni 分析产物（必须彻底剥离）
      visual_tags: ['露骨性行为', '色情', 'R-18'],
      fused_tags: ['露骨性行为', '燃烧'],
      visual_tag_provenance: { 露骨性行为: 'nsfw' },
      nsfw_tags: ['R-18', '色情'],
      sensitive_types: ['色情'],
      content_rating: 'r18',
      nsfw_completeness: 'complete',
      security_level: '保密',
      mosaic_level: 2,
      has_mosaic: true,
      mosaic_status: 'heavy',
      has_watermark: true,
      winning_hypothesis: { prompt_text: 'test' },
      smart_name: '[视频]测试',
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
      Encoder: 'Lavf58.20.100'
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
})
