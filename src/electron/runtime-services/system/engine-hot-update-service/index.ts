export type {
  FailureKind,
  NegativeCacheEntry,
  EngineRuntimeAdapter,
  HotUpdateCheckOutcome,
  CompanionHydrationResult,
  BaselineVerifyResult
} from './types'

export {
  renameWithAvRetry,
  findEngineDownloaderDirsInSlot,
  verifyEngineDownloaderVcrtInSlot,
  ensureAppLocalVcrt,
  verifyBaselineCompanions
} from './vcrt-and-companions'

export { EngineHotUpdateService, engineHotUpdateService } from './engine-hot-update-service'
