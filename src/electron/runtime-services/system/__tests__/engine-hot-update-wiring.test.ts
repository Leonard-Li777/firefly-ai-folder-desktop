import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  HOT_ENGINE_DOMAIN,
  canonicalJsonUtf8,
  type HotEngineEnvelope,
  type HotEnginePayload
} from '@firefly/shared'
import { EngineHotUpdateService } from '../engine-hot-update-service'

describe('EngineHotUpdateService runtime wiring', () => {
  let tmpDir: string
  let stateFilePath: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-hot-wiring-'))
    stateFilePath = path.join(tmpDir, 'hot-engines', 'state.json')
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('activates hot slot executable override on successful swap and rolls back on probe failure', async () => {
    const slotDir = path.join(tmpDir, 'slot-v2')
    fs.mkdirSync(slotDir, { recursive: true })
    const exeName = process.platform === 'win32' ? 'firefly-omni.exe' : 'firefly-omni'
    const exePath = path.join(slotDir, exeName)
    fs.writeFileSync(exePath, 'stub-binary', 'utf8')

    const svc = new EngineHotUpdateService({
      stateFilePath,
      desktopVersion: '4.1.0'
    })

    const calls: string[] = []
    svc.registerRuntimeAdapter('firefly-omni', {
      stop: async () => {
        calls.push('stop')
      },
      start: async () => {
        calls.push('start')
        return true
      },
      probe: async () => {
        calls.push('probe')
        return true
      }
    })

    const res = await svc.hotSwapEngine('firefly-omni', {
      version: '0.2.0',
      sha256: 'a'.repeat(64),
      slotDir,
      installedAt: new Date().toISOString()
    })

    expect(res.swapped).toBe(true)
    expect(calls).toEqual(['stop', 'start', 'probe'])
    expect(svc.getActiveExecutableOverride('firefly-omni')).toBe(exePath)
    expect(fs.existsSync(stateFilePath)).toBe(true)

    // Probe failure triggers automatic rollback to bundled baseline
    let probeCalls = 0
    svc.registerRuntimeAdapter('firefly-omni', {
      stop: async () => {},
      start: async () => true,
      probe: async () => {
        probeCalls++
        // First probe (new slot) fails; second probe (rolled-back baseline) succeeds
        return probeCalls > 1
      }
    })

    const badSlotDir = path.join(tmpDir, 'slot-v3-bad')
    fs.mkdirSync(badSlotDir, { recursive: true })
    fs.writeFileSync(path.join(badSlotDir, exeName), 'bad-binary', 'utf8')

    const failRes = await svc.hotSwapEngine('firefly-omni', {
      version: '0.3.0',
      sha256: 'b'.repeat(64),
      slotDir: badSlotDir,
      installedAt: new Date().toISOString()
    })
    expect(failRes.swapped).toBe(false)
    expect(failRes.rolledBackToBaseline).toBe(true)
  })

  it('sets needsShellUpgrade flag when signed envelope requires newer minDesktopVersion', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const payload: HotEnginePayload = {
      engineId: 'firefly-ai-engine',
      version: '2.0.0',
      minDesktopVersion: '5.0.0',
      revokedVersions: [],
      platforms: {
        'win32-x64': { name: 'a.zip', sha256: 'c'.repeat(64), size: 100, uncompressedSize: 200 },
        'darwin-arm64': {
          name: 'b.tar.gz',
          sha256: 'c'.repeat(64),
          size: 100,
          uncompressedSize: 200
        },
        'darwin-x64': {
          name: 'c.tar.gz',
          sha256: 'c'.repeat(64),
          size: 100,
          uncompressedSize: 200
        },
        'linux-x64': { name: 'd.tar.gz', sha256: 'c'.repeat(64), size: 100, uncompressedSize: 200 },
        'linux-arm64': {
          name: 'e.tar.gz',
          sha256: 'c'.repeat(64),
          size: 100,
          uncompressedSize: 200
        }
      }
    }
    const unsigned = {
      schemaVersion: 1 as const,
      domain: HOT_ENGINE_DOMAIN,
      engineId: 'firefly-ai-engine' as const,
      seq: 1,
      issuedAt: new Date().toISOString(),
      payload
    }
    const sig = crypto.sign(null, canonicalJsonUtf8(unsigned), privPem).toString('base64url')
    const envelope: HotEngineEnvelope = { ...unsigned, signature: sig }

    const svc = new EngineHotUpdateService({
      stateFilePath,
      desktopVersion: '4.1.0',
      fetchEnvelope: vi.fn().mockResolvedValue(envelope)
    })

    const outcome = await svc.checkAndApplyHotUpdate('firefly-ai-engine', {
      bundledVersion: '1.0.0',
      publicKeyPem: pubPem
    })

    expect(outcome.action).toBe('needs_shell_upgrade')
    expect(svc.getShellUpgradeFlags().needsShellUpgrade).toBe(true)
  })

  it('defaultPrepareSlot rejects tampered archive with ERR_HOT_ARCHIVE_SHA256_MISMATCH', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const payload: HotEnginePayload = {
      engineId: 'firefly-ai-engine',
      version: '2.1.0',
      minDesktopVersion: '4.0.0',
      revokedVersions: [],
      platforms: {
        'win32-x64': { name: 'eng.zip', sha256: 'd'.repeat(64), size: 100, uncompressedSize: 200 },
        'darwin-arm64': {
          name: 'eng.tar.gz',
          sha256: 'd'.repeat(64),
          size: 100,
          uncompressedSize: 200
        },
        'darwin-x64': {
          name: 'eng.tar.gz',
          sha256: 'd'.repeat(64),
          size: 100,
          uncompressedSize: 200
        },
        'linux-x64': {
          name: 'eng.tar.gz',
          sha256: 'd'.repeat(64),
          size: 100,
          uncompressedSize: 200
        },
        'linux-arm64': {
          name: 'eng.tar.gz',
          sha256: 'd'.repeat(64),
          size: 100,
          uncompressedSize: 200
        }
      }
    }
    const unsigned = {
      schemaVersion: 1 as const,
      domain: HOT_ENGINE_DOMAIN,
      engineId: 'firefly-ai-engine' as const,
      seq: 2,
      issuedAt: new Date().toISOString(),
      payload
    }
    const sig = crypto.sign(null, canonicalJsonUtf8(unsigned), privPem).toString('base64url')
    const envelope: HotEngineEnvelope = { ...unsigned, signature: sig }

    const svc = new EngineHotUpdateService({
      stateFilePath,
      desktopVersion: '4.1.0',
      fetchEnvelope: vi.fn().mockResolvedValue(envelope),
      downloadArchive: async (_name, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.writeFileSync(dest, 'corrupted-bytes', 'utf8')
      }
    })

    await expect(svc.defaultPrepareSlot('firefly-ai-engine', envelope)).rejects.toThrow(
      /ERR_HOT_ARCHIVE_SHA256_MISMATCH/
    )
    expect(pubPem.length).toBeGreaterThan(0)
  })
})
