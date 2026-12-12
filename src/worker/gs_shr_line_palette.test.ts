import { beginShrFrame, captureShrBeamLine, getShrDbg, getShrLinePalettes, iigsRegisters, megaIIAux, memSet24, resetShrBeamFrame } from "./memory"
import { doSetMachineName, doSetSpeedMode, resetCpuSpeedForTesting, setIigsBeamPosForTesting } from "./motherboard"
import { SWITCHES } from "./softswitches"

// DreamGrafix's 3200-colour ("SBC") mode paints 320x200 pictures with a palette
// table that the guest rewrites while the beam is inside the field: the 16-line
// band a line belongs to is loaded into the slot its SCB selects, and the table
// as a whole is rewritten in a descending sweep every 16 lines. The VGC fetches
// a line's palette out of that table as it scans the line (gssquared
// VideoScannerIIgs latches the SCB at hc 6 and the 16 entry words across
// hc 7..14), so the per-line capture has to be the live table at that instant -
// no band snapshotting on top of it. These tests pin that model.
const resetShr = () => {
  megaIIAux.fill(0)
  iigsRegisters[0x29] = 0x80
  iigsRegisters[0x35] = 0
  SWITCHES.NEWVIDEO.isSet = true
  resetShrBeamFrame()
}

// Screen offset $7E00 is the palette table; slot `slot` is 32 bytes of 16 words.
const setSlot = (slot: number, value: number) => {
  for (let b = 0; b < 32; b++) memSet24(0x012000 + 0x7e00 + slot * 32 + b, value)
}
// DreamGrafix's SCB staircase: row r of a band selects slot 15 - (r % 16).
const setScb = (row: number, slot: number) => memSet24(0x012000 + 0x7d00 + row, slot)

// Put the beam on the content line of SHR row `row`: content lines start at
// video line 70 (motherboard.ts), 65 video cycles each.
const beamToRow = (row: number) => setIigsBeamPosForTesting((70 + row) * 65)

const rowPalette = (row: number) => Buffer.from(getShrLinePalettes().subarray(row * 32, (row + 1) * 32))

const staircase = () => {
  for (let row = 0; row < 200; row++) setScb(row, 15 - (row % 16))
}

test("each line takes the palette slot its own SCB selects", () => {
  resetShr()
  staircase()
  for (let slot = 0; slot < 16; slot++) setSlot(slot, 0x10 + slot)

  for (let row = 0; row < 16; row++) {
    beamToRow(row)
    captureShrBeamLine(row)
  }
  beginShrFrame()

  // Rows 0..15 walk the staircase: row 0 selects slot 15, row 15 slot 0.
  for (let row = 0; row < 16; row++) {
    const slot = 15 - row
    expect(rowPalette(row)[0]).toBe(0x10 + slot)
    expect(rowPalette(row)[31]).toBe(0x10 + slot)
  }
})

test("a palette sweep behind the beam is seen from the line it lands on", () => {
  resetShr()
  staircase()
  for (let slot = 0; slot < 16; slot++) setSlot(slot, 0x10 + slot)

  for (let row = 0; row < 8; row++) {
    beamToRow(row)
    captureShrBeamLine(row)
  }

  // The guest loads band 1's 16 slots in a descending sweep while the beam is
  // around row 8. Lines already scanned keep band 0's colours; every line the
  // beam takes after the sweep sees the new table, exactly as on hardware (and
  // in gssquared, whose scanner shares one clock with the CPU).
  beamToRow(8)
  for (let slot = 15; slot >= 0; slot--) setSlot(slot, 0x20 + slot)
  for (let row = 8; row < 32; row++) {
    beamToRow(row)
    captureShrBeamLine(row)
  }
  beginShrFrame()

  expect(rowPalette(7)[0]).toBe(0x10 + 8) // slot 8, captured before the sweep
  expect(rowPalette(8)[0]).toBe(0x20 + 7) // slot 7, sweep already landed
  expect(rowPalette(16)[0]).toBe(0x20 + 15)
  expect(rowPalette(31)[0]).toBe(0x20 + 0)
})

test("a slot rewritten again after its line is captured does not reach that line", () => {
  resetShr()
  staircase()
  for (let slot = 0; slot < 16; slot++) setSlot(slot, 0x10 + slot)

  beamToRow(3)
  captureShrBeamLine(3) // row 3 selects slot 12
  // The guest reloads slot 12 for the next band after row 3 has been scanned.
  setSlot(12, 0x77)
  beamToRow(4)
  captureShrBeamLine(4) // row 4 selects slot 11
  beginShrFrame()

  expect(rowPalette(3)[0]).toBe(0x10 + 12)
  expect(rowPalette(4)[0]).toBe(0x10 + 11)
})

test("the last eight rows are captured during VBL and keep their own palettes", () => {
  resetShr()
  staircase()
  for (let slot = 0; slot < 16; slot++) setSlot(slot, 0x10 + slot)
  for (let row = 0; row < 8; row++) {
    beamToRow(row)
    captureShrBeamLine(row)
  }

  // Rows 192-199 are scanned by the VGC after row 191, while $C02E reads the VBL
  // range; the guest loads them with their own sweep before the field ends.
  for (let slot = 0; slot < 16; slot++) setSlot(slot, 0x40 + slot)
  for (let row = 192; row < 200; row++) captureShrBeamLine(row)
  beginShrFrame()

  // Row 192 selects slot 15 of the last band, row 199 slot 8.
  expect(rowPalette(192)[0]).toBe(0x40 + 15)
  expect(rowPalette(199)[0]).toBe(0x40 + 8)
})

// DreamGrafix reloads the shared table one 32-byte palette per line in a 200-line
// sweep. A refresh that fits that whole sweep can name every line's colours from the
// store capture. A refresh that does not - a 2.8 MHz guest folds 192 of the 200
// stores before the boundary seals the frame, measured - is still mid-sweep there,
// and the capture then folds the sweep a whole band off: each line shows the colours
// of the line sixteen rows above it, the stationary striping reported at 2.8 MHz.
// The seal therefore takes the store capture only when the sweep finished inside the
// refresh, and the beam latch otherwise (the 2.8 MHz dump showed that latch holding
// the correct per-line palette for all 200 lines against a correct 7.1 MHz frame).
const paletteSweep = (row: number) => {
  const slot = 15 - (row % 16)
  for (let b = 0; b < 32; b++) memSet24(0x012000 + 0x7e00 + slot * 32 + b, row & 0xff)
}

test("a sweep the fold cannot finish keeps the beam-latched colours", () => {
  resetShr()
  staircase()
  // The beam latches the table the reset left behind: slot s holds 0x10 + s.
  for (let slot = 0; slot < 16; slot++) setSlot(slot, 0x10 + slot)
  for (let row = 0; row < 200; row++) {
    beamToRow(row)
    captureShrBeamLine(row)
  }
  // The guest rewrites the whole 200-line sweep, one distinct colour per line, but
  // the store fold only completes part of it inside this refresh (this fixture
  // completes 193 of the 200 chunks, the same shape as the 192 measured in the
  // 2.8 MHz dump). The seal must then keep the colours the beam latched for the
  // line it scanned instead of folding that unfinished sweep - at 2.8 MHz the
  // folded version showed every line's colours a whole band off.
  for (let row = 0; row < 200; row++) paletteSweep(row)
  beginShrFrame()

  for (const row of [0, 8, 15, 100, 199]) {
    expect(rowPalette(row)[0]).toBe(0x10 + 15 - (row % 16))
    expect(rowPalette(row)[31]).toBe(0x10 + 15 - (row % 16))
  }
})
test("a refresh the classic scanner drew hands the UI no per-line palettes", () => {
  resetShr()
  // A //e (or a VidHD card on one) never runs the VGC SHR scanner, so the per-line
  // table stays all zeros. Handing that to the UI coloured every picture black.
  iigsRegisters[0x29] = 0
  SWITCHES.NEWVIDEO.isSet = false
  for (let row = 0; row < 200; row++) captureShrBeamLine(row)
  beginShrFrame()
  expect(getShrLinePalettes().length).toBe(0)

  // An SHR refresh does seal a full 32-byte-per-line table.
  resetShr()
  captureShrBeamLine(0)
  beginShrFrame()
  expect(getShrLinePalettes().length).toBe(200 * 32)
})

// Above the reference clock DreamGrafix's band-by-band reload can lose the race
// with the beam: band k+1's table lands while the last row of band k is still
// unscanned, so that row latches the next band's colours (the single wrong line
// at the top of each band). The store capture holds the colours the guest wrote
// for that row's own slot, so the seal folds it back.
const tearFirstBand = (speedMode: number): Uint8Array => {
  // The machine reset that comes with the machine/speed switch clears the SHR
  // registers and the sealed frame, so set those first, seal, and only then put
  // the video state back.
  doSetMachineName("APPLE2GS")
  doSetSpeedMode(speedMode)
  resetShr()
  staircase()
  try {
    beamToRow(0)
    for (let slot = 0; slot < 16; slot++) setSlot(slot, 0x10 + slot) // band 0
    for (let row = 0; row < 15; row++) {
      beamToRow(row)
      captureShrBeamLine(row)
    }
    // Band 1's sweep lands while the beam is on row 15, the last row of band 0.
    beamToRow(15)
    for (let slot = 15; slot >= 0; slot--) setSlot(slot, 0x20 + slot)
    for (let row = 15; row < 32; row++) {
      beamToRow(row)
      captureShrBeamLine(row)
    }
    beginShrFrame()
    return getShrLinePalettes().slice()
  } finally {
    resetCpuSpeedForTesting()
    doSetSpeedMode(0)
    doSetMachineName("APPLE2EE")
  }
}

const sealedAt = (pal: Uint8Array, row: number) => pal[row * 32]

test("above 2.8 MHz a torn band is sealed from the store capture", () => {
  const pal = tearFirstBand(2)
  for (const row of [0, 7, 14]) {
    const slot = 15 - (row % 16)
    expect(sealedAt(pal, row)).toBe(0x10 + slot)
  }
  // Row 15 latched band 1 (slot 0) but its own band's slot-0 colours were
  // completely written before the beam got there, so the seal restores them.
  expect(sealedAt(pal, 15)).toBe(0x10 + 0)
  for (const row of [16, 24, 31]) {
    const slot = 15 - (row % 16)
    expect(sealedAt(pal, row)).toBe(0x20 + slot)
  }
})

test("at 2.8 MHz the seal keeps the band-latched colours", () => {
  // The reference clock must stay byte-identical: no fold is applied there, so
  // the same fixture seals the stale latch on row 15 instead of restoring it.
  const pal = tearFirstBand(1)
  expect(sealedAt(pal, 14)).toBe(0x10 + 1)
  expect(sealedAt(pal, 15)).toBe(0x20 + 0)
  expect(sealedAt(pal, 16)).toBe(0x20 + 15)
})

// The editor screen is not the same shape as the fixtures above: its staircase
// does not start on row 0. Fourteen chrome rows select slot 15 before the first
// picture band starts on row 14 (measured live: SCB 0x4f, 0x0f x13, then
// 0x0e, 0x0d, ... walking slot (28 - row) & 15 down to row 163, then 0x0e x9 and
// 0x0f to the bottom). The first sixteen-line window that covers all sixteen
// slots therefore starts on row 13, the row that *closes* the first picture band,
// and not on row 14, the row that opens it. That one row is the whole defect:
// DreamGrafix's block for band k+1 lands on the row that closes band k, so the
// closing row carries band k+1's slot-15 table - the table the beam latch shows
// at 2.8 MHz, and the table a fold has to reproduce. Taking the window one row
// later instead attributes every block one band early and paints one bright line
// per band boundary above 2.8 MHz (the user's 「一條線」 at 7.1 MHz).
const editorScb = () => {
  for (let row = 0; row < 200; row++) {
    let slot: number
    if (row <= 13) slot = 15
    else if (row <= 163) slot = (28 - row) & 15
    else if (row <= 172) slot = 14
    else slot = 15
    setScb(row, slot)
  }
}

// One field of DreamGrafix's sweep at a given clock: ten blocks of sixteen slot
// stores each, block b loading band b's tables with 0x10*(b+1)+slot. The first
// store of a field is on row 12 and a block b starts on row 12 + 16b at 2.8 MHz
// (eight rows per block) and above (two blocks per two-row window at 14.3 MHz,
// four at warp); stores land after the line they happen on was scanned, as on
// hardware. Returns the sealed palettes and where the seal took them from.
const editorSweep = (speedMode: number, blocksPerWindow: number, slotsPerRow: number) => {
  doSetMachineName("APPLE2GS")
  doSetSpeedMode(speedMode)
  resetShr()
  editorScb()
  try {
    const stores = new Map<number, [number, number][]>()
    let block = 0
    for (let w = 0; block < 10; w++) {
      for (let k = 0; k < blocksPerWindow && block < 10; k++, block++) {
        const start = 12 + 16 * w + (k >= Math.ceil(blocksPerWindow / 2) ? 1 : 0)
        for (let i = 0; i < 16; i++) {
          const slot = 15 - i
          const list = stores.get(start + Math.floor(i / slotsPerRow)) ?? []
          list.push([slot, 0x10 * (block + 1) + slot])
          stores.set(start + Math.floor(i / slotsPerRow), list)
        }
      }
    }
    for (let row = 0; row < 200; row++) {
      beamToRow(row)
      captureShrBeamLine(row)
      for (const [slot, value] of stores.get(row) ?? []) setSlot(slot, value)
    }
    beginShrFrame()
    return { pal: getShrLinePalettes().slice(), source: getShrDbg().palSource }
  } finally {
    resetCpuSpeedForTesting()
    doSetSpeedMode(0)
    doSetMachineName("APPLE2EE")
  }
}


const rowPaletteOf = (pal: Uint8Array, row: number) => Buffer.from(pal.subarray(row * 32, (row + 1) * 32))

test("the editor's band-closing row keeps the next band's slot-15 table", () => {
  // At 2.8 MHz the beam latch is the reference. Row 13 is band 0's slot-15 row,
  // closed by block 0 (row 12); row 29 closes band 0 and carries block 1's slot
  // 15, row 45 closes band 1 and carries block 2's slot 15, and the truncated
  // last band's rows 157..163 carry block 9's tables.
  const reference = editorSweep(1, 1, 2)
  expect(reference.source).toBe("latch")
  expect(sealedAt(reference.pal, 13)).toBe(0x10 + 15)
  expect(sealedAt(reference.pal, 14)).toBe(0x10 + 14)
  expect(sealedAt(reference.pal, 29)).toBe(0x20 + 15)
  expect(sealedAt(reference.pal, 45)).toBe(0x30 + 15)
  expect(sealedAt(reference.pal, 157)).toBe(0xa0 + 15)
  expect(sealedAt(reference.pal, 158)).toBe(0xa0 + 14)
  expect(sealedAt(reference.pal, 163)).toBe(0xa0 + 9)

  // Above 2.8 MHz the beam latch picks up whatever block last reached the shared
  // table (block 2 by row 29, block 3 by row 45, ...), so every band-closing row
  // latches the wrong band's slot 15. The store capture must fold exactly the
  // 2.8 MHz values back, for 14.3 MHz and for warp.
  for (const [speedMode, blocksPerWindow] of [[3, 2], [4, 4]]) {
    const folded = editorSweep(speedMode, blocksPerWindow, 16)
    expect(folded.source).toBe("cache")
    // Row 29 must come back as band 1's slot 15 (0x2f); a band-one-late geometry
    // folded 0x3f here, one bright line per boundary.
    expect(sealedAt(folded.pal, 29)).toBe(0x20 + 15)
    for (let row = 13; row <= 163; row++) {
      expect(rowPaletteOf(folded.pal, row)).toEqual(rowPaletteOf(reference.pal, row))
    }
  }
})

