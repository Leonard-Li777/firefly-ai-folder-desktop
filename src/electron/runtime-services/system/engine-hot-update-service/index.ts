export type {
  FailureKind,
  NegativeCacheEntry,
  DefectivePackageRecord,
  SlotMetaRecord,
  BackgroundRepairOutcome,
  EngineRuntimeAdapter,
  HotUpdateCheckOutcome,
  CompanionHydrationResult,
  BaselineVerifyResult
} from './types'

export {
  renameWithAvRetry,
  readPeMachineSafe,
  unwrapSingleTopLevelDirIfNeeded,
  findEngineDownloaderDirsInSlot,
  verifyEngineDownloaderVcrtInSlot,
  ensureAppLocalVcrt,
  verifyBaselineCompanions,
  isTransientIoError,
  isDeterministicPackageDefectError,
  isContractFailureError
} from './vcrt-and-companions'

export {
  WIN_ARCHIVE_TEMP_SUFFIX_RE,
  PS_FALLBACK_MAX_PATH_LENGTH,
  resolveWinTarExe,
  resolveWinPowerShellExe,
  normalizeArchiveEntryPath,
  isWithinRoot,
  assertSafeArchiveEntries,
  inspectZipCentralDirectory,
  parseTarListOutput,
  collectBusinessFiles,
  verifyExtractedFiles,
  installNewDirectory,
  replaceDirectory,
  chmodAndRemoveRecursive,
  spawnCommandWithTimeout,
  extractArchiveSafe,
  type ArchiveError,
  type ArchiveErrorCode,
  type ArchiveEntryInfo,
  type ExtractArchiveSafeOptions,
  type SpawnResult,
  type SpawnCommandFn
} from './archive-extract-safe'

export { SLOT_META_FILENAME } from './engine-hot-update-reconcile'

export { EngineHotUpdateService, engineHotUpdateService } from './engine-hot-update-service'
