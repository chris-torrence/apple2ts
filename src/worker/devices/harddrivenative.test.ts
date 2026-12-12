import { doSetEmuDriveNewData, getHardDriveData } from "./drivestate"
import { handleNativeDriverIO, resetNativeHardDrive } from "./harddrivenative"
import { memGet24, memSet24 } from "../memory"
import { doSetMachineName } from "../motherboard"
import { setIsTesting } from "../worker2main"

const nblocks = 32  // images of 10000 bytes or less are rejected
const blockPattern = (block: number) =>
  Uint8Array.from({length: 512}, (_, i) => (block * 37 + i + (i >> 8) * 91) & 0xFF)

const mountTestDrive = () => {
  const diskData = new Uint8Array(512 * nblocks)
  for (let block = 0; block < nblocks; block++) {
    diskData.set(blockPattern(block), 512 * block)
  }
  const props: DriveProps = {
    index: 0,
    hardDrive: true,
    drive: 1,
    filename: "blocks.hdv",
    status: "",
    motorRunning: false,
    diskHasChanges: false,
    isWriteProtected: false,
    diskData,
    lastAppleWriteTime: 0,
    cloudData: null,
    writableFileHandle: null,
    lastLocalFileWriteTime: 0,
  }
  expect(doSetEmuDriveNewData(props)).toBe(true)
}

const PB = 0x0300      // the driver's parameter block, bank $00
const BUFFER = 0x024000   // bank $02: linear fast RAM, the array-copy path

const put32 = (addr: number, value: number) => {
  for (let i = 0; i < 4; i++) memSet24(addr + i, (value >>> (8 * i)) & 0xFF)
}
const get32 = (addr: number) =>
  memGet24(addr) + 256 * memGet24(addr + 1) + 65536 * memGet24(addr + 2) + 16777216 * memGet24(addr + 3)

// Call the card as A2TS.DRIVER does: the parameter block's address, then the
// command; the result is read back from the command register.
const callCard = (command: number, unit: number, block = 0, bytes = 0) => {
  memSet24(PB, unit)
  memSet24(PB + 1, BUFFER & 0xFF)
  memSet24(PB + 2, (BUFFER >>> 8) & 0xFF)
  memSet24(PB + 3, BUFFER >>> 16)
  put32(PB + 4, block)
  put32(PB + 8, bytes)
  handleNativeDriverIO(0xC0F0, PB & 0xFF)
  handleNativeDriverIO(0xC0F1, PB >>> 8)
  handleNativeDriverIO(0xC0F2, 0)
  handleNativeDriverIO(0xC0F3, command)
  return handleNativeDriverIO(0xC0F3)
}

const readBuffer = (length: number) =>
  Uint8Array.from({length}, (_, i) => memGet24(BUFFER + i))

beforeAll(() => {
  setIsTesting()
  doSetMachineName("APPLE2GS")
})

beforeEach(() => {
  resetNativeHardDrive()
  mountTestDrive()
})

test("the card identifies itself to A2TS.DRIVER", () => {
  expect(handleNativeDriverIO(0xC0F4)).toBe(0x41)
  expect(handleNativeDriverIO(0xC0F5)).toBe(0x32)
})

test("INFO reports drive 1 present, its blocks and that it is the boot unit", () => {
  expect(callCard(1, 1)).toBe(0)
  const flags = memGet24(PB + 12)
  expect(flags & 1).toBe(1)   // present
  expect(flags & 2).toBe(0)   // not read only
  expect(flags & 8).toBe(8)   // boot unit
  expect(get32(PB + 14)).toBe(nblocks)
})

test("READ moves a whole multi-block request in one call", () => {
  expect(callCard(2, 1, 3, 2 * 512)).toBe(0)
  const expected = new Uint8Array(1024)
  expected.set(blockPattern(3), 0)
  expected.set(blockPattern(4), 512)
  expect(readBuffer(1024)).toEqual(expected)
})

test("WRITE stores the buffer in the image", () => {
  const data = blockPattern(99)
  for (let i = 0; i < 512; i++) memSet24(BUFFER + i, data[i])
  expect(callCard(3, 1, 5, 512)).toBe(0)
  const [image, offset] = getHardDriveData(1)
  expect(image.slice(offset + 5 * 512, offset + 6 * 512)).toEqual(data)
})

test("a request past the end, a partial block, or an empty unit is refused", () => {
  expect(callCard(2, 1, nblocks - 1, 2 * 512)).toBe(0x2D)
  expect(callCard(2, 1, 0, 100)).toBe(0x2C)
  expect(callCard(2, 2, 0, 512)).toBe(0x2F)
  expect(callCard(1, 9)).toBe(0x28)
})

test("unit 3 is the read-only /A2TS volume until it is ejected", () => {
  expect(callCard(1, 3)).toBe(0)
  expect(memGet24(PB + 12) & 3).toBe(3)   // present, read only
  expect(callCard(2, 3, 0, 512)).toBe(0)
  expect(String.fromCharCode(...readBuffer(6))).toBe("A2TVOL")
  expect(callCard(3, 3, 0, 512)).toBe(0x2B)
  expect(callCard(4, 3)).toBe(0)
  expect(callCard(1, 3)).toBe(0)
  expect(memGet24(PB + 12) & 1).toBe(0)   // ejected until power-on
})

test("the boot unit cannot be ejected", () => {
  expect(callCard(4, 1)).toBe(0x20)
})
