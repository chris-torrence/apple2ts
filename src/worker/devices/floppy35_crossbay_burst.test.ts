// Regression for a bay switch in the middle of a 3.5" async write burst.
//
// The Sony bays share one logic state sequencer, one async shift register and
// one handshake register (gssquared IWM2 keeps them as single members). A fast
// copier working both bays can therefore select the other drive while the byte
// it just queued is still shifting. Real hardware only clocks that byte while
// the bay that queued it is selected, so the bits have to land on that bay's
// own media; clocking them into the drive that happens to be selected next
// scribbles on the other disk. ZZ Copy 2.21's super-fastcopy does exactly this
// and its target track then stops decoding, which the guest reports as a write
// error that drops ROM 03 into the monitor (ProDOS 8 system death).
import { testWithFixtures } from "../../test/fixture_test"
import {
  encodeSector62,
} from "./floppy35"
import {
  doSetEmuDriveNewData,
  getDriveBitstreamByIndex,
  getDriveDataByIndex,
  getDriveStateByIndex,
} from "./drivestate"
import { doSetMachineName } from "../motherboard"
import { iigsSetIwmEnable35, memGet24, memSet24 } from "../memory"
import { iwmFlushWrites35, iwmResetTiming } from "./diskdata"
import { s6502 } from "../instructions"
import { setIsTesting } from "../worker2main"
import * as fs from "fs"

const DISK_PATH = process.env.GS_FLOPPY35_PATH || "C:\\dev\\emu\\ap2\\mcs.2mg"

const readByteAt = (stream: Uint8Array, bit: number) => {
  let byte = 0
  for (let b = 0; b < 8; b++) {
    byte = (byte << 1) | ((stream[bit >> 3] >> (7 - (bit & 7))) & 1)
    bit++
  }
  return byte
}

const findBitPattern = (stream: Uint8Array, fromBit: number, toBit: number, pattern: number[]) => {
  for (let bit = fromBit; bit + pattern.length * 8 <= toBit; bit++) {
    let match = true
    for (let i = 0; i < pattern.length; i++) {
      if (readByteAt(stream, bit + i * 8) !== pattern[i]) { match = false; break }
    }
    if (match) return bit
  }
  return -1
}

const mount = (index: number, drive: number, filename: string, data: Uint8Array) =>
  doSetEmuDriveNewData({
    index, hardDrive: false, drive, filename, status: "",
    motorRunning: false, diskHasChanges: false, isWriteProtected: false,
    diskData: data, lastAppleWriteTime: 0, cloudData: null,
    writableFileHandle: null, lastLocalFileWriteTime: 0,
  } as DriveProps)

testWithFixtures(DISK_PATH)("a bay switch mid-burst keeps the byte on its own disk", () => {
  setIsTesting()
  doSetMachineName("APPLE2GS")
  const data = new Uint8Array(fs.readFileSync(DISK_PATH))

  // Both bays get the same media so any cross-talk shows up as a difference.
  expect(mount(4, 1, "bay1.2mg", new Uint8Array(data))).toBe(true)
  expect(mount(5, 2, "bay2.2mg", new Uint8Array(data))).toBe(true)
  const ds4 = getDriveStateByIndex(4)
  const ds5 = getDriveStateByIndex(5)
  const stream4 = getDriveBitstreamByIndex(4)
  const stream5 = getDriveBitstreamByIndex(5)
  expect(ds4.is35).toBe(true)
  expect(ds5.is35).toBe(true)
  const idleStream5 = new Uint8Array(stream5)

  // Track 0 side 0, first data field: the sector the burst rewrites.
  const trackStartBit = ds4.trackStart[0] * 8
  const trackEndBit = trackStartBit + ds4.trackNbits[0]
  const addressBit = findBitPattern(stream4, trackStartBit, trackEndBit, [0xD5, 0xAA, 0x96])
  expect(addressBit).toBeGreaterThanOrEqual(0)
  const dataBit = findBitPattern(stream4, addressBit + 11 * 8, trackEndBit, [0xD5, 0xAA, 0xAD])
  expect(dataBit).toBeGreaterThanOrEqual(0)
  const sectorNibble = readByteAt(stream4, dataBit + 24)

  const buffer = new Uint8Array(524)
  for (let i = 12; i < 524; i++) buffer[i] = (i * 5 + 1) & 0xFF
  const field = [0xD5, 0xAA, 0xAD, sectorNibble, ...Array.from(encodeSector62(buffer)), 0xDE, 0xAA, 0xFF]

  // 3.5" async-write mode the way the ROM sets it up (MODE.H/Q6 on, ENABLE on),
  // drive 1 selected ($C0EA).
  iigsSetIwmEnable35(true)
  ds4.spindleOn = true
  ds5.spindleOn = true
  memGet24(0xC0EA)
  memSet24(0xC0ED, 0)
  memSet24(0xC0EF, 0xFF)
  memSet24(0xC0E9, 0)
  iwmResetTiming()
  ds4.quarterTrack = 0
  ds4.trackLocation = dataBit - trackStartBit

  const handshake = () => memGet24(0xC0EC) & 0xFF
  for (let i = 0; i < field.length; i++) {
    let guard = 0
    while ((handshake() & 0x80) === 0 && guard++ < 64) s6502.cycleCount += 6
    expect(guard).toBeLessThan(64)
    s6502.cycleCount += 4
    memSet24(0xC0ED, field[i])
    if (i === 10 && process.env.GS_CROSSBAY_SWITCH !== "0") {
      // The copier turns to its source bay right after queueing this byte, so
      // eleven bits of it (nine data bits plus the high start bit) are still
      // held by the shared LSS when select changes.
      memGet24(0xC0EB)
      expect(ds5.enable35).toBe(true)
      for (let k = 0; k < 8; k++) {
        s6502.cycleCount += 6
        memGet24(0xC0EC)
      }
      memGet24(0xC0EA)
      expect(ds4.enable35).toBe(true)
    }
  }
  // Wait for the shift register to empty, like the ROM's final BSS poll.
  let guard = 0
  while ((handshake() & 0x40) !== 0 && guard++ < 64) s6502.cycleCount += 6
  expect(guard).toBeLessThan(64)

  iwmFlushWrites35(4)
  iwmFlushWrites35(5)

  // Bay 2's media was only read during the detour: not one bit of it may
  // differ, and it must not be reported as written. (The bay-1 field itself may
  // be damaged: hardware stops the LSS while the other bay owns /ENBL, so the
  // pause opens a gap in the middle of a byte. The guest must wait for the
  // handshake before switching; what this test pins down is that the emulator
  // must never paper over such a switch by writing the byte into bay 2.)
  expect(ds5.diskHasChanges).toBe(false)
  expect(Array.from(stream5)).toEqual(Array.from(idleStream5))
  expect(Array.from(getDriveDataByIndex(5))).toEqual(Array.from(data))
})
