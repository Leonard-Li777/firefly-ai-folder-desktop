import { describe, expect, it } from 'vitest'
import { compareVersions } from '@firefly/shared'
import {
  canUseStandaloneUpdater,
  deriveFooterUpdateViewModel,
  normalizeStrictSemver,
  resolveChannelChangelog,
  resolveTargetVersionForChannel,
  selectNextVersionInfo,
  type UpdateStatePayload
} from '../update-state'

function createUpdateState(overrides: Partial<UpdateStatePayload> = {}): UpdateStatePayload {
  return {
    status: 'idle',
    currentVersion: '4.1.0',
    latestVersion: null,
    minVersion: null,
    isMandatory: false,
    progress: null,
    error: null,
    currentTrack: 'r2',
    downloadedFilePath: null,
    releaseNotes: null,
    releaseDate: null,
    managedByStore: false,
    distributionChannel: 'standalone',
    autoUpdateEnabled: true,
    ...overrides
  }
}

describe('update-state pure helpers (AC-1)', () => {
  it('normalizes valid three-part and MSIX .0 semver, rejects malformed/prerelease/non-zero 4-part', () => {
    expect(normalizeStrictSemver('4.2.0')).toBe('4.2.0')
    expect(normalizeStrictSemver('v4.2.0')).toBe('4.2.0')
    expect(normalizeStrictSemver('V4.2.0.0')).toBe('4.2.0')
    expect(normalizeStrictSemver(' 4.2.0.0 ')).toBe('4.2.0')
    expect(normalizeStrictSemver('0.0.1')).toBe('0.0.1')

    for (const invalid of [
      '',
      '   ',
      '4.2',
      '04.2.0',
      '4.02.0',
      '4.2.0-beta.1',
      '4.2.0.1',
      'invalid',
      null,
      undefined
    ]) {
      expect(normalizeStrictSemver(invalid)).toBeNull()
    }
  })

  it('resolves channel target version without falling back to standalone version for store channels', () => {
    const nextVersion = {
      version: '4.3.0',
      msixVersion: undefined,
      flatpakVersion: '4.2.0'
    }

    expect(resolveTargetVersionForChannel(nextVersion, 'standalone')).toBe('4.3.0')
    expect(resolveTargetVersionForChannel(nextVersion, 'msix')).toBeNull()
    expect(resolveTargetVersionForChannel(nextVersion, 'flatpak')).toBe('4.2.0')
  })

  it('selects nextVersion info from either camelCase or UPPER_CASE config keys', () => {
    expect(selectNextVersionInfo(null)).toBeNull()
    expect(selectNextVersionInfo({})).toBeNull()
    expect(selectNextVersionInfo({ nextVersion: { version: '4.2.0' } })).toEqual({
      version: '4.2.0'
    })
    expect(selectNextVersionInfo({ NEXT_VERSION: { version: '4.3.0' } })).toEqual({
      version: '4.3.0'
    })
  })

  it('prevents cross-version release notes mismatch and treats empty arrays as missing', () => {
    expect(
      resolveChannelChangelog(
        {
          version: '4.3.0',
          msixVersion: '4.2.0',
          releaseNotes: ['4.3.0 note'],
          msixReleaseNotes: []
        },
        'msix'
      )
    ).toEqual({
      targetVersion: '4.2.0',
      releaseNotes: null
    })

    expect(
      resolveChannelChangelog(
        {
          version: '4.2.0',
          msixVersion: '4.2.0.0',
          releaseNotes: ['4.2.0 note']
        },
        'msix'
      )
    ).toEqual({
      targetVersion: '4.2.0',
      releaseNotes: ['4.2.0 note']
    })

    expect(
      resolveChannelChangelog(
        {
          version: '4.3.0',
          msixVersion: '4.2.0',
          releaseNotes: ['4.3.0 note'],
          msixReleaseNotes: ['4.2.0 store note']
        },
        'msix'
      )
    ).toEqual({
      targetVersion: '4.2.0',
      releaseNotes: ['4.2.0 store note']
    })
  })

  it('derives FooterUpdateViewModel across standalone, store, and normalized dismissedVersion', () => {
    expect(
      deriveFooterUpdateViewModel({
        appUpdateState: null,
        nextVersion: { version: '4.3.0', releaseNotes: ['note'] },
        currentVersion: '4.1.0',
        dismissedVersion: null,
        compareVersions
      })
    ).toEqual({ kind: 'hidden' })

    expect(
      deriveFooterUpdateViewModel({
        appUpdateState: createUpdateState({ autoUpdateEnabled: true, status: 'idle' }),
        nextVersion: { version: '4.3.0', releaseNotes: ['note'] },
        currentVersion: '4.1.0',
        dismissedVersion: null,
        compareVersions
      })
    ).toEqual({ kind: 'hidden' })

    expect(
      deriveFooterUpdateViewModel({
        appUpdateState: createUpdateState({ autoUpdateEnabled: false, status: 'downloading' }),
        nextVersion: { version: '4.3.0', releaseNotes: ['note'] },
        currentVersion: '4.1.0',
        dismissedVersion: null,
        compareVersions
      })
    ).toEqual({ kind: 'v4', status: 'downloading' })

    expect(
      deriveFooterUpdateViewModel({
        appUpdateState: createUpdateState({
          managedByStore: true,
          distributionChannel: 'msix',
          autoUpdateEnabled: false
        }),
        nextVersion: {
          version: '4.3.0',
          msixVersion: '4.2.0.0',
          releaseNotes: ['4.3.0'],
          msixReleaseNotes: []
        },
        currentVersion: '4.1.0',
        dismissedVersion: '4.2.0.0',
        compareVersions
      })
    ).toEqual({
      kind: 'v3',
      channel: 'msix',
      targetVersion: '4.2.0',
      releaseNotes: null,
      showBadge: false
    })

    expect(
      canUseStandaloneUpdater(
        createUpdateState({ managedByStore: true, distributionChannel: 'standalone' })
      )
    ).toBe(false)
  })
})
