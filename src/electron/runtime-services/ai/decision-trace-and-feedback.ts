/**
 * Decision Trace & User Feedback Thin Re-Export Facade (Open-Core Shell)
 *
 * 核心实现归属 Pro 私有仓 `@pro/decision/decision-trace-and-feedback`
 * （Lite 社区版自动降级至 `src/shared/pro-stub/decision/decision-trace-and-feedback.ts`）。
 */

export {
  DECISION_TRACE_SCHEMA_VERSION,
  DECISION_TRACE_MAX_UTF8_BYTES,
  MAX_REJECTED_FOLDER_IDS,
  SHORT_HEX_PREFIX_LEN,
  normalizeShortHex12,
  serializeDecisionTrace,
  parseVirtualDirectoryFileMeta,
  isUserAssignedMeta,
  isUserAssignedBy,
  isLegacyUnknownMeta,
  mergeRejectedFolderIds,
  patchVirtualDirectoryFileMeta,
  UserFeedbackStore
} from '@pro/decision/decision-trace-and-feedback'

export type {
  VirtualDirectoryAssignedBy,
  DecisionTrace,
  SerializedDecisionTraceResult,
  VirtualDirectoryFileMeta,
  VirtualDirectoryFileMetaPatch,
  PatchMetaOptions,
  UserFeedbackFileEntry,
  UserFeedbackWorkspaceBucket,
  UserFeedbackDocument
} from '@pro/decision/decision-trace-and-feedback'
