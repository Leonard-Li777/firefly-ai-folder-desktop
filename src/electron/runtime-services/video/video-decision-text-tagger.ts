/**
 * Video Timeline `decision_text` Segment Tagging Thin Re-Export Facade (Open-Core Shell)
 *
 * 核心算法实现归属 Pro 私有仓 `@pro/decision/video-decision-text-tagger`
 * （Lite 社区版自动降级至 `src/shared/pro-stub/decision/video-decision-text-tagger.ts`）。
 */

export {
  VIDEO_DECISION_TEXT_TAG_BATCH_SIZE,
  loadStage3TextSegments,
  replaceDecisionTextChunkTagsInDb,
  tagVideoTextSegmentsWithDecision
} from '@pro/decision/video-decision-text-tagger'

export type {
  VideoTextSegmentInput,
  VideoDecisionCandidateTag,
  DecisionTextChunkTagWriteRow,
  TagVideoTextSegmentsOptions,
  TagVideoTextSegmentsResult
} from '@pro/decision/video-decision-text-tagger'
