import { doSetMachineName, doSetRunMode, doBoot, resetCpuSpeedForTesting, getCPU } from "./motherboard"
import { CPU65816 } from "./cpu65816"
import { getTextPageAsString, memGet24 } from "./memory"
import { RUN_MODE } from "../common/utility"
import { setIsTesting } from "./worker2main"

test("real motherboard IIgs boot, watch for fatal", () => {
  jest.useFakeTimers()
  setIsTesting()
  const tail: string[] = []
  try {
    doSetMachineName("APPLE2GS")
    doBoot()
    const cpu = getCPU()
    if (!(cpu instanceof CPU65816)) throw new Error("Expected an IIgs CPU")
    const hx = (v: number, n: number) => v.toString(16).padStart(n, "0")
    const processInstruction = cpu.processInstruction.bind(cpu)
    cpu.processInstruction = (callback) => {
      const pb = cpu.PB, pc = cpu.PC
      const opcode = memGet24((pb << 16) | pc)
      tail.push(`${hx(pb, 2)}:${hx(pc, 4)} op=${hx(opcode, 2)} A=${hx(cpu.A, 4)} X=${hx(cpu.X, 4)} Y=${hx(cpu.Y, 4)} S=${hx(cpu.S, 4)} P=${hx(cpu.P, 2)} DB=${hx(cpu.DB, 2)}`)
      if (tail.length > 30) tail.shift()
      return processInstruction(callback)
    }

    doSetRunMode(RUN_MODE.RUNNING, false)
    // Run ~1200 frames (20s at 60fps).
    for (let f = 0; f < 1200; f++) {
      jest.advanceTimersByTime(17)
      const text = getTextPageAsString()
      if (text.includes("Fatal System Error")) {
        throw new Error(`Fatal System Error at frame ${f}: ${text.replace(/\s+/g, " ").slice(0, 200)}`)
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${message}\nLast 30 trace lines:\n${tail.join("\n")}`, { cause: error })
  } finally {
    doSetRunMode(RUN_MODE.PAUSED, false)
    resetCpuSpeedForTesting()
    jest.useRealTimers()
  }
})
