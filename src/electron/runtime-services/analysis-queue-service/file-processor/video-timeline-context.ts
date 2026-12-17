import fs from 'node:fs'
import {
  CONTROLLED_CONCEPTS,
  CONTROLLED_CONCEPT_DETAILS,
  DIMENSION_CODES,
  LogCategory,
  concept,
  isControlledTagCode,
  logger
} from '@firefly/shared'
import { t } from '@app/languages'
import { resolveTagDisplayNamesSSOT } from '../../database/database-service/tag-display-ssot'
import { resolveThumbnailAbsolutePath } from './stage2-thumbnail-helper'

export interface VideoTimelineTagItem {
  code: string
  displayName: string
  maxConf: number
  meanConf: number
  sliceHits: number
  rankingScore: number
}

export interface VideoTimelineKeySpan {
  startSec: number
  endSec: number
  displayNames: string[]
}

export interface VideoTimelineEvidence {
  topTags: VideoTimelineTagItem[]
  keySpans: VideoTimelineKeySpan[]
  hasDegenerateRepFrame: boolean
  promptText: string
}

export interface VideoTimelineTagCandidate {
  code: string
  maxConf: number
  meanConf: number
  sliceHits: number
  rankingScore: number
  viaParentCode?: string
  parentCodes?: string[]
}

const MIN_VISUAL_TAG_CONFIDENCE = 0.5
const SINGLE_FRAME_DAMPING_MIN_SLICES = 3
const SINGLE_FRAME_DAMPING_MIN_MAX_CONF = 0.75
const MAX_TOP_TIMELINE_TAGS = 12
const MAX_PROMPT_TAGS = 8
const MAX_PROMPT_SPANS = 4
const MAX_PROMPT_CODE_POINTS = 300
const QUANTIZATION_SCALE = 10000

/**
 * 安全/分级/打码相关维度码与叶子受控概念码（与 Rust `VIDEO_TIMELINE_EXCLUDED_CONCEPTS` 1:1 对齐）：
 * 命名线索与 Backfill 补位严禁泄漏敏感分级维度词（即使 `chunk.meta` 缺失 `via_parent_code` 也能精准拦截）。
 */
export const SAFETY_OWNED_DIMENSION_CODES = new Set<string>([
  DIMENSION_CODES.CONTENT_RATING,
  DIMENSION_CODES.EROTIC_SCALE,
  DIMENSION_CODES.MOSAIC_LEVEL,
  DIMENSION_CODES.SECURITY_LEVEL,
  DIMENSION_CODES.SENSITIVE_CONTENT,
  DIMENSION_CODES.PORN_SUBDIVISION,
  DIMENSION_CODES.BLOODY_SUBDIVISION,
  DIMENSION_CODES.POLITICAL_SUBDIVISION,
  DIMENSION_CODES.VIOLATION_SUBDIVISION,
  DIMENSION_CODES.TEACHER_STUDENT_EROTICA_BREAKDOWN,
  DIMENSION_CODES.WORKPLACE_EROTICA_BREAKDOWN,
  DIMENSION_CODES.EROTIC_LITERATURE_SUBCATEGORIES,
  concept('全年龄'),
  concept('PG-13'),
  concept('R-15'),
  concept('R-18'),
  concept('R-18G'),
  concept('软色情'),
  concept('半肉'),
  concept('纯肉'),
  concept('特殊XP'),
  concept('重度猎奇'),
  concept('无码'),
  concept('薄码'),
  concept('有码'),
  concept('暴恐'),
  concept('血腥'),
  concept('涉政'),
  concept('违规'),
  concept('辱骂'),
  concept('公开'),
  concept('内部'),
  concept('机密'),
  concept('绝密')
])

/**
 * 物理元数据与非语义维度/概念码（画幅、文字密度、画质、水印、色彩模式、孤立泛载体词等），
 * 100% 使用强类型 `concept()` 与 Rust `VIDEO_TIMELINE_EXCLUDED_CONCEPTS` 严格对齐，严禁手敲伪码。
 */
export const PHYSICAL_METADATA_EXCLUDED_CODES = new Set<string>([
  DIMENSION_CODES.ASPECT_RATIO,
  DIMENSION_CODES.COLOR_MODE,
  DIMENSION_CODES.TEXT_DENSITY,
  DIMENSION_CODES.IMAGE_QUALITY_LEVEL,
  DIMENSION_CODES.WATERMARK_LEVEL,
  concept('画幅'),
  concept('横屏'),
  concept('竖屏'),
  concept('正方形'),
  concept('超宽长条'),
  concept('有字图'),
  concept('无字图'),
  concept('无水印'),
  concept('轻水印'),
  concept('有水印'),
  concept('视频')
])

/**
 * 判定受控标签码及其父级链是否属于安全维度或物理元数据（应从视频命名证据中剔除）。
 */
export function isExcludedVideoNamingCode(
  code: string,
  viaParentCode?: string,
  parentCodes?: string[]
): boolean {
  const normalized = code.trim().toLowerCase()
  if (!normalized || !isControlledTagCode(normalized)) {
    return true
  }
  if (
    SAFETY_OWNED_DIMENSION_CODES.has(normalized) ||
    PHYSICAL_METADATA_EXCLUDED_CODES.has(normalized)
  ) {
    return true
  }
  if (viaParentCode) {
    const vp = viaParentCode.trim().toLowerCase()
    if (SAFETY_OWNED_DIMENSION_CODES.has(vp) || PHYSICAL_METADATA_EXCLUDED_CODES.has(vp)) {
      return true
    }
  }
  if (Array.isArray(parentCodes)) {
    for (const parent of parentCodes) {
      if (typeof parent !== 'string') continue
      const p = parent.trim().toLowerCase()
      if (SAFETY_OWNED_DIMENSION_CODES.has(p) || PHYSICAL_METADATA_EXCLUDED_CODES.has(p)) {
        return true
      }
    }
  }
  return false
}

let cachedControlledParentMap: Map<string, string> | null = null

/**
 * 惰性构建受控概念 code -> 父概念 code 内存映射（O(1) 零 DB 查表，供 perceive.rs 缺省 via_parent_code 时补链）。
 */
function getControlledParentCodeMap(): Map<string, string> {
  if (cachedControlledParentMap) return cachedControlledParentMap
  const map = new Map<string, string>()
  for (const detail of Object.values(CONTROLLED_CONCEPT_DETAILS)) {
    if (!detail?.code || !detail.parentName) continue
    const parentCode = (CONTROLLED_CONCEPTS as Record<string, string>)[detail.parentName]
    if (parentCode && parentCode !== detail.code) {
      map.set(detail.code.toLowerCase(), parentCode.toLowerCase())
    }
  }
  cachedControlledParentMap = map
  return map
}

/**
 * 沿受控本体父映射向上递归收集完整祖先链（带 visited 防环，不含自身）。
 */
export function collectControlledAncestorCodes(
  code: string,
  initialParents?: Array<string | undefined>,
  parentMapOverride?: ReadonlyMap<string, string>
): string[] {
  const selfCode = code.trim().toLowerCase()
  if (!selfCode) return []
  const controlledParentMap = parentMapOverride ?? getControlledParentCodeMap()
  const visited = new Set<string>([selfCode])
  const ancestors: string[] = []
  const queue: string[] = []

  const enqueue = (raw?: string) => {
    if (typeof raw !== 'string') return
    const normalized = raw.trim().toLowerCase()
    if (!normalized || visited.has(normalized)) return
    visited.add(normalized)
    ancestors.push(normalized)
    queue.push(normalized)
  }

  if (Array.isArray(initialParents)) {
    for (const parent of initialParents) {
      enqueue(parent)
    }
  }
  enqueue(controlledParentMap.get(selfCode))

  let head = 0
  while (head < queue.length) {
    const curr = queue[head++]
    enqueue(controlledParentMap.get(curr))
  }

  return ancestors
}

/**
 * 为候选标签沿受控本体父映射递归补全完整多跳祖先链（保留原有父链并防环）。
 */
export function enrichCandidateControlledAncestors<
  T extends { code: string; viaParentCode?: string; parentCodes?: string[] }
>(candidate: T): T {
  const existingParents: Array<string | undefined> = [
    candidate.viaParentCode,
    ...(Array.isArray(candidate.parentCodes) ? candidate.parentCodes : [])
  ]
  const ancestors = collectControlledAncestorCodes(candidate.code, existingParents)
  if (ancestors.length > 0) {
    if (!candidate.viaParentCode) {
      candidate.viaParentCode = ancestors[0]
    }
    candidate.parentCodes = ancestors
  }
  return candidate
}

/**
 * 截断前 BFS 传递闭包父子祖先剪枝（与 Rust `collect_pruned_ancestors` 100% 同构）：
 * 支持多跳 `A -> B -> C` 且对任意 2+/3+ 节点环路防互杀，剔除宽泛上位词保留具体子标签。
 */
export function pruneAncestorTimelineTags<
  T extends { code: string; viaParentCode?: string; parentCodes?: string[] }
>(candidates: T[]): T[] {
  if (candidates.length <= 1) return candidates
  const survivingCodes = new Set<string>()
  const parentMap = new Map<string, Set<string>>()

  for (const item of candidates) {
    const selfCode = item.code.trim().toLowerCase()
    if (!selfCode) continue
    survivingCodes.add(selfCode)
    let pset = parentMap.get(selfCode)
    if (!pset) {
      pset = new Set<string>()
      parentMap.set(selfCode, pset)
    }
    if (item.viaParentCode) {
      const vp = item.viaParentCode.trim().toLowerCase()
      if (vp && vp !== selfCode) pset.add(vp)
    }
    if (Array.isArray(item.parentCodes)) {
      for (const p of item.parentCodes) {
        if (typeof p !== 'string') continue
        const normalizedP = p.trim().toLowerCase()
        if (normalizedP && normalizedP !== selfCode) {
          pset.add(normalizedP)
        }
      }
    }
  }

  const reaches = (start: string, target: string): boolean => {
    const visited = new Set<string>()
    const queue: string[] = []
    const init = parentMap.get(start)
    if (init) {
      for (const p of init) {
        if (!visited.has(p)) {
          visited.add(p)
          queue.push(p)
        }
      }
    }
    let head = 0
    while (head < queue.length) {
      const curr = queue[head++]
      if (curr === target) return true
      const next = parentMap.get(curr)
      if (next) {
        for (const p of next) {
          if (!visited.has(p)) {
            visited.add(p)
            queue.push(p)
          }
        }
      }
    }
    return false
  }

  const prunedAncestors = new Set<string>()
  for (const code of survivingCodes) {
    const visited = new Set<string>()
    const queue: string[] = []
    const init = parentMap.get(code)
    if (init) {
      for (const p of init) {
        if (p !== code && !visited.has(p)) {
          visited.add(p)
          queue.push(p)
        }
      }
    }
    let head = 0
    while (head < queue.length) {
      const anc = queue[head++]
      if (anc !== code && survivingCodes.has(anc) && !reaches(anc, code)) {
        prunedAncestors.add(anc)
      }
      const next = parentMap.get(anc)
      if (next) {
        for (const p of next) {
          if (p !== code && !visited.has(p)) {
            visited.add(p)
            queue.push(p)
          }
        }
      }
    }
  }

  if (prunedAncestors.size === 0) return candidates
  return candidates.filter(item => !prunedAncestors.has(item.code.trim().toLowerCase()))
}

/**
 * 统一视频视觉证据有效信息量门槛（Rust 保底命名 / TS 时间轴线索 / Backfill 补位三端同源）：
 * 独立有效标签 >= 2，或 >= 1 且存在 meanConf >= 0.70 && sliceHits >= 2 的稳定共现标签。
 */
export function meetsVideoVisualEvidenceThreshold(
  tags: Array<{ meanConf: number; sliceHits: number }>
): boolean {
  if (tags.length >= 2) return true
  if (tags.length === 1) {
    return tags[0].meanConf >= 0.7 && tags[0].sliceHits >= 2
  }
  return false
}

/**
 * 共享视频核心名合成函数（供 Backfill 与测试复用，与 Rust §3.1.2 同口径）：
 * - 按序整标签贪心纳入 Top 1..=2 项，绝不从词中腰斩；
 * - CJK 语种（zh/ja）直连上限 14 码点；空格语种空格连接上限 48 码点；
 * - 不主动拼接孤立“视频/录影”泛词，避免与模板前缀叠加重复。
 */
export function synthesizeVideoCoreNameFromTags(displayNames: string[], language: string): string {
  const cleaned = Array.from(
    new Set(displayNames.map(name => name.trim()).filter(name => name.length > 0))
  )
  if (cleaned.length === 0) return ''

  const langLower = (language || 'zh-CN').toLowerCase()
  const isNoSpaceCjk = langLower.startsWith('zh') || langLower.startsWith('ja')
  const maxCodePoints = isNoSpaceCjk ? 14 : 48

  let acc = ''
  let picked = 0
  let currentLen = 0

  for (const tag of cleaned) {
    if (picked >= 2) break
    const tagChars = Array.from(tag)
    const tagLen = tagChars.length
    if (picked === 0) {
      if (tagLen <= maxCodePoints) {
        acc = tag
        picked = 1
        currentLen = tagLen
      }
      continue
    }

    // CJK 语种已有首标签时，跳过仅 1 个字符的孤立单字作第二拼接词（与 Rust av_salience_router 同口径）
    if (isNoSpaceCjk && tagLen === 1) {
      continue
    }

    const lastChar = acc.slice(-1)
    const firstChar = tagChars[0] || ''
    const needsBoundarySpace =
      !isNoSpaceCjk || /[A-Za-z0-9]/.test(lastChar) || /[A-Za-z0-9]/.test(firstChar)
    const sep = needsBoundarySpace ? ' ' : ''
    const addedLen = sep.length + tagLen
    if (currentLen + addedLen <= maxCodePoints) {
      acc += sep + tag
      picked += 1
      currentLen += addedLen
    }
  }

  return acc
}

function formatTimestampSec(sec: number): string {
  const total = Math.max(0, Math.floor(sec))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`
  }
  return `${mm}:${ss}`
}

function countCodePoints(text: string): number {
  return Array.from(text).length
}

function parseParentCodesJson(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return undefined
    const codes = parsed
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map(v => v.trim().toLowerCase())
    return codes.length > 0 ? codes : undefined
  } catch {
    return undefined
  }
}

/**
 * 构建视频时间轴命名证据包（§3.2.2）：
 * - SQLite JSON1 显式 `CASE WHEN json_valid(c.meta)` 安全聚合，畸形行不抛错；
 * - 拆分计算有效切片分母 N 与标签命中，严格对齐 Rust 覆盖率公式、单帧阻尼、截断前父子剪枝与 1e-4 量化全序；
 * - 经 `resolveTagDisplayNamesSSOT` 输出目标语言展示名，并按 Unicode 码点 <= 300 收缩梯组装提示线索。
 */
export function buildVideoTimelineNamingEvidence(params: {
  db: any
  fileFingerprint: string
  language: string
  stage2VisualTagCodes?: string[]
}): VideoTimelineEvidence {
  const emptyEvidence: VideoTimelineEvidence = {
    topTags: [],
    keySpans: [],
    hasDegenerateRepFrame: false,
    promptText: ''
  }

  const { db, fileFingerprint, language, stage2VisualTagCodes } = params
  if (!db || typeof db.prepare !== 'function' || !fileFingerprint) {
    return emptyEvidence
  }

  let totalChunkCount = 0
  let validSliceCount = 0
  let seg0Degenerate = 0

  try {
    const statsRow = db
      .prepare(
        `
        SELECT
          COUNT(*) AS total_chunks,
          COUNT(DISTINCT CASE
            WHEN json_valid(c.meta) = 1 THEN
              CASE WHEN COALESCE(json_extract(c.meta, '$.degenerate_blank'), 0) != 1 THEN c.chunk_index END
          END) AS valid_slice_count,
          MAX(CASE
            WHEN c.chunk_index = 0 THEN
              CASE WHEN json_valid(c.meta) = 1 THEN
                CASE WHEN COALESCE(json_extract(c.meta, '$.degenerate_blank'), 0) = 1 THEN 1 ELSE 0 END
              ELSE 0 END
            ELSE 0
          END) AS seg0_degenerate
        FROM file_video_chunks c
        WHERE c.file_fingerprint = ?
        `
      )
      .get(fileFingerprint) as
      | { total_chunks?: number; valid_slice_count?: number; seg0_degenerate?: number }
      | undefined

    totalChunkCount = Number(statsRow?.total_chunks ?? 0)
    validSliceCount = Number(statsRow?.valid_slice_count ?? 0)
    seg0Degenerate = Number(statsRow?.seg0_degenerate ?? 0)
  } catch (err) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[视频时间轴证据] 查询有效切片统计失败 (fileFingerprint=${fileFingerprint}):`,
      err
    )
    return emptyEvidence
  }

  // hasDegenerateRepFrame：存在切片且有效切片 N === 0，或 chunk_index = 0 首切片标记 degenerate_blank === 1
  const hasDegenerateRepFrame =
    totalChunkCount > 0 && (validSliceCount === 0 || seg0Degenerate === 1)

  const scoredCandidates: VideoTimelineTagCandidate[] = []

  if (validSliceCount > 0) {
    try {
      const aggRows = db
        .prepare(
          `
          WITH valid_chunks AS (
            SELECT
              c.chunk_index,
              CASE
                WHEN json_valid(c.meta) = 1 THEN
                  CASE
                    WHEN COALESCE(json_extract(c.meta, '$.degenerate_blank'), 0) != 1
                     AND json_type(c.meta, '$.visual_tags') = 'array'
                    THEN json_extract(c.meta, '$.visual_tags')
                  END
              END AS tags_json
            FROM file_video_chunks c
            WHERE c.file_fingerprint = ?
          ),
          per_slice AS (
            SELECT
              vc.chunk_index,
              LOWER(TRIM(CAST(json_extract(je.value, '$.code') AS TEXT))) AS tag_code,
              MAX(CAST(json_extract(je.value, '$.confidence') AS REAL)) AS slice_max_conf,
              MAX(NULLIF(LOWER(TRIM(CAST(json_extract(je.value, '$.via_parent_code') AS TEXT))), '')) AS via_parent_code,
              MAX(CASE
                WHEN json_type(je.value, '$.parent_codes') = 'array' THEN json_extract(je.value, '$.parent_codes')
              END) AS parent_codes_json
            FROM valid_chunks vc,
                 json_each(vc.tags_json) je
            WHERE vc.tags_json IS NOT NULL
              AND json_type(je.value) = 'object'
              AND json_type(je.value, '$.code') = 'text'
              AND json_type(je.value, '$.confidence') IN ('integer', 'real')
              AND CAST(json_extract(je.value, '$.confidence') AS REAL) >= 0.0
              AND CAST(json_extract(je.value, '$.confidence') AS REAL) <= 1.0
            GROUP BY vc.chunk_index, LOWER(TRIM(CAST(json_extract(je.value, '$.code') AS TEXT)))
          )
          SELECT
            tag_code,
            COUNT(*) AS slice_hits,
            AVG(slice_max_conf) AS mean_conf,
            MAX(slice_max_conf) AS max_conf,
            MAX(via_parent_code) AS via_parent_code,
            MAX(parent_codes_json) AS parent_codes_json
          FROM per_slice
          WHERE tag_code != ''
            AND slice_max_conf >= ?
          GROUP BY tag_code
          `
        )
        .all(fileFingerprint, MIN_VISUAL_TAG_CONFIDENCE) as Array<{
        tag_code?: string
        slice_hits?: number
        mean_conf?: number
        max_conf?: number
        via_parent_code?: string | null
        parent_codes_json?: string | null
      }>

      for (const row of aggRows) {
        const code = typeof row.tag_code === 'string' ? row.tag_code.trim().toLowerCase() : ''
        const sliceHits = Number(row.slice_hits ?? 0)
        const meanConf = Number(row.mean_conf ?? NaN)
        const maxConf = Number(row.max_conf ?? NaN)
        if (
          !code ||
          !Number.isFinite(meanConf) ||
          !Number.isFinite(maxConf) ||
          meanConf < 0 ||
          meanConf > 1 ||
          maxConf < 0 ||
          maxConf > 1 ||
          sliceHits <= 0
        ) {
          continue
        }

        const viaParentCode =
          typeof row.via_parent_code === 'string' && row.via_parent_code.trim()
            ? row.via_parent_code.trim().toLowerCase()
            : undefined
        const parentCodes = parseParentCodesJson(row.parent_codes_json)

        if (isExcludedVideoNamingCode(code, viaParentCode, parentCodes)) {
          continue
        }

        // 单帧噪声阻尼：N >= 3 时，孤立单帧且 maxConf < 0.75 不入选
        if (
          validSliceCount >= SINGLE_FRAME_DAMPING_MIN_SLICES &&
          sliceHits === 1 &&
          maxConf < SINGLE_FRAME_DAMPING_MIN_MAX_CONF
        ) {
          continue
        }

        const rankingScore = meanConf * Math.sqrt(sliceHits / validSliceCount)
        scoredCandidates.push({
          code,
          maxConf,
          meanConf,
          sliceHits,
          rankingScore,
          viaParentCode,
          parentCodes
        })
      }
    } catch (err) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[视频时间轴证据] 聚合切片视觉标签失败 (fileFingerprint=${fileFingerprint}):`,
        err
      )
    }
  }

  // 补全缺失父链：perceive.rs 落盘 chunk.meta 时 via_parent_code 常为 null，
  // 沿内存受控本体映射向上递归收集完整多跳 parentCodes（带 visited 防环，零 DB 开销），
  // 确保真实切片数据即使缺少中间节点也能触发安全过滤与 BFS 多跳父子剪枝
  if (scoredCandidates.length > 0) {
    for (const cand of scoredCandidates) {
      enrichCandidateControlledAncestors(cand)
    }
  }

  // 父链补齐后再过一次安全/物理排除检查，随后执行截断前 BFS 父子祖先剪枝
  const filteredScored = scoredCandidates.filter(
    c => !isExcludedVideoNamingCode(c.code, c.viaParentCode, c.parentCodes)
  )
  const prunedScored = pruneAncestorTimelineTags(filteredScored)

  // 1e-4 量化全序排序：(rankingScoreQ desc, sliceHits desc, meanConfQ desc, code asc)
  prunedScored.sort((a, b) => {
    const scoreQA = Math.round(a.rankingScore * QUANTIZATION_SCALE)
    const scoreQB = Math.round(b.rankingScore * QUANTIZATION_SCALE)
    if (scoreQB !== scoreQA) return scoreQB - scoreQA
    if (b.sliceHits !== a.sliceHits) return b.sliceHits - a.sliceHits
    const meanQA = Math.round(a.meanConf * QUANTIZATION_SCALE)
    const meanQB = Math.round(b.meanConf * QUANTIZATION_SCALE)
    if (meanQB !== meanQA) return meanQB - meanQA
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0
  })

  const topScored = prunedScored.slice(0, MAX_TOP_TIMELINE_TAGS)
  const seenCodes = new Set(topScored.map(item => item.code))

  // stage2VisualTagCodes 仅作为补充候选追加在已评分时间轴标签之后，不伪造 sliceHits
  const supplementaryCodes: string[] = []
  if (Array.isArray(stage2VisualTagCodes)) {
    for (const raw of stage2VisualTagCodes) {
      if (typeof raw !== 'string') continue
      const normalized = raw.trim().toLowerCase()
      if (!normalized || seenCodes.has(normalized)) continue
      const ancestorCodes = collectControlledAncestorCodes(normalized)
      if (isExcludedVideoNamingCode(normalized, ancestorCodes[0], ancestorCodes)) continue
      seenCodes.add(normalized)
      supplementaryCodes.push(normalized)
    }
  }

  const allCodes = [...topScored.map(t => t.code), ...supplementaryCodes]
  const displayMap = allCodes.length > 0 ? resolveTagDisplayNamesSSOT(db, allCodes, language) : {}

  const topTags: VideoTimelineTagItem[] = []
  for (const item of topScored) {
    const resolved = (displayMap[item.code] || '').trim()
    // 防裸吐：若 SSOT 无法译名（返回原始受控码或空串）则不暴露内部 code 给 LLM
    if (!resolved || resolved === item.code) continue
    topTags.push({
      code: item.code,
      displayName: resolved,
      maxConf: item.maxConf,
      meanConf: item.meanConf,
      sliceHits: item.sliceHits,
      rankingScore: item.rankingScore
    })
  }
  for (const code of supplementaryCodes) {
    const resolved = (displayMap[code] || '').trim()
    if (!resolved || resolved === code) continue
    topTags.push({
      code,
      displayName: resolved,
      maxConf: 0,
      meanConf: 0,
      sliceHits: 0,
      rankingScore: 0
    })
  }

  // 提取关键时段（仅在有已评分时间轴标签时查时段分布）
  const keySpans: VideoTimelineKeySpan[] = []
  const topScoredCodeOrder = new Map<string, number>()
  topTags.forEach((tag, idx) => {
    if (tag.sliceHits > 0) {
      topScoredCodeOrder.set(tag.code, idx)
    }
  })

  if (validSliceCount > 0 && topScoredCodeOrder.size > 0) {
    try {
      const spanRows = db
        .prepare(
          `
          WITH valid_chunks AS (
            SELECT
              c.chunk_index,
              c.start_sec,
              c.end_sec,
              CASE
                WHEN json_valid(c.meta) = 1 THEN
                  CASE
                    WHEN COALESCE(json_extract(c.meta, '$.degenerate_blank'), 0) != 1
                     AND json_type(c.meta, '$.visual_tags') = 'array'
                    THEN json_extract(c.meta, '$.visual_tags')
                  END
              END AS tags_json
            FROM file_video_chunks c
            WHERE c.file_fingerprint = ?
              AND c.start_sec >= 0
              AND c.end_sec >= c.start_sec
          )
          SELECT
            vc.chunk_index,
            vc.start_sec,
            vc.end_sec,
            LOWER(TRIM(CAST(json_extract(je.value, '$.code') AS TEXT))) AS tag_code
          FROM valid_chunks vc,
               json_each(vc.tags_json) je
          WHERE vc.tags_json IS NOT NULL
            AND json_type(je.value) = 'object'
            AND json_type(je.value, '$.code') = 'text'
            AND json_type(je.value, '$.confidence') IN ('integer', 'real')
            AND CAST(json_extract(je.value, '$.confidence') AS REAL) >= ?
            AND CAST(json_extract(je.value, '$.confidence') AS REAL) <= 1.0
          ORDER BY vc.start_sec ASC, vc.chunk_index ASC
          `
        )
        .all(fileFingerprint, MIN_VISUAL_TAG_CONFIDENCE) as Array<{
        chunk_index?: number
        start_sec?: number
        end_sec?: number
        tag_code?: string
      }>

      // 按 chunk 聚合并只保留进入 topTags 的高优标签（每片最多取 2 个）
      const chunkMap = new Map<number, { startSec: number; endSec: number; codes: Set<string> }>()
      for (const row of spanRows) {
        const code = typeof row.tag_code === 'string' ? row.tag_code.trim().toLowerCase() : ''
        if (!topScoredCodeOrder.has(code)) continue
        const chunkIdx = Number(row.chunk_index ?? -1)
        const startSec = Number(row.start_sec ?? -1)
        const endSec = Number(row.end_sec ?? -1)
        if (
          chunkIdx < 0 ||
          !Number.isFinite(startSec) ||
          !Number.isFinite(endSec) ||
          startSec < 0 ||
          endSec < startSec
        ) {
          continue
        }
        let bucket = chunkMap.get(chunkIdx)
        if (!bucket) {
          bucket = { startSec, endSec, codes: new Set() }
          chunkMap.set(chunkIdx, bucket)
        }
        bucket.codes.add(code)
      }

      const rawSpans: VideoTimelineKeySpan[] = []
      const sortedBuckets = Array.from(chunkMap.values()).sort((a, b) => a.startSec - b.startSec)
      for (const bucket of sortedBuckets) {
        const pickedNames = Array.from(bucket.codes)
          .sort((a, b) => (topScoredCodeOrder.get(a) ?? 999) - (topScoredCodeOrder.get(b) ?? 999))
          .slice(0, 2)
          .map(code => displayMap[code])
          .filter((name): name is string => Boolean(name && name.trim()))
        if (pickedNames.length === 0) continue

        // 合并相邻且标签集合完全相同的时段
        const prev = rawSpans[rawSpans.length - 1]
        if (
          prev &&
          prev.displayNames.join('|') === pickedNames.join('|') &&
          bucket.startSec <= prev.endSec + 1
        ) {
          prev.endSec = Math.max(prev.endSec, bucket.endSec)
        } else {
          rawSpans.push({
            startSec: bucket.startSec,
            endSec: bucket.endSec,
            displayNames: pickedNames
          })
        }
      }
      keySpans.push(...rawSpans)
    } catch (err) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[视频时间轴证据] 提取关键时段失败 (fileFingerprint=${fileFingerprint}):`,
        err
      )
    }
  }

  // 统一有效信息量门槛判定：未达标时 promptText 返回空串
  const scoredTopTagsForThreshold = topTags.filter(tag => tag.sliceHits > 0)
  const thresholdPool = scoredTopTagsForThreshold.length > 0 ? scoredTopTagsForThreshold : topTags
  if (!meetsVideoVisualEvidenceThreshold(thresholdPool)) {
    return {
      topTags,
      keySpans,
      hasDegenerateRepFrame,
      promptText: ''
    }
  }

  // 紧凑格式化 + Unicode 码点 <= 300 收缩梯（先减时段 4 -> 0，再减高频标签 8 -> 1，整标签/整时段边界截断）
  const tagHeader = t('高频画面标签')
  const spanHeader = t('关键时段')
  const tagSeparator = /^(zh|ja)/i.test(language || '') ? '、' : ', '
  const tagDisplayList = Array.from(new Set(topTags.map(item => item.displayName)))
  const spanEntries = keySpans.map(
    span =>
      `${formatTimestampSec(span.startSec)}-${formatTimestampSec(span.endSec)} ${span.displayNames.join('/')}`
  )

  const formatPrompt = (tagCount: number, spanCount: number): string => {
    const tagsPart = `${tagHeader}: ${tagDisplayList.slice(0, tagCount).join(tagSeparator)}`
    if (spanCount <= 0) return tagsPart
    const spansPart = `${spanHeader}: ${spanEntries.slice(0, spanCount).join('; ')}`
    return `${tagsPart}\n${spansPart}`
  }

  let promptText = ''
  const maxTags = Math.min(MAX_PROMPT_TAGS, tagDisplayList.length)
  const maxSpans = Math.min(MAX_PROMPT_SPANS, spanEntries.length)

  // 阶段 1：保持高频标签数 maxTags，时段从 maxSpans 收缩至 0
  for (let s = maxSpans; s >= 0; s--) {
    const candidate = formatPrompt(maxTags, s)
    if (countCodePoints(candidate) <= MAX_PROMPT_CODE_POINTS) {
      promptText = candidate
      break
    }
  }

  // 阶段 2：若 0 时段仍超 300 码点，高频标签从 maxTags - 1 收缩至 1（永不腰斩单个标签）
  if (!promptText) {
    for (let m = maxTags - 1; m >= 1; m--) {
      const candidate = formatPrompt(m, 0)
      if (countCodePoints(candidate) <= MAX_PROMPT_CODE_POINTS) {
        promptText = candidate
        break
      }
    }
  }

  return {
    topTags,
    keySpans,
    hasDegenerateRepFrame,
    promptText
  }
}

/**
 * Runner 统一前置视频命名上下文准备（供 `stage3-gpu-runner.ts` 与 `stage3-ai-runner.ts` 共用）：
 * 1. 构建视频时间轴证据包（含 Stage 2 视觉/融合标签补充）；
 * 2. 统一解析封面绝对路径并执行一次异步存在性 + `prepareVisualInput` 预检；
 * 3. 若首切片退化或封面损坏/纯黑/纯白，全链路屏蔽封面（`videoCoverPath = undefined`）。
 */
export async function prepareVideoNamingContext(params: {
  db: any
  fileFingerprint: string
  language: string
  rootWorkspaceDirPath: string | undefined
  thumbnailRelativePath: string | undefined
  groundTruthTags?: Array<{ code?: string; tagCode?: string; group?: string }>
  prepareVisualInput?: (imagePath: string) => Promise<{ usable: boolean; reason?: string }>
}): Promise<{
  videoCoverPath: string | undefined
  videoTimelineContext: string | undefined
  hasDegenerateRepFrame: boolean
}> {
  const stage2VisualTagCodes: string[] = []
  if (Array.isArray(params.groundTruthTags)) {
    for (const tag of params.groundTruthTags) {
      if (tag?.group !== 'visual' && tag?.group !== 'fused') continue
      const code = (tag.code || tag.tagCode || '').trim().toLowerCase()
      if (code) stage2VisualTagCodes.push(code)
    }
  }

  const evidence = buildVideoTimelineNamingEvidence({
    db: params.db,
    fileFingerprint: params.fileFingerprint,
    language: params.language,
    stage2VisualTagCodes
  })

  let videoCoverPath: string | undefined
  const resolvedCoverPath = resolveThumbnailAbsolutePath(
    params.rootWorkspaceDirPath,
    params.thumbnailRelativePath
  )

  if (!evidence.hasDegenerateRepFrame && resolvedCoverPath) {
    const exists = await fs.promises
      .access(resolvedCoverPath)
      .then(() => true)
      .catch(() => false)
    if (exists) {
      if (typeof params.prepareVisualInput === 'function') {
        try {
          const check = await params.prepareVisualInput(resolvedCoverPath)
          if (check?.usable) {
            videoCoverPath = resolvedCoverPath
          } else {
            logger.debug(
              LogCategory.ANALYSIS_QUEUE,
              `[视频封面预检] 封面不可用已降级纯文本 (reason=${check?.reason || 'unknown'}): ${resolvedCoverPath}`
            )
          }
        } catch (err) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[视频封面预检] prepareVisualInput 异常已降级纯文本: ${resolvedCoverPath}`,
            err
          )
        }
      } else {
        videoCoverPath = resolvedCoverPath
      }
    }
  }

  return {
    videoCoverPath,
    videoTimelineContext: evidence.promptText || undefined,
    hasDegenerateRepFrame: evidence.hasDegenerateRepFrame
  }
}
