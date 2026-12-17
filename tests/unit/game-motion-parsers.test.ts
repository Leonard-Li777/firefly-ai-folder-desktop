import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseSpineAtlas } from '@/renderer/lib/atlas-parser'
import { parseDotLottieBuffer } from '@/renderer/lib/lottie-player'
import { parseKtx2Header } from '@/renderer/lib/ktx2-decoder'
import { getPreviewRouteType } from '@/renderer/lib/preview-utils'

const GAME_MOTION_DIR = path.resolve(
  __dirname,
  '../../pro/tests/fixtures/PRIVATE/design/game-motion'
)

describe('game-motion parsers', () => {
  it('routes atlas and lottie to native preview', () => {
    expect(getPreviewRouteType('atlas')).toBe('native')
    expect(getPreviewRouteType('lottie')).toBe('native')
  })

  it('parses spineboy.atlas with 1024x256 page and all sprite regions', () => {
    const filePath = path.join(GAME_MOTION_DIR, 'spineboy.atlas')
    if (!fs.existsSync(filePath)) return

    const text = fs.readFileSync(filePath, 'utf8')
    const parsed = parseSpineAtlas(text)

    expect(parsed.pages.length).toBe(1)
    expect(parsed.pages[0].imageName).toBe('spineboy.png')
    expect(parsed.pages[0].width).toBe(1024)
    expect(parsed.pages[0].height).toBe(256)
    expect(parsed.totalRegions).toBeGreaterThanOrEqual(35)
    const head = parsed.pages[0].regions.find(r => r.name === 'head')
    expect(head).toEqual({ name: 'head', x: 2, y: 27, width: 136, height: 149, rotate: 0 })
  })

  it('unpacks swag_sticker_piggy.lottie and extracts animation JSON', async () => {
    const filePath = path.join(GAME_MOTION_DIR, 'swag_sticker_piggy.lottie')
    if (!fs.existsSync(filePath)) return

    const bytes = new Uint8Array(fs.readFileSync(filePath))
    const parsed = await parseDotLottieBuffer(bytes)

    expect(parsed).not.toBeNull()
    expect(parsed!.animation.w).toBe(1000)
    expect(parsed!.animation.h).toBe(897)
    expect(parsed!.animation.fr).toBe(30)
    expect(parsed!.animation.op).toBe(90)
    expect(parsed!.animation.layers.length).toBe(16)
  })

  it('parses spiritedaway.ktx2 header (496x260, 6 layers)', () => {
    const filePath = path.join(GAME_MOTION_DIR, 'spiritedaway.ktx2')
    if (!fs.existsSync(filePath)) return

    const bytes = new Uint8Array(fs.readFileSync(filePath))
    const header = parseKtx2Header(bytes)

    expect(header).not.toBeNull()
    expect(header!.width).toBe(496)
    expect(header!.height).toBe(260)
    expect(header!.layerCount).toBe(6)
    expect(header!.vkFormat).toBe(0)
  })
})
