import { handleGetDriveProps, handleSaveWritableFile, handleSetDiskOrFileFromBuffer, prepWritableFile } from "./driveprops"
import { passSetRunMode } from "../../main2worker"
import { RUN_MODE } from "../../../common/utility"

jest.mock("../../main2worker", () => ({
  passSetDriveNewData: jest.fn(),
  requestSetDriveNewData: jest.fn(),
  passSetDriveProps: jest.fn(),
  passSetBinaryBlock: jest.fn(),
  passSetPasteText: jest.fn(),
  handleGetRunMode: jest.fn(() => 0), // RUN_MODE.IDLE
  handleGetMachineName: jest.fn(() => "APPLE2E"),
  passSetRunMode: jest.fn(),
}))

// A FileSystemFileHandle whose file timestamp and write permission the test
// controls, so it can stand in for both a drag-and-drop handle and one that
// needs a user gesture before it becomes writable.
const makeHandle = (lastModified: number, permission: PermissionState = "granted") => {
  const state = { lastModified, permission, createWritableCalls: 0 }
  const handle = {
    getFile: async () => ({
      name: "game.dsk",
      lastModified: state.lastModified,
      arrayBuffer: async () => new ArrayBuffer(143360),
    }),
    queryPermission: async () => state.permission,
    requestPermission: async () => {
      state.permission = "granted"
      return "granted"
    },
    createWritable: async () => {
      state.createWritableCalls++
      return {
        write: async () => undefined,
        close: async () => { state.lastModified += 1000 },
      }
    },
  }
  return { state, handle: handle as unknown as FileSystemFileHandle }
}

const rebooted = () => (passSetRunMode as jest.Mock).mock.calls.some(c => c[0] === RUN_MODE.NEED_BOOT)

const mountDrive = (handle: FileSystemFileHandle) =>
  handleSetDiskOrFileFromBuffer(2, new ArrayBuffer(143360), "game.dsk", null, handle,
    undefined, true, false, true, true) as number

describe("prepWritableFile hot reload", () => {
  let stop: (() => void) | undefined

  beforeEach(() => {
    jest.useFakeTimers()
    ;(passSetRunMode as jest.Mock).mockClear()
  })

  afterEach(() => {
    stop?.()
    jest.useRealTimers()
  })

  test("a file dated in the future is not reloaded (and the machine not rebooted) every 3 seconds", async () => {
    // e.g. a disk image written today in a time zone ahead of ours
    const { handle } = makeHandle(Date.now() + 5 * 60 * 60 * 1000)
    const drive = mountDrive(handle)
    ;(passSetRunMode as jest.Mock).mockClear()
    stop = await prepWritableFile(drive, handle)
    await jest.advanceTimersByTimeAsync(10 * 1000)
    expect(rebooted()).toBe(false)
  })

  test("a file changed outside the emulator is still hot reloaded", async () => {
    const { state, handle } = makeHandle(Date.now() + 5 * 60 * 60 * 1000)
    const drive = mountDrive(handle)
    ;(passSetRunMode as jest.Mock).mockClear()
    stop = await prepWritableFile(drive, handle)
    await jest.advanceTimersByTimeAsync(4 * 1000)
    expect(rebooted()).toBe(false)
    state.lastModified += 1000 // someone saved the file from outside
    await jest.advanceTimersByTimeAsync(4 * 1000)
    expect(rebooted()).toBe(true)
  })

  test("a save made outside the watcher is not mistaken for an outside change", async () => {
    // A Save command (menu item, Save As picker) writes the file while a watcher
    // is already running. The watcher used to see the new timestamp, reload the
    // disk and send NEED_BOOT -- rebooting the machine in the middle of a
    // track-by-track copy.
    const { state, handle } = makeHandle(Date.now())
    const drive = mountDrive(handle)
    ;(passSetRunMode as jest.Mock).mockClear()
    stop = await prepWritableFile(drive, handle)
    expect(await handleSaveWritableFile(drive, handle, true)).toBe(true)
    expect(state.createWritableCalls).toBe(1)
    await jest.advanceTimersByTimeAsync(10 * 1000)
    expect(rebooted()).toBe(false)
  })

  test("re-prepping a drive replaces its watcher instead of stacking another one", async () => {
    const { state, handle } = makeHandle(Date.now())
    const drive = mountDrive(handle)
    ;(passSetRunMode as jest.Mock).mockClear()
    const first = await prepWritableFile(drive, handle)
    stop = await prepWritableFile(drive, handle)
    first()
    expect(await handleSaveWritableFile(drive, handle, true)).toBe(true)
    expect(state.createWritableCalls).toBe(1)
    await jest.advanceTimersByTimeAsync(10 * 1000)
    expect(rebooted()).toBe(false)
  })

  test("unsaved guest writes are not thrown away by an outside file change", async () => {
    // During a copy the host file can look newer than memory (an earlier save of
    // ours, a sync tool, an editor). Reloading the disk there discards the blocks
    // the copier has not written back yet, so memory wins until it is saved.
    const { state, handle } = makeHandle(Date.now() + 5 * 60 * 60 * 1000)
    const drive = mountDrive(handle)
    ;(passSetRunMode as jest.Mock).mockClear()
    stop = await prepWritableFile(drive, handle)
    handleGetDriveProps(drive).diskHasChanges = true
    state.lastModified += 1000
    await jest.advanceTimersByTimeAsync(4 * 1000)
    expect(rebooted()).toBe(false)
  })

  test("auto-save does not call createWritable without a user gesture", async () => {
    // The target image was opened read-only: Chrome answers "prompt" here, and
    // createWritable() from the timer throws SecurityError every 3 seconds and
    // never saves. Only a Save command may request the permission.
    const { state, handle } = makeHandle(Date.now(), "prompt")
    const drive = mountDrive(handle)
    ;(passSetRunMode as jest.Mock).mockClear()
    stop = await prepWritableFile(drive, handle)
    const dprops = handleGetDriveProps(drive)
    dprops.diskHasChanges = true
    await jest.advanceTimersByTimeAsync(10 * 1000)
    expect(state.createWritableCalls).toBe(0)
    expect(rebooted()).toBe(false)
    // A user click can grant the permission, and the save then goes through.
    expect(await handleSaveWritableFile(drive, handle, true)).toBe(true)
    expect(state.createWritableCalls).toBe(1)
  })
})
