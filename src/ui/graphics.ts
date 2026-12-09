import { handleGetAltCharSet, handleGetTextPage,
  handleGetLores, handleGetHires, handleGetNoDelayMode, passSetSoftSwitches,
  handleGetMachineName,
  handleGetShr,
  handleGetShrRowMode,
  handleGetShrLinePalettes,
  handleGetVidhdActive,
  handleGetBorder,
  handleGetSoftSwitches } from "./main2worker"
import { convertTextPageValueToASCII, COLOR_MODE, TEST_GRAPHICS, hiresLineToAddress, toHex, MONITOR_MODE } from "../common/utility"
import { convertColorsToRGBA, getHiresColors, getHiresGreen } from "./graphicshgr"
import { i18n } from "../i18n"
import { TEXT_AMBER, TEXT_GREEN, TEXT_WHITE, loresAmber, loresColors, loresGreen, loresWhite, translateDHGR } from "./graphicscolors"
import { getColorMode, getCrtDistortion, getGhosting, getMonitorMode, getShowScanlines, getTheme, isCanvasOnlyTheme, isEmbedMode, isGameMode } from "./ui_settings"
import { doCRTStartup } from "./crtstartup"
import { getPreferenceRetroIIGSColor, getPreferenceRetroSkin, RETRO_SKIN } from "./localstorage"
import { RETRO_IIGS_COLORS } from "./retro/retroskincolors"
import { UI_THEME } from "../common/utility"
import { getMachineCapabilities, getMachineTraits } from "../common/machine_profile"
let frameCount = 0
let displayOverride: HTMLCanvasElement | null = null
let displayOverrideRevision = 0

export const nRowsHgrMagnifier = 16
export const nColsHgrMagnifier = 2
export let xmargin = 0
export let ymargin = 0

// The Apple II and //e draw into a 560x192 image (40 columns x 24 rows of 7x8
// pixel characters / lo-res blocks) which is then emitted twice per scanline
// to land on a 560x384 canvas. The Apple IIgs Super Hi-Res screen is 640x200
// instead, so it follows exactly the same pattern: emit each of the 200 SHR
// scanlines twice to get 640x400. Squeezing 640x200 straight into the legacy
// 560x384 image is what made the GS/OS desktop look stretched.
const LEGACY_WIDTH = 560
const LEGACY_HEIGHT = 384
const SHR_SOURCE_WIDTH = 640
const SHR_SOURCE_HEIGHT = 200
const SHR_WIDTH = SHR_SOURCE_WIDTH
const SHR_HEIGHT = SHR_SOURCE_HEIGHT * 2
const LEGACY_ASPECT = 1.4583334       // (20 * 40) / (24 * 24)
const SHR_ASPECT = SHR_WIDTH / SHR_HEIGHT

// Size of the image currently in the hidden canvas. Every frame starts out
// legacy-sized; processSuperHiRes widens it when the IIgs is showing SHR.
let hiddenWidth = LEGACY_WIDTH
let hiddenHeight = LEGACY_HEIGHT

export const getScreenSize = (): [number, number] => [hiddenWidth, hiddenHeight]

// True while the Apple IIgs is displaying Super Hi-Res, which is the only mode
// that uses the 640x200 geometry.
export const isSuperHiResScreen = (): boolean =>
  getMachineCapabilities(handleGetMachineName()).hasSuperHiRes && handleGetVidhdActive()

const doBlurring = () => {
  return getMonitorMode() !== MONITOR_MODE.RGB
}

export const setDisplayOverride = (canvas: HTMLCanvasElement | null) => {
  displayOverride = canvas
  displayOverrideRevision++
}

// The canvas bitmap size is also its CSS content-box size (no CSS width/height is set
// on it), so anything the border box adds beyond that is the border. Deriving the border
// beats assuming 2px: the canvas has no border on touch devices, in fullscreen, in the
// canvas-only theme, and on the Apple II+.
const canvasMetrics = (current: HTMLCanvasElement) => {
  const rect = current.getBoundingClientRect()
  const width = current.width
  const height = current.height
  return {
    rect,
    width,
    height,
    borderX: (rect.width - width) / 2,
    borderY: (rect.height - height) / 2,
  }
}

// Convert canvas coordinates (absolute to the entire browser window)
// to normalized HGR screen coordinates.
export const canvasCoordToNormScreenCoord = (current: HTMLCanvasElement, x: number, y: number) => {
  const { rect, width, height, borderX, borderY } = canvasMetrics(current)
  const screenWidth = width * (1 - 2 * xmargin)
  const screenHeight = height * (1 - 2 * ymargin)
  x = (x - rect.left - borderX - xmargin * width) / screenWidth
  y = (y - rect.top - borderY - ymargin * height) / screenHeight
  return [x, y]
}

// Convert HGR pixel screen coordinates to canvas coordinates (absolute to
// the entire browser window).
export const screenCoordToCanvasCoord = (current: HTMLCanvasElement, x: number, y: number) => {
  const { rect, width, height, borderX, borderY } = canvasMetrics(current)
  const screenWidth = width * (1 - 2 * xmargin)
  const screenHeight = height * (1 - 2 * ymargin)
  x = x * screenWidth / 280 + xmargin * width + borderX + rect.left
  y = y * screenHeight / 192 + ymargin * height + borderY + rect.top
  return [x, y]
}

// Convert a "delta" in HGR screen bytes to a delta in canvas pixels.
// dx is in HGR bytes, with 7 pixels per byte.
// dy is in HGR lines.
export const screenBytesToCanvasPixels = (current: HTMLCanvasElement, dx: number, dy: number) => {
  const rect = current.getBoundingClientRect()
  // The -4 subtracts out the border on all 4 sides of the canvas.
  const xmarginPx = xmargin * (rect.width - 4)
  const ymarginPx = ymargin * (rect.height - 4)
  // 7 pixels per byte
  const x = dx * 7 * (rect.width - 2 * xmarginPx - 4) / 280
  const y = dy * (rect.height - 2 * ymarginPx - 4) / 192
  return [x, y]
}

// We will draw the text on both the on-screen canvas and the hidden canvas.
// This is wasteful, but we need to get text on the hidden canvas
// for mixed text/graphics mode, yet the text looks significantly better
// if it's drawn directly onto the on-screen canvas.
const processTextPage = (ctx: CanvasRenderingContext2D,
  hiddenContext: CanvasRenderingContext2D,
  colorMode: COLOR_MODE, width: number, height: number, crtDistortion: boolean,
  skinForeground: string | null, skinBackground: string | null) => {
  const textPage = handleGetTextPage()
  if (textPage.length === 0) return false

  // Startup text page: Unicode codepoints stored directly — render without Apple II byte encoding
  if (textPage instanceof Uint16Array) {
    const xmarginPx = xmargin * width
    const ymarginPx = ymargin * height
    const colorFill = skinForeground ??
      ["#FFFFFF", "#FFFFFF", TEXT_GREEN, TEXT_AMBER, TEXT_WHITE, TEXT_WHITE][colorMode]
    const useSilverFont = ["ru", "zh-TW", "zh-CN", "ja", "ko"].includes(i18n.getLanguage())
    const isCyrillic = i18n.getLanguage() === "ru"
    const cwidth = width * (1 - 2 * xmargin) / 40
    const cheight = height * (1 - 2 * ymargin) / 24
    const hiddenWidth = 560 / 40
    const hiddenHeight = 384 / 24
    const isCJKIdeograph = (cp: number) => (cp >= 0x400)
    ctx.fillStyle = colorFill
    hiddenContext.fillStyle = colorFill
    // Two passes so we only switch fonts twice: CJK at normal size, everything else larger
    const passes = useSilverFont ? [true, false] : [false]
    for (const renderCJK of passes) {
      const startupFont = renderCJK ? "Silver" : "PrintChar21"
      const fontScale = renderCJK ? (isCyrillic ? 2 : 1.3) : 1
      const fontSize = cheight * fontScale
      const hiddenFontSize = hiddenHeight * fontScale
      ctx.font = `${fontSize}px ${startupFont}`
      hiddenContext.font = `${hiddenFontSize}px ${startupFont}`
      for (let j = 0; j < 24; j++) {
        const yoffset = ymarginPx + (j + 1) * cheight - 2
        const yoffsetHidden = (j + 1) * hiddenHeight - 2
        for (let i = 0; i < 40; i++) {
          const cp = textPage[40 * j + i] || 0x20
          if (useSilverFont && isCJKIdeograph(cp) !== renderCJK) continue
          const v = String.fromCodePoint(cp)
          if (!crtDistortion) {
            ctx.fillText(v, xmarginPx + i * cwidth, yoffset)
          }
          hiddenContext.fillText(v, i * hiddenWidth, yoffsetHidden)
        }
      }
    }
    return true
  }

  const switches = handleGetSoftSwitches()
  // See Video-7 RGB-SL7 manual, section 7.1, p. 35
  // https://mirrors.apple2.org.za/ftp.apple.asimov.net/documentation/hardware/video/Video-7%20RGB-SL7.pdf
  const isVideo7 = switches.DHIRES && !switches.COLUMN80 && switches.STORE80
  const doubleRes = !isVideo7 && (textPage.length === 320 || textPage.length === 1920)
  const mixedMode = textPage.length === 160 || textPage.length === 320
  const nchars = doubleRes ? 80 : 40
  const nBytesPerLine = (textPage.length === 320 || textPage.length === 1920) ? 80 : 40
  // On-screen canvas
  const cwidth = width * (1 - 2 * xmargin) / nchars
  const cheight = height * (1 - 2 * ymargin) / 24
  const xmarginPx = xmargin * width
  const ymarginPx = ymargin * height
  ctx.font = `${cheight}px ${nchars === 80 ? "PRNumber3" : "PrintChar21"}`
  // Idealized canvas
  const hiddenWidth = 560 / nchars
  const hiddenHeight = 384 / 24
  hiddenContext.font = `${hiddenHeight}px ${nchars === 80 ? "PRNumber3" : "PrintChar21"}`
  // full text page will be more than 80 char x 4 lines
  // full text page will be more than 80 char x 4 lines
  const jstart = mixedMode ? 20 : 0
  const doFlashCycle = (Math.trunc(frameCount / 15) % 2) === 0
  const machineTraits = getMachineTraits(handleGetMachineName())
  const isAltCharSet = machineTraits.hasAltCharSet && handleGetAltCharSet()
  const colorFill = skinForeground ??
    ["#FFFFFF", "#FFFFFF", TEXT_GREEN, TEXT_AMBER, TEXT_WHITE, TEXT_WHITE][colorMode]
  const hasMouseText = machineTraits.hasMouseText
  const hasLowerCase = (nchars === 80) || machineTraits.hasLowerCase
  const useApple2PlusMap = (nchars !== 80) && machineTraits.usesApple2PlusMap
  const colors = [loresColors, loresColors, loresGreen, loresAmber, loresWhite][colorMode]

  // First draw all the background colors. That way our background rects
  // don't obscure part of the text.
  for (let j = jstart; j < 24; j++) {
    const joffset = (j - jstart) * nBytesPerLine
    textPage.slice(joffset, joffset + nchars).forEach((value, i) => {
      let doInverse = (value <= 63)
      if (isAltCharSet) {
        // Mouse text chars are in the range 64...95, so do not make inverse.
        // If we do not have mouse text (IIe unenhanced) everything <= 127 is inverse.
        doInverse = hasMouseText ? ((value <= 63) || (value >= 96 && value <= 127)) : (value <= 127)
      }
      let cfill: string | null = null
      if (isVideo7) {
        // Color information is in the second half of each line.
        const color = textPage[joffset + 40 + i]
        // Text background color is in the low nibble, unless inverse,
        // in which case we use the high nibble.
        const c = doInverse ? colors[color >> 4] : colors[color & 15]
        cfill = `#${toHex(c[0])}${toHex(c[1])}${toHex(c[2])}`
      } else {
        if (doInverse || colorMode == COLOR_MODE.INVERSEBLACKANDWHITE ||
          (value < 128 && !isAltCharSet && doFlashCycle)) {
          cfill = colorFill
        }
      }
      if (cfill) {
        ctx.fillStyle = cfill
        hiddenContext.fillStyle = cfill
        if (!crtDistortion) {
          ctx.fillRect(xmarginPx + i * cwidth, ymarginPx + j * cheight, 1.08 * cwidth, 1.03 * cheight)
        }
        hiddenContext.fillRect(i * hiddenWidth, j * hiddenHeight, 1.08 * hiddenWidth, 1.03 * hiddenHeight)
      }
    })
  }

  // Now draw the text.
  for (let j = jstart; j < 24; j++) {
    const yoffset = ymarginPx + (j + 1)*cheight - 2
    const yoffsetHidden = (j + 1) * hiddenHeight - 2
    const joffset = (j - jstart) * nBytesPerLine
    textPage.slice(joffset, joffset + nchars).forEach((value, i) => {
      let doInverse = (value <= 63)
      if (isAltCharSet) {
        // Mouse text chars are in the range 64...95, so do not make inverse.
        // If we do not have mouse text (IIe unenhanced) everything <= 127 is inverse.
        doInverse = hasMouseText ? ((value <= 63) || (value >= 96 && value <= 127)) : (value <= 127)
      }
      const v = convertTextPageValueToASCII(
        value, isAltCharSet, hasMouseText, hasLowerCase, useApple2PlusMap
      )
      let cfill = colorFill
      if (isVideo7) {
        // Color information is in the second half of each line.
        const color = textPage[joffset + 40 + i]
        // Text foreground color is in the high nibble, unless inverse,
        // in which case we use the low nibble.
        const c = doInverse ? colors[color & 15] : colors[color >> 4]
        cfill = `#${toHex(c[0])}${toHex(c[1])}${toHex(c[2])}`
      } else {
        if (doInverse || colorMode == COLOR_MODE.INVERSEBLACKANDWHITE ||
          (value < 128 && !isAltCharSet && doFlashCycle)) {
          cfill = skinBackground ?? "#000000"
        }
      }
      ctx.fillStyle = cfill
      hiddenContext.fillStyle = cfill
      if (!crtDistortion) {
        ctx.fillText(v, xmarginPx + i*cwidth, yoffset)
      }
      hiddenContext.fillText(v, i * hiddenWidth, yoffsetHidden)
    })
  }
}

const translateLoresColor = [0, 2, 4, 6, 8, 10, 12, 14, 1, 3, 5, 7, 9, 11, 13, 15]

// Holds an RGBA buffer at native (un-doubled) line resolution so it can be
// scaled 2x in Y via drawImage instead of manually duplicating rows.
const rowDoubleCanvas = document.createElement("canvas")
rowDoubleCanvas.width = 560
rowDoubleCanvas.height = 192
const rowDoubleContext = rowDoubleCanvas.getContext("2d")!

const putImageDataDoubled = (hiddenContext: CanvasRenderingContext2D,
  rgba: Uint8ClampedArray, nlines: number) => {
  rowDoubleContext.putImageData(new ImageData(rgba as ImageDataArray, 560, nlines), 0, 0)
  hiddenContext.drawImage(rowDoubleCanvas, 0, 0, 560, nlines, 0, 0, 560, 2 * nlines)
}

const processLoRes = (hiddenContext: CanvasRenderingContext2D,
  colorMode: COLOR_MODE) => {
  const textPage = handleGetLores()
  if (textPage.length === 0) return false
  const switches = handleGetSoftSwitches()
  const isVideo7 = switches.DHIRES && !switches.COLUMN80 && switches.STORE80
  const doubleRes = !isVideo7 && (textPage.length === 1600 || textPage.length === 1920)
  const mixedMode = textPage.length === 800 || textPage.length === 1600
  const nlines = mixedMode ? 160 : 192
  const nchars = doubleRes ? 80 : 40
  const nBytesPerLine = (textPage.length === 1600 || textPage.length === 1920) ? 80 : 40
  const bottom = mixedMode ? 20 : 24
  const cwidth = doubleRes ? 7 : 14
  const colors = [loresColors, loresColors, loresGreen, loresAmber, loresWhite][colorMode]

  const hgrRGBA = new Uint8ClampedArray(4 * 560 * nlines).fill(255)
  for (let y = 0; y < bottom; y++) {
    textPage.slice(y * nBytesPerLine, y * nBytesPerLine + nchars).forEach((value, i) => {
      let upperBlock = value % 16
      let lowerBlock = Math.trunc(value / 16)
      if (doubleRes && (i % 2 === 0)) {
        upperBlock = translateLoresColor[upperBlock]
        lowerBlock = translateLoresColor[lowerBlock]
      }
      const c1 = colors[upperBlock]
      const c2 = colors[lowerBlock]
      for (let y1 = 0; y1 < 4; y1++) {
        for (let x1 = 0; x1 < cwidth; x1++) {
          const i1 = 560 * (y1 + 8 * y) + cwidth * i + x1
          const i2 = 560 * (y1 + 4 + 8 * y) + cwidth * i + x1
          hgrRGBA[4 * i1] = c1[0]
          hgrRGBA[4 * i1 + 1] = c1[1]
          hgrRGBA[4 * i1 + 2] = c1[2]
          hgrRGBA[4 * i2] = c2[0]
          hgrRGBA[4 * i2 + 1] = c2[1]
          hgrRGBA[4 * i2 + 2] = c2[2]
        }
      }
    })
  }
  putImageDataDoubled(hiddenContext, hgrRGBA, nlines)
  return true
}

const BLACK = 0
const WHITE = 3

// See translateDHGR for the DHGR color table
// Four bytes determine the color of seven pixels.
//   ab0     mb0      ab1      mb1
//   0123 4560 1234 5601 2345 6012 3456
//   -p0- -p1- -p2- -p3- -p4- -p5- -p6-
//
//  ab = auxiliary memory bank
//  mb = main memory bank
const getDoubleHiresColors = (hgrPage: Uint8Array, colorMode: COLOR_MODE, blurring: boolean) => {
  const nlines = hgrPage.length / 80
  const hgrColors = new Uint8Array(560 * nlines).fill(BLACK)
  const isColor = colorMode === COLOR_MODE.COLOR || colorMode === COLOR_MODE.NOFRINGE
  for (let j = 0; j < nlines; j++) {
    const line = hgrPage.slice(j*80, j*80 + 80)
    const bits = new Uint8Array(563).fill(0)
    const joffset = j * 560
    let b = 0
    for (let i = 0; i < 560; i++) {
      bits[i] = (line[Math.floor(i / 7)] >> b) & 1
      b = (b + 1) % 7
    }
    if (isColor) {
      if (blurring) {
        // For NTSC mode, use a sliding window of 4 bits to determine the color.
        // Not totally realistic but provides a reasonable approximation of color fringing.
        for (let i = 0; i < 560; i++) {
          const colorValue = (bits[i + 3] << (3 - ((i + 3) % 4))) +
            (bits[i + 2] << (3 - ((i + 2) % 4))) +
            (bits[i + 1] << (3 - ((i + 1) % 4))) +
            (bits[i] << (3 - (i % 4)))
          hgrColors[joffset + i] = translateDHGR[colorValue]
        }
      } else {
        for (let i = 0; i < 560; i += 4) {
          // In double hires mode, the color is determined by 4 bits. Each "color
          // pixel" is four (white) pixels wide. Note, the color is determined by
          // 4 bits on a 4-bit boundary, not a sliding window of 4 bits.
          const colorValue = bits[i + 3] + (bits[i + 2] << 1) +
            (bits[i + 1] << 2) + (bits[i] << 3)
          // Translate double hires color to lores color.
          const translatedColor = translateDHGR[colorValue]
          hgrColors[joffset + i] = translatedColor
          hgrColors[joffset + i + 1] = translatedColor
          hgrColors[joffset + i + 2] = translatedColor
          hgrColors[joffset + i + 3] = translatedColor
        }
      }
    } else {
      for (let i = 0; i < 560; i++) {
        if (bits[i]) hgrColors[joffset + i] = 15
      }
    }
  }
  return hgrColors
}

const getVideo7H160Colors = (hgrPage: Uint8Array) => {
  const nlines = hgrPage.length / 80
  const hgrColors = new Uint8Array(560 * nlines).fill(BLACK)
  for (let j = 0; j < nlines; j++) {
    const line = hgrPage.slice(j*80, j*80 + 80)
    const joffset = j * 560
    let start = 0
    for (let i = 0; i < 160; i++) {
      const off = i>>1
      const shift = (i&1)?4:0	// apparently nybble swapped?
      // since 560/160=3.5, draw alternating 4 & 3 pixel columns for now
      const count = shift ? 3 : 4
      const colorValue = (line[off] >> shift) & 0xF
      const color = translateDHGR[colorValue]
      for (let c = 0; c < count; c++) {
        hgrColors[joffset + start] = color
        start++
      }
    }
  }
  return hgrColors
}

// Apply the Video7 monochrome mode on top of the existing HGR colors.
const applyVideo7MixedMode = (hgrPage: Uint8Array, hgrColors: Uint8Array) => {
  const nlines = hgrPage.length / 80
  for (let j = 0; j < nlines; j++) {
    const line = hgrPage.slice(j*80, j*80 + 80)
    const joffset = j * 560
    for (let i = 0; i < 560; i++) {
      const byte = line[Math.floor(i / 7)]
      if (byte & 128) {
        continue
      }
      const bit = (byte >> (i % 7)) & 1
      hgrColors[joffset + i] = bit ? 15 : 0
    }
  }
  return hgrColors
}

// Video7 Foreground/Background hires mode, similar to the Video7 text mode.
// The odd bytes (from main memory) contain the bit on/off flag for each of
// the 280 pixels in a line. The even bytes (from aux mem) contain the color
// info: if a pixel is "on" then the foreground color (high nibble) is used,
// and if the pixel is "off" then the background color (low nibble) is used.
// Note that there are 280 pixels but only 40 bytes of color data per line.
const getVideo7HiresColors = (hgrPage: Uint8Array, colorMode: COLOR_MODE) => {
  const nlines = hgrPage.length / 80
  const hgrColors = new Uint8Array(560 * nlines).fill(BLACK)
  const isColor = colorMode === COLOR_MODE.COLOR || colorMode === COLOR_MODE.NOFRINGE
  for (let j = 0; j < nlines; j++) {
    const line = hgrPage.slice(j*80, j*80 + 80)
    const bits = new Uint8Array(280).fill(0)
    const joffset = j * 560
    let b = 0
    for (let i = 0; i < 279; i++) {
      bits[i] = (line[2 * Math.floor(i / 7) + 1] >> b) & 1
      b = (b + 1) % 7
    }
    if (isColor) {
      for (let i = 0; i < 279; i++) {
        const colorByte = line[2 * Math.floor(i / 7)]
        const color = bits[i] ? (colorByte >> 4) : (colorByte & 15)
        hgrColors[joffset + 2 * i] = color
        hgrColors[joffset + 2 * i + 1] = color
      }
    } else {
      for (let i = 0; i < 279; i++) {
        if (bits[i]) {
          hgrColors[joffset + 2 * i] = 15
          hgrColors[joffset + 2 * i + 1] = 15
        }
      }
    }
  }
  return hgrColors
}

const processHiRes = (hiddenContext: CanvasRenderingContext2D,
  colorMode: COLOR_MODE) => {
  const hgrPage = handleGetHires()  // 40x160, 40x192, 80x160, 80x192
  if (hgrPage.length === 0) return false
  const mixedMode = hgrPage.length === 6400 || hgrPage.length === 12800
  const nlines = mixedMode ? 160 : 192
  const switches = handleGetSoftSwitches()
  const isDoubleHiresBuffer = hgrPage.length === 12800 || hgrPage.length === 15360
  const video7foreground = switches.DHIRES && !switches.COLUMN80 && switches.STORE80
  // A latched Video-7 flag is not enough: the card only exposes 160x192 while
  // 80STORE is on (see exportMemoryToHiresLine). Otherwise a plain HGR program
  // that toggled AN3, like Shufflepuck Cafe, turns into colored stripes.
  const video7_160 = switches.DHIRES && !switches.COLUMN80 &&
    switches.STORE80 && switches.VIDEO7_160 && isDoubleHiresBuffer
  const doubleRes = switches.DHIRES && switches.COLUMN80 && isDoubleHiresBuffer
  const isColor = colorMode === COLOR_MODE.COLOR || colorMode === COLOR_MODE.NOFRINGE
  const noDelayMode = handleGetNoDelayMode()
  const fillColor = colorMode === COLOR_MODE.INVERSEBLACKANDWHITE ? WHITE : BLACK
  let hgrColors: Uint8Array
  if (video7_160) {
    hgrColors = getVideo7H160Colors(hgrPage)
  } else if (switches.DHIRES && switches.COLUMN80 && switches.VIDEO7_MONO && isDoubleHiresBuffer) {
    hgrColors = getDoubleHiresColors(hgrPage, COLOR_MODE.BLACKANDWHITE, doBlurring())
  } else if (video7foreground) {
    hgrColors = getVideo7HiresColors(hgrPage, colorMode)
  } else if (doubleRes) {
    hgrColors = getDoubleHiresColors(hgrPage, colorMode, doBlurring())
  } else if (isColor) {
    hgrColors = getHiresColors(hgrPage, nlines, colorMode, noDelayMode, false, true, fillColor)
  } else {
    hgrColors = getHiresGreen(hgrPage, nlines, fillColor)
  }
  if (switches.DHIRES && switches.COLUMN80 && switches.VIDEO7_MIXED && isDoubleHiresBuffer) {
    // We should have already done the double hires colors.
    // Now apply the Video7 monochrome mode on top of the existing HGR colors.
    hgrColors = applyVideo7MixedMode(hgrPage, hgrColors)
  }
  const isDoublePalette = doubleRes || video7foreground || video7_160
  const hgrRGBA = convertColorsToRGBA(hgrColors, colorMode, isDoublePalette)
  if (doBlurring()) {
    for (let j = 0; j < nlines; j++) {
      const row = hgrRGBA.slice(4 * 560 * j, 4 * 560 * (j + 1))
      for (let i = 1; i < 559; i++) {
        const pt2 = row.slice(4 * i, 4 * (i + 1))
        const isBlack = (pt2[0] === 0 && pt2[1] === 0 && pt2[2] === 0)
        if (isBlack) {
          const pt1 = row.slice(4 * (i - 1), 4 * i)
          const pt3 = row.slice(4 * (i + 1), 4 * (i + 2))
          pt1[0] = Math.floor((pt1[0] + 2 * pt2[0] + pt3[0]) / 4)
          pt1[1] = Math.floor((pt1[1] + 2 * pt2[1] + pt3[1]) / 4)
          pt1[2] = Math.floor((pt1[2] + 2 * pt2[2] + pt3[2]) / 4)
          hgrRGBA.set(pt1, 4 * i + 4 * 560 * j)
        }
      }
    }
  }
  putImageDataDoubled(hiddenContext, hgrRGBA, nlines)
  return true
}

let doOverride = false
let doPage2 = false
const border = 2

export const overrideHires = (override: boolean, page2: boolean) => {
  doOverride = override
  doPage2 = page2
  if (override) {
    //                  TEXT off, MIXED off, PAGE2 off, HIRES on, COLUMN80 off
    passSetSoftSwitches([0xC050, 0xC052, page2 ? 0xC055 : 0xC054, 0xC057, 0xC00C])
  } else {
    passSetSoftSwitches(null)
  }
}

export const handleGetOverrideHires = () => doOverride

export const getOverrideHiresPixels = (x: number, y: number) => {
  if (!doOverride) return null
  // Assume this is 40 x 192
  const hgrPage = handleGetHires()  // 40x160, 40x192, 80x160, 80x192
  if (hgrPage.length !== (40 * 192)) return null
  const result: number[][] = new Array(nRowsHgrMagnifier)
  for (let j = y; j < (y + nRowsHgrMagnifier); j++) {
    result[j - y] = new Array(1 + nColsHgrMagnifier)
    if (j >= 0 && j < 192) {
      const addr = x + hiresLineToAddress(doPage2 ? 0x4000 : 0x2000, j)
      result[j - y][0] = addr
      for (let i = 0; i < nColsHgrMagnifier; i++) {
        result[j - y][i + 1] = hgrPage[j * 40 + x + i]
      }
    }
  }
  return result
}

const drawImage = (ctx: CanvasRenderingContext2D,
  hiddenContext: CanvasRenderingContext2D,
  width: number, height: number) => {
  const xmarginPx = xmargin * width
  const ymarginPx = ymargin * height
  const imgHeight = Math.floor(height * (1 - 2 * ymargin))
  const imgWidth = Math.floor(width * (1 - 2 * xmargin))
  // The hidden canvas is big enough for either geometry; blit only the part
  // this frame actually drew into.
  ctx.drawImage(hiddenContext.canvas, 0, 0, hiddenWidth, hiddenHeight,
    xmarginPx, ymarginPx, imgWidth, imgHeight)
  if (doOverride) {
    ctx.strokeStyle = "#FF0000"
    ctx.lineWidth = 2
    ctx.strokeRect(xmarginPx - border, ymarginPx - border, imgWidth + 2 * border, imgHeight + 2 * border)
    ctx.fillStyle = "#FF0000"
    ctx.textAlign = "center"
    const cheight = height * (1 - 2 * ymargin) / 24
    ctx.font = `${cheight}px "PrintChar21"`
    ctx.fillText(`${"HGR Page " + (doPage2 ? "2" : "1")}`, width / 2, height - 2)
  }
}

// The IIgs border is not decoration: $C034's low nibble is the border colour and
// software paints it by writing that register at dot-timed positions while the
// beam is inside the border rows, so a demo's marquee only exists in those
// samples. The worker hands over one nibble per video cycle for the 70 rows that
// carry the border (bottom 21, blanking, top 19), and this maps them the way
// gssquared's VPP does: a 53-column texture where columns 0-6 are the right
// border (hcount 0-6), 7-12 the left (hcount 19-24) and 13-52 the centre
// (hcount 25-64, the 640-pixel SHR window). The XMAS Demo's menu marquee is
// ~300 dot-timed $C034 stores in the bottom rows; without this it is invisible.
const IIGS_BORDER_COLUMNS = 53
const IIGS_BORDER_BOTTOM_ROWS = 21
const IIGS_BORDER_TOP_ROWS = 19
const IIGS_BORDER_BAND_ROWS = IIGS_BORDER_BOTTOM_ROWS + IIGS_BORDER_TOP_ROWS
// The picture rows carry border colour in their left/right margins as well, so the
// texture also holds the 192 visible rows: the worker's raster rows 70-261.
const IIGS_BORDER_SIDE_ROWS = 192
const IIGS_BORDER_SIDE_START = 70
const IIGS_BORDER_TEXTURE_HEIGHT = IIGS_BORDER_BAND_ROWS + IIGS_BORDER_SIDE_ROWS
const IIGS_BORDER_RIGHT_COLUMNS = 7
const IIGS_BORDER_LEFT_COLUMNS = 6
// apple2ts' refresh starts inside VBL, so its rows 1-21 and 51-69 are the
// bottom and top border rows (gssquared's border texture rows 193-213, 243-261).
const IIGS_BORDER_BOTTOM_START = 1
const IIGS_BORDER_TOP_START = 51
const IIGS_BORDER_RASTER_ROWS = 262
const IIGS_BORDER_CYCLES = 65 // video cycles per raster line
// gssquared's border geometry around the 640x200 SHR window. One border row is one
// video line, so on screen it is exactly as tall as one SHR line - two rows of the
// 640x400 canvas. The bottom band starts on picture line 192: the demo drops SHR
// there, so those last picture lines really are border colour, and drawing the band
// immediately under the window (half-height, 8 lines too low) squashes the marquee.
const IIGS_SHR_LINES = 200
const IIGS_BORDER_BOTTOM_PICTURE_LINE = 192
const IIGS_BORDER_SOURCE_WIDTH = 640
const IIGS_BORDER_LEFT_WIDTH = 48
const IIGS_BORDER_RIGHT_WIDTH = 56

const iigsBorderCanvas = document.createElement("canvas")
iigsBorderCanvas.width = IIGS_BORDER_COLUMNS
iigsBorderCanvas.height = IIGS_BORDER_TEXTURE_HEIGHT

// Column c of the border texture samples hcount c for the right border and
// hcount c + 12 everywhere else (7 -> 19 is where the left border starts).
export const iigsBorderCycle = (column: number): number =>
  column < IIGS_BORDER_RIGHT_COLUMNS ? column : column + 12

// Row r of the texture is raster line 1 + r for the bottom border, 51 + (r - 21)
// for the top one, and the visible picture rows for the side borders.
export const iigsBorderRasterLine = (row: number): number =>
  row < IIGS_BORDER_BOTTOM_ROWS
    ? IIGS_BORDER_BOTTOM_START + row
    : row < IIGS_BORDER_BAND_ROWS
      ? IIGS_BORDER_TOP_START + (row - IIGS_BORDER_BOTTOM_ROWS)
      : IIGS_BORDER_SIDE_START + (row - IIGS_BORDER_BAND_ROWS)

// Where the bands go on screen, in pixels from the top of the 640x200 window.
// gssquared's VPP puts the bottom band's raster lines 193-213 on picture lines
// 192-212 and the 19 top-border rows on -19..-1, which is why the marquee reaches
// into the last picture lines instead of starting under them.
export const iigsBorderLayout = (imgHeight: number) => {
  const rowHeight = imgHeight / IIGS_SHR_LINES
  return {
    rowHeight,
    bottomTop: IIGS_BORDER_BOTTOM_PICTURE_LINE * rowHeight,
    topTop: -IIGS_BORDER_TOP_ROWS * rowHeight,
  }
}

export type IigsBorderTexture = {
  pixels: Uint8ClampedArray
  bottomPainted: boolean
  topPainted: boolean
  sidePainted: boolean
}

// Turn the worker's per-video-cycle border samples into the RGBA texture. Exported
// so the mapping can be checked without a canvas: a row or column off by one would
// put the marquee in the wrong place, which looks exactly like "no marquee".
export const buildIigsBorderTexture = (border: Uint8Array): IigsBorderTexture | null => {
  if (border.length < IIGS_BORDER_RASTER_ROWS * IIGS_BORDER_CYCLES) return null
  const pixels = new Uint8ClampedArray(IIGS_BORDER_COLUMNS * IIGS_BORDER_TEXTURE_HEIGHT * 4)
  let bottomPainted = false
  let topPainted = false
  let sidePainted = false
  for (let row = 0; row < IIGS_BORDER_TEXTURE_HEIGHT; row++) {
    const rasterLine = iigsBorderRasterLine(row)
    const base = rasterLine * IIGS_BORDER_CYCLES
    // The seven dots of the right margin are emitted after the line's last active dot,
    // still carrying whatever colour the register was left with, so the sample for all
    // seven of them is the last cycle of this same line. Reading the leading cycles of
    // the NEXT line instead picked up the write that belongs to that next line: on the
    // X-MAS split demo's raster bars the right edge blinked at every refresh (visible
    // at 1 MHz, a one-line step at the default IIgs clock) while the rest of the row
    // held still.
    const rightSource = base + IIGS_BORDER_CYCLES - 1
    for (let column = 0; column < IIGS_BORDER_COLUMNS; column++) {
      const nibble = column < IIGS_BORDER_RIGHT_COLUMNS
        ? border[rightSource] & 0x0f
        : border[base + iigsBorderCycle(column)] & 0x0f
      if (nibble) {
        if (row < IIGS_BORDER_BOTTOM_ROWS) bottomPainted = true
        else if (row < IIGS_BORDER_BAND_ROWS) topPainted = true
        // Only the side columns are border: the centre columns of a picture row
        // are the picture itself and must not make the skin's margins get painted.
        else if (column < IIGS_BORDER_RIGHT_COLUMNS || column >= IIGS_BORDER_RIGHT_COLUMNS + IIGS_BORDER_LEFT_COLUMNS) {
          sidePainted = true
        }
      }
      const [red, green, blue] = loresColors[nibble]
      const index = (row * IIGS_BORDER_COLUMNS + column) * 4
      pixels[index] = red
      pixels[index + 1] = green
      pixels[index + 2] = blue
      pixels[index + 3] = 255
    }
  }
  return { pixels, bottomPainted, topPainted, sidePainted }
}

const drawIigsBorder = (ctx: CanvasRenderingContext2D, width: number, height: number) => {
  const texture = buildIigsBorderTexture(handleGetBorder())
  // A border band of pure colour 0 is just black, so leave the skin alone unless
  // something actually painted these rows - most IIgs software never touches $C034.
  if (!texture || (!texture.bottomPainted && !texture.topPainted && !texture.sidePainted)) return
  const borderContext = iigsBorderCanvas.getContext("2d")
  if (!borderContext) return
  const image = borderContext.createImageData(IIGS_BORDER_COLUMNS, IIGS_BORDER_TEXTURE_HEIGHT)
  image.data.set(texture.pixels)
  borderContext.putImageData(image, 0, 0)

  const xmarginPx = xmargin * width
  const ymarginPx = ymargin * height
  const imgWidth = Math.floor(width * (1 - 2 * xmargin))
  const imgHeight = Math.floor(height * (1 - 2 * ymargin))
  const scale = imgWidth / IIGS_BORDER_SOURCE_WIDTH
  const { rowHeight, bottomTop, topTop } = iigsBorderLayout(imgHeight)
  const leftWidth = IIGS_BORDER_LEFT_WIDTH * scale
  const rightWidth = IIGS_BORDER_RIGHT_WIDTH * scale
  ctx.imageSmoothingEnabled = false
  const strip = (sourceY: number, sourceRows: number, top: number) => {
    const stripHeight = sourceRows * rowHeight
    ctx.drawImage(iigsBorderCanvas, IIGS_BORDER_RIGHT_COLUMNS, sourceY,
      IIGS_BORDER_LEFT_COLUMNS, sourceRows,
      xmarginPx - leftWidth, top, leftWidth, stripHeight)
    ctx.drawImage(iigsBorderCanvas, IIGS_BORDER_RIGHT_COLUMNS + IIGS_BORDER_LEFT_COLUMNS, sourceY,
      IIGS_BORDER_COLUMNS - IIGS_BORDER_RIGHT_COLUMNS - IIGS_BORDER_LEFT_COLUMNS, sourceRows,
      xmarginPx, top, imgWidth, stripHeight)
    ctx.drawImage(iigsBorderCanvas, 0, sourceY,
      IIGS_BORDER_RIGHT_COLUMNS, sourceRows,
      xmarginPx + imgWidth, top, rightWidth, stripHeight)
  }
  // The scan runs bottom border, blanking, top border, then the picture, so the
  // bottom band sits on the window's last lines and the top band just above it.
  if (texture.bottomPainted) strip(0, IIGS_BORDER_BOTTOM_ROWS, ymarginPx + bottomTop)
  if (texture.topPainted) {
    strip(IIGS_BORDER_BAND_ROWS - IIGS_BORDER_TOP_ROWS, IIGS_BORDER_TOP_ROWS, ymarginPx + topTop)
  }
  if (texture.sidePainted) {
    const sideHeight = IIGS_BORDER_SIDE_ROWS * rowHeight
    ctx.drawImage(iigsBorderCanvas, IIGS_BORDER_RIGHT_COLUMNS, IIGS_BORDER_BAND_ROWS,
      IIGS_BORDER_LEFT_COLUMNS, IIGS_BORDER_SIDE_ROWS,
      xmarginPx - leftWidth, ymarginPx, leftWidth, sideHeight)
    ctx.drawImage(iigsBorderCanvas, 0, IIGS_BORDER_BAND_ROWS,
      IIGS_BORDER_RIGHT_COLUMNS, IIGS_BORDER_SIDE_ROWS,
      xmarginPx + imgWidth, ymarginPx, rightWidth, sideHeight)
  }
}

// For the ghosting effect
let ghostFrame: ImageData | null = null

const replaceBlackPixels = (image: ImageData, background: string | null) => {
  if (!background) return
  const [red, green, blue] = background.match(/\d+/g)?.map(Number) ?? []
  if (red === undefined || green === undefined || blue === undefined) return
  for (let index = 0; index < image.data.length; index += 4) {
    if (image.data[index] === 0 && image.data[index + 1] === 0 && image.data[index + 2] === 0) {
      image.data[index] = red
      image.data[index + 1] = green
      image.data[index + 2] = blue
    }
  }
}

let monitorOpeningMask: HTMLImageElement | null = null
let monitorOpeningMaskLoading = false
let surroundLayerCache: { key: string, canvas: HTMLCanvasElement } | null = null
const crtDistortedCanvas = document.createElement("canvas")
const crtClippedCanvas = document.createElement("canvas")
const crtOverrideFrameCanvas = document.createElement("canvas")
// The distortion map has to be built for the geometry of the picture actually
// drawn into the hidden canvas: 560x384 legacy output and 640x400 IIgs SHR are
// both valid sources. A fixed 560x384 crop clipped the right 80 columns and
// bottom 16 rows of SHR when CRT distortion was enabled.
let crtDistortionSourceWidth = 0
let crtDistortionSourceHeight = 0
const crtOutsideSource = 0xFFFFFFFF
let crtDistortionMap: Uint32Array | null = null
let crtDistortionWeightX: Uint16Array | null = null
let crtDistortionWeightY: Uint16Array | null = null
let crtDistortionEdgeSource: Uint32Array | null = null
let crtDistortionEdgeWeight: Uint16Array | null = null
let crtOverrideFrameCacheKey = ""

const resizeWorkCanvas = (canvas: HTMLCanvasElement, width: number, height: number) => {
  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
}

const loadMonitorOpeningMask = () => {
  if (monitorOpeningMask || monitorOpeningMaskLoading) return
  monitorOpeningMaskLoading = true
  const image = new Image()
  image.onload = () => {
    monitorOpeningMask = image
    surroundLayerCache = null
  }
  image.src = window.assetRegistry.monitorOpeningMask
}

const getCrtDistortionMap = (sourceWidth: number, sourceHeight: number) => {
  if (crtDistortionMap && crtDistortionWeightX && crtDistortionWeightY &&
    crtDistortionEdgeSource && crtDistortionEdgeWeight &&
    crtDistortionSourceWidth === sourceWidth && crtDistortionSourceHeight === sourceHeight) {
    return {
      map: crtDistortionMap,
      weightX: crtDistortionWeightX,
      weightY: crtDistortionWeightY,
      edgeSource: crtDistortionEdgeSource,
      edgeWeight: crtDistortionEdgeWeight,
    }
  }
  const map = new Uint32Array(sourceWidth * sourceHeight)
  const weightX = new Uint16Array(map.length)
  const weightY = new Uint16Array(map.length)
  const edgeSource = new Uint32Array(map.length)
  const edgeWeight = new Uint16Array(map.length)
  const centerX = sourceWidth / 2
  const centerY = sourceHeight / 2
  for (let y = 0; y < sourceHeight; y++) {
    const normalizedY = (y - centerY) / centerY
    for (let x = 0; x < sourceWidth; x++) {
      const normalizedX = (x - centerX) / centerX
      const distance = normalizedX * normalizedX + normalizedY * normalizedY
      const sourceX = centerX + normalizedX * centerX * (1 + 0.015 * distance)
      const sourceY = centerY + normalizedY * centerY * (1 + 0.04 * distance)
      const index = y * sourceWidth + x
      if (sourceX < 0 || sourceX >= sourceWidth || sourceY < 0 || sourceY >= sourceHeight) {
        map[index] = crtOutsideSource
        const edgeX = Math.max(0, Math.min(sourceWidth - 1, Math.round(sourceX)))
        const edgeY = Math.max(0, Math.min(sourceHeight - 1, Math.round(sourceY)))
        const coverageX = sourceX < 0
          ? Math.max(0, sourceX + 1)
          : sourceX >= sourceWidth ? Math.max(0, sourceWidth - sourceX) : 1
        const coverageY = sourceY < 0
          ? Math.max(0, sourceY + 1)
          : sourceY >= sourceHeight ? Math.max(0, sourceHeight - sourceY) : 1
        edgeSource[index] = edgeY * sourceWidth + edgeX
        edgeWeight[index] = Math.round(coverageX * coverageY * 256)
      } else {
        const sourceFloorX = Math.floor(sourceX)
        const sourceFloorY = Math.floor(sourceY)
        const sourceBaseX = Math.min(sourceFloorX, sourceWidth - 2)
        const sourceBaseY = Math.min(sourceFloorY, sourceHeight - 2)
        map[index] = sourceBaseY * sourceWidth + sourceBaseX
        weightX[index] = sourceFloorX === sourceWidth - 1
          ? 256
          : Math.round((sourceX - sourceFloorX) * 256)
        weightY[index] = sourceFloorY === sourceHeight - 1
          ? 256
          : Math.round((sourceY - sourceFloorY) * 256)
      }
    }
  }
  crtDistortionMap = map
  crtDistortionWeightX = weightX
  crtDistortionWeightY = weightY
  crtDistortionEdgeSource = edgeSource
  crtDistortionEdgeWeight = edgeWeight
  crtDistortionSourceWidth = sourceWidth
  crtDistortionSourceHeight = sourceHeight
  return { map, weightX, weightY, edgeSource, edgeWeight }
}

const blendPixels = (first: number, second: number, weight: number) => {
  const redBlue = ((first & 0x00FF00FF) +
    ((((second & 0x00FF00FF) - (first & 0x00FF00FF)) * weight) >> 8)) & 0x00FF00FF
  const green = ((first & 0x0000FF00) +
    ((((second & 0x0000FF00) - (first & 0x0000FF00)) * weight) >> 8)) & 0x0000FF00
  return (0xFF000000 | redBlue | green) >>> 0
}

const distortLayer = (source: HTMLCanvasElement, outsideColor: string | null,
  sourceWidth: number, sourceHeight: number) => {
  const sourceContext = source.getContext("2d", { willReadFrequently: true })!
  const sourceData = sourceContext.getImageData(0, 0, sourceWidth, sourceHeight)
  const distortedData = sourceContext.createImageData(sourceWidth, sourceHeight)
  const sourcePixels = new Uint32Array(sourceData.data.buffer)
  const distortedPixels = new Uint32Array(distortedData.data.buffer)
  const { map, weightX, weightY, edgeSource, edgeWeight } =
    getCrtDistortionMap(sourceWidth, sourceHeight)
  const [outsideRed, outsideGreen, outsideBlue] =
    outsideColor?.match(/\d+/g)?.map(Number) ?? [0, 0, 0]
  const outsidePixel = (0xFF000000 | outsideBlue << 16 |
    outsideGreen << 8 | outsideRed) >>> 0
  for (let index = 0; index < map.length; index++) {
    const sourceIndex = map[index]
    if (sourceIndex === crtOutsideSource) {
      distortedPixels[index] = blendPixels(
        outsidePixel,
        sourcePixels[edgeSource[index]],
        edgeWeight[index],
      )
    } else {
      const xWeight = weightX[index]
      const yWeight = weightY[index]
      const lowerIndex = sourceIndex + sourceWidth
      const top = blendPixels(sourcePixels[sourceIndex], sourcePixels[sourceIndex + 1], xWeight)
      const bottom = blendPixels(sourcePixels[lowerIndex], sourcePixels[lowerIndex + 1], xWeight)
      distortedPixels[index] = blendPixels(top, bottom, yWeight)
    }
  }
  resizeWorkCanvas(crtDistortedCanvas, sourceWidth, sourceHeight)
  crtDistortedCanvas.getContext("2d")!.putImageData(distortedData, 0, 0)
  return crtDistortedCanvas
}

const getScreenSurroundLayer = (
  width: number,
  height: number,
  color: string,
) => {
  const hasClassicMonitorFrame = getTheme() === UI_THEME.CLASSIC &&
    document.fullscreenElement === null && !isCanvasOnlyTheme()
  if (hasClassicMonitorFrame && !monitorOpeningMask) {
    loadMonitorOpeningMask()
    return null
  }
  const key = [width, height, color, hasClassicMonitorFrame].join(":")
  if (surroundLayerCache?.key === key) return surroundLayerCache.canvas

  const layer = document.createElement("canvas")
  layer.width = width
  layer.height = height
  const layerContext = layer.getContext("2d")!
  layerContext.fillStyle = color
  if (hasClassicMonitorFrame) {
    layerContext.drawImage(monitorOpeningMask!, 0, 0, width, height)
    layerContext.globalCompositeOperation = "source-in"
  }
  layerContext.fillRect(0, 0, width, height)
  layerContext.globalCompositeOperation = "source-over"

  surroundLayerCache = { key, canvas: layer }
  return layer
}

const paintScreenSurround = (
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  color: string,
  ghosting: boolean,
) => {
  const layer = getScreenSurroundLayer(width, height, color)
  if (!layer) return

  ctx.save()
  ctx.globalAlpha = ghosting ? 0.3 : 1
  ctx.drawImage(layer, 0, 0)
  ctx.restore()
}

const applyCrtDistortion = (ctx: CanvasRenderingContext2D,
  hiddenContext: CanvasRenderingContext2D,
  colorMode: COLOR_MODE, width: number, height: number,
  foreground: string | null, background: string | null, borderColor: string | null,
  renderText = true) => {
  // Draw text before distortion
  if (renderText) {
    processTextPage(ctx, hiddenContext, colorMode, width, height, true, foreground, background)
  }

  const sourceWidth = hiddenWidth
  const sourceHeight = hiddenHeight
  const hiddenData = hiddenContext.getImageData(0, 0, sourceWidth, sourceHeight)
  replaceBlackPixels(hiddenData, background)
  hiddenContext.putImageData(hiddenData, 0, 0)

  const distorted = distortLayer(hiddenContext.canvas, borderColor ?? background,
    sourceWidth, sourceHeight)

  const hasClassicMonitorFrame = getTheme() === UI_THEME.CLASSIC &&
    document.fullscreenElement === null && !isCanvasOnlyTheme()
  if (hasClassicMonitorFrame && !monitorOpeningMask) {
    loadMonitorOpeningMask()
    return false
  }
  paintScreenSurround(ctx, width, height, borderColor ?? background ?? "#000000", false)

  const screenX = xmargin * width
  const screenY = ymargin * height
  const screenWidth = width * (1 - 2 * xmargin)
  const screenHeight = height * (1 - 2 * ymargin)
  ctx.save()
  if (hasClassicMonitorFrame && monitorOpeningMask) {
    resizeWorkCanvas(crtClippedCanvas, width, height)
    const clippedContext = crtClippedCanvas.getContext("2d")!
    clippedContext.clearRect(0, 0, width, height)
    clippedContext.drawImage(distorted, screenX, screenY, screenWidth, screenHeight)
    clippedContext.globalCompositeOperation = "destination-in"
    clippedContext.drawImage(monitorOpeningMask, 0, 0, width, height)
    clippedContext.globalCompositeOperation = "source-over"
    ctx.drawImage(crtClippedCanvas, 0, 0)
  } else {
    ctx.drawImage(distorted, screenX, screenY, screenWidth, screenHeight)
  }
  ctx.restore()
  return true
}

// 640x400, which is the same buffer budget whatever the current mode: in 320
// mode each source pixel is emitted twice horizontally (srcX = floor(x / 2)),
// and every source line is emitted twice vertically.
const shrRgbaBuffer = new Uint8ClampedArray(SHR_WIDTH * SHR_HEIGHT * 4)

// SHR fill mode (scan-line control byte bit 5), 320-pixel lines only: a pixel
// value of 0 does not select palette colour 0, it repeats the last non-zero
// colour on that scanline. Sprites are erased by writing zeros and letting the
// background run in from the left, so ignoring the bit leaves stale sprite
// pixels on screen. The line starts from this initial colour index, measured
// on hardware by John Brooks and transcribed by gssquared
// (VideoScanGenerator.cpp:170).
const FILLMODE_INIT = [
  2, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0xa, 0xb, 0xc, 0xd, 0xe, 0xf,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0xa, 0xb, 0xc, 0xd, 0xe, 0xf,
]

// The row source is only latched from an Apple IIgs SHR refresh. A classic machine
// driving a VidHD card hands over the same 200-entry array, but all zeros: no SHR row
// was captured there, and the picture in the aux window is a VidHD one that must be
// shown as-is. Treating that as "every row came from the IIe scanner" painted the whole
// text page over the picture, which is what Total Replay's //e box art showed as
// text-shaped stripes. Text rows only make sense when the refresh mixed both sources.
export const shrRowSourceIsMixed = (rowMode: Uint8Array | undefined): boolean => {
  if (!rowMode || rowMode.length < SHR_SOURCE_HEIGHT) return false
  let hasShrRow = false
  let hasIieRow = false
  for (let y = 0; y < SHR_SOURCE_HEIGHT; y++) {
    if (rowMode[y]) hasShrRow = true
    else hasIieRow = true
    if (hasShrRow && hasIieRow) return true
  }
  return false
}

// The VGC's scanner hands each scanline to either the SHR generator or the Mega II
// one, so a IIgs raster program can mix the two modes inside a single field. The
// XMAS Demo does exactly that: it drops $C029 bit 7 under the logo so its
// high-ASCII scrolling message appears as classic 40-column text while the rest of
// the screen stays SHR. The worker latches which rows SHR actually drew; this
// paints the others from the IIe text page in the same 640x400 space the SHR
// picture uses (40 columns x 24 lines of 16 x 16.67 pixels).
const drawIieTextRows = (hiddenContext: CanvasRenderingContext2D, colorMode: COLOR_MODE,
  backgroundCss?: string | null, foreground?: string | null) => {
  const rowMode = handleGetShrRowMode()
  if (!shrRowSourceIsMixed(rowMode)) return
  const textPage = handleGetTextPage()
  if (textPage.length === 0 || textPage instanceof Uint16Array) return

  const switches = handleGetSoftSwitches()
  // Video-7 RGB text keeps its colours in the second half of each line; that is a
  // legacy-only path and not worth half-implementing in a 640x400 band.
  if (switches.DHIRES && !switches.COLUMN80 && switches.STORE80) return

  // A IIe run shows through wherever the VGC was in IIe mode for that scanline: the
  // XMAS Demo drops $C029 for the tail of the field so its classic text marquee
  // runs under the SHR logo.
  const nchars = (textPage.length === 320 || textPage.length === 1920) ? 80 : 40
  const traits = getMachineTraits(handleGetMachineName())
  const isAltCharSet = traits.hasAltCharSet && handleGetAltCharSet()
  const hasMouseText = traits.hasMouseText
  const hasLowerCase = nchars === 80 || traits.hasLowerCase
  const useApple2PlusMap = nchars !== 80 && traits.usesApple2PlusMap
  const colorFill = foreground ??
    ["#FFFFFF", "#FFFFFF", TEXT_GREEN, TEXT_AMBER, TEXT_WHITE, TEXT_WHITE][colorMode]
  const background = backgroundCss ?? "#000000"
  const cellW = SHR_WIDTH / nchars
  const cellH = SHR_HEIGHT / 24
  const doFlashCycle = (Math.trunc(frameCount / 15) % 2) === 0
  hiddenContext.font = `${cellH}px ${nchars === 80 ? "PRNumber3" : "PrintChar21"}`
  for (let j = 0; j < 24; j++) {
    const y0 = Math.floor((j * SHR_SOURCE_HEIGHT) / 24)
    const y1 = Math.floor(((j + 1) * SHR_SOURCE_HEIGHT) / 24) - 1
    let lo = -1
    let hi = -1
    for (let y = y0; y <= y1; y++) {
      if (!rowMode[y]) { if (lo < 0) lo = y; hi = y }
    }
    if (lo < 0) continue
    hiddenContext.save()
    hiddenContext.beginPath()
    hiddenContext.rect(0, lo * 2, SHR_WIDTH, (hi - lo + 1) * 2)
    hiddenContext.clip()
    hiddenContext.fillStyle = background
    hiddenContext.fillRect(0, j * cellH, SHR_WIDTH, cellH)
    for (let i = 0; i < nchars; i++) {
      const value = textPage[j * nchars + i] ?? 0x20
      let doInverse = value <= 63
      if (isAltCharSet) {
        doInverse = hasMouseText ? ((value <= 63) || (value >= 96 && value <= 127)) : (value <= 127)
      }
      const glyph = convertTextPageValueToASCII(
        value, isAltCharSet, hasMouseText, hasLowerCase, useApple2PlusMap
      )
      const inverted = doInverse || colorMode === COLOR_MODE.INVERSEBLACKANDWHITE ||
        (value < 128 && !isAltCharSet && doFlashCycle)
      hiddenContext.fillStyle = colorFill
      if (inverted) hiddenContext.fillRect(i * cellW, j * cellH, cellW, cellH)
      hiddenContext.fillStyle = inverted ? background : colorFill
      hiddenContext.fillText(glyph, i * cellW, (j + 1) * cellH - 2)
    }
    hiddenContext.restore()
  }
}

// Which rows may be coloured from their own captured palette (see the per-line
// palette pass in processSuperHiRes). Two things have to hold, and reading either
// one on its own reintroduces a bug that was reported from the browser:
//  - the worker has to have latched per-line palettes for the sealed refresh. A
//    classic machine driving a VidHD card shows Super Hi-Res artwork but never
//    latches an SHR scanline, so it hands over an all-zero array; colouring the
//    picture from it turned the whole //e screen black.
//  - the row has to come from the VGC's SHR scanner. In a mixed field the other
//    rows come from the Mega II scanner and the text page is painted over them.
export const shrRowHasLinePalette = (rowMode: Uint8Array, linePal: Uint8Array, y: number): boolean => {
  if (linePal.length < SHR_SOURCE_HEIGHT * 32) return false
  if (rowMode.length < SHR_SOURCE_HEIGHT) return linePal.length > 0
  return rowMode[y] === 1
}

const processSuperHiRes = (hiddenContext: CanvasRenderingContext2D, colorMode: COLOR_MODE,
  backgroundCss?: string | null, foreground?: string | null): boolean => {
  const shrData = handleGetShr()
  if (shrData.length < 0x8000) return false

  // Emit the Apple IIgs Super Hi-Res screen at 640x400: each of the 200 SHR
  // scanlines is drawn twice, mirroring how the Apple II 560x192 image is
  // doubled to 560x384. That keeps every emulator window mode at one constant
  // size and square pixels. In 320 mode each source pixel is also emitted
  // twice horizontally, so games fill the same 640x400 space.
  const outWidth = SHR_WIDTH
  const outHeight = SHR_HEIGHT
  hiddenWidth = outWidth
  hiddenHeight = outHeight

  // Decode 16 palettes (each has 16 colors, 2 bytes 0x0RGB)
  const palR = new Uint8Array(256)
  const palG = new Uint8Array(256)
  const palB = new Uint8Array(256)

  const isColor = (colorMode === COLOR_MODE.COLOR || colorMode === COLOR_MODE.NOFRINGE)
  const isGreen = colorMode === COLOR_MODE.GREEN
  const isAmber = colorMode === COLOR_MODE.AMBER

  // Retro-skin background: the legacy path swaps pure-black pixels for the
  // skin background via a whole-canvas getImageData/putImageData round trip,
  // which is expensive for the 640x400 SHR screen. Doing it in the palette
  // here is free — a palette entry that decodes to exactly (0,0,0) (including
  // the Green/Amber/monochrome conversion below and SVGA black) maps to the
  // same pixels replaceBlackPixels would have caught. This has to happen where
  // each entry is written, not once at the end: 3200-colour programs get their
  // palette re-read per line (below), after the frame table was built.
  const bgParts = backgroundCss ? (backgroundCss.match(/\d+/g)?.map(Number) ?? []) : []
  const bgR = bgParts[0]
  const bgG = bgParts[1]
  const bgB = bgParts[2]
  const hasBg = bgR !== undefined && bgG !== undefined && bgB !== undefined

  const setPaletteEntry = (idx: number, colorWord: number) => {
    let r = ((colorWord >> 8) & 0x0F) * 17
    let g = ((colorWord >> 4) & 0x0F) * 17
    let b = (colorWord & 0x0F) * 17

    if (!isColor) {
      // Monochrome / Green / Amber / B&W conversion
      const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b)
      if (isGreen) {
        r = 0
        g = lum
        b = 0
      } else if (isAmber) {
        r = lum
        g = Math.round(lum * 0.7)
        b = 0
      } else {
        r = lum
        g = lum
        b = lum
      }
    }

    if (hasBg && r === 0 && g === 0 && b === 0) {
      palR[idx] = bgR as number
      palG[idx] = bgG as number
      palB[idx] = bgB as number
      return
    }

    palR[idx] = r
    palG[idx] = g
    palB[idx] = b
  }

  for (let p = 0; p < 16; p++) {
    const pOffset = 0x7E00 + p * 32
    for (let c = 0; c < 16; c++) {
      const idx = (p << 4) | c
      const colorLo = shrData[pOffset + c * 2]
      const colorHi = shrData[pOffset + c * 2 + 1]
      setPaletteEntry(idx, colorLo | (colorHi << 8))
    }
  }

  // Per-line palettes of the sealed refresh. In the 3200-colour "SBC" mode that
  // DreamGrafix paints its 320x200 pictures in, the guest rewrites the palette
  // slot a line's SCB selects between scanlines, so the 16 colours each line is
  // drawn with only exist in VRAM for that line (gssquared's cycle-accurate
  // scanner fetches the palette per line for exactly this). Colouring the whole
  // field from the one table that happened to be in VRAM at frame start is what
  // showed those pictures as stripes of correct picture and wrong-coloured noise.
  const linePal = handleGetShrLinePalettes()
  const rowMode = handleGetShrRowMode()

    // Destination-driven sampling into SHR_WIDTH x SHR_HEIGHT. The Y step is
    // the vertical doubling; the X step widens 320 mode to 640.
    for (let ty = 0; ty < outHeight; ty++) {
      const srcY = Math.min(199, Math.floor((ty * 200) / outHeight))
      const lineOffset = srcY * 160
      const scb = shrData[0x7D00 + srcY]
      const palIdx = (scb & 0x0F) << 4
      // Refresh this line's 16 colours from its own captured palette: in the
      // 3200-colour "SBC" mode the slot the SCB selects is rewritten between
      // scanlines, so the frame-start table only describes the first line.
      if (shrRowHasLinePalette(rowMode, linePal, srcY)) {
        const palBase = srcY * 32
        for (let c = 0; c < 16; c++) {
          setPaletteEntry(palIdx | c,
            linePal[palBase + c * 2] | (linePal[palBase + c * 2 + 1] << 8))
        }
      }
      const is640 = (scb & 0x80) !== 0
      const rowOffset = ty * outWidth * 4

      if (!is640) {
        // 320 mode
        const fill = (scb & 0x20) !== 0
        let lastColour = FILLMODE_INIT[srcY & 0x1f]
        for (let x = 0; x < outWidth; x++) {
          const srcX = Math.min(319, Math.floor((x * 320) / outWidth))
          const byteVal = shrData[lineOffset + (srcX >> 1)]
          const color4Bit = (srcX & 1) ? (byteVal & 0x0F) : ((byteVal >> 4) & 0x0F)
          if (!fill || color4Bit !== 0) lastColour = color4Bit
          const c = palIdx | lastColour

          const px = rowOffset + x * 4
          shrRgbaBuffer[px] = palR[c]
          shrRgbaBuffer[px + 1] = palG[c]
          shrRgbaBuffer[px + 2] = palB[c]
          shrRgbaBuffer[px + 3] = 255
        }
      } else {
        // 640 mode
        const quarterOffsets = [8, 12, 0, 4]
        for (let x = 0; x < outWidth; x++) {
          const srcX = Math.min(639, Math.floor((x * 640) / outWidth))
          const byteVal = shrData[lineOffset + (srcX >> 2)]
          const pixelInByte = srcX & 3
          const shift = (3 - pixelInByte) * 2
          const color2Bit = (byteVal >> shift) & 0x03
          const colorIndex = quarterOffsets[pixelInByte] + color2Bit
          const c = palIdx | colorIndex

          const px = rowOffset + x * 4
          shrRgbaBuffer[px] = palR[c]
          shrRgbaBuffer[px + 1] = palG[c]
          shrRgbaBuffer[px + 2] = palB[c]
          shrRgbaBuffer[px + 3] = 255
        }
      }
    }

    const imageData = new ImageData(shrRgbaBuffer, outWidth, outHeight)
    hiddenContext.putImageData(imageData, 0, 0)
    // Rows the VGC handed to the Mega II scanner are not in the SHR window, so
    // they come from the IIe text page on top of the SHR picture.
    drawIieTextRows(hiddenContext, colorMode, backgroundCss, foreground)
    return true
}

export const ProcessDisplay = (ctx: CanvasRenderingContext2D,
  hiddenContext: CanvasRenderingContext2D,
  width: number, height: number) => {
  frameCount++
  const colorMode = getColorMode()
  ctx.imageSmoothingEnabled = doBlurring()
  ctx.imageSmoothingQuality = "high"
  hiddenContext.imageSmoothingEnabled = doBlurring()
  hiddenContext.imageSmoothingQuality = "high"
  const iigsSkin = getPreferenceRetroSkin() === RETRO_SKIN.APPLE_IIGS
  const foreground = iigsSkin
    ? RETRO_IIGS_COLORS[getPreferenceRetroIIGSColor("text")].css
    : null
  const effectBackground = iigsSkin
    ? RETRO_IIGS_COLORS[getPreferenceRetroIIGSColor("background")].css
    : null
  const borderColor = iigsSkin
    ? RETRO_IIGS_COLORS[getPreferenceRetroIIGSColor("border")].css
    : null
  const ghosting = getGhosting()
  const crtDistortion = getCrtDistortion()
  if (ghosting) {
    // Make a copy of the current canvas contents.
    const dx = xmargin * width
    const dy = ymargin * height
    ghostFrame = ctx.getImageData(0, 0, width, height)
    ctx.clearRect(0, 0, width, height)
    // Draw the single previous frame with transparency
    ctx.putImageData(ghostFrame, 0, 0)
    const alpha = 0.3
    ctx.globalAlpha = alpha
    ctx.fillStyle = effectBackground ?? "#000000"
    ctx.fillRect(dx, dy, width - 2 * dx, height - 2 * dy)
    ctx.globalAlpha = 1
  } else {
    // Clear all our drawing and let the background show through again.
    ctx.clearRect(0, 0, width, height)
  }

  // Each frame starts out assuming the legacy geometry; processSuperHiRes
  // widens it when the Apple IIgs is showing SHR. The hidden canvas is big
  // enough for both, but rows outside the current image would otherwise leak
  // into the background/ghosting passes below.
  hiddenWidth = LEGACY_WIDTH
  hiddenHeight = LEGACY_HEIGHT
  hiddenContext.clearRect(0, 0, hiddenContext.canvas.width, hiddenContext.canvas.height)

  if (borderColor) {
    if (!crtDistortion) paintScreenSurround(ctx, width, height, borderColor, ghosting)
  }
  if (effectBackground && !ghosting) {
    ctx.fillStyle = effectBackground
    ctx.fillRect(
      xmargin * width,
      ymargin * height,
      width * (1 - 2 * xmargin),
      height * (1 - 2 * ymargin),
    )
  }

  let overrideFrameKey = ""
  if (displayOverride) {
    if (crtDistortion) {
      overrideFrameKey = [
        displayOverrideRevision,
        width,
        height,
        xmargin,
        ymargin,
        colorMode,
        getMonitorMode(),
        foreground,
        effectBackground,
        borderColor,
        getShowScanlines(),
        getTheme(),
        document.fullscreenElement !== null,
        isCanvasOnlyTheme(),
      ].join(":")
      if (crtOverrideFrameCacheKey === overrideFrameKey) {
        ctx.drawImage(crtOverrideFrameCanvas, 0, 0)
        return
      }
    }
    if (!crtDistortion && (displayOverride.width !== 560 || displayOverride.height !== 384)) {
      const imageWidth = Math.floor(width * (1 - 2 * xmargin))
      const imageHeight = Math.floor(height * (1 - 2 * ymargin))
      ctx.drawImage(
        displayOverride,
        xmargin * width,
        ymargin * height,
        imageWidth,
        imageHeight,
      )
      return
    }
  }

  hiddenContext.fillStyle = effectBackground ?? "#000000"
  hiddenContext.fillRect(0, 0, 560, 384)

  if (displayOverride) {
    hiddenContext.drawImage(displayOverride, 0, 0, 560, 384)
    if (crtDistortion) {
      resizeWorkCanvas(crtOverrideFrameCanvas, width, height)
      const overrideContext = crtOverrideFrameCanvas.getContext("2d")!
      overrideContext.imageSmoothingEnabled = ctx.imageSmoothingEnabled
      overrideContext.imageSmoothingQuality = ctx.imageSmoothingQuality
      overrideContext.clearRect(0, 0, width, height)
      const rendered = applyCrtDistortion(
        overrideContext,
        hiddenContext,
        colorMode,
        width,
        height,
        foreground,
        effectBackground,
        borderColor,
        false,
      )
      if (rendered) {
        crtOverrideFrameCacheKey = overrideFrameKey
        ctx.drawImage(crtOverrideFrameCanvas, 0, 0)
      }
    } else {
      drawImage(ctx, hiddenContext, width, height)
    }
    return
  }

  // Super Hi-Res draws first: the SHR renderer substitutes black palette
  // entries with the retro-skin background itself (cheap — one palette pass),
  // so the whole-canvas getImageData/putImageData black-pixel swap below is
  // skipped whenever SHR drew the full opaque 640x400 canvas. That round trip
  // (1MB readback + 256K-pixel JS loop over the hidden canvas) was the main
  // per-frame cost of IIgs rendering and pushed the main-thread paint loop
  // down to ~30 FPS at the IIgs speed settings.
  const isVidhdActive = handleGetVidhdActive()
  let didDraw = false
  let drewShr = false
  if (isVidhdActive) {
    didDraw = drewShr = processSuperHiRes(hiddenContext, colorMode, effectBackground, foreground)
  }
  if (effectBackground && !drewShr) {
    const hiddenData = hiddenContext.getImageData(0, 0, hiddenWidth, hiddenHeight)
    replaceBlackPixels(hiddenData, effectBackground)
    hiddenContext.putImageData(hiddenData, 0, 0)
  }
  if (!didDraw) {
    didDraw = processLoRes(hiddenContext, colorMode)
    didDraw = processHiRes(hiddenContext, colorMode) || didDraw
  }

  if (crtDistortion) {
    applyCrtDistortion(ctx, hiddenContext, colorMode, width, height, foreground, effectBackground, borderColor)
  } else {
    if (didDraw) {
      drawImage(ctx, hiddenContext, width, height)
      // The border is part of the IIgs raster, and the demo under test paints its
      // menu marquee into it, so it has to be drawn around the SHR picture. It is
      // drawn even when this frame did not draw SHR: the border comes from the
      // $C034 samples alone, and a raster program that drops SHR for part of the
      // field (the X-MAS Demo's marquee does) would otherwise lose its whole
      // bottom band for those frames - the painted bars blink while the picture
      // keeps moving. buildIigsBorderTexture() returns null when nothing painted,
      // so a machine that never touches $C034 still draws nothing here.
      drawIigsBorder(ctx, width, height)
    }
    // The hidden canvas was causing overlay issues with the text page.
    // So instead, draw the graphics first and then overlay the text chars.
    if (!isVidhdActive) {
      processTextPage(ctx, hiddenContext, colorMode, width, height, false, foreground, effectBackground)
      // If we are doing regular NTSC color, then we need to draw the text again.
      // This will cause a subtle smoothing.
      if (colorMode !== COLOR_MODE.NOFRINGE) {
        drawImage(ctx, hiddenContext, width, height)
      }
    }
  }
  // if (TEST_GRAPHICS) {
  //   const tile = [
  //     0x7F, 0x0, 0x40, 0x80, 0x15, 0x40, 0x80,  // 1
  //     0x02, 0x87, 0x40, 0x80, 0x00, 0x40, 0x80,
  //     0x03, 0x0E, 0x40, 0x80, 0x00, 0x40, 0x80,
  //     0x81, 0x8E, 0xC0, 0x00, 0x2A, 0xC0, 0x00,  // 2
  //     0x82, 0x1B, 0xC0, 0x00, 0x00, 0xC0, 0x00,
  //     0x83, 0x9B, 0xC0, 0x00, 0x00, 0xC0, 0x00,
  //     0x05, 0x36, 0xC0, 0x01, 0x95, 0xC0, 0x01,  // 3
  //     0x0A, 0xB6, 0xC0, 0x01, 0x00, 0xC0, 0x01,
  //     0x0F, 0x00, 0xC0, 0x01, 0x00, 0xC0, 0x01,
  //     0x85, 0x7F, 0xE0, 0x00, 0xAA, 0xE0, 0x00,  // 4
  //     0x8A, 0x00, 0xE0, 0x00, 0x00, 0xE0, 0x00,
  //     0x8F, 0x00, 0xE0, 0x02, 0x00, 0xE0, 0x02,
  //     0x07, 0x00, 0xA0, 0x01, 0x3E, 0xA0, 0x01,  // 5
  //     0x07, 0x00, 0xA0, 0x01, 0x00, 0xA0, 0x01,
  //     0x07, 0x00, 0xA0, 0x01, 0x00, 0xA0, 0x01,
  //     0xAC, 0x80, 0x00, 0x2C, 0, 0, 0,
  //     0xAC, 0x80, 0x00, 0x2C, 0, 0, 0,
  //     0xAC, 0x80, 0x00, 0x2C, 0, 0, 0,
  //     0xA7, 0x80, 0x00, 0x27, 0, 0, 0,
  //     0xA7, 0x80, 0x00, 0x27, 0, 0, 0,
  //     0xA7, 0x80, 0x00, 0x27, 0, 0, 0,
  //     0, 0xEE, 0xDD, 0xBB, 0xF7, 0x80, 0,
  //     0, 0xEE, 0xDD, 0xBB, 0xF7, 0x80, 0,
  //     0, 0x8E, 0xDD, 0xBB, 0xF7, 0x80, 0,
  //     0xEE, 0xDD, 0xBB, 0xF7, 0x80, 0, 0,
  //     0xEE, 0xDD, 0xBB, 0xF7, 0x80, 0, 0,
  //     0xEE, 0xDD, 0xBB, 0xF7, 0x80, 0, 0]
  //   ctx.imageSmoothingEnabled = false
  //   drawHiresTile(ctx, new Uint8Array(tile), colorMode, 27, 50, 50, 8, true)
  // }
}

export const getCanvasSize = () => {
  const isTouchDevice = "ontouchstart" in document.documentElement
  const isCanvasFullScreen = document.fullscreenElement !== null
  const noBackgroundImage = isTouchDevice || isCanvasFullScreen || isCanvasOnlyTheme()
  const margin = (getMachineTraits(handleGetMachineName()).isApple2Plus && !isCanvasFullScreen)
    ? 0.12
    : 0.075
  xmargin = (noBackgroundImage || isTouchDevice) ? 0.02 : margin
  ymargin = (noBackgroundImage || isTouchDevice) ? 0.02 : margin
  const screenRatio = isSuperHiResScreen() ? SHR_ASPECT : LEGACY_ASPECT
  if (TEST_GRAPHICS) {
    // 659 x 452 leaves a 560 x 384 screen once the margins are subtracted;
    // the other entry is the equivalent for a 640 x 400 screen.
    return isSuperHiResScreen() ? [754, 472] : [659, 452]
  }
  let width = window.innerWidth ? window.innerWidth : window.outerWidth
  let height = window.innerHeight ? window.innerHeight : (window.outerHeight - 150)
  if (isCanvasFullScreen) {
    const screenWidth = height * (1 - 2 * ymargin) * screenRatio
    if (screenWidth <= width) {
      xmargin = (width - screenWidth) / (2 * width)
    } else {
      const screenHeight = width * (1 - 2 * xmargin) / screenRatio
      ymargin = (height - screenHeight) / (2 * height)
    }
    return [Math.floor(width), Math.floor(height)]
  }
  const isLandscape = isTouchDevice && (window.innerWidth > window.innerHeight)
  if (isEmbedMode()) {
    height -= noBackgroundImage ? 60 : 25
    width -= noBackgroundImage ? 60 : 25
  } else if (isCanvasOnlyTheme()) {
    if (isLandscape) {
      height -= 10//150
    } else {
      height -= 0//45
    }
  } else if (isGameMode()) {
    height -= 70
    width -= 25
  } else {
    height -= noBackgroundImage ? (isTouchDevice ? 0 : 40) : 160
    width -= isLandscape ? 320 : (isTouchDevice ? 0 : 40)
  }
  if (!noBackgroundImage) {
    const debugSection = document.getElementById("debug-section") as HTMLElement
    if (debugSection && debugSection.offsetWidth > 0) {
      width = Math.max(400, width - debugSection.offsetWidth + 40)
    }
  }
  // shrink either width or height to preserve aspect ratio
  if (width / screenRatio > height) {
    width = height * screenRatio
  } else {
    height = width / screenRatio
  }
  width = Math.floor(width)
  height = Math.floor(height)
  return [width, height]
}

// Animate a CRT turning on effect using canvas
export const CRTStartup = (ctx: CanvasRenderingContext2D, colorMode: COLOR_MODE) => {
  doCRTStartup(ctx, colorMode, xmargin, ymargin)
}
