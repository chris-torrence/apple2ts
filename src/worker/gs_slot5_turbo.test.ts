import { testWithFixtures } from "../test/fixture_test"
import {
  doSetMachineName,
  doSetRunMode,
  doSetSpeedMode,
  getIigsBeamFrameCount,
  gsSlot5TurboFrameCountForTesting,
  resetCpuSpeedForTesting,
  resetGsSlot5TurboForTesting,
  setGsDiskLoadAccelerationForTesting,
  setGsSlot5TurboPacerForTesting,
  setIigsSpeedRegister,
} from "./motherboard"
import {
  getDriveDataByIndex,
  doSetEmuDriveNewData,
  getDriveBitstreamByIndex,
  getDriveStateByIndex,
} from "./devices/drivestate"
import {
  IIGS_28_CYCLES_PER_REFRESH,
  getIigs35MediaTurboForTesting,
  getShr,
  iigsDiskBitCellCycles35ForTesting,
  setIigsRomVersion,
} from "./memory"
import { decodeFloppy35Track, floppy35SectorOffset } from "./devices/floppy35"
import { RUN_MODE } from "../common/utility"
import { setIsTesting } from "./worker2main"
import * as fs from "fs"

// IIgs slot-5 (built-in Sony 3.5") disk speed. Two independent pieces keep a
// slot-5 load from being *slower* than the machine is set to be:
//
//  1. Media turbo (memory.ts iigs35MediaTurbo): the bit cell is a fixed span of
//     CPU cycles (the 2.8 MHz reference), not of wall time, so the guest's
//     cycles-per-byte budget is the same at every Settings speed while the
//     drive's wall time scales with the selection. 2.8 MHz stays hardware
//     faithful (2 us per cell); 1.02 MHz becomes slow-but-working, where a 2 us
//     cell simply outran the CPU; 7.1/14.3/40 MHz clock the disk faster instead
//     of spending 2.5x-14x as long in wall time on the same bytes.
//  2. Run-loop turbo pacer (motherboard.ts): at 2.8 MHz no media trick can help,
//     the copy really is 63 s of machine time, so the pacer spends a busy
//     drive's wall wait in whole frames (each one an ordinary refresh) and the
//     same load finishes in a fraction of the wall time.

const DISK_PATH = process.env.GS_FLOPPY35_BOOT_PATH || "C:\\dev\\emu\\ap2\\SystemDisk.2mg"
const IMAGE_OFFSET = 64 // 2MG header
const CELL_28 = (IIGS_28_CYCLES_PER_REFRESH / 17030) * (16 / 8)

const mountSystemDisk = () => {
  const data = new Uint8Array(fs.readFileSync(DISK_PATH))
  expect(doSetEmuDriveNewData({
    index: 4, hardDrive: false, drive: 1, filename: "SystemDisk.2mg", status: "",
    motorRunning: false, diskHasChanges: false, isWriteProtected: false,
    diskData: data, lastAppleWriteTime: 0, cloudData: null,
    writableFileHandle: null, lastLocalFileWriteTime: 0,
  } as DriveProps)).toBe(true)
  const ds = getDriveStateByIndex(4)
  expect(ds.is35).toBe(true)
  return ds
}

// The Finder desktop is drawn in SHR with several palettes; the boot splash
// holds one SCB value across all 200 rows until GS/OS takes over.
const desktopIsUp = () => {
  const shr = getShr()
  const scbs = new Set<number>()
  for (let y = 0; y < 200; y++) scbs.add(shr[0x7d00 + y])
  return scbs.size >= 5
}

// Everything the guest wrote must still decode off the media: every sector field
// still equals the block image, so the faster clock did not drop or corrupt bits.
const expectMediaIntact = (ds: ReturnType<typeof getDriveStateByIndex>) => {
  const stream = getDriveBitstreamByIndex(4)
  const image = getDriveDataByIndex(4)
  let mismatched = 0
  for (let t = 0; t < 160; t++) {
    const nbits = ds.trackNbits[t], start = ds.trackStart[t]
    if (!nbits || !start) continue
    for (const s of decodeFloppy35Track(stream, start, nbits)) {
      const at = IMAGE_OFFSET + floppy35SectorOffset(t >> 1, s.sector, t & 1) * 512
      for (let i = 0; i < 512; i++) {
        if (s.data[i] !== image[at + i]) { mismatched++; break }
      }
    }
  }
  expect(mismatched).toBe(0)
}

const tick = () => jest.advanceTimersByTime(17)

// Boot GS/OS from the slot-5 SystemDisk at the given Settings speed with the
// browser disk acceleration (media turbo + pacer) on, and report how the run
// loop paced it: the most frames a single 16.7 ms tick carried, and how many
// ticks it took to reach the Finder.
const bootToFinder = (speedMode: number, maxTicks: number) => {
  jest.useFakeTimers()
  setIsTesting()
  try {
    setIigsRomVersion("01")
    doSetMachineName("APPLE2GS")
    doSetSpeedMode(speedMode)
    setGsDiskLoadAccelerationForTesting(true)
    resetGsSlot5TurboForTesting()
    const ds = mountSystemDisk()

    doSetRunMode(RUN_MODE.NEED_BOOT)
    doSetRunMode(RUN_MODE.RUNNING, false)

    let maxFramesPerTick = 0
    let desktopFrame = -1
    for (let ticks = 0; ticks < maxTicks; ticks++) {
      const framesBefore = getIigsBeamFrameCount()
      tick()
      maxFramesPerTick = Math.max(maxFramesPerTick, getIigsBeamFrameCount() - framesBefore)
      if (desktopIsUp()) { desktopFrame = getIigsBeamFrameCount(); break }
    }
    // Check the pacer gives the wall clock back when it is switched off: this is
    // the disk-acceleration setting the faithful tests and pre-turbo builds run
    // with, so a busy drive must not be fast-forwarded then.
    setGsDiskLoadAccelerationForTesting(false)
    const idleStart = getIigsBeamFrameCount()
    for (let i = 0; i < 30; i++) tick()
    const gatedFrames = getIigsBeamFrameCount() - idleStart

    return { desktopFrame, maxFramesPerTick, gatedFrames, ds }
  } finally {
    doSetRunMode(RUN_MODE.PAUSED, false)
    setGsDiskLoadAccelerationForTesting(false)
    resetCpuSpeedForTesting()
    jest.useRealTimers()
  }
}

// Boot with the media turbo on but the pacer off: the same guest timeline as
// the turbo boot, paced one refresh per tick, for comparison.
const bootToFinderPacerOff = (speedMode: number, maxTicks: number) => {
  jest.useFakeTimers()
  setIsTesting()
  try {
    setIigsRomVersion("01")
    doSetMachineName("APPLE2GS")
    doSetSpeedMode(speedMode)
    setGsDiskLoadAccelerationForTesting(true)
    setGsSlot5TurboPacerForTesting(false)
    mountSystemDisk()
    doSetRunMode(RUN_MODE.NEED_BOOT)
    doSetRunMode(RUN_MODE.RUNNING, false)
    let maxFramesPerTick = 0
    let desktopFrame = -1
    for (let ticks = 0; ticks < maxTicks; ticks++) {
      const framesBefore = getIigsBeamFrameCount()
      tick()
      maxFramesPerTick = Math.max(maxFramesPerTick, getIigsBeamFrameCount() - framesBefore)
      if (desktopIsUp()) { desktopFrame = getIigsBeamFrameCount(); break }
    }
    return { desktopFrame, maxFramesPerTick }
  } finally {
    doSetRunMode(RUN_MODE.PAUSED, false)
    setGsSlot5TurboPacerForTesting(true)
    setGsDiskLoadAccelerationForTesting(false)
    resetCpuSpeedForTesting()
    jest.useRealTimers()
  }
}

testWithFixtures(DISK_PATH)(
  "slot-5 bit cell is a span of CPU cycles, not of wall time, with the turbo on",
  () => {
    jest.useFakeTimers()
    setIsTesting()
    try {
      doSetMachineName("APPLE2GS")
      mountSystemDisk() // a 3.5" image declares the 2 us cell (optimalTiming 16)
      setIigsSpeedRegister(0x80)

      // Load acceleration off (the jest default): the faithful 2 us cell, spelled
      // through the effective CPU clock. It stretches exactly as the speed
      // setting does, which is what made 7.1/14.3 MHz take 2.5x/5x as long.
      setGsDiskLoadAccelerationForTesting(false)
      expect(getIigs35MediaTurboForTesting()).toBe(false)
      doSetSpeedMode(1)
      expect(iigsDiskBitCellCycles35ForTesting(4)).toBeCloseTo(CELL_28, 5)
      doSetSpeedMode(2)
      expect(iigsDiskBitCellCycles35ForTesting(4) / CELL_28).toBeCloseTo(118486 / 46727, 4)
      doSetSpeedMode(3)
      expect(iigsDiskBitCellCycles35ForTesting(4) / CELL_28).toBeCloseTo(238640 / 46727, 4)
      // $C036 slow mode: a 2 us cell really is two of the 1.02 MHz cycles.
      setIigsSpeedRegister(0x00)
      doSetSpeedMode(1)
      expect(iigsDiskBitCellCycles35ForTesting(4)).toBeCloseTo(2, 5)
      setIigsSpeedRegister(0x80)

      // Browser disk acceleration on (the turbo): one cell is always the same
      // number of CPU cycles, so 8 bits still cost the ~44 cycles the ROM's 3.5"
      // reader needs for a byte, whatever clock the machine is set to.
      setGsDiskLoadAccelerationForTesting(true)
      expect(getIigs35MediaTurboForTesting()).toBe(true)
      for (const mode of [0, 1, 2, 3, 4]) {
        doSetSpeedMode(mode)
        expect(iigsDiskBitCellCycles35ForTesting(4)).toBeCloseTo(CELL_28, 5)
      }
      // A guest that drops the CPU clock mid-transfer ($C036 slow mode) keeps the
      // same budget too: it would otherwise wait 8x longer than the media takes.
      setIigsSpeedRegister(0x00)
      doSetSpeedMode(1)
      expect(iigsDiskBitCellCycles35ForTesting(4)).toBeCloseTo(CELL_28, 5)
    } finally {
      setIigsSpeedRegister(0x80)
      setGsDiskLoadAccelerationForTesting(false)
      resetCpuSpeedForTesting()
      jest.useRealTimers()
    }
  }, 900000)

// The default setting: the media clock is already hardware faithful (2 us), so
// the gain here is purely the pacer - the same guest frames, spent in fewer
// 16.7 ms wall ticks - and it must not slow down or shift the boot: the desktop
// has to come up after the same emulated frames as with the pacer off.
testWithFixtures(DISK_PATH)(
  "SystemDisk boots from slot 5 at 2.8 MHz with the run-loop turbo pacer",
  () => {
    const pacerOff = bootToFinderPacerOff(1, 8000)
    const turbo = bootToFinder(1, 8000)
    expect(turbo.desktopFrame).toBeGreaterThan(0)
    // Without the pacer, a tick carries one refresh (two at most when the frame
    // clock catches up on the 17 ms fake timer); with it, whole frames at a time.
    expect(pacerOff.maxFramesPerTick).toBeLessThanOrEqual(2)
    // Same guest timeline: the pacer changes pacing only, so the desktop shows
    // up after the same number of emulated refreshes (to tick granularity).
    expect(Math.abs(turbo.desktopFrame - pacerOff.desktopFrame)).toBeLessThanOrEqual(4)
    expect(turbo.maxFramesPerTick).toBeGreaterThanOrEqual(3)
    expect(gsSlot5TurboFrameCountForTesting()).toBeGreaterThan(0)
    // Frames the run loop had to leave unbatched because the beam was too close
    // to the next interrupt boundary. It stays a couple of frames per boot; the
    // exact count moves by one when the interrupt-level sync changes how early a
    // batch notices $C04x, so pin the small range rather than one number.
    expect(turbo.gatedFrames).toBeGreaterThanOrEqual(30)
    expect(turbo.gatedFrames).toBeLessThanOrEqual(32)
    expectMediaIntact(turbo.ds)
  }, 900000)

// A Zip GSX setting: the media turbo clocks the drive 5x faster in machine time,
// so the desktop has to come up in a small fraction of the faithful boot's 4200
// frame budget while every sector field still decodes to the block image.
testWithFixtures(DISK_PATH)(
  "SystemDisk boots from slot 5 at 14.3 MHz with the media turbo, and the media stays intact",
  () => {
    const r = bootToFinder(3, 6000)
    expect(r.desktopFrame).toBeGreaterThan(0)
    expect(r.desktopFrame).toBeLessThan(1600)
    expect(r.maxFramesPerTick).toBeGreaterThanOrEqual(2)
    expect(r.gatedFrames).toBe(30)
    expectMediaIntact(r.ds)
  }, 900000)

// The same boot at the "1.02 MHz (Normal IIe)" setting. A 2 us bit cell outruns
// that CPU budget outright (the driver never gets a byte before the next one
// arrives), so this boot could not reach the desktop at all before the media
// clock followed the machine. It is slower in wall time by construction, but it
// works and still decodes to the same image.
testWithFixtures(DISK_PATH)(
  "SystemDisk boots from slot 5 at 1.02 MHz with the media turbo (a 2 us cell cannot)",
  () => {
    const r = bootToFinder(0, 30000)
    expect(r.desktopFrame).toBeGreaterThan(0)
    expect(r.gatedFrames).toBe(30)
    expectMediaIntact(r.ds)
  }, 900000)
