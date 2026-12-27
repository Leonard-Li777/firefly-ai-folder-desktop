/**
 * @doc-anchor: docs/specs/ontology-vector-unified-tag-clustering-spec.md#23-slice-3p1--本体与聚类物理合一同域本体原型锚定同名簇无损归并与聚类后统一竞争吸附
 *
 * 架构边界说明（TODO #152 评估结论）：
 * 专有向量聚类核（HAC / 稀疏 k-NN / 四视图距离 / 二轮门禁吸收）已归属 `apps/omni/omni-pro`；
 * 本模块承载 Desktop SQLite 运行时快照（`pan_cluster_snapshots` / `user_cluster_overrides`）与
 * `DimensionTag` 维度树装配胶水层，强依赖同目录 `pan-cluster-persistence.ts` 与 `tag-tree-query-path-utils.ts`，
 * 故与同域持久化服务共置，避免倒置依赖 `pro/` 反向引用 Desktop SQLite 细节。
 */
import { logger, LogCategory, type MediaDomain } from '@firefly/shared'
import type { DimensionGroup, DimensionTag } from '@firefly/types'
import { getDecisionRuntimeSingleton } from '../../ai/decision-runtime-singleton'
import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionOptionSpec,
  type DecisionQuestion
} from '../../ai/decision-runtime-port'
import { normalizeCodePath } from './tag-tree-query-path-utils'
import {
  computeOntologyPrototypeEmbedding,
  cosineSimilarityDense,
  embedAndCacheMissingTags,
  loadPanClusterSnapshots,
  loadUserClusterOverrides,
  savePanClusterSnapshots,
  type TagEmbeddingCandidate
} from './pan-cluster-persistence'

/** 聚类末级簇容量上限（Omni `maxLeafSize` 与 Desktop Step 6 竞争吸附共享单一事实源） */
export const MAX_CLUSTER_LEAF_CAPACITY = 30

/**
 * 上位链提取剔除的高层抽象虚壳词集合（模块级常量，避免遍历时重复分配）。
 * 涵盖 Open Multilingual WordNet 顶层实体/抽象概念及内置抽象根码。
 */
export const ONTOLOGY_SHELL_NOUN_CODES: ReadonlySet<string> = new Set([
  'omw.00001740.n', // entity
  'omw.00001930.n', // physical_entity
  'omw.00002137.n', // abstraction
  'omw.00002684.n', // object
  'omw.00003553.n', // whole
  'omw.00021939.n', // artifact
  'builtin.category.abstract_entity'
])

/**
 * Slice 2：从受控标签的 `codePath` + `namePath` 提取近→远本地化上位链
 * （剔除根维度、叶自身、合成 `.cluster_` 节点、裸受控码与高层抽象虚壳词）。
 * 开放词（`_ext.*`）或无上位路径者返回 `undefined`（在 Omni 距离空间享受零惩罚平等聚拢）。
 */
export function extractTagHypernymPaths(
  tag: DimensionTag,
  rootGroupCode: string,
  rootDimensionCodes: ReadonlySet<string>
): string[][] | undefined {
  if (!tag.code || tag.code.startsWith('_ext.')) return undefined
  const cp = tag.codePath || ''
  const np = tag.namePath || ''
  if (!cp || !np) return undefined
  const codeSegs = cp.split('/').filter(Boolean)
  const nameSegs = np.split('/').filter(Boolean)
  if (codeSegs.length <= 2 || codeSegs.length !== nameSegs.length) return undefined

  const leafName = tag.tagValue?.trim()
  const chain: string[] = []
  for (let i = codeSegs.length - 2; i >= 0; i--) {
    const cSeg = codeSegs[i]
    const nSeg = nameSegs[i]?.trim()
    if (
      !cSeg ||
      !nSeg ||
      rootDimensionCodes.has(cSeg) ||
      cSeg === rootGroupCode ||
      cSeg.includes('.cluster_') ||
      ONTOLOGY_SHELL_NOUN_CODES.has(cSeg) ||
      /^(omw|hownet|builtin|_ext)\./.test(nSeg) ||
      nSeg === leafName
    ) {
      continue
    }
    if (!chain.includes(nSeg)) {
      chain.push(nSeg)
    }
  }
  return chain.length > 0 ? [chain] : undefined
}

export interface OntologyParentEntry {
  tag: DimensionTag
  domain: MediaDomain
  children: DimensionTag[]
  prototypeEmbedding?: number[]
}

export interface ActiveLeafClusterTarget {
  domain: MediaDomain
  clusterNode: DimensionTag
  clusterId?: string
  clusterCode: string
  clusterCodePath: string
  clusterNamePath: string
  memberLevel: number
  memberTags: DimensionTag[]
  centroidEmbedding?: number[]
  parentGroupNode?: DimensionTag
  parentGroupCode?: string
  parentIsOntology?: boolean
}

export interface OverrideLockSets {
  lockedMemberKeys: Set<string>
  lockedClusterIds: Set<string>
}

/**
 * Step 1：提取 `user_cluster_overrides` 全量锁定集（`pin` / `move_member` / `split` 拆散释放成员 + 锁定簇 ID）。
 *
 * 关键修复（Spec §2.3 Step 1 & NEVER #6）：
 * 业务侧写入 `split` 覆写时 `payload` 通常为空 `{}`（仅记录 `targetClusterId`）。
 * 因此对每条 `split` 覆写，主动从既有 `pan_cluster_snapshots` 反查该 `targetClusterId` 历史成员并全部锁入
 * `lockedMemberKeys`，防止 Step 6 自动原型吸附覆盖用户显式拆散意图。
 */
export function buildOverrideLockSets(
  db: any,
  wsKey: string | undefined,
  rootGroupCode: string,
  embeddingProfile: string,
  candidateDomains: Iterable<MediaDomain>
): OverrideLockSets {
  const lockedMemberKeys = new Set<string>()
  const lockedClusterIds = new Set<string>()
  if (!wsKey || !db) {
    return { lockedMemberKeys, lockedClusterIds }
  }

  const groupOverrides = loadUserClusterOverrides(db, wsKey, rootGroupCode)
  const splitClusterIds = new Set<string>()
  for (const ov of groupOverrides) {
    if (ov.targetClusterId) {
      lockedClusterIds.add(ov.targetClusterId)
    }
    if (ov.payload?.memberKey) {
      lockedMemberKeys.add(ov.payload.memberKey)
    }
    if (Array.isArray(ov.payload?.pinnedMemberKeys)) {
      for (const mk of ov.payload.pinnedMemberKeys) {
        if (mk) lockedMemberKeys.add(mk)
      }
    }
    if (Array.isArray(ov.payload?.releasedMemberKeys) && ov.payload.releasedMemberKeys.length > 0) {
      for (const mk of ov.payload.releasedMemberKeys) {
        if (mk) lockedMemberKeys.add(mk)
      }
    } else if (ov.overrideType === 'split' && ov.targetClusterId) {
      // 兼容历史无 releasedMemberKeys 的旧 split 覆写记录：回退查 pan_cluster_snapshots
      splitClusterIds.add(ov.targetClusterId)
    }
  }

  if (splitClusterIds.size > 0) {
    const domainsToCheck = new Set<MediaDomain>(candidateDomains)
    domainsToCheck.add('general')
    for (const dom of domainsToCheck) {
      const snaps = loadPanClusterSnapshots(db, wsKey, rootGroupCode, dom, embeddingProfile)
      for (const snap of snaps) {
        if (splitClusterIds.has(snap.clusterId)) {
          for (const mk of snap.memberTagKeys) {
            if (mk) lockedMemberKeys.add(mk)
          }
        }
      }
    }
  }

  return { lockedMemberKeys, lockedClusterIds }
}

/** 本体向量后台补算失败冷却窗口（毫秒，避免引擎异常时连续轰炸） */
const ONTOLOGY_BACKFILL_COOLDOWN_MS = 120_000
/** 冷却表最大容量上限，防长驻进程无界膨胀 */
const MAX_ONTOLOGY_BACKFILL_COOLDOWN_ENTRIES = 4096
/** 示例汇总日志最多展示的缺失本体节点数 */
const MAX_MISSING_ONTOLOGY_LOG_SAMPLES = 3
/** 未翻译的裸受控码正则（严禁将机器码直接送入自然语言文本塔编码） */
const RAW_CONTROLLED_CODE_TEXT_RE = /^(omw|hownet|builtin|_ext)\./i

const inFlightOntologyBackfillKeys = new Set<string>()
const cooldownOntologyBackfillKeys = new Map<string, number>()

/** 清空本体父节点向量后台补算状态（供单元测试及缓存重置使用） */
export function clearOntologyTagBackfillState(): void {
  inFlightOntologyBackfillKeys.clear()
  cooldownOntologyBackfillKeys.clear()
}

function buildOntologyBackfillStateKey(profile: string, dim: number, tagKey: string): string {
  return `${profile}::${dim}::${tagKey}`
}

function recordOntologyBackfillCooldown(stateKey: string, now: number): void {
  if (cooldownOntologyBackfillKeys.size >= MAX_ONTOLOGY_BACKFILL_COOLDOWN_ENTRIES) {
    for (const [k, expireAt] of cooldownOntologyBackfillKeys.entries()) {
      if (expireAt <= now) {
        cooldownOntologyBackfillKeys.delete(k)
      }
    }
    while (cooldownOntologyBackfillKeys.size >= MAX_ONTOLOGY_BACKFILL_COOLDOWN_ENTRIES) {
      const oldestKey = cooldownOntologyBackfillKeys.keys().next().value
      if (!oldestKey) break
      cooldownOntologyBackfillKeys.delete(oldestKey)
    }
  }
  cooldownOntologyBackfillKeys.set(stateKey, now + ONTOLOGY_BACKFILL_COOLDOWN_MS)
}

/**
 * 方案二核心调度器：异步不阻塞后台补算暂缺缓存的受控本体父节点及其直连子节点向量，
 * 回写本地 `tag_embeddings`（严禁上传云端），供下次构建维度树时直接命中原型吸附。
 *
 * - 主读路径 fire-and-forget 触发，严禁 `await` 阻塞首屏或违背 600ms 硬预算；
 * - 具备 in-flight 单飞去重与失败冷却保护，防止并发请求重复推理；
 * - 若调用方或单测需要等待回填落库，可显式 await 返回的 Promise（无待补项时返回 undefined）。
 */
export function scheduleOntologyTagEmbeddingBackfill(params: {
  db: any
  candidates: TagEmbeddingCandidate[]
  embeddingProfile: string
  embeddingDim: number
  isOmniReady: boolean
  embedFn:
    | ((
        texts: string[],
        options: { profile: string; dim: number; timeoutMs: number; skipAutoStart?: boolean }
      ) => Promise<unknown>)
    | undefined
}): Promise<number> | undefined {
  const { db, candidates, embeddingProfile, embeddingDim, isOmniReady, embedFn } = params
  if (
    !isOmniReady ||
    typeof embedFn !== 'function' ||
    !db ||
    typeof db.prepare !== 'function' ||
    ('open' in db && db.open === false) ||
    candidates.length === 0 ||
    !embeddingProfile ||
    embeddingDim <= 0
  ) {
    return undefined
  }

  const now = Date.now()
  const activeBatch: TagEmbeddingCandidate[] = []
  const batchStateKeys: string[] = []
  const seenKeys = new Set<string>()

  for (const cand of candidates) {
    const tagKey = cand.tagKey?.trim()
    const text = cand.text?.trim()
    if (!tagKey || !text || seenKeys.has(tagKey)) continue
    seenKeys.add(tagKey)

    const stateKey = buildOntologyBackfillStateKey(embeddingProfile, embeddingDim, tagKey)
    if (inFlightOntologyBackfillKeys.has(stateKey)) continue
    const cooldownUntil = cooldownOntologyBackfillKeys.get(stateKey)
    if (cooldownUntil !== undefined) {
      if (cooldownUntil > now) continue
      cooldownOntologyBackfillKeys.delete(stateKey)
    }
    inFlightOntologyBackfillKeys.add(stateKey)
    activeBatch.push({ tagKey, text })
    batchStateKeys.push(stateKey)
  }

  if (activeBatch.length === 0) return undefined

  const taskPromise = embedAndCacheMissingTags({
    db,
    candidates: activeBatch,
    embeddingProfile,
    embeddingDim,
    embedFn,
    logLabel: 'OntologyBackfill',
    skipAutoStart: true
  })
    .then(res => {
      if (res.failedKeys.length > 0 && !res.skippedClosedDb) {
        const expireAtNow = Date.now()
        for (const failedKey of res.failedKeys) {
          recordOntologyBackfillCooldown(
            buildOntologyBackfillStateKey(embeddingProfile, embeddingDim, failedKey),
            expireAtNow
          )
        }
      }
      if (res.saved > 0) {
        logger.debug(
          LogCategory.VIRTUAL_DIRECTORY,
          `[TagTreeQuery] 后台已补算并回写 ${res.saved} 条本体父/子节点向量缓存 (${embeddingProfile}:${embeddingDim})`
        )
      }
      return res.saved
    })
    .catch(err => {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        '[TagTreeQuery] 本体父节点后台向量补算调度异常:',
        err
      )
      const expireAtNow = Date.now()
      for (const sk of batchStateKeys) {
        recordOntologyBackfillCooldown(sk, expireAtNow)
      }
      return 0
    })
    .finally(() => {
      for (const sk of batchStateKeys) {
        inFlightOntologyBackfillKeys.delete(sk)
      }
    })

  return taskPromise
}

/**
 * Step 2：识别纯单媒体域（主域占比 >= 80%，遵循 ADR-0072）的既有本体父节点，
 * 仅从 `tag_embeddings` 本地只读缓存组装原型向量（零同步 `batchEmbedText` 推理增量），
 * 并收集暂缺缓存的本体父/子节点清单供调用方异步不阻塞补算。
 */
export function buildOntologyParentPrototypes(params: {
  db: any
  group: DimensionGroup
  hierarchizedTags: DimensionTag[]
  tagDomainMap: Map<string, MediaDomain>
  embeddingProfile: string
  embeddingDim: number
  isRootDimensionCodeOrName: (g: DimensionGroup, code?: string) => boolean
  loadCachedTagEmbeddings: (
    db: any,
    keys: string[],
    profile: string,
    dim: number
  ) => Map<string, number[]>
}): {
  ontologyParentsByDomain: Map<MediaDomain, OntologyParentEntry[]>
  ontologyParentByCode: Map<string, OntologyParentEntry>
  hierarchizedTagByCode: Map<string, DimensionTag>
  childrenByParentCode: Map<string, DimensionTag[]>
  missingVectorCandidates: TagEmbeddingCandidate[]
} {
  const {
    db,
    group,
    hierarchizedTags,
    tagDomainMap,
    embeddingProfile,
    embeddingDim,
    isRootDimensionCodeOrName,
    loadCachedTagEmbeddings
  } = params

  const ontologyParentsByDomain = new Map<MediaDomain, OntologyParentEntry[]>()
  const ontologyParentByCode = new Map<string, OntologyParentEntry>()
  const hierarchizedTagByCode = new Map<string, DimensionTag>()
  for (const ht of hierarchizedTags) {
    if (ht.code) hierarchizedTagByCode.set(ht.code, ht)
  }

  const childrenByParentCode = new Map<string, DimensionTag[]>()
  for (const ht of hierarchizedTags) {
    const pCode = ht.viaParentCode
    if (pCode && !isRootDimensionCodeOrName(group, pCode) && pCode !== ht.code) {
      let list = childrenByParentCode.get(pCode)
      if (!list) {
        list = []
        childrenByParentCode.set(pCode, list)
      }
      list.push(ht)
    }
  }

  const candidateOntologyEntries: OntologyParentEntry[] = []
  for (const ht of hierarchizedTags) {
    if (!ht.code || ht.code.includes('.cluster_') || isRootDimensionCodeOrName(group, ht.code)) {
      continue
    }
    const directChildren = childrenByParentCode.get(ht.code)
    if (!directChildren || directChildren.length === 0) continue

    const domainCounts = new Map<MediaDomain, number>()
    let nonGeneralTotal = 0
    for (const ch of directChildren) {
      const d = tagDomainMap.get(ch.code || ch.tagValue || '') || 'general'
      if (d !== 'general') {
        domainCounts.set(d, (domainCounts.get(d) || 0) + 1)
        nonGeneralTotal += 1
      }
    }
    let primaryDomain: MediaDomain = tagDomainMap.get(ht.code || ht.tagValue || '') || 'general'
    if (nonGeneralTotal > 0) {
      let bestDom: MediaDomain = 'general'
      let bestCnt = 0
      for (const [dom, cnt] of domainCounts.entries()) {
        if (cnt > bestCnt) {
          bestCnt = cnt
          bestDom = dom
        }
      }
      // 纯单域门禁（ADR-0072）：主域占比 < 80% 的混合多域本体父节点不参与原型吸附与同名归并
      if (bestCnt / nonGeneralTotal < 0.8) {
        continue
      }
      primaryDomain = bestDom
    }
    const entry: OntologyParentEntry = {
      tag: ht,
      domain: primaryDomain,
      children: directChildren
    }
    candidateOntologyEntries.push(entry)
    ontologyParentByCode.set(ht.code, entry)
    let domList = ontologyParentsByDomain.get(primaryDomain)
    if (!domList) {
      domList = []
      ontologyParentsByDomain.set(primaryDomain, domList)
    }
    domList.push(entry)
  }

  const missingVectorCandidates: TagEmbeddingCandidate[] = []
  const seenMissingCandidateKeys = new Set<string>()
  const collectMissingCandidate = (tag: DimensionTag) => {
    const tagKey = (tag.code || tag.tagValue || '').trim()
    const text = (tag.tagValue || '').trim()
    if (!tagKey || !text || RAW_CONTROLLED_CODE_TEXT_RE.test(text)) return
    if (seenMissingCandidateKeys.has(tagKey)) return
    seenMissingCandidateKeys.add(tagKey)
    missingVectorCandidates.push({ tagKey, text })
  }

  if (candidateOntologyEntries.length > 0 && db) {
    const ontoKeys: string[] = []
    for (const entry of candidateOntologyEntries) {
      if (entry.tag.code) ontoKeys.push(entry.tag.code)
      if (entry.tag.tagValue) ontoKeys.push(entry.tag.tagValue)
      for (const ch of entry.children) {
        if (ch.code) ontoKeys.push(ch.code)
        if (ch.tagValue) ontoKeys.push(ch.tagValue)
      }
    }
    const ontoEmbCache = loadCachedTagEmbeddings(db, ontoKeys, embeddingProfile, embeddingDim)
    let missingPrototypeCount = 0
    const missingPrototypeSamples: string[] = []

    for (const entry of candidateOntologyEntries) {
      const parentVec =
        (entry.tag.code ? ontoEmbCache.get(entry.tag.code) : undefined) ||
        (entry.tag.tagValue ? ontoEmbCache.get(entry.tag.tagValue) : undefined)
      const childVecs: number[][] = []
      for (const ch of entry.children) {
        const cv =
          (ch.code ? ontoEmbCache.get(ch.code) : undefined) ||
          (ch.tagValue ? ontoEmbCache.get(ch.tagValue) : undefined)
        if (cv && cv.length > 0) childVecs.push(cv)
      }
      entry.prototypeEmbedding = computeOntologyPrototypeEmbedding(parentVec, childVecs)
      if (!entry.prototypeEmbedding) {
        missingPrototypeCount += 1
        if (missingPrototypeSamples.length < MAX_MISSING_ONTOLOGY_LOG_SAMPLES) {
          const label = entry.tag.tagValue || entry.tag.code || ''
          const idSuffix = entry.tag.code ? `(${entry.tag.code})` : ''
          missingPrototypeSamples.push(`${label}${idSuffix}`)
        }
        collectMissingCandidate(entry.tag)
        for (const ch of entry.children) {
          collectMissingCandidate(ch)
        }
      }
    }

    if (missingPrototypeCount > 0) {
      logger.debug(
        LogCategory.VIRTUAL_DIRECTORY,
        `[TagTreeQuery] 共 ${missingPrototypeCount} 个本体父节点暂缺缓存向量，本次仅参与血缘与同名归并 (示例: ${missingPrototypeSamples.join('、')})`
      )
    }
  }

  return {
    ontologyParentsByDomain,
    ontologyParentByCode,
    hierarchizedTagByCode,
    childrenByParentCode,
    missingVectorCandidates
  }
}

/** Step 6 原型竞争吸附阈值常量（同步与决策仲裁异步版共享单一事实源） */
export const COMPETITION_MIN_SIM = 0.64
export const COMPETITION_HIGH_CONF = 0.74
export const COMPETITION_MARGIN = 0.03
export const ONTOLOGY_AUTHORITY_BIAS = 0.03

/** Step 6 灰区决策模型仲裁默认参数 */
export const DECISION_ONTOLOGY_MIN_CONFIDENCE = 0.55
export const DECISION_ONTOLOGY_MAX_ITEMS = 24
export const DECISION_ONTOLOGY_BATCH_SIZE = 4
export const DECISION_ONTOLOGY_BATCH_TIMEOUT_MS = 1500
export const DECISION_ONTOLOGY_TOTAL_BUDGET_MS = 4500
export const DECISION_ONTOLOGY_TIMEOUT_MS = DECISION_ONTOLOGY_TOTAL_BUDGET_MS
export const DECISION_ONTOLOGY_MAX_CANDIDATES = 4

export interface PostClusterPrototypeCompetitionParams {
  db: any
  wsKey: string | undefined
  rootGroupCode: string
  embeddingProfile: string
  embeddingDim: number
  remainingForCompetition: DimensionTag[]
  tagDomainMap: Map<string, MediaDomain>
  ontologyParentsByDomain: Map<MediaDomain, OntologyParentEntry[]>
  activeLeafClustersByDomain: Map<MediaDomain, ActiveLeafClusterTarget[]>
  assignedMemberTags: Set<DimensionTag>
  absorbedIntoOntologyMap: Map<DimensionTag, DimensionTag[]>
  tagFilesMap?: Map<string, Set<string>>
  pathCountMap?: Record<string, number>
  recordAbsorbedUnderOntology: (
    parentTag: DimensionTag,
    member: DimensionTag,
    domain: MediaDomain
  ) => void
  attachMemberUnderCluster: (
    member: DimensionTag,
    clusterCode: string,
    clusterCodePath: string,
    clusterNamePath: string,
    memberLevel: number,
    domain: MediaDomain
  ) => void
  resolveMemberFileSetAndCount: (members: DimensionTag[]) => {
    fileSet: Set<string>
    fileCount: number
  }
  loadCachedTagEmbeddings: (
    db: any,
    keys: string[],
    profile: string,
    dim: number
  ) => Map<string, number[]>
}

export interface DecisionCompetitionOptions {
  timeoutMs?: number
  batchSize?: number
  batchTimeoutMs?: number
  totalBudgetMs?: number
  maxItems?: number
  minConfidence?: number
}

type PrototypeCompetitor =
  | { kind: 'ontology'; entry: OntologyParentEntry; rawSim: number; score: number }
  | { kind: 'cluster'; target: ActiveLeafClusterTarget; rawSim: number; score: number }

interface EvaluatedCompetitionItem {
  tag: DimensionTag
  domain: MediaDomain
  candidates: PrototypeCompetitor[]
  best: PrototypeCompetitor
  secondScore: number
  vectorWinner?: PrototypeCompetitor
  isGrayZone: boolean
}

function evaluateCompetitionItems(
  params: PostClusterPrototypeCompetitionParams
): EvaluatedCompetitionItem[] {
  const {
    db,
    embeddingProfile,
    embeddingDim,
    remainingForCompetition,
    tagDomainMap,
    ontologyParentsByDomain,
    activeLeafClustersByDomain,
    loadCachedTagEmbeddings
  } = params

  if (remainingForCompetition.length === 0 || !db) return []

  const remKeys: string[] = []
  for (const u of remainingForCompetition) {
    if (u.code) remKeys.push(u.code)
    if (u.tagValue) remKeys.push(u.tagValue)
  }
  const remEmbCache = loadCachedTagEmbeddings(db, remKeys, embeddingProfile, embeddingDim)
  const evaluated: EvaluatedCompetitionItem[] = []

  for (const u of remainingForCompetition) {
    const uVec =
      (u.code ? remEmbCache.get(u.code) : undefined) ||
      (u.tagValue ? remEmbCache.get(u.tagValue) : undefined)
    if (!uVec || uVec.length === 0) continue

    const domain =
      (u.meta?.mediaDomain as MediaDomain) ||
      tagDomainMap.get(u.code || u.tagValue || '') ||
      'general'
    const domainOntos = ontologyParentsByDomain.get(domain) || []
    const domainLeafClusters = activeLeafClustersByDomain.get(domain) || []
    if (domainOntos.length === 0 && domainLeafClusters.length === 0) continue

    const candidates: PrototypeCompetitor[] = []
    for (const entry of domainOntos) {
      const proto = entry.prototypeEmbedding
      if (!proto || proto.length !== uVec.length) continue
      const rawSim = cosineSimilarityDense(uVec, proto)
      if (!Number.isFinite(rawSim)) continue
      candidates.push({ kind: 'ontology', entry, rawSim, score: rawSim + ONTOLOGY_AUTHORITY_BIAS })
    }
    for (const target of domainLeafClusters) {
      if (target.memberTags.length >= MAX_CLUSTER_LEAF_CAPACITY) continue
      const cent = target.centroidEmbedding
      if (!cent || cent.length !== uVec.length) continue
      const rawSim = cosineSimilarityDense(uVec, cent)
      if (!Number.isFinite(rawSim)) continue
      candidates.push({ kind: 'cluster', target, rawSim, score: rawSim })
    }

    if (candidates.length === 0) continue

    candidates.sort((a, b) => b.score - a.score)
    const best = candidates[0]
    const secondScore = candidates.length > 1 ? candidates[1].score : Number.NEGATIVE_INFINITY
    const hasLowMargin =
      Number.isFinite(secondScore) && best.score - secondScore < COMPETITION_MARGIN
    const inGraySimBand = best.rawSim >= COMPETITION_MIN_SIM && best.rawSim < COMPETITION_HIGH_CONF

    const vectorWinner =
      best.rawSim >= COMPETITION_MIN_SIM &&
      (!Number.isFinite(secondScore) ||
        best.score - secondScore >= COMPETITION_MARGIN ||
        best.rawSim >= COMPETITION_HIGH_CONF)
        ? best
        : undefined

    const isGrayZone = best.rawSim >= COMPETITION_MIN_SIM && (hasLowMargin || inGraySimBand)

    evaluated.push({
      tag: u,
      domain,
      candidates,
      best,
      secondScore,
      vectorWinner,
      isGrayZone
    })
  }

  return evaluated
}

function describeCompetitor(comp: PrototypeCompetitor): {
  label: string
  kind: 'ontology' | 'cluster'
} {
  if (comp.kind === 'ontology') {
    return {
      label: (comp.entry.tag.tagValue || comp.entry.tag.code || '').trim(),
      kind: 'ontology'
    }
  }
  return {
    label: (comp.target.clusterNode.tagValue || comp.target.clusterCode || '').trim(),
    kind: 'cluster'
  }
}

function applyCompetitionWinner(
  params: PostClusterPrototypeCompetitionParams,
  u: DimensionTag,
  domain: MediaDomain,
  winner: PrototypeCompetitor,
  dirtyClusterMembersByDomain: Map<MediaDomain, Map<string, string[]>>
): void {
  const {
    wsKey,
    assignedMemberTags,
    absorbedIntoOntologyMap,
    tagFilesMap,
    pathCountMap,
    recordAbsorbedUnderOntology,
    attachMemberUnderCluster,
    resolveMemberFileSetAndCount
  } = params

  if (winner.kind === 'ontology') {
    recordAbsorbedUnderOntology(winner.entry.tag, u, domain)
    return
  }

  if (winner.target.memberTags.length >= MAX_CLUSTER_LEAF_CAPACITY) return

  assignedMemberTags.add(u)
  const target = winner.target
  target.memberTags.push(u)
  attachMemberUnderCluster(
    u,
    target.clusterCode,
    target.clusterCodePath,
    target.clusterNamePath,
    target.memberLevel,
    domain
  )
  const { fileSet: updSet, fileCount: updCount } = resolveMemberFileSetAndCount(target.memberTags)
  target.clusterNode.fileCount = updCount
  if (target.clusterNode.meta) {
    target.clusterNode.meta.clusterMemberCount = target.memberTags.length
  }
  if (tagFilesMap && updSet.size > 0) {
    tagFilesMap.set(target.clusterCode, updSet)
  }
  if (pathCountMap) {
    const normC = normalizeCodePath(target.clusterCodePath)
    if (normC) pathCountMap[normC] = updCount
  }
  if (target.parentGroupNode && target.parentGroupCode) {
    if (target.parentIsOntology) {
      let list = absorbedIntoOntologyMap.get(target.parentGroupNode)
      if (!list) {
        list = []
        absorbedIntoOntologyMap.set(target.parentGroupNode, list)
      }
      list.push(u)
    } else {
      // 普通多级 L1 容器同步增量文件集与计数
      const parentSet = new Set<string>(tagFilesMap?.get(target.parentGroupCode) || [])
      for (const fp of updSet) parentSet.add(fp)
      if (parentSet.size > 0) {
        target.parentGroupNode.fileCount = parentSet.size
        if (tagFilesMap) {
          tagFilesMap.set(target.parentGroupCode, parentSet)
        }
        if (pathCountMap && target.parentGroupNode.codePath) {
          const normP = normalizeCodePath(target.parentGroupNode.codePath)
          if (normP) pathCountMap[normP] = parentSet.size
        }
      }
      if (target.parentGroupNode.meta) {
        target.parentGroupNode.meta.clusterMemberCount =
          (Number(target.parentGroupNode.meta.clusterMemberCount) || 0) + 1
      }
    }
  }

  const winClusterId =
    target.clusterId || (target.clusterNode.meta?.clusterId as string | undefined)
  const memberKey = u.code || u.tagValue
  if (wsKey && winClusterId && memberKey) {
    let domMap = dirtyClusterMembersByDomain.get(domain)
    if (!domMap) {
      domMap = new Map<string, string[]>()
      dirtyClusterMembersByDomain.set(domain, domMap)
    }
    let mList = domMap.get(winClusterId)
    if (!mList) {
      mList = []
      domMap.set(winClusterId, mList)
    }
    mList.push(memberKey)
  }
}

function flushDirtyClusterSnapshots(
  params: PostClusterPrototypeCompetitionParams,
  dirtyClusterMembersByDomain: Map<MediaDomain, Map<string, string[]>>
): void {
  const { db, wsKey, rootGroupCode, embeddingProfile } = params
  if (!wsKey || dirtyClusterMembersByDomain.size === 0) return

  for (const [dom, clusterAdditions] of dirtyClusterMembersByDomain.entries()) {
    const existingSnaps = loadPanClusterSnapshots(db, wsKey, rootGroupCode, dom, embeddingProfile)
    if (existingSnaps.length === 0) continue
    let changed = false
    const updatedSnaps = existingSnaps.map(snap => {
      const added = clusterAdditions.get(snap.clusterId)
      const mergedKeys =
        added && added.length > 0
          ? Array.from(new Set([...snap.memberTagKeys, ...added]))
          : snap.memberTagKeys
      if (mergedKeys.length !== snap.memberTagKeys.length) {
        changed = true
      }
      return {
        clusterId: snap.clusterId,
        folderName: snap.displayName,
        path: snap.path,
        conceptCode: snap.conceptCode,
        namingTier: snap.namingTier,
        centroidEmbedding: snap.centroidEmbedding,
        fingerprints: mergedKeys
      }
    })
    if (changed) {
      savePanClusterSnapshots(db, wsKey, rootGroupCode, dom, embeddingProfile, updatedSnaps)
    }
  }
}

/**
 * Step 6：聚类后统一原型竞争吸附（同域本体原型 +0.03 权威偏置 vs 本轮活跃末级簇原始质心）。
 * 当残余孤儿竞争胜出聚类簇 C 并归入时，同步更新内存计数与 `pan_cluster_snapshots` 持久化快照，
 * 确保下次 SWR 冷加载不丢失被吸附成员。
 */
export function runPostClusterPrototypeCompetition(
  params: PostClusterPrototypeCompetitionParams
): void {
  const evaluated = evaluateCompetitionItems(params)
  if (evaluated.length === 0) return

  const dirtyClusterMembersByDomain = new Map<MediaDomain, Map<string, string[]>>()
  for (const item of evaluated) {
    if (item.vectorWinner) {
      applyCompetitionWinner(
        params,
        item.tag,
        item.domain,
        item.vectorWinner,
        dirtyClusterMembersByDomain
      )
    }
  }
  flushDirtyClusterSnapshots(params, dirtyClusterMembersByDomain)
}

function rejectOnDecisionAbort(signal: AbortSignal): {
  promise: Promise<never>
  cleanup: () => void
} {
  if (signal.aborted) {
    return {
      promise: Promise.reject(new Error('decision_timeout')),
      cleanup: () => {}
    }
  }
  let onAbort: (() => void) | undefined
  const promise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('decision_timeout'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  return {
    promise,
    cleanup: () => {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort)
        onAbort = undefined
      }
    }
  }
}

/**
 * Step 6 增强版：在纯向量竞争结果之上，对灰区项（Top-1 与 Top-2 差值 < COMPETITION_MARGIN
 * 或 Top-1 余弦落在 [COMPETITION_MIN_SIM, COMPETITION_HIGH_CONF)）启用决策模型批量仲裁。
 * - 决策模型未就绪、超时（默认单批 1500ms / 总预算 4500ms）、降级 tier3_deterministic_fallback 或抛错时透明回退纯向量结果。
 * - 按微批（默认 4 题/批）串行提交，已完成微批结果立即保留，后续微批超时或异常仅回退剩余项。
 */
export async function runPostClusterPrototypeCompetitionWithDecision(
  params: PostClusterPrototypeCompetitionParams,
  decisionOptions: DecisionCompetitionOptions = {}
): Promise<void> {
  const evaluated = evaluateCompetitionItems(params)
  if (evaluated.length === 0) return

  const winners = new Map<EvaluatedCompetitionItem, PrototypeCompetitor | undefined>()
  const grayItems: EvaluatedCompetitionItem[] = []

  for (const item of evaluated) {
    winners.set(item, item.vectorWinner)
    if (item.isGrayZone) {
      grayItems.push(item)
    }
  }

  let decisionRuntime: ReturnType<typeof getDecisionRuntimeSingleton> | undefined
  let isDecisionReady = false
  if (grayItems.length > 0) {
    try {
      decisionRuntime = getDecisionRuntimeSingleton()
      isDecisionReady = Boolean(decisionRuntime?.isReady())
      if (!isDecisionReady) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[DecisionOntologyFusion] Decision runtime not ready; falling back to vector competition'
        )
      }
    } catch (err) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[DecisionOntologyFusion] Decision runtime unavailable; falling back to vector competition: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    }
  }

  if (grayItems.length > 0 && isDecisionReady && decisionRuntime) {
    const startMs = Date.now()
    const totalBudgetMs = Math.max(
      1,
      decisionOptions.totalBudgetMs ??
        decisionOptions.timeoutMs ??
        DECISION_ONTOLOGY_TOTAL_BUDGET_MS
    )
    const batchTimeoutMs = Math.max(
      1,
      decisionOptions.batchTimeoutMs ?? Math.min(DECISION_ONTOLOGY_BATCH_TIMEOUT_MS, totalBudgetMs)
    )
    const maxItems = Math.max(1, decisionOptions.maxItems ?? DECISION_ONTOLOGY_MAX_ITEMS)
    const batchSize = Math.max(
      1,
      Math.min(decisionOptions.batchSize ?? DECISION_ONTOLOGY_BATCH_SIZE, maxItems)
    )
    const minConfidence = decisionOptions.minConfidence ?? DECISION_ONTOLOGY_MIN_CONFIDENCE

    let arbitrated = 0
    let flipped = 0
    let vetoed = 0

    for (let offset = 0; offset < grayItems.length; offset += batchSize) {
      const remainingBudgetMs = totalBudgetMs - (Date.now() - startMs)
      if (remainingBudgetMs <= 0) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `[DecisionOntologyFusion] Total budget (${totalBudgetMs}ms) exhausted before processing batch offset=${offset}; keeping completed batches and vector fallback for remaining`
        )
        break
      }
      const effectiveBatchTimeoutMs = Math.min(batchTimeoutMs, remainingBudgetMs)
      const chunk = grayItems.slice(offset, offset + batchSize)
      const optionMaps: Array<Map<string, PrototypeCompetitor>> = []
      const stateItems: Array<{
        id: string
        tag: string
        domain: MediaDomain
        candidates: Array<{
          key: string
          kind: 'ontology' | 'cluster'
          label: string
          score: number
        }>
      }> = []
      const questions: DecisionQuestion[] = []

      for (let idx = 0; idx < chunk.length; idx += 1) {
        const item = chunk[idx]
        const topCandidates = item.candidates.slice(0, DECISION_ONTOLOGY_MAX_CANDIDATES)
        const optionMap = new Map<string, PrototypeCompetitor>()
        const options: DecisionOptionSpec[] = []
        const stateCandidates: Array<{
          key: string
          kind: 'ontology' | 'cluster'
          label: string
          score: number
        }> = []

        for (let cIdx = 0; cIdx < topCandidates.length; cIdx += 1) {
          const comp = topCandidates[cIdx]
          const optKey = `opt_${cIdx}`
          const desc = describeCompetitor(comp)
          optionMap.set(optKey, comp)
          options.push({
            key: optKey,
            description: `${desc.kind}: ${desc.label}`
          })
          stateCandidates.push({
            key: optKey,
            kind: desc.kind,
            label: desc.label,
            score: Number(comp.score.toFixed(4))
          })
        }
        options.push({
          key: DECISION_ESCAPE_OPTION_KEY,
          description: 'None of the candidate categories fit this tag'
        })

        optionMaps.push(optionMap)
        stateItems.push({
          id: `item_${idx}`,
          tag: (item.tag.tagValue || item.tag.code || '').trim(),
          domain: item.domain,
          candidates: stateCandidates
        })
        questions.push({
          id: `q_${idx}`,
          type: 'choice',
          instructions: `Select the best parent ontology node or leaf cluster for tag item_${idx}, or choose ${DECISION_ESCAPE_OPTION_KEY} if none fit.`,
          options,
          candidateTruncated: item.candidates.length > DECISION_ONTOLOGY_MAX_CANDIDATES
        })
      }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), effectiveBatchTimeoutMs)
      timer.unref?.()
      const abortRace = rejectOnDecisionAbort(controller.signal)
      let batchResult: Awaited<ReturnType<typeof decisionRuntime.cachingPort.batchEvaluate>>
      try {
        batchResult = await Promise.race([
          decisionRuntime.cachingPort.batchEvaluate(
            { task: 'ontology_cluster_gray_zone_arbitration', items: stateItems },
            questions,
            { signal: controller.signal }
          ),
          abortRace.promise
        ])
      } catch (err) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          controller.signal.aborted
            ? `[DecisionOntologyFusion] Batch offset=${offset} timed out after ${effectiveBatchTimeoutMs}ms; keeping completed batches and vector fallback for remaining`
            : `[DecisionOntologyFusion] Batch offset=${offset} failed; keeping completed batches and vector fallback for remaining: ${
                err instanceof Error ? err.message : String(err)
              }`
        )
        break
      } finally {
        clearTimeout(timer)
        abortRace.cleanup()
      }

      if (controller.signal.aborted) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `[DecisionOntologyFusion] Batch offset=${offset} aborted after ${effectiveBatchTimeoutMs}ms; keeping completed batches and vector fallback for remaining`
        )
        break
      }
      if (!batchResult || batchResult.tier === 'tier3_deterministic_fallback') {
        const reason = batchResult?.degradeChain?.[0]?.reason || 'tier3_deterministic_fallback'
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `[DecisionOntologyFusion] Decision engine degraded (${reason}); keeping vector fallback`
        )
        continue
      }

      for (let idx = 0; idx < chunk.length; idx += 1) {
        const item = chunk[idx]
        const answer = batchResult.answers[`q_${idx}`]
        if (!answer || answer.type !== 'choice' || !answer.choiceKey) continue

        if (answer.choiceKey === DECISION_ESCAPE_OPTION_KEY) {
          if (item.best.rawSim < COMPETITION_HIGH_CONF) {
            const prevWinner = winners.get(item)
            winners.set(item, undefined)
            if (prevWinner) {
              vetoed += 1
            }
          }
          continue
        }

        const chosen = optionMaps[idx].get(answer.choiceKey)
        if (
          chosen &&
          answer.route === 'auto' &&
          Number.isFinite(answer.confidence) &&
          answer.confidence >= minConfidence
        ) {
          const prevWinner = winners.get(item)
          winners.set(item, chosen)
          arbitrated += 1
          if (chosen !== prevWinner) {
            flipped += 1
          }
        }
      }
    }

    const elapsedMs = Date.now() - startMs
    logger.info(
      LogCategory.VIRTUAL_DIRECTORY,
      `[DecisionOntologyFusion] grayItems=${grayItems.length} arbitrated=${arbitrated} flipped=${flipped} vetoed=${vetoed} elapsedMs=${elapsedMs}`
    )
  }

  const dirtyClusterMembersByDomain = new Map<MediaDomain, Map<string, string[]>>()
  for (const item of evaluated) {
    const finalWinner = winners.get(item)
    if (finalWinner) {
      applyCompetitionWinner(
        params,
        item.tag,
        item.domain,
        finalWinner,
        dirtyClusterMembersByDomain
      )
    }
  }
  flushDirtyClusterSnapshots(params, dirtyClusterMembersByDomain)
}

/**
 * 同步吸纳/归并目标本体父节点及其组内祖先链的 `_panClusterChildrenMap` 穿透边、
 * 物理去重 `fileCount` 与 `pathCountMap`。
 */
export function syncAbsorbedOntologyAncestors(params: {
  group: DimensionGroup
  absorbedIntoOntologyMap: Map<DimensionTag, DimensionTag[]>
  hierarchizedTagByCode: Map<string, DimensionTag>
  childrenByParentCode: Map<string, DimensionTag[]>
  clusteredMemberTags: DimensionTag[]
  tagFilesMap?: Map<string, Set<string>>
  pathCountMap?: Record<string, number>
  isRootDimensionCodeOrName: (g: DimensionGroup, code?: string) => boolean
  addPanEdge: (parentCode: string, childCode: string) => void
  resolveMemberFileSetAndCount: (members: DimensionTag[]) => {
    fileSet: Set<string>
    fileCount: number
  }
}): DimensionTag[] {
  const {
    group,
    absorbedIntoOntologyMap,
    hierarchizedTagByCode,
    childrenByParentCode,
    clusteredMemberTags,
    tagFilesMap,
    pathCountMap,
    isRootDimensionCodeOrName,
    addPanEdge,
    resolveMemberFileSetAndCount
  } = params

  const absorbedOntologyMemberTags: DimensionTag[] = []
  if (absorbedIntoOntologyMap.size === 0) return absorbedOntologyMemberTags

  const affectedOntologyAncestors = new Set<DimensionTag>()
  for (const [ontoParent, addedMembers] of absorbedIntoOntologyMap.entries()) {
    const pCode = ontoParent.code || ontoParent.tagValue
    for (const m of addedMembers) {
      if (m.meta?.isClusterAbsorbed === true) {
        if (m.code) addPanEdge(pCode, m.code)
        if (m.tagValue) addPanEdge(pCode, m.tagValue)
        if (!clusteredMemberTags.includes(m)) {
          absorbedOntologyMemberTags.push(m)
        }
      }
    }
    let cur: DimensionTag | undefined = ontoParent
    const walkVisited = new Set<string>()
    while (cur) {
      affectedOntologyAncestors.add(cur)
      const curCode = cur.code || cur.tagValue
      if (walkVisited.has(curCode)) break
      walkVisited.add(curCode)
      const upperCode = cur.viaParentCode
      if (
        upperCode &&
        !isRootDimensionCodeOrName(group, upperCode) &&
        hierarchizedTagByCode.has(upperCode)
      ) {
        addPanEdge(upperCode, curCode)
        cur = hierarchizedTagByCode.get(upperCode)
      } else {
        break
      }
    }
  }

  const sortedAffected = Array.from(affectedOntologyAncestors).sort(
    (a, b) => (b.level || 1) - (a.level || 1)
  )
  for (const anc of sortedAffected) {
    const ancCode = anc.code || anc.tagValue
    const allSubMembers: DimensionTag[] = [anc]
    const directOntoChildren = childrenByParentCode.get(ancCode) || []
    allSubMembers.push(...directOntoChildren)
    const directAdded = absorbedIntoOntologyMap.get(anc) || []
    allSubMembers.push(...directAdded)
    const mergedFileSet = new Set<string>()
    const { fileSet: directSet } = resolveMemberFileSetAndCount(allSubMembers)
    for (const fp of directSet) mergedFileSet.add(fp)
    for (const ch of directOntoChildren) {
      const chFiles =
        (ch.code ? tagFilesMap?.get(ch.code) : undefined) ||
        (ch.tagValue ? tagFilesMap?.get(ch.tagValue) : undefined)
      if (chFiles) {
        for (const fp of chFiles) mergedFileSet.add(fp)
      }
    }
    if (mergedFileSet.size > 0) {
      anc.fileCount = mergedFileSet.size
      if (tagFilesMap) {
        if (anc.code) tagFilesMap.set(anc.code, mergedFileSet)
        if (anc.tagValue) tagFilesMap.set(anc.tagValue, mergedFileSet)
      }
      if (pathCountMap && anc.codePath) {
        const normAncPath = normalizeCodePath(anc.codePath)
        if (normAncPath) pathCountMap[normAncPath] = mergedFileSet.size
      }
    }
  }

  return absorbedOntologyMemberTags
}
