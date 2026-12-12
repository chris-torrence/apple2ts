// The slot 7 hard drive card's native GS/OS interface: registers at $C0F0-$C0F7
// for A2TS.DRIVER (src/worker/devices/gsos/a2tsdrv.s), a GS/OS driver that
// hands the card a whole read or write in one call. GS/OS's generated driver
// instead drops to 8-bit mode and calls the SmartPort firmware once per block,
// which caps an HFS volume at about 210 KB/s at 2.8 MHz even though the
// emulator moves the bytes for free.
//
// The driver writes the 24-bit address of its parameter block to $C0F0-$C0F2
// and a command to $C0F3; the command is done before the next instruction and
// its result is read back from $C0F3. $C0F4/$C0F5 read "A2" so the driver
// knows the card speaks this protocol, and $C0F6/$C0F7 the version of the
// driver on the built-in volume.
//
// Parameter block: +0 unit (1-3), +1 buffer (24 bits), +4 block (32 bits),
// +8 byte count (32 bits). INFO answers in +12 flags (present 1, read only 2,
// switched 4, boot unit 8; +13 cleared) and +14 the block count (32 bits).
//
// SmartPort unit 3 is the card's built-in read-only volume /A2TS, on the IIgs
// only: the driver, its installer and its init (a2tsvolume.generated.ts). It
// is served to the generated driver too, so a first boot can install from it.
// The init ejects it once the System files match; it comes back at power-on.
// Based on the FastSP card's native driver protocol.

import { getCurrentMachineName, memGet24, memSet24, memGetBlock24, memSetBlock24 } from "../memory"
import { getHardDriveData, getHardDriveState, passDriveData } from "./drivestate"
import { toHex } from "../../common/utility"
import { a2tsVolumeBytes, a2tsVolumeStored } from "./gsos/a2tsvolume.generated"

const CMD_INFO = 1
const CMD_READ = 2
const CMD_WRITE = 3
const CMD_EJECT = 4

// GS/OS driver errors
const ERR_BAD_REQUEST = 0x20
const ERR_IO = 0x27
const ERR_NO_DEVICE = 0x28
const ERR_WRITE_PROTECTED = 0x2B
const ERR_BAD_COUNT = 0x2C
const ERR_BAD_BLOCK = 0x2D
const ERR_OFFLINE = 0x2F

const FLAG_PRESENT = 1
const FLAG_READ_ONLY = 2
const FLAG_SWITCHED = 4
const FLAG_BOOT = 8

export const BUILTIN_UNIT = 3

let paramBlock = 0
let result = 0
let builtinVolume = new Uint8Array(0)
let builtinEjected = false
// A unit ejected by GS/OS stays off line until a different image goes in: the
// image itself stays mounted in Apple2TS. Keyed by unit, the image ejected.
const ejectedImage: (Uint8Array | undefined)[] = []
let timerID: NodeJS.Timeout | number = 0

const getBuiltinVolume = () => {
  if (builtinVolume.length === 0) {
    builtinVolume = new Uint8Array(a2tsVolumeBytes)
    builtinVolume.set(a2tsVolumeStored)
  }
  return builtinVolume
}

const isBuiltinPresent = () =>
  getCurrentMachineName() === "APPLE2GS" && !builtinEjected

// The data behind a SmartPort unit: [image, header offset, length, read only].
// Length 0 means no media. Used by the SmartPort firmware path as well.
export const getNativeUnitData = (unit: number): [Uint8Array, number, number, boolean] => {
  if (unit === 1 || unit === 2) {
    const [data, offset, length] = getHardDriveData(unit)
    return [data, offset, length, getHardDriveState(unit).isWriteProtected]
  }
  if (unit === BUILTIN_UNIT && isBuiltinPresent()) {
    const volume = getBuiltinVolume()
    return [volume, 0, volume.length, true]
  }
  return [new Uint8Array(0), 0, 0, true]
}

// Power-on: the built-in volume is back, and nothing is ejected.
export const resetNativeHardDrive = () => {
  builtinEjected = false
  ejectedImage.length = 0
}

const read32 = (addr: number) =>
  memGet24(addr) + 256 * memGet24(addr + 1) + 65536 * memGet24(addr + 2) +
  16777216 * memGet24(addr + 3)

const write32 = (addr: number, value: number) => {
  for (let i = 0; i < 4; i++) memSet24((addr + i) & 0xFFFFFF, (value >>> (8 * i)) & 0xFF)
}

const isOnline = (unit: number) => {
  const [data, , length] = getNativeUnitData(unit)
  if (length === 0) return false
  const ejected = ejectedImage[unit]
  if (ejected === undefined) return true
  if (ejected === data) return false
  ejectedImage[unit] = undefined   // a new image went in
  return true
}

const showAccess = (unit: number, block: number) => {
  if (unit !== 1 && unit !== 2) return
  const ds = getHardDriveState(unit)
  ds.motorRunning = true
  ds.status = ` ${toHex(block, 4)}`
  if (!timerID) {
    timerID = setTimeout(() => {
      timerID = 0
      ds.motorRunning = false
      passDriveData()
    }, 500)
  }
  passDriveData()
}

const doInfo = (pb: number, unit: number) => {
  let flags = 0
  let blocks = 0
  if (isOnline(unit)) {
    const [, , length, readOnly] = getNativeUnitData(unit)
    flags |= FLAG_PRESENT
    if (readOnly) flags |= FLAG_READ_ONLY
    blocks = Math.floor(length / 512)
  }
  if (unit === 1 || unit === 2) {
    const ds = getHardDriveState(unit)
    // Reading the status acknowledges the change, as the SmartPort path does.
    if (ds.diskSwitched) {
      ds.diskSwitched = false
      flags |= FLAG_SWITCHED
    }
  }
  if (unit === 1) flags |= FLAG_BOOT
  memSet24((pb + 12) & 0xFFFFFF, flags)
  memSet24((pb + 13) & 0xFFFFFF, 0)
  write32(pb + 14, blocks)
  return 0
}

const doReadWrite = (pb: number, unit: number, isWrite: boolean) => {
  const buffer = memGet24(pb + 1) + 256 * memGet24(pb + 2) + 65536 * memGet24(pb + 3)
  const block = read32(pb + 4)
  const count = read32(pb + 8)
  if (count % 512 !== 0) return ERR_BAD_COUNT
  if (!isOnline(unit)) return ERR_OFFLINE
  const [data, offset, length, readOnly] = getNativeUnitData(unit)
  const start = block * 512
  if (start + count > length) return ERR_BAD_BLOCK
  if (isWrite) {
    if (readOnly) return ERR_WRITE_PROTECTED
    data.set(memGetBlock24(buffer, count), offset + start)
    const ds = getHardDriveState(unit)
    ds.diskHasChanges = true
    ds.lastAppleWriteTime = Date.now()
  } else {
    memSetBlock24(buffer, data.subarray(offset + start, offset + start + count))
  }
  showAccess(unit, block)
  return 0
}

const doEject = (unit: number) => {
  if (unit === 1) return ERR_BAD_REQUEST   // the boot unit
  if (unit === BUILTIN_UNIT) {
    builtinEjected = true
    return 0
  }
  const [data, , length] = getNativeUnitData(unit)
  if (length > 0) ejectedImage[unit] = data
  return 0
}

const doCommand = (command: number) => {
  const pb = paramBlock
  const unit = memGet24(pb)
  if (unit < 1 || unit > BUILTIN_UNIT) return ERR_NO_DEVICE
  switch (command) {
    case CMD_INFO: return doInfo(pb, unit)
    case CMD_READ: return doReadWrite(pb, unit, false)
    case CMD_WRITE: return doReadWrite(pb, unit, true)
    case CMD_EJECT: return doEject(unit)
    default: return ERR_BAD_REQUEST
  }
}

export const handleNativeDriverIO = (addr: number, value = -1): number => {
  // Only the card's I/O registers; the slot ROM is the SmartPort firmware's.
  if (addr >= 0xC100) return -1
  const reg = addr & 0x0F
  if (value >= 0) {
    switch (reg) {
      case 0: paramBlock = (paramBlock & 0xFFFF00) | value; break
      case 1: paramBlock = (paramBlock & 0xFF00FF) | (value << 8); break
      case 2: paramBlock = (paramBlock & 0x00FFFF) | (value << 16); break
      case 3:
        try {
          result = doCommand(value)
        } catch (e) {
          console.error("A2TS.DRIVER command failed", e)
          result = ERR_IO
        }
        break
    }
    return -1
  }
  switch (reg) {
    case 3: return result
    case 4: return 0x41   // 'A'
    case 5: return 0x32   // '2'
    case 6: return getBuiltinVolume()[6]   // the driver version on /A2TS
    case 7: return getBuiltinVolume()[7]
    default: return -1
  }
}
