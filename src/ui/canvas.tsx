import { KeyboardEvent, MouseEvent as ReactMouseEvent, useEffect, useRef, useState } from "react"
import "./canvas.css"
import {
  passSetRunMode, passKeyboardState,
  passAppleCommandKeyPress, passAppleCommandKeyRelease,
  passGoBackInTime,
  passGoForwardInTime,
  passAdbModifierKey,
  passMouseEvent,
  passPasteText,
  handleGetShowAppleMouse,
  handleGetRunMode,
  handleGetCout,
  passKeyRelease,
  handleGetMachineName,
  handleGetState6502,
  handleGetSoftSwitches,
  handleGetTextPage,
} from "./main2worker"
import { ARROW, RUN_MODE, convertAppleKey, MouseEventSimple, UI_THEME } from "../common/utility"
import { getMachineCapabilities, getMachineTraits } from "../common/machine_profile"
import { ProcessDisplay, getCanvasSize, handleGetOverrideHires, canvasCoordToNormScreenCoord, xmargin, ymargin } from "./graphics"
import { checkGamepad, handleArrowKey, handleDiagonalKey, ensureGamepadEventListeners } from "./devices/gamepad"
import { arrowKeys, arrowKeyCodes, getArrowKeyName, usesDiagonalKey } from "./arrowkeymap"
import { handleCopyToClipboard } from "./copycanvas"
import { handleSaveStateToDownload } from "./save_restore_ui"
import { handleSetCPUState } from "./controller"
import { setPreferenceSpeedMode } from "./localstorage"
import { getLowercaseMode, getShowScanlines, isCanvasOnlyTheme, isMinimalTheme, getTheme, getArrowKeysAsJoystick, isEmbedMode, getUIStateBoolean } from "./ui_settings"
import { KeyboardControl } from "./controls/keyboardcontrol"
import { OPEN_APPLE, CLOSED_APPLE, adbModifierRole, isOpenAppleCode, isClosedAppleCode } from "./adbmodifiers"
import HgrMagnifier from "./hgrmagnifier"
import { useGlobalContext } from "./globalcontext"
import { toggleScanlines } from "./ui_utilities"
import { getMouseButtonReleaseEvents } from "./mouseevent"
import { FramePacer } from "./framepacer"

let resizeTimer = 0
let resizeFrame = 0
const maxFrameSamples = 60

let currentCommand = ""
const recallBuffer: string[] = []
let recallIndex = 99

type keyEvent = KeyboardEvent<HTMLTextAreaElement> | KeyboardEvent<HTMLCanvasElement>  | KeyboardEvent<HTMLBodyElement> | KeyboardEvent<HTMLButtonElement>
let mainCanvas: HTMLCanvasElement | null = null

const Apple2Canvas = (props: DisplayProps) => {
  // const { updateHgr: updateHgr, setUpdateHgr: setUpdateHgr,
  //   hgrMagnifierLoc, setHgrMagnifierLoc: setHgrMagnifierLoc } = useGlobalContext()
  const { lockHgrMagnifier, setLockHgrMagnifier } = useGlobalContext()
  const [keyHandled, setKeyHandled] = useState(false)
  const [magnifierMouseLoc, setMagnifierMouseLoc] = useState([-1, -1])
  const [isCanvasFullScreen, setIsCanvasFullScreen] = useState(false)
  const [withinScreen, setWithinScreen] = useState(false)
  const startTimeForMaxFramesRef = useRef<number | null>(null)
  const lastFPSLogRef = useRef(0)
  const framePacerRef = useRef(new FramePacer())
  // Always points at the newest RenderCanvas closure so the perpetual rAF loop
  // below picks up HMR-updated code instead of running the stale one forever.
  const renderCanvasRef = useRef<(timestamp: number) => void>(() => { })

  const myCanvas = useRef<HTMLCanvasElement>(null)
  const hiddenCanvas = useRef<HTMLCanvasElement>(null)
  const hardwareKeyboardKey = useRef<{ code: string, key: number } | null>(null)
  const didNavigateWithKeyboard = useRef(false)
  // F1 pointer lock (mouse capture). While locked the host pointer stops moving
  // and every mousemove carries movementX/Y instead, so motion is unbounded by
  // the window and the guest gets relative counts rather than a screen position.
  const mouseCaptured = useRef(false)
  const lastMousePos = useRef({ x: 0.5, y: 0.5 })
  const capturedMousePos = useRef({ x: 0.5, y: 0.5 })

  const pasteHandler = (e: ClipboardEvent) => {
    const canvas = document.getElementById("apple2canvas")
    if (document.activeElement === canvas && e.clipboardData) {
      const data = e.clipboardData.getData("text")
      if (data !== "") {
        passPasteText(data)
      }
      e.preventDefault()
    }
  }

  const syntheticPaste = () => {
    const canvas = document.getElementById("apple2canvas")
    if (document.activeElement === canvas && document.hasFocus()) {
      // Errors can sometimes occur during debugging, if the canvas loses
      // focus. I tried using a try/catch but it didn't help. Just ignore.
      navigator.clipboard
        .readText()
        .then((data) => passPasteText(data))
    }
  }

  const metaKeyHandlers: Record<string, () => void> = {
    ArrowLeft: () => passGoBackInTime(),
    ArrowRight: () => passGoForwardInTime(),
    b: () => handleSetCPUState(RUN_MODE.NEED_BOOT),
    c: () => handleCopyToClipboard(),
    o: () => props.setShowFileOpenDialog(true, -1),
    r: () => handleSetCPUState(RUN_MODE.NEED_RESET),
    s: () => handleSaveStateToDownload(false),
    v: () => syntheticPaste(),
    0: () => setPreferenceSpeedMode(-2),
    1: () => setPreferenceSpeedMode(0),
    2: () => setPreferenceSpeedMode(1),
    3: () => setPreferenceSpeedMode(2),
    4: () => setPreferenceSpeedMode(3),
    5: () => setPreferenceSpeedMode(4),
  }

  const handleMetaKey = (key: string) => {
    if (key in metaKeyHandlers) {
      metaKeyHandlers[key]()
      return true
    }
    return false
  }

  const hardwareKeyboardRepeats = () =>
    getMachineTraits(handleGetMachineName()).hardwareKeyboardRepeats

  const stopHardwareKeyboard = (code?: string) => {
    if (code && hardwareKeyboardKey.current?.code !== code) return
    if (hardwareKeyboardKey.current) {
      passKeyboardState({
        key: hardwareKeyboardKey.current.key,
        isDown: false,
        domCode: hardwareKeyboardKey.current?.code,
        repeat: false,
      })
    }
    hardwareKeyboardKey.current = null
  }

  const startHardwareKeyboard = (code: string, key: number) => {
    if (key < 0) return
    if (hardwareKeyboardKey.current?.code === code) return
    stopHardwareKeyboard()
    hardwareKeyboardKey.current = { code: code, key }
    passKeyboardState({
      key,
      isDown: true,
      domCode: code,
      repeat: hardwareKeyboardRepeats(),
      saveSnapShot: getUIStateBoolean("snapshotOnKeyPress"),
    })
  }

  const getArrowKeyForEvent = (e: keyEvent) =>
    getArrowKeyName(e.code, e.key, getArrowKeysAsJoystick())

  const isMac = navigator.platform.startsWith("Mac")

  // A non-collapsed selection outside the emulator screen means the user has selected
  // text in the surrounding UI - the cycle count, the stack dump, disassembly, and so
  // on. The Apple II screen is a canvas with no text nodes, so any selection like this
  // belongs to the interface rather than the emulator.
  const hasUITextSelection = () => {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false
    const canvas = document.getElementById("apple2canvas")
    return !canvas || !canvas.contains(selection.getRangeAt(0).commonAncestorContainer)
  }

  // Copy is the one shortcut that genuinely collides: on a Mac Cmd+C is not an Apple II
  // chord, so it is ours to give away, and on Windows Ctrl+C has to stay a real Apple II
  // key - but only when the user is not sitting on a selection somewhere else in the UI.
  const isCopyShortcut = (e: keyEvent) =>
    e.key.toLowerCase() === "c" && (isMac ? e.metaKey : e.ctrlKey)

  // Open/Closed Apple are whichever host keys this app binds to them, and the
  // same keys mean the same thing on a press and a release.
  const isOpenApple = (e: keyEvent) =>
    isOpenAppleCode(e.code, getUIStateBoolean("useOpenAppleKey"))

  const isClosedApple = (e: keyEvent) =>
    isClosedAppleCode(e.code, getUIStateBoolean("useOpenAppleKey"))

  // The IIgs keyboard is an ADB device and Open Apple is a real guest modifier
  // there: on Windows it is bound to Alt, so Alt+1..5, Alt+B, Alt+S and the rest
  // are chords the guest may be waiting for (game setup screens use them). The
  // host shortcut table used to swallow them before they reached the ADB path -
  // pressing Alt+1..5 also changed the CPU speed behind the game's back, which
  // shifts the machine to a rate the title's own timing loops were not written
  // for. On the GS let every meta sequence reach the guest; speed, boot, reset,
  // save state and the like stay available from the controls and menus.
  const metaKeysBelongToGuest = () => getMachineCapabilities(handleGetMachineName()).isGS

  const isMetaSequence = (e: keyEvent): boolean => {
    if (metaKeysBelongToGuest()) {
      return false
    }
    if (e.shiftKey) {
      return false
    }
    // ASCII does not allow Ctrl+numbers, so just allow those as metasequence keys.
    // For example, Ctrl+3 to change to warp speed.
    if (e.key >= "0" && e.key <= "9" && e.ctrlKey) {
      return true
    }
    if (getUIStateBoolean("useOpenAppleKey")) {
      return false
    }
    if (isMac) {
      return e.metaKey && e.key !== "Meta"
    } else {
      return e.altKey && e.key !== "Alt"
    }
  }

  // F1 captures the mouse (pointer lock) so apps that need the pointer inside
  // the emulator keep receiving motion even at the window edge; F1 again, or
  // Escape, releases it. The lock is requested with unadjustedMovement where the
  // browser supports it so a captured game gets raw counts, not OS acceleration.
  const toggleMouseCapture = () => {
    const canvas = myCanvas.current
    if (!canvas) return
    if (document.pointerLockElement === canvas) {
      document.exitPointerLock()
      return
    }
    const requestLock = (options?: PointerLockOptions) => {
      const result = options ? canvas.requestPointerLock(options) : canvas.requestPointerLock()
      if (result && typeof result.catch === "function") {
        result.catch(() => { if (options) requestLock() })
      }
    }
    requestLock({ unadjustedMovement: true })
  }

  const inKeyboardLoop = () => {
    const s6502 = handleGetState6502()
    const switches = handleGetSoftSwitches()
    const isKeyboardLoop = switches.TEXT && s6502.PC >= 0xC26D && s6502.PC <= 0xC28E
    // See if we have a square bracket ], integer basic >, or monitor * prompt,
    // which are the three known keyboard loops. If we're not in one of those,
    // then just treat it as a normal keypress.
    if (!isKeyboardLoop) {
      return false
    }
    const textPage = handleGetTextPage()
    // First split into lines, dependiing upon whether we are 40 or 80 columns
    if (textPage.length > 0) {
      const nBytesPerLine = (textPage.length === 320 || textPage.length === 1920) ? 80 : 40
      for (let i = 0; i < textPage.length; i += nBytesPerLine) {
        const prompt = String.fromCharCode(textPage[i] & 0x7F)
        if (prompt.includes("]") || prompt.includes(">") || prompt.includes("*")) {
          return true
        }
      }
    }
    return false
  }

  // The IIgs keyboard is an ADB device, and a key *chord* exists only in its
  // $C025 modifier byte. Host modifier presses convert to key -1 (no Apple II
  // ASCII), so they used to stop here and no IIgs chord could ever be formed.
  // Send them as ADB-only events, outside the single-key hardwareKeyboardKey
  // tracker, so a modifier neither claims nor cancels the key under it.
  const adbModifiersDown = useRef<Array<{ code: string, role: string }>>([])

  // The Apple keys are whichever host key this app binds as Open/Closed Apple,
  // not Alt alone: Windows takes Alt+Esc for its own window switcher, so the
  // numpad and Meta bindings have to carry a chord too. Caps Lock also goes
  // through this path now: the worker consumes its key-up as a toggle of $C025
  // bit 2 (gssquared ADB_Micro.hpp:505), so leaving it out made the guest see
  // the unmodified lowercase keycode for every letter.
  const sendAdbModifier = (e: keyEvent, isDown: boolean) => {
    if (e.repeat) return
    const role = adbModifierRole(e.code, getUIStateBoolean("useOpenAppleKey"))
    if (!role) return
    // Track the physical key but report the role, so a release always clears the
    // bit its own press set even when two host keys share a binding.
    adbModifiersDown.current = adbModifiersDown.current.filter((held) => held.code !== e.code)
    if (isDown) adbModifiersDown.current.push({ code: e.code, role })
    passAdbModifierKey(role, isDown)
  }

  const releaseAdbModifiers = () => {
    for (const held of adbModifiersDown.current) {
      passAdbModifierKey(held.role, false)
    }
    adbModifiersDown.current = []
  }

  const handleKeyDown = (e: keyEvent) => {
    // Let the browser copy the user's own selection instead of the Apple II screen.
    // Returning without preventDefault leaves the native clipboard behaviour intact;
    // bailing out here (rather than inside the meta-key handling) also avoids arming
    // the Open/Closed Apple modifier state for a chord we are not going to send.
    if (isCopyShortcut(e) && hasUITextSelection()) return

    if (e.code === "F1") {
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) toggleMouseCapture()
      return
    }

    let keyHandledLocal = false
    const isBrowserAltKey = e.code === OPEN_APPLE || e.code === CLOSED_APPLE
    if (isOpenApple(e)) {
      passAppleCommandKeyPress(true)
    }
    if (isClosedApple(e)) {
      passAppleCommandKeyPress(false)
    }
    sendAdbModifier(e, true)
    const isNumpadFireButton = e.code === "Numpad0" || e.code === "Numpad5" || e.code === "NumpadDecimal" || e.code === "NumpadEnter"
    if (getArrowKeysAsJoystick() && isNumpadFireButton) {
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (isBrowserAltKey) {
      e.preventDefault()
      e.stopPropagation()
    }
    // TODO: What modifier key should be used on Windows? Can't use Ctrl
    // because that interferes with Apple II control keys like Ctrl+S
    //if (!e.shiftKey && (isMac ? (e.metaKey && e.key !== 'Meta') : (e.altKey && e.key !== 'Alt'))) {
    if (isMetaSequence(e)) {
      keyHandledLocal = handleMetaKey(e.key)
      // TODO: This allows Cmd+V to paste text, but breaks OpenApple+V.
      // How to handle both?
      //if (e.key === 'v') return;
    }
    // If we're paused, allow <space> to resume
    if (handleGetRunMode() === RUN_MODE.PAUSED && e.key === " ") {
      passSetRunMode(RUN_MODE.RUNNING)
      keyHandledLocal = true
    }
    if (keyHandledLocal) {
      setKeyHandled(true)
      passAppleCommandKeyRelease(true)
      passAppleCommandKeyRelease(false)
      e.preventDefault()
      e.stopPropagation()
      return
    }

    const isKeyboardLoop = inKeyboardLoop()

    if (usesDiagonalKey(e.code, getArrowKeysAsJoystick())) {
      if (e.repeat) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      handleDiagonalKey(e.code, false)
      e.preventDefault()
      e.stopPropagation()
      return
    }

    const arrowKey = getArrowKeyForEvent(e)
    if (arrowKey) {
      if (e.repeat) {
        e.preventDefault()
        e.stopPropagation()
        return
      }

      if (isKeyboardLoop && recallBuffer.length > 0 &&
        (arrowKeys[arrowKey] === ARROW.UP || arrowKeys[arrowKey] === ARROW.DOWN)) {
        if (arrowKeys[arrowKey] === ARROW.UP) {
          recallIndex = Math.max(0, recallIndex - 1)
        } else if (arrowKeys[arrowKey] === ARROW.DOWN) {
          recallIndex = Math.min(recallBuffer.length, recallIndex + 1)
        }
        const recallCommand = recallBuffer[recallIndex]
        if (currentCommand.length > 0) {
          // Clear current command from BASIC line
          // Pass a single string containing the correct number of backspaces,
          // to avoid flooding the message channel with individual key events.
          const back = "\b".repeat(currentCommand.length)
          passPasteText(back + " ".repeat(currentCommand.length) + back)
        }
        if (recallCommand) {
          // Type recalled command into BASIC line
          passPasteText(recallCommand)
          currentCommand = recallCommand
        } else {
          currentCommand = ""
        }
      } else {
        startHardwareKeyboard(e.code, arrowKeyCodes[arrowKey] || 0)
        handleArrowKey(arrowKeys[arrowKey], false)
      }
      e.preventDefault()
      e.stopPropagation()
      return
    }

    const lowercaseMode = getLowercaseMode()
    const key = convertAppleKey(e, lowercaseMode, props.ctrlKeyMode, handleGetCout())
    if (key >= 0) {
      if (e.repeat) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      startHardwareKeyboard(e.code, key)
      if (isKeyboardLoop) {
        if (key === 13) {
          if (currentCommand.length > 0) {
            if (currentCommand !== recallBuffer[recallBuffer.length - 1]) {
              recallBuffer.push(currentCommand)
              if (recallBuffer.length > 50) {
                recallBuffer.shift()
              }
            }
            currentCommand = ""
            recallIndex = recallBuffer.length
          }
        } else if (key >= 32 && key <= 126) {
          currentCommand += String.fromCharCode(key)
        }
      }
      e.preventDefault()
      e.stopPropagation()
    }
    if (props.ctrlKeyMode == 1) {
      props.handleCtrlDown(0)
    }
    if (props.openAppleKeyMode == 1) {
      props.handleOpenAppleDown(0)
    }
    if (props.closedAppleKeyMode == 1) {
      props.handleClosedAppleDown(0)
    }
  }

  const handleKeyUp = (e: keyEvent) => {
    const isBrowserAltKey = e.code === OPEN_APPLE || e.code === CLOSED_APPLE
    stopHardwareKeyboard(e.code)
    const arrowKey = getArrowKeyForEvent(e)
    if (isOpenApple(e)) {
      passAppleCommandKeyRelease(true)
    }
    if (isClosedApple(e)) {
      passAppleCommandKeyRelease(false)
    }
    sendAdbModifier(e, false)
    const isNumpadFireButton = e.code === "Numpad0" || e.code === "Numpad5" || e.code === "NumpadDecimal" || e.code === "NumpadEnter"
    if (getArrowKeysAsJoystick() && isNumpadFireButton) {
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (usesDiagonalKey(e.code, getArrowKeysAsJoystick())) {
      handleDiagonalKey(e.code, true)
    } else if (arrowKey) {
      handleArrowKey(arrowKeys[arrowKey], true)
    }
    if (keyHandled) {
      setKeyHandled(false)
      e.preventDefault()
      e.stopPropagation()
    }
    if (isBrowserAltKey) {
      e.preventDefault()
      e.stopPropagation()
      return
    }
  }

  const releaseBlurredModifierState = () => {
    stopHardwareKeyboard()
    passAppleCommandKeyRelease(true)
    passAppleCommandKeyRelease(false)
    releaseAdbModifiers()
    passKeyRelease()
  }

  const handleWindowBlur = () => {
    releaseBlurredModifierState()
  }

  const handleVisibilityChange = () => {
    if (document.hidden) {
      releaseBlurredModifierState()
    }
  }

  const handleResize = () => {
    if (mainCanvas) {
      handleCanvasResize(mainCanvas)
      props.updateDisplay()
    }
  }

  const [width, height] = getCanvasSize()

  const RenderCanvas = (timestamp: number) => {
    if (mainCanvas && hiddenCanvas.current) checkGamepad()

    if (framePacerRef.current.shouldRender(timestamp) && mainCanvas && hiddenCanvas.current) {
      // Note: Do not add { willReadFrequently: true }, as it increased CPU
      // usage by about 20% in Chrome.
      const ctx = (mainCanvas as HTMLCanvasElement).getContext("2d")
      const hiddenCtx = (hiddenCanvas.current as HTMLCanvasElement).getContext("2d")
      if (ctx && hiddenCtx) {
        const [w, h] = getCanvasSize()   // always current
        ProcessDisplay(ctx, hiddenCtx, w, h)

        if (startTimeForMaxFramesRef.current === null) {
          startTimeForMaxFramesRef.current = timestamp
        } else if (++lastFPSLogRef.current >= maxFrameSamples) {
          const avgFPS = (lastFPSLogRef.current / (timestamp - startTimeForMaxFramesRef.current)) * 1000
          props.setAvgFPS(avgFPS.toFixed(1))
          lastFPSLogRef.current = 0
          startTimeForMaxFramesRef.current = timestamp
        }
      }
    }

    // Changing this refresh interval to be less often has no effect on the "fast" speed.
    window.requestAnimationFrame((t) => renderCanvasRef.current(t))
  }
  // Refs must not be mutated during render, so update it after each render instead.
  useEffect(() => {
    renderCanvasRef.current = RenderCanvas
  })

  const scaleMouseEvent = (event: ReactMouseEvent<HTMLCanvasElement>): MouseEventSimple | null => {
    let x = 0
    let y = 0
    if (mainCanvas) {
      [x, y] = canvasCoordToNormScreenCoord(mainCanvas, event.clientX, event.clientY)
      if (x < 0 || x > 1 || y < 0 || y > 1) {
        return null
      }
      lastMousePos.current = { x, y }
    }
    return { x, y, buttons: -1 }
  }

  // Pointer-locked motion arrives as movementX/Y with clientX/Y frozen, so the
  // captured position is maintained here. The IIgs is fed relative counts (its
  // ADB mouse is relative); the other machines only take absolute positions, so
  // for them the movement is accumulated into a virtual pointer clamped to the
  // screen.
  const getCapturedMouseEvent = (movementX: number, movementY: number, buttons = -1): MouseEventSimple => {
    const canvas = myCanvas.current
    const w = canvas?.clientWidth || canvas?.width || 0
    const h = canvas?.clientHeight || canvas?.height || 0
    const dx = w > 0 ? movementX / w : 0
    const dy = h > 0 ? movementY / h : 0
    if (getMachineCapabilities(handleGetMachineName()).hasAdbMouse) {
      return { x: dx, y: dy, buttons, relative: true }
    }
    const pos = capturedMousePos.current
    pos.x = Math.max(0, Math.min(1, pos.x + dx))
    pos.y = Math.max(0, Math.min(1, pos.y + dy))
    return { x: pos.x, y: pos.y, buttons }
  }

  // Clicks carry the host pointer position on every machine. The IIgs used to
  // substitute the guest cursor here, but that cursor lags the pointer while
  // the ADB closed loop catches up, so a fast move-then-click landed where the
  // cursor still was. The worker now steers the guest cursor to this position
  // and holds the button transition until it arrives.
  const getClickEvent = (event: ReactMouseEvent<HTMLCanvasElement>, buttons: number): MouseEventSimple | null => {
    const evt = scaleMouseEvent(event)
    if (!evt) return null
    evt.buttons = buttons
    return evt
  }

  const handleMouseDown = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    if (mouseCaptured.current) {
      passMouseEvent(getCapturedMouseEvent(0, 0, event.button === 0 ? 0x10 : 0x11))
      return
    }
    const evt = getClickEvent(event, event.button === 0 ? 0x10 : 0x11)
    if (!evt) return
    passMouseEvent(evt)
    if (handleGetOverrideHires()) {
      const newLockHgrMagnifier = !lockHgrMagnifier
      setLockHgrMagnifier(newLockHgrMagnifier)
      setMagnifierMouseLoc([event.clientX, event.clientY])
    }
  }

  const handleMouseUp = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    if (mouseCaptured.current) {
      passMouseEvent(getCapturedMouseEvent(0, 0, event.button === 0 ? 0x00 : 0x01))
      return
    }
    const evt = getClickEvent(event, event.button === 0 ? 0x00 : 0x01)
    if (!evt) return
    passMouseEvent(evt)
  }

  const handleMouseMove = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    if (mouseCaptured.current) {
      const evt = getCapturedMouseEvent(event.movementX, event.movementY)
      if (evt.x !== 0 || evt.y !== 0) passMouseEvent(evt)
      return
    }
    const evt = scaleMouseEvent(event)
    if (handleGetOverrideHires() && !lockHgrMagnifier) {
      setMagnifierMouseLoc([event.clientX, event.clientY])
    }
    if (!evt) {
      setWithinScreen(false)
      return
    }
    setWithinScreen(true)
    passMouseEvent(evt)
  }

  const handleMouseEnter = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    setFocus()
    for (const release of getMouseButtonReleaseEvents(event.buttons, isTouchDevice)) {
      passMouseEvent(release)
    }
  }

  const handleCanvasResize = (canvas: HTMLCanvasElement | null) => {
    if (!canvas) return "0px"

    window.clearTimeout(resizeTimer)
    window.cancelAnimationFrame(resizeFrame)
    resizeTimer = window.setTimeout(() => {
      resizeFrame = window.requestAnimationFrame(() => {
        resizeFrame = window.requestAnimationFrame(() => {
          const width = canvas.offsetWidth
          const height = canvas.offsetHeight
          let scanlinesLeft = 0
          let scanlinesTop = 0
          const isFullScreen = document.fullscreenElement === canvas.parentElement

          if (!isFullScreen) {
            let marginLeft = canvas.offsetLeft + width * xmargin
            let marginTop = canvas.offsetTop + height * ymargin

            if (isMinimalTheme()) {
              const appleScreenWidth = width //- 2 * width * xmargin //+ 20
              const appleScreenHeight = height //- 2 * height * ymargin
              marginLeft = (window.innerWidth - appleScreenWidth) / 2
              marginTop = Math.min((window.innerHeight - appleScreenHeight) / 2, 75)
              const debugSection = document.getElementsByClassName("flyout-top-right")[0] as HTMLElement
              if (debugSection && debugSection.offsetWidth > 200) {
                marginLeft = Math.max(Math.min(marginLeft, (debugSection.offsetLeft - appleScreenWidth) / 2), 0)
              }
              scanlinesLeft = marginLeft
              scanlinesTop = marginTop
              canvas.style.marginLeft = `${scanlinesLeft}px`
              canvas.style.marginTop = `${scanlinesTop}px`
            } else {
              canvas.style.marginLeft = "0px"
              canvas.style.marginTop = "0px"
              scanlinesLeft = canvas.offsetLeft
              scanlinesTop = canvas.offsetTop
            }
          } else {
            const marginLeft = Math.max((window.innerWidth - width) / 2, 0)
            const marginTop = Math.max((window.innerHeight - height) / 2, 0)
            canvas.style.marginLeft = `${marginLeft}px`
            canvas.style.marginTop = `${marginTop}px`
            scanlinesLeft = 0
            scanlinesTop = 0
          }

          document.body.style.setProperty("--scanlines-left", `${scanlinesLeft}px`)
          document.body.style.setProperty("--scanlines-top", `${scanlinesTop}px`)
          document.body.style.setProperty("--scanlines-width", `${width}px`)
          document.body.style.setProperty("--scanlines-height", `${height}px`)
          document.body.style.setProperty("--scanlines-size", `${height / 192}px`)
        })
      })
    }, 0)

    return canvas.style.marginLeft
  }

  const handleBodyKey = (
    type: "keydown" | "keyup",
    handler: (event: keyEvent) => void
  ) => {
    const listener: EventListener = (event) => {
      const modal = document.getElementsByClassName("modal-overlay")
      const target = event.target as HTMLElement

      if (
        type === "keydown" &&
        target.tagName !== "CANVAS" &&
        (event as unknown as keyEvent).code === "Tab"
      ) {
        didNavigateWithKeyboard.current = true
      }

      if (
        !didNavigateWithKeyboard.current &&
        !modal.length &&
        (target.tagName === "BODY" || target.tagName === "BUTTON" || target.id === "veraCanvas")
      ) {
        handler(event as unknown as keyEvent)
      }
    }

    window.addEventListener(type, listener)

    return listener
  }

  // To make sure this only gets called once, do not add dependencies such as RenderCanvas.
  useEffect(() => {
    mainCanvas = document.getElementById("apple2canvas") as HTMLCanvasElement
    mainCanvas.addEventListener("copy", () => { handleCopyToClipboard() })
    const paste = (e: object) => { pasteHandler(e as ClipboardEvent) }
    mainCanvas.addEventListener("paste", paste)
    window.addEventListener("blur", handleWindowBlur)
    document.addEventListener("visibilitychange", handleVisibilityChange)
    const handleFullscreenChange = () => {
      setIsCanvasFullScreen(document.fullscreenElement === mainCanvas?.parentElement)
      handleResize()
      handleCanvasResize(mainCanvas)
    }
    document.addEventListener("fullscreenchange", handleFullscreenChange)
    ensureGamepadEventListeners()
    handleResize()

    new ResizeObserver(entries => {
      for (const entry of entries) {
        handleCanvasResize(entry.target as HTMLCanvasElement)
      }
    }).observe(mainCanvas)
    // Set initial state here since displayconfig.tsx only updates it on toggle.
    toggleScanlines(getShowScanlines())

    window.requestAnimationFrame((t) => renderCanvasRef.current(t))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Add listener to handle keys when canvas is not in focus.
  // Remove listeners when hot-reloading.
  useEffect(() => {
    const keyDownListener = handleBodyKey("keydown", handleKeyDown)
    const keyUpListener = handleBodyKey("keyup", handleKeyUp)

    return () => {
      window.removeEventListener("keydown", keyDownListener)
      window.removeEventListener("keyup", keyUpListener)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // F1 toggles the pointer lock; Escape releases it without our involvement, so
  // the capture flag follows the browser rather than our own guess.
  useEffect(() => {
    const handlePointerLockChange = () => {
      const locked = !!myCanvas.current && document.pointerLockElement === myCanvas.current
      if (locked === mouseCaptured.current) return
      mouseCaptured.current = locked
      if (locked) {
        capturedMousePos.current = { ...lastMousePos.current }
      } else {
        // A lock lost mid-drag would otherwise leave the button held down.
        passMouseEvent({ x: 0, y: 0, buttons: 0x00 })
        passMouseEvent({ x: 0, y: 0, buttons: 0x01 })
      }
    }
    document.addEventListener("pointerlockchange", handlePointerLockChange)
    return () => document.removeEventListener("pointerlockchange", handlePointerLockChange)
  }, [])

  const setFocus = () => {
    if (mainCanvas) {
      (mainCanvas as HTMLCanvasElement).focus({ preventScroll: true })
    }
  }

  const isTouchDevice = "ontouchstart" in document.documentElement
  const noBackgroundImage = isTouchDevice || isCanvasFullScreen || isCanvasOnlyTheme()

  // useEffect(() => {
  //   if (handleGetOverrideHires() && updateHgr) {
  //     setUpdateHgr(false)  // no need for setTimeout inside an effect
  //     if (hgrMagnifier[0] !== -1 && (hgrMagnifier[0] !== hgrMagnifierLocal[0] || hgrMagnifier[1] !== hgrMagnifierLocal[1])) {
  //       setHgrMagnifierCoord(hgrMagnifier)
  //       setshowHgrMagnifier(true)
  //     }
  //   }
  // // eslint-disable-next-line react-hooks/exhaustive-deps
  // }, [updateHgr, hgrMagnifier])

  const cursor = (handleGetShowAppleMouse() && withinScreen) ?
    `url(${window.assetRegistry.dotCursor}), none` : "default"

  const machine = handleGetMachineName()
  const machineTraits = getMachineTraits(machine)
  const bgImg = machineTraits.isApple2Plus ?
    window.assetRegistry.bgImgApple2Plus : window.assetRegistry.bgImage
  const backgroundImage = noBackgroundImage ? "" : `url("${new URL(bgImg, document.baseURI).href}")`

  return (
    <span className="canvas-text scanline-gradient"
      style={{ "--monitor-frame-image": backgroundImage,} as React.CSSProperties}>
      <canvas ref={myCanvas}
        id="apple2canvas"
        className="main-canvas"
        style={{
          cursor: cursor,
          borderColor: (machineTraits.isApple2Plus || getTheme() === UI_THEME.DARK) ? "black" : "#583927",
          borderRadius: noBackgroundImage ? "0" : "18px",
          borderWidth: (noBackgroundImage || machineTraits.isApple2Plus) ? "0" : "2px",
        }}
        width={width} height={height}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onMouseEnter={handleMouseEnter}
        onMouseDown={isTouchDevice ? setFocus : (e) => { setFocus(); handleMouseDown(e) }}
        onMouseUp={isTouchDevice ? undefined : handleMouseUp}
        onMouseMove={isTouchDevice ? undefined : handleMouseMove}
        onFocus={() => { didNavigateWithKeyboard.current = false }}
      />
      {/* Use hidden canvas/context so image rescaling works in iOS < 15.
          See graphics.ts drawImage(). Big enough for either geometry: the
          legacy Apple II 560x384 image, or the Apple IIgs Super Hi-Res
          640x400 screen (200 scanlines doubled). */}
      <canvas ref={hiddenCanvas}
        id="hiddenCanvas"
        hidden={true}
        width={640} height={400} />
      {handleGetOverrideHires() && <HgrMagnifier mainCanvas={mainCanvas}
        mouseLoc={magnifierMouseLoc} lockHgrMagnifier={lockHgrMagnifier} />}
      {!isEmbedMode() && <KeyboardControl />}
    </span>
  )
}

export default Apple2Canvas
