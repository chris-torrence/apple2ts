// Unit tests for the ImageWriter II parser.  These cover two bugs that were
// found with real GS/OS print captures:
//
//  - the multi-copy "\tCD\tT\tFD…" probe the Print Manager sends before a job
//    was being printed as text at the top of the page, and
//  - a graphics run used to carriage-return when it finished, so the band that
//    follows (GS/OS sends bands that have no ESC F and rely on the head staying
//    where the previous band stopped) landed at the left margin instead of the
//    column it was meant to continue from.

import { ImageWriterII } from "./iwii"

type Dot = { x: number, y: number }
type Rect = { x: number, y: number, w: number, h: number, color: string }

// A minimal recording stand-in for the canvas the driver renders into.  Every
// arc()/fill() pair the driver paints becomes one dot, which is enough to
// assert where data landed on the page.  fillRect() is recorded as well,
// because the ESC/P bit-image path paints whole horizontal runs that way.
const makeCanvas = (dots: Dot[], pages: Dot[][], rects: Rect[]) => {
  let pending: Dot | null = null
  let tf = { a: 1, d: 1, e: 0, f: 0 }
  const saved: typeof tf[] = []
  const ctx: any = {
    fillStyle: "#000000",
    strokeStyle: "#000000",
    globalAlpha: 1.0,
    globalCompositeOperation: "source-over",
    imageSmoothingEnabled: false,
    // setxscale() reads the horizontal scale back out of the transform.
    _a: 1,
    getTransform() { return { a: this._a } },
    setTransform(a: number, _b: number, _c: number, d: number, e: number, f: number) {
      this._a = a
      tf = { a, d, e, f }
    },
    save() { saved.push({ ...tf }) }, restore() { tf = saved.pop() ?? { a: 1, d: 1, e: 0, f: 0 } },
    fillRect(x: number, y: number, w: number, h: number) {
      const rx = tf.a * x + tf.e, ry = tf.d * y + tf.f
      const rw = tf.a * w, rh = tf.d * h
      // A white fill wipes the ink it covers, which is how clearing the page
      // works.
      if (this.fillStyle === "#FFFFFF") {
        for (let i = rects.length - 1; i >= 0; i--) {
          const r = rects[i]
          if (r.x >= rx && r.x < rx + rw && r.y >= ry && r.y < ry + rh)
            rects.splice(i, 1)
        }
      }
      rects.push({ x: rx, y: ry, w: rw, h: rh, color: this.fillStyle })
    },
    clearRect() { },
    beginPath() { },
    arc(x: number, y: number) { pending = { x, y } },
    fill() { if (pending) dots.push(pending) },
    scale() { }, translate() { }, moveTo() { }, lineTo() { }, stroke() { },
    drawImage() { },
    createImageData() { return { data: new Uint8Array(4), width: 1, height: 1 } },
    putImageData() { },
    getImageData() { return { data: new Uint8Array(4), width: 1, height: 1 } },
    measureText() { return { width: 0 } },
    fillText() { }, strokeText() { },
  }
  const canvas: any = {
    width: 5761,
    height: 6337,
    style: {},
    getContext: () => ctx,
    toDataURL: () => {
      pages.push(dots.slice())
      return ""
    },
  }
  return canvas
}

const bytes = (s: string) => new Uint8Array(s.split("").map((c) => c.charCodeAt(0)))

const setup = () => {
  const dots: Dot[] = []
  const pages: Dot[][] = []
  const rects: Rect[] = []
  ImageWriterII.startup(makeCanvas(dots, pages, rects))
  ImageWriterII.reset()
  return { dots, pages, rects }
}

const write = (data: Uint8Array) => { ImageWriterII.write(data) }

// Dot centres are recorded one half-unit inside the dot, so recover the column
// the driver meant from the recorded centre.
const column = (d: Dot) => Math.round(d.x - 1.5)

// Ink only: the page-clearing and canvas-resize fillRects are white and huge.
const inkRects = (rects: Rect[]) => rects.filter((r) => r.color === "#000000")

describe("ImageWriter II graphics parsing", () => {
  test("ESC G paints at the ESC F column with bit 0 at the top", () => {
    const { dots } = setup()
    write(bytes("\x1bT16"))
    write(bytes("\x1bF  10"))
    write(bytes("\x1bG   2"))
    write(new Uint8Array([0xff, 0x01]))

    const columns = dots.map(column)
    expect(new Set(columns)).toEqual(new Set([10, 11]))
    // Bit 0 is the top dot of the column and bit 7 the bottom one, so a full
    // byte paints eight dots spanning seven dot pitches.
    const topDots = dots.filter((d) => column(d) === 10)
    expect(topDots).toHaveLength(8)
    expect(topDots[7].y - topDots[0].y).toBe(14)
    expect(dots.filter((d) => column(d) === 11)).toHaveLength(1)
  })

  test("the Print Manager probe prefix is swallowed, not printed", () => {
    const { dots } = setup()
    const probe = bytes("\tCD\tT\tFD\tMD\tLD\tBE\tZ\x1b?\tR\r")
    write(probe)
    write(probe)
    // The last copy stops after the bare prefix and is followed by a real reset.
    write(bytes("\tCD\tT\tFD\tMD\tLD\tBE\tZ\x1bc"))
    expect(dots).toHaveLength(0)

    // A normal graphics band afterwards still works.
    write(bytes("\x1bF  10"))
    write(bytes("\x1bG   1"))
    write(new Uint8Array([0x01]))
    expect(dots.map(column)).toEqual([10])
  })

  test("text after a graphics band is not shoved back to the left margin", () => {
    const { dots } = setup()
    write(bytes("\x1bF  34"))
    write(bytes("\x1bG   1"))
    write(new Uint8Array([0x01]))
    // A text line feed and carriage return are explicit in the stream; a CR
    // must move the head, unlike the end of a graphics run.
    write(bytes("\r\n"))
    write(bytes("A"))
    const minX = Math.min(...dots.map(column))
    // The glyph starts at the left margin (0), so "A" must not be pushed right
    // of the band we just printed.
    expect(minX).toBeLessThanOrEqual(1)
  })
})

// The GS/OS EPSON printer driver sends 8-pin bit images: ESC * m n1 n2, one
// data byte per dot column, bit 7 on top.  Long runs of the band header lose
// their "ESC *" on the way to the printer - only "m n1 n2" arrives - so the
// parser also has to recognize a header that is not introduced by a command.
// These are the cases that rendered as snow when the bands were mistaken for
// text or for 24-pin data.
describe("Epson ESC/P bit images", () => {
  const epsonSetup = () => {
    const s = setup()
    // ESC @ followed by "ESC 3 24" is what makes the stream count as ESC/P.
    write(bytes("\x1b@\x1b3\x18"))
    return s.rects
  }

  test("8-pin band paints one column per byte with bit 7 on top", () => {
    const rects = epsonSetup()
    write(bytes("\x1b*\x04\x01\x00"))       // ESC * 4 1 0: one 8-pin column
    write(new Uint8Array([0x80]))
    write(bytes("\r"))                     // next byte decides the pin count

    const ink = inkRects(rects)
    expect(ink).toHaveLength(1)
    // Mode 4 is the single density grid the driver uses for text: eight page
    // pixels per dot column (8 in at 90 dpi) and eight per dot row (1/9 in tall
    // 8-pin band) on the 5761x6337 page canvas, so the dots are square.
    expect(ink[0].x).toBe(0)
    expect(ink[0].y).toBe(0)
    expect(ink[0].w).toBeCloseTo(8, 1)
    expect(ink[0].h).toBeCloseTo(8, 1)
  })

  test("mode 2 bands are double density, so their dot columns are half as wide", () => {
    const rects = epsonSetup()
    write(bytes("\x1b*\x02\x01\x00"))       // ESC * 2 1 0, the header band mode
    write(new Uint8Array([0x80]))
    write(bytes("\r"))

    const ink = inkRects(rects)
    expect(ink).toHaveLength(1)
    expect(ink[0].w).toBeCloseTo(5, 1)
    expect(ink[0].h).toBeCloseTo(8, 1)
  })

  test("a band header that lost its ESC * still starts a new bit image", () => {
    const rects = epsonSetup()
    write(bytes("\x1b*\x04\x02\x00"))       // ESC * 4 2 0: two 8-pin columns
    write(new Uint8Array([0x01, 0x00]))     // bit 0 is the bottom dot row
    write(bytes("\r"))                     // next byte decides the pin count
    write(bytes("\x04\x02\x00"))            // the copy that follows, bare
    write(new Uint8Array([0x01, 0x00]))

    const ink = inkRects(rects)
    expect(ink).toHaveLength(2)
    // A carriage return only, no line feed: the copy is printed over the first
    // band, so it adds no height to the line.
    expect(ink[0].y).toBeCloseTo(56, 0)
    expect(ink[1].y).toBeCloseTo(56, 0)
    expect(ink.map((r) => r.x)).toEqual([0, 0])
  })

  test("a bare header is dropped when a control byte breaks it up", () => {
    const rects = epsonSetup()
    write(bytes("\x1b*\x04\x02\x00"))
    write(new Uint8Array([0x01, 0x00]))
    write(bytes("\r"))
    // Fine feed traffic after the page is full arrives as "0d 01" pairs.  If a
    // partial header survived the carriage returns, the 01 bytes would line up
    // into a 257 column header and its feed bytes would be painted as a band.
    write(bytes("\r\x01\r\x01\r\x01"))

    expect(inkRects(rects)).toHaveLength(1)
  })

  test("a line feed never steps less than the height of the bands", () => {
    const rects = epsonSetup()
    write(bytes("\x1b3\x0a"))               // ESC 3 10: 3 dot rows, less than a band
    write(bytes("\x1b*\x04\x01\x00"))
    write(new Uint8Array([0x01]))
    write(bytes("\r\n"))
    write(bytes("\x1b*\x04\x01\x00"))
    write(new Uint8Array([0x01]))

    const ink = inkRects(rects)
    expect(ink).toHaveLength(2)
    expect(ink[0].y).toBeCloseTo(56, 0)
    // Eight rows, not the three the command asked for: printing a line into the
    // one before it is never what a text stream means.
    expect(ink[1].y - ink[0].y).toBeCloseTo(64, 0)
  })

  test("a bare first band that keeps streaming is read as 24-pin", () => {
    const rects = epsonSetup()
    write(bytes("\x1b*\x04\x01\x00"))       // ESC * 4 1 0
    write(new Uint8Array([0x80]))           // first band, held back
    write(new Uint8Array([0x80, 0x80]))     // data after it proves 24-pin

    const ink = inkRects(rects)
    // Three bytes per column become three dot rows, one per third of the band.
    expect(ink).toHaveLength(3)
    expect(ink[0].y).toBe(0)
    expect(ink[1].y).toBeGreaterThan(ink[0].y)
    expect(ink[2].y).toBeGreaterThan(ink[1].y)
    expect(ink[2].y - ink[1].y).toBeCloseTo(ink[1].y - ink[0].y, 0)
  })

  // The v2.0 driver's title line is taller than one eight row band, so it comes
  // as two passes: the top half, the same raster again on the double density grid
  // (a shrunken copy that is not the line at its proper size), and then the
  // bottom half. The bottom half is printed directly under the top half, so the
  // two halves make the complete line instead of shredding each other.
  test("the title line's second half is printed under its first half", () => {
    const rects = epsonSetup()
    write(bytes("\x1b*\x04\x02\x00"))       // ESC * 4 2 0: the top half of the title
    write(new Uint8Array([0x80, 0x00]))
    write(bytes("\r"))
    write(bytes("\x1b*\x02\x02\x00"))       // the same raster, double density: dropped
    write(new Uint8Array([0x80, 0x00]))
    write(bytes("\r"))
    write(bytes("\x1b*\x02\x01\x00"))       // one blank column: the strike shift
    write(new Uint8Array([0x00]))
    write(bytes("\x1b*\x04\x02\x00"))       // the bottom half of the title
    write(new Uint8Array([0x00, 0x80]))

    const ink = inkRects(rects)
    expect(ink).toHaveLength(2)
    // The first half stays at the left margin, the bottom half one band lower.
    expect(Math.round(ink[0].x)).toBe(0)
    expect(Math.round(ink[1].x)).toBe(8)
    expect(ink[1].y - ink[0].y).toBeCloseTo(64, 0)
  })

  test("a rendering of the line on another dot grid is dropped", () => {
    const rects = epsonSetup()
    write(bytes("\x1b*\x04\x02\x00"))
    write(new Uint8Array([0x80, 0x00]))
    write(bytes("\r"))
    write(bytes("\x1b*\x02\x02\x00"))       // 144 dots/inch: prints at two thirds
    write(new Uint8Array([0x80, 0x00]))

    const ink = inkRects(rects)
    // The text grid pass is still the only one on the line, at the left margin.
    expect(ink).toHaveLength(1)
    expect(Math.round(ink[0].x)).toBe(0)
    expect(ink[0].w).toBeCloseTo(8, 1)
  })

  test("the blank column band that shifts a bold strike still moves the head", () => {
    const rects = epsonSetup()
    write(bytes("\x1b*\x04\x01\x00"))
    write(new Uint8Array([0x80]))
    write(bytes("\r"))
    write(bytes("\x1b*\x02\x01\x00"))       // one blank column: the bold shift
    write(new Uint8Array([0x00]))
    write(bytes("\x1b*\x04\x01\x00"))       // the second strike, one column on
    write(new Uint8Array([0x80]))

    const ink = inkRects(rects)
    expect(ink.map((r) => Math.round(r.x))).toEqual([0, 8])
    expect(ink[0].y).toBeCloseTo(ink[1].y, 0)
  })

  test("a new line prints at the left margin again", () => {
    const rects = epsonSetup()
    write(bytes("\x1b*\x04\x01\x00"))
    write(new Uint8Array([0x80]))
    write(bytes("\r\n"))
    write(bytes("\x1b*\x04\x01\x00"))
    write(new Uint8Array([0x80]))

    const ink = inkRects(rects)
    expect(ink).toHaveLength(2)
    expect(ink.map((r) => Math.round(r.x))).toEqual([0, 0])
    expect(ink[1].y - ink[0].y).toBeCloseTo(64, 0)
  })

  // The v2.0 driver renders some lines more than once on the same line, and a
  // second rendering that is not the bold strike continues the line: it is the
  // bottom half of a glyph that does not fit in one band, printed under the rows
  // that are already on the page.
  test("a second rendering of the line continues it, one band lower", () => {
    const rects = epsonSetup()
    write(bytes("\x1b*\x04\x02\x00"))
    write(new Uint8Array([0x80, 0x00]))
    write(bytes("\r"))
    write(bytes("\x1b*\x02\x01\x00"))       // one blank column: the bold shift
    write(new Uint8Array([0x00]))
    write(bytes("\x1b*\x04\x02\x00"))       // the other rendering, one column on
    write(new Uint8Array([0x00, 0x80]))

    const ink = inkRects(rects)
    expect(ink).toHaveLength(2)
    expect(Math.round(ink[1].x)).toBe(8)
    expect(ink[1].y - ink[0].y).toBeCloseTo(64, 0)
  })
})
