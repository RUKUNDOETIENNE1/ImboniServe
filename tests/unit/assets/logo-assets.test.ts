import fs from 'fs'
import path from 'path'
import zlib from 'zlib'

/**
 * Asset-quality contract for the Imboni Serve logo PNGs.
 *
 * public/imgs/imboni-serve2-logo.png
 *   - Transparent-background variant for DARK surfaces (nav, footer, dashboard sidebar).
 *   - It must keep an alpha channel: an opaque replacement re-introduces the
 *     visible navy rectangle that this test guards against.
 *
 * public/imgs/imboni-serve-logo-2.png
 *   - Opaque white-background variant for LIGHT surfaces (admin/portal
 *     sidebars, white cards) and for the Open Graph share image, where
 *     transparency would render unpredictably on dark social previews.
 *
 * public/imgs/imboni-serve-logo-light.png
 *   - Transparent-background variant for LIGHT surfaces (auth-page headers sit
 *     directly on bg-imboni-light, where an opaque white box is visible).
 *
 * See docs/assets/logo-assets.md.
 */

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const EXPECTED_WIDTH = 1893
const EXPECTED_HEIGHT = 777
const NAVY = [27, 45, 101] // #1B2D65 — the removed background colour

const logoPath = (name: string) => path.join(__dirname, '../../../public/imgs', name)

interface DecodedPng {
  width: number
  height: number
  bitDepth: number
  colorType: number
  data: Buffer // RGBA scanlines, unfiltered
}

/** Minimal PNG reader: signature + IHDR + concatenated IDAT, zlib-inflated and unfiltered. */
function decodePng8RGBA(file: string): DecodedPng {
  const buf = fs.readFileSync(file)
  if (!buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('not a PNG')
  let off = 8
  let ihdr: DecodedPng | null = null
  const idat: Buffer[] = []
  while (off < buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    const chunk = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      ihdr = {
        width: chunk.readUInt32BE(0),
        height: chunk.readUInt32BE(4),
        bitDepth: chunk[8],
        colorType: chunk[9],
        data: Buffer.alloc(0),
      }
    } else if (type === 'IDAT') {
      idat.push(chunk)
    }
    off += 12 + len
  }
  if (!ihdr || !idat.length) throw new Error('missing IHDR/IDAT')
  if (ihdr.bitDepth !== 8 || ihdr.colorType !== 6) {
    return { ...ihdr, data: Buffer.alloc(0) }
  }

  const bpp = 4
  const stride = ihdr.width * bpp
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const out = Buffer.alloc(ihdr.height * stride)
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
  }
  for (let y = 0; y < ihdr.height; y++) {
    const f = raw[y * (stride + 1)]
    const row = y * (stride + 1) + 1
    const o = y * stride
    for (let x = 0; x < stride; x++) {
      const v = raw[row + x]
      const left = x >= bpp ? out[o + x - bpp] : 0
      const up = y > 0 ? out[o - stride + x] : 0
      const upLeft = y > 0 && x >= bpp ? out[o - stride + x - bpp] : 0
      out[o + x] =
        f === 1 ? (v + left) & 0xff
        : f === 2 ? (v + up) & 0xff
        : f === 3 ? (v + ((left + up) >> 1)) & 0xff
        : f === 4 ? (v + paeth(left, up, upLeft)) & 0xff
        : v
    }
  }
  return { ...ihdr, data: out }
}

const pixelAt = (png: DecodedPng, x: number, y: number) => {
  const i = (y * png.width + x) * 4
  return [png.data[i], png.data[i + 1], png.data[i + 2], png.data[i + 3]]
}

describe('logo asset quality', () => {
  describe('imboni-serve2-logo.png (transparent dark-surface variant)', () => {
    const file = logoPath('imboni-serve2-logo.png')
    let png: DecodedPng

    beforeAll(() => {
      expect(fs.existsSync(file)).toBe(true)
      png = decodePng8RGBA(file)
    })

    it('keeps the expected 1893x777 canvas', () => {
      expect(png.width).toBe(EXPECTED_WIDTH)
      expect(png.height).toBe(EXPECTED_HEIGHT)
    })

    it('is stored as 8-bit RGBA (alpha channel present)', () => {
      expect(png.bitDepth).toBe(8)
      expect(png.colorType).toBe(6)
    })

    it('has genuinely transparent pixels, including all four corners', () => {
      let transparent = 0
      for (let i = 3; i < png.data.length; i += 4) {
        if (png.data[i] === 0) transparent++
      }
      // The background accounts for ~64% of the canvas; require a healthy fraction
      // so a fully-opaque file (or trivially small alpha region) cannot pass.
      expect(transparent).toBeGreaterThan(png.width * png.height * 0.4)
      expect(pixelAt(png, 0, 0)[3]).toBe(0)
      expect(pixelAt(png, png.width - 1, 0)[3]).toBe(0)
      expect(pixelAt(png, 0, png.height - 1)[3]).toBe(0)
      expect(pixelAt(png, png.width - 1, png.height - 1)[3]).toBe(0)
    })

    it('has smooth anti-aliased edges (intermediate alpha values exist)', () => {
      let partial = 0
      for (let i = 3; i < png.data.length; i += 4) {
        const a = png.data[i]
        if (a > 0 && a < 255) partial++
      }
      expect(partial).toBeGreaterThan(1000)
    })

    it('contains no leftover opaque navy background pixels', () => {
      let navy = 0
      for (let i = 0; i < png.data.length; i += 4) {
        if (png.data[i + 3] !== 255) continue
        const d = Math.hypot(
          png.data[i] - NAVY[0],
          png.data[i + 1] - NAVY[1],
          png.data[i + 2] - NAVY[2]
        )
        if (d < 60) navy++
      }
      expect(navy).toBe(0)
    })
  })

  describe('imboni-serve-logo-2.png (opaque light-surface / OG variant)', () => {
    const file = logoPath('imboni-serve-logo-2.png')

    it('exists on disk', () => {
      expect(fs.existsSync(file)).toBe(true)
    })

    it('keeps the expected 1893x777 canvas', () => {
      const png = decodePng8RGBA(file)
      expect(png.width).toBe(EXPECTED_WIDTH)
      expect(png.height).toBe(EXPECTED_HEIGHT)
    })

    it('remains fully opaque (safe for OG/social previews and light cards)', () => {
      const png = decodePng8RGBA(file)
      let minAlpha = 255
      for (let i = 3; i < png.data.length; i += 4) {
        if (png.data[i] < minAlpha) minAlpha = png.data[i]
      }
      expect(minAlpha).toBe(255)
    })
  })

  describe('imboni-serve-logo-light.png (transparent light-surface variant)', () => {
    const file = logoPath('imboni-serve-logo-light.png')
    const NAVY_ART = [5, 43, 94]   // #052B5E artwork navy
    const ORANGE_ART = [255, 115, 34] // #FF7322 artwork orange
    let png: DecodedPng

    beforeAll(() => {
      expect(fs.existsSync(file)).toBe(true)
      png = decodePng8RGBA(file)
    })

    it('keeps the expected 1893x777 canvas', () => {
      expect(png.width).toBe(EXPECTED_WIDTH)
      expect(png.height).toBe(EXPECTED_HEIGHT)
    })

    it('is stored as 8-bit RGBA (alpha channel present)', () => {
      expect(png.bitDepth).toBe(8)
      expect(png.colorType).toBe(6)
    })

    it('has genuinely transparent pixels, including all four corners', () => {
      let transparent = 0
      for (let i = 3; i < png.data.length; i += 4) {
        if (png.data[i] === 0) transparent++
      }
      expect(transparent).toBeGreaterThan(png.width * png.height * 0.4)
      expect(pixelAt(png, 0, 0)[3]).toBe(0)
      expect(pixelAt(png, png.width - 1, 0)[3]).toBe(0)
      expect(pixelAt(png, 0, png.height - 1)[3]).toBe(0)
      expect(pixelAt(png, png.width - 1, png.height - 1)[3]).toBe(0)
    })

    it('has smooth anti-aliased edges (intermediate alpha values exist)', () => {
      let partial = 0
      for (let i = 3; i < png.data.length; i += 4) {
        const a = png.data[i]
        if (a > 0 && a < 255) partial++
      }
      expect(partial).toBeGreaterThan(1000)
    })

    it('contains no leftover opaque white background pixels', () => {
      let white = 0
      for (let i = 0; i < png.data.length; i += 4) {
        if (png.data[i + 3] !== 255) continue
        const d = Math.hypot(png.data[i] - 255, png.data[i + 1] - 255, png.data[i + 2] - 255)
        if (d < 30) white++
      }
      expect(white).toBe(0)
    })

    it('retains the navy and orange artwork colours', () => {
      let navy = 0, orange = 0
      for (let i = 0; i < png.data.length; i += 4) {
        if (png.data[i + 3] !== 255) continue
        const dn = Math.hypot(
          png.data[i] - NAVY_ART[0], png.data[i + 1] - NAVY_ART[1], png.data[i + 2] - NAVY_ART[2])
        const do_ = Math.hypot(
          png.data[i] - ORANGE_ART[0], png.data[i + 1] - ORANGE_ART[1], png.data[i + 2] - ORANGE_ART[2])
        if (dn < 8) navy++
        if (do_ < 8) orange++
      }
      // Artwork occupies ~25% of the canvas; a generous lower bound proves both colours survived
      expect(navy).toBeGreaterThan(100000)
      expect(orange).toBeGreaterThan(100000)
    })
  })
})
