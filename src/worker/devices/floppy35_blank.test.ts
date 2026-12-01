import * as fs from "fs"
import { doSetEmuDriveNewData, getDriveDataByIndex, getDriveStateByIndex } from "./drivestate"
import { doSetMachineName, doSetRunMode, doSetSpeedMode, resetCpuSpeedForTesting } from "../motherboard"
import { getTextPageAsString } from "../memory"
import { setIsTesting } from "../worker2main"
import { getFloppy35PayloadInfo } from "./floppy35"
import { RUN_MODE } from "../../common/utility"

// "Insert Blank Disk" on the IIgs slot-5 bays inserts this 800 KB ProDOS 2IMG
// (see src/ui/devices/disk/blankdisk.ts). It has to mount as 3.5" media so the
// drive panel keeps showing blank.2mg in S5 instead of rerouting the image, and
// it carries the same ProDOS 2.4.3 startup volume as the 5.25" blank.woz so the
// bay still boots to Applesoft and can hold files.
const DISK_PATH = "public/disks/blank.2mg"

const mountBlank = () => doSetEmuDriveNewData({
  index: 4, hardDrive: false, drive: 1, filename: "blank.2mg", status: "",
  motorRunning: false, diskHasChanges: false, isWriteProtected: false,
  diskData: new Uint8Array(fs.readFileSync(DISK_PATH)),
  lastAppleWriteTime: 0, cloudData: null,
  writableFileHandle: null, lastLocalFileWriteTime: 0,
} as DriveProps)

test("the bundled blank 3.5\" disk mounts as 1600 writable blocks", () => {
  setIsTesting()
  doSetMachineName("APPLE2GS")
  expect(mountBlank()).toBe(true)

  const ds = getDriveStateByIndex(4)
  expect(ds.is35).toBe(true)
  expect(ds.diskInPlace).toBe(true)
  expect(ds.isWriteProtected).toBe(false)
  expect(getFloppy35PayloadInfo(getDriveDataByIndex(4)).size / 512).toBe(1600)

  // ProDOS 8 boot blocks (block 0 = $0138..., block 1 empty) so the volume is a
  // real startup disk, not just a formatted directory.
  const payload = getFloppy35PayloadInfo(getDriveDataByIndex(4))
  const raw = getDriveDataByIndex(4)
  expect(raw[payload.offset]).toBe(0x01)
  expect(raw[payload.offset + 1]).toBe(0x38)
})

test("blank.2mg boots ProDOS 2.4.3 from S5,D1 and runs its STARTUP catalog", () => {
  jest.useFakeTimers()
  setIsTesting()
  try {
    doSetMachineName("APPLE2GS")
    doSetSpeedMode(1)
    expect(mountBlank()).toBe(true)
    expect(getDriveStateByIndex(4).blockMedia35).toBe(true)

    doSetRunMode(RUN_MODE.NEED_BOOT)
    doSetRunMode(RUN_MODE.RUNNING, false)
    // BASIC.SYSTEM auto-runs the STARTUP program on the boot volume; this disk's
    // STARTUP catalogs it, so the listing proves the volume, its directory and
    // its files all came through the slot-5 read path and ProDOS 2.4.3 booted.
    let catalogFrame = -1
    for (let f = 0; f < 6000; f++) {
      jest.advanceTimersByTime(17)
      if (catalogFrame < 0 && getTextPageAsString().includes("BLOCKS FREE: 1477")) catalogFrame = f
    }
    expect(catalogFrame).toBeGreaterThanOrEqual(0)
    for (let f = 0; f < 60; f++) jest.advanceTimersByTime(17)

    const page = getTextPageAsString()
    expect(page).toContain("/PRODOS.2.4.3")
    expect(page).toContain("PRODOS")
    expect(page).toContain("BASIC.SYSTEM")
    expect(page).toContain("COPY2PLUS")
    expect(page).toContain("NS.CLOCK.SYSTEM")
  } finally {
    doSetRunMode(RUN_MODE.PAUSED, false)
    resetCpuSpeedForTesting()
    jest.useRealTimers()
  }
}, 300000)
