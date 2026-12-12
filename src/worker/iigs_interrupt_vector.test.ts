import { CPU65816, Status816, VEC_E_IRQ, VEC_N_BRK, VEC_N_IRQ } from "./cpu65816"
import { s6502 } from "./instructions"
import { doSetRom, iigsClearInterrupts, iigsInterruptPending, iigsSignalVbl, memSet, memoryReset } from "./memory"
import { resetSoftSwitches } from "./softswitches"
import { setIsTesting } from "./worker2main"

// The IIgs fetches its native-mode vectors from bank $FF ROM but GS/OS keeps a
// shadow-ROM copy in bank-0 RAM while booting. The CPU must not treat those
// shadow bytes as installed handlers: doing so sent the first COP/BRK/IRQ into
// garbage and GS/OS aborted with "Fatal System Error $0308". The emulation-mode
// IRQ/BRK vector at $FFFE is genuinely writable RAM, so a handler installed
// there (e.g. the Mockingboard MBSI driver) must still win.

const makeCpu = () => {
  const ram = new Uint8Array(0x10000)
  const rom = new Uint8Array(0x10000)
  const cpu = new CPU65816(
    (address: number) => ram[address & 0xFFFF],
    (address: number, value: number) => { ram[address & 0xFFFF] = value & 0xFF },
  )
  cpu.setVectorReadCallback((address: number) => rom[address & 0xFFFF])
  cpu.S = 0x01FF
  cpu.P = 0x30
  cpu.PC = 0x0100
  // Booted machine: no classic-slot card holds the CPU IRQ line in this harness.
  s6502.flagIRQ = 0
  return { cpu, ram, rom }
}

const setVector = (memory: Uint8Array, address: number, value: number) => {
  memory[address] = value & 0xFF
  memory[address + 1] = (value >> 8) & 0xFF
}

const interrupt = (cpu: CPU65816, nativeVector: number, emulationVector: number, software: boolean) =>
  // interrupt() is the private vector-pull entry point; call it directly so the
  // test exercises the real push/vector logic without running guest code first.
  (cpu as unknown as {
    interrupt: (native: number, emulation: number, software: boolean) => void
  }).interrupt(nativeVector, emulationVector, software)

test("native IRQ ignores the bank-0 shadow-ROM bytes and resumes on the ROM vector", () => {
  const { cpu, ram, rom } = makeCpu()
  cpu.emulationMode = false
  setVector(rom, VEC_N_IRQ, 0xC074)
  setVector(ram, VEC_N_IRQ, 0x0800) // shadow-ROM byte pair, not a handler
  interrupt(cpu, VEC_N_IRQ, VEC_E_IRQ, false)
  expect(cpu.PB).toBe(0)
  expect(cpu.PC).toBe(0xC074)
  expect(cpu.waiting).toBe(false)
})

test("native BRK ignores the bank-0 shadow-ROM bytes and resumes on the ROM vector", () => {
  const { cpu, ram, rom } = makeCpu()
  cpu.emulationMode = false
  setVector(rom, VEC_N_BRK, 0xC071)
  setVector(ram, VEC_N_BRK, 0xFCB7)
  interrupt(cpu, VEC_N_BRK, VEC_E_IRQ, true)
  expect(cpu.PB).toBe(0)
  expect(cpu.PC).toBe(0xC071)
})

test("emulation IRQ honours a handler written into bank-0 $FFFE", () => {
  const { cpu, ram, rom } = makeCpu()
  cpu.emulationMode = true
  setVector(rom, VEC_E_IRQ, 0xC0F0)
  setVector(ram, VEC_E_IRQ, 0x1D72) // Mockingboard MBSI handler
  interrupt(cpu, VEC_N_IRQ, VEC_E_IRQ, false)
  expect(cpu.PB).toBe(0)
  expect(cpu.PC).toBe(0x1D72)
})

test("emulation IRQ falls back to the ROM vector when $FFFE is uninitialised", () => {
  const { cpu, ram, rom } = makeCpu()
  cpu.emulationMode = true
  setVector(rom, VEC_E_IRQ, 0xC0F0)
  ram[VEC_E_IRQ] = 0xFF
  ram[VEC_E_IRQ + 1] = 0xFF
  interrupt(cpu, VEC_N_IRQ, VEC_E_IRQ, false)
  expect(cpu.PB).toBe(0)
  expect(cpu.PC).toBe(0xC0F0)
})

const makeBoundaryCpu = (opcode: number, initialI: boolean) => {
  const { cpu, ram, rom } = makeCpu()
  cpu.PC = 0x2000
  cpu.P = initialI ? Status816.I : 0
  cpu.emulationMode = true
  ram[0x2000] = opcode
  ram[0x2001] = 0xEA
  ram[0x2002] = 0xEA
  ram[0x2003] = 0xEA
  setVector(rom, VEC_E_IRQ, 0xE000)
  return { cpu, ram }
}

// The IIgs IRQ line is level-triggered: the CPU samples the sources live at
// every instruction boundary instead of trusting a latch refreshed by the run
// loop. These boundary tests therefore drive the real VBL source through the
// memory module (enable bit $C041 bit 3) rather than poking `irqPending`.
const iigsIrqSetup = (raise: boolean) => {
  setIsTesting()
  memoryReset()
  resetSoftSwitches()
  doSetRom("APPLE2GS")
  iigsClearInterrupts()
  memSet(0xC041, 0x08) // VBL IRQ enable
  if (raise) iigsSignalVbl()
}

test("65816 CLI executes one more instruction before taking a pending IRQ", () => {
  iigsIrqSetup(true)
  const { cpu } = makeBoundaryCpu(0x58, true)
  cpu.processInstruction()
  expect(cpu.PC).toBe(0x2001)
  cpu.processInstruction()
  expect(cpu.PC).toBe(0x2002)
  cpu.processInstruction()
  expect(cpu.PC).toBe(0xE000)
})

test("65816 SEI uses the old I flag for an IRQ raised during SEI", () => {
  iigsIrqSetup(false)
  const { cpu } = makeBoundaryCpu(0x78, false)
  cpu.processInstruction()
  expect(cpu.PC).toBe(0x2001)
  iigsSignalVbl()
  cpu.processInstruction()
  expect(cpu.PC).toBe(0xE000)
})

test("65816 PLP executes one more instruction before taking a pending IRQ", () => {
  iigsIrqSetup(true)
  const { cpu, ram } = makeBoundaryCpu(0x28, true)
  cpu.S = 0x01FE
  ram[0x01FF] = 0
  cpu.processInstruction()
  expect(cpu.PC).toBe(0x2001)
  cpu.processInstruction()
  expect(cpu.PC).toBe(0x2002)
  cpu.processInstruction()
  expect(cpu.PC).toBe(0xE000)
})

test("65816 RTI takes a pending IRQ at the immediately following boundary", () => {
  iigsIrqSetup(true)
  const { cpu, ram } = makeBoundaryCpu(0x40, true)
  cpu.S = 0x01FC
  ram[0x01FD] = 0
  ram[0x01FE] = 0x01
  ram[0x01FF] = 0x20
  cpu.processInstruction()
  expect(cpu.PC).toBe(0x2001)
  cpu.processInstruction()
  expect(cpu.PC).toBe(0xE000)
})

test("65816 RTI restoring I masks an IRQ raised during RTI", () => {
  iigsIrqSetup(false)
  const { cpu, ram } = makeBoundaryCpu(0x40, false)
  cpu.S = 0x01FC
  ram[0x01FD] = Status816.I
  ram[0x01FE] = 0x01
  ram[0x01FF] = 0x20
  cpu.processInstruction()
  expect(cpu.PC).toBe(0x2001)
  iigsSignalVbl()
  cpu.processInstruction()
  expect(cpu.PC).toBe(0x2002)
})

test("a live IIgs IRQ source is taken even when the latch is clear", () => {
  iigsIrqSetup(true)
  const { cpu } = makeBoundaryCpu(0xEA, false) // NOP with I clear
  expect(cpu.irqPending).toBe(false)
  cpu.processInstruction()
  expect(cpu.PC).toBe(0xE000)
})

test("a latched IRQ whose live source is gone is ignored (level-driven line)", () => {
  // The run loop used to latch `irqPending` and the CPU trusted it, so a source
  // the guest acknowledged in between (the ROM's ADB dispatcher reading $C026)
  // could fire one spurious interrupt at the next I=0 boundary. The line is
  // level-driven, so only the live sample may decide.
  iigsIrqSetup(false)
  const { cpu } = makeBoundaryCpu(0xEA, false)
  cpu.irqPending = true
  expect(iigsInterruptPending()).toBe(false)
  for (let i = 0; i < 4; i++) cpu.processInstruction()
  expect(cpu.PC).toBe(0x2004)
})
