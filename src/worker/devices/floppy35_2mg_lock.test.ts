import {
  doSetEmuDriveNewData,
  getDriveDataByIndex,
  getDriveStateByIndex,
} from "./drivestate"
import { iigsSetIwmEnable35, memGet24, memSet24 } from "../memory"
import { iwmGetSense35, iwmResetTiming, iwmStepHead } from "./diskdata"
import { getFloppy35PayloadInfo } from "./floppy35"
import { doSetMachineName } from "../motherboard"
import { s6502 } from "../instructions"
import { setIsTesting } from "../worker2main"
import { is2ImgWriteProtected } from "../../common/utility"
import * as fs from "fs"

// A 2IMG container's flags word ($10, little-endian) carries the media lock in
// bit 31. Copiers check the slot-5 drive's "disk locked" status selector ($3)
// before writing, so a locked .2mg has to answer write-protected there and has
// to refuse writes; otherwise ZZ Copy writes all over an image the user mounted
// read-only.
const DISK_PATH = process.env.GS_FLOPPY35_LOCK_PATH || "C:\\dev\\emu\\ap2\\mcs.2mg"
const testWithDisk = fs.existsSync(DISK_PATH) ? test : test.skip

const lockedImage = () => {
  const data = new Uint8Array(fs.readFileSync(DISK_PATH))
  expect(Array.from(data.subarray(0, 4))).toEqual([0x32, 0x49, 0x4d, 0x47])
  data[0x13] |= 0x80 // bit 31 of the little-endian flags word
  return data
}

const mount35 = (data: Uint8Array, filename: string) => {
  expect(doSetEmuDriveNewData({
    index: 4, hardDrive: false, drive: 1, filename, status: "",
    motorRunning: false, diskHasChanges: false, isWriteProtected: false,
    diskData: data, lastAppleWriteTime: 0, cloudData: null,
    writableFileHandle: null, lastLocalFileWriteTime: 0,
  } as DriveProps)).toBe(true)
}

// Selector $3 is CA0=1, CA1=0, CA2=0, SEL=1: 0 = disk write-protected,
// 1 = writable. LSTRB stays low so this only selects a status function.
const senseLocked = () => {
  iwmStepHead(4, 6, true) // LSTRB low
  iwmStepHead(4, 1, true) // CA0 on
  iwmStepHead(4, 2, true) // CA1 off
  iwmStepHead(4, 4, true) // CA2 off
  return iwmGetSense35(4, 1)
}

testWithDisk("2IMG flags bit 31 mounts as write-protected slot-5 media", () => {
  setIsTesting()
  doSetMachineName("APPLE2GS")
  const locked = lockedImage()
  expect(is2ImgWriteProtected(locked)).toBe(true)
  expect(getFloppy35PayloadInfo(locked).size).toBe(800 * 1024)

  mount35(locked, "locked.2mg")
  const ds = getDriveStateByIndex(4)
  expect(ds.is35).toBe(true)
  expect(ds.isWriteProtected).toBe(true)
  expect(senseLocked()).toBe(0)

  // The write path takes the protect sensor into account: no recorded bits.
  iigsSetIwmEnable35(true)
  ds.spindleOn = true
  memSet24(0xC0ED, 0)
  iwmResetTiming()
  const before = new Uint8Array(getDriveDataByIndex(4))
  const handshake = () => memGet24(0xC0EC) & 0xFF
  for (const byte of [0xD5, 0xAA, 0xAD, 0x96, 0xFF, 0xFF, 0xFF]) {
    let guard = 0
    while ((handshake() & 0x80) === 0 && guard++ < 64) s6502.cycleCount += 6
    s6502.cycleCount += 4
    memSet24(0xC0ED, byte)
  }
  s6502.cycleCount += 600
  handshake()
  expect(Array.from(getDriveDataByIndex(4))).toEqual(Array.from(before))
})

testWithDisk("a .2mg without the lock flag stays writable", () => {
  setIsTesting()
  doSetMachineName("APPLE2GS")
  const unlocked = new Uint8Array(fs.readFileSync(DISK_PATH))
  expect(is2ImgWriteProtected(unlocked)).toBe(false)

  mount35(unlocked, "writable.2mg")
  const ds = getDriveStateByIndex(4)
  expect(ds.isWriteProtected).toBe(false)
  expect(senseLocked()).toBe(1)
})