/**
 * Decision Trace & User Feedback CE 存根（`@pro/decision/decision-trace-and-feedback`）
 *
 * 与 Pro 版保持完全对称的导出符号与类型签名；开源社区版保守直通。
 */

import type {
  DECISION_ESCAPE_OPTION_KEY,
  DecisionRouteAction,
  DecisionRuntimeTier
} from '@runtime/ai/decision-runtime-port'

export const DECISION_TRACE_SCHEMA_VERSION = 2 as const
export const DECISION_TRACE_MAX_UTF8_BYTES = 300 as const
export const MAX_REJECTED_FOLDER_IDS = 20 as const
export const SHORT_HEX_PREFIX_LEN = 12 as const

export type VirtualDirectoryAssignedBy =
  | 'user_drag'
  | 'user_confirm'
  | 'decision_auto'
  | 'cosine_fallback'

export interface DecisionTrace {
  traceSchemaVersion: number
  route: DecisionRouteAction
  tier: DecisionRuntimeTier
  baseProbability: number
  selectedId: string | typeof DECISION_ESCAPE_OPTION_KEY
  baseSelectedId?: string | typeof DECISION_ESCAPE_OPTION_KEY
  priorFlipped?: boolean
  stateTruncated?: boolean
  candidateTruncated: boolean
  effectivePriorHash?: string
  calibrationVersion?: string
  effectiveDistSource?: 'smoothed' | 'postPrior' | 'raw'
  timestampMs?: number
}

export interface SerializedDecisionTraceResult {
  trace: DecisionTrace
  json: string
  byteLength: number
  droppedFields: string[]
}

export interface VirtualDirectoryFileMeta {
  assignedBy?: VirtualDirectoryAssignedBy
  rejectedFolderIds?: string[]
  decisionTrace?: DecisionTrace
  [key: string]: unknown
}

export interface VirtualDirectoryFileMetaPatch {
  assignedBy?: VirtualDirectoryAssignedBy
  addRejectedFolderIds?: readonly string[]
  clearRejectedFolderIds?: readonly string[]
  decisionTrace?: DecisionTrace | null
  extraFields?: Record<string, unknown>
}

export interface PatchMetaOptions {
  currentMetaJson?: string | null
  patch: VirtualDirectoryFileMetaPatch
  allowOverwriteUserAssigned?: boolean
}

export interface UserFeedbackFileEntry {
  confirmedFolderId?: string
  rejectedFolderIds: string[]
  updatedAt: number
}

export interface UserFeedbackWorkspaceBucket {
  files: Record<string, UserFeedbackFileEntry>
}

export interface UserFeedbackDocument {
  schemaVersion: number
  workspaces: Record<string, UserFeedbackWorkspaceBucket>
}

export function normalizeShortHex12(value?: string | null): string {
  if (!value) return ''
  return value.trim().slice(0, SHORT_HEX_PREFIX_LEN)
}

export function serializeDecisionTrace(trace: DecisionTrace): SerializedDecisionTraceResult {
  const json = JSON.stringify(trace)
  return {
    trace,
    json,
    byteLength: Buffer.byteLength(json, 'utf8'),
    droppedFields: []
  }
}

export function parseVirtualDirectoryFileMeta(rawMeta?: string | null): VirtualDirectoryFileMeta {
  if (!rawMeta) return {}
  try {
    const parsed = JSON.parse(rawMeta)
    return parsed && typeof parsed === 'object' ? (parsed as VirtualDirectoryFileMeta) : {}
  } catch {
    return {}
  }
}

export function isUserAssignedMeta(meta: VirtualDirectoryFileMeta | null | undefined): boolean {
  return meta?.assignedBy === 'user_drag' || meta?.assignedBy === 'user_confirm'
}

export function isUserAssignedBy(assignedBy?: VirtualDirectoryAssignedBy | null): boolean {
  return assignedBy === 'user_drag' || assignedBy === 'user_confirm'
}

export function isLegacyUnknownMeta(meta: VirtualDirectoryFileMeta | null | undefined): boolean {
  return !meta || !meta.assignedBy
}

export function mergeRejectedFolderIds(
  existing: readonly string[] | undefined,
  toAdd: readonly string[] | undefined,
  toRemove?: readonly string[]
): string[] {
  const removeSet = new Set(toRemove ?? [])
  const merged = new Set<string>()
  for (const id of existing ?? []) {
    if (!removeSet.has(id)) merged.add(id)
  }
  for (const id of toAdd ?? []) {
    if (!removeSet.has(id)) merged.add(id)
  }
  return Array.from(merged).slice(0, MAX_REJECTED_FOLDER_IDS)
}

export function patchVirtualDirectoryFileMeta(options: PatchMetaOptions): {
  meta: VirtualDirectoryFileMeta
  json: string
  skippedUserProtected: boolean
  traceWriteFailed: boolean
} {
  const current = parseVirtualDirectoryFileMeta(options.currentMetaJson)
  return {
    meta: current,
    json: JSON.stringify(current),
    skippedUserProtected: false,
    traceWriteFailed: false
  }
}

export class UserFeedbackStore {
  constructor(_filePath: string) {}

  async load(): Promise<UserFeedbackDocument> {
    return { schemaVersion: 1, workspaces: {} }
  }

  async recordConfirm(
    _workspaceId: string | number,
    _fileId: string | number,
    _folderId: string
  ): Promise<void> {}

  async recordReject(
    _workspaceId: string | number,
    _fileId: string | number,
    _folderId: string
  ): Promise<void> {}

  async getEntry(
    _workspaceId: string | number,
    _fileId: string | number
  ): Promise<UserFeedbackFileEntry | null> {
    return null
  }
}
