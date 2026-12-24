/**
 * 萤核千寻单库（Single-Vault）5 阶段代际切换器
 * VALIDATE -> QUIESCE -> PURGE -> REBIND -> DONE
 */

import fs from 'fs'
import path from 'path'
import { SEARCH_FREE_HARD_IGNORE_PATTERNS } from '../../../shared/edition-capabilities'

export type SwitchStage = 'VALIDATE' | 'QUIESCE' | 'PURGE' | 'REBIND' | 'DONE' | 'FAILED'

export interface SwitchJournalRecord {
  version: 1
  stage: SwitchStage
  workspaceGeneration: number
  previousRootPath: string | null
  targetRootPath: string
  startedAt: string
  updatedAt: string
  error?: string
}

export interface SingleVaultSwitchHooks {
  validateTargetDir?: (targetRootPath: string) => Promise<void> | void
  quiesceActiveTasks: (generation: number) => Promise<void>
  purgeInternalIndex: (previousRootPath: string | null, generation: number) => Promise<void>
  rebindWorkspace: (
    targetRootPath: string,
    generation: number,
    hardIgnorePatterns: readonly string[]
  ) => Promise<void>
}

export interface SingleVaultSwitchResult {
  ok: true
  workspaceGeneration: number
  targetRootPath: string
  journalPath: string
  recoveredFromIncomplete?: boolean
}

const JOURNAL_FILENAME = 'switch-journal.json'

export function writeJournalFsync(journalPath: string, record: SwitchJournalRecord): void {
  const dir = path.dirname(journalPath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = `${journalPath}.tmp.${process.pid}`
  const payload = JSON.stringify(record, null, 2) + '\n'
  const fd = fs.openSync(tmpPath, 'w')
  try {
    fs.writeSync(fd, payload, 0, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmpPath, journalPath)
}

export function readSwitchJournal(userDataDir: string): SwitchJournalRecord | null {
  const journalPath = path.join(userDataDir, JOURNAL_FILENAME)
  if (!fs.existsSync(journalPath)) return null
  try {
    const raw = fs.readFileSync(journalPath, 'utf8')
    const parsed = JSON.parse(raw) as SwitchJournalRecord
    if (!parsed || typeof parsed.workspaceGeneration !== 'number' || !parsed.targetRootPath) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export class SingleVaultSwitcher {
  private generation: number
  private readonly userDataDir: string
  private readonly journalPath: string

  constructor(userDataDir: string, initialGeneration = 0) {
    this.userDataDir = userDataDir
    this.journalPath = path.join(userDataDir, JOURNAL_FILENAME)
    const existing = readSwitchJournal(userDataDir)
    this.generation = Math.max(initialGeneration, existing?.workspaceGeneration ?? 0)
  }

  getCurrentGeneration(): number {
    return this.generation
  }

  isGenerationCurrent(token: number): boolean {
    return token === this.generation
  }

  private defaultValidateTargetDir(targetRootPath: string): void {
    if (!targetRootPath || !path.isAbsolute(targetRootPath)) {
      throw new Error(`Invalid target workspace path: ${targetRootPath}`)
    }
    if (!fs.existsSync(targetRootPath)) {
      throw new Error(`Target workspace directory does not exist: ${targetRootPath}`)
    }
    if (!fs.statSync(targetRootPath).isDirectory()) {
      throw new Error(`Target workspace path is not a directory: ${targetRootPath}`)
    }
  }

  private persistStage(
    record: Omit<SwitchJournalRecord, 'updatedAt'>,
    stage: SwitchStage,
    error?: string
  ): SwitchJournalRecord {
    const next: SwitchJournalRecord = {
      ...record,
      stage,
      updatedAt: new Date().toISOString(),
      ...(error ? { error } : {})
    }
    writeJournalFsync(this.journalPath, next)
    return next
  }

  async switchVault(
    previousRootPath: string | null,
    targetRootPath: string,
    hooks: SingleVaultSwitchHooks
  ): Promise<SingleVaultSwitchResult> {
    const normalizedTarget = path.resolve(targetRootPath)
    const nextGeneration = this.generation + 1
    this.generation = nextGeneration

    const base: Omit<SwitchJournalRecord, 'stage' | 'updatedAt'> = {
      version: 1,
      workspaceGeneration: nextGeneration,
      previousRootPath: previousRootPath ? path.resolve(previousRootPath) : null,
      targetRootPath: normalizedTarget,
      startedAt: new Date().toISOString()
    }

    try {
      this.persistStage({ ...base, stage: 'VALIDATE' }, 'VALIDATE')
      if (hooks.validateTargetDir) {
        await hooks.validateTargetDir(normalizedTarget)
      } else {
        this.defaultValidateTargetDir(normalizedTarget)
      }

      this.persistStage({ ...base, stage: 'QUIESCE' }, 'QUIESCE')
      await hooks.quiesceActiveTasks(nextGeneration)

      this.persistStage({ ...base, stage: 'PURGE' }, 'PURGE')
      await hooks.purgeInternalIndex(base.previousRootPath, nextGeneration)

      this.persistStage({ ...base, stage: 'REBIND' }, 'REBIND')
      await hooks.rebindWorkspace(
        normalizedTarget,
        nextGeneration,
        SEARCH_FREE_HARD_IGNORE_PATTERNS
      )

      this.persistStage({ ...base, stage: 'DONE' }, 'DONE')
      return {
        ok: true,
        workspaceGeneration: nextGeneration,
        targetRootPath: normalizedTarget,
        journalPath: this.journalPath
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.persistStage({ ...base, stage: 'FAILED' }, 'FAILED', msg)
      throw err
    }
  }

  async recoverIfNeeded(hooks: SingleVaultSwitchHooks): Promise<SingleVaultSwitchResult | null> {
    const journal = readSwitchJournal(this.userDataDir)
    if (!journal || journal.stage === 'DONE') return null
    if (!fs.existsSync(journal.targetRootPath)) {
      this.persistStage(
        {
          version: 1,
          workspaceGeneration: journal.workspaceGeneration,
          previousRootPath: journal.previousRootPath,
          targetRootPath: journal.targetRootPath,
          startedAt: journal.startedAt,
          stage: 'FAILED'
        },
        'FAILED',
        'Recovery target directory no longer exists'
      )
      return null
    }
    const result = await this.switchVault(journal.previousRootPath, journal.targetRootPath, hooks)
    return { ...result, recoveredFromIncomplete: true }
  }
}
