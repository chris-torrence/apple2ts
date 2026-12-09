import { RUN_MODE, DRIVE, MSG_WORKER, MSG_MAIN,
  MouseEventSimple, default6502State, TEST_DEBUG, 
  VeraSdStatus,
  MEMORY_DUMP_STATE,
  AUTO_SNAPSHOT,
  ERROR_CODE} from "../common/utility"
import { APP_DEFAULT_MACHINE } from "../common/app_target"
import { getMachineCapabilities, getMachineProfile, getProfileDefaultSlotConfig } from "../common/machine_profile"
import { getStartupTextPage } from "./panels/help/startuptextpage"
import { doRumble } from "./devices/gamepad"
import { BreakpointMap } from "../common/breakpoint"
import { copyCanvas } from "./copycanvas"
import { set6502Instructions } from "./panels/disassembly/disassembly_utilities"
import { doSetUIDriveProps } from "./devices/disk/driveprops"
import { setEnhancedMidi } from "./devices/audio/enhancedmidi"
import { receiveMidiData, stopMidiAudio } from "./devices/audio/midiinterface"
import { playMockingboard, stopMockingboardAudio } from "./devices/audio/mockingboard_audio"
import { playVeraAudioReset, playVeraFmReset, playVeraFmWrite, playVeraPcmWrite, playVeraPsgWrite, playVeraPsgBatch, stopVeraPsgAudio } from "./devices/audio/vera_psg_audio"
import { playEnsoniqSamples, resetEnsoniqAudio } from "./devices/audio/iigs_ensoniq_audio"

import { emulatorSoundEnable, clickSpeaker, stopSpeakerAudio } from "./devices/audio/speaker"
import { doPlayDriveSound } from "./devices/disk/drivesounds"
import { receiveCommData } from "./devices/serial/serialhub"
import { Buffer } from "buffer"
import { setDialogMessageContext } from "./ui_utilities"
import { VERA_VIDEO_STARTED_EVENT } from "./vera_events"

let worker: Worker | null = null

let saveStateCallback: ((sState: EmulatorSaveState) => void) | null = null
let saveStateLocalStorageCallback: ((sState: EmulatorSaveState) => void) | null = null
let bootCallback: (() => void) | null = null
let serialConfigCallback: ((config: SerialConfig) => void) | null = null
let executionStateCallback: ((execution: ExecutionSnapshot) => void) | null = null
let lastExecutionSequence = -1
let executionSequenceOffset = 0
let resetExecutionSequence = false
let nextWorkerOperationId = 0
const pendingWorkerOperations = new Map<number, {
  resolve: (value: MessagePayload | undefined) => void,
  reject: (error: Error) => void,
  timeout: ReturnType<typeof setTimeout>,
}>()

let veraSdStatus: VeraSdStatus = { attached: false, name: "", size: 0 }
const veraSdStatusListeners = new Set<(status: VeraSdStatus) => void>()
const veraSdImageResolvers: Array<(result: { data: Uint8Array, name: string } | null) => void> = []

const requestWorkerOperation = <T = void>(
  msg: MSG_MAIN,
  payload: MessagePayload,
  timeoutMs = 5000,
): Promise<T> => new Promise((resolve, reject) => {
  const operationId = ++nextWorkerOperationId
  const operation = {
    resolve: (value: MessagePayload | undefined) => resolve(value as T),
    reject,
    timeout: setTimeout(() => {
      pendingWorkerOperations.delete(operationId)
      reject(new Error("Timed out waiting for worker operation"))
    }, timeoutMs),
  }
  pendingWorkerOperations.set(operationId, operation)
  doPostMessage(msg, payload, operationId)
})

const resolveWorkerOperation = ({ operationId, error, value }: WorkerOperationResult) => {
  const operation = pendingWorkerOperations.get(operationId)
  if (!operation) return
  clearTimeout(operation.timeout)
  pendingWorkerOperations.delete(operationId)
  if (error) {
    operation.reject(new Error(error))
  } else {
    operation.resolve(value)
  }
}

export const setMain2Worker = (workerIn: Worker) => {
  resetExecutionSequence = worker !== null && worker !== workerIn
  worker = workerIn
  doPostMessage(MSG_MAIN.VERA_FM_ENABLED, localStorage.getItem("veraFmAudioEnabled") !== "false")
  machineState.execution = undefined
  saveStateCallback = null
  saveStateLocalStorageCallback = null
}

export const setBootCallback = (callback: () => void) => {
  bootCallback = callback
}

export const setSerialConfigCallback = (callback: (config: SerialConfig) => void) => {
  serialConfigCallback = callback
}

export const setExecutionStateCallback = (callback: (execution: ExecutionSnapshot) => void) => {
  executionStateCallback = callback
  if (machineState.execution) callback(machineState.execution)
}

const doPostMessage = (msg: MSG_MAIN, payload: MessagePayload, operationId?: number) => {
  if (!worker) return
  worker.postMessage(operationId === undefined ? {msg, payload} : {msg, payload, operationId})
}

export const passSetRunMode = (runMode: RUN_MODE) => {
  if (runMode === RUN_MODE.NEED_BOOT && bootCallback) {
    bootCallback()
  }
  doPostMessage(MSG_MAIN.RUN_MODE, runMode)
  machineState.runMode = runMode
}

export const requestSetRunMode = (runMode: RUN_MODE, timeoutMs = 5000) => {
  if (runMode === RUN_MODE.NEED_BOOT && bootCallback) {
    bootCallback()
  }
  machineState.runMode = runMode
  return requestWorkerOperation(MSG_MAIN.RUN_MODE, runMode, timeoutMs)
}

export const passSetCyclesToRun = (cycles: number) => {
  doPostMessage(MSG_MAIN.CYCLES_TO_RUN, cycles)
}

export const passSetState6502 = (state: STATE6502) => {
  doPostMessage(MSG_MAIN.STATE6502, state)
}

export const requestSetState6502 = (state: STATE6502, timeoutMs = 5000) => {
  return requestWorkerOperation(MSG_MAIN.STATE6502, state, timeoutMs)
}

export const passBreakpoints = (breakpoints: BreakpointMap) => {
  doPostMessage(MSG_MAIN.BREAKPOINTS, breakpoints)
  // Force the state right away, so the UI can update.
  machineState.breakpoints = breakpoints
}

export const passStepInto = () => {
  doPostMessage(MSG_MAIN.STEP_INTO, true)
}

export const passStepOver = () => {
  doPostMessage(MSG_MAIN.STEP_OVER, true)
}

export const passStepOut = () => {
  doPostMessage(MSG_MAIN.STEP_OUT, true)
}

export const passAutoSnapshot = (payload: AUTO_SNAPSHOT) => {
  doPostMessage(MSG_MAIN.AUTO_SNAPSHOT, payload)
}

export const passBasicStep = () => {
  doPostMessage(MSG_MAIN.BASIC_STEP, true)
}

export const passSetIsDebugging = (doDebug: boolean) => {
  doPostMessage(MSG_MAIN.DEBUG, doDebug)
  // Force the state right away, so the UI can update.
  machineState.isDebugging = doDebug
}

export const passSetAppMode = (mode: string) => {
  doPostMessage(MSG_MAIN.APP_MODE, mode)
}

export const passSetShowDebugTab = (show: boolean) => {
  doPostMessage(MSG_MAIN.SHOW_DEBUG_TAB, show)
  // Force the state right away, so the UI can update.
  machineState.showDebugTab = show
}

export const passSpeedMode = (mode: number) => {
  doPostMessage(MSG_MAIN.SPEED, mode)
  // Force the state right away, so the UI can update.
  machineState.speedMode = mode
}

export const requestSpeedMode = (mode: number, timeoutMs = 5000) => {
  machineState.speedMode = mode
  return requestWorkerOperation(MSG_MAIN.SPEED, mode, timeoutMs)
}

export const passGoForwardInTime = () => {
  doPostMessage(MSG_MAIN.TIME_TRAVEL_STEP, "FORWARD")
}

export const passGoBackInTime = () => {
  doPostMessage(MSG_MAIN.TIME_TRAVEL_STEP, "BACKWARD")
}

export const passTimeTravelIndex = (index: number) => {
  doPostMessage(MSG_MAIN.TIME_TRAVEL_INDEX, index)
}

export const passTimeTravelSnapshot = () => {
  doPostMessage(MSG_MAIN.TIME_TRAVEL_SNAPSHOT, true)
}

export const passRestoreSaveState = (sState: EmulatorSaveState) => {
  doPostMessage(MSG_MAIN.RESTORE_STATE, sState)
}

export const passKeypress = (key: number) => {
  doPostMessage(MSG_MAIN.KEYPRESS, key)
}

export const passKeyboardState = (payload: KeyboardState) => {
  doPostMessage(MSG_MAIN.KEYBOARD_STATE, payload)
}

// One Apple IIgs modifier press or release. A modifier carries no Apple II
// ASCII, so it goes over the same channel with key -1 and the worker delivers it
// as an ADB event byte that drives $C025 - the only place a key chord exists.
// Only the IIgs has an ADB keyboard; on a classic machine a key -1 event would
// clear the held key's any-key-down strobe, so the chord path stays closed.
export const passAdbModifierKey = (domCode: string, isDown: boolean) => {
  if (!getMachineCapabilities(handleGetMachineName()).hasAdbKeyboard) return
  passKeyboardState({ key: -1, isDown, domCode, repeat: false })
}

export const requestKeyboardState = (payload: KeyboardState, timeoutMs = 5000) => {
  return requestWorkerOperation(MSG_MAIN.KEYBOARD_STATE, payload, timeoutMs)
}

export const requestKeySequence = (payload: KeySequenceRequest) => {
  const timeoutMs = Number.isInteger(payload.timeoutMs)
    && payload.timeoutMs >= 1
    && payload.timeoutMs <= 120000
    ? payload.timeoutMs
    : 0
  return requestWorkerOperation<KeySequenceResult>(
    MSG_MAIN.KEY_SEQUENCE,
    payload,
    timeoutMs + 1000,
  )
}

// Open the Apple IIgs ROM Desk Accessories menu. The worker injects the whole
// Control + Open Apple + Escape chord, because the ADB micro-controller
// intercepts that sequence instead of passing the Escape on to the guest.
export const passIigsDeskPanel = () => {
  doPostMessage(MSG_MAIN.IIGS_DESK_PANEL, {})
}

export const requestConditionalKeySequence = (payload: ConditionalKeySequenceRequest) => {
  const timeoutMs = Number.isFinite(payload.timeoutMs)
    ? Math.max(1, payload.timeoutMs + 1000)
    : 1000
  return requestWorkerOperation<ConditionalKeySequenceResult>(
    MSG_MAIN.CONDITIONAL_KEY_SEQUENCE,
    payload,
    timeoutMs,
  )
}

export const requestCancelConditionalKeySequence = (timeoutMs = 5000) =>
  requestWorkerOperation<{cancelled: boolean}>(
    MSG_MAIN.CANCEL_CONDITIONAL_KEY_SEQUENCE,
    {},
    timeoutMs,
  )

export const passKeyRelease = () => {
  setTimeout(() => {
    // Delay the key release to give the emulator time to process the keypress
    doPostMessage(MSG_MAIN.KEYRELEASE, true)}, 50)
}

export const passSingleKeyPress = (key: number) => {
  passKeyboardState({
    key: key,
    isDown: true,
    repeat: false,
  })
  setTimeout(() => {passKeyboardState({
    key: 0x13,
    isDown: false,
    repeat: false,
  })}, 50)
}

export const passMouseEvent = (event: MouseEventSimple) => {
  // Debug event log (?adbtrace=1): the UI-side half of the mouse event chain,
  // so a headless run can tell "the UI never saw the event" apart from "the
  // worker dropped it". Capped and cheap.
  if (mouseEventLogActive) {
    uiMouseLog.push({ t: Date.now(), x: event.x, y: event.y, buttons: event.buttons })
    const w = window as unknown as { __uiEvents?: unknown[] }
    if (uiMouseLog.length > 600) uiMouseLog.shift()
    w.__uiEvents = uiMouseLog
  }
  doPostMessage(MSG_MAIN.MOUSEEVENT, event)
}

const uiMouseLog: Array<{ t: number, x: number, y: number, buttons: number }> = []
let mouseEventLogActive = false
export const setMouseEventLog = (enabled: boolean) => {
  mouseEventLogActive = enabled
  uiMouseLog.length = 0
  if (typeof window !== "undefined") {
    (window as unknown as { __uiEvents?: unknown[] }).__uiEvents = uiMouseLog
  }
}

export const passPasteText = (text: string) => {
  text = text.replaceAll(/[”“]/g,"\"")  // fancy quotes with regular
  text = text.replaceAll("\n","\r")  // LFs to CRs
  doPostMessage(MSG_MAIN.PASTE_TEXT, text)
}

export const passAppleCommandKeyPress = (left: boolean) => {
  if (left) {
    machineState.button0 = true
  } else {
    machineState.button1 = true
  }
  doPostMessage(MSG_MAIN.APPLE_PRESS, left)
}

export const passAppleCommandKeyRelease = (left: boolean) => {
  if (left) {
    machineState.button0 = false
  } else {
    machineState.button1 = false
  }
  doPostMessage(MSG_MAIN.APPLE_RELEASE, left)
}

export const passSetGamepads = (gamePads: EmuGamepad[] | null) => {
  if (machineState.runMode !== RUN_MODE.IDLE) {
    doPostMessage(MSG_MAIN.GAMEPAD, gamePads)
  }
}

export const passSetBinaryBlock = (address: number, data: Uint8Array, run = false) => {
  const memBlock: SetMemoryBlock = {address, data, run}
  doPostMessage(MSG_MAIN.SET_BINARY_BLOCK, memBlock)
}

export const passRunBinary = (address: number, data: Uint8Array, entryAddress = address) => {
  const binary: RunBinary = {address, data, entryAddress}
  doPostMessage(MSG_MAIN.RUN_BINARY, binary)
}

export const passLoadBinary = (address: number, data: Uint8Array) => {
  const binary: LoadBinary = {address, data}
  doPostMessage(MSG_MAIN.LOAD_BINARY, binary)
}

export const requestLoadBinary = (
  address: number,
  data: Uint8Array,
  timeoutMs = 5000,
) => {
  const binary: LoadBinary = {address, data}
  return requestWorkerOperation(MSG_MAIN.LOAD_BINARY, binary, timeoutMs)
}

export const passExecuteBasicCommand = (command: string) => {
  doPostMessage(MSG_MAIN.EXECUTE_BASIC_COMMAND, command)
}

export const passSetCycleCount = (count: number) => {
  doPostMessage(MSG_MAIN.SET_CYCLECOUNT, count)
}

export const passSetMemory = (address: number, value: number) => {
  doPostMessage(MSG_MAIN.SET_MEMORY, {address, value})
}

export const requestWriteMemory = (address: number, data: Uint8Array, timeoutMs = 5000) => {
  return requestWorkerOperation(MSG_MAIN.WRITE_MEMORY, {address, data}, timeoutMs)
}

export const passRxCommData = (data: Uint8Array) => {
  doPostMessage(MSG_MAIN.COMM_DATA, data)
}

export const passRxMidiData = (data: Uint8Array) => {
  doPostMessage(MSG_MAIN.MIDI_DATA, data)
}

const passThumbnailImage = (thumbnail: string) => {
  doPostMessage(MSG_MAIN.THUMBNAIL_IMAGE, thumbnail)
}

export const passReverseYAxis = (mode: boolean) => {
  doPostMessage(MSG_MAIN.REVERSE_YAXIS, mode)
}

export const passSetRamWorks = (size: number) => {
  doPostMessage(MSG_MAIN.RAMWORKS, size)
  // This will also come from the emulator, but set it here so the UI updates
  // if the emulator hasn't been booted yet.
  machineState.extraRamSize = size
}

export const passSetMachineName = (name: MACHINE_NAME) => {
  doPostMessage(MSG_MAIN.MACHINE_NAME, name)
  // This will also come from the emulator, but set it here so the UI updates
  // if the emulator hasn't been booted yet.
  machineState.machineName = name
}

export const passAudioClockPort = (port: MessagePort) => {
  if (worker) worker.postMessage({ msg: MSG_MAIN.AUDIO_CLOCK, payload: null }, [port])
  else port.close()
}

export const passSetVeraFmEnabled = (enabled: boolean) => {
  doPostMessage(MSG_MAIN.VERA_FM_ENABLED, enabled)
}

export const passSetIigsRomVersion = (version: IigsRomVersion) => {
  doPostMessage(MSG_MAIN.IIGS_ROM, version)

}

export const passSetVeraSlot = (slot: VERA_SLOT) => {
  doPostMessage(MSG_MAIN.VERA_SLOT, slot)
  // This will also come from the emulator, but set it here so the UI updates
  // if the emulator hasn't been booted yet.
  machineState.veraSlot = slot
}

export const passSetSlotConfig = (config: SlotConfig) => {
  doPostMessage(MSG_MAIN.SLOT_CONFIG, config)
  machineState.slotConfig = config
  window.dispatchEvent(new CustomEvent("apple2ts-slot-config-changed", { detail: config }))
}

// ?iwmgaps=1 only: poll the worker for Apple IIgs IWM read-cadence stats. The
// worker answers on demand rather than pushing every frame, so a worker that
// gets re-created (Vite HMR, machine switch) can never silently stop answering.
let iwmStatsTimer = 0
export const passSetIwmStatsEnabled = (enabled: boolean) => {
  if (!enabled) {
    if (iwmStatsTimer) { clearInterval(iwmStatsTimer); iwmStatsTimer = 0 }
    return
  }
  if (iwmStatsTimer) return
  const poll = () => doPostMessage(MSG_MAIN.IWM_STATS_REQUEST, true)
  poll()
  iwmStatsTimer = window.setInterval(poll, 500)
}

// ?adbtrace=1 only: poll the worker for the ADB UI/report/read event ring.
// The enable flag travels with the request (worker-reload reason, same as the
// IWM stats sampler), and clearing resets the ring for a fresh attempt.
let adbTraceTimer = 0
export const passSetAdbTraceEnabled = (enabled: boolean, clear = false) => {
  if (!enabled) {
    if (adbTraceTimer) { clearInterval(adbTraceTimer); adbTraceTimer = 0 }
    doPostMessage(MSG_MAIN.ADB_TRACE_REQUEST, { enabled: false })
    return
  }
  if (adbTraceTimer && !clear) return
  // The clear flag applies only to the immediate request: it must not ride
  // along on the interval poll, or every poll would wipe the ring a moment
  // before reading it and the log would always come back empty.
  const poll = (c?: boolean) => doPostMessage(MSG_MAIN.ADB_TRACE_REQUEST, { enabled: true, clear: c ?? false })
  poll(clear)
  if (adbTraceTimer) { clearInterval(adbTraceTimer) }
  adbTraceTimer = window.setInterval(() => poll(), 500)
}

// One-shot ring reset (window.__adbLogClear), without touching the poll timer.
export const clearAdbTrace = () => doPostMessage(MSG_MAIN.ADB_TRACE_REQUEST, { enabled: true, clear: true })

// ?ensoniqdbg=1 only: poll the worker for the Ensoniq DOC access stats. The
// state lives in the worker (docAccess counters plus the live oscillator
// picture), so a browser run can see whether a silent game is "never touched
// the chip", "programmed it but everything is halted", or "producing samples
// that never reached the AudioContext" (that last one is window.__ensoniqDebug).
let ensoniqDbgTimer = 0
export const passSetEnsoniqDebugEnabled = (enabled: boolean) => {
  if (!enabled) {
    if (ensoniqDbgTimer) { clearInterval(ensoniqDbgTimer); ensoniqDbgTimer = 0 }
    return
  }
  if (ensoniqDbgTimer) return
  const poll = () => doPostMessage(MSG_MAIN.ENSONIQ_DOC_REQUEST, true)
  poll()
  ensoniqDbgTimer = window.setInterval(poll, 1000)
}

// ?romtrace=1 only: poll the worker for the debug 65816 PC trace. The trace
// window has to be cleared at a known point, so the caller passes
// window.__romTraceReset() to mark a fresh boot attempt.
let romTraceTimer = 0
export const passSetRomTraceEnabled = (enabled: boolean) => {
  if (!enabled) {
    if (romTraceTimer) { clearInterval(romTraceTimer); romTraceTimer = 0 }
    doPostMessage(MSG_MAIN.ROM_TRACE_REQUEST, { enable: false })
    return
  }
  if (romTraceTimer) return
  const poll = () => doPostMessage(MSG_MAIN.ROM_TRACE_REQUEST,
    romTracePeek.length
      ? { enable: true, peek: romTracePeek, shrDbg: true }
      : { enable: true, shrDbg: true })
  poll()
  romTraceTimer = window.setInterval(poll, 1000)
}
export const passResetRomTrace = () => {
  doPostMessage(MSG_MAIN.ROM_TRACE_REQUEST, { clear: true })
}

// One immediate trace sample, with the SHR write census and optionally a reset of
// its counters. Used to bracket a measurement window: reset, let the guest run,
// read window.__romTrace.shrDbg. Rides the same request/response channel as the
// periodic poll for the reason recorded in AGENTS.md §26b.
export const passShrDbgRequest = (reset: boolean = false) => {
  doPostMessage(MSG_MAIN.ROM_TRACE_REQUEST, { shrDbg: true, shrDbgReset: reset })
}

// Ask for the bytes at these bank:offset addresses to ride on the next census
// sample (window.__romTrace.codeBlocks). Code addresses come out of the SHR write
// census, so reading them back needs no new channel and no sticky worker state.
export const passShrCodeRequest = (addrs: number[]) => {
  doPostMessage(MSG_MAIN.ROM_TRACE_REQUEST, { shrDbg: true, codeAt: addrs })
}

// And a whole routine at once: the census gives a 256-byte straddle around each
// storing instruction, which is not enough to read a draw/erase pair that live in
// different routines. Answers accumulate on window.__shrCodeResult (see the
// ROM_TRACE handler) rather than window.__romTrace, which the 1 Hz poll replaces.
export const passShrWindowRequest = (regions: Array<{ a: number, n: number }>) => {
  if (typeof window !== "undefined") {
    const w = window as unknown as { __shrCodeResult?: Array<{ addr: string, bytes: number[] }> }
    if (!w.__shrCodeResult) w.__shrCodeResult = []
  }
  doPostMessage(MSG_MAIN.ROM_TRACE_REQUEST, { shrDbg: true, codeWindows: regions })
}

// Turn the per-instruction SHR-window write tally on or off in the worker. It is
// a map lookup per store, so it stays off unless asked for; once on, the existing
// 1 Hz census poll carries the result on window.__romTrace.shrDbg.writers.
export const passShrTraceRequest = (on: boolean) => {
  doPostMessage(MSG_MAIN.ROM_TRACE_REQUEST, { shrDbg: true, traceWriters: on })
}

// Ask for one raw dump of the SHR buffer the renderer displays, alongside the
// census. The answer is parked on window.__shrDumpResult as {len, scb, b64}
// rather than left on window.__romTrace, because the 1 Hz poll replaces that
// object wholesale and would erase it within a second.
export const passShrDumpRequest = (reset: boolean = false) => {
  if (typeof window !== "undefined") {
    (window as unknown as { __shrDumpResult?: unknown }).__shrDumpResult = null
  }
  doPostMessage(MSG_MAIN.ROM_TRACE_REQUEST, { shrDbg: true, wantShr: true, shrDbgReset: reset })
}

// ?romtrace=1 only: ask the worker to include these 24-bit addresses in every
// trace sample, so emulator memory can be inspected from the browser. The values
// come back in window.__romTrace.peekValues.
let romTracePeek: number[] = []
export const passSetRomTracePeek = (addrs: number[]) => {
  romTracePeek = addrs.slice(0, 64)
  doPostMessage(MSG_MAIN.ROM_TRACE_REQUEST, { enable: true, peek: romTracePeek })
}

// TEMP probe: keep the 200 program counters leading into the first hits on these
// 24-bit addresses, so a jump into a specific address names its cause.
export const passSetRomTraceWatch = (addrs: number[], ranges: number[] = []) => {
  doPostMessage(MSG_MAIN.ROM_TRACE_REQUEST, {
    enable: true,
    watch: addrs.slice(0, 8),
    watchRange: ranges.slice(0, 16),
  })
}

export const passSetSoftSwitches = (addresses: Array<number> | null) => {
  doPostMessage(MSG_MAIN.SOFTSWITCHES, addresses)
}

export const passSetVideo7Override = (mode: Video7Mode, enabled: boolean) => {
  doPostMessage(MSG_MAIN.VIDEO7_OVERRIDE, {mode, enabled})
}

export const passSetDriveNewData = (props: DriveProps, forceIndex = false) => {
  doPostMessage(MSG_MAIN.DRIVE_NEW_DATA, forceIndex ? { props, forceIndex } : props)
}

export const requestSetDriveNewData = (props: DriveProps, forceIndex = false, timeoutMs = 5000) => {
  return requestWorkerOperation(
    MSG_MAIN.DRIVE_NEW_DATA,
    forceIndex ? { props, forceIndex } : props,
    timeoutMs,
  )
}

export const passSetDriveProps = (props: DriveProps) => {
  doPostMessage(MSG_MAIN.DRIVE_PROPS, props)
}

// The Disk menu's write-protect toggle. Separate from the routine props sync
// because it also edits a 2IMG container's header lock bit, so the worker knows
// the image is dirty and hands the updated bytes back for saving/downloading.
export const passSetDriveWriteProtected = (index: number, isWriteProtected: boolean) => {
  doPostMessage(MSG_MAIN.DRIVE_WRITE_PROTECT, { index, isWriteProtected })
}

export const passSiriusJoyport = (mode: boolean) => {
  doPostMessage(MSG_MAIN.SIRIUS_JOYPORT, mode)
}

export const passSetTracing = (tracing: boolean) => {
  doPostMessage(MSG_MAIN.TRACING, tracing)
  // Force the state right away, so the UI can update.
  machineState.isTracing = tracing
}

export const passSetTraceSettings = (traceSettings: TraceSettings) => {
  doPostMessage(MSG_MAIN.TRACE_SETTINGS, traceSettings)
}

export const passRequestMemoryDump = () => {
  doPostMessage(MSG_MAIN.GET_MEMORY_REQUEST, true)
}

export const passMemoryDumpState = (state: MEMORY_DUMP_STATE) => {
  doPostMessage(MSG_MAIN.MEMORY_DUMP_STATE, state)
}

export const passEnableGamePatches = (enabled: boolean) => {
  doPostMessage(MSG_MAIN.ENABLE_GAME_PATCHES, enabled)
}

export const requestMemoryView = (
  request: MemoryViewRequest,
  timeoutMs = 5000,
) => requestWorkerOperation<MemoryView>(MSG_MAIN.GET_MEMORY_VIEW, request, timeoutMs)

export const requestMemorySearch = (
  request: MemorySearchRequest,
  timeoutMs = 5000,
) => requestWorkerOperation<MemorySearchResult>(MSG_MAIN.FIND_MEMORY, request, timeoutMs)

export const requestSetMemoryWriteWatchpoint = (
  request: MemoryViewRequest,
  timeoutMs = 5000,
) => requestWorkerOperation<MemoryWriteWatchpoint & {executionSequence: number}>(
  MSG_MAIN.SET_MEMORY_WRITE_WATCHPOINT,
  request,
  timeoutMs,
)

export const requestClearMemoryWriteWatchpoint = (timeoutMs = 5000) =>
  requestWorkerOperation<{cleared: boolean}>(MSG_MAIN.CLEAR_MEMORY_WRITE_WATCHPOINT, {}, timeoutMs)

export const requestCreateSessionSnapshot = (snapshotId: string, timeoutMs = 5000) =>
  requestWorkerOperation<SessionSnapshotReceipt>(MSG_MAIN.CREATE_SESSION_SNAPSHOT, snapshotId, timeoutMs)

export const requestSessionMemoryComparison = (request: SessionMemoryComparisonRequest, timeoutMs = 5000) =>
  requestWorkerOperation<SessionMemoryComparison>(MSG_MAIN.COMPARE_SESSION_MEMORY, request, timeoutMs)

export const requestRestoreSessionSnapshot = (snapshotId: string, timeoutMs = 5000) =>
  requestWorkerOperation<SessionSnapshotReceipt>(MSG_MAIN.RESTORE_SESSION_SNAPSHOT, snapshotId, timeoutMs)

// This is a cached memory dump, updated whenever the main requests a new one.
// Currently only used by the AI Agent, since it may want to look at memory
// even when the emulator is not paused.
let memoryResource: Uint8Array<ArrayBuffer> = new Uint8Array()

let machineState: MachineState = {
  addressGetTable: new Uint32Array(),
  altChar: true,
  basicMemory: new Uint8Array(),
  breakpoints: new BreakpointMap(),
  button0: false,
  button1: false,
  c800Slot: 255,
  canGoBackward: true,
  canGoForward: true,
  cout: 0,
  cpuSpeed: 0,
  currentMemory: new Uint8Array(),
  extraRamSize: 64,
  heatMapCPU: new Float64Array(),
  heatMapCPUMax: { value: 0, index: 0 },
  heatMapGetMem: new Float64Array(),
  heatMapGetMemMax: { value: 0, index: 0 },
  heatMapSetMem: new Float64Array(),
  heatMapSetMemMax: { value: 0, index: 0 },
  hires: new Uint8Array(),
  isDebugging: TEST_DEBUG,
  isTracing: TEST_DEBUG,
  iTempState: 0,
  lores: new Uint8Array(),
  machineName: APP_DEFAULT_MACHINE,
  memoryDump: new Uint8Array(),
  noDelayMode: false,
  ramWorksBank: 0,
  runMode: RUN_MODE.IDLE,
  s6502: default6502State(),
  showDebugTab: false,
  slotConfig: getProfileDefaultSlotConfig(getMachineProfile(APP_DEFAULT_MACHINE), APP_DEFAULT_MACHINE),
  speedMode: 0,
  softSwitches: {} as unknown as MachineState["softSwitches"],
  stackString: "",
  textPage: new Uint8Array(1).fill(32),
  timeTravelThumbnails: new Array<TimeTravelThumbnail>(),
  tracelog: new Array<string>(),
  veraSlot: 0,
  zeroPage: new Uint8Array(256).fill(255)
}

let didThrowConsoleWarning = false
export let lastIwmReadStats: unknown = null
export const getLastIwmReadStats = () => lastIwmReadStats
export let lastRomTrace: unknown = null
export const getLastRomTrace = () => lastRomTrace
export let lastEnsoniqDocStats: unknown = null
export const getLastEnsoniqDocStats = () => lastEnsoniqDocStats


export const doOnMessage = (e: MessageEvent): {speed: number, helptext: string} | null => {
  switch (e.data.msg as MSG_WORKER) {
    case MSG_WORKER.MACHINE_STATE: {
      const newState = e.data.payload as MachineState
      if (machineState.runMode !== newState.runMode) {
        emulatorSoundEnable(newState.runMode === RUN_MODE.RUNNING)
      }
      let execution = newState.execution
      if (execution) {
        if (resetExecutionSequence) {
          executionSequenceOffset = lastExecutionSequence + 1 - execution.executionSequence
          resetExecutionSequence = false
        }
        execution = {
          ...execution,
          executionSequence: execution.executionSequence + executionSequenceOffset,
        }
      }
      machineState = {...newState, execution}
      if (execution && execution.executionSequence > lastExecutionSequence) {
        lastExecutionSequence = execution.executionSequence
        executionStateCallback?.(execution)
      }
      return {speed: machineState.cpuSpeed, helptext: ""}
    }
    case MSG_WORKER.OPERATION_RESULT:
      resolveWorkerOperation(e.data.payload as WorkerOperationResult)
      break
    case MSG_WORKER.SAVE_STATE: {
      const sState = e.data.payload as EmulatorSaveState
      saveStateCallback?.(sState)
      saveStateCallback = null
      break
    }
    case MSG_WORKER.SAVE_STATE_LOCAL_STORAGE: {
      const sState = e.data.payload as EmulatorSaveState
      if (!sState?.state6502) {
        if (!didThrowConsoleWarning) {
          console.warn("Unable to save large disk images to local storage. Skipping...")
          didThrowConsoleWarning = true
        }
        break
      }
      saveStateLocalStorageCallback?.(sState)
      saveStateLocalStorageCallback = null
      break
    }
    case MSG_WORKER.CLICK:
      clickSpeaker(e.data.payload as number)
      break
    case MSG_WORKER.DRIVE_PROPS: {
      const payload = e.data.payload as DriveProps | {props: DriveProps, replaceDiskData: boolean}
      if ("props" in payload) {
        doSetUIDriveProps(payload.props, payload.replaceDiskData)
      } else {
        doSetUIDriveProps(payload)
      }
      return {speed: machineState.cpuSpeed, helptext: ""}
    }
    case MSG_WORKER.DRIVE_SOUND: {
      const sound = e.data.payload as DRIVE
      doPlayDriveSound(sound)
      break
    }
    case MSG_WORKER.ENSONIQ_DOC_STATS:
      // ?ensoniqdbg=1: DOC access picture for the current boot attempt. A
      // request/response poll (see passSetEnsoniqDebugEnabled), never a sticky
      // worker flag, because worker modules reload under a live page.
      lastEnsoniqDocStats = e.data.payload
      ;(window as unknown as { __ensoniqDocStats?: unknown }).__ensoniqDocStats = lastEnsoniqDocStats
      break
    case MSG_WORKER.IWM_READ_STATS: {
      // Apple IIgs IWM read-cadence instrumentation (?iwmgaps=1 only). Kept on
      // a plain module variable plus a window handle so a headless-browser run
      // can read it with a single Runtime.evaluate.
      lastIwmReadStats = e.data.payload
      if (typeof window !== "undefined") {
        ;(window as unknown as { __iwmStats?: unknown }).__iwmStats = lastIwmReadStats
      }
      break
    }
    case MSG_WORKER.ROM_TRACE: {
      lastRomTrace = e.data.payload
      if (typeof window !== "undefined") {
        // A raw SHR dump arrives on the same channel as the periodic sample, and
        // the sample replaces window.__romTrace every second. Park the dump on its
        // own key so a caller polling at any later time still finds it.
        const dump = (lastRomTrace as { shrDump?: unknown })?.shrDump
        if (dump) {
          ;(window as unknown as { __shrDumpResult?: unknown }).__shrDumpResult = dump
        }
        // Code windows arrive on the same channel and get erased by the next
        // sample for the same reason the dumps did, so accumulate them on their
        // own key: a caller can then make several requests and read one object.
        const windows = (lastRomTrace as { codeWindows?: Array<{ addr: string, bytes: number[] }> })?.codeWindows
        if (windows) {
          const w = window as unknown as { __shrCodeResult?: Array<{ addr: string, bytes: number[] }> }
          if (!w.__shrCodeResult) w.__shrCodeResult = []
          for (const win of windows) {
            const seen = w.__shrCodeResult.find((e) => e.addr === win.addr)
            if (seen) seen.bytes = win.bytes
            else w.__shrCodeResult.push(win)
          }
        }
        ;(window as unknown as { __romTrace?: unknown }).__romTrace = lastRomTrace
      }
      break
    }
    case MSG_WORKER.ADB_TRACE: {
      if (typeof window !== "undefined") {
        ;(window as unknown as { __adbLog?: unknown }).__adbLog = e.data.payload
      }
      break
    }
    case MSG_WORKER.RUMBLE: {
      const params = e.data.payload as GamePadActuatorEffect
      doRumble(params)
      break
    }
    case MSG_WORKER.HELP_TEXT: {
      const helptext = e.data.payload as string
      return {speed: 0, helptext: helptext}
      break
    }
    case MSG_WORKER.SHOW_APPLE_MOUSE: {
      showAppleMouse = e.data.payload as boolean
      break
    }
    case MSG_WORKER.MBOARD_SOUND: {
      const mboard = e.data.payload as MockingboardSound
      playMockingboard(mboard)
      break
    }
    case MSG_WORKER.VERA_PSG_WRITE: {
      const psgWrite = e.data.payload as VeraPsgWrite
      playVeraPsgWrite(psgWrite)
      break
    }
    case MSG_WORKER.VERA_PSG_BATCH: {
      const psgBatch = e.data.payload as VeraPsgWrite[]
      playVeraPsgBatch(psgBatch)
      break
    }
    case MSG_WORKER.VERA_PCM_WRITE: {
      const pcmWrite = e.data.payload as VeraPcmWrite
      playVeraPcmWrite(pcmWrite)
      break
    }
    case MSG_WORKER.VERA_FM_WRITE: {
      playVeraFmWrite(e.data.payload as VeraFmWrite[])
      break
    }
    case MSG_WORKER.VERA_FM_RESET: {
      playVeraFmReset()
      break
    }
    case MSG_WORKER.VERA_AUDIO_RESET: {
      playVeraAudioReset()
      break
    }
    case MSG_WORKER.ENSONIQ_SOUND: {
      const p = e.data.payload as { samples: Int16Array, sampleRate: number }
      playEnsoniqSamples(p.samples, p.sampleRate)

      break
    }
    case MSG_WORKER.AUDIO_RESET:
      // Boot/Ctrl-Reset must silence transports that hold already-scheduled
      // audio: Mockingboard oscillators/envelopes, MIDI hardware or soft-synth
      // notes, the speaker click queue, the VERA PSG/FM/PCM worklet queue, and
      // GS Ensoniq DOC buffers.
      stopMidiAudio()
      stopMockingboardAudio()
      stopSpeakerAudio()
      stopVeraPsgAudio()
      resetEnsoniqAudio()
      break
    case MSG_WORKER.VERA_SD_STATUS: {
      veraSdStatus = e.data.payload as VeraSdStatus
      veraSdStatusListeners.forEach(fn => fn(veraSdStatus))
      break
    }
    case MSG_WORKER.VERA_SD_IMAGE_DATA: {
      const payload = e.data.payload as { data: Uint8Array, name: string, writeSeq?: number } | null
      const resolver = veraSdImageResolvers.shift()
      if (resolver) resolver(payload)
      break
    }
    case MSG_WORKER.COMM_DATA: {
      const commdata = e.data.payload as Uint8Array
      receiveCommData(commdata)
      break
    }
    case MSG_WORKER.MIDI_DATA: {
      const mididata = e.data.payload as Uint8Array
      receiveMidiData(mididata)
      break
    }
    case MSG_WORKER.ENHANCED_MIDI: {
      const midiarg = e.data.payload as number
      setEnhancedMidi(midiarg)
      break
    }
    case MSG_WORKER.REQUEST_THUMBNAIL: {
      copyCanvas((blob) => {
        const reader = new FileReader()
        reader.onloadend = function() {
          passThumbnailImage(reader.result as string)
        }        
        reader.readAsDataURL(blob)
      }, true)
      break
    }
    case MSG_WORKER.SOFTSWITCH_DESCRIPTIONS:
      softSwitchDescriptions = e.data.payload as string[]
      break
    case MSG_WORKER.INSTRUCTIONS: {
      const instructions = e.data.payload as Array<PCodeInstr1>
      set6502Instructions(instructions)
      break
    }
    case MSG_WORKER.GET_MEMORY_RESPONSE:
      // This is a response to a GET_MEMORY_REQUEST. Update the memory dump in the state.
      memoryResource = e.data.payload as Uint8Array<ArrayBuffer>
      break
    case MSG_WORKER.SERIAL_CONFIG_CHANGE: {
      const serialConfig = e.data.payload as SerialConfig
      if (serialConfigCallback) serialConfigCallback(serialConfig)
      break
    }
    case MSG_WORKER.VERA_FRAME: {
      const frame = e.data.payload as VeraUiFrame
      latestVeraFrame = frame
      const isDrawing = !!frame.fb && (frame.dcVideo & 3) !== 0
      if (isDrawing && !veraIsDrawing) {
        veraIsDrawing = true
        if (typeof window !== "undefined") {
          window.dispatchEvent(new Event(VERA_VIDEO_STARTED_EVENT))
        }
      } else if (!isDrawing) {
        veraIsDrawing = false
      }
      break
    }
    case MSG_WORKER.ERRORMSG: {
      const errorMsg = e.data.payload as ErrorMsg
      setDialogMessageContext({
        title: "Error",
        message: errorMsg.message,
        code: ERROR_CODE.ERROR,
        actionCancel: () => {},
        actionConfirm: () => {},
      })
      break
    }
    default:
      console.error("main2worker: unknown msg: " + JSON.stringify(e.data))
      break
  }
  return null
}

// Should probably store these state variables somewhere else, but it's
// easy to just stash them here.
let showAppleMouse = false
let softSwitchDescriptions = [""]
export type VeraUiFrame = {
  fb?: Uint8ClampedArray<ArrayBuffer>,
  dcVideo: number,
  sequence: number,
}

let latestVeraFrame: VeraUiFrame | null = null
let veraIsDrawing = false

export const handleGetVeraFrame = () => {
  return latestVeraFrame
}

export const handleGetShowAppleMouse = () => {
  const isFullscreen = document.fullscreenElement !== null
  return showAppleMouse || isFullscreen
}

export const handleGetRunMode = () => {
  return machineState.runMode
}

export const handleGetBreakpoints = () => {
  return machineState.breakpoints
}

export const handleGetExecutionBreakpoint = () => {
  return machineState.execution?.breakpoint?.address || -1
}

export const handleGetCout = () => {
  return machineState.cout
}

export const handleGetSpeedMode = () => {
  return machineState.speedMode
}

export const handleGetIsDebugging = () => {
  return machineState.isDebugging
}

export const handleGetShowDebugTab = () => {
  return machineState.showDebugTab
}

export const handleGetState6502 = () => {
  return machineState.s6502
}

export const handleGetExecution = () => {
  return machineState.execution
}

export const handleGetHeatMapCPU = () => {
  return machineState.heatMapCPU
}

export const handleGetHeatMapCPUMax = () => {
  return machineState.heatMapCPUMax
}

export const handleGetHeatMapGetMem = () => {
  return machineState.heatMapGetMem
}

export const handleGetHeatMapGetMemMax = () => {
  return machineState.heatMapGetMemMax
}

export const handleGetHeatMapSetMem = () => {
  return machineState.heatMapSetMem
}

export const handleGetHeatMapSetMemMax = () => {
  return machineState.heatMapSetMemMax
}

export const handleGetTextPage = () => {
  // Always return the intial start page if we're idle
  return(machineState.runMode === RUN_MODE.IDLE) ? getStartupTextPage(machineState.machineName) : machineState.textPage
}

export const handleGetTextPageAsString = () => {
  return Buffer.from(machineState.textPage.map((n) => (n &= 127))).toString()
}

export const handleGetLores = () => {
  return machineState.lores
}

export const handleGetHires = () => {
  return machineState.hires
}

export const handleGetShr = () => {
  return machineState.shr || new Uint8Array()
}

// Per-row picture source of the SHR refresh the renderer just decoded: 1 = the
// VGC's SHR scanner drew the row, 0 = the Mega II's IIe scanner did (a IIgs raster
// program can mix the two inside one field, e.g. the XMAS Demo showing its
// classic-text scroller under the SHR logo).
export const handleGetShrRowMode = () => {
  return machineState.shrRowMode || new Uint8Array()
}

export const handleGetShrLinePalettes = () => {
  return machineState.shrPalettes || new Uint8Array()
}

// IIgs border colour samples ($C034 low nibble per video cycle) for the 70 rows
// the border occupies around an SHR field; see drawIigsBorder in graphics.ts.
export const handleGetBorder = () => {
  return machineState.border || new Uint8Array()
}

export const handleGetVidhdActive = () => {
  return !!machineState.vidhdActive
}

export const handleGetNoDelayMode = () => {
  return machineState.noDelayMode
}

export const handleGetAltCharSet = () => {
  return machineState.altChar
}

export const handleGetStackString = () => {
  return machineState.stackString
}

export const handleGetSoftSwitches = () => {
  return machineState.softSwitches
}

export const handleGetC800Slot = () => {
  return machineState.c800Slot
}

export const handleGetRamWorksBank = () => {
  return machineState.ramWorksBank
}

export const handleGetMemoryResource = () => {
  return memoryResource
}

export const handleGetCurrentMemory = () => {
  return machineState.currentMemory.length > 0 ? machineState.currentMemory : machineState.memoryDump
}

export const handleGetMemoryAtAddress = (addr: number) => {
  if (machineState.currentMemory.length > 0) {
    return machineState.currentMemory[addr % 0x10000]
  } else if (machineState.memoryDump.length > 0) {
    return machineState.memoryDump[addr % 0x10000]
  }
  return 0
}

export const handleGetMemoryDump = () => {
  return machineState.memoryDump
}

export const handleGetAddressGetTable = () => {
  return machineState.addressGetTable
}

export const handleGetLeftButton = () => {
  return machineState.button0
}

export const handleGetRightButton = () => {
  return machineState.button1
}

export const handleCanGoBackward = () => {
  return machineState.canGoBackward
}

export const handleCanGoForward = () => {
  return machineState.canGoForward
}

export const handleGetTempStateIndex = () => {
  return machineState.iTempState
}

export const handleGetTimeTravelThumbnails = () => {
  return machineState.timeTravelThumbnails
}

export const handleGetSaveState = (callback: (sState: EmulatorSaveState) => void,
  withSnapshots = false) => {
  saveStateCallback = callback
  doPostMessage(withSnapshots ? MSG_MAIN.GET_SAVE_STATE_SNAPSHOTS : MSG_MAIN.GET_SAVE_STATE, true)
}

export const handleGetSaveStateForLocalStorage = (callback: (sState: EmulatorSaveState) => void) => {
  saveStateLocalStorageCallback = callback
  doPostMessage(MSG_MAIN.GET_SAVE_STATE_LOCAL_STORAGE, true)
}

export const handleGetMemSize = () => {
  return machineState.extraRamSize
}

export const handleGetMachineName = () => {
  return machineState.machineName
}

export const handleGetVeraSlot = () => {
  return machineState.veraSlot
}

export const handleGetSlotConfig = (): SlotConfig => {
  return machineState.slotConfig || getProfileDefaultSlotConfig(
    getMachineProfile(handleGetMachineName()), handleGetMachineName())
}

export const handleGetSoftSwitchDescriptions = () => {
  return softSwitchDescriptions
}

export const handleGetZeroPage = () => {
  return machineState.zeroPage
}

export const handleGetTracing = () => {
  return machineState.isTracing
}

export const handleGetTracelog = () => {
  return machineState.tracelog
}

export const handleGetBasicMemory = () => {
  return machineState.basicMemory
}

export const handleGetVeraSdStatus = (): VeraSdStatus => {
  return veraSdStatus
}

export const subscribeVeraSdStatus = (listener: (status: VeraSdStatus) => void) => {
  veraSdStatusListeners.add(listener)
  listener(veraSdStatus)
  return () => {
    veraSdStatusListeners.delete(listener)
  }
}

export const handleSetVeraSdImage = (data: Uint8Array | null, name: string = "sd.img") => {
  doPostMessage(MSG_MAIN.VERA_SD_IMAGE, data ? { data, name } : null)
}

export const requestVeraSdImage = (): Promise<{ data: Uint8Array, name: string, writeSeq?: number } | null> => {
  return new Promise((resolve) => {
    veraSdImageResolvers.push(resolve)
    doPostMessage(MSG_MAIN.VERA_SD_GET_IMAGE, null)
  })
}

export const handleSetVeraSdWriteProtected = (wp: boolean) => {
  doPostMessage(MSG_MAIN.VERA_SD_WRITE_PROTECT, wp)
}

export const handleClearVeraSdChanges = (writeSeq?: number) => {
  doPostMessage(MSG_MAIN.VERA_SD_CLEAR_CHANGES, writeSeq ?? null)
}
