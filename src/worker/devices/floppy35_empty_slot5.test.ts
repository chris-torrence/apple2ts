import { doSetEmuDriveNewData, getDriveStateByIndex } from "./drivestate"
import { iwmGetSense35, iwmStepHead } from "./diskdata"
import { doSetMachineName } from "../motherboard"
import { setIsTesting } from "../worker2main"
import * as fs from "fs"

// gssquared's IWM2 builds both slot-5 3.5" mechanisms up front
// (drives[1][0] and drives[1][1]), and so does a real IIgs with the external
// drive plugged in. The status table therefore has to answer for an empty bay:
// $F = 0 (drive installed) and $1 = 1 (no disk). If an empty bay reports "no
// drive", ZZ Copy's INSERT TARGET screen only offers drive 1 and forces the
// single-drive swap; it also never lets the user put the target in bay 2 and
// copy straight across. Media decoding still overrides is35 for a 5.25" image.
const DISK_PATH = process.env.GS_FLOPPY35_EMPTY_PATH || "C:\\dev\\emu\\ap2\\mcs.2mg"
const testWithDisk = fs.existsSync(DISK_PATH) ? test : test.skip

const select = (index: number, ca0: number, ca1: number, ca2: number, hdsel: number) => {
  iwmStepHead(index, 6, true) // LSTRB low: select only, do not strobe a control
  iwmStepHead(index, ca0 ? 1 : 0, true)
  iwmStepHead(index, ca1 ? 3 : 2, true)
  iwmStepHead(index, ca2 ? 5 : 4, true)
  return iwmGetSense35(index, hdsel)
}

test("both IIgs slot-5 bays are Sony mechanisms even when empty", () => {
  setIsTesting()
  doSetMachineName("APPLE2GS")

  for (const index of [4, 5]) {
    const ds = getDriveStateByIndex(index)
    expect(ds.is35).toBe(true)
    expect(ds.diskInPlace).toBe(false)
    expect(select(index, 0, 0, 0, 1)).toBe(1) // $1 disk in place: no disk
    expect(select(index, 1, 0, 0, 0)).toBe(1) // $2 stepping: not stepping
    expect(select(index, 1, 0, 0, 1)).toBe(1) // $3 disk locked: no media -> unblocked sensor, writable
    expect(select(index, 1, 1, 1, 1)).toBe(0) // $F drive installed
  }
})

testWithDisk("media inserted into either bay still answers as 3.5\" media", () => {
  setIsTesting()
  doSetMachineName("APPLE2GS")
  for (const index of [4, 5]) {
    const data = new Uint8Array(fs.readFileSync(DISK_PATH))
    expect(doSetEmuDriveNewData({
      index, hardDrive: false, drive: index === 4 ? 1 : 2, filename: `Disk${index}.2mg`,
      status: "", motorRunning: false, diskHasChanges: false,
      isWriteProtected: false, diskData: data, lastAppleWriteTime: 0,
      cloudData: null, writableFileHandle: null, lastLocalFileWriteTime: 0,
    } as DriveProps)).toBe(true)
    const ds = getDriveStateByIndex(index)
    expect(ds.is35).toBe(true)
    expect(ds.diskInPlace).toBe(true)
    expect(select(index, 0, 0, 0, 1)).toBe(0) // disk in place
    expect(select(index, 1, 1, 1, 1)).toBe(0) // drive installed
  }
})