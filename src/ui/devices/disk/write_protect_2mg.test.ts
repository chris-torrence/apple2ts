import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import DiskDrive from "./diskdrive"
import * as uiUtilities from "../../ui_utilities"
import {
  getStandbyDisks,
  handleEjectDisk,
  handleGetDriveProps,
  handleSetDiskData,
  handleSetDiskWriteProtected,
  setStandbyDisks,
  swapStandbyDisk,
} from "./driveprops"
import { is2ImgWriteProtected } from "../../../common/utility"

const mockPassSetDriveNewData = jest.fn()
const mockPassSetDriveWriteProtected = jest.fn()

jest.mock("../../main2worker", () => ({
  passSetDriveNewData: (...args: unknown[]) => mockPassSetDriveNewData(...args),
  requestSetDriveNewData: jest.fn(),
  passSetDriveProps: jest.fn(),
  passSetDriveWriteProtected: (...args: unknown[]) => mockPassSetDriveWriteProtected(...args),
  passSetBinaryBlock: jest.fn(),
  passPasteText: jest.fn(),
  handleGetRunMode: jest.fn(() => 0),
  handleGetMachineName: jest.fn(() => "APPLE2GS"),
  handleGetSlotConfig: jest.fn(() => ({ 5: "gsSmartPort", 6: "gsDiskPort", 7: "gsSmartPort" })),
}))

const mockPopupMenus: PopupMenuItem[][][] = []
jest.mock("../../controls/popupmenu", () => ({
  __esModule: true,
  default: (props: { menuItems: PopupMenuItem[][] }) => {
    mockPopupMenus.push(props.menuItems)
    return null
  },
}))
jest.mock("./internetarchivedialog", () => ({ __esModule: true, default: () => null }))
jest.mock("./demozoodialog", () => ({ __esModule: true, default: () => null }))
jest.mock("./onedriveclouddrive", () => ({ OneDriveCloudDrive: jest.fn() }))
jest.mock("./googledrive", () => ({ GoogleDrive: jest.fn() }))
jest.mock("../../save_restore_ui", () => ({ RestoreSaveState: jest.fn() }))
jest.mock("../../../i18n/useTranslation", () => ({
  useTranslation: () => ({ t: (key: string) => key, language: "en" }),
}))

// A .2mg container: "2IMG" header, ProDOS format, 1600 blocks of 800K 3.5"
// media, and the flags word at $10 whose bit 31 is the media lock.
const floppy35Size = 800 * 1024
const twoImgDisk = (isWriteProtected: boolean) => {
  const data = new Uint8Array(64 + floppy35Size)
  data.set([0x32, 0x49, 0x4d, 0x47]) // "2IMG"
  data[0x04] = 0x54 // creator
  data[0x08] = 0x40 // header size
  data[0x0c] = 0x01 // ProDOS blocks
  data[0x13] = isWriteProtected ? 0x80 : 0x00 // flags bit 31 = locked
  data[0x14] = 0x40
  data[0x15] = 0x06 // 1600 blocks
  data[0x18] = 0x40 // data offset 64
  data[0x1a] = 0x80
  data[0x1b] = 0x0c // data size 0x0c8000
  return data
}

const mount = (data: Uint8Array, filename: string) => {
  handleSetDiskData(4, data, filename, null, null, -1)
}

const writeProtectItem = (index = 4) => {
  mockPopupMenus.length = 0
  renderToStaticMarkup(React.createElement(DiskDrive, {
    index,
    renderCount: 0,
    setShowFileOpenDialog: jest.fn(),
  }))
  return mockPopupMenus.flat(2).find(item => item.label === "disk.writeProtectDisk")
}

describe("2IMG write protection and the disk menu", () => {
  let originalAssets: PropertyDescriptor | undefined

  beforeEach(() => {
    // Mounting keeps the drive's own write-protect choice, so start each test
    // from an empty bay to see what the image alone implies.
    handleEjectDisk(4)
    mockPassSetDriveNewData.mockClear()
    mockPassSetDriveWriteProtected.mockClear()
    originalAssets = Object.getOwnPropertyDescriptor(window, "assetRegistry")
    Object.defineProperty(window, "assetRegistry", {
      configurable: true,
      value: { ...window.assetRegistry, floppy35off: "floppy35-off.png" },
    })
    jest.spyOn(uiUtilities, "isFileSystemApiSupported").mockReturnValue(false)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    if (originalAssets) Object.defineProperty(window, "assetRegistry", originalAssets)
    else Reflect.deleteProperty(window, "assetRegistry")
  })

  // The drive panel's checkbox state comes from the same drive props the menu
  // bar reads, so a locked .2mg has to arrive write-protected or the checkbox
  // says "writable" while the emulator refuses every write.
  test("a locked .2mg mounts with Write Protect checked in the disk menu", () => {
    const locked = twoImgDisk(true)
    mount(locked, "Locked.2mg")

    expect(is2ImgWriteProtected(locked)).toBe(true)
    expect(handleGetDriveProps(4).isWriteProtected).toBe(true)
    const item = writeProtectItem()
    expect(item).toBeDefined()
    expect(item?.isSelected?.()).toBe(true)
  })

  test("an unlocked .2mg mounts with Write Protect unchecked", () => {
    mount(twoImgDisk(false), "Writable.2mg")

    expect(handleGetDriveProps(4).isWriteProtected).toBe(false)
    expect(writeProtectItem()?.isSelected?.()).toBe(false)
  })

  // Unchecking used to only affect the running session: the file kept its 2IMG
  // header lock, so the next mount silently made the disk read-only again. The
  // checkbox is backed by the image now.
  test("unchecking Write Protect clears the 2IMG header flag in the image", () => {
    const locked = twoImgDisk(true)
    mount(locked, "Locked.2mg")

    writeProtectItem()?.onClick?.()

    const props = handleGetDriveProps(4)
    expect(props.isWriteProtected).toBe(false)
    expect(is2ImgWriteProtected(props.diskData)).toBe(false)
    expect(props.diskData[0x13] & 0x80).toBe(0)
    // Other flags word bits must survive the edit.
    expect(props.diskData[0x00]).toBe(0x32)
    expect(props.diskHasChanges).toBe(true)
    // The worker has to hear about it so its copy of the image is unlocked too.
    expect(mockPassSetDriveWriteProtected).toHaveBeenCalledWith(4, false)
    // Swapping back to this standby entry must not restore the old lock.
    expect(getStandbyDisks(4)[0]).toEqual(expect.objectContaining({
      filename: "Locked.2mg",
      isWriteProtected: false,
    }))
    expect(is2ImgWriteProtected(getStandbyDisks(4)[0].diskData)).toBe(false)

    // Remounting the edited bytes is what a save followed by a load does.
    mount(props.diskData.slice(), "Locked.2mg")
    expect(handleGetDriveProps(4).isWriteProtected).toBe(false)
  })

  test("checking Write Protect marks the 2IMG image read-only", () => {
    const writable = twoImgDisk(false)
    mount(writable, "Writable.2mg")

    writeProtectItem()?.onClick?.()

    const props = handleGetDriveProps(4)
    expect(props.isWriteProtected).toBe(true)
    expect(props.diskData[0x13] & 0x80).toBe(0x80)
    expect(props.diskHasChanges).toBe(true)
    expect(is2ImgWriteProtected(props.diskData)).toBe(true)
    expect(mockPassSetDriveWriteProtected).toHaveBeenCalledWith(4, true)

    mount(props.diskData.slice(), "Writable.2mg")
    expect(handleGetDriveProps(4).isWriteProtected).toBe(true)
    expect(writeProtectItem()?.isSelected?.()).toBe(true)
  })

  test("a non-2IMG image keeps session-only write protection", () => {
    const po = new Uint8Array(143360)
    handleSetDiskData(4, po, "Disk.po", null, null, -1)

    handleSetDiskWriteProtected(4, true)
    expect(handleGetDriveProps(4).isWriteProtected).toBe(true)
    expect(handleGetDriveProps(4).diskHasChanges).toBe(false)
    expect(is2ImgWriteProtected(handleGetDriveProps(4).diskData)).toBe(false)
  })

  // Every loader (local files, URLs, cloud accounts, archives) builds standby
  // entries with isWriteProtected: false because it never parses the image. The
  // lock flag has to be applied when the list is stored, otherwise swapping to
  // a locked .2mg shows an unchecked box over media the emulator protects.
  test("a swap to a locked .2mg from a loader-built standby list checks Write Protect", async () => {
    mount(twoImgDisk(false), "Writable.2mg")
    setStandbyDisks(4, [{
      filename: "Writable.2mg",
      diskData: twoImgDisk(false),
      diskHasChanges: false,
      isWriteProtected: false,
      writableFileHandle: null,
      cloudData: null,
      lastAppleWriteTime: -1,
      lastLocalFileWriteTime: -1,
    }, {
      filename: "Locked.2mg",
      diskData: twoImgDisk(true),
      diskHasChanges: false,
      isWriteProtected: false,
      writableFileHandle: null,
      cloudData: null,
      lastAppleWriteTime: -1,
      lastLocalFileWriteTime: -1,
    }])

    expect(getStandbyDisks(4).map(disk => disk.isWriteProtected)).toEqual([false, true])

    await swapStandbyDisk(4, 1)
    expect(handleGetDriveProps(4).filename).toBe("Locked.2mg")
    expect(handleGetDriveProps(4).isWriteProtected).toBe(true)
    expect(writeProtectItem()?.isSelected?.()).toBe(true)
  })
})
