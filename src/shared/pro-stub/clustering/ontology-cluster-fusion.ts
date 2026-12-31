import type { MediaDomain } from '@firefly/shared'
import type { DimensionGroup, DimensionTag } from '@firefly/types'
import type { TagEmbeddingCandidate } from '@runtime/filesystem/virtual-directory-service/pan-cluster-persistence'
import {
  DEBIASED_COMPETITION_MIN_SIM,
  DEBIASED_COMPETITION_HIGH_CONF,
  DEBIASED_COMPETITION_MARGIN,
  computeMeanVector,
  meanCenterVector,
  computeMeanCenteredCosine,
  deBiasVectorsWithBackgroundPool
} from '@pro/decision/ontology-vector-debias'

export {
  DEBIASED_COMPETITION_MIN_SIM,
  DEBIASED_COMPETITION_HIGH_CONF,
  DEBIASED_COMPETITION_MARGIN,
  computeMeanVector,
  meanCenterVector,
  computeMeanCenteredCosine,
  deBiasVectorsWithBackgroundPool
}

/**
 * 开源构建最小降级存根（`@pro/clustering/ontology-cluster-fusion`，真实实现位于 `apps/desktop/pro/src/clustering/`）
 */
export const MAX_CLUSTER_LEAF_CAPACITY = 30
export const DECISION_ONTOLOGY_DEFAULT_MAX_ITEMS = 96

export const ONTOLOGY_SHELL_NOUN_CODES: ReadonlySet<string> = new Set([
  'omw.entity',
  'omw.object',
  'omw.abstraction'
])

export function extractTagHypernymPaths(
  _tag: DimensionTag,
  _rootGroupCode: string,
  _rootDimensionCodes: ReadonlySet<string>
): string[][] | undefined {
  return undefined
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

export function buildOverrideLockSets(
  _db: any,
  _wsKey: string | undefined,
  _rootGroupCode: string,
  _embeddingProfile: string,
  _candidateDomains: Iterable<MediaDomain>
): OverrideLockSets {
  return { lockedMemberKeys: new Set<string>(), lockedClusterIds: new Set<string>() }
}

export function clearOntologyTagBackfillState(): void {}

export function scheduleOntologyTagEmbeddingBackfill(_params: {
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
  return undefined
}

export function buildOntologyParentPrototypes(_params: {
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
  return {
    ontologyParentsByDomain: new Map(),
    ontologyParentByCode: new Map(),
    hierarchizedTagByCode: new Map(),
    childrenByParentCode: new Map(),
    missingVectorCandidates: []
  }
}

export const COMPETITION_MIN_SIM = 0.64
export const COMPETITION_HIGH_CONF = 0.74
export const COMPETITION_MARGIN = 0.03
export const ONTOLOGY_AUTHORITY_BIAS = 0.03

export const DECISION_ONTOLOGY_MIN_CONFIDENCE = 0.55
export const DECISION_ONTOLOGY_MAX_ITEMS = 24
export const DECISION_ONTOLOGY_BATCH_SIZE = 12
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
  enableMeanCentering?: boolean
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
  includeHighSimForVeto?: boolean
}

export function runPostClusterPrototypeCompetition(
  _params: PostClusterPrototypeCompetitionParams
): void {}

export async function runPostClusterPrototypeCompetitionWithDecision(
  _params: PostClusterPrototypeCompetitionParams,
  _decisionOptions: DecisionCompetitionOptions = {}
): Promise<void> {}

export function syncAbsorbedOntologyAncestors(_params: {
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
  return []
}
