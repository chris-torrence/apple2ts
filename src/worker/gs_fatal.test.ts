import { doSetRom, memGet24, memSet24, iigsSignalVbl, iigsInitInterrupts, memoryReset } from "./memory"
import { CPU65816 } from "./cpu65816"
import { setIsTesting } from "./worker2main"

// Reproduce the REAL motherboard boot path headlessly: memoryReset() (fills
// bank $00 with 0xFF) + iigsInitInterrupts() + VBL/IRQ at frame rate.
// Goal: catch the Fatal System Error 0202 path (COP / fatal handler entry).

test("IIgs boot via motherboard path, catch fatal 0202", () => {
  setIsTesting()
  doSetRom("APPLE2GS")
  memoryReset()
  const cpu = new CPU65816(memGet24, memSet24)
  cpu.reset()
  iigsInitInterrupts()

  let cops = 0
  const tail: string[] = []
  let cycles = 0
  let lastVblCycle = -1
  const N = 30000000

  for (let i = 0; i < N; i++) {
    // Frame-rate VBL: motherboard fires when (cycleCount % 17030) < 4550
    const framePos = cycles % 17030
    if (framePos < 4550 && lastVblCycle !== Math.floor(cycles / 17030)) {
      lastVblCycle = Math.floor(cycles / 17030)
      iigsSignalVbl()
      cpu.irq()
    }
    const pb = cpu.PB, pc = cpu.PC
    const opcode = memGet24((pb << 16) | pc)
    const hx = (v: number, n: number) => v.toString(16).padStart(n, "0")
    if (opcode === 0x02) cops++
    cpu.processInstruction()
    cycles += 4 // approximate; VBL cadence is what matters
    tail.push(`${hx(pb, 2)}:${hx(pc, 4)} op=${hx(opcode, 2)} A=${hx(cpu.A, 4)} X=${hx(cpu.X, 4)} Y=${hx(cpu.Y, 4)} S=${hx(cpu.S, 4)} P=${hx(cpu.P, 2)} DB=${hx(cpu.DB, 2)}`)
    if (tail.length > 30) tail.shift()
  }

  if (cops !== 0) {
    throw new Error(`Expected no COP instructions; found ${cops}.\nLast 30 trace lines:\n${tail.join("\n")}`)
  }
})
