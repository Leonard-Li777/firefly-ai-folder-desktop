import type { Database, Statement } from 'better-sqlite3'
import type { VideoChunkRecord } from '@firefly/types'
import {
  LogCategory,
  logger,
  cleanSmartName,
  isTagProvenanceGroup,
  TAG_PROVENANCE_GROUPS,
  isTagAdmissible,
  normalizeFileExtension,
  type TagProvenanceGroup
} from '@firefly/shared'
import { t } from '@app/languages'
import * as path from 'path'
import * as fs from 'fs'
import { AccessTimeBatchUpdater } from '../../access-time-batch-updater'
import { resolveTagDisplayNamesSSOT } from '../../database-service/tag-display-ssot'
import {
  isAnalyzedForMode,
  normalizeAnalysisMode,
  type AnalysisMode
} from '../../../../config/analysis-mode'
import {
  compressText,
  decompressText,
  compressJson,
  decompressJson
} from '../../../../utils/text-compressor'
import { buildPinyinIndexRow, computePinyinSrcHash } from '../../../utils/pinyin-text'

/**
 * 从受控标签 code 提取可读 slug 作为展示名兜底（builtin.* / omw.* / dim.xxx）
 * 对齐 databaseService.resolveTagDisplayNames 的 slug 兜底策略，避免在界面暴露技术代码
 */
export function readableCode(code: string): string {
  if (!code) return code
  const parts = code.split('.')
  const slug = parts[parts.length - 1] || code
  return slug.replace(/_/g, ' ')
}

/**
 * 受控标签展示名解析：本地 file_tags_private.name 优先，
 * 其次主库当前语言分表 tag_aliases（DAO 层直查 SQL，替换 TaxonomyAliasCache 内存总线），最后 code 可读 slug 兜底。
 * 受控标签（builtin.* / omw.* / dim.xxx）不落 file_tags_private 表（file_tags_private.source CHECK 仅 expanded/user），
 * 其展示名须经语言分表 / Omni 语义包 tag_aliases 镜像解析。
 */
export function dimensionForCode(code: string, viaParentCode?: string | null): string {
  // 票 02 终稿口径：维度归属槽只认经由父 B（via_parent_code）；
  // 为空即真根/无父，退自身 code，严禁再构造 dim.{n} 或退读 parent_codes[0] 二次猜测。
  if (viaParentCode) return viaParentCode
  return code
}

export const MAX_SEGMENT_ATTEMPTS = 3

/** 冷正文脏指纹通知钩子（Spec §3.2(3)，由队列层注入 DatabaseService，反转依赖） */
export type BodyFtsDirtyHook = (fingerprint: string, dbEpoch: number) => void

export type StaleWriteReason = 'db_closed' | 'fingerprint_drifted' | 'cas_exhausted'

/**
 * 两段式 updateFileAnalysisResult 事务落盘前的结构化陈旧写入错误（Spec §2.2 / §3.2(3)）。
 * - `db_closed`: 异步预计算期间连接关闭/切区；
 * - `fingerprint_drifted`: 异步预计算期间物理文件内容变更导致指纹漂移；
 * - `cas_exhausted`: EXIF BLOB CAS 连续重试耗尽（> 2 次）。
 */
export class StaleWriteError extends Error {
  constructor(
    public readonly reason: StaleWriteReason,
    message?: string
  ) {
    super(message ?? `Stale write aborted: ${reason}`)
    this.name = 'StaleWriteError'
  }
}

export interface CompressedBodyRow {
  fileId: number
  fileFingerprint: string
  content: Buffer | string | null
  multimodalContent: Buffer | string | null
  ocr: Buffer | string | null
  lrc: Buffer | string | null
  asr: Buffer | string | null
}

export interface DecodedBodyFtsEntry {
  fileId: number
  fileFingerprint: string
  content: string
  multimodalContent: string
  ocr: string
  lrc: string
  asr: string
}

export interface FtsBatchWriteResult {
  written: number
  skipped: number
  abortedReason?: 'db_closed' | 'epoch_mismatch' | 'quarantined'
}

export interface FileCrudTestHooks {
  /** 确定性并发测试闸门：在异步预计算之后、进入短同步事务之前触发 */
  beforeTx?: (ctx: {
    pathId: string
    attempt: number
    fileFingerprint: string
  }) => Promise<void> | void
}

export interface FileDaoRuntimeHooks {
  /** 动态读取当前 DatabaseService 连接代际 */
  getDbEpoch?: () => number
  /** 动态读取冷正文 FTS 脏指纹通知钩子（重连自动继承） */
  getBodyFtsDirtyHook?: () => BodyFtsDirtyHook | null
  /** 可选确定性测试闸门（默认不启用，零生产路径开销） */
  beforeTx?: FileCrudTestHooks['beforeTx']
}

/** 视频全量分析切片覆盖度统计指标 (FIN-05 / FIN-06) */
export interface VideoCoverageStats {
  file_id: string
  total_duration_sec: number
  completed_duration_sec: number
  has_failed_segments: boolean
  is_fully_covered: boolean
  fileId?: string
  coveredDurationSec: number
  totalDurationSec: number
  isFullyCovered: boolean
  hasFailedSegments: boolean
}

/**
 * FileDao 共享基类（Ticket 10 · 大文件模块化拆分）。
 *
 * 承载原单文件 FileDao 的：构造器 + `db` 字段、维度/FTS 语句缓存字段、拼音游标、
 * 展示名解析（resolveDisplayName）、维度缓存清理（clearDimensionsCache）、
 * 以及 FTS 语句获取（getFtsSearchStmt / getFtsVirtualSearchStmt）。
 * 这些成员被拆分后的各 mixin 子类共享，故声明为 protected（跨子类可见）。
 *
 * 全部代码自 `file-dao.ts` 原样搬移，未改动任何逻辑、命名或注释措辞。
 * 拆分架构：FileDaoSharedBase -> FileCrudMixin -> FileQueryMixin -> FileVideoMixin -> FileDao，
 * 线性继承链保证 `this` 类型完整、运行时方法齐全、外部导入路径零变化。
 */
export abstract class FileDaoSharedBase {
  protected dimensionsCache: any[] | null = null
  protected ftsSearchStmtWithWorkspace: Statement | null = null
  protected ftsSearchStmtGlobal: Statement | null = null
  protected ftsVirtualSearchStmt: Statement | null = null
  /** 拼音索引 reconciler 行id 扫描游标（内存推进，越界绕回表头；进程重启后从 0 开始） */
  protected pinyinScanCursor = 0

  constructor(protected db: Database) {}

  /**
   * 统一委托读侧 SSOT 解析器 resolveTagDisplayNamesSSOT（零本地分支、零跨语种简体回退）。
   */
  protected resolveDisplayName(code: string, ftName: string | null): string {
    if (!code) return ftName || ''
    const displayMap = resolveTagDisplayNamesSSOT(this.db, [code])
    return displayMap[code] ?? ''
  }

  clearDimensionsCache(): void {
    this.dimensionsCache = null
  }

  /** Issue 03：冷热双 FTS 分层归一分（1/(1+|bm25|) × 层权），禁止跨表裸比原始 bm25 */
  private static readonly FTS_HITS_CTE = `
    WITH fts_hits(rid, score) AS (
      SELECT rowid, ${1.0} / (1 + ABS(bm25(files_meta_fts, 0.0, 10.0, 8.0, 3.0, 4.0)))
      FROM files_meta_fts WHERE files_meta_fts MATCH ?
      UNION ALL
      SELECT rowid, 0.6 / (1 + ABS(bm25(files_body_fts, 0.0, 1.0, 1.5, 1.2, 1.0, 1.2)))
      FROM files_body_fts WHERE files_body_fts MATCH ?
    )
  `

  protected getFtsSearchStmt(workspaceId?: number): { stmt: Statement; extraParams: any[] } {
    if (workspaceId) {
      if (!this.ftsSearchStmtWithWorkspace) {
        this.ftsSearchStmtWithWorkspace = this.db.prepare(`
          ${FileDaoSharedBase.FTS_HITS_CTE}
          SELECT
            COALESCE(f.file_fingerprint, wf.file_fingerprint) as file_fingerprint,
            COALESCE(f.smart_name, wf.name) as smart_name,
            f.size, f.extension, f.file_group, f.author, f.language, f.is_hit, f.last_hit_at, f.description,
            wf.id, wf.path, wf.name, wf.is_analyzed, wf.modified_at as wf_mod,
            fc.quality_score,
            MAX(fts_hits.score) as rank
          FROM fts_hits
          JOIN files f ON f.id = fts_hits.rid
          JOIN workspace_files wf ON wf.file_fingerprint = f.file_fingerprint
          LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
          WHERE wf.workspace_id = ?
          GROUP BY wf.id
          ORDER BY rank DESC LIMIT 100
        `)
      }
      return { stmt: this.ftsSearchStmtWithWorkspace, extraParams: [workspaceId] }
    } else {
      if (!this.ftsSearchStmtGlobal) {
        this.ftsSearchStmtGlobal = this.db.prepare(`
          ${FileDaoSharedBase.FTS_HITS_CTE}
          SELECT
            COALESCE(f.file_fingerprint, wf.file_fingerprint) as file_fingerprint,
            COALESCE(f.smart_name, wf.name) as smart_name,
            f.size, f.extension, f.file_group, f.author, f.language, f.is_hit, f.last_hit_at, f.description,
            wf.id, wf.path, wf.name, wf.is_analyzed, wf.modified_at as wf_mod,
            fc.quality_score,
            MAX(fts_hits.score) as rank
          FROM fts_hits
          JOIN files f ON f.id = fts_hits.rid
          JOIN workspace_files wf ON wf.file_fingerprint = f.file_fingerprint
          LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
          GROUP BY wf.id
          ORDER BY rank DESC LIMIT 100
        `)
      }
      return { stmt: this.ftsSearchStmtGlobal, extraParams: [] }
    }
  }

  protected getFtsVirtualSearchStmt(): Statement {
    if (!this.ftsVirtualSearchStmt) {
      this.ftsVirtualSearchStmt = this.db.prepare(`
        ${FileDaoSharedBase.FTS_HITS_CTE}
        SELECT
          COALESCE(f.file_fingerprint, wf.file_fingerprint) as file_fingerprint,
          COALESCE(f.smart_name, wf.name) as smart_name,
          f.size, f.extension, f.file_group, f.author, f.language, f.is_hit, f.last_hit_at, f.description,
          wf.id, wf.path, wf.name, wf.is_analyzed, wf.modified_at as wf_mod,
          fc.quality_score, vdf.relative_path, vdf.virtual_directory_id,
          MAX(fts_hits.score) as rank
        FROM fts_hits
        JOIN files f ON f.id = fts_hits.rid
        JOIN workspace_files wf ON wf.file_fingerprint = f.file_fingerprint
        JOIN virtual_directory_files vdf ON vdf.file_id = wf.id
        LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
        WHERE (? IS NULL OR vdf.virtual_directory_id = ?)
        GROUP BY wf.id, vdf.file_id
        ORDER BY rank DESC LIMIT 100
      `)
    }
    return this.ftsVirtualSearchStmt
  }
}
