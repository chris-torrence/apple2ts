
// ImageWriter II Driver for Apple2TS - Copyright 2023 Michael Morrison <codebythepound@gmail.com>
let doSetPrinting: () => void

export const registerSetPrinting = (fn: () => void) => {
  doSetPrinting = fn
}

export const receivePrinterData = (data: Uint8Array) => {
  const isOutput = ImageWriterII.write(data)
  if (isOutput && doSetPrinting) doSetPrinting()
}

import { getPreferencePageLength, setPreferencePageLength } from "../../localstorage"
import { Font,
         DraftFont,
         CspFont,
         CspPropFont,
         NLQFont,
         NLQPropFont,
       } from "./iwiifonts"

export interface Printer {
  startup(canvas: HTMLCanvasElement): boolean;
  shutdown(): void;
  reset(): void;
  localReset(): void;
  setPageLength(length: number): void;

  save() : void;
  load() : void;

  canRead(): boolean;
  read(): Uint8Array;
  write(data: Uint8Array): boolean;

  print(): void;
  formfeed(): void;

  currentData: Uint8Array;
  dataLength: number;
  hasData(): boolean;
  hasRenderedData(): boolean;
  reprint(): void;
  getPages(): string[];
  // The canvas the driver is currently drawing the page into. Every ImageWriter
  // panel shares this one driver, and the panel that mounts last owns it, so a
  // panel must ask for it instead of rendering its own (otherwise it stays blank
  // while the bytes are drawn into the other panel's hidden canvas).
  getCanvas(): HTMLCanvasElement | undefined;
}

const BUFFER_CHUNK_SIZE = 16384 // 16K

let _canvas: HTMLCanvasElement
let _ctx: CanvasRenderingContext2D
let _dbg = false
let _lfSpacing = 24 // default 6 "lines" per inch
let _nlfSpacing = 0
let _autoCRonLF = false
let _swa = 0x50
let _swb = 0x24
let _autoLFonCR = false
let _autoLFonFull = false
let _language = 0  // "american"
let _softSelect = false
let _perfSkip = false
let _ignoreBit8 = 0x7f
let _gfxchars = 0
// DreamGrafix's 3200-colour printer driver announces graphics runs (ESC G /
// ESC S) that are a few columns longer than the data it actually sends. A real
// ImageWriter would swallow the following command bytes as data, but DG keeps
// sending commands, so the whole rest of the page is decoded as garbage (the
// driver ends up emitting dozens of spurious form feeds). To print such a page
// sanely the decoder holds back an ESC that shows up in the middle of a run and
// only treats it as a command when the bytes after it are a complete, valid
// ImageWriter command; the missing columns are then filled in from the tail of
// the run. _gfxHeld holds the candidate bytes, _gfxTail the last data bytes.
let _gfxHeld: number[] = []
let _gfxTail: number[] = []
const _tbm = 0 //10;
const _lrm = 0 //40;  // 1/4" margins
let _lmargin = _lrm
let _rmargin = 0
let _tmargin = _tbm
const _dpih = 144
// Not read from preferences here: localstorage imports main2worker, which reaches
// this module through serialhub, so the preference module is only half-initialized
// when this file loads. reset() applies the saved page length before any printing.
const _defaultPageLength = 11
let _bmargin = _defaultPageLength * _dpih
const _paperDPI = 180
const _scaleFactor = 4 // resolution multiplier for sharper output
let _dpi = _paperDPI
let _tof = _tmargin
const _lm = _lmargin
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _pages: any[] = []
let _renders = 0
let _px = _lm
let _py = _tof

export const ImageWriterII : Printer = {
  startup: (canvas) => { return initcanvas(canvas) },
  shutdown: () => {},
  reset: function() {
    this.localReset()
    this.currentData = new Uint8Array(BUFFER_CHUNK_SIZE)
    this.dataLength = 0
    _epKnownProtocol = false
    _epIsEpson = false
    epsonReset()
  },

  setPageLength: function(length: number) {
    _bmargin = length * _dpih
    setPreferencePageLength(length)
  },

  localReset: function() {
    clearcanvas()
    clearcustomfonts()
    reset()
    // clear pages too
    _pages = []
  },

  canRead: () => { return false },
  read: () => { return new Uint8Array(0) },

  write: function (newData: Uint8Array) {
    // Ensure buffer has enough space
    const neededSize = this.dataLength + newData.length
    if (neededSize > this.currentData.length) {
      // Grow buffer by 16K chunks
      const newSize = Math.ceil(neededSize / BUFFER_CHUNK_SIZE) * BUFFER_CHUNK_SIZE
      const newBuffer = new Uint8Array(newSize)
      newBuffer.set(this.currentData.subarray(0, this.dataLength))
      this.currentData = newBuffer
    }
    
    // Append new data
    this.currentData.set(newData, this.dataLength)
    this.dataLength += newData.length

    if (!_epKnownProtocol)
    {
      // Decide once, from the first few kilobytes, whether this stream is the
      // ImageWriter II protocol or Epson ESC/P. ESC 3/ESC 2/ESC A/ESC J are
      // Epson line-spacing commands the ImageWriter driver never sends; ESC a
      // is ImageWriter-only.
      const scan = Math.min(this.dataLength, 4096)
      let epson = false
      let imageWriter = false
      for (let i = 0; i + 1 < scan; i++) {
        if (this.currentData[i] !== 0x1b)
          continue
        const code = this.currentData[i + 1]
        if (code === 0x32 || code === 0x33 || code === 0x41 || code === 0x4a) {
          epson = true
          break
        }
        if (code === 0x61)
          imageWriter = true
      }
      if (epson) {
        _epKnownProtocol = true
        _epIsEpson = true
        _renders = 0
        epsonReset()
        clearcanvas()
        return epsonWrite(this.currentData.subarray(0, this.dataLength))
      }
      if (imageWriter || this.dataLength >= 4096) {
        // ImageWriter (or a plain text stream): use the original parser.
        _epKnownProtocol = true
        _epIsEpson = false
      }
    }

    if (_epIsEpson)
      return epsonWrite(newData)

    let isOutput = false
    for (let i = 0; i < newData.length; i++) {
      const newOutput = parseChar(newData[i])
      isOutput = newOutput || isOutput
    }
    return isOutput
  },

  currentData: new Uint8Array(BUFFER_CHUNK_SIZE),
  dataLength: 0,

  hasData: function () { return this.dataLength > 0 },
  hasRenderedData: function () { return _renders > 0 },

  reprint: function () {
    const wasEpson = _epIsEpson
    _dbg = true
    this.localReset()
    if (wasEpson) {
      epsonWrite(this.currentData.subarray(0, this.dataLength))
    } else {
      for(let i=0;i<this.dataLength;i++) {
        parseChar(this.currentData[i])
      }
    }
    _dbg = false
  },

  load: function() {
    const input = document.createElement("input")
    input.type = "file"
    input.accept = ".blob"
    input.onchange = e => {
      const file = (e.target as HTMLInputElement).files?.[0]
      if (!file) {
        return
      }
      const reader = new FileReader()
      reader.onload = e => {
        const result = e.target?.result
        if (result && typeof result === "string") {
          const binaryString = atob(result.split(",")[1])
          const len = binaryString.length
          // Ensure buffer is large enough
          const neededSize = Math.ceil(len / BUFFER_CHUNK_SIZE) * BUFFER_CHUNK_SIZE
          if (neededSize > this.currentData.length) {
            this.currentData = new Uint8Array(neededSize)
          }
          for (let i = 0; i < len; i++) {
            this.currentData[i] = binaryString.charCodeAt(i)
          }
          this.dataLength = len
          this.reprint()
        }
      }
      reader.readAsDataURL(file)
    }
    input.click()
  },

  save: function() {
    const data = this.currentData.subarray(0, this.dataLength)
    const blob = new Blob([data] as BlobPart[])
    const link = document.createElement("a")
    const url = URL.createObjectURL(blob)
    link.setAttribute("href", url)
    link.setAttribute("download", "printerdata.blob")
    link.style.visibility = "hidden"
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
  },

  print: (): void => {
    let html = "<html><head>"
    html += "<style> @page { size: auto;  margin: 0mm; } </style>"
    html += "</head><body style='margin:0;padding:0;'>"
    const divStyle = `position:relative;width:8.5in;height:${_bmargin / _dpih}in;page-break-after:always;`
    const imgStyle = "position:absolute;margin:auto;left:0;right:0;top:0;bottom:0;width:94%;height:94%;"  
    // add all previous pages
    for(let i=0;i<_pages.length;i++)
    {
      html += `<div style='${divStyle}'>`
      html += `<img style='${imgStyle}' src='${_pages[i]}'/>`
      html += "</div>"
    }
    // add current page, but only if there was rendering
    if( _renders )
    {
      html += `<div style='${divStyle}'>`
      const durl = _canvas.toDataURL("image/png")
      html += `<img style='${imgStyle}' src='${durl}'/>`
      html += "</div>"
    }
    html += "</body></html>"

    const iframe = document.createElement("iframe")
    iframe.style.position = "absolute"
    iframe.style.width = "0"
    iframe.style.height = "0"
    iframe.style.border = "none"
    document.body.appendChild(iframe)
    
    const doc = iframe.contentDocument || iframe.contentWindow?.document
    if (doc) {
      doc.open()
      doc.write(html)
      doc.close()
      
      const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent)
      
      if (isSafari) {
        // Safari needs a longer delay and simpler approach
        setTimeout(() => {
          iframe.contentWindow?.focus()
          iframe.contentWindow?.print()
          setTimeout(() => document.body.removeChild(iframe), 2000)
        }, 500)
      } else {
        // Chrome/Firefox work better with onload event
        iframe.onload = () => {
          iframe.contentWindow?.focus()
          iframe.contentWindow?.print()
          setTimeout(() => document.body.removeChild(iframe), 2000)
        }
      }
    }
  },

  formfeed: () => {
    formFeed()
    prerender() // to clear the screen
  },

  getPages: () => {
    return _pages
  },

  getCanvas: () => {
    return _canvas
  },
}

let CustomFontData = new Uint8Array(0)
let CustomFontTable = [
  {"width":0, "offset":0},
]

const CustomFont : Font = {
  width: 8,
  height: 8,
  scale: 8/8,
  drawGlyph: function (code) {
    // A print job only downloads the glyphs it uses, so codes that were never
    // sent (or codes past the table after a high-ascii remap) have no entry.
    // Throwing here used to abort the whole byte parser mid-character, which
    // left the state machine desynchronized and garbled the rest of the page.
    const glyph = this.table[code]
    if (!glyph || glyph.width === 0)
    {
      dbg("no custom font loaded at code: " + code)
      return
    }
    const offset = glyph.offset
    let gwidth = glyph.width
    let shift = false
    if (gwidth <0)
    {
      gwidth = -gwidth
      shift = true
    }
    for(let i=0;i<gwidth;i++) {
      let byte = this.data[offset+i]
      byte = shift ? (byte << 1) : byte
      fontGfx(byte)
    }
  },
  data: CustomFontData,
  table: CustomFontTable,
}
 
let command: Array<string> = []
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let customdata: any = []

const _tabstops = new Array(32)

const SCALE = 
{
  FONTS: 0,
  GFX: 1
}
let _slashZero = false
let _mapmousetext = false
let _bold = false
let _subscript = false
let _superscript = false
let _halfHeight = false
let _underline = false
let _doubleWidth = false
let _rawoutput = false
let _fixedScale = 1
let _forceCspFont = false
let _cspFont = CspFont
let _font = DraftFont
let _propFont = CspPropFont
let _usePropFont = false
let _propScale = 1
let _useCustomFont = false
let _mapHighAscii = false
let _propSpacing = 0

let _customFont = CustomFont
let _customGlyphWidth = 0

function usepropfont(onoff:boolean)
{
  _usePropFont = onoff

  if (_usePropFont)
  {
    dbg("proportional font")
    _cspFont = CspPropFont
  }
  else
  {
    _cspFont = CspFont
  }

  checkforcecsp()
}

function usecustomfont(onoff:boolean)
{
  _mapHighAscii = false
  _useCustomFont = onoff
  dbg("custom font: " + _useCustomFont)
}

function usecustomfonthi(onoff:boolean)
{
  _mapHighAscii = onoff
  _useCustomFont = onoff
  dbg("custom font hi: " + _useCustomFont)
}

function clearcustomfonts()
{
  CustomFontData = new Uint8Array(0)
  CustomFontTable = []
  for(let i=0;i<175;i++)
    CustomFontTable.push({"width":0, "offset":0})

  CustomFont.data = CustomFontData
  CustomFont.table = CustomFontTable
}

function setcustomfontwidth(n:number)
{
  clearcustomfonts()
  _ignoreBit8 = 0xff
  _customFont.width = n
  dbg("custom font width: " + n)
}

function endcustomfontupload()
{
  _ignoreBit8 = 0x7f
}

function customfontwidth(n:number)
{
  if (n<65 || n >112)
    return 0

  if (n>80)
    return n-96
  else
    return n-64
}

function loadcustomglyph()
{
  // The downloaded glyphs accumulate: every glyph is appended to the font data
  // and its table entry points at its own offset. Clearing the data here made
  // every entry point at offset 0, so a whole page printed as copies of
  // whichever glyph happened to be downloaded last.
  let key = customdata[0]
  if ((key < 32 || key > 239) ||
      (key > 126 && key < 160))
  {
    dbg("custom key code out of range (32-126,160-239): " + key)
    return
  }
  let width = customfontwidth(customdata[1])
  const lower = customdata[1] > 80
  const glyph = new Uint8Array(width)
  for(let i=0;i<width;i++)
    glyph[i] = customdata[i+2]

  const offset = CustomFontData.length
  const fd = new Uint8Array(offset + width)
  fd.set(CustomFontData)
  fd.set(glyph, offset)
  CustomFontData = fd
  if (key > 126)
    key -= (160-127)
  key -= 32
  width = lower ? -width : width
  CustomFontTable[key] = {"width":width, "offset":offset}

  CustomFont.data = CustomFontData
  CustomFont.table = CustomFontTable
}

const _i18n = [
  // us english
  [0x23, 0x40, 0x58, 0x5c, 0x5d, 0x60, 0x78,  0x7c, 0x7d, 0x7e],
  // italian
  [0x04, 0x05, 0x16, 0x10, 0x09, 0x19, 0x0e,  0x1a, 0x11, 0x1b],
  // danish
  [0x23, 0x40, 0x00, 0x03, 0x08, 0x60, 0x01,  0x02, 0x0b, 0x7e],
  // uk english
  [0x04, 0x40, 0x58, 0x5c, 0x5d, 0x60, 0x78,  0x7c, 0x7d, 0x7e],
  // german
  [0x23, 0x05, 0x06, 0x17, 0x18, 0x60, 0x0a,  0x07, 0x0c, 0x0d],
  // swedish
  [0x23, 0x40, 0x06, 0x17, 0x08, 0x60, 0x0a,  0x07, 0x0b, 0x7e],
  // french
  [0x04, 0x0E, 0x16, 0x10, 0x05, 0x60, 0x09,  0x19, 0x11, 0x0f],
  // spanish
  [0x04, 0x05, 0x12, 0x15, 0x13, 0x60, 0x16,  0x14, 0x10, 0x7e],
]

function i18n(ch:number)
{
  switch (ch)
  {
    case 0x23:  // #
      return _i18n[_language][0]
    case 0x30:  // O/0
      return _slashZero ? 0x03 : 0x30
    case 0x40:  // @
      return _i18n[_language][1]
    case 0x5B:  // [
      return _i18n[_language][2]
    case 0x5C:  // \
      return _i18n[_language][3]
    case 0x5D:  // ]
      return _i18n[_language][4]
    case 0x60:  // `
      return _i18n[_language][5]
    case 0x7B:  // {
      return _i18n[_language][6]
    case 0x7C:  // |
      return _i18n[_language][7]
    case 0x7D:  // }
      return _i18n[_language][8]
    case 0x7E:  // ~
      return _i18n[_language][9]
    default:
      return ch
  }
}

function drawChar(ch:number)
{
  // glyphs 0-27 are i18n glyphs
  // glyphs 28-123 are low ascii glyphs which map to ascii 0x20 - 0x7f
  // glyphs 124-156 are mousetext which map to 0xC0 - 0xDF on the apple
  let mappedch = ch
  _rawoutput = false
  if (ch < 0x20)
    return
  else if (ch > 0x7F)
  {
    // prop font doesn't have any high ascii
    if (_usePropFont)
      return

    if (_useCustomFont)
    {
      // see custom font defs for the math
      mappedch -= (160-127)
    }
    else
    {
      if (ch >= 0xC0 && ch <= 0xDF)
      {
        // map to mousetext in the font
        mappedch -= 0x40
        _rawoutput = true
      }
      else
        // no chars in that range
        return
    }
  }
  else if (_mapmousetext && ((ch >= 0x40) && (ch <= 0x5f)) && !_usePropFont)
  {
    // map to mousetext in the font
    mappedch += 0x40 
    _rawoutput = true
  }

  // remap for i18n
  if (!_useCustomFont)
    mappedch = i18n(mappedch)

  // char 32 = 28 in the font
  // custom font starts at zero
  mappedch -= _useCustomFont ? 32 : 4

  if (_useCustomFont)
  {
    // send low ascii but want high ascii
    if (_mapHighAscii)
      mappedch += (127-32)

    _rawoutput = true
    _customFont.drawGlyph(mappedch)
  }
  else
  {
    if (_forceCspFont)
      _cspFont.drawGlyph(mappedch)
    else if (_usePropFont)
    {
      _propFont.drawGlyph(mappedch)
      // if propspacing is set, add proportional width as well
      incx(_propSpacing)
    }
    else
      _font.drawGlyph(mappedch)
  }
}

function log(msg: string)
{
  console.log(msg)
}

function dbg(msg: string)
{
  if( _dbg )
  {
    log(msg)
  }
}

function initcanvas(canvas: HTMLCanvasElement)
{
  _canvas = canvas
  const ctx = _canvas.getContext("2d", {alpha: false})
  if (ctx) {
    _ctx = ctx
    _canvas.style.width = "100%"
    _canvas.style.height = "100%"
    _ctx.fillStyle = "#FFFFFF"
    _ctx.strokeStyle = "#FFFFFF"
    _ctx.globalCompositeOperation = "source-over"
    _ctx.imageSmoothingEnabled = false
    _ctx.globalAlpha = 1.0
  }

  reset()
  clearcustomfonts()

  // console.log("canvas: ", _canvas);
  // console.log("ctx: ", _ctx);

  return true
}

// --- Epson ESC/P raster mode ---------------------------------------------
// GS/OS can be configured with an Epson printer driver instead of the
// ImageWriter II one (Control Panel -> Printers -> Printer Type). Such a driver
// rasterizes the whole page itself and streams it as ESC/P bit images
// (ESC *), which the ImageWriter command parser cannot render - the page comes
// out as garbage. Recognize that stream and plot its dots onto the page
// instead, so both driver choices print.
//
// Two shapes of bit image turn up in real captures:
//
//  - 8-pin: one data byte per dot column, eight dots per byte. Every 9-pin
//    mode uses this, and it is what printer driver v2.0 streams: an ESC * 4
//    band of 640 columns, then ESC * 2 bands of 1066 columns, then a long run
//    of 640 column bands whose "ESC *" is not in the stream at all - only the
//    three mode/length bytes that follow it ("04 80 02" is 640 columns).
//  - 24-pin: three data bytes per dot column (ESC * 0-3 on an LQ-class
//    driver), twenty-four dots per byte group.
//
// The command alone does not say which shape it is (the same mode numbers mean
// different things on a 9-pin and a 24-pin printer), so the shape is decided
// from the first band: after an 8-pin band the next byte is a control byte
// (CR/LF/ESC), while a 24-pin band is followed by two more bytes of raster
// data. Once decided it is kept for the rest of the stream.
const EP8_DPI_X = 144      // 8-pin horizontal dot grid: 1066 dots per 7.4 inches
const EP8_DPI_Y = 72       // 8-pin vertical dot grid: one 8-row band is 1/9 inch,
                           // which is exactly the 1/9 inch the driver asks for with
                           // "ESC 3 24" (24/216 inch) at the top of the stream.
const EP8_PAGE_DOTS_X = 8 * EP8_DPI_X
// The horizontal dot pitch of an 8-pin bit image depends on the density the
// driver picked. Driver v2.0 asks for mode 4 for its 640 column text bands
// (a 90 dot/inch raster: 640 columns are 7.1 inches of the eight inch print
// line, which is what makes its text come out at twelve characters per inch)
// and mode 2 for its 1066 column header band (double density, 144 dots/inch:
// 1066 columns are 7.4 inches, so the header reaches the right margin). The
// page itself is always eight inches wide, so only the dot size changes.
const EP8_DPI_X_BY_MODE: { [mode: number]: number } = { 2: 144, 4: 90 }
const EP8_DPI_X_DEFAULT = 144
const EP24_DPI_X = 90      // 24-pin single density: 720 dots per 8 inches
const EP24_DPI_Y = 180     // 24-pin vertical dot pitch

type EpBand = { cols: number, rows: number, perCol: number, mode: number, data: Uint8Array, got: number }

let _epKnownProtocol = false // protocol detected yet?
let _epIsEpson = false       // true once the stream is known to be ESC/P
let _epX = 0
let _epY = 0
let _epLineSpacing = 12      // default 1/6 inch, in vertical dots
let _epWaitingCmd = false
let _epCmd = 0
let _epParams: number[] = []
let _epNeed = 0
let _epIgnoreUntil = 0
let _epPerCol = 0            // bytes per dot column: 0 unknown, 1 = 8-pin, 3 = 24-pin
let _epBand: EpBand | null = null
let _epFinishedBand: EpBand | null = null
let _epLineDots: number | null = null  // dot grid of the first bit image on this line
let _epLinePass: { cols: number, rows: number, data: Uint8Array } | null = null  // and that image
let _epLineExtra = 0         // dot rows already added under the line by later passes
let _epLineX = 0             // dot column the line's first pass started at
let _epLastShape: { cols: number, rows: number, perCol: number } | null = null
let _epBareHeader: number[] | null = null

function epsonReset()
{
  _epX = 0
  _epY = 0
  _epLineSpacing = 12
  _epWaitingCmd = false
  _epCmd = 0
  _epParams = []
  _epNeed = 0
  _epIgnoreUntil = 0
  _epPerCol = 0
  _epBand = null
  _epFinishedBand = null
  _epLineDots = null
  _epLinePass = null
  _epLineExtra = 0
  _epLineX = 0
  _epLastShape = null
  _epBareHeader = null
}

// The height of the bit image bands being printed. A line feed never moves the
// head less than this: the v2.0 Music Studio driver asks for 10/216 inch before
// its last section, which would step into its own previous line and smear the
// text; the bands themselves are always the full eight dot rows of the font, so
// the band height is the smallest spacing a text line can survive.
function epsonLineRows(): number
{
  const rows = _epLastShape ? _epLastShape.rows : (_epPerCol === 3 ? 24 : 8)
  return Math.max(_epLineSpacing, rows)
}

// Move the print head down, starting a new page when the paper is used up. The
// line spacing the driver asked for is always honoured, so the extra LFs a
// driver sends between paragraphs become the blank space they are meant to be.
function epsonAdvanceY(rows: number): boolean
{
  if (rows <= 0)
    return false
  if (_epY + rows > epsonPageDotsY())
  {
    formFeed()
    _epX = 0
    _epY = 0
    _epLineDots = null
    _epLinePass = null
    _epLineExtra = 0
    _epLineX = 0
    _epLastShape = null
    return true
  }
  _epY += rows
  _epLineDots = null
  _epLinePass = null
  _epLineExtra = 0
  _epLineX = 0
  return false
}

function epsonPageDotsY()
{
  return (_bmargin / _dpih) * (_epPerCol === 3 ? EP24_DPI_Y : EP8_DPI_Y)
}

function epsonStartBand(cols: number, mode: number)
{
  // The 8-pin shape is assumed until the first band proves otherwise, so a
  // stream that never resolves (a one-band job) still renders as 8-pin.
  const perCol = _epPerCol === 3 ? 3 : 1
  const rows = perCol * 8
  _epLastShape = { cols, rows, perCol }
  _epBand = { cols, rows, perCol, mode, data: new Uint8Array(cols * perCol), got: 0 }
}

// Put one finished bit image on the page. Both shapes have an anisotropic dot
// grid, so they are scaled straight into the page canvas, which keeps the
// printed proportions correct. Epson bit images put bit 7 of each byte at the
// top of the column, so the rows are walked from the high bit down.
function epsonEndBand(band: EpBand)
{
  if (!_ctx || band.cols === 0)
    return
  const { cols, rows, perCol, data } = band
  const pageDotsX = perCol === 3 ? 8 * EP24_DPI_X : 8 * (EP8_DPI_X_BY_MODE[band.mode] ?? EP8_DPI_X_DEFAULT)
  let inked = false
  for (let i = 0; i < data.length && !inked; i++)
    inked = data[i] !== 0
  // Driver v2.0 prints a line in more than one pass, each pass coming back to
  // the left margin with a carriage return. Body text is a 640 column band on
  // the text grid (mode 4, 90 dots/inch) followed by a strike of the same dots
  // one column on, which is what makes it bold. The title line is taller than
  // one eight row band: the driver prints its top half, and then a few passes
  // later its bottom half, both starting at the left margin. The bottom half
  // belongs directly under the top half, so it is printed one band height below
  // the rows already on the page; together they are the complete line. (Printing
  // the two halves over each other would only shred them, and keeping the top
  // half alone eats the bottoms off the glyphs.) The same raster also comes back
  // once as a 1066 column band on the double density grid (mode 2, 144
  // dots/inch, so it prints at two thirds of the width): that pass is not the
  // line at its proper size, so it is dropped.
  //
  // A pass that repeats the dots already on the line dot for dot is the bold
  // strike and is printed over them, so the body text still comes out bold. A
  // band with no ink (the one column band the driver uses to shift the head)
  // always moves the head, so that strike still starts where it should.
  let bandY = _epY
  let bandX = _epX
  if (inked && _epLineDots !== null && _epX < 4)
  {
    if (_epLineDots !== pageDotsX)
    {
      // A rendering of the line on another dot grid cannot land on the dots
      // already printed: drop it, and only move the head on, so the follow on
      // pass still starts where it did.
      _epX += cols
      return
    }
    if (!epsonSamePass(_epLinePass, cols, data))
    {
      // A different rendering on the grid already in use: the bottom half of a
      // glyph too tall for one band. It goes directly under the rows printed,
      // one band height below the pass before it, and on the same dot column the
      // line starts at, so the two halves join without a step.
      _epLineExtra += rows
      bandY = _epY + _epLineExtra
      bandX = _epLineX
    }
  }
  prerender()
  const pageDotsY = perCol === 3 ? (_bmargin / _dpih) * EP24_DPI_Y : (_bmargin / _dpih) * EP8_DPI_Y
  const sx = _canvas.width / pageDotsX
  const sy = _canvas.height / pageDotsY
  _ctx.save()
  // Never inherit the half-transparent alpha the text path leaves behind:
  // bit images are solid black.
  _ctx.globalAlpha = 1.0
  _ctx.setTransform(sx, 0, 0, sy, 0, 0)
  _ctx.fillStyle = "#000000"
  for (let r = 0; r < rows; r++) {
    const base = perCol === 3 ? (r >> 3) * cols : 0
    const mask = 1 << (7 - (r & 7))
    let c = 0
    while (c < cols) {
      if ((data[base + c] & mask) === 0) {
        c++
        continue
      }
      const start = c
      while (c < cols && (data[base + c] & mask) !== 0)
        c++
      _ctx.fillRect(bandX + start, bandY + r, c - start, 1)
    }
  }
  _ctx.restore()
  if (inked && _epLineDots === null)
  {
    // The first pass fixes the line's dot grid and dot column, and is the pass
    // every later one is compared against, so the line's own rendering stays the
    // reference.
    _epLineDots = pageDotsX
    _epLinePass = { cols, rows, data }
    _epLineX = _epX
  }
  // The head steps forward by the width of the bit image it just printed.
  _epX += cols
}

// True when a new bit image repeats a printed one dot for dot, which is how this
// driver strikes a bold line a second time.
function epsonSamePass(pass: { cols: number, rows: number, data: Uint8Array } | null, cols: number, data: Uint8Array): boolean
{
  if (!pass || pass.cols !== cols || pass.data.length !== data.length)
    return false
  for (let i = 0; i < data.length; i++)
    if (pass.data[i] !== data[i])
      return false
  return true
}

function epsonExecCommand(): boolean
{
  const p = _epParams
  switch (_epCmd)
  {
    case 0x40:  // ESC @ - initialize
      _epX = 0
      _epLineDots = null
      _epLinePass = null
      _epLineExtra = 0
      _epLineX = 0
      _epLastShape = null
      break
    case 0x32:  // ESC 2 - 1/6 inch line spacing
      _epLineSpacing = _epPerCol === 3 ? 30 : 12
      break
    case 0x33:  // ESC 3 n - line spacing n/216 inch (9-pin) or n/180 inch (24-pin)
      _epLineSpacing = _epPerCol === 3 ? p[0] : Math.round(p[0] / 3)
      break
    case 0x41:  // ESC A n - line spacing n/72 inch
      _epLineSpacing = _epPerCol === 3 ? Math.round(p[0] * 2.5) : p[0]
      break
    case 0x4A:  // ESC J n - feed n/216 inch (9-pin) or n/180 inch (24-pin)
      epsonAdvanceY(_epPerCol === 3 ? p[0] : Math.round(p[0] / 3))
      break
    case 0x2A:  // ESC * m n1 n2 - bit image
      epsonStartBand(p[1] + p[2] * 256, p[0])
      break
    case 0x49:  // ESC I - start of a downloaded character set; skip the payload
    case 0x26:  // ESC & - define user-defined characters
      _epIgnoreUntil = 0x04
      break
    default:
      break
  }
  _epNeed = 0
  _epParams = []
  return false
}

function epsonFeedByte(b: number): boolean
{
  if (_epIgnoreUntil)
  {
    if (b === _epIgnoreUntil)
      _epIgnoreUntil = 0
    return false
  }
  if (_epWaitingCmd)
  {
    _epWaitingCmd = false
    _epCmd = b
    _epParams = []
    _epNeed = 1
    // Commands with a different byte count after the ESC code:
    const counts: { [code: number]: number } = { 0x33: 1, 0x41: 1, 0x4a: 1, 0x2a: 3, 0x24: 2, 0x00: 0 }
    if (counts[b] === undefined)
      _epNeed = 0
    else
      _epNeed = counts[b]
    if (_epNeed === 0)
      return epsonExecCommand()
    return false
  }
  if (_epNeed > 0)
  {
    _epParams.push(b)
    _epNeed--
    if (_epNeed === 0)
      return epsonExecCommand()
    return false
  }
  if (_epBand)
    return epsonBandByte(b)
  // A bare header is the three bytes that follow a band without a break: any
  // control byte in the middle means the stream is not sending one, so the
  // partial header is dropped. Otherwise alternating carriage return and feed
  // traffic like "0d 01 0d 01" can line up into a plausible but bogus header
  // and paint its bytes onto the page as a bit image.
  if (_epBareHeader && (b === 0x1B || b === 0x0D || b === 0x0A || b === 0x0C || b === 0x07 || b === 0x08 || b === 0x09))
    _epBareHeader = null
  if (_epFinishedBand)
  {
    // First band of the stream: only the byte after it tells the 8-pin and
    // 24-pin shapes apart.
    const band = _epFinishedBand
    _epFinishedBand = null
    if (b === 0x1B || b === 0x0D || b === 0x0A || b === 0x0C || b === 0x07 || b === 0x08)
    {
      _epPerCol = 1
      epsonEndBand(band)
    }
    else
    {
      // The band was the first third of a 24-pin band; keep collecting.
      _epPerCol = 3
      const data = new Uint8Array(band.cols * 3)
      data.set(band.data)
      _epBand = { cols: band.cols, rows: 24, perCol: 3, mode: band.mode, data, got: band.cols }
      return epsonBandByte(b)
    }
  }
  switch (b)
  {
    case 0x1B:
      _epWaitingCmd = true
      return false
    case 0x0D:
      _epX = 0
      return false
    case 0x0A:
      return epsonAdvanceY(epsonLineRows())
    case 0x0C:
      formFeed()
      _epX = 0
      _epY = 0
      _epLineDots = null
      _epLinePass = null
      _epLineExtra = 0
      _epLineX = 0
      _epLastShape = null
      _epBareHeader = null
      return true
    case 0x09:
      _epX += 8
      return false
    case 0x08:
      _epX = Math.max(0, _epX - 1)
      return false
    case 0x07:
      return false
    default:
      break
  }
  // A finished band is always followed by commands, never by raster data: the
  // next band is announced either with "ESC * m n1 n2" or - the way the older
  // GS/OS driver sends long runs of graphics - by the same three byte header
  // with the ESC * left out. Reading it by position is the only way to keep
  // such a stream in sync, otherwise its 640 dot bands are swallowed as text.
  if (!_epLastShape)
    return false
  if (!_epBareHeader)
  {
    if (b > 6)
      return false
    _epBareHeader = [b]
    return false
  }
  _epBareHeader.push(b)
  if (_epBareHeader.length < 3)
    return false
  const [m, n1, n2] = _epBareHeader
  _epBareHeader = null
  const cols = n1 + n2 * 256
  if (m > 6 || cols === 0 || cols > 4 * EP8_PAGE_DOTS_X)
    return false
  epsonStartBand(cols, m)
  return false
}

function epsonBandByte(b: number): boolean
{
  const band = _epBand
  if (!band)
    return false
  band.data[band.got++] = b
  if (band.got < band.data.length)
    return false
  _epBand = null
  if (_epPerCol === 0)
  {
    // Hold the first band until the next byte reveals the shape.
    _epFinishedBand = band
    return false
  }
  epsonEndBand(band)
  return true
}

function epsonWrite(data: Uint8Array): boolean
{
  let isOutput = false
  for (let i = 0; i < data.length; i++)
    isOutput = epsonFeedByte(data[i]) || isOutput
  return isOutput
}

/*
 * Character and DPI conversions 
 *
 * 72DPI is 72CPL
 * 72DPI*8I   = 576DPL
 * 72CPL/8I   = 9CPI
 * 72DPI/9CPI = 8DPC
*/

function getCPI()
{
  // all dpi to cpi conversions are based on 8 inch page width
  switch (_dpi)
  {
    case 144:
      return 10
    case 160:
      return 8
    default:
      return _dpi/8
  }
}

function getCPL()
{
  // all dpi to cpi conversions are based on 8 inch page width
  return getCPI()*8
}

function getDPC()
{
  return _dpi / getCPI()
}

function setinitialtabstops()
{
  // need to determine if there ARE initial tabstops.
  cleartabs()
}

function tab()
{
  const opx = _px
  // find next tabstop from current position
  for(let i=0;i<_tabstops.length;i++)
  {
    if (_tabstops[i] > _px)
    {
      _px = _tabstops[i]
      break
    }
  }
  // if no next tab is found, do nothing
  dbg("tab: " + opx + " to " + _px )
}

function cleartabs()
{
  for(let i=0;i<_tabstops.length;i++)
    _tabstops[i] = 0
}

function settabstop(col:number)
{
  let zero = -1
  const dotpos = _lmargin + col*getDPC() 
  for(let i=0;i<_tabstops.length;i++)
  {
    // check if already there
    if (_tabstops[i] === dotpos)
    {
      dbg("Ignoring +tabstop that already exists: " + col + " (" + dotpos + ")")
      return
    }
    else if (_tabstops[i] === 0)
      zero = i
  }
  if (zero === -1)
  {
    dbg("No free slots for +tabstop: " + col + " (" + dotpos + ")")
    return
  }

  _tabstops[zero] = dotpos

  dbg("+tabstop: " + col + " (" + dotpos + ")")

  // re-sort array
  _tabstops.sort(function(a, b){return a - b})
}

function cleartabstop(col:number)
{
  const dotpos = _lmargin + col*getDPC() 
  let i=0
  for(;i<_tabstops.length;i++)
  {
    if (_tabstops[i] === dotpos)
    {
      _tabstops[i] = 0
      break
    }
  }
  if (i === _tabstops.length)
  {
    dbg("-tabstop not found: " + col + " (" + dotpos + ")")
    return
  }

  dbg("-tabstop: " + col + " (" + dotpos + ")")

  // re-sort array
  _tabstops.sort(function(a, b){return a - b})
}

function setleftmargin(column:number)
{
  _lmargin = column / getCPL()
  dbg("lmargin: " + _lmargin)
}

function setpagelength(length: number)
{
  // ESC H n sets the page length in 1/144 inch units (dots), e.g. 1584 for an
  // 11 inch page. _bmargin is kept in dots, so use the value as-is.
  _bmargin = length
  dbg("pagelength: " + _bmargin)
}

function setunidirectional(tf: boolean)
{
  dbg("unidirectional("+tf+") ignored")
}

function setswitches( a: number, b: number, sc: string )
{
  dbg("setswitches("+a+","+b+","+sc+")")
  // Z = "open" = 0
  if( sc === "Z" )
  {
    _swa &= ~a
    _swb &= ~b
  }
  // D = "closed" = 1
  else
  {
    _swa |= a
    _swb |= b
  }

  _autoLFonCR = (_swa & 0x80) ? true : false
  _autoLFonFull = (_swa & 0x20) ? true : false
  _language = _swa & 0x07
  _softSelect = (_swa & 0x10) ? true : false
  _perfSkip = (_swb & 0x04) ? true : false
  _ignoreBit8 = (_swb & 0x20) ? 0x7f : 0xff
  _slashZero = (_swb & 0x01) ? true : false

  if (_softSelect)
    dbg("softSelect not supported")
  if (_perfSkip)
    dbg("perfSkip not supported when emulating sheet feeder")
  if (_autoLFonFull)
    dbg("autoLFonFull not supported")

  dbg("language: " + _language)
}

function resizeCanvas(width: number, height:number)
{
  const scaledWidth = width * _scaleFactor + 1
  const scaledHeight = height * _scaleFactor + 1
  if (_canvas.width !== scaledWidth || _canvas.height !== scaledHeight)
  {
    if (_renders)
      formFeed()

    // context is reset on resize
    _ctx.save()

    _canvas.width = scaledWidth
    _canvas.height = scaledHeight

    _ctx.fillStyle = "#FFFFFF"
    const tmpAlpha = _ctx.globalAlpha
    _ctx.globalAlpha = 1.0
    _ctx.fillRect(0, 0, _canvas.width, _canvas.height)
    _ctx.globalAlpha = tmpAlpha
    _ctx.imageSmoothingEnabled = false
    _rmargin = width - _lrm
    _bmargin = height - _tbm

    _ctx.restore()
  }
}

const CHCODE = 
{
  ESC: "\x1B",
  cAt: "\x00",
  cA:  "\x01",
  cD:  "\x04", // end char download
  cG:  "\x07",	// bell
  cH:  "\x08",	// backspace
  cI:  "\x09",	// tab
  cJ:  "\x0A",	// linefeed
  cL:  "\x0C",  // TOF feed
  cM:  "\x0D",	// CR
  cN:  "\x0E",  // start double width
  cO:  "\x0F",  // end double width
  cQ:  "\x11",  // select printer
  cS:  "\x13",  // deselect printer
  cX:  "\x18",
  c_:  "\x1F",  // multi-linefeed
}

const DPI = 
{
  F9CPI:   "n",
  F10CPI:  "N",
  F12CPI:  "E",
  F13CPI:  "e",
  F15CPI:  "q",
  F17CPI:  "Q",
  F10CPIP: "p",
  F12CPIP: "P",
}

function setprintquality(q:number)
{
  // correspondance, draft, nlq
  switch(q)
  {
    case 0: //correspondence
      dbg("printquality: correspondence font")
      _font = CspFont
      _propFont = CspPropFont
      break
    case 1: //draft
      dbg("printquality: draft font")
      _font = DraftFont
      _propFont = CspPropFont
      break
    case 2: //NLQ
      dbg("printquality: NLQ font")
      _font = NLQFont
      _propFont = NLQPropFont
      break
    default:
      log("Unhandled font code: " + q)
      break
  }
  setfontscale(q)
  //checkforcecsp does a setxscale
  checkforcecsp()
}

function setfontscale(q:number)
{
  // correspondance, draft, nlq
  switch(q)
  {
    case 0: //correspondence
      dbg("printquality: correspondence font")
      _fixedScale = CspFont.scale
      _propScale = CspPropFont.scale
      break
    case 1: //draft
      dbg("printquality: draft font")
      _fixedScale = DraftFont.scale
      _propScale = CspPropFont.scale
      break
    case 2: //NLQ
      dbg("printquality: NLQ font")
      _fixedScale = NLQFont.scale
      _propScale = NLQPropFont.scale
      break
    default:
      log("Unhandled font code: " + q)
      break
  }
}

function mapmousetext(onoff:boolean)
{
  dbg("mapmousetext: " + onoff)
  _mapmousetext = onoff
}

function setpropspacing(m:number)
{
  // m = dots 0..9
  dbg("setpropspacing: " + m)
  _propSpacing = m
}

function underline(onoff:boolean)
{
  dbg("underline: " + onoff)
  _underline = onoff
}

function checkforcecsp()
{
  if (_halfHeight || _superscript || _subscript)
    _forceCspFont = true
  else if ((_font === DraftFont) && (_bold || _doubleWidth || _usePropFont))
    _forceCspFont = true
  else
    _forceCspFont = false

  if (_forceCspFont)
  {
    dbg("force csp font")
    _fixedScale = CspFont.scale
  }
  else
  {
    _fixedScale = _font.scale
  }
  setxscale(SCALE.FONTS)
}

function bold(onoff:boolean)
{
  dbg("bold: " + onoff)
  _bold = onoff
  checkforcecsp()
}

function doubleWidth(onoff:boolean)
{
  dbg("doubleWidth: " + onoff)
  _doubleWidth = onoff
  checkforcecsp()
}

function halfheight(onoff:boolean)
{
  dbg("halfheight: " + onoff)
  _halfHeight = onoff
  checkforcecsp()
}

function superscript(onoff:boolean)
{
  dbg("superscript: " + onoff)
  _superscript = onoff
  checkforcecsp()
}

function subscript(onoff:boolean)
{
  dbg("subscript: " + onoff)
  _subscript = onoff
  checkforcecsp()
}

function setdpi(f:string)
{
  switch(f)
  {
    case DPI.F9CPI:
      usepropfont(false)
      _dpi = 72
      break
    case DPI.F10CPI:
      usepropfont(false)
      _dpi = 80
      break
    case DPI.F12CPI:
      usepropfont(false)
      _dpi = 96
      break
    case DPI.F13CPI:
      usepropfont(false)
      _dpi = 107
      break
    case DPI.F15CPI:
      usepropfont(false)
      _dpi = 120
      break
    case DPI.F17CPI:
      usepropfont(false)
      _dpi = 136
      break
    case DPI.F10CPIP:
      usepropfont(true)
      _dpi = 144
      break
    case DPI.F12CPIP:
      usepropfont(true)
      _dpi = 160
      break

    default:
      log("Unhandled DPI code: " + f)
      return
  }

  dbg("setdpi: " + _dpi + " (" + f + ") -> virtual " + _canvas.width + "x" + _canvas.height )

  setxscale(SCALE.FONTS)
}

function setxscale(which:number)
{
  // compute new scale
  let scale = _paperDPI/_dpi
  
  if (which === SCALE.FONTS)
    scale *= (_usePropFont ? _propScale : _fixedScale)

  // apply resolution scale factor
  scale *= _scaleFactor

  const rescale = _ctx.getTransform().a / scale

  _px *= rescale

  // I think this is right
  if (which === SCALE.FONTS)
    scaletabs(rescale) 

  // recompute margins
  _lmargin = _lrm / scale
  _rmargin = (_canvas.width - _lrm) / scale

  dbg("lmargin: " + _lmargin + " _rmargin: " + _rmargin)

  const v = 1.0 * _scaleFactor
  _ctx.setTransform(scale,0,0,
                    v,    0,0)
}

function scaletabs(scale: number)
{
  for(let i=0;i<_tabstops.length;i++)
  {
    _tabstops[i] *= scale
  }
}

function incx( n:number ) 
{
  //dbg("incx: " + n)
  _px += n
  if (_px < _lmargin)
  {
    _px = _lmargin
  }
  else if( _px > _rmargin )
  {
    //dbg("_px: _rmargin: " + _px);
    _px = _rmargin
  }
  //dbg("_px: " + _px);
}

function incy( n:number )
{
  //dbg("incy: " + n)
  _py += n
  if (_py < _tmargin)
  {
    _py = _tmargin
  }
  else if( _py >= _bmargin )
  {
    // new page
    formFeed()
  }
  dbg("_py: " + _py)
}

function cr()
{
  dbg("(cr)")
  _px = _lm
  if (_autoLFonCR && !_autoCRonLF)
    linefeed()
}

function formFeed()
{
  prerender()

  dbg("(formFeed)")
  if(_autoCRonLF && !_autoLFonCR)
    cr() 

  // save this page
  _pages.push(_canvas.toDataURL("image/png"))

  // defer the clear
  _renders = 0

  // reset x,y
  _px = _lm
  _py = _tof
}

function prerender()
{
  if( _renders === 0 )
  {
    clearcanvas()
  }

  _renders++
}

function clearcanvas()
{
  // clear the canvas
  _ctx.save()
  _ctx.setTransform(1,0,0,
                    1,0,0)
  _ctx.fillStyle = "#FFFFFF"
  const tmpAlpha = _ctx.globalAlpha
  _ctx.globalAlpha = 1.0
  _ctx.fillRect(0, 0, _canvas.width, _canvas.height)
  _ctx.globalAlpha = tmpAlpha
  _ctx.restore()
}

function linefeed(n = 1)
{
  dbg("(lf)(" + n + ")")
  if (_autoCRonLF && !_autoLFonCR)
    cr()

  // new line feed spacing is applied after current line?
  // unclear from manual.  results seem to be it is applied
  // immediately.
  if (_nlfSpacing)
  {
    //incy(_lfSpacing);
    _lfSpacing = _nlfSpacing
    _nlfSpacing = 0
    //n--;
  }

  incy(_lfSpacing*n)
}

function bell()
{
  dbg("bell")
}

function bs()
{
  incx(-_font.width)
}

function autocr(onoff:boolean)
{
  _autoCRonLF = onoff
}

function dbgchar(ascii:number)
{
  if (!_dbg)
    return
    
  let font = " F "
  if (_useCustomFont)
    font = " C "
  else if (_forceCspFont)
    font = " FC "
  else if (_usePropFont)
    font = " P "

  const out = ("char: ").concat("'", String.fromCharCode(ascii), "' ", ascii.toString(16), font, " pos: ", _px.toString(), " ", _py.toString())
  dbg(out)
}

function output(ch: string)
{
  prerender()

  const ascii = ch.charCodeAt(0) & 0x7f
  dbgchar(ascii)

  if (ascii >= 0x20)
    drawChar(ascii)
  else
    dbg("C: " + ascii.toString(16))
}

// reset defaults
function reset()
{
  epsonReset()
  _bmargin = getPreferencePageLength() * _dpih
  resizeCanvas(_paperDPI * 8, _bmargin)

  _lfSpacing = 24
  _lmargin = 0
  _tmargin = 0
  _tof = _tmargin
  _px = _lmargin
  _py = _tmargin
  command = []
  customdata = []
  _gfxHeld = []
  _gfxTail = []
  resetProbe()

  _slashZero = false
  _mapmousetext = false
  _bold = false
  _subscript = false
  _superscript = false
  _halfHeight = false
  _underline = false
  _doubleWidth = false
  _rawoutput = false
  _forceCspFont = false
  _cspFont = CspFont
  _font = DraftFont
  _propFont = CspPropFont
  _usePropFont = false
  _useCustomFont = false
  _mapHighAscii = false
  _propSpacing = 0
  _customFont = CustomFont
  _customGlyphWidth = 0

  setprintquality(0)
  setdpi(DPI.F12CPI)

  // black
  setcolor("0")
  setswitches( 0xff, 0xff, "Z" )
  // defaults
  setswitches( 0x50, 0x24, "D" )

  setinitialtabstops()
}

function setcolor(c:string)
{
  dbg("setcolor: " + c )
  const penColors = [
    "#000000",
    "#FFFF00",
    "#DD0000",
    "#0000CC",
    "#FF6600",
    "#009900",
    "#990099"
  ]

  const cnum = parseInt(c)
  if (cnum < 0 || cnum > 6) {
    log("invalid color: " + c )
    return
  }
  _ctx.fillStyle = penColors[cnum]
  _ctx.strokeStyle = _ctx.fillStyle
  _ctx.globalCompositeOperation = "source-over"
}

const drawDot = (x:number, y:number, vdpi = 2) =>
{
  _ctx.beginPath()
  _ctx.arc(x + 1.5, y + 1.5, vdpi === 2 ? 1 : 0.75, 0, Math.PI * 2)
  _ctx.fill()
}

function gfx(ch:number)
{
  // bold and double width work for graphics as well
  const boldLoop = _bold ? 2 : 1
  const doubleLoop = _doubleWidth ? 2 : 1

  const fgfx = (ch:number, xoff:number) =>
  {
    // draw vertical dot pattern
    for(let i=0; i<8; i++) {
      if(ch & (1 << i)) {
        drawDot(_px+xoff, _py+2*i)
      }
    }
  }

  _ctx.globalAlpha = 0.5
  for(let i=0;i<doubleLoop;i++)
  {
    let x = i*2
    for(let j=0;j<boldLoop;j++)
    {
      x += (j / boldLoop)
      fgfx(ch,x)
    }
  }
  _ctx.globalAlpha = 1.0

  incx(doubleLoop)
}

export function fontGfx(ch:number)
{
  const boldLoop = _bold ? 2 : 1
  const doubleLoop = _doubleWidth ? 2 : 1
  const vdpi = (_halfHeight || _subscript || _superscript) ? 1 : 2
  let yoff = 0
  let xoff = 0

  if (_halfHeight)
    yoff = 4
  else if (_subscript)
    yoff = 8

  // the font is technically 9 bits high but the font values are only 8 bit
  // if the high bit is set, it is code to shift by two for descenders
  if (!_rawoutput && (ch & 0x80))
    ch <<= 2

  const fgfx = (ch:number) =>
  {
    // draw vertical dot pattern
    for(let i=0; i<8; i++) {
      if(ch & (1 << i)) {
        drawDot(_px + xoff, _py + yoff + vdpi * i, vdpi)
      }
    }
    // ninth wire for descenders and underline
    if( ch & 0x100 || (_underline && (_px % 2) === 0) )
      drawDot(_px + xoff, _py + yoff + vdpi * 8, vdpi)
  }

  for(let i=0;i<doubleLoop;i++)
  {
    xoff = i * 2
    for(let j = 0; j < boldLoop; j++)
    {
      xoff += (j / boldLoop)
      fgfx(ch)
    }
  }

  incx(doubleLoop)
}

export function fontGfx16(chh:number, chl:number)
{
  const boldLoop = _bold ? 2 : 1
  const doubleLoop = _doubleWidth ? 2 : 1
  let xoff = 0

  // the font is technically 18 bits high but the font values are only 16 bit
  // so like for the 8 bit fonts, if the high bit is set it is code to shift 
  // by two for descenders
  if (!_rawoutput)
  {
    if (chh & 0x80)
      chh <<= 2
    if (chl & 0x80)
      chl <<= 2
  }

  const fgfx = (chh:number, chl:number) =>
  {
    // draw vertical dot pattern
    for(let i=0; i<8; i++) {
      if(chh & (1 << i)) {
        drawDot(_px + xoff, _py + i * 2)
      }
      if(chl & (1 << i)) {
        drawDot(_px + xoff, _py + i * 2 + 1)
      }
    }
    // ninth wire for descenders and underline
    if( chh & 0x100 || (_underline && (_px % 2) === 0) )
      drawDot(_px + xoff, _py + 16, 2)
    if( chl & 0x100 || (_underline && (_px % 2) === 0) )
      drawDot(_px + xoff, _py + 17, 2)
  }

  for(let i=0;i<doubleLoop;i++)
  {
    xoff = i * 2
    for(let j=0;j<boldLoop;j++)
    {
      xoff += (j / boldLoop)
      fgfx(chh, chl)
    }
  }

  incx(doubleLoop)
}

const state = 
{
  OUTER: 0,
  CMD: 1,
  PRINTQUALITY: 2,
  LOADCUSTOM: 3,
  SETPROPSPACING: 4,
  FEEDLINES: 5,
  CRLF: 6,
  COLOR: 7,
  CRINSERT: 8,
  EZ0: 9,
  EZ1: 10,
  ED0: 11,
  ED1: 12,
  GFXN: 13,
  GFX8N: 14,
  GFX: 15,
  GFXRN: 16,
  GFXR: 17,
  HPOS: 18,
  VPOS: 19,
  RCHARN: 20,
  RCHAR: 21,
  LMARGIN: 22,
  PLENGTH: 23,
  CHEIGHT: 24,
  TABSTOP: 25,
  SETTABS: 26,
  CLEARTABS: 27,

  cur: 0,
}

const handleOuterCommand = (ch: string) => {
  let isOutput = false
  switch(ch)
  {
    case CHCODE.ESC:
      state.cur = state.CMD
      break
    case CHCODE.c_:
      state.cur = state.FEEDLINES
      dbg("c_")
      break
    case CHCODE.cH:
      dbg("cH")
      bs()
      break
    case CHCODE.cI:
      tab() 
      break
    case CHCODE.cJ:
      linefeed(1)
      isOutput = true
      break
    case CHCODE.cL:
      formFeed()
      isOutput = true
      break
    case CHCODE.cM:
      cr()
      isOutput = true
      break
    case CHCODE.cN:
      doubleWidth(true)
      break
    case CHCODE.cO:
      doubleWidth(false)
      break
    case CHCODE.cX: // erase current line from buffer.
      dbg("cX")
      break
    case CHCODE.cG:
      bell()
      break
    default:
      output(ch)
      break
  }
  return isOutput
}


const handleCommand = (ch: string) => {
  const isOutput = false
  let newState = state.OUTER
  switch(ch)
  {
    case "\x1B":  // ESC
      command = []
      newState = state.TABSTOP
      break

    case "0":  // clear all tabs
      cleartabs()
      break

    case "(":
      command = []
      newState = state.SETTABS
      // clears all tabs to start
      cleartabs()
      break

    case ")":
      command = []
      newState = state.CLEARTABS
      break

    case "'":
      usecustomfont(true)
      break
      usecustomfont(true)
      break

    case "*":
      usecustomfonthi(true)
      break

    case "-":
      setcustomfontwidth(8)
      break

    case "+":
      setcustomfontwidth(16)
      break

    case "$":
      mapmousetext(false)
      usecustomfonthi(false)
      break

    case "G":
    case "S":
      command = []
      newState = state.GFXN
      break

    case "g":
      command = []
      newState = state.GFX8N
      break

    case "V":
      command = []
      newState = state.GFXRN
      break

    case "F":
      command = []
      newState = state.HPOS
      break

    case "H":
      command = []
      newState = state.PLENGTH
      break

    case "L":
      command = []
      newState = state.LMARGIN
      break

    case "Z":
      newState = state.EZ0
      break

    case "D":
      command = []
      newState = state.ED0
      break

    case "c":
      reset()
      break

    case "K":
      newState = state.COLOR
      break

    case "R":
      command = []
      newState = state.RCHAR
      break

    case "T":
      command = []
      newState = state.CHEIGHT
      break

    case "A": // 6 lines per inch
      _nlfSpacing = 24
      dbg("nlfSpacing: " + _nlfSpacing)
      break
    case "B": // 8 lines per inch
      _nlfSpacing = 18
      dbg("nlfSpacing: " + _nlfSpacing)
      break

    case "f": // forward linefeed
      _lfSpacing = Math.abs(_lfSpacing)
      dbg("fw lf")
      break

    case "r": // reverse linefeed
      _lfSpacing = -Math.abs(_lfSpacing)
      dbg("rev lf")
      break

    case "O":  // paper out sensor off
    case "o": // paper out sensor on
      break

    case ">":  // set unidirectional print
      setunidirectional(true)
      break

    case "<":  // set bidirectional print
      setunidirectional(false)
      break

    case "!":
      bold(true)
      break
    case "\"":
      bold(false)
      break

    case "X":
      underline(true)
      break
    case "Y":
      underline(false)
      break

    case "w":
      halfheight(true)
      break
    case "W":
      halfheight(false)
      break

    case "x":
      superscript(true)
      break
    case "y":
      subscript(true)
      break
    case "z":
      subscript(false)
      superscript(false)
      break

    case "1":  // insert N dots (1-6) for proportional
    case "2":
    case "3":
    case "4":
    case "5":
    case "6":
      if (_usePropFont)
        incx(ch.charCodeAt(0)-48) // 49 = 1
      break

    case "s":
      newState = state.SETPROPSPACING
      break

    case "I":
      dbg("begin load custom font")
      newState = state.LOADCUSTOM
      customdata = []
      break

    case "l":
      newState = state.CRLF
      break

    case "v":
      _tof = _py
      break

    case "&":
      mapmousetext(true)
      break

    case "a":
      newState = state.PRINTQUALITY
      break
    case "m":
      setprintquality(0)
      break
    case "M":
      setprintquality(1)
      break

    case "?":
      // The ImageWriter II answers this identity query with its ID string. The
      // worker's SCC model already queues that reply the moment the ESC '?' goes
      // out (memory.ts answerPrinterIdentityQuery), so the UI must not answer it
      // again: a second copy stays in the Rx queue and the driver reads it later
      // as stale status/data, which is what crashed PaintWorks' print driver.
      break

    case "n":
    case "N":
    case "E":
    case "p":
    case "P":
    case "e":
    case "q":
    case "Q":
      setdpi(ch)
      break

    default:
      // While the stream's protocol is still being detected, the bytes are fed
      // through this parser first and then replayed once the protocol is known;
      // logging those speculative unknown codes is just noise in the console.
      if (_epKnownProtocol) log("Unknown ESC code: " + ch)
      break
  }
  state.cur = newState
  return isOutput
}


// GS/OS' print stack sends this capability/identity probe before the printer
// driver's own data, once at the start of a document:
//
//     \tCD\tT\tFD\tMD\tLD\tBE\tZ   ESC ?   \tR\r
//
// (The ESC '?' part is answered by the worker's SCC model, not here.) A real
// ImageWriter II treats the TAB-prefixed strings as control data, so they must
// be consumed rather than printed as text. Anything that stops matching the
// probe is replayed through the normal parser, so a text stream whose first
// byte happens to be a TAB is unaffected.
const PRINTMANAGER_PROBE = new Uint8Array([
  0x09, 0x43, 0x44, 0x09, 0x54, 0x09, 0x46, 0x44, 0x09, 0x4D, 0x44, 0x09,
  0x4C, 0x44, 0x09, 0x42, 0x45, 0x09, 0x5A, 0x1B, 0x3F, 0x09, 0x52, 0x0D,
])
let _probeIndex = -1
let _probeBytes: number[] = []
// Length of the bare "\tCD\tT\tFD\tMD\tLD\tBE\tZ" prefix that every copy of the
// probe starts with.  A copy that stops matching after this many bytes is a
// complete bare probe and is swallowed rather than printed.
const PROBE_BARE_LEN = 19

function resetProbe()
{
  _probeIndex = -1
  _probeBytes = []
}

// Total number of bytes (including the ESC and the command letter) that each
// ImageWriter command the driver can send in the middle of a graphics run takes
// in this decoder.  A graphics byte that happens to be 0x1b followed by bytes
// that spell out one of these commands is data, not a truncated run, so the
// escape has to be followed by a complete parameter field before it is honored.
const GFX_CMD_LEN: { [ch: string]: number } = {
  G: 6, S: 6, g: 5, V: 7, F: 6, H: 6, L: 5, T: 4, K: 3, a: 3, c: 3, R: 6, Z: 4, D: 4,
}
const isGfxDigitOrSpace = (c: number) => c === 0x20 || (c >= 0x30 && c <= 0x39)
const isGfxDigit = (c: number) => c >= 0x30 && c <= 0x39

// Classify the bytes held after a possible ESC inside a graphics run:
// "hold"    - still a valid command prefix, wait for more bytes
// "command" - the held bytes are a complete command, so the run was truncated
// "data"    - they are graphics data after all
const gfxEscapeVerdict = (held: number[]): "hold" | "command" | "data" => {
  if (held.length < 2)
    return "hold"
  const ch = String.fromCharCode(held[1])
  const len = GFX_CMD_LEN[ch]
  if (len === undefined)
    return "data"
  let validator: (c: number) => boolean
  switch (ch) {
    case "K": case "a": case "c": case "Z": case "D":
      validator = () => true
      break
    case "g": case "R":
      validator = isGfxDigit
      break
    default:
      validator = isGfxDigitOrSpace
      break
  }
  // The last byte of ESC V is the fill byte, not a parameter character.
  const paramEnd = ch === "V" ? len - 1 : len
  for (let i = 2; i < paramEnd && i < held.length; i++)
    if (!validator(held[i]))
      return "data"
  return held.length < len ? "hold" : "command"
}

// Draw one column of a graphics run.
const plotGfxByte = (raw: number): boolean => {
  gfx(raw)
  _gfxTail.push(raw & 0xff)
  if (_gfxTail.length > 4)
    _gfxTail.shift()
  _gfxchars--
  if (_gfxchars === 0)
    endGfxRun()
  return true
}

const endGfxRun = () => {
  state.cur = state.OUTER
  _ignoreBit8 = 0x7f
  setxscale(SCALE.FONTS)
  // Graphics data does not move the head back to the left margin: the print head
  // stays where it is and the next byte continues from there (GS/OS sends bands
  // that start with no ESC F at all and depend on this).  A carriage return here
  // corrupts those bands.
  if (_autoLFonFull)
    linefeed()
}

// The announced run was short: fill in the missing columns by repeating the tail
// of the data that was sent, so the band still occupies the width the driver
// declared for it, then close the run.
const padGfxRun = (): boolean => {
  if (_gfxTail.length === 0)
    _gfxTail.push(0)
  const missing = _gfxchars
  for (let i = 0; i < missing; i++)
    gfx(_gfxTail[i % _gfxTail.length])
  _gfxchars = 0
  endGfxRun()
  return true
}

// Feed one byte to the open graphics run.
const gfxData = (raw: number): boolean => {
  if (_gfxHeld.length > 0)
  {
    _gfxHeld.push(raw)
    const verdict = gfxEscapeVerdict(_gfxHeld)
    if (verdict === "hold")
      return false
    const held = _gfxHeld
    _gfxHeld = []
    if (verdict === "command")
    {
      padGfxRun()
      let isOutput = true
      for (const b of held)
        isOutput = parseCharRaw(b) || isOutput
      return isOutput
    }
    return flushGfxData(held)
  }

  // Inside a graphics run the high bit is data, so only a full ESC starts a
  // command; hold it until the following bytes prove what it is.
  if (raw === 0x1b && _ignoreBit8 === 0xff)
  {
    _gfxHeld = [raw]
    return false
  }

  return plotGfxByte(raw)
}

const flushGfxData = (bytes: number[]): boolean => {
  let isOutput = false
  for (let i = 0; i < bytes.length; i++)
  {
    if (state.cur !== state.GFX)
    {
      // The run ended in the middle of the held bytes; the rest belongs to
      // whatever follows.
      for (; i < bytes.length; i++)
        isOutput = parseCharRaw(bytes[i]) || isOutput
      break
    }
    isOutput = plotGfxByte(bytes[i]) || isOutput
  }
  return isOutput
}

function parseChar(raw:number)
{
  if (_probeIndex >= 0)
  {
    if (raw === PRINTMANAGER_PROBE[_probeIndex])
    {
      _probeBytes.push(raw)
      _probeIndex++
      if (_probeIndex >= PRINTMANAGER_PROBE.length)
        resetProbe()
      return false
    }

    // Not the probe after all: replay what we held back, then this byte.
    // The GS/OS Print Manager sends the TAB-prefixed probe up to three times
    // in a row; the later copies end right after the 19-byte "…Z" prefix and
    // are followed by a real ESC c.  Those copies must be swallowed too, so
    // only replay the bytes past the bare probe prefix.
    const held = _probeBytes
    resetProbe()
    const bare = PROBE_BARE_LEN
    let isOutput = false
    const replay = held.length >= bare ? held.slice(bare) : held
    for (const b of replay)
      isOutput = parseCharRaw(b) || isOutput
    return parseCharRaw(raw) || isOutput
  }

  // The probe is only sent while the printer is still at the page origin.
  if (raw === 0x09 && !_epIsEpson && _px === 0 && _py === 0)
  {
    _probeIndex = 1
    _probeBytes = [raw]
    return false
  }

  return parseCharRaw(raw)
}

function parseCharRaw(raw:number)
{
  const ch = String.fromCharCode(raw & _ignoreBit8)
  let isOutput = false

  switch( state.cur )
  {
    case state.OUTER:
      return handleOuterCommand(ch)

    case state.CMD:
      return handleCommand(ch)

    case state.SETTABS:
      // expect 3 chars at a time, ending with comma or period
      if(command.length === 3)
      {
        const cmd = command[0] + command[1] + command[2]
        settabstop(parseInt(cmd))

        if (ch === ".") // period, ends sequence
          state.cur = state.OUTER
        else if (ch === ",") // comma continues
        {
          command = []
        }
        else
        {
          state.cur = state.OUTER
          dbg("Unknown char in ending +tab sequence: " + ch)
        }
      }
      else
        command.push(ch)

      break

    case state.TABSTOP:
      // expect 3 chars
      command.push(ch)
      if(command.length === 3)
      {
        state.cur = state.OUTER
        const cmd = command[0] + command[1] + command[2]
        settabstop(parseInt(cmd))
      }
      break

    case state.CLEARTABS:
      // expect 3 chars at a time, ending with comma or period
      if(command.length === 3)
      {
        const cmd = command[0] + command[1] + command[2]
        cleartabstop(parseInt(cmd))

        if (ch === ".") // period, ends sequence
          state.cur = state.OUTER
        else if (ch === ",") // comma continues
        {
          command = []
        }
        else
        {
          state.cur = state.OUTER
          dbg("Unknown char in ending -tab sequence: " + ch)
        }
      }
      else
        command.push(ch)

      break

    case state.GFXN:
      // expect 4 chars
      command.push(ch)
      if (command.length === 4)
      {
        setxscale(SCALE.GFX)
        state.cur = state.GFX
        _ignoreBit8 = 0xff
        const cmd = command[0] + command[1] + command[2] + command[3]
        _gfxchars = parseInt(cmd)
        _gfxTail = []
        dbg("cmd: " + cmd + " gfxchars: " + _gfxchars)
        prerender()
      }
      break

    case state.GFX8N:
      // expect 3 chars
      command.push(ch)
      if (command.length === 3)
      {
        setxscale(SCALE.GFX)
        state.cur = state.GFX
        _ignoreBit8 = 0xff
        const cmd = command[0] + command[1] + command[2]
        _gfxchars = parseInt(cmd)*8
        _gfxTail = []
        dbg("gfx8chars: " + _gfxchars)
        prerender()
      }
      break

    case state.GFX:
      return gfxData(raw & _ignoreBit8)

    case state.GFXRN:
      // expect 4 chars
      command.push(ch)
      if(command.length === 4)
      {
        state.cur = state.GFXR
        _ignoreBit8 = 0xff
        const cmd = command[0] + command[1] + command[2] + command[3]
        _gfxchars = parseInt(cmd)
        _gfxTail = []
        dbg("repeatGfx: " + _gfxchars)
        prerender()
      }
      break

    case state.GFXR:
      setxscale(SCALE.GFX)
      while(_gfxchars--)
      {
        gfx(ch.charCodeAt(0))
      }
      _gfxTail = [ch.charCodeAt(0) & 0xff]
      isOutput = true
      state.cur = state.OUTER
      _ignoreBit8 = 0x7f
      setxscale(SCALE.FONTS)
      break

    case state.HPOS:
      // expect 4 chars
      command.push(ch)
      if(command.length === 4)
      {
        setxscale(SCALE.GFX)
        state.cur = state.OUTER
        const cmd = command[0] + command[1] + command[2] + command[3]
        _px = parseInt(cmd)
        dbg("hpos: " + _px)
        setxscale(SCALE.FONTS)
      }
      break

    case state.RCHARN:
      // expect 3 chars
      command.push(ch)
      if(command.length === 3)
      {
        state.cur = state.RCHAR
        const cmd = command[0] + command[1] + command[2]
        _gfxchars = parseInt(cmd)
        dbg("repeatChar: " + _gfxchars)
      }
      break

    case state.RCHAR:
      while(_gfxchars--)
      {
        output(ch)
      }
      state.cur = state.OUTER
      break

    case state.PRINTQUALITY:
      state.cur = state.OUTER
      setprintquality(ch.charCodeAt(0)-48)
      break

    case state.LOADCUSTOM:
      // load custom font until ctrl-d
      customdata.push(ch)
      switch (customdata.length)
      {
        case 1:
          if (customdata[0] === CHCODE.cD)
          {
            state.cur = state.OUTER
            endcustomfontupload()
          }
          else
          {
            dbg("cfont key: " + customdata[0])
          }
          break

        case 2:
          _customGlyphWidth = customfontwidth(customdata[1])
          if (_customGlyphWidth === 0)
          {
            dbg("custom font width error: " + customdata[1])
            customdata = []
            state.cur = state.OUTER
            endcustomfontupload()
          }
          else
          {
            dbg("cfont width: " + _customGlyphWidth)
          }
          break

        default:
          // loading custom data
          _customGlyphWidth--
          if (_customGlyphWidth === 0)
          {
            loadcustomglyph()
            customdata = []
          }
          break
      }
      break

    case state.FEEDLINES: {
      state.cur = state.OUTER
      const count = "0123456789:;<=>?"
      const nl = count.indexOf(ch)
      if (nl > 0) {
        linefeed(nl)
        isOutput = true
      }
      break
    }

    case state.LMARGIN:
      // expect 3 chars
      command.push(ch)
      if(command.length === 3)
      {
        state.cur = state.OUTER
        const cmd = command[0] + command[1] + command[2]
        setleftmargin(parseInt(cmd))
      }
      break

    case state.PLENGTH:
      // expect 4 chars
      command.push(ch)
      if(command.length === 4)
      {
        state.cur = state.OUTER
        const cmd = command[0] + command[1] + command[2] + command[3]
        setpagelength(parseInt(cmd))
      }
      break

    case state.CHEIGHT:
      // expect 2 chars
      command.push(ch)
      if(command.length === 2)
      {
        state.cur = state.OUTER
        const cmd = command[0] + command[1]
        _nlfSpacing = Math.floor(parseInt(cmd))
        dbg("nlfSpacing: " + _nlfSpacing)
      }
      break

    case state.SETPROPSPACING:
      state.cur = state.OUTER
      setpropspacing(ch.charCodeAt(0)-48) // 48 == ascii 0
      break

    case state.CRLF:
      state.cur = state.OUTER
      switch(ch)
      {
        case "1":
          autocr(false)
          break
        case "0":
          autocr(true)
          break
      }
      break

    case state.COLOR:
      state.cur = state.OUTER
      setcolor(ch)
      break

    case state.EZ0:
      state.cur = state.EZ1
      command[0] = ch
      break

    case state.EZ1:
      state.cur = state.OUTER
      setswitches(command[0].charCodeAt(0), ch.charCodeAt(0), "Z")
      break

    case state.ED0:
      state.cur = state.ED1
      command[0] = ch
      break

    case state.ED1:
      state.cur = state.OUTER
      setswitches(command[0].charCodeAt(0), ch.charCodeAt(0), "D")
      break

    default:
      log("invalid state!")
      break
  }
  return isOutput
}

