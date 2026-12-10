import { doSetRom, memGet24, memSet24, iigsSignalVbl, iigsInitInterrupts } from "./memory"
import { CPU65816 } from "./cpu65816"
import { setIsTesting } from "./worker2main"

// Headless IIgs boot probe: run the 65816 for a long stretch and catch a sea-of-FF crash.

test("IIgs boot runs long without crashing", () => {
  setIsTesting()
  doSetRom("APPLE2GS")
  let steps = 0
  const cpu = new CPU65816(memGet24, memSet24)
  cpu.reset()
  iigsInitInterrupts()

  const tail: string[] = []
  let ffRun = 0
  let seaOfFF = false

  const N = 4000000
  for (let i = 0; i < N; i++) {
    steps = i
    // No motherboard in this harness: fake a VBL every ~50k instructions
    // and raise the CPU IRQ line (the VBL is a hardware interrupt).
    if (i % 50000 === 0) {
      iigsSignalVbl()
      cpu.irq()
    }
    const pb = cpu.PB, pc = cpu.PC
    const opcode = memGet24((pb << 16) | pc)
    cpu.processInstruction()

    if (opcode === 0xff) {
      ffRun++
      if (ffRun > 50) seaOfFF = true
    } else {
      ffRun = 0
    }

    tail.push(`${pb.toString(16)}:${pc.toString(16)} op=${opcode.toString(16)} A=${cpu.A.toString(16)} X=${cpu.X.toString(16)} Y=${cpu.Y.toString(16)} S=${cpu.S.toString(16)} P=${cpu.P.toString(16)}`)
    if (tail.length > 30) tail.shift()

    if (pb === 0x00 && pc < 0x200) break
    if (seaOfFF) break
  }

  if (seaOfFF || steps <= 100000) {
    throw new Error(`Expected no sea of FF and more than 100000 steps; seaOfFF=${seaOfFF}, steps=${steps}.\nLast 30 trace lines:\n${tail.join("\n")}`)
  }
})
