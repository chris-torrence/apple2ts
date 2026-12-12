import {
  exportMemoryToHiresLine,
  getHires,
  memGet,
  memGetC000,
  memory,
  memoryReset,
  memorySetForTests,
  memSet,
  doSetRom,
  setRamWorks,
  setSlotDriver,
  loadMainMemoryBlock,
  getDataBlock,
  setMemoryBlock,
  setAuxCardEnabled,
  updateAddressTables,
  clearSlot,
  setFloatingBus,
  setSlotIOCallback,
  beginShrFrame,
  captureShrBeamLine,
  getShrCompletedDisplay,
  getShrRowMode,
  isIigsShrFrameActive,
  megaIIAux,
  resetShrBeamFrame,
  getBorderDisplay,
  noteBorderColorWrite,
  iigsClearInterrupts,
  iigsInterruptPending,
  iigsSignalVbl,
} from "./memory"
import { hiresLineToAddress, RamWorksMemoryStart } from "../common/utility"
import { setIsTesting } from "./worker2main"
import { getApple2State, restoreApple2State } from "./save_restore_worker"
import { resetSoftSwitches, SWITCHES } from "./softswitches"
import { setKeyboardState } from "./devices/keyboard"
import { createMemoryPredicateMatcher, findMemory, getMemoryView } from "./memory_view"

type ExpectValue = (i: number) => void

const doWriteIndexToMemory = (offset: number, start: number, end: number) => {
  for (let i = start; i <= end; i++) {
    const addr = (i * 256 + offset)
    memSet(addr, i)
  }
}

const doWriteValueToMemory = (offset: number, start: number, end: number, value: number) => {
  for (let i = start; i <= end; i++) {
    const addr = (i * 256 + offset)
    memSet(addr, value)
  }
}

const doTestMemory = (offset: number, start: number, end: number, expectValue: ExpectValue) => {
  for (let i = start; i <= end; i++) {
    const addr = (i * 256 + offset)
    expect(memGet(addr)).toEqual(expectValue(i))
  }
}

const expectIndex = (i: number = 0) => i

test.each([
  ["reads", (address: number) => memGet(address)],
  ["writes", (address: number) => memSet(address, 0)],
])("Apple II+ $C010-$C01F %s clear the keyboard strobe", (_name, access) => {
  doSetRom("APPLE2P")
  memoryReset()
  const random = jest.spyOn(Math, "random").mockReturnValue(0.5)
  try {
    for (let address = 0xC010; address <= 0xC01F; address++) {
      setKeyboardState({isDown: true, key: 0x41, repeat: false})
      expect(memGetC000(0xC000)).toBe(0xC1)
      access(address)
      expect(memGetC000(0xC000)).toBe(0x41)
      if (address > 0xC010) {
        expect(memGetC000(address)).toBe(0x5A)
      }
    }
  } finally {
    random.mockRestore()
    setKeyboardState({isDown: false, key: 0, repeat: false})
    doSetRom("APPLE2EE")
    memoryReset()
  }
})

test.each([
  ["HGR full", false, false, 192, 40 * 192],
  ["HGR mixed", false, true, 160, 40 * 160],
  ["DHGR full", true, false, 192, 80 * 192],
  ["DHGR mixed", true, true, 160, 80 * 160],
])("%s exports the expected frame", (_name, doubleHires, mixed, lines, expectedLength) => {
  const videoSwitches = [
    SWITCHES.TEXT,
    SWITCHES.HIRES,
    SWITCHES.MIXED,
    SWITCHES.PAGE2,
    SWITCHES.STORE80,
    SWITCHES.COLUMN80,
    SWITCHES.DHIRES,
    SWITCHES.VIDEO7_MONO,
    SWITCHES.VIDEO7_160,
  ]
  const oldSwitchValues = videoSwitches.map(videoSwitch => videoSwitch.isSet)

  try {
    memorySetForTests(true)
    SWITCHES.TEXT.isSet = false
    SWITCHES.HIRES.isSet = true
    SWITCHES.MIXED.isSet = mixed
    SWITCHES.PAGE2.isSet = false
    SWITCHES.STORE80.isSet = false
    SWITCHES.COLUMN80.isSet = doubleHires
    SWITCHES.DHIRES.isSet = doubleHires
    SWITCHES.VIDEO7_MONO.isSet = false
    SWITCHES.VIDEO7_160.isSet = false

    const firstAddress = hiresLineToAddress(0x2000, 0)
    const lastAddress = hiresLineToAddress(0x2000, lines - 1) + 39
    memory[firstAddress] = 0x11
    memory[lastAddress] = 0x22
    memory[RamWorksMemoryStart + firstAddress] = 0x33
    memory[RamWorksMemoryStart + lastAddress] = 0x44

    exportMemoryToHiresLine(0)
    exportMemoryToHiresLine(lines - 1)
    const frame = getHires()

    expect(frame).toHaveLength(expectedLength)
    if (doubleHires) {
      expect(frame.slice(0, 2)).toEqual(Uint8Array.from([0x33, 0x11]))
      expect(frame.slice(-2)).toEqual(Uint8Array.from([0x44, 0x22]))
    } else {
      expect(frame[0]).toEqual(0x11)
      expect(frame.at(-1)).toEqual(0x22)
    }
  } finally {
    videoSwitches.forEach((videoSwitch, index) => {
      videoSwitch.isSet = oldSwitchValues[index]
    })
    exportMemoryToHiresLine(0)
  }
})

test("single Hi-Res mode ignores VIDEO7_MONO when DHIRES is off (e.g. AppleVision launched from A2DeskTop)", () => {
  const videoSwitches = [
    SWITCHES.TEXT,
    SWITCHES.HIRES,
    SWITCHES.MIXED,
    SWITCHES.PAGE2,
    SWITCHES.STORE80,
    SWITCHES.COLUMN80,
    SWITCHES.DHIRES,
    SWITCHES.VIDEO7_MONO,
    SWITCHES.VIDEO7_160,
  ]
  const oldSwitchValues = videoSwitches.map(videoSwitch => videoSwitch.isSet)

  try {
    memorySetForTests(true)
    SWITCHES.TEXT.isSet = false
    SWITCHES.HIRES.isSet = true
    SWITCHES.MIXED.isSet = false
    SWITCHES.PAGE2.isSet = false
    SWITCHES.STORE80.isSet = false
    SWITCHES.COLUMN80.isSet = false
    SWITCHES.DHIRES.isSet = false
    // Simulate stale Video-7 mono flag
    SWITCHES.VIDEO7_MONO.isSet = true
    SWITCHES.VIDEO7_160.isSet = false

    const firstAddress = hiresLineToAddress(0x2000, 0)
    memory[firstAddress] = 0x55
    memory[RamWorksMemoryStart + firstAddress] = 0xAA

    exportMemoryToHiresLine(0)
    exportMemoryToHiresLine(191)
    const frame = getHires()

    // Must be single-res: 40 bytes per line, 7680 bytes total
    expect(frame).toHaveLength(40 * 192)
    // First byte must come from main memory ($55), NOT aux memory ($AA)
    expect(frame[0]).toBe(0x55)
  } finally {
    videoSwitches.forEach((videoSwitch, index) => {
      videoSwitch.isSet = oldSwitchValues[index]
    })
    exportMemoryToHiresLine(0)
  }
})

test("a latched Video-7 160x192 flag is ignored while 80STORE is off (Shufflepuck Cafe)", () => {
  // Shufflepuck Cafe's text/HGR setup leaves VIDEO7_160 set after clocking AN3
  // with 80COL off. Rendering that stale flag as Video-7 160x192 turned the HGR
  // picture into colored vertical stripes. The Video-7 card only offers that
  // mode with 80STORE on, so with 80STORE off the frame must stay plain HGR.
  const videoSwitches = [
    SWITCHES.TEXT,
    SWITCHES.HIRES,
    SWITCHES.MIXED,
    SWITCHES.PAGE2,
    SWITCHES.STORE80,
    SWITCHES.COLUMN80,
    SWITCHES.DHIRES,
    SWITCHES.VIDEO7_160,
  ]
  const oldSwitchValues = videoSwitches.map(videoSwitch => videoSwitch.isSet)

  try {
    memorySetForTests(true)
    SWITCHES.TEXT.isSet = false
    SWITCHES.HIRES.isSet = true
    SWITCHES.MIXED.isSet = false
    SWITCHES.PAGE2.isSet = false
    SWITCHES.STORE80.isSet = false
    SWITCHES.COLUMN80.isSet = false
    SWITCHES.DHIRES.isSet = true
    SWITCHES.VIDEO7_160.isSet = true

    const firstAddress = hiresLineToAddress(0x2000, 0)
    memory[firstAddress] = 0x55
    memory[RamWorksMemoryStart + firstAddress] = 0xAA

    exportMemoryToHiresLine(0)
    exportMemoryToHiresLine(191)
    let frame = getHires()
    expect(frame).toHaveLength(40 * 192)
    expect(frame[0]).toBe(0x55)

    // With 80STORE on the same flags do select Video-7 160x192, which needs
    // both memory banks: the frame is 80 bytes per line.
    SWITCHES.STORE80.isSet = true
    exportMemoryToHiresLine(0)
    exportMemoryToHiresLine(191)
    frame = getHires()
    expect(frame).toHaveLength(80 * 192)
    expect(frame.slice(0, 2)).toEqual(Uint8Array.from([0xAA, 0x55]))
  } finally {
    videoSwitches.forEach((videoSwitch, index) => {
      videoSwitch.isSet = oldSwitchValues[index]
    })
    exportMemoryToHiresLine(0)
  }
})

test("readMainMemIndex", () => {
  memorySetForTests()
  doTestMemory(0, 0, 0xBF, expectIndex)
  doTestMemory(1, 0, 0xBF, expectIndex)
  doTestMemory(0xFE, 0, 0xBF, expectIndex)
  doTestMemory(0xFF, 0, 0xBF, expectIndex)
})

test("readAuxMemEmpty", () => {
  memorySetForTests()
  // AUX read enable
  memSet(0xC003, 1)
  expect(memGet(0xC013)).toEqual(0x80)
  doTestMemory(0, 0x02, 0xBF, () => 0xFF)
  // Pages 0 and 1 should still be from MAIN
  doTestMemory(0, 0, 0x01, expectIndex)
  // This should still write to MAIN
  doWriteIndexToMemory(0, 0, 0xBF)
  doTestMemory(0, 0x02, 0xBF, () => 0xFF)
  // MAIN read enable
  memSet(0xC002, 1)
  expect(memGet(0xC013)).toEqual(0)
  // First value in each page of main should have that index
  doTestMemory(0, 0x02, 0xBF, expectIndex)
})

test("readAuxMemIndex", () => {
  // Put index in AUX; main should just be 0xFF's
  memorySetForTests(true)
  // AUX read enable
  memSet(0xC003, 1)
  doTestMemory(0, 0x02, 0xBF, expectIndex)
  doTestMemory(1, 0x02, 0xBF, expectIndex)
  doTestMemory(0xFE, 0x02, 0xBF, expectIndex)
  doTestMemory(0xFF, 0x02, 0xBF, expectIndex)
  memSet(0xC002, 1)
})

test("readMainMemEmpty", () => {
  // Put index in AUX; main should just be 0xFF's
  memorySetForTests(true)
  doTestMemory(0, 0, 0xBF, () => 0xFF)
})

test("readWriteMainMem", () => {
  memoryReset()
  doWriteIndexToMemory(0, 0, 0xBF)
  doTestMemory(0, 0, 0xBF, expectIndex)
  doWriteIndexToMemory(1, 0, 0xBF)
  doTestMemory(1, 0, 0xBF, expectIndex)
  doWriteIndexToMemory(0xFE, 0, 0xBF)
  doTestMemory(0xFE, 0, 0xBF, expectIndex)
  doWriteIndexToMemory(0xFF, 0, 0xBF)
  doTestMemory(0xFF, 0, 0xBF, expectIndex)
})

test("readWriteAuxMem", () => {
  memoryReset()
  // AUX write enable
  memSet(0xC005, 1)
  expect(memGet(0xC014)).toEqual(0x80)
  doWriteIndexToMemory(0, 0, 0xBF)
  // Should still be reading from MAIN
  doTestMemory(0, 0x02, 0xBF, () => 0xFF)
  // AUX read enable
  memSet(0xC003, 1)
  doTestMemory(0, 0x02, 0xBF, expectIndex)
  // MAIN write enable, and write some values
  memSet(0xC004, 1)
  expect(memGet(0xC014)).toEqual(0)
  doWriteValueToMemory(0, 0, 0xBF, 0xA0)
  // Should still be reading from AUX
  doTestMemory(0, 0x02, 0xBF, expectIndex)
  // MAIN read enable
  memSet(0xC002, 1)
  doTestMemory(0, 0x02, 0xBF, () => 0xA0)
})

test("testC800", () => {
  memoryReset()
  const slot1 = new Uint8Array(2*1024).fill(1)
  const slot2 = new Uint8Array(2*1024).fill(2)
  const slot3 = new Uint8Array(2*1024).fill(3)
  setSlotDriver(1, slot1)
  setSlotDriver(2, slot2)
  setSlotDriver(3, slot3)

  // start with INTCXROM and SLOTC3ROM clear
  memSet(0xC006,0)
  memSet(0xC00A,0)
  // clear INTC8ROM
  memGet(0xCFFF)

  // check rom
  const xC800 = memGet(0xC800)
  const xC801 = memGet(0xC801)
  const xC802 = memGet(0xC802)
  const isStillInternalROM = xC800 === 0x4C && xC801 === 0xB0 && xC802 === 0xC9
  expect(isStillInternalROM).toEqual(false)

  // reset, access S2, should switch to S2
  memGet(0xCFFF)
  memGet(0xC200)
  expect(memGet(0xC800)).toEqual(0x02)

  // access S1, should still be S2 without reset
  memGet(0xC100)
  expect(memGet(0xC800)).toEqual(0x02)

  // set INTC8ROM by accessing c3xx with SLOTC3ROM off, should immediately switch
  memGet(0xC300)
  expect(memGet(0xC800)).toEqual(0x4C)

  // reset, access S1, should switch to S1
  memGet(0xCFFF)
  memGet(0xC100)
  expect(memGet(0xC800)).toEqual(0x01)

  // access S2, should still be S1
  memGet(0xC200)
  expect(memGet(0xC800)).toEqual(0x01)

  // Do a "read", should not switch softswitch
  memGet(0xC007)
  expect(memGet(0xC800)).toEqual(0x01)

  // TEST INTCXROM SIDE EFFECTS
  // set INTCXROM
  memSet(0xC007,0)

  // check rom
  expect(memGet(0xC800)).toEqual(0x4C)
 
  // reset, should still be internal because our special INTC8ROM was not set,
  // and therefore INTCXROM is still in control
  memGet(0xCFFF)
  expect(memGet(0xC800)).toEqual(0x4C)

  // reset, access S2, should still be internal
  memGet(0xCFFF)
  memGet(0xC200)
  expect(memGet(0xC800)).toEqual(0x4c)

  // clear INTCXROM
  memSet(0xC006, 0)

  // check rom, should be set to random peripheral ROM because INTC8ROM was not set
  const isRandomPeripheral = xC800 !== 0x4C && xC800 !== 0x02
  expect(isRandomPeripheral).toEqual(true)
 
  // reset, access S2, should be S2
  // now that INTCXROM is off, accessing $CFFF should switch to slot ROM
  memGet(0xCFFF)
  memGet(0xC200)
  expect(memGet(0xC800)).toEqual(0x02)

  // set INTCXROM
  memSet(0xC007,0)

  // should be internal
  expect(memGet(0xC800)).toEqual(0x4C)

  // clear INTCXROM
  memSet(0xC006,0)

  // should still be S2
  expect(memGet(0xC800)).toEqual(0x02)

  // TEST INTC8ROM SIDE EFFECTS
  // set SLOTC3ROM
  memSet(0xC00B,0)
  expect(memGet(0xC300)).toEqual(0x03)
  // clear SLOTC3ROM
  memSet(0xC00A,0)
  expect(memGet(0xC300)).not.toEqual(0x03)

  memGet(0xCFFF)
  // set SLOTC3ROM
  memSet(0xC00B,0)
  expect(memGet(0xC300)).toEqual(0x03)
  expect(memGet(0xC800)).toEqual(0x03)

  // clear SLOTC3ROM
  memSet(0xC00A,0)
  expect(memGet(0xC300)).not.toEqual(0x03)

  // above get in $C3xx should also set INTC8ROM
  expect(memGet(0xC800)).toEqual(0x4C)

  // access S2, should still be internal
  memGet(0xC200)
  expect(memGet(0xC800)).not.toEqual(0x02)
})

test("test RamWorks", () => {
  memoryReset()
  setRamWorks(4096)
  
  // check regular zp
  memSet(0x00C0, 0xDE)
  expect(memGet(0x00C0)).toEqual(0xDE)
 
  // altzp, default memory fill is 0xFF
  memSet(0xC009,0)
  expect(memGet(0x00C0)).toEqual(0xFF)
  memSet(0x00C0, 0xCD)
  expect(memGet(0x00C0)).toEqual(0xCD)
  expect(memory[RamWorksMemoryStart + 0x00C0]).toEqual(0xCD)

  // RamWorks bank 0 is alt
  memSet(0xC073,0x00)
  expect(memGet(0x00C0)).toEqual(0xCD)

  // switch to all RamWorks banks
  let maxBank = 4096 / 64 - 1
  for (let bank = 1; bank <= maxBank; bank++) {
    memSet(0xC073, bank)
    expect(memGet(0x00C0)).toEqual(0xFF)
    memSet(0x00C0, bank)
    expect(memGet(0x00C0)).toEqual(bank)
    expect(memory[RamWorksMemoryStart + bank * 0x10000 + 0x00C0]).toEqual(bank)
  }

  // switch off altzp
  memSet(0xC008,0)
  expect(memGet(0x00C0)).toEqual(0xDE)

  // switch to RamWorks bank 2
  memSet(0xC073, 0x02)
  // since altzp is still off
  expect(memGet(0x00C0)).toEqual(0xDE)

  // altzp on, make sure it remembered to be in bank 2
  memSet(0xC009,0)
  expect(memGet(0x00C0)).toEqual(0x02)

  // Now make sure it remembered all of the values in the different banks
  for (let bank = 1; bank <= maxBank; bank++) {
    memSet(0xC073, bank)
    expect(memGet(0x00C0)).toEqual(bank)
  }

  // switch off altzp
  memSet(0xC008, 0)
  expect(memGet(0x00C0)).toEqual(0xDE)

  // altzp on, make sure it remembered to be in maxBank
  memSet(0xC009, 0)
  expect(memGet(0x00C0)).toEqual(maxBank)

  // Now crank up the memory and make sure it copied correctly
  setRamWorks(8192)

  // Did it remember that we were in maxBank?
  expect(memGet(0x00C0)).toEqual(maxBank)

  // Make sure it copied all of the indices
  for (let bank = 1; bank <= maxBank; bank++) {
    memSet(0xC073, bank)
    expect(memGet(0x00C0)).toEqual(bank)
  }

    // Test the upper 4096
  const oldMaxBank = maxBank
  maxBank = 8192 / 64 - 1
  for (let bank = oldMaxBank + 1; bank <= maxBank; bank++) {
    memSet(0xC073, bank)
    expect(memGet(0x00C0)).toEqual(0xFF)
    memSet(0x00C0, bank)
    expect(memGet(0x00C0)).toEqual(bank)
  }

  for (let bank = 1; bank <= maxBank; bank++) {
    memSet(0xC073, bank)
    expect(memGet(0x00C0)).toEqual(bank)
    expect(memory[RamWorksMemoryStart + bank * 0x10000 + 0x00C0]).toEqual(bank)
  }

  // Now kill all the memory. This should reset the bank index to 0
  // and remove all of the RamWorks memory.
  setRamWorks(64)
  expect(memGet(0x00C0)).toEqual(0xCD)
  for (let bank = 1; bank <= maxBank; bank++) {
    // There is no memory behind these banks any more, so they read as 0xFF.
    memSet(0xC073, bank)
    expect(memGet(0x00C0)).toEqual(0xFF)
  }
  memSet(0xC073, 0)
  expect(memGet(0x00C0)).toEqual(0xCD)

  memSet(0xC008,0)
})

test("RamWorks bank past the installed memory selects no RAM", () => {
  memoryReset()
  setRamWorks(1024)
  const maxBank = 1024 / 64 - 1

  // ALTZP on, and leave a mark in the last real bank
  memSet(0xC009, 0)
  memSet(0xC073, maxBank)
  memSet(0x00C0, 0x5A)

  // The register latches the out-of-range number; it does not stay in maxBank
  memSet(0xC073, maxBank + 1)
  expect(memGetC000(0xC073)).toEqual(maxBank + 1)
  expect(memGet(0x00C0)).toEqual(0xFF)
  // Writes go nowhere: not into this bank, and not into the previous one
  memSet(0x00C0, 0xA5)
  expect(memGet(0x00C0)).toEqual(0xFF)
  memSet(0xC073, 0x7F)
  expect(memGet(0x00C0)).toEqual(0xFF)
  memSet(0xC073, maxBank)
  expect(memGet(0x00C0)).toEqual(0x5A)
  memSet(0xC008, 0)

  // A memory-sizing probe (write a signature to every bank number, then read
  // them all back) must find exactly the installed banks. When out-of-range
  // writes were ignored, they all landed in maxBank, so the probe saw a
  // phantom bank 0x7F and lost maxBank.
  for (let bank = 0; bank <= 0x7F; bank++) {
    memSet(0xC073, bank)
    memSet(0xC005, 0)  // RAMWRT aux
    memSet(0x9000, bank)
    memSet(0xC004, 0)  // RAMWRT main
  }
  const found: number[] = []
  for (let bank = 0; bank <= 0x7F; bank++) {
    memSet(0xC073, bank)
    memSet(0xC003, 0)  // RAMRD aux
    if (memGet(0x9000) === bank) found.push(bank)
    memSet(0xC002, 0)  // RAMRD main
  }
  expect(found).toEqual(Array.from({length: maxBank + 1}, (_, bank) => bank))

  // The memory view does not report the stand-in page as a real bank
  memSet(0xC073, 0x40)
  memSet(0xC003, 0)
  const view = getMemoryView({address: 0x9000, length: 1, space: "active"})
  expect(view.bytes[0]).toEqual(0xFF)
  expect(view.effectiveSegments[0].space).not.toEqual("aux")
  memSet(0xC002, 0)

  memSet(0xC073, 0)
  setRamWorks(64)
})

describe("side-effect-free memory views", () => {
  const mappingSwitches = [
    SWITCHES.AUXRAMREAD,
    SWITCHES.AUXRAMWRITE,
    SWITCHES.ALTZP,
    SWITCHES.STORE80,
    SWITCHES.PAGE2,
    SWITCHES.HIRES,
  ]

  beforeEach(() => {
    setAuxCardEnabled(true)
    setRamWorks(128)
    memoryReset()
  })

  afterEach(() => {
    setAuxCardEnabled(true)
    setRamWorks(64)
    memoryReset()
  })

  test("reads main, selected auxiliary, and explicit RamWorks banks directly", () => {
    memory[0x03A4] = 0x11
    memory[RamWorksMemoryStart + 0x03A4] = 0x22
    memory[RamWorksMemoryStart + 0x10000 + 0x03A4] = 0x33
    memSet(0xC073, 1)
    const beforeSwitches = mappingSwitches.map((softSwitch) => softSwitch.isSet)

    expect(getMemoryView({address: 0x03A4, length: 1, space: "main"})).toMatchObject({
      bytes: Uint8Array.from([0x11]),
      requestedAuxBank: null,
      effectiveAuxBank: null,
      effectiveSegments: [{address: 0x03A4, length: 1, space: "main"}],
    })
    expect(getMemoryView({address: 0x03A4, length: 1, space: "aux"})).toMatchObject({
      bytes: Uint8Array.from([0x33]),
      requestedAuxBank: null,
      effectiveAuxBank: 1,
      effectiveSegments: [{address: 0x03A4, length: 1, space: "aux", auxBank: 1}],
    })
    expect(getMemoryView({address: 0x03A4, length: 1, space: "aux", auxBank: 0})).toMatchObject({
      bytes: Uint8Array.from([0x22]),
      requestedAuxBank: 0,
      effectiveAuxBank: 0,
    })
    expect(memGetC000(0xC073)).toBe(1)
    expect(mappingSwitches.map((softSwitch) => softSwitch.isSet)).toEqual(beforeSwitches)
  })

  test("reports active segments where mapping changes", () => {
    SWITCHES.AUXRAMREAD.isSet = false
    SWITCHES.STORE80.isSet = true
    SWITCHES.PAGE2.isSet = true
    updateAddressTables()

    const view = getMemoryView({address: 0x03FF, length: 2, space: "active"})
    expect(view.effectiveSegments).toEqual([
      {address: 0x03FF, length: 1, space: "main"},
      {address: 0x0400, length: 1, space: "aux", auxBank: 0},
    ])
    expect(view.effectiveAuxBank).toBe(0)
    expect(view.mapping).toEqual({
      RAMRD: false,
      RAMWRT: false,
      ALTZP: false,
      "80STORE": true,
      PAGE2: true,
      HIRES: false,
    })
  })

  test("rejects unavailable and out-of-range auxiliary banks", () => {
    expect(() => getMemoryView({address: 0, length: 1, space: "active", auxBank: 0}))
      .toThrow("Auxiliary bank is valid only for auxiliary memory")
    expect(() => getMemoryView({address: 0, length: 1, space: "aux", auxBank: 2}))
      .toThrow("Auxiliary bank must be between 0 and 1")
    setAuxCardEnabled(false)
    expect(() => getMemoryView({address: 0, length: 1, space: "aux"}))
      .toThrow("Auxiliary memory is not configured")
  })

  test("keeps physical views below I/O and ROM", () => {
    expect(getMemoryView({address: 0xBFFF, length: 1, space: "main"}).bytes).toHaveLength(1)
    expect(() => getMemoryView({address: 0xC000, length: 1, space: "main"}))
      .toThrow("Physical memory range must fit within $0000-$BFFF")
    expect(() => getMemoryView({address: 0xBFFF, length: 2, space: "aux"}))
      .toThrow("Physical memory range must fit within $0000-$BFFF")
    expect(getMemoryView({address: 0xC000, length: 1, space: "active"}).effectiveSegments)
      .toEqual([{address: 0xC000, length: 1, space: "system"}])
  })

  test("does not describe Language Card mappings as main or auxiliary physical RAM", () => {
    const previous = {
      ALTZP: SWITCHES.ALTZP.isSet,
      BSRBANK2: SWITCHES.BSRBANK2.isSet,
      BSRREADRAM: SWITCHES.BSRREADRAM.isSet,
    }
    try {
      SWITCHES.BSRREADRAM.isSet = false
      updateAddressTables()
      expect(getMemoryView({address: 0xD000, length: 0x3000, space: "active"}).effectiveSegments)
        .toEqual([{address: 0xD000, length: 0x3000, space: "system"}])

      SWITCHES.BSRREADRAM.isSet = true
      SWITCHES.BSRBANK2.isSet = false
      SWITCHES.ALTZP.isSet = true
      updateAddressTables()
      expect(getMemoryView({address: 0xD000, length: 0x3000, space: "active"}).effectiveSegments)
        .toEqual([{address: 0xD000, length: 0x3000, space: "system"}])
    } finally {
      SWITCHES.ALTZP.isSet = previous.ALTZP
      SWITCHES.BSRBANK2.isSet = previous.BSRBANK2
      SWITCHES.BSRREADRAM.isSet = previous.BSRREADRAM
      updateAddressTables()
    }
  })
})

describe("side-effect-free memory search", () => {
  beforeEach(() => {
    setAuxCardEnabled(true)
    setRamWorks(128)
    memoryReset()
  })

  afterEach(() => {
    setAuxCardEnabled(true)
    setRamWorks(64)
    memoryReset()
  })

  test("finds overlapping matches in ascending order and truncates deterministically", () => {
    memory.set([0xAA, 0xAA, 0xAA, 0x00, 0xAA, 0xAA], 0x2000)

    expect(findMemory({
      address: 0x2000,
      length: 6,
      space: "main",
      bytes: [0xAA, 0xAA],
      maxMatches: 2,
    })).toMatchObject({
      matches: [0x2000, 0x2001],
      totalMatchCount: 3,
      truncated: true,
      effectiveSegments: [{address: 0x2000, length: 6, space: "main"}],
    })
  })

  test("reuses active mapping and selected auxiliary-bank semantics", () => {
    SWITCHES.STORE80.isSet = true
    SWITCHES.PAGE2.isSet = true
    updateAddressTables()
    memory[0x03FF] = 0x12
    memory[RamWorksMemoryStart + 0x0400] = 0x34

    expect(findMemory({
      address: 0x03FF,
      length: 2,
      space: "active",
      bytes: [0x12, 0x34],
    })).toMatchObject({
      matches: [0x03FF],
      totalMatchCount: 1,
      truncated: false,
      effectiveSegments: [
        {address: 0x03FF, length: 1, space: "main"},
        {address: 0x0400, length: 1, space: "aux", auxBank: 0},
      ],
    })

    memory[RamWorksMemoryStart + 0x10000 + 0x1000] = 0x56
    expect(findMemory({
      address: 0x1000,
      length: 1,
      space: "aux",
      auxBank: 1,
      bytes: [0x56],
    }).matches).toEqual([0x1000])
    expect(findMemory({
      address: 0x1000,
      length: 1,
      space: "main",
      bytes: [0x56],
    }).matches).toEqual([])

    const beforeSwitches = [SWITCHES.AUXRAMREAD, SWITCHES.AUXRAMWRITE, SWITCHES.ALTZP]
      .map((softSwitch) => softSwitch.isSet)
    const systemByte = getMemoryView({address: 0xC000, length: 1, space: "active"}).bytes[0]
    expect(findMemory({
      address: 0xC000,
      length: 1,
      space: "active",
      bytes: [systemByte],
    }).matches).toEqual([0xC000])
    expect([SWITCHES.AUXRAMREAD, SWITCHES.AUXRAMWRITE, SWITCHES.ALTZP]
      .map((softSwitch) => softSwitch.isSet)).toEqual(beforeSwitches)
  })

  test("returns no matches and validates search-specific bounds", () => {
    expect(findMemory({address: 0, length: 1, space: "main", bytes: [0x42]}))
      .toMatchObject({matches: [], totalMatchCount: 0, truncated: false})
    expect(() => findMemory({address: 0, length: 1, space: "main", bytes: []}))
      .toThrow("Memory pattern must contain 1 to 32 byte values")
    expect(() => findMemory({address: 0, length: 1, space: "main", bytes: [256]}))
      .toThrow("Memory pattern must contain 1 to 32 byte values")
    expect(() => findMemory({address: 0, length: 1, space: "main", bytes: [0], maxMatches: 65}))
      .toThrow("Maximum matches must be between 1 and 64")
  })

  test("matches masked physical bytes without changing mapping", () => {
    const address = 0x03A4
    memory[address] = 0xA5
    memory[RamWorksMemoryStart + address] = 0x5A
    const beforeSwitches = [
      SWITCHES.AUXRAMREAD,
      SWITCHES.AUXRAMWRITE,
      SWITCHES.ALTZP,
      SWITCHES.STORE80,
      SWITCHES.PAGE2,
      SWITCHES.HIRES,
    ].map((softSwitch) => softSwitch.isSet)

    const mainPredicate = createMemoryPredicateMatcher({
      address,
      space: "main",
      bytes: [0xA0],
      mask: [0xF0],
    })
    expect(mainPredicate()).toBe(true)
    expect(mainPredicate.read()).toEqual([0xA5])
    expect(createMemoryPredicateMatcher({
      address,
      space: "aux",
      auxBank: 0,
      bytes: [0xA5],
    })()).toBe(false)
    memory[RamWorksMemoryStart + 0x10000 + address] = 0x33
    expect(createMemoryPredicateMatcher({
      address,
      space: "aux",
      auxBank: 1,
      bytes: [0x33],
    })()).toBe(true)
    expect([
      SWITCHES.AUXRAMREAD,
      SWITCHES.AUXRAMWRITE,
      SWITCHES.ALTZP,
      SWITCHES.STORE80,
      SWITCHES.PAGE2,
      SWITCHES.HIRES,
    ].map((softSwitch) => softSwitch.isSet)).toEqual(beforeSwitches)

    SWITCHES.STORE80.isSet = true
    SWITCHES.PAGE2.isSet = true
    updateAddressTables()
    const activeSwitches = [
      SWITCHES.AUXRAMREAD,
      SWITCHES.AUXRAMWRITE,
      SWITCHES.ALTZP,
      SWITCHES.STORE80,
      SWITCHES.PAGE2,
      SWITCHES.HIRES,
    ].map((softSwitch) => softSwitch.isSet)
    memory[0x03FF] = 0x11
    memory[RamWorksMemoryStart + 0x0400] = 0x22
    expect(createMemoryPredicateMatcher({
      address: 0x03FF,
      space: "active",
      bytes: [0x11, 0x22],
    })()).toBe(true)

    const systemByte = getMemoryView({address: 0xC000, length: 1, space: "active"}).bytes[0]
    const systemPredicate = createMemoryPredicateMatcher({
      address: 0xC000,
      space: "active",
      bytes: [systemByte],
    })
    expect(systemPredicate()).toBe(true)
    expect(systemPredicate.read()).toEqual([systemByte])
    expect([
      SWITCHES.AUXRAMREAD,
      SWITCHES.AUXRAMWRITE,
      SWITCHES.ALTZP,
      SWITCHES.STORE80,
      SWITCHES.PAGE2,
      SWITCHES.HIRES,
    ].map((softSwitch) => softSwitch.isSet)).toEqual(activeSwitches)
  })

  test("validates predicate masks and physical boundaries", () => {
    expect(() => createMemoryPredicateMatcher({
      address: 0x1000,
      space: "main",
      bytes: [1, 2],
      mask: [0xFF],
    })).toThrow("mask must match")
    expect(() => createMemoryPredicateMatcher({
      address: 0xBFFF,
      space: "main",
      bytes: [1, 2],
    })).toThrow("Physical memory range")
  })
})

test("test RamWorks Save/Restore", () => {
  setIsTesting()
  memoryReset()
  setRamWorks(4096)
  const bank = 5
  memSet(0x00C0, 99) // sample value in main mem
  memGet(0xC08B)  // Bank-switched read/write enable (bank 1), $D000-$FFFF
  memGet(0xC08B)  // Need to read twice to enable
  memSet(0xC073, bank)  // aux bank number
  memSet(0xC009, 0)  // aux mem
  memSet(0x00C0, 5)  // sample value in aux mem
  memSet(0xFFFF, 6)  // sample value in (bank-switched) aux mem
  expect(memGet(0x00C0)).toEqual(5)
  const sState = getApple2State()
  memoryReset()
  expect(memGet(0x00C0)).toEqual(0xFF)
  restoreApple2State(sState, 2.0)
  // We should still be in aux mem since that was our "saved" state
  expect(SWITCHES.ALTZP.isSet).toEqual(true)
  expect(SWITCHES.BSRREADRAM.isSet).toEqual(true)
  expect(SWITCHES.BSR_WRITE.isSet).toEqual(true)
  expect(memGetC000(0xC073)).toEqual(bank)
  expect(memGet(0x00C0)).toEqual(5)
  expect(memGet(0xFFFF)).toEqual(6)
  // Switch back to main mem
  memSet(0xC008, 0)
  expect(memGet(0x00C0)).toEqual(99)
})

const LOC1 = 0xD17B   // $53 in Apple II/plus/e/enhanced
const LOC2 = 0xFE1F		// $60 in Apple II/plus/e/enhanced

test("main-memory binary blocks reject non-RAM ranges before writing", () => {
  const previous = memory[0xBFFF]
  memory[0xBFFF] = 0x11

  expect(() => loadMainMemoryBlock(0xBFFF, new Uint8Array([0x22, 0x33])))
    .toThrow("main RAM at $0000-$BFFF")
  expect(memory[0xBFFF]).toEqual(0x11)
  memory[0xBFFF] = previous
})

const setupBSR = () => {
  memGet(0xC089)  // enable R/W RAM, bank 1
  memGet(0xC089)  // enable R/W RAM, bank 1
  memSet(LOC1, 0x11)
  memSet(LOC2, 0x33)
  memGet(0xC083)  // enable R/W RAM, bank 2
  memGet(0xC083)  // enable R/W RAM, bank 2
  memSet(LOC1, 0x22)
  memGet(0xC082)  // enable ROM
}

test("test Bank-Switched-Ram READ ONLY", () => {
  for (let bank = 1; bank <= 2; bank++) {
    setupBSR()
    expect(memGet(LOC1)).toEqual(0x53)
    expect(memGet(LOC2)).toEqual(0x60)
    const bankAddr = bank === 1 ? 0xC088 : 0xC080
    const value = bank === 1 ? 0x11 : 0x22
    memGet(bankAddr)  // enable Read RAM, bank 1
    expect(memGet(LOC1)).toEqual(value)
    expect(memGet(LOC2)).toEqual(0x33)
    // Should not be able to write at all
    memGet(bankAddr)  // enable Read RAM, bank 1
    memSet(LOC1, 0x99)
    expect(memGet(LOC1)).toEqual(value)
    expect(memGet(LOC2)).toEqual(0x33)
  }
})

test("test Bank-Switched-Ram WRITE ONLY", () => {
  for (let bank = 1; bank <= 2; bank++) {
    setupBSR()
    expect(memGet(LOC1)).toEqual(0x53)
    expect(memGet(LOC2)).toEqual(0x60)
    const bankAddr = bank === 1 ? 0xC089 : 0xC081
    const value = bank === 1 ? 0x11 : 0x22
    memGet(bankAddr)  // enable pre-write
    expect(memGet(LOC1)).toEqual(0x53)
    expect(memGet(LOC2)).toEqual(0x60)
    // Should not be able to write yet
    memSet(LOC1, 0x99)
    expect(memGet(LOC1)).toEqual(0x53)
    expect(memGet(LOC2)).toEqual(0x60)
    memGet(bankAddr)  // enable write
    memSet(LOC1, value + 1)
    memSet(LOC2, 0x34)
    // We still can't read
    expect(memGet(LOC1)).toEqual(0x53)
    expect(memGet(LOC2)).toEqual(0x60)
    const bankRead = bank === 1 ? 0xC088 : 0xC080
    memGet(bankRead)  // enable Read RAM, bank 1
    expect(memGet(LOC1)).toEqual(value + 1)
    expect(memGet(LOC2)).toEqual(0x34)
  }
})

test("test Bank-Switched-Ram READ/WRITE", () => {
  for (let bank = 1; bank <= 2; bank++) {
    setupBSR()
    expect(memGet(LOC1)).toEqual(0x53)
    expect(memGet(LOC2)).toEqual(0x60)
    const bankAddr = bank === 1 ? 0xC08B : 0xC083
    const value = bank === 1 ? 0x11 : 0x22
    memGet(bankAddr)  // enable pre-write
    expect(memGet(LOC1)).toEqual(value)
    // Should not be able to write yet
    memSet(LOC1, 0x99)
    expect(memGet(LOC1)).toEqual(value)
    memGet(bankAddr)  // enable write
    memSet(LOC1, value + 2)
    memSet(LOC2, 0x34)
    // Should be able to read it right away
    expect(memGet(LOC1)).toEqual(value + 2)
    expect(memGet(LOC2)).toEqual(0x34)
    // A write to $C083/$C08B should reset the PRE-WRITE,
    // but should still be able to write and read...
    memSet(bankAddr, 1)
    memSet(LOC1, value + 3)
    memSet(LOC2, 0x35)
    expect(memGet(LOC1)).toEqual(value + 3)
    expect(memGet(LOC2)).toEqual(0x35)
  }
})

test("test Bank-Switched-Ram PRE-WRITE disable", () => {
  for (let bank = 1; bank <= 2; bank++) {
    setupBSR()
    expect(memGet(LOC1)).toEqual(0x53)
    expect(memGet(LOC2)).toEqual(0x60)
    const bankAddr = bank === 1 ? 0xC08B : 0xC083
    const value = bank === 1 ? 0x11 : 0x22
    memGet(bankAddr)  // enable pre-write
    expect(memGet(LOC1)).toEqual(value)
    // Should not be able to write yet
    memSet(LOC1, 0x99)
    expect(memGet(LOC1)).toEqual(value)

    // A write to $C083/$C08B should reset the PRE-WRITE to zero.
    memSet(bankAddr, 1)

    // Should not be able to write
    memSet(LOC1, 0x99)
    expect(memGet(LOC1)).toEqual(value)

    memGet(bankAddr)  // enable pre-write

    // Should STILL not be able to write
    memSet(LOC1, 0x99)
    expect(memGet(LOC1)).toEqual(value)

    // Finally, should be able to write!
    memGet(bankAddr)
    memSet(LOC1, value + 1)
    memSet(LOC2, 0x34)
    expect(memGet(LOC1)).toEqual(value + 1)
    expect(memGet(LOC2)).toEqual(0x34)
  }
})

test("test Bank-Switched-Ram write to even switch disables writing", () => {
  // Understanding the Apple IIe, p. 5-23: HRAMWRT' is set by any even access
  // in the $C08X range, including a write (e.g. Total Replay's STA $C082).
  // See https://github.com/ct6502/apple2ts/issues/474
  for (let bank = 1; bank <= 2; bank++) {
    for (const evenAddr of [0xC080, 0xC082, 0xC088, 0xC08A, 0xC084, 0xC086, 0xC08C, 0xC08E]) {
      setupBSR()
      const bankAddr = bank === 1 ? 0xC08B : 0xC083
      const value = bank === 1 ? 0x11 : 0x22
      memGet(bankAddr)
      memGet(bankAddr)  // read/write RAM
      memSet(LOC1, value + 1)
      expect(memGet(LOC1)).toEqual(value + 1)
      expect(SWITCHES.BSR_WRITE.isSet).toEqual(true)
      memSet(evenAddr, 0)  // even write access: write-protect RAM
      expect(SWITCHES.BSR_WRITE.isSet).toEqual(false)
      memGet(bankAddr)  // read RAM again (one read only: pre-write)
      memSet(LOC1, 0x99)
      expect(memGet(LOC1)).toEqual(value + 1)
    }
  }
})

test("test Bank-Switched-Ram write to odd switch keeps write enable", () => {
  for (const oddAddr of [0xC081, 0xC083, 0xC089, 0xC08B]) {
    setupBSR()
    memGet(0xC083)
    memGet(0xC083)
    memSet(oddAddr, 0)
    expect(SWITCHES.BSR_WRITE.isSet).toEqual(true)
    expect(SWITCHES.BSR_PREWRITE.isSet).toEqual(false)
  }
})

// Block transfers (hard drive reads/writes, binary loads) must map every page
// separately, since consecutive Apple II pages are not always consecutive in
// the emulator's memory array.
const blockData = () => Uint8Array.from({length: 512}, (_, i) => (i < 256) ? (i ^ 0x5A) : (i ^ 0xC3) & 0xFF)

const readAsCPU = (addr: number, length = 512) =>
  Uint8Array.from({length}, (_, i) => memGet((addr + i) & 0xFFFF, false))

const resetBlockSwitches = () => {
  memSet(0xC000, 0)  // 80STORE off
  memSet(0xC002, 0)  // RAMRD off
  memSet(0xC004, 0)  // RAMWRT off
  memSet(0xC008, 0)  // ALTZP off
  memGet(0xC054)     // PAGE2 off
  memGet(0xC082)     // ROM, bank-switched RAM write protected
}

test("memory block crossing $DFFF in bank 1 continues at $E000", () => {
  memorySetForTests()
  try {
    memGet(0xC083)
    memGet(0xC083)  // read/write RAM, bank 2
    for (let i = 0; i < 256; i++) memSet(0xD000 + i, 0xA5)
    memGet(0xC08B)
    memGet(0xC08B)  // read/write RAM, bank 1
    const data = blockData()
    setMemoryBlock(0xDF00, data)
    expect(readAsCPU(0xDF00)).toEqual(data)
    expect(getDataBlock(0xDF00)).toEqual(data)
    // Bank 2 of $D000 must not have received the second half of the block.
    memGet(0xC083)
    expect(readAsCPU(0xD000, 256)).toEqual(new Uint8Array(256).fill(0xA5))
  } finally {
    resetBlockSwitches()
  }
})

test("memory block crossing $DFFF in bank 2 continues at $E000", () => {
  memorySetForTests()
  try {
    memGet(0xC083)
    memGet(0xC083)  // read/write RAM, bank 2
    const data = blockData()
    setMemoryBlock(0xDF00, data)
    expect(readAsCPU(0xDF00)).toEqual(data)
    expect(getDataBlock(0xDF00)).toEqual(data)
  } finally {
    resetBlockSwitches()
  }
})

test("memory block at $BF00 does not spill into bank-switched RAM", () => {
  memorySetForTests()
  try {
    memGet(0xC08B)
    memGet(0xC08B)  // read/write RAM, bank 1
    for (let i = 0; i < 256; i++) memSet(0xD000 + i, 0xA5)
    const data = blockData()
    setMemoryBlock(0xBF00, data)
    expect(readAsCPU(0xBF00, 256)).toEqual(data.slice(0, 256))
    expect(readAsCPU(0xD000, 256)).toEqual(new Uint8Array(256).fill(0xA5))
  } finally {
    resetBlockSwitches()
  }
})

test("memory block honors ALTZP for $01xx and RAMWRT for $02xx", () => {
  memorySetForTests()
  try {
    const aux200 = memory.slice(RamWorksMemoryStart + 0x200, RamWorksMemoryStart + 0x300)
    memSet(0xC009, 0)  // ALTZP on, RAMRD/RAMWRT off
    const data = blockData()
    setMemoryBlock(0x0100, data)
    expect(memory.slice(RamWorksMemoryStart + 0x100, RamWorksMemoryStart + 0x200)).toEqual(data.slice(0, 256))
    expect(memory.slice(0x200, 0x300)).toEqual(data.slice(256))
    expect(memory.slice(RamWorksMemoryStart + 0x200, RamWorksMemoryStart + 0x300)).toEqual(aux200)
    expect(getDataBlock(0x0100)).toEqual(data)
  } finally {
    resetBlockSwitches()
  }
})

test("memory block honors 80STORE/PAGE2 for the text page", () => {
  memorySetForTests()
  try {
    const main400 = memory.slice(0x400, 0x500)
    const aux800 = memory.slice(RamWorksMemoryStart + 0x800, RamWorksMemoryStart + 0x900)
    memSet(0xC001, 0)  // 80STORE on
    memGet(0xC055)     // PAGE2 on: $0400-$07FF is aux, everything else main
    const data = blockData()
    setMemoryBlock(0x0300, data)
    expect(memory.slice(0x300, 0x400)).toEqual(data.slice(0, 256))
    expect(memory.slice(RamWorksMemoryStart + 0x400, RamWorksMemoryStart + 0x500)).toEqual(data.slice(256))
    expect(memory.slice(0x400, 0x500)).toEqual(main400)
    expect(getDataBlock(0x0300)).toEqual(data)
    setMemoryBlock(0x0700, data)
    expect(memory.slice(RamWorksMemoryStart + 0x700, RamWorksMemoryStart + 0x800)).toEqual(data.slice(0, 256))
    expect(memory.slice(0x800, 0x900)).toEqual(data.slice(256))
    expect(memory.slice(RamWorksMemoryStart + 0x800, RamWorksMemoryStart + 0x900)).toEqual(aux800)
    expect(getDataBlock(0x0700)).toEqual(data)
  } finally {
    resetBlockSwitches()
  }
})

test("memory block skips pages that are not writable", () => {
  memorySetForTests()
  try {
    memGet(0xC082)  // ROM, bank-switched RAM write protected
    const before = memory.slice(0xC000, RamWorksMemoryStart)
    const data = blockData()
    // Unaligned block: only $BF80-$BFFF is RAM, the rest is $C0xx/$C1xx.
    setMemoryBlock(0xBF80, data)
    expect(memory.slice(0xBF80, 0xC000)).toEqual(data.slice(0, 128))
    // Write-protected bank-switched RAM and ROM.
    setMemoryBlock(0xDF00, data)
    setMemoryBlock(0xFF00, data)
    expect(memory.slice(0xC000, RamWorksMemoryStart)).toEqual(before)
    // A block that starts in slot ROM still writes its RAM part.
    memGet(0xC083)
    memGet(0xC083)  // read/write RAM, bank 2
    setMemoryBlock(0xCF00, data)
    expect(readAsCPU(0xD000, 256)).toEqual(data.slice(256))
  } finally {
    resetBlockSwitches()
  }
})

test("memory block wraps from $FFFF to $0000", () => {
  memorySetForTests()
  try {
    memGet(0xC083)
    memGet(0xC083)  // read/write RAM, bank 2
    const romArea = memory.slice(0x10000, RamWorksMemoryStart)
    const data = blockData()
    setMemoryBlock(0xFF00, data)
    expect(readAsCPU(0xFF00, 256)).toEqual(data.slice(0, 256))
    expect(memory.slice(0, 0x100)).toEqual(data.slice(256))
    expect(getDataBlock(0xFF00)).toEqual(data)
    expect(memory.slice(0x10000, RamWorksMemoryStart)).toEqual(romArea)
  } finally {
    resetBlockSwitches()
  }
})

test("an empty slot's $C0n0 I/O returns the floating bus on the Apple II+", () => {
  doSetRom("APPLE2P")
  memoryReset()
  try {
    clearSlot(3)
    setFloatingBus(0xA0)
    expect(memGet(0xC0B6)).toBe(0xA0)
    setFloatingBus(0x5A)
    expect(memGet(0xC0B0)).toBe(0x5A)
    // A card in the slot still answers its own I/O.
    setSlotIOCallback(3, () => 0x42)
    expect(memGet(0xC0B6)).toBe(0x42)
  } finally {
    clearSlot(3)
    doSetRom("APPLE2EE")
    memoryReset()
  }
})

// The IIgs VGC hands each scanline to either the SHR generator or the Mega II one,
// so a raster program can drop $C029 bit 7 for the tail of a field: the XMAS Demo
// does exactly that to show its classic-text scroller under the SHR logo. The seal
// at the refresh boundary has to run for such a field too - if it does not, the UI
// keeps re-posting a single frozen refresh and everything that moves inside the
// picture (snow, stars, the scrolling marquee, a mouse-selected band) stands still.
const SHR_BEAM_LINES = 192

const fillShrWindow = (value: number) => {
  for (let i = 0; i < 0x8000; i++) megaIIAux[0x2000 + i] = value
}

test("a IIgs refresh whose tail is IIe scanlines is still sealed for display", () => {
  setIsTesting()
  memoryReset()
  resetSoftSwitches()
  doSetRom("APPLE2GS")
  try {
    resetShrBeamFrame()
    fillShrWindow(0xAA)
    SWITCHES.NEWVIDEO.isSet = true
    for (let line = 0; line < SHR_BEAM_LINES - 1; line++) captureShrBeamLine(line)
    // $C029 bit 7 goes away under the logo: the last scanlines are the Mega II's.
    SWITCHES.NEWVIDEO.isSet = false
    captureShrBeamLine(SHR_BEAM_LINES - 1)
    // Anything written now is live memory, not what the beam drew this refresh.
    fillShrWindow(0x55)
    beginShrFrame()

    expect(isIigsShrFrameActive()).toBe(true)
    // The display is the sealed picture, not the live window.
    expect(getShrCompletedDisplay()[0]).toBe(0xAA)
    // 200 rows, of which the last two were drawn by the IIe scanner.
    const rowMode = getShrRowMode()
    expect(rowMode.length).toBe(200)
    // 200 rows: the visible lines were drawn by the SHR scanner except the last,
    // which the Mega II drew. Rows 192-199 are scanned inside VBL, so nothing
    // captured them this refresh and they stay marked as not-SHR.
    expect(rowMode.length).toBe(200)
    expect(rowMode.subarray(0, 191).every((v) => v === 1)).toBe(true)
    expect(rowMode[191]).toBe(0)
    expect(rowMode.subarray(192).every((v) => v === 0)).toBe(true)
  } finally {
    SWITCHES.NEWVIDEO.isSet = false
    resetShrBeamFrame()
    doSetRom("APPLE2EE")
    memoryReset()
  }
})

test("a IIgs refresh with no SHR scanlines puts the IIe picture back on screen", () => {
  setIsTesting()
  memoryReset()
  resetSoftSwitches()
  doSetRom("APPLE2GS")
  try {
    resetShrBeamFrame()
    fillShrWindow(0xAA)
    SWITCHES.NEWVIDEO.isSet = true
    for (let line = 0; line < SHR_BEAM_LINES; line++) captureShrBeamLine(line)
    beginShrFrame()
    expect(isIigsShrFrameActive()).toBe(true)

    // A refresh with no SHR scanlines at all (the demo's setup pass): the picture
    // is the Mega II one, so the previous SHR frame must not stay on screen.
    SWITCHES.NEWVIDEO.isSet = false
    for (let line = 0; line < SHR_BEAM_LINES; line++) captureShrBeamLine(line)
    fillShrWindow(0x55)
    beginShrFrame()

    expect(isIigsShrFrameActive()).toBe(false)
    expect(getShrCompletedDisplay()[0]).toBe(0x55)
  } finally {
    SWITCHES.NEWVIDEO.isSet = false
    resetShrBeamFrame()
    doSetRom("APPLE2EE")
    memoryReset()
  }
})

// The IIgs border is not a decoration: $C034's low nibble is the border colour and
// a raster program paints it by writing that register at dot-timed positions while
// the beam is in the rows after the picture. The XMAS Demo draws its menu marquee
// there (~300 stores per refresh across the bottom border rows), so the capture has
// to keep the colour that is on the wire for every video cycle of those rows and
// hand the completed refresh to the renderer at the boundary - if it does not, the
// marquee is invisible no matter what the guest draws.
const BORDER_SAMPLES_PER_ROW = 65

test("a IIgs border refresh keeps the $C034 colour written at each beam position", () => {
  setIsTesting()
  memoryReset()
  resetSoftSwitches()
  doSetRom("APPLE2GS")
  try {
    resetShrBeamFrame()
    // Paint 0x0F from video cycle 200 to 260 (the demo's band starts in the first
    // bottom-border row at three-cycles-per-write spacing), then black again.
    noteBorderColorWrite(0x0f, 200)
    noteBorderColorWrite(0x00, 260)
    // Nothing is handed to the renderer while the refresh is still being scanned.
    expect(getBorderDisplay().every((v) => v === 0)).toBe(true)

    // The video refresh boundary seals the refresh that just ended.
    beginShrFrame()
    const display = getBorderDisplay()
    expect(display.length).toBe(262 * BORDER_SAMPLES_PER_ROW)
    expect(display[199]).toBe(0x00)
    expect(display[200]).toBe(0x0f)
    expect(display[259]).toBe(0x0f)
    expect(display[260]).toBe(0x00)
    // The colour ran to the end of the sealed refresh, not just to the last write.
    expect(display[display.length - 1]).toBe(0x00)
  } finally {
    resetShrBeamFrame()
    doSetRom("APPLE2EE")
    memoryReset()
  }
})

test("a IIgs border refresh starts already carrying the colour left on the wire", () => {
  setIsTesting()
  memoryReset()
  resetSoftSwitches()
  doSetRom("APPLE2GS")
  try {
    resetShrBeamFrame()
    // Set a colour late in one refresh, then never change it: the colour runs to
    // the end of that refresh and the next one starts already carrying it (the
    // register did not reset), which is what a demo relying on a painted border
    // sees. Sealing the second refresh shows it carried across the boundary.
    noteBorderColorWrite(0x0c, 1000)
    beginShrFrame()
    noteBorderColorWrite(0x0c, 10)
    beginShrFrame()
    expect(getBorderDisplay().every((v) => v === 0x0c)).toBe(true)
  } finally {
    resetShrBeamFrame()
    doSetRom("APPLE2EE")
    memoryReset()
  }
})

test("reading IIgs CLEARINT drops the latched CPU IRQ line", () => {
  setIsTesting()
  memoryReset()
  resetSoftSwitches()
  doSetRom("APPLE2GS")
  const previousCpu = (globalThis as any).cpu
  const clearIrq = jest.fn()
  try {
    iigsClearInterrupts()
    ;(globalThis as any).cpu = { clearIrq }
    memSet(0xC041, 0x08)
    iigsSignalVbl()
    expect(iigsInterruptPending()).toBe(true)
    clearIrq.mockClear()
    memGet(0xC047)
    expect(iigsInterruptPending()).toBe(false)
    expect(clearIrq).toHaveBeenCalledTimes(1)
  } finally {
    if (previousCpu === undefined) delete (globalThis as any).cpu
    else (globalThis as any).cpu = previousCpu
    iigsClearInterrupts()
    doSetRom("APPLE2EE")
    memoryReset()
  }
})

// The X-MAS Demo's split-demo card paints its bottom-border bars from a routine
// whose first write of a refresh is not always behind its last write of the
// previous one (the bar row moves with the animation), so the old "a backward
// write is a refresh boundary" rule republished the previous picture on those
// refreshes: the five thin red bars held a frame and then jumped, which reads as
// flicker at every CPU speed. Sealing at the refresh boundary publishes every
// refresh exactly once, whatever order the writes came in.
test("a IIgs border refresh is published at the refresh boundary even when its first write is ahead of the previous refresh's last write", () => {
  setIsTesting()
  memoryReset()
  resetSoftSwitches()
  doSetRom("APPLE2GS")
  try {
    resetShrBeamFrame()
    // Refresh 1: one red band cell at scan 300.
    noteBorderColorWrite(0x01, 300)
    noteBorderColorWrite(0x00, 400)
    beginShrFrame()
    expect(getBorderDisplay()[300]).toBe(0x01)
    expect(getBorderDisplay()[450]).toBe(0x00)
    // Refresh 2: the band moved forward (500 is ahead of refresh 1's last write).
    noteBorderColorWrite(0x01, 500)
    noteBorderColorWrite(0x00, 600)
    beginShrFrame()
    const display = getBorderDisplay()
    expect(display[300]).toBe(0x00)
    expect(display[499]).toBe(0x00)
    expect(display[500]).toBe(0x01)
    expect(display[599]).toBe(0x01)
    expect(display[600]).toBe(0x00)
  } finally {
    resetShrBeamFrame()
    doSetRom("APPLE2EE")
    memoryReset()
  }
})
