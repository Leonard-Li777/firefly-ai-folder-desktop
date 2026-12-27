import { describe, expect, it } from 'vitest'
import {
  buildChunkSliceGroups,
  buildTimelineRepresentativeTags,
  type AggregatedVideoChunkTag
} from '../VideoChunkTagTimeline'

describe('VideoChunkTagTimeline cross-source (tagCode, source) handling', () => {
  it('retains visual and decision_text tags with same tagCode in the same 1s bucket and orders visual first', () => {
    const tags: AggregatedVideoChunkTag[] = [
      {
        tagCode: 'budget',
        tagName: 'Budget',
        viaParentCode: null,
        source: 'decision_text',
        frequency: 1,
        maxConfidence: 0.95,
        firstStartSec: 10.2,
        timestamps: [{ chunkIndex: 1_000_000, startSec: 10.2, endSec: 20, confidence: 0.95 }]
      },
      {
        tagCode: 'budget',
        tagName: 'Budget',
        viaParentCode: null,
        source: 'visual',
        frequency: 1,
        maxConfidence: 0.72,
        firstStartSec: 10.5,
        timestamps: [{ chunkIndex: 2, startSec: 10.5, endSec: 15, confidence: 0.72 }]
      }
    ]

    const slices = buildChunkSliceGroups(tags)
    expect(slices).toHaveLength(1)
    expect(slices[0].tags).toHaveLength(2)
    // Visual must always appear before decision_text even when decision_text has higher confidence
    expect(slices[0].tags[0].source).toBe('visual')
    expect(slices[0].tags[1].source).toBe('decision_text')

    const reps = buildTimelineRepresentativeTags(slices)
    expect(reps).toHaveLength(1)
    expect(reps[0].source).toBe('decision_text')
  })
})
