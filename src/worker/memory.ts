import { SWITCHES, checkSoftSwitches } from "./softswitches"
import { s6502 } from "./instructions"
import { romBase64 as romBase64p } from "./roms/rom_2+"
import { romBase64 as romBase64e } from "./roms/rom_2e"
import { romBase64 as romBase64u } from "./roms/rom_2e_unenhanced"
import { romBase64 as romBase64gs } from "./roms/rom_gs"
import { romGsSystemBase64 } from "./roms/rom_gs_system"
import { romGsSystem03Base64 } from "./roms/rom_gs_system03"
// import { edmBase64 } from "./roms/edm_2e"
import { Buffer } from "buffer"
// import { isDebugging } from "./motherboard";
import { RamWorksMemoryStart, RamWorksPage, ROMpage, ROMmemoryStart, hiresLineToAddress } from "../common/utility"
import { isWatchpoint, observeMemoryWrite, setWatchpointBreak } from "./cpu6502"
import { noSlotClock } from "./nsc"
import { adbLogEnabled, noteAdbLog } from "./iigs_adb"
import { getCpuPc } from "./cpu_pc"
import { videoTerm } from "./devices/videoterm"
import { vidhd } from "./devices/vidhd"
import { isDebugging, setIigsSpeedRegister, getIigsBeamPos, getIigsBeamFrameCount, getIigsVideoClock, getIigsCpuCyclesPerRefresh, VIDEO_CYCLES_PER_LINE, VIDEO_CYCLES_PER_FRAME } from "./motherboard"
import { iigsClock } from "./iigs_clock"
import { iigsADB } from "./iigs_adb"
import { iigsEnsoniq, docAccess } from "./devices/iigs_ensoniq"
import { iwmAdvance35, iwmAdvance525Write, iwmFloppySpinning, iwmFlushWrites35, iwmGetSense35, iwmReadDataRegister, iwmReadHandshake35, iwmReadSense525, iwmRebase525Timing, iwmReset35Lines, iwmReset525PendingWrites, iwmResetTiming, iwmSettleWriteBurst35, iwmStepHead, iwmSyncDriveEnables35, iwmWriteDataRegister35, iwmWriteDataRegister525 } from "./devices/diskdata"
import { getDriveBitstreamByIndex, getDriveDataByIndex, getDriveStateByIndex } from "./devices/drivestate"

// 0x00000: main memory
// 0x10000...13FFF: ROM (including page $C0 soft switches)
// 0x14000...146FF: Peripheral card ROM $C100-$C7FF
// 0x14700...17EFF: Slots 1-7 (8*256 byte $C800-$CFFF range for each card)
// 0x17F00...: AUX/RamWorks memory (AUX is RamWorks bank 0)
// Bank1 of $D000-$DFFF is stored at 0x*D000-0x*DFFF (* 0 for main, 1 for aux)
// Bank2 of $D000-$DFFF is stored at 0x*C000-0x*CFFF (* 0 for main, 1 for aux)

const SLOTindex = 0x140
const SLOTC8index = 0x147
const SLOTstart = 256 * SLOTindex
const SLOTC8start = 256 * SLOTC8index

// Start out with only 64K of AUX memory.
// This is the maximum bank number. Each index represents 64K.
export let RamWorksMaxBank = 0
const BaseMachineMemory = RamWorksMemoryStart
// The RamWorks banks are followed by one extra page of 0xFF, which stands in
// for a bank number that has no memory behind it (see auxGetPage).
const memorySize = () => BaseMachineMemory + (RamWorksMaxBank + 1) * 0x10000 + 0x100
const unpopulatedPage = () => memorySize() / 256 - 1
export let memory = (new Uint8Array(memorySize())).fill(0)

const slotHasCard = (new Uint8Array(8)).fill(0)

// Fake status flag indicating which slot has access to $C800-$CFFF.
//   0: No slot selected but INTC8ROM is off
// 1-7: Slot number for peripheral ROM
// 255: No slot: INTC8ROM was forced on by SLOTC3ROM switch and access to $C3xx
export const C800SlotGet = () => {
  return memGetC000(0xC02A)
}

const C800SlotSet = (slot: number) => {
  memSetC000(0xC02A, slot)
}

export const RamWorksBankGet = () => {
  if (currentMachineName === "APPLE2GS") return 0
  return memGetC000(0xC073)
}

const RamWorksBankSet = (bank: number) => {
  memSetC000(0xC073, bank)
}

// Mappings from real Apple II address to memory array above.
// 256 pages of memory, from $00xx to $FFxx.
// Include one extra slot, to avoid needing memory checks for > 65535.
export const addressGetTable = new Uint32Array(257)
const addressSetTable = new Uint32Array(257)
const ADDRESS_GUARD = 0xFFFFFF

// Table entries for page i of the selected aux bank. The bank select register
// latches whatever is written to it, so a bank number beyond the installed
// memory selects no RAM at all: nothing drives the bus on a read (modeled as
// 0xFF) and a write goes nowhere. On a real RamWorks the bank bits go
// straight to the chip selects, so a partly populated card simply has holes.
const auxBankIsPopulated = () => RamWorksBankGet() <= RamWorksMaxBank
const auxGetPage = (i: number) => auxBankIsPopulated() ?
  (RamWorksPage + RamWorksBankGet() * 256 + i) : unpopulatedPage()
const auxSetPage = (i: number) => auxBankIsPopulated() ?
  (RamWorksPage + RamWorksBankGet() * 256 + i) : ADDRESS_GUARD

let currentMachineName: MACHINE_NAME = "APPLE2EE"

export const heatMapMemGet = new Float64Array(0x10000)
export const heatMapMemSet = new Float64Array(0x10000)
// Tracked incrementally as the heat maps are written, so the UI never has to
// rescan all 65536 entries per frame just to find the peak.
let heatMapMemGetMaxValue = 0
let heatMapMemGetMaxIndex = 0
let heatMapMemSetMaxValue = 0
let heatMapMemSetMaxIndex = 0

export const getHeatMapMemGet = (): Float64Array => {
  if (isDebugging) {
    return heatMapMemGet
  }
  return new Float64Array()
}

export const getHeatMapMemSet = (): Float64Array => {
  if (isDebugging) {
    return heatMapMemSet
  }
  return new Float64Array()
}

export const getHeatMapMemGetMax = () => {
  return { value: heatMapMemGetMaxValue, index: heatMapMemGetMaxIndex }
}

export const getHeatMapMemSetMax = () => {
  return { value: heatMapMemSetMaxValue, index: heatMapMemSetMaxIndex }
}

export const resetHeatMapMemGet = () => {
  heatMapMemGet.fill(0)
  heatMapMemGetMaxValue = 0
  heatMapMemGetMaxIndex = 0
}

export const resetHeatMapMemSet = () => {
  heatMapMemSet.fill(0)
  heatMapMemSetMaxValue = 0
  heatMapMemSetMaxIndex = 0
}

export const getCurrentMachineName = () => {
  return currentMachineName
}

export let gsROM = new Uint8Array(0)
// Apple IIgs system ROM (ROM 01: 128KB at banks $FE-$FF, ROM 03: 256KB at
// banks $FC-$FF). gsROM is the Mega II (IIe) ROM used by the //e machines;
// the IIgs boots from gsSystemROM.
export let gsSystemROM = new Uint8Array(0)
let iigsRomVersion: IigsRomVersion = "01"
// Bank of the first ROM bank in gsSystemROM ($FE for ROM 01, $FC for ROM 03)
// and the file offset of its last bank, which is the IIe-compatibility ROM
// and the source of the language-card / internal-ROM overlay reads.
let iigsRomFirstBank = 0xFE
let iigsRomBankFFOffset = 0x10000
export const setIigsRomVersion = (version: IigsRomVersion) => {
  if (version === iigsRomVersion) return false
  iigsRomVersion = version
  return true
}
// gssquared treats any image with four ROM banks as a ROM 03.
export const isIigsRom03 = () => gsSystemROM.length >= 0x40000
export const iigsRegisters = new Uint8Array(256)
export const megaIIAux = new Uint8Array(65536)
export const megaIIMain = new Uint8Array(65536)
iigsRegisters[0x36] = 0x80 // Default fast speed
// ROMBANK lives in $C068 bit 1 and is toggled by any access to $C028 (the data
// bits are ignored).  On ROM 01 it masks bit 14 off the Mega II ROM windows, so
// $D000-$FFFF reads $9000-$BFFF of the IIe compatibility image and the
// $C100-$CFFF firmware window reads $8100-$8FFF.  ROM 03 stores the bit but its
// CYA pin is grounded, so nothing moves (gssquared iigs_mega_rom_offset).
export const iigsMegaRomOffset = (offset: number): number =>
  (!isIigsRom03() && (iigsRegisters[0x68] & 0x02) !== 0) ? (offset & ~0x4000) : offset
// $C02D SLTROMSEL: bit N = 1 maps slot N's card ROM, 0 leaves the motherboard's
// slot firmware mapped. Reset value is 0 (gssquared mmu_iigs); the slot
// configuration sets it at boot and on reset.
export let iigsSlotRegister = 0
export const setIigsSlotRegister = (val: number) => { iigsSlotRegister = val }
// IIgs interrupt state, mirroring web-a2e's iigs_memory: $C046 reports which
// sources are pending (bit3 VBL, bit4 quarter-second) plus bit7 = "a source
// is pending AND enabled". The flags survive reads; only $C047 clears them.
let vblPending = false
let quarterSecondPending = false
const sccRegSelect = [0, 0] // [Channel B ($C038), Channel A ($C039)]
// SCC channel A is the IIgs built-in printer port. Only the pieces the ROM's
// printer firmware actually drives are modelled: an always-idle transmitter
// with the handshake lines asserted, and data writes handed to the printer
// stream. RR0 bit 2 = Tx buffer empty, bit 3 = DCD, bit 5 = CTS. The slot-1
// firmware reads RR0 through FF:C17A (`LDA $BFFD,Y`, where the slot table at
// FF:4DDE,X gives Y = $3C so the access lands on $C039) while it emits each
// byte; with only bit 2 set the firmware never leaves that loop, which is the
// machine freeze a PR#1 followed by PRINT produced before this.
const SCC_CHANNEL_A_RR0_IDLE = 0x04 | 0x08 | 0x20
const SCC_CHANNEL_A_RR0_RX_READY = 0x01 // "receive character available"
// RR1: bit 0 "all sent" plus the residue bits GSport reports (0x07). A driver
// that waits here after writing a command must see the transmitter idle.
const SCC_CHANNEL_A_RR1_ALL_SENT = 0x07
let sccPrinterSink: ((value: number) => void) | undefined
// Bytes the printer sends back to the computer. Index 0 = SCC channel B (the
// modem port), 1 = channel A (the printer port). GS/OS's native print stack
// reaches the printer through channel B: the ROM serial firmware at FF:4A4E
// waits on that channel's RR0 and then writes each byte to $C03A, so the reply
// to the ImageWriter II driver's ESC '?' identity query has to come back on
// channel B there, while the IIe-compatible slot-1 firmware PR#1 path uses
// channel A. Both queues advertise their first byte in RR0 bit 0 and hand each
// byte to the matching data port read.
const sccRxQueue: number[][] = [[], []]
// The ImageWriter II answers ESC '?' with its identity string: 0x00 "IW10CF"
// and a CR that terminates the line. GS/OS's ImageWriter driver reads it with
// the serial "read line" helper (max 8 bytes into an 8-byte buffer, see the
// driver's PEA $0008 / JSL $E10000) and only completes on the CR terminator --
// the same layout GSport uses for the ImageWriter LQ ("0x0D //CR terminates
// string"). Without the CR the read waits forever for another byte, which is
// the GS/OS print hang: the guest spin at ROM FF:4AE6 is exactly that wait.
// A real printer replies while the byte is still on the wire, so the string is
// queued from inside the transmit-data write; the driver polls the port
// immediately after the query and a worker -> UI -> worker round trip is far
// too slow for that.
const IWII_ID_STRING = [0x00, 0x49, 0x57, 0x31, 0x30, 0x43, 0x46, 0x0d]
// Last transmitted byte per channel, so an ESC '?' split over two writes is
// still recognised (index matches sccRxQueue).
const sccPrevTxByte = [-1, -1]
export const setIigsSccPrinterSink = (sink: ((value: number) => void) | undefined) => {
  sccPrinterSink = sink
  for (const queue of sccRxQueue) queue.length = 0
}

// The ImageWriter II device model answers its own identity query, so the reply
// is generated at the hardware level instead of being queued from the UI
// printer (which would arrive after the driver had already given up, and would
// duplicate this string). ESC '?' is what GS/OS's ImageWriter driver sends
// right after ESC 'H' when it opens the printer.
const answerPrinterIdentityQuery = (channel: number, value: number) => {
  if (sccPrevTxByte[channel] !== 0x1B || (value & 0xFF) !== 0x3F) return
  sccPrevTxByte[channel] = -1
  for (const byte of IWII_ID_STRING) {
    if (sccRxQueue[channel].length >= 256) break
    sccRxQueue[channel].push(byte)
  }
}

// Z85C30 SCC interrupt state. GS/OS's ImageWriter driver never polls the
// receive register: the port is serviced from the ROM's serial firmware IRQ
// handler, which selects RR3 on $C039 to see which source is pending, takes the
// byte from $C03B and hands it to GS/OS. With RR3 always reading 0 the printer's
// ESC '?' identity reply sits in the FIFO forever and the job stays at
// "Printing in progress". Register numbers follow the Z8530: RR3 read from the
// channel-A control port carries channel A's pending bits in bits 3-5 (bit 3 =
// receive) and channel B's in bits 0-2 (GSport scc_read_reg), and WR9 bit 3 is
// the master interrupt enable (GSport scc_evaluate_ints reads it from channel A).
const sccWr = [new Uint8Array(16), new Uint8Array(16)] // [Channel B, Channel A]
const sccRxIntMode = (channel: number) => (sccWr[channel][1] >> 3) & 0x3
// A receive interrupt is pending while data is waiting and WR1 enables Rx
// interrupts (mode 2 = "interrupt on all characters", mode 1 = on the first).
// Deriving it from the FIFO keeps the handler's "reset Rx int" command from
// losing bytes: the line drops by itself once the last byte is read, exactly
// like the RR0 bit-0 condition the same handler tests.
const sccRxIntPending = (channel: number) =>
  sccRxQueue[channel].length > 0 && sccRxIntMode(channel) !== 0
// Transmit interrupt pending. The Z85C30 latches it when the transmitter goes
// from full to empty while WR1 bit 1 enables it, and it stays latched until the
// next character is written to the transmit buffer or software issues WR0
// command 5 ("reset Tx int pending"); reading RR0/RR3 does not clear it.
//
// This is the one that gates the printer port under GS/OS. GS/OS's print stack
// does not write $C03B from its own code: it queues the job and relies on the
// ROM serial ISR, which loops on RR3 and moves each byte out of the queue after
// acknowledging a transmit interrupt. With no Tx IP bit in RR3 the ISR never
// runs, no byte ever reaches $C03B, and the job sits forever at "Printing in
// progress" - the same hang gssquared documents in Docs/SCC8530_Serial.md.
// RR3 carries channel A's bits in 3-5 (bit 5 Rx, bit 4 Tx, bit 3 ext/status)
// and channel B's in 0-2, per the Z85C30 register map.
const sccTxIrqCondition = [false, false] // [Channel B, Channel A] transmitter went full -> empty
const sccTxIntPending = (channel: number) =>
  (sccWr[channel][1] & 0x02) !== 0 && sccTxIrqCondition[channel]
// WR9 bit 3 is the master interrupt enable. WR9 is a global register on the
// Z85C30 and either channel's control port can write it, so both copies count.
const sccMie = () => (((sccWr[1][9] | sccWr[0][9]) & 0x08) !== 0)
const sccInterruptPending = () =>
  sccMie() && (sccRxIntPending(0) || sccRxIntPending(1) ||
    sccTxIntPending(0) || sccTxIntPending(1))

// One byte handed to an SCC transmitter. The data port ($C03B for channel A,
// $C03A for channel B) and WR8 written through the matching control port are
// the same transmit buffer on the Z85C30 and GS/OS's serial drivers use the
// control-port form as well, so both paths have to reach the printer sink and
// the identity query decoder. The transmitter completes instantly here, so
// every byte relatches the transmit interrupt condition - that is what keeps
// the ROM serial ISR pulling the next byte out of GS/OS's output queue.
const sccChannelTxByte = (channel: number, value: number) => {
  // The printer's identity reply is part of the device, not the UI: queue it
  // before the driver's next status poll.
  answerPrinterIdentityQuery(channel, value)
  sccPrevTxByte[channel] = value & 0xFF
  sccPrinterSink?.(value)
  sccTxIrqCondition[channel] = true
}
// Take the next received character. The Z85C30 shows the receive buffer in two
// places: the channel's data port ($C03A for channel B, $C03B for channel A) and
// RR8, read through the channel's control port. Both read the same FIFO, and the
// Apple IIgs serial firmware's interrupt handler uses the RR8 form, so returning
// a constant 0 there left received bytes queued forever and kept RR0's "receive
// character available" bit (and, before the RR3 gating fix, RR3's Rx IP bit)
// stuck at its asserted state.
const sccRxDequeue = (channel: number) => {
  if (sccRxQueue[channel].length === 0) return 0x00
  const byte = sccRxQueue[channel].shift()!
  return byte
}

let vgcIntReg = 0 // $C023: bit 0: ext int en, bit 1: scanline en, bit 2: 1-sec en, bit 5: scanline asserted, bit 6: 1-sec asserted, bit 7: vgc irq asserted

// Latency of a raised/acknowledged IIgs IRQ source. The run loop used to
// re-evaluate the level-driven $C046 line after every instruction; the batch
// loop only re-evaluates it on its 32-CPU-cycle housekeeping tick, which is
// 11.4 us at 2.8 MHz - 18% of a scanline. Raster-synced software (DreamGrafix
// 3200-colour writes each line's palette inside that line's own budget) needs
// the scanline IRQ to arrive on the scanline, so the sources themselves flag
// their changes and the loop resyncs the line immediately after them.
let iigsIrqLevelDirty = true
export const iigsIrqMarkDirty = (): void => { iigsIrqLevelDirty = true }
export const iigsIrqLevelChanged = (): boolean => {
  if (!iigsIrqLevelDirty) return false
  iigsIrqLevelDirty = false
  return true
}

export const iigsSignalVbl = () => { vblPending = true; iigsIrqLevelDirty = true }
export const iigsSignalQuarterSecond = () => { quarterSecondPending = true; iigsIrqLevelDirty = true }
export const iigsSignalOneSecond = () => {
  vgcIntReg |= 0x40 // Bit 6 = 1-sec asserted
  if (vgcIntReg & 0x04) { // Bit 2 = 1-sec enable
    vgcIntReg |= 0x80
  }
  iigsRegisters[0x23] = vgcIntReg
  iigsIrqLevelDirty = true
}
export const iigsSignalScanline = () => {
  vgcIntReg |= 0x20 // Bit 5 = scanline asserted
  if (vgcIntReg & 0x02) { // Bit 1 = scanline enable
    vgcIntReg |= 0x80
  }
  iigsRegisters[0x23] = vgcIntReg
  iigsIrqLevelDirty = true
}
export const iigsGetVblPending = () => vblPending
export const iigsClearInterrupts = () => {
  vblPending = false
  quarterSecondPending = false
  sccRegSelect[0] = 0
  sccRegSelect[1] = 0
  sccWr[0].fill(0)
  sccWr[1].fill(0)
  sccTxIrqCondition[0] = false
  sccTxIrqCondition[1] = false
  for (const queue of sccRxQueue) queue.length = 0
  sccPrevTxByte[0] = -1
  sccPrevTxByte[1] = -1
  vgcIntReg = 0
  iigsIrqLevelDirty = true
  iigsRegisters[0x23] = 0;
  (globalThis as any).cpu?.clearIrq?.()
}

// The VGC interrupt register has latched enable bits that are not rebuilt by
// resetting the $C020-$C04F bytes in `iigsRegisters`: the register itself is a
// module variable, and after a restore it stays at zero while the RAM byte reads
// back the enables GS/OS wrote. The scanline enable in particular is what makes
// the Event Manager erase and redraw its cursor - without it a restored desktop
// keeps the factory cursor in the top-left corner even though ADB motion reaches
// the guest. Save the register and its pending flags as their own block.
export const iigsGetVgcSaveState = (): IIGSVGCSaveState => ({
  vgcIntReg,
  vblPending,
  quarterSecondPending,
})

export const iigsRestoreVgcSaveState = (state: IIGSVGCSaveState | undefined) => {
  iigsIrqLevelDirty = true
  if (state) {
    vgcIntReg = state.vgcIntReg
    vblPending = state.vblPending
    quarterSecondPending = state.quarterSecondPending
    iigsRegisters[0x23] = state.vgcIntReg
    return
  }
  // Older save states only carry the $C023 byte through `iigsRegisters`. Its
  // asserted bits describe the moment of the save, not the restored machine, so
  // keep only the enables; the next VGC line can assert the interrupt again.
  vgcIntReg = iigsRegisters[0x23] & 0x07
  iigsRegisters[0x23] = vgcIntReg
  vblPending = false
  quarterSecondPending = false
}

export const iigsInterruptPending = (): boolean => {
  if (iigsADB.interruptPending()) return true
  // SCC channel A (printer port) receive interrupt: the ROM's serial firmware
  // takes the reply bytes from the FIFO, so the line has to be visible to the
  // 65816 before the guest sees $C039.
  if (sccInterruptPending()) return true
  if (vblPending && (iigsRegisters[0x41] & 0x08)) return true
  if (quarterSecondPending && (iigsRegisters[0x41] & 0x10)) return true
  if (vgcIntReg & 0x80) return true
  // Ensoniq ES5503 sound interrupt pending
  if (iigsEnsoniq.irqPending()) return true
  return false
}

// The Mega II video scanner counters, exposed to the CPU at $C02E/$C02F.
// Format per the Apple IIgs Hardware Reference and gssquared
// `VideoScannerII.hpp::get_vcounter()`, which counts scanlines as
//   vert < 192  -> $100 + vert      (visible)
//   vert < 256  -> $1C0 + vert-192  (VBL)
//   else        -> $0FA + vert-256  (the last six rows)
// The wrap is the part that is easy to get wrong: the counter is 9 bits, so
// $1FF + 1 is $000, and gssquared then forces it to $0FA - the final six rows
// are $0FA-$0FF, *not* $1FA-$1FF. So $C02E (`vcounter >> 1`) is $80-$DF visible,
// $E0-$FF for the first 64 VBL rows and $7D-$7F for the last six, and $C02F
// carries bit 0 of the counter in bit 7 plus the 7-bit horizontal counter.
// Software polls these inside a tight `LDA $C02E / CMP #$E8 / BNE` to catch a
// spot in VBL for flicker-free drawing (Tass Times cursor refresh froze forever
// because this register read a static 0), so it must track the frame clock.
// Reading $C02E *and* $C02F as one 16-bit access and reassembling the 9-bit
// counter is the same wait in the other direction, and real GS/OS code does it:
// Stars & Planets spins on the reconstructed counter `== $00FA`, which only the
// $0FA-$0FF wrap produces, so with the wrap modelled as $1FA-$1FF its title
// screen paints and then the program never starts - the screen freezes on the
// keystroke (gs_stars.test.ts).
// The frame layout mirrors motherboard.ts: the first vblCycles of every frame
// are the VBL rows (that is what $C019/VBLIRQ are keyed to), then 192 visible
// rows.
function noteVcountRead(v: number): void {
  shrDbg.vcountReads++
  if (shrDbg.trace && shrDbg.vcountVals.size < 512) shrDbg.vcountVals.add(v)
}

const readIigsVideoCounter = (wantHorz: boolean): number => {
  // One scan index for both counters, exactly like gssquared's VideoScannerII:
  // 65 video cycles per line, 262 lines per refresh, so $C02E and $C02F are two
  // views of the same beam position and can never drift out of phase. The old
  // model rederived them from the CPU-cycle frame with the vertical rows on the
  // VBL length (178.0 video cycles) and the horizontal counter on the visible
  // length (178.5): at a VBL row start the hcounter sat nearly a whole line
  // behind, and beam-racing code (XMAS Demo waits for `$C02E == $F0`, then
  // branches on $C02F) never saw its window.
  const scan = Math.max(0, Math.min(VIDEO_CYCLES_PER_FRAME - 1, Math.floor(getIigsBeamPos())))
  const line = Math.floor(scan / VIDEO_CYCLES_PER_LINE)
  const hstep = scan - line * VIDEO_CYCLES_PER_LINE // 0..64
  // Our refresh opens with the 70 VBL rows (see motherboard.ts): rows 192-261,
  // i.e. $1C0-$1FF for the first 64 and the $0FA wrap for the last six, then the
  // 192 visible rows ($100-$1BF). gssquared `get_vcounter()` counts the same way.
  let vert: number
  if (line < 70) {
    vert = line < 64 ? 0x1c0 + line : 0xfa + (line - 64)
  } else {
    vert = 0x100 + (line - 70)
  }
  if (wantHorz) {
    // Horizontal counter: 65 values per row, $00 then $40-$7F (hbl first), and
    // bit 7 carries bit 0 of the vertical counter.
    const horz = hstep === 0 ? 0 : 0x40 + hstep - 1
    const v = (((vert & 1) << 7) | horz) & 0xff
    noteVcountRead(v)
    return v
  }
  const v = (vert >> 1) & 0xff
  noteVcountRead(v)
  return v
}


// The IIgs border is part of the raster, not a decoration: $C034's low nibble is
// the border colour, and software paints it by writing that register at dot-timed
// positions while the beam is inside the border rows. One refresh of writes is
// therefore the whole picture, and nothing else in the machine can paint it. The
// XMAS Demo draws its scrolling message under the X-MAS logo exactly this way
// (bank-0 routine $43BC: wait for `$C02E == $DF`, drop SHR, then ~300 STX/STZ $34
// at three-cycle spacing across the bottom border rows), so an emulator that only
// stores $C034 loses the message: apple2ts did, and the menu marquee never showed.
//
// The whole refresh is kept, not just the rows that carry the top and bottom
// bands: the visible picture rows have their own border colour in the left and
// right margins (the 48/56 pixels beside the 640-pixel SHR window), and the demo's
// first screen paints those too - a grey picture inside a black frame means the
// side borders were never sampled. gssquared's border texture is one sample per
// video cycle, and our refresh runs the 70 border/VBL rows first (gssquared's
// 192-261: bottom border 1-21, blanking, then top border 51-69) followed by the
// 192 visible picture rows 70-261, so the raster rows line up one to one.
const BORDER_ROWS = 262
// 65 video cycles per line, spelled out instead of read from motherboard: the two
// modules import each other, so that constant is still undefined while this module
// initializes and the buffer below would come out empty.
const BORDER_CYCLES_PER_ROW = 65
const BORDER_RASTER_SIZE = BORDER_ROWS * BORDER_CYCLES_PER_ROW
const borderRaster = new Uint8Array(BORDER_RASTER_SIZE) // refresh being scanned
const borderDisplay = new Uint8Array(BORDER_RASTER_SIZE) // last complete refresh
let borderLastCycle = 0
let borderLastColor = 0

const paintBorderSpan = (from: number, to: number, color: number) => {
  if (to <= from) return
  borderRaster.fill(color, Math.max(0, from), Math.min(BORDER_RASTER_SIZE, to))
}

// Seal one refresh of border writes and hand it to the renderer. The colour still
// on the wire runs to the end of the refresh; finish it there, publish the
// completed raster, then start the new refresh already carrying that colour (the
// register did not reset).
const sealBorderRaster = () => {
  paintBorderSpan(borderLastCycle, BORDER_RASTER_SIZE, borderLastColor)
  borderDisplay.set(borderRaster)
  borderRaster.fill(borderLastColor)
  borderLastCycle = 0
}

// Every $C034 write on a IIgs: the colour goes on the wire at the beam position of
// the write and stays there until the next one, so paint span (previous write, this
// write) with the previous colour before recording the new one. The beam position
// is passed in rather than read here so the capture can be exercised directly.
//
// Publishing is NOT done here. A refresh is one picture, and the only point where
// every write of that picture is in the buffer is the video refresh boundary (see
// beginShrFrame), exactly like the SHR seal. Sealing at "the first write of the
// next refresh", which this used to do by assuming that write lands behind the
// previous one, publishes whatever happens to be painted so far: the X-MAS Demo's
// split-demo card paints its bottom-border bars from a routine whose first write
// moves with the animation, so some refreshes had no behind-the-last-write and
// republished the previous picture, and the five red bars stuttered between
// consecutive frames (visible at every CPU speed, including $C036 slow mode).
// A write that goes backwards inside a refresh now just repaints from the lower
// scan so the later write wins; the frame is sealed once, at the boundary.
export const noteBorderColorWrite = (nibble: number, beamCycle: number) => {
  const scan = Math.max(0, Math.min(VIDEO_CYCLES_PER_FRAME - 1, Math.floor(beamCycle)))
  if (scan < borderLastCycle) borderLastCycle = scan
  paintBorderSpan(borderLastCycle, scan, borderLastColor)
  borderLastColor = nibble
  borderLastCycle = scan
}

export const getBorderDisplay = (): Uint8Array => borderDisplay
const resetBorderRaster = () => {
  borderRaster.fill(0)
  borderDisplay.fill(0)
  borderLastCycle = 0
  borderLastColor = 0
}

// The Sony 3.5" LSS runs off the machine's video clock, not the CPU clock:
// gssquared Floppy35_woz::head_advance_per_cycle() advances
// (4 * POSITION_ADV_PER_CYCLE * 16) / optimal_bit_timing = 1024/opt sixty-fourths
// of a bit cell per *video* cycle, which is 8/opt bit cells per video cycle
// (0.5 for the 2 us cell every 3.5" image declares). Converting through the
// effective CPU clock keeps the media rate exact in every speed mode, including
// $C036 slow mode where a bit cell really is two CPU cycles.
// A 2.8 MHz IIgs is the machine every slot-5 title was written against: the
// ROM's 3.5" reader needs ~45 CPU cycles per byte (8 bit cells of the 2 us cell)
// and 46727 cycles per refresh is exactly what it gets. That reference span is
// what the slot-5 media turbo below ties the bit cell to.
export const IIGS_28_CYCLES_PER_REFRESH = 46727
// Slot-5 3.5" media turbo. The faithful cell above is a span of *wall* time (2
// us, the video clock the LSS runs from), and that makes the disk's wall time
// independent of the Settings speed - the reported symptom. Real GS software is
// written against a fixed CPU budget per byte, not against a wall clock, so
// clocking the same number of bit cells per *CPU cycle* keeps the guest's
// cycles-per-byte budget exactly as on a 2.8 MHz IIgs while the disk's wall time
// scales with the selected speed:
//   1.02 MHz (Normal IIe): media slows to a 2.7x longer byte, which is the only
//     way the 3.5" reader can keep up at all - it cannot at 1986 speed.
//   2.8 MHz  (Normal GS):  identical to the faithful model, 2 us per cell.
//   7.1/14.3 MHz: the disk data rate rises with the CPU, so a load is not 2.5x
//     or 5x slower in wall time than the same load at 2.8 MHz.
// Gated by the browser's disk-load acceleration (motherboard.ts owns the flag);
// tests leave it off so the faithful cell stays pinned.
let iigs35MediaTurbo = false
export const setIigs35MediaTurboForTesting = (turbo: boolean) => {
  iigs35MediaTurbo = turbo
}
export const getIigs35MediaTurboForTesting = () => iigs35MediaTurbo
const iigsDiskBitCellCycles35 = (driveIndex: number) => {
  const optimalTiming = getDriveStateByIndex(driveIndex).optimalTiming || 16
  if (iigs35MediaTurbo) {
    return (IIGS_28_CYCLES_PER_REFRESH / VIDEO_CYCLES_PER_FRAME) * (optimalTiming / 8)
  }
  return (getIigsCpuCyclesPerRefresh() / VIDEO_CYCLES_PER_FRAME) * (optimalTiming / 8)
}
export const iigsDiskBitCellCycles35ForTesting = (driveIndex: number) =>
  iigsDiskBitCellCycles35(driveIndex)
// How recent a slot-5 data/handshake access has to be for the turbo pacer in the
// run loop to consider the machine media-bound (see motherboard.ts). A streaming
// sector is polled every few cycles, so a frame's worth of slack is plenty.
// The accesses must also be dense: GS/OS checks the slot-5 handshake now and
// then to look for a disk (at the desktop, once a second), and a lone poke is
// not a transfer - only back-to-back register traffic is.
const IIGS_35_STREAM_GAP_CYCLES = 256
let iigs35LastTransferCycle = -1
let iigs35Streaming = false
export const iigs35MarkTransfer = () => {
  const gap = iigs35LastTransferCycle < 0 ? Infinity : s6502.cycleCount - iigs35LastTransferCycle
  iigs35Streaming = gap >= 0 && gap <= IIGS_35_STREAM_GAP_CYCLES
  iigs35LastTransferCycle = s6502.cycleCount
}
export const iigsSlot5TransferActive = (windowCycles: number) => {
  if (!iigs35Streaming || iigs35LastTransferCycle < 0) return false
  return s6502.cycleCount - iigs35LastTransferCycle <= windowCycles
}
export const resetIigsSlot5TransferForTesting = () => {
  iigs35LastTransferCycle = -1
  iigs35Streaming = false
}

// The Sony 3.5" mechanism coasts for ~0.5 s of machine time after /ENBL drops
// (gssquared Floppy35_woz::schedule_motor_off, half a second of the 14.318 MHz
// clock). Machine time, not CPU cycles, so it is spelled in frames of the
// effective clock like the IWM's own one-second /ENBL holdover.
const iigsCoastCycles = () => getIigsCpuCyclesPerRefresh() * 30

// The Sony mechanism's own timers (seek settle, spindle spin-up) are spelled in
// 1.023 MHz video cycles in gssquared (Floppy35_woz::update_timers compares
// against clock->get_vid_cycles()), while the drive model latches them in CPU
// cycles. Do not install the conversion factor from here: devices/diskdata.ts
// imports this module, so when a caller loads diskdata first (jest's
// fluxdrive/fluxseek suites do) the exported setter is still unbound while this
// module's top level runs. motherboard.ts doSetMachineName registers the live
// ratio instead, next to the paddle clock source.

// IWM (Integrated Woz Machine) state for Apple IIgs ($C0E0-$C0EF)
let iwmQ6 = false
let iwmQ7 = false
let iwmMotorOn = false
let iwmDriveSelect = 0
let iwmMode = 0
// EN35: 0 = the 5.25" drive pair in slot 6, 1 = the 3.5" pair in slot 5.
// On the IIgs this is a bit of the Disk Control Port ($C031), not an IWM
// register - the IWM simply reroutes /ENBL to the selected family.
let iwmEnable35 = false
// Disk Control Port ($C031) state. Only EN35 (bit 6) is wired up so far; HDSEL
// (bit 7) selects the side/track on a 3.5" drive and is passed through.
let iwmDiskRegister = 0
// First drive-state index of each IIgs floppy slot: 2 = slot 6 (5.25"),
// 4 = slot 5 (3.5"). Mirrors FLOPPY_BASE_INDEX in devices/drivestate.ts, which
// we cannot import from here without a new module-level cycle.
const IWM_FLOPPY_BASE = { 5: 4, 6: 2 }
export const iigsGetIwmDriveSelect = () => iwmDriveSelect
export const iigsGetIwmMotorOn = () => iwmMotorOn
// MC14536 motor-off holdover. The IIgs IWM does not drop /ENBL the instant the
// ENABLE softswitch is released: as long as MODE.M (bit 2) is clear it keeps the
// selected drive asserted for one more second so the media can spin down under
// its own timer. gssquared models exactly this (IWM2::mark_cycles_turnoff, one
// second of the 14.318 MHz clock) and records why it is mandatory: the
// firmware's SELIWM sequence and the ROM 03 POST self-test both poll status bit
// 5 (which is this line, not the ENABLE latch) waiting for it to drop, so
// without the holdover they spin forever on a bit that can never change, and a
// read in flight is cut off the moment the driver releases ENABLE.
let iwmEnblHoldoverEnd = 0
const iwmEnblAsserted = () => {
  if (iwmMotorOn) return true
  if (iwmEnblHoldoverEnd === 0) return false
  // Measured in CPU cycles, so it follows the effective clock: a $C036 slow
  // phase has to hold /ENBL for the same wall time, not the same cycle count.
  if (s6502.cycleCount < iwmEnblHoldoverEnd) return true
  iwmEnblHoldoverEnd = 0
  return false
}
// ENABLE ($C0E8/$C0E9) edge. Only a real 1->0 transition arms the timer, and
// MODE.M=1 means "no holdover"; anything that asserts ENABLE cancels it.
const iwmSetEnableSwitch = (on: boolean) => {
  if (iwmMotorOn === on) return
  if (on) {
    iwmEnblHoldoverEnd = 0
  } else if ((iwmMode & 0x04) === 0) {
    iwmEnblHoldoverEnd = s6502.cycleCount + getIigsCpuCyclesPerRefresh() * 60
  } else {
    iwmEnblHoldoverEnd = 0
  }
  iwmMotorOn = on
}
// True while the MC14536 holdover is the only thing holding /ENBL: ENABLE is
// released and the one-second tail from the last 5.25" release is still running.
// The IIgs 3.5" driver polls status bit 5 until exactly this ends (see the
// SELIWM sequence at $6A6E in the ROM's 3.5" nibble reader), so the tail is dead
// time in the middle of a slot-5 boot; motherboard.ts retires it there when the
// disk-load acceleration is on.
export const iigsEnblHoldoverPending = () => !iwmMotorOn && iwmEnblHoldoverEnd !== 0
export const iigsRetireEnblHoldover = () => {
  iwmEnblHoldoverEnd = 0
}
// Spindle/LSS gate. The MC14536 holdover keeps a drive clocked, as it does in
// gssquared (IWM2::sync_drive_enables pushes the /ENBL line into the drive's
// enable latch), so both drive families honour it: one second of machine time
// after the driver releases ENABLE the media is still turning and the data
// register still returns live bits instead of the idle 0x80. PRODOS' own "is the
// drive still spinning?" probe ($D4DA, read the data register twice and compare)
// depends on exactly that: the idle 0x80 reads made every disk burst start with
// a ~0.55 s spin-up timeout, which is why IIgs disk work was far slower than the
// classic II's (regression: prodos_gs_speed.test.ts). The holdover stays inert
// for an empty bay and before the first enable, because iwmEnblAsserted() is
// only true while ENABLE was driven or its one-second tail is running.
const iwmSpindleEnable = () => iwmEnblAsserted()
// True when the given drive-state index holds decodable floppy media.
export const iigsFloppyHasMedia = (index: number) => {
  const ds = getDriveStateByIndex(index)
  return !ds.hardDrive && getDriveDataByIndex(index).length > 0
}
// The 3.5" drive consumes the synthesized bit stream, not the block image, so a
// mounted 800K disk is "media present" here and not in getDriveDataByIndex().
export const iigs35FloppyHasMedia = (index: number) => {
  const ds = getDriveStateByIndex(index)
  return !ds.hardDrive && getDriveBitstreamByIndex(index).length > 0
}
export const iigsGetIwmEnable35 = () => iwmEnable35
export const iigsSetIwmEnable35 = (enable35: boolean) => {
  if (iwmEnable35 === enable35) return
  // Leaving the 3.5" family ends any write session on the selected drive.
  if (iwmEnable35) iwmFlushWrites35(IWM_FLOPPY_BASE[5] + iwmDriveSelect)
  iwmEnable35 = enable35
  iwmDiskRegister = enable35 ? (iwmDiskRegister | 0x40) : (iwmDiskRegister & ~0x40)
  // Switching families moves /ENBL, so restart the sequencer for the newly
  // selected drive rather than letting it shift a stale partial nibble.
  iwmResetTiming()
}
// $C031 write: the Disk Control Port drives the IIgs floppy drives.
export const iigsWriteDiskControlPort = (value: number) => {
  // gssquared IWM2::write() fast-forwards before decoding the write, so a 3.5"
  // byte still shifting finishes on the track of the bay that queued it before
  // EN35/HDSEL change which drive the LSS is looking at.
  if (iwmEnable35) {
    const drive = IWM_FLOPPY_BASE[5] + iwmDriveSelect
    const cycles = iigsDiskBitCellCycles35(drive)
    iwmAdvance35(drive, iwmFloppySpinning(drive, iwmEnblAsserted()), cycles)
    iwmSettleWriteBurst35(cycles)
  }
  iwmDiskRegister = value
  iigsSetIwmEnable35((value & 0x40) !== 0)
}
export const iigsResetIwm = () => {
  if (iwmEnable35) iwmFlushWrites35(IWM_FLOPPY_BASE[5] + iwmDriveSelect)
  iwmQ6 = false
  iwmQ7 = false
  iwmMotorOn = false
  iwmEnblHoldoverEnd = 0
  iwmDriveSelect = 0
  iwmMode = 0
  iwmEnable35 = false
  iwmDiskRegister = 0
  iwmResetTiming()
  iwmReset35Lines()
}

// ROM 03's slot-5 block driver saves/restores only direct page $40-$62 around
// a block access (four MVN copies of #$0022 at FF:6031/$6063/$6089/$609C),
// while ROM 01 and the IIe firmware preserve $40-$6E. Diversi-Cache (an 8-bit
// ProDOS 8 accelerator) keeps its sync-byte compare buffer in DP $65-$67, so
// the short window lets its scratch leak into the caller's direct page and
// stomp TXTTAB ($0801 -> $0840) => `?SYNTAX ERROR` when BASIC.SYSTEM loads.
// Widen the copies to #$002F, which matches ROM 01; the two $E1 save buffers
// still fit end-to-end ($14E2 + $30 = $1512) without overlapping.
const patchIigsRom03Slot5DirectPage = (rom: Uint8Array) => {
  if (rom.length < 0x40000) return
  const bankFF = rom.length - 0x10000
  const sites = [0x6034, 0x6066, 0x608C, 0x609F]
  for (const s of sites) {
    if (rom[bankFF + s] !== 0xA9 || rom[bankFF + s + 1] !== 0x22 ||
      rom[bankFF + s + 2] !== 0x00) return
  }
  for (const s of sites) rom[bankFF + s + 1] = 0x2F
}

export const doSetRom = (machineName: MACHINE_NAME) => {
  currentMachineName = machineName
  // A machine switch has to drop the IIgs ROM images: the classic path below
  // never overwrites them, and readers take a non-empty gsROM/gsSystemROM as
  // "this is a IIgs". Left behind after a IIgs session, a //e keeps them, so
  // getShr() takes its IIgs branch and reads the Mega II aux window instead of
  // the //e aux bank - a VidHD Super Hi-Res screen then paints an empty frame
  // (black screen with a few stray scanlines). memGet24() likewise keeps
  // mapping banks $FC-$FF as system ROM, and isIigsRom03() keeps reporting the
  // previous machine's ROM.
  gsROM = new Uint8Array(0)
  gsSystemROM = new Uint8Array(0)
  iigsRomFirstBank = 0xFE
  iigsRomBankFFOffset = 0x10000
  let romStr = ""
  switch (machineName) {
    case "APPLE2P":
      romStr = romBase64p
      break
    case "APPLE2EU":
      romStr = romBase64u
      break
    case "APPLE2EE":
      romStr = romBase64e
      break
    case "APPLE2GS":
      const rom64_gs = romBase64gs.replace(/[\n\r\s]/g, "")
      gsROM = new Uint8Array(Buffer.from(rom64_gs, "base64"))
      const rom64_sys = (iigsRomVersion === "03" ? romGsSystem03Base64 : romGsSystemBase64)
        .replace(/[\n\r\s]/g, "")
      gsSystemROM = new Uint8Array(Buffer.from(rom64_sys, "base64"))
      patchIigsRom03Slot5DirectPage(gsSystemROM)
      const romBanks = gsSystemROM.length >> 16
      iigsRomFirstBank = 0x100 - romBanks
      iigsRomBankFFOffset = (romBanks - 1) << 16
      memory.set(gsSystemROM.subarray(iigsRomBankFFOffset + 0xC000, iigsRomBankFFOffset + 0x10000), ROMmemoryStart)
      updateAddressTables()
      return
  }
  // For now, comment out the use of the Extended Debugging Monitor
  // It's unclear what the benefit is, especially since we have a separate
  // TypeScript debugger. And there is a risk that some programs might
  // behave differently with the EDM.
  // if (isDebugging) romStr = edmBase64
  const rom64 = romStr.replace(/\n/g, "")
  const rom = new Uint8Array(
    Buffer.from(rom64, "base64")
  )
  // Hack: The IIe enhanced checks 3 bytes in each slot to determine if there
  // is a disk drive. If memory locations $Cx01, $Cx03, and $Cx05 contain
  // the values $20, $00, $03 then it's a disk drive (hard drive or floppy).
  // The II+ and IIe unenhanced checks 4 bytes. The last byte checked is at
  // $C707 and is expected to be $3C. However, the value will only be $3C for a
  // floppy drive. A SmartPort hard drive will have the value $00.
  // The result is that on a II+ or unenhanced IIe, the SmartPort hard drive
  // will be skipped and the machine will always try to boot slot 6.
  // To work around this, hack the monitor ROM to only check the first
  // 3 bytes. This will allow the SmartPort hard drive to be booted.
  // Change LDA #$07 to LDA #$05, do for all ROMs.
  rom[0xFABB - 0xC000] = 0x05
  memory.set(rom, ROMmemoryStart)
}

export const gsRAM = new Uint8Array(8 * 1024 * 1024)

// Debug-only (?adbtrace=1): record the program counter of every CPU read of
// the mouse/button hole addresses plus the bank-$E1 mirrors GS/OS can reach
// with DB=$E1. This answers "which code reads the button state" without
// opcode decoding (see AGENTS.md §41 traps).
const probeAddresses = new Set([0x000478, 0x000578, 0x0004f8, 0x0005f8, 0x000678,
  0x000778, 0x00067c, 0x00077c, 0xe102b8, 0xe102ba, 0xe102bc, 0xe102be,
  0xe10778, 0xe1077c, 0xe10478, 0xe104f8, 0xe10578, 0xe105f8, 0xe10190,
  0xe10191, 0xe10192, 0xe10193])
const maybeProbe = (address: number, bank: number, offset: number) => {
  if (bank === 0x00 && offset >= 0x0478 && offset <= 0x077f) {
    noteAdbLog("probe", address)
    return
  }
  if (bank === 0xe1 && (probeAddresses.has(address) || (offset >= 0xe0 && offset <= 0xff))) {
    noteAdbLog("probe", address)
  }
}


export const memGet24 = (address: number): number => {
    const bank = (address >> 16) & 0xFF
    const offset = address & 0xFFFF
    if (adbLogEnabled) maybeProbe(address, bank, offset)

    // $C035 bit 6 set: banks $00/$01 are pure fast RAM across $C000-$CFFF.
    // Bank $00 picks main or aux by ALTZP; bank $01 is always the aux bank.
    if ((bank === 0x00 || bank === 0x01) && offset >= 0xC000 && offset < 0xD000 &&
        !isIigsIolcShadowed()) {
        const aux = bank === 0x01 || (auxCardEnabled && SWITCHES.ALTZP.isSet)
        return memory[(aux ? RamWorksMemoryStart : 0) + offset]
    }

    // Apple IIgs ROM mapping: ROM 01 is 128KB in banks $FE-$FF, ROM 03 is
    // 256KB in banks $FC-$FF (bank $FC at image offset 0). The Mega II banks
    // $E0/$E1 and the shadowed banks $00/$01 read the *last* ROM bank (the
    // IIe-compatibility ROM) through their language-card window when RDROM is
    // set — matching gssquared rom_bank_ff_offset().
    if (gsSystemROM && gsSystemROM.length > 0) {
        if (bank >= iigsRomFirstBank && bank <= 0xFF) {
            return gsSystemROM[((bank - iigsRomFirstBank) << 16) | offset]
        }
        if (bank === 0x00 || bank === 0xE0 || bank === 0xE1) {
            // Bank-0 fast RAM owns the 65816 interrupt vector slots. The ROM
            // image at the same offsets is only the backing copy: writable
            // vectors installed by a driver (MBSI at $FFFE) must read back as
            // RAM so its install verification succeeds.
            if (bank === 0x00 && offset >= 0xFFEE && offset <= 0xFFFF) {
                return memGet(offset, false)
            }
            if (offset >= 0xD000 && !SWITCHES.BSRREADRAM.isSet) {
                return gsSystemROM[iigsRomBankFFOffset + iigsMegaRomOffset(offset)]
            }
            // $C071-$C07F: BRK/IRQ firmware (JML to the interrupt manager).
            // $C100-$CFFF: slot card space or internal ROM pages.
            if (offset >= 0xC071 && offset <= 0xC07F) return gsSystemROM[iigsRomBankFFOffset + iigsMegaRomOffset(offset)]
            if (offset >= 0xC100 && offset <= 0xCFFF) {
                if (offset < 0xC800) {
                    const slot = (offset >> 8) & 0x0F
                    manageC800(slot)
                    if (SWITCHES.INTCXROM.isSet) return gsSystemROM[iigsRomBankFFOffset + iigsMegaRomOffset(offset)]
                    const isCard = (slot === 3) ? SWITCHES.SLOTC3ROM.isSet : ((iigsSlotRegister & (1 << slot)) !== 0)
                    if (isCard) return memGet(offset, false)
                    return gsSystemROM[iigsRomBankFFOffset + iigsMegaRomOffset(offset)]
                } else {
                    if (offset === 0xCFFF) manageC800(0xFF)
                    if (SWITCHES.INTCXROM.isSet || internalC8ROMIsActive()) return gsSystemROM[iigsRomBankFFOffset + iigsMegaRomOffset(offset)]
                    return memGet(offset, false)
                }
            }
        }
    }

    // Bank E0: Mega II Main
    if (bank === 0xE0) {
        if (offset >= 0xC000 && offset < 0xD000) {
            return memGet(offset, false)
        }
        if (offset >= 0xD000) {
            if (!SWITCHES.BSRREADRAM.isSet) {
                return gsSystemROM ? gsSystemROM[iigsRomBankFFOffset + iigsMegaRomOffset(offset)] : (gsROM[(0xFF << 16) | offset] || 0)
            }
            if (offset < 0xE000 && SWITCHES.BSRBANK2.isSet) {
                return megaIIMain[offset - 0x1000]
            }
            return megaIIMain[offset]
        }
        return megaIIMain[offset]
    }

    // Bank E1: Mega II Aux
    if (bank === 0xE1) {
        // For $C000-$CFFF I/O region, use memGet which handles soft switches
        if (offset >= 0xC000 && offset < 0xD000) {
            return memGet(offset, false)
        }
        // For $D000-$FFFF, check if ROM is enabled via language card switches
        if (offset >= 0xD000) {
            // If RDROM is set, read from ROM
            if (!SWITCHES.BSRREADRAM.isSet) {
                return gsSystemROM ? gsSystemROM[iigsRomBankFFOffset + iigsMegaRomOffset(offset)] : (gsROM[(bank << 16) | offset] || 0)
            }
            // Otherwise read from language card RAM
            if (offset < 0xE000 && SWITCHES.BSRBANK2.isSet) {
                return megaIIAux[offset - 0x1000]
            }
            return megaIIAux[offset]
        }
        // For $0000-$BFFF, direct RAM access (linearize the SHR window)
        return megaIIAux[isIigsAuxLinear() ? iigsAuxLinearToPhys(offset) : offset]
    }

    // Bank 00: Standard Apple IIe memory map (including ROM and Soft Switches)
    if (bank === 0x00) {
        return memGet(offset, false)
    }
    
    // Bank 01: Direct, absolute access to Aux Memory (65816 Fast RAM Bank 01)
    if (bank === 0x01) {
        if (offset >= 0xC000 && offset < 0xD000) {
            return memGet(offset, false) // I/O
        }
        if (offset >= 0xD000 && !(iigsRegisters[0x35] & 0x40)) {
            // If RDROM is set, read from ROM
            if (!SWITCHES.BSRREADRAM.isSet) {
                return gsSystemROM ? gsSystemROM[iigsRomBankFFOffset + iigsMegaRomOffset(offset)] : (gsROM[(0xFF << 16) | offset] || 0)
            }
            // Language card region when shadowed
            if (offset < 0xE000 && SWITCHES.BSRBANK2.isSet) {
                return memory[RamWorksMemoryStart + offset - 0x1000]
            }
            return memory[RamWorksMemoryStart + offset]
        }
        return memory[RamWorksMemoryStart + offset]
    }
    
    // Bank 02-7F: 8MB of pure, linear 65816 Fast RAM
    if (bank >= 0x02 && bank < 0x80) {
        return gsRAM[(bank << 16) | offset]
    }

    return 0
}

// Which fast-RAM bank a bank-$00 write actually lands in, after the IIe aux
// switches (gssquared calc_aux_write). The Mega II shadow target follows this
// effective bank, not the CPU bank.
const iigsEffectiveAuxWrite = (offset: number): boolean => {
    if (!auxCardEnabled) return false
    const page = offset >>> 8
    if (SWITCHES.STORE80.isSet && page >= 0x04 && page <= 0x07) return SWITCHES.PAGE2.isSet
    if (SWITCHES.STORE80.isSet && SWITCHES.HIRES.isSet && page >= 0x20 && page <= 0x3f) {
        return SWITCHES.PAGE2.isSet
    }
    if (SWITCHES.ALTZP.isSet && (page <= 0x01 || page >= 0xc0)) return true
    return SWITCHES.AUXRAMWRITE.isSet && page >= 0x02
}

// Mirror a write into the Mega II RAM the video scanner reads (gssquared
// bank_shadow_write). Main text/hires pages shadow into Mega II main; the aux
// $2000-$9FFF window shadows into Mega II aux and is interleaved while that
// window is linearized.
//
// Which aux slot a write reaches (gssquared shadow_is_enabled): SHR inhibit
// clear shadows the whole window, but inside the AUXHGR window ($2000-$5FFF)
// the HGR page in use and AUXHGR must both be uninhibited. The old "SHR clear
// or AUXHGR clear" test ignored the HGR page bits, so it shadowed $2000-$5FFF
// even when the page in use was inhibited ($C035=$0A); the bank-$01 direct
// path only checked SHR, so it shadowed too little there.
const iigsAuxShadowEnabled = (offset: number, shadow: number): boolean => {
    if (!(shadow & 0x08)) return true
    if (offset >= 0x2000 && offset < 0x4000) return (shadow & 0x12) === 0
    if (offset >= 0x4000 && offset < 0x6000) return (shadow & 0x14) === 0
    return false
}

const shadowIigsWrite = (offset: number, data: number, aux: boolean) => {
    const shadow = iigsRegisters[0x35]
    if (offset >= 0x0400 && offset < 0x0800) {
        if (!(shadow & 0x01)) (aux ? megaIIAux : megaIIMain)[offset] = data
        return
    }
    if (offset >= 0x0800 && offset < 0x0c00) {
        // TEXT2 shadowing is a ROM 03 feature: gssquared gates the $0800-$0BFF
        // window on is_rom03, because ROM 01 keeps text page 2 in fast RAM.
        if (isIigsRom03() && !(shadow & 0x20)) (aux ? megaIIAux : megaIIMain)[offset] = data
        return
    }
    if (offset < 0x2000 || offset >= 0xa000) return
    if (aux) {
        if (iigsAuxShadowEnabled(offset, shadow)) {
            megaIIAux[isIigsAuxLinear() ? iigsAuxLinearToPhys(offset) : offset] = data
            noteLateShrStore(offset, data)
        }
    } else if (offset < 0x4000) {
        if (!(shadow & 0x02)) megaIIMain[offset] = data
    } else if (offset < 0x6000) {
        if (!(shadow & 0x04)) megaIIMain[offset] = data
    }
}

// $C036 bit 4 (SPEED_SHADOW_ALL) gives banks $02-$7F the Mega II shadow handlers
// banks $00/$01 always get (gssquared set_ram_shadow_banks/bank_shadow_write).
// GS/OS's copy helper at 08:8A5F brackets a blit with $C035 = $57 and
// $C036 |= $10 for that reason: the CPU bank picks the target, odd = Mega II aux
// (while $C029 bit 0 latches the bank), even = main.
const shadowIigsBankWrite = (bank: number, offset: number, data: number) => {
    const page = offset >>> 8
    if (isIigsIolcShadowed()) {
        // With IOLC shadowing on, the I/O page and the language card belong to
        // the Mega II rather than to this bank's fast RAM.
        if (page >= 0xc0 && page <= 0xcf) {
            memSet(offset, data)
            return
        }
        if (page >= 0xd0 && !SWITCHES.BSR_WRITE.isSet) return
    }
    const shadow = iigsRegisters[0x35]
    const odd = (bank & 1) !== 0
    const addr17 = (odd ? 0x10000 : 0) | offset
    let shadowed = false
    if (offset >= 0x0400 && offset < 0x0800) shadowed = !(shadow & 0x01)
    else if (offset >= 0x0800 && offset < 0x0c00) shadowed = isIigsRom03() && !(shadow & 0x20)
    else if (!odd && offset >= 0x2000 && offset < 0x4000) shadowed = !(shadow & 0x02)
    else if (!odd && offset >= 0x4000 && offset < 0x6000) shadowed = !(shadow & 0x04)
    // Odd banks write Mega II aux. $2000-$5FFF is both the AUXHGR and SHR
    // window, so the AUXHGR predicate has to be used rather than "SHR clear".
    if (!shadowed && addr17 >= 0x12000 && addr17 < 0x1a000) shadowed = iigsAuxShadowEnabled(offset, shadow)
    if (shadowed) {
        if (odd && (iigsRegisters[0x29] & 0x01)) {
            megaIIAux[isIigsAuxLinear() ? iigsAuxLinearToPhys(offset) : offset] = data
            noteLateShrStore(offset, data)
            // Trace coverage: a 3200-colour program that paints through banks
            // $02-$7F with SPEED_SHADOW_ALL still owns the displayed window, and
            // leaving this path out of the census made "who writes the palette"
            // answer with the shadow handler's absence instead of its PC.
            if (shrDbg.trace) noteShrWrite(getCpuPc(), offset, data)
        } else {
            megaIIMain[offset] = data
        }
    }
    gsRAM[(bank << 16) | offset] = data
}

export const memSet24 = (address: number, data: number) => {
    const bank = (address >> 16) & 0xFF
    const offset = address & 0xFFFF
    if (adbLogEnabled && ((bank === 0x00 && offset >= 0x0478 && offset <= 0x077f) ||
        (bank === 0xe1 && (probeAddresses.has(address) || (offset >= 0xe0 && offset <= 0xff))))) {
        noteAdbLog("uprobe", address, data)
    }

    // See memGet24: inhibited IOLC shadowing exposes fast RAM at $C000-$CFFF.
    if ((bank === 0x00 || bank === 0x01) && offset >= 0xC000 && offset < 0xD000 &&
        !isIigsIolcShadowed()) {
        const aux = bank === 0x01 || (auxCardEnabled && SWITCHES.ALTZP.isSet)
        memory[(aux ? RamWorksMemoryStart : 0) + offset] = data
        return
    }

    // Bank E0: Mega II Main
    if (bank === 0xE0) {
        if (offset >= 0xC000 && offset < 0xD000) {
            memSet(offset, data)
            return
        }
        if (offset >= 0xD000) {
            if (SWITCHES.BSR_WRITE.isSet) {
                const targetOffset = (offset < 0xE000 && SWITCHES.BSRBANK2.isSet) ? (offset - 0x1000) : offset
                megaIIMain[targetOffset] = data
            }
            return
        }
        megaIIMain[offset] = data
        if (offset >= 0x2000 && offset < 0xa000) shrDbg.e0++
        return
    }

    // Bank E1: Mega II Aux
    if (bank === 0xE1) {
        // I/O region
        if (offset >= 0xC000 && offset < 0xD000) {
            memSet(offset, data)
            return
        }
        // Language card region
        if (offset >= 0xD000) {
            // Check if language card RAM is writable
            if (SWITCHES.BSR_WRITE.isSet) {
                const targetOffset = (offset < 0xE000 && SWITCHES.BSRBANK2.isSet) ? (offset - 0x1000) : offset
                megaIIAux[targetOffset] = data
            }
            return
        }
        // Regular RAM
        // The SHR window is linearized in CPU space but interleaved in the
        // physical Mega II aux array, so direct bank $E1 accesses have to be
        // folded back. gssquared's megaiiRead/megaiiWrite do exactly this.
        if (offset >= 0x2000 && offset < 0xa000) {
            shrDbg.e1++
            if (shrDbg.trace) noteShrWrite(getCpuPc(), offset, data)
        }
        megaIIAux[isIigsAuxLinear() ? iigsAuxLinearToPhys(offset) : offset] = data
        noteLateShrStore(offset, data)
        return
    }

    // Bank 00: IIe memory map. memSet() already routes the byte to main or aux
    // through the switch table; the Mega II shadow must follow that same
    // effective bank. Shadowing every bank-$00 write into Mega II main left
    // RAMWRT/80STORE blits (SHR, DHGR) invisible to the video scanner.
    if (bank === 0x00) {
        memSet(offset, data)
        const aux = iigsEffectiveAuxWrite(offset)
        if (offset >= 0x2000 && offset < 0x6000) {
            if (aux) {
                shrDbg.b00aux++
                if (shrDbg.trace) noteShrWrite(getCpuPc(), offset, data)
            } else {
                shrDbg.b00++
            }
        } else if (aux && offset >= 0x6000 && offset < 0xa000) {
            shrDbg.b00aux++
            if (shrDbg.trace) noteShrWrite(getCpuPc(), offset, data)
        }
        shadowIigsWrite(offset, data, aux)
        return
    }

    // Bank 01: Direct, absolute access to Aux Memory (65816 Fast RAM Bank 01)
    if (bank === 0x01) {
        if (offset >= 0xC000 && offset < 0xD000) {
            memSet(offset, data) // I/O
            return
        }
        if (offset >= 0xD000 && !(iigsRegisters[0x35] & 0x40)) {
            // Language card region when shadowed
            if (SWITCHES.BSR_WRITE.isSet) {
                const targetOffset = (offset < 0xE000 && SWITCHES.BSRBANK2.isSet) ? (offset - 0x1000) : offset
                memory[RamWorksMemoryStart + targetOffset] = data
            }
            return
        }
        memory[RamWorksMemoryStart + offset] = data
        // Bank-$01 text stores reach the video scanner only through the Mega II
        // shadow. The scanner reads Mega II main/aux, never fast RAM, so a guest
        // that keeps its text page in bank $01 leaves the displayed page stale
        // unless the store is mirrored too. This is exactly how Merlin 16+
        // renders its 80-column screen: it writes alternate columns into bank
        // $00 (main) and bank $01 (the aux half), so without this the aux half
        // stays as spaces and every visible character sits behind a blank gap.
        // The target follows the same switches as the bank-$00 path: $C035 bit
        // 0 gates text page 1 (clear = shadow), bit 5 gates page 2 on ROM 03,
        // and $C029 bit 0 selects Mega II aux over main.
        const shadow = iigsRegisters[0x35]
        const shadowPage2 = offset >= 0x0800 && offset < 0x0c00 && isIigsRom03() && !(shadow & 0x20)
        if ((offset >= 0x0400 && offset < 0x0800 && !(shadow & 0x01)) || shadowPage2) {
            const target = (iigsRegisters[0x29] & 0x01) !== 0 ? megaIIAux : megaIIMain
            target[offset] = data
        }
        // Super Hi-Res ($2000-$9FFF) shadowing into Mega II Bank E1. The aux
        // window is linearized in CPU space and interleaved physically, so the
        // shadow target has to be folded like a direct $E1 access.
        if (offset >= 0x2000 && offset < 0xA000 && iigsAuxShadowEnabled(offset, iigsRegisters[0x35])) {
            shrDbg.b01++
            if (shrDbg.trace) noteShrWrite(getCpuPc(), offset, data)
            megaIIAux[isIigsAuxLinear() ? iigsAuxLinearToPhys(offset) : offset] = data
            noteLateShrStore(offset, data)
        }
        return
    }
    
    // Bank 02-7F: 8MB of pure, linear 65816 Fast RAM. $C036 bit 4 optionally
    // mirrors writes into the Mega II RAM the video scanner reads.
    if (bank >= 0x02 && bank < 0x80) {
        if (iigsRegisters[0x36] & 0x10) {
            shadowIigsBankWrite(bank, offset, data)
        } else {
            gsRAM[(bank << 16) | offset] = data
        }
    }
}

// A block copy for a device that moves whole buffers (harddrivenative.ts).
// Banks $02-$7F are linear fast RAM and take one array copy; any other bank,
// or a bank $02-$7F write while $C036 shadows it, goes a byte at a time.
export const memSetBlock24 = (address: number, data: Uint8Array) => {
    for (let i = 0; i < data.length;) {
        const addr = (address + i) & 0xFFFFFF
        const bank = addr >> 16
        const n = Math.min(data.length - i, 0x10000 - (addr & 0xFFFF))
        if (bank >= 0x02 && bank < 0x80 && !(iigsRegisters[0x36] & 0x10)) {
            gsRAM.set(data.subarray(i, i + n), addr)
        } else {
            for (let j = 0; j < n; j++) memSet24(addr + j, data[i + j])
        }
        i += n
    }
}

export const memGetBlock24 = (address: number, length: number): Uint8Array => {
    const out = new Uint8Array(length)
    for (let i = 0; i < length;) {
        const addr = (address + i) & 0xFFFFFF
        const bank = addr >> 16
        const n = Math.min(length - i, 0x10000 - (addr & 0xFFFF))
        if (bank >= 0x02 && bank < 0x80) {
            out.set(gsRAM.subarray(addr, addr + n), i)
        } else {
            for (let j = 0; j < n; j++) out[i + j] = memGet24(addr + j)
        }
        i += n
    }
    return out
}

// The IIgs ROM installs its interrupt manager (JML $FF79C8) into E1:$0010-$0013
// and enables VBL interrupts during its interrupt-init routine (ff:78 region).
// That routine is never reached by the observed boot path, so the ROM's own
// BRKs (ff:a0ef/ff:b61d) storm into E1:$0010=0. Installing the manager + INTEN
// here mirrors what the ROM would do, so interrupts are serviced instead.
export const iigsInitInterrupts = () => {
    // The IIgs ROM's interrupt-init (ff:78a0-7927) and interrupt manager read
    // bank $00 zero-page / low memory, which memoryReset() fills with 0xFF.
    // With 0xFF in those locations the ROM's interrupt-init installs the full
    // interrupt manager (JML $FFB7CC) whose dispatch loop spins and never
    // reaches the OS event loop. Zero the low memory the boot path reads so
    // the machine proceeds like the harness (which starts from a zeroed
    // memory array).
    for (let i = 0; i < 0x2000; i++) memSet24(0x000000 + i, 0)
    // Bank $01 must also start at $00, not $FF. ROM 03's task/interrupt glue
    // keeps the current record pointer at $00:$1824 and dereferences
    // LDA [$1824],$9C -- i.e. the 24-bit far pointer stored in bank $01 page 0.
    // When that pointer is cleared to $01:$0000 (ROM 03 does this from
    // $FE:1841 when it stashes the frame) the ROM reads $01:$009C, and a
    // non-zero result means "a callback is registered". Under the generic
    // 0xFF power-on fill that reads $FFFF, so the ROM dispatches through a
    // record of $FFFFFF and its `STA $02,S` return-address patch ($FE:2FDF)
    // pops $00:0000 -- a BRK #$02 into the ROM monitor. gssquared and KEGS
    // allocate fast RAM from the heap, so their uninitialised banks read $00
    // and the gate closes; match that here.
    memory.fill(0x00, RamWorksMemoryStart, RamWorksMemoryStart + 0x10000)
    // Bank $00:$7000-$70FF is the interrupt manager's scratch area.
    for (let i = 0; i < 0x100; i++) memSet24(0x007000 + i, 0)
    // The ROM's interrupt-init reads $700C (JML low) / $7008 (mid) / $700A
    // (high) and writes them to E1:0011-13, so E1:0010 becomes JML <that
    // address>. Pre-set them to $FF79C8 so that routine produces the same
    // interrupt manager entry we install below, instead of JML $FFFFFF.
    memSet24(0x00700c, 0xc8)
    memSet24(0x007008, 0x79)
    memSet24(0x00700a, 0xff)
    megaIIAux.fill(0x00)
    megaIIMain.fill(0x00)
    iigsClock.reset(true)

    // E1:$0010-$0013 = JML $FF79C8 (the ROM's minimal interrupt manager: it
    // reads $C023 / $7006 and RTIs, acknowledging the IRQ without re-entering)
    memSet24(0xE10010, 0x5c)
    memSet24(0xE10011, 0xc8)
    memSet24(0xE10012, 0x79)
    memSet24(0xE10013, 0xff)

    // Apple IIgs Toolbox Dispatchers in Bank E1 ($E10000..$E1000F)
    // Matches ROM FE:0051..005F (JML $FE00AF, JML $FE00A3, JML $FE0075, JML $FE0069)
    memSet24(0xE10000, 0x5c); memSet24(0xE10001, 0xaf); memSet24(0xE10002, 0x00); memSet24(0xE10003, 0xfe)
    memSet24(0xE10004, 0x5c); memSet24(0xE10005, 0xa3); memSet24(0xE10006, 0x00); memSet24(0xE10007, 0xfe)
    memSet24(0xE10008, 0x5c); memSet24(0xE10009, 0x75); memSet24(0xE1000A, 0x00); memSet24(0xE1000B, 0xfe)
    memSet24(0xE1000C, 0x5c); memSet24(0xE1000D, 0x69); memSet24(0xE1000E, 0x00); memSet24(0xE1000F, 0xfe)

    // Apple IIgs Interrupt Dispatchers in Bank E1 ($E10014..$E1007F)
    // By default, every vector is initialized to JML $FFB5DE (SEC; RTL - unclaimed)
    for (let addr = 0xE10014; addr <= 0xE1007C; addr += 4) {
      memSet24(addr, 0x5c)
      memSet24(addr + 1, 0xde)
      memSet24(addr + 2, 0xb5)
      memSet24(addr + 3, 0xff)
    }

    // VBL Task Dispatcher at $E10030: JML $FE9874
    // (ROM VBL dispatcher: increments $E100DC, runs the VBL task queue, clears $C047)
    memSet24(0xE10030, 0x5c)
    memSet24(0xE10031, 0x74)
    memSet24(0xE10032, 0x98)
    memSet24(0xE10033, 0xfe)

    // ADB mouse-data handler at $E10034: JML $FEC5C8
    // The ROM's interrupt manager dispatches here when $C027 has data available
    // AND the mouse interrupt is enabled (bit 6). The ROM never installs this
    // vector itself (no STA $E10034 anywhere in the ROM), so without this the
    // ADB mouse dispatch (FF:B97F) lands on the unclaimed stub ($FFB5DE) and
    // the ROM cursor task (FF:9CE2) is never invoked from the IRQ path.
    memSet24(0xE10034, 0x5c)
    memSet24(0xE10035, 0xc8)
    memSet24(0xE10036, 0xc5)
    memSet24(0xE10037, 0xfe)

    // System Task / Event Dispatcher at $E10070: JML $FFB5E2 (CLC; RTL)
    memSet24(0xE10070, 0x5c)
    memSet24(0xE10071, 0xe2)
    memSet24(0xE10072, 0xb5)
    memSet24(0xE10073, 0xff)

    // VBL interrupt active flag at $E100D7 (bit 3 set = VBL active & claimed)
    memSet24(0xE100D7, 0x08)

    // Matches ROM FE:0061..0067 copied to $E10180..$E10187
    memSet24(0xE10180, 0x22); memSet24(0xE10181, 0x68); memSet24(0xE10182, 0x00); memSet24(0xE10183, 0xe1)
    memSet24(0xE10184, 0x5c); memSet24(0xE10185, 0x0b); memSet24(0xE10186, 0xbf); memSet24(0xE10187, 0xff)

    // Apple IIgs Tool Locator function table pointers ($E103C0..$E103CA)
    // Initialized by TLStartUp ($FE0011..$FE0030) pointing to ROM Tool tables
    memSet24(0xE103C0, 0x2f); memSet24(0xE103C1, 0x01); memSet24(0xE103C2, 0xfe)
    memSet24(0xE103C4, 0xef); memSet24(0xE103C5, 0x01); memSet24(0xE103C6, 0xfe)
    memSet24(0xE103C8, 0x2f); memSet24(0xE103C9, 0x01); memSet24(0xE103CA, 0xfe)
    // Reset INTEN ($C041) to 0 at power-on / cold boot (interrupts disabled)
    iigsRegisters[0x41] = 0x00
    // $C02D is owned by the slot configuration (motherboard
    // applyIigsSlotConfig) and must not be reset behind its back.
    iigsClearInterrupts()
    iigsResetIwm()
}


export const setRamWorks = (size: number) => {
  // Clamp to 64K...16M and make sure it is a multiple of 64K
  size = Math.max(64, Math.min(8192, size))
  const oldMaxBank = RamWorksMaxBank
  // For 64K this will be zero
  RamWorksMaxBank = Math.floor(size / 64) - 1

  // Nothing to do?
  if (RamWorksMaxBank === oldMaxBank) return

  // If our current bank index is out of range, just reset it
  if (RamWorksBankGet() > RamWorksMaxBank) {
    RamWorksBankSet(0)
    updateAddressTables()
  }

  // Reallocate memory and copy the old memory
  const newMemSize = memorySize()
  if (RamWorksMaxBank < oldMaxBank) {
    // We are shrinking memory, just keep the first part
    memory = memory.slice(0, newMemSize)
  } else {
    // We are expanding memory, copy the old memory
    const memtemp = memory
    memory = (new Uint8Array(newMemSize)).fill(0xFF)
    memory.set(memtemp.subarray(0, memtemp.length - 0x100))
  }
  memory.fill(0xFF, newMemSize - 0x100)
}

let auxCardEnabled = true
export const setAuxCardEnabled = (enabled: boolean) => {
  auxCardEnabled = enabled
  updateAddressTables()
}
export const getAuxCardEnabled = () => auxCardEnabled

const updateMainAuxMemoryTable = () => {
  const auxRead = auxCardEnabled && SWITCHES.AUXRAMREAD.isSet
  const auxWrite = auxCardEnabled && SWITCHES.AUXRAMWRITE.isSet
  const auxPage2 = auxCardEnabled && SWITCHES.PAGE2.isSet
  const auxTextPageRead = (auxCardEnabled && SWITCHES.STORE80.isSet) ? auxPage2 : auxRead
  const auxTextPageWrite = (auxCardEnabled && SWITCHES.STORE80.isSet) ? auxPage2 : auxWrite
  const auxHgrPageRead = (auxCardEnabled && SWITCHES.STORE80.isSet && SWITCHES.HIRES.isSet) ? auxPage2 : auxRead
  const auxHgrPageWrite = (auxCardEnabled && SWITCHES.STORE80.isSet && SWITCHES.HIRES.isSet) ? auxPage2 : auxWrite
  for (let i = 2; i < 256; i++) {
    addressGetTable[i] = auxRead ? auxGetPage(i) : i
    addressSetTable[i] = auxWrite ? auxSetPage(i) : i
  }
  for (let i = 4; i <= 7; i++) {
    addressGetTable[i] = auxTextPageRead ? auxGetPage(i) : i
    addressSetTable[i] = auxTextPageWrite ? auxSetPage(i) : i
  }
  for (let i = 0x20; i <= 0x3F; i++) {
    addressGetTable[i] = auxHgrPageRead ? auxGetPage(i) : i
    addressSetTable[i] = auxHgrPageWrite ? auxSetPage(i) : i
  }
}

const updateReadBankSwitchedRamTable = () => {
  // if (SWITCHES.ALTZP.isSet) {  // DEBUG
  //   console.log(`RamWorksPage: ${toHex(RamWorksPage)}, RamWorksBankGet(): ${RamWorksBankGet()}`)
  // }
  const altZP = auxCardEnabled && SWITCHES.ALTZP.isSet
  addressGetTable[0] = altZP ? auxGetPage(0) : 0
  addressGetTable[1] = altZP ? auxGetPage(1) : 1
  addressSetTable[0] = altZP ? auxSetPage(0) : 0
  addressSetTable[1] = altZP ? auxSetPage(1) : 1
  if (SWITCHES.BSRREADRAM.isSet) {
    for (let i = 0xD0; i <= 0xFF; i++) {
      addressGetTable[i] = altZP ? auxGetPage(i) : i
    }
    if (SWITCHES.BSRBANK2.isSet) {
      // Language card bank 2 of $D000-$DFFF is physically at $C000-$CFFF;
      // bank 1 owns $D000-$DFFF and $E000-$FFFF is shared (gssquared
      // f794ac48, issue #224; ROM 1/ROM 3/KEGS/MAME all agree).
      for (let i = 0xD0; i <= 0xDF; i++) {
        addressGetTable[i] = altZP ? auxGetPage(i - 0x10) : i - 0x10
      }
    }
  } else {
    // ROM ($D000...$FFFF)
    for (let i = 0xD0; i <= 0xFF; i++) {
      addressGetTable[i] = ROMpage + i - 0xC0
    }
  }
}

const updateWriteBankSwitchedRamTable = () => {
  const altZP = auxCardEnabled && SWITCHES.ALTZP.isSet
  const writeRAM = SWITCHES.BSR_WRITE.isSet
  // Start out with Slot ROM and regular ROM as not writeable
  for (let i = 0xC0; i <= 0xFF; i++) {
    addressSetTable[i] = ADDRESS_GUARD
  }
  if (writeRAM) {
    for (let i = 0xD0; i <= 0xFF; i++) {
      addressSetTable[i] = altZP ? auxSetPage(i) : i
    }
    if (SWITCHES.BSRBANK2.isSet) {
      // Language card bank 2 of $D000-$DFFF is physically at $C000-$CFFF;
      // bank 1 owns $D000-$DFFF and $E000-$FFFF is shared (gssquared
      // f794ac48, issue #224; ROM 1/ROM 3/KEGS/MAME all agree).
      for (let i = 0xD0; i <= 0xDF; i++) {
        addressSetTable[i] = altZP ? auxSetPage(i - 0x10) : i - 0x10
      }
    }
  }
}

const slotIsActive = (slot: number) => {
  if (SWITCHES.INTCXROM.isSet) return false
  if (currentMachineName === "APPLE2GS") {
    return (slot !== 3) ? ((iigsSlotRegister & (1 << slot)) !== 0) : SWITCHES.SLOTC3ROM.isSet
  }
  // SLOTC3ROM switch only has an effect if INTCXROM is off
  return (slot !== 3) ? true : SWITCHES.SLOTC3ROM.isSet
}

// Understanding the Apple IIe, Jim Sather, p. 5-28
// INTC8ROM: Unreadable soft switch
//   Set:   On access to $C3XX with SLOTC3ROM reset
//			- "From this point, $C800-$CFFF will stay assigned to motherboard ROM until
//			   an access is made to $CFFF or until the MMU detects a system reset."
//   Reset: On access to $CFFF or an MMU reset
//
// This is like a fake peripheral card in slot 3 (the 80-column card),
// where the internal $C800-$CFFF ROM is the fake card's peripheral ROM.
//
// INTCXROM   INTC8ROM   $C800-CFFF
//    0           0         slot   
//    0           1       internal 
//    1           0       internal 
//    1           1       internal 
//
const internalC8ROMIsActive = () => {
  if (SWITCHES.INTCXROM.isSet || SWITCHES.INTC8ROM.isSet) {
    return true
  }
  return false
}

const manageC800 = (slot: number) => {

  if (slot <= 7) {
    if (SWITCHES.INTCXROM.isSet) {
      return
    }
    // This combination forces INTC8ROM on.
    if (slot === 3 && !SWITCHES.SLOTC3ROM.isSet) {
      if (!SWITCHES.INTC8ROM.isSet) {
        SWITCHES.INTC8ROM.isSet = true
        C800SlotSet(255)
        updateAddressTables()
      }
    }

    // If C800Slot is zero, then possibly set it to first card accessed
    if (C800SlotGet() === 0) {
      // Only switch C8 space if slot has extended ROM
      // In a real system, not all cards respond to /IOSTROBE
      if (slotIOC8Space[slot])
      {
        C800SlotSet(slot)
        updateAddressTables()
      }
    }
  } else {
    // If slot > 7 then it was an access to $CFFF.
    // Accessing $CFFF resets our fake INTC8ROM to peripheral ROM.
    SWITCHES.INTC8ROM.isSet = false
    C800SlotSet(0)
    updateAddressTables()
  }
}

const updateSlotRomTable = () => {
  // ROM ($C000...$CFFF) is in 0x100...0x10F
  addressGetTable[0xC0] = ROMpage
  for (let slot = 1; slot <= 7; slot++) {
    const page = 0xC0 + slot
    addressGetTable[page] = slot +
      (slotIsActive(slot) ? (SLOTindex - 1) : ROMpage)
  }

  // Fill in $C800-CFFF for cards
  if (internalC8ROMIsActive()) {
    for (let i = 0xC8; i <= 0xCF; i++) {
      addressGetTable[i] = ROMpage + i - 0xC0
    }
  } else {
    const slotC8 = SLOTC8index + 8 * (C800SlotGet() - 1)
    for (let i = 0; i <= 7; i++) {
      const page = 0xC8 + i
      addressGetTable[page] = slotC8 + i
    }
  }
}

export const updateAddressTables = () => {
  updateMainAuxMemoryTable()
  updateReadBankSwitchedRamTable()
  updateWriteBankSwitchedRamTable()
  updateSlotRomTable()
  // Scale all of our mappings up by 256 to get to offsets in memory array.
  for (let i = 0; i < 256; i++) {
    addressGetTable[i] = 256 * addressGetTable[i]
    addressSetTable[i] = 256 * addressSetTable[i]
  }
}

// Used for jumping to custom TS functions when program counter hits an address.
// Indexed by program counter — lookups happen on EVERY opcode fetch in bank 00
// (the GS/OS hot path), so an array dereference beats Map hashing.
export const specialJumpTable: Array<(() => void) | undefined> = new Array(0x10000).fill(undefined)

// Custom callbacks for mem get/set to $C090-$C0FF slot I/O and $C100-$C7FF.
const slotIOCallbackTable = new Array<AddressCallback | undefined>(8)

// Determines whether slot has C800 space ROM or not
const slotIOC8Space = new Uint8Array(8)

const checkSlotIO = (addr: number, value = -1) => {
  const slot = ((addr >> 8) === 0xC0) ? ((addr - 0xC080) >> 4) : ((addr >> 8) - 0xC0)
  if (addr >= 0xC100) {
    manageC800(slot)
    if (!slotIsActive(slot))
      return
  }
  const fn = slotIOCallbackTable[slot]
  if (fn !== undefined) {
    const result = fn(addr, value)
    if (result >= 0) {
      // Set value in either slot memory or $C000 softswitch memory
      const offset = (addr >= 0xC100) ? (SLOTstart - 0x100) : ROMmemoryStart
      memory[addr - 0xC000 + offset] = result
    }
  }
}

/**
 * Add peripheral card IO callback.
 *
 * @param slot - The slot number 1-7.
 * @param fn - A function to jump to when IO of this slot is accessed
 */
export const setSlotIOCallback = (slot: number, fn: AddressCallback) => {
  slotHasCard[slot] = 1
  slotIOCallbackTable[slot] = fn
}

export const clearSlot = (slot: number) => {
  if (slot < 1 || slot > 7) return
  memory.fill(0, SLOTstart + (slot - 1) * 0x100, SLOTstart + slot * 0x100)
  memory.fill(0, SLOTC8start + (slot - 1) * 0x800, SLOTC8start + slot * 0x800)
  slotHasCard[slot] = 0
  slotIOC8Space[slot] = 0
  slotIOCallbackTable[slot] = undefined
}

/**
 * Add peripheral card ROM.
 *
 * @param slot - The slot number 1-7.
 * @param driver - The ROM code for the driver.
 *                 Range 0x00-0xff is the slot Cx00 space driver
 *                 Anything above is considered C800 space to be activated for this card.
 * @param jump - (optional) If the program counter equals this address, then `fn` will be called.
 * @param fn - (optional) The function to jump to.
 */
export const setSlotDriver = (slot: number, driver: Uint8Array, jump = 0, fn = () => {}) => {
  memory.set(driver.slice(0, 0x100), SLOTstart + (slot - 1) * 0x100)
  slotHasCard[slot] = driver.some(byte => byte !== 0) ? 1 : 0
  if (driver.length > 0x100) {
    // only allow up to 2k for C8 range
    const end = (driver.length > 0x900) ? 0x900 : driver.length
    const addr = SLOTC8start + (slot - 1) * 0x800
    memory.set(driver.slice(0x100,end), addr)
    // mark this slot as having C8 space
    slotIOC8Space[slot] = 0xff
  }
  if (jump) {
    specialJumpTable[jump] = fn
  }
}

export const memoryReset = () => {
  // Reset memory but skip over the ROM and peripheral card areas
  memory.fill(0xFF, 0, 0x10000)
  // Everything past here is RamWorks memory
  memory.fill(0xFF, BaseMachineMemory)
  megaIIAux.fill(0x00)
  megaIIMain.fill(0x00)

  // Real Apple II RAM does not power up as a uniform 0xFF: it settles into
  // a repeating 0xFF,0xFF,0x00,0x00 byte pattern (see js/util.ts's
  // allocMem(), borrowed from AppleWin). Applesoft's floating-point
  // mantissa-shift routine (ROR $9E / ROR $9F / ROR $A0 / ROR $A1 / ROR
  // $AC at $E891, confirmed by ROM disassembly) depends on this: under a
  // uniform 0xFF fill, $9E and $9F hold unrealistic values that corrupt
  // the first floating-point operation any auto-run program performs,
  // raising a spurious "?OVERFLOW ERROR" for any program whose first
  // statement evaluates a negative numeric literal (e.g. `CALL -936`).
  // $A0/$A1/$AC already land on the pattern's 0xFF positions, so only
  // these two bytes need correcting.
  //
  // This is deliberately narrow -- not a general switch to the realistic
  // pattern for all of memory -- because getApple2State()/restoreApple2State()
  // (save_restore.ts) use a uniform 0xFF as the sentinel "page not
  // written" value for sparse session-snapshot encoding. Filling all of
  // memory with the realistic pattern would defeat that optimization and
  // corrupt restoring session snapshots saved before this fix.
  memory[0x9E] = 0x00
  memory[0x9F] = 0x00
  C800SlotSet(0)
  RamWorksBankSet(0)
  updateAddressTables()
}

// Fill all pages of either main or aux memory with 0, 1, 2,...
export const memorySetForTests = (aux = false) => {
  memoryReset()
  doSetRom("APPLE2EE")
  const offset = aux ? RamWorksMemoryStart : 0
  for (let i=0; i <= 0xFF; i++) {
    memory.fill(i, i * 256 + offset, (i + 1) * 256 + offset)
  }
}

// Set $C007: FF to see this code
// Hack to change the cursor
// rom[0xC26F - 0xC000] = 161
// rom[0xC273 - 0xC000] = 161
// Hack to speed up the cursor
// rom[0xC288 - 0xC000] = 0x20

export const readWriteAuxMem = (addr: number, write = false) => {
  let useAux = write ? SWITCHES.AUXRAMWRITE.isSet : SWITCHES.AUXRAMREAD.isSet
  if (addr <= 0x1FF || addr >= 0xC000) {
    useAux = SWITCHES.ALTZP.isSet
  } else if (addr >= 0x400 && addr <= 0x7FF) {
    if (SWITCHES.STORE80.isSet) {
      useAux = SWITCHES.PAGE2.isSet
    }
  } else if (addr >= 0x2000 && addr <= 0x3FFF) {
    if (SWITCHES.STORE80.isSet) {
      if (SWITCHES.HIRES.isSet) {
        useAux = SWITCHES.PAGE2.isSet
      }
    }
  }
  return useAux
}

const memGetSoftSwitch = (addr: number): number => {
  if (addr === 0xC029 && vidhd.enabled) {
    return vidhd.readSoftSwitch()
  }
  if (vidhd.enabled && ((addr >> 4) === (0xC08 + vidhd.slot))) {
    return vidhd.readIO(addr)
  }
  if (addr === 0xC058 && videoTerm.enabled) {
    // Videx Soft Video Switch: AN0 off -> switch to 40-col display
    videoTerm.active = false
  } else if (addr === 0xC059 && videoTerm.enabled) {
    // Videx Soft Video Switch: AN0 on -> switch to Videx 80-col display
    videoTerm.active = true
  }
  
  // Apple IIgs: $C071-$C07F is firmware, not I/O! It holds the 8-bit BRK/IRQ
  // handler code that jumps to the 16-bit interrupt manager in bank $E1.
  // This must read from Bank $FF ROM (not Bank $FE).
  if (currentMachineName === "APPLE2GS" && addr >= 0xC071 && addr <= 0xC07F) {
      if (gsSystemROM && gsSystemROM.length > 0) {
          // Last bank of the system ROM (ROM 01: FF@0x10000, ROM 03:
          // FF@0x30000); this is the IIe-compatibility image.
          return gsSystemROM[iigsRomBankFFOffset + iigsMegaRomOffset(addr)]
      }
  }
  
  // NOTE: The generic path below already implements the $C011-$C01F status
  // reads correctly (checkSoftSwitches sets/clears bit 7 in the $C000 page
  // for each switch's isSetAddr). Replacing that with explicit status bits
  // (as gssquared does) changes the value the guest sees for the *other* bits
  // of the ROM byte, which measurably altered GS/OS's palette output.

  // Apple IIgs hardware registers ($C020-$C04F)
  if (currentMachineName === "APPLE2GS" && addr >= 0xC020 && addr <= 0xC04F) {
      // Handle specific IIgs hardware
      switch (addr) {
          case 0xC028: // ROMBANK: every access toggles $C068 bit 1
              // The data bits are ignored and the byte is not stored.  ROM 01
              // moves the $D000-$FFFF / $C1xx-$CFxx windows through
              // iigsMegaRomOffset(); ROM 03 only reports the bit.
              iigsRegisters[0x68] ^= 0x02
              return getFloatingBus()

          case 0xC031: // Disk Control Port
              // Bit 6 (EN35) selects the 3.5" drive family in slot 5 vs the
              // 5.25" pair in slot 6; bit 7 (HDSEL) is the 3.5" head/side
              // selector. The IWM reroutes /ENBL when EN35 changes, so the
              // logic state sequencer has to restart for the new drive.
              return iwmDiskRegister

          case 0xC024: // ADB Mouse Data
              return iigsADB.readMouseData()

          case 0xC025: // ADB Modifiers
              return iigsADB.readModifiers()

          case 0xC027: // ADB Status
              // Bit 5 = the data register holds a byte, bit 3 = keyboard data is
              // available, bits 6/4/2 are the mouse/data/keyboard interrupt
              // enables (see iigs_adb.ts). The controller finishes commands
              // instantly, so it reports what is really pending. The firmware
              // polls bit 5 before every read, and the OS waits for it during ADB
              // init, so the ADB must produce responses to the init commands
              // (writeCommand -> completeCommand).
              return iigsADB.readStatus()

          case 0xC023: // VGC interrupt status
              return vgcIntReg

          case 0xC02E: // Vertical counter
          case 0xC02F: // Horizontal / Vertical counter
              vgcIntReg &= ~0x20
              if (!((vgcIntReg & 0x04) && (vgcIntReg & 0x40))) {
                  vgcIntReg &= ~0x80
              }
              iigsRegisters[0x23] = vgcIntReg
              iigsIrqLevelDirty = true
              if (!iigsInterruptPending()) {
                  (globalThis as any).cpu?.clearIrq?.()
              }
              return readIigsVideoCounter(addr === 0xC02F)

          case 0xC026: // ADB Data
              return iigsADB.readData()

          case 0xC029: // NEWVIDEO
              // Only bits 7,6,5,0 exist; the rest read back as zero (gssquared
              // NEWVIDEO mask 0xE1).
              return iigsRegisters[0x29] & 0xE1

          case 0xC02D: // SLTROMSEL
              // Bits 0 and 3 are not settable (gssquared mask 0xF6).
              return iigsSlotRegister & 0xF6

          case 0xC033: // Clock Data
              return iigsClock.readData()

          case 0xC034: // Clock Control (top 4 bits) + Border Color (bottom 4 bits)
              return iigsClock.readControl()

          case 0xC038: { // SCC Channel B Control (modem port)
              // GS/OS's native print stack drives the printer through this
              // channel: the ROM serial firmware at FF:4A4E polls this port's
              // RR0 through FF:C17A and waits for CTS before it writes each
              // byte to $C03A. With only "Tx buffer empty" set the firmware
              // never leaves that loop and the print job sticks at "Printing in
              // progress", so channel B reports the same handshake lines as the
              // printer port on channel A (GSport asserts CTS/DCD on both
              // channels for the same reason).
              const reg = sccRegSelect[0]
              sccRegSelect[0] = 0
              if (reg === 0) {
                  const rr0 = SCC_CHANNEL_A_RR0_IDLE |
                      (sccRxQueue[0].length > 0 ? SCC_CHANNEL_A_RR0_RX_READY : 0)
                  return rr0
              }
              if (reg === 1) return SCC_CHANNEL_A_RR1_ALL_SENT
              if (reg === 2) return sccWr[0][2] // RR2: interrupt vector (WR2)
              // RR8: receive buffer, same FIFO as $C03A.
              if (reg === 8) return sccRxDequeue(0)
              // RR3 exists only on channel A (Z85C30 register map), so the
              // channel B control port returns 0 for it.
              return 0x00
          }

          case 0xC039: { // SCC Channel A Control (built-in printer port)
              const reg = sccRegSelect[1]
              sccRegSelect[1] = 0
              if (reg === 0) {
                  const rr0 = SCC_CHANNEL_A_RR0_IDLE |
                      (sccRxQueue[1].length > 0 ? SCC_CHANNEL_A_RR0_RX_READY : 0)
                  return rr0
              }
              if (reg === 1) {
                  // RR1 bit 0 is "all sent": the transmitter is idle, so a writer
                  // that waits for the command to leave the shift register before
                  // it reads the reply (GS/OS's ImageWriter driver does) can make
                  // progress. Bits 1/2 mirror GSport's known-good 0x07.
                  return SCC_CHANNEL_A_RR1_ALL_SENT
              }
              if (reg === 2) return sccWr[1][2] // RR2: interrupt vector (WR2)
              // RR8: receive buffer, same FIFO as $C03B.
              if (reg === 8) return sccRxDequeue(1)
              if (reg === 3) {
                  // RR3: interrupt-pending bits, channel A in bits 3-5 (5 = Rx,
                  // 4 = Tx, 3 = ext/status) and channel B in bits 0-2. The ROM
                  // serial firmware selects this register to decide whether to
                  // service the port, and its ISR loops on RR3 until it reads
                  // zero, so an IP bit that can never clear wedges the whole
                  // machine (seen with DeluxePaint II's print: the ROM handler
                  // polled RR3 at FF:B80A forever).
                  //
                  // Zilog's rule, quoted in gssquared Docs/SCC8530_Serial.md:
                  // "if the IE bit is not set by enabling interrupts, then the
                  // IP for that source is never set." So every bit here has to
                  // be gated by its WR1 enable, exactly like the interrupt line
                  // (sccInterruptPending). Reporting waiting receive data from
                  // the raw FIFO instead made RR3 stay at 0x20 for as long as
                  // the driver - which had Rx interrupts disabled because it
                  // polls RR0 - left the identity reply unread.
                  const rr3 = (sccRxIntPending(1) ? 0x20 : 0) |
                      (sccTxIntPending(1) ? 0x10 : 0) |
                      (sccTxIntPending(0) ? 0x02 : 0) |
                      (sccRxIntPending(0) ? 0x04 : 0)
                  return rr3
              }
              return 0x00
          }

          case 0xC03A: // SCC Channel B Data (modem port)
              return sccRxDequeue(0)

          case 0xC03B: // SCC Channel A Data (built-in printer port)
              return sccRxDequeue(1)

          case 0xC03C: // DOC Sound Control
              docAccess.reads++
              docAccess.control++
              return iigsEnsoniq.readControl()

          case 0xC03D: // DOC Sound Data (DOC regs / RAM depending on control bit 6)
              docAccess.reads++
              docAccess.data++
              return iigsEnsoniq.readData()

          case 0xC03E: // DOC Sound Address Low
              docAccess.reads++
              docAccess.addrLow++
              return iigsEnsoniq.readAddrLow()

          case 0xC03F: // DOC Sound Address High
              docAccess.reads++
              docAccess.addrHigh++
              return iigsEnsoniq.readAddrHigh()

          case 0xC041: // INTEN
              return iigsRegisters[0x41] & 0x1F

          case 0xC046: {
              // $C046 INTFLAG (web-a2e interruptStatusRegister): bit3 = VBL
              // pending, bit4 = quarter-second pending, bit7 = "some source is
              // pending AND enabled in $C041". Flags report what happened
              // regardless of the enable bits; only a $C047 write clears them.
              // The boot gate at ff:8552/ff:8555 does `lda $c046` in 8-bit
              // accumulator mode and `bmi` on bit 7 to take the interrupt
              // manager installer at ff:8549 -> ff:854b (jsr $a1b8), which
              // copies the E1 interrupt stubs into E1:$0010/$0080. Without a
              // pending VBL the installer is skipped, E1:$0010 stays 0x00
              // (BRK) and every interrupt storms.
              let val = 0
              if (vblPending) val |= 0x08
              if (quarterSecondPending) val |= 0x10
              const en = iigsRegisters[0x41]
              if ((vblPending && (en & 0x08)) || (quarterSecondPending && (en & 0x10))) {
                  val |= 0x80
              }
              // ADB interrupt is NOT gated by INTEN (web-a2e: adb.interruptPending()
              // only needs its own enable bits from $C027 writes).
              if (iigsADB.interruptPending()) val |= 0x80
              return val
          }

          case 0xC030:
              // Speaker toggle. The cone toggles on BOTH reads and writes
              // ($FBE0 BELL is an LDA, not a STA), and Case 27A fixed only the
              // write side ($C030 in memSet24). Measured: Applesoft
              // "PRINT CHR$(7)" executes at the IIgs prompt without reaching
              // clickSpeaker, because this read branch had no $C030 case.
              // The generic Apple II path calls checkSoftSwitches on reads
              // already; the IIgs window must do the same here.
              checkSoftSwitches(0xC030, false, s6502.cycleCount)
              return iigsRegisters[0x30]

          case 0xC047:
              vblPending = false
              quarterSecondPending = false
              iigsIrqLevelDirty = true
              if (!iigsInterruptPending()) {
                  (globalThis as any).cpu?.clearIrq?.()
              }
              return iigsRegisters[0x47] | 0x80

          default:
              // Other IIgs registers - just echo what was written
              return iigsRegisters[addr & 0xFF]
      }
  }

  if (currentMachineName === "APPLE2GS" && addr >= 0xC0E0 && addr <= 0xC0EF) {
    const reg = addr & 0x0F
    switch (reg) {
      case 0x08: iwmSetEnableSwitch(false); break
      case 0x09: iwmSetEnableSwitch(true); break
      case 0x0A: iwmDriveSelect = 0; break
      case 0x0B: iwmDriveSelect = 1; break
      case 0x0C: iwmQ6 = false; break
      case 0x0D: iwmQ6 = true; break
      case 0x0E: iwmQ7 = false; break
      case 0x0F: iwmQ7 = true; break
    }
    // The stopped spindle contributes no bits: rebase the 5.25" LSS clock on
    // motor-on/off, or the first read after spin-up also swallows the cycles
    // since reset (gssquared Floppy_woz::fast_forward rebases last_cycle).
    if (!iwmEnable35 && (reg === 0x08 || reg === 0x09)) iwmRebase525Timing()
    // A read while Q7 is asserted still clocks a sync-written byte out of the
    // shift register; only the read path's data-register sampling consumes it.
    if (!iwmEnable35) {
      const writeDriveIndex = IWM_FLOPPY_BASE[6] + iwmDriveSelect
      iwmAdvance525Write(writeDriveIndex, iwmFloppySpinning(writeDriveIndex, iwmMotorOn), iwmQ7)
    }
    const iwmDriveIndex = IWM_FLOPPY_BASE[iwmEnable35 ? 5 : 6] + iwmDriveSelect
    // $C031 bit 7 is SEL/HDSEL: the fourth bit of the 3.5" status/control
    // selector (the 5.25" family ignores it).
    const iwmHdsel = (iwmDiskRegister >> 7) & 1
    // Route /ENBL into the 3.5" bays (IWM2::sync_drive_enables): only the
    // selected bay sees the line, so this is also where a released ENABLE or a
    // bay switch arms the Sony coast-down.
    iwmSyncDriveEnables35(iwmEnable35 && iwmEnblAsserted(),
      IWM_FLOPPY_BASE[5] + iwmDriveSelect, iigsCoastCycles())
    // The 3.5" spindle turns continuously, so the media clock has to be brought
    // up to "now" on every IWM access, not only on data-register ones: a
    // status or mode access still lets the disc rotate under the head.
    if (iwmEnable35) {
      iwmAdvance35(iwmDriveIndex,
        iwmFloppySpinning(iwmDriveIndex, iwmEnblAsserted()), iigsDiskBitCellCycles35(iwmDriveIndex))
      // Slot-5 turbo pacer signal: a mounted, spinning 3.5" bay being polled
      // through the data ($C0EC) or handshake ($C0ED) register means the guest is
      // waiting on the media clock, not on its own work. Status/head-step
      // registers are deliberately not a signal: GS/OS pokes them at the desktop
      // to look for a disk, and that is not a sector stream.
      if ((reg === 0x0c || reg === 0x0d) && iigs35FloppyHasMedia(iwmDriveIndex) &&
        iwmFloppySpinning(iwmDriveIndex, iwmEnblAsserted())) {
        iigs35MarkTransfer()
      }
    }
    // $C0E0-$C0E7 are the head stepper lines (CA0-CA2 plus LSTRB). They apply on
    // every access, not just reads, because firmware strobes them either way.
    if (reg <= 7) {
      iwmStepHead(iwmDriveIndex, reg, iwmEnblAsserted(), iwmHdsel)
    }
    // Only even addresses expose a register: gssquared's IWM::read() decodes the
    // switch (so the latch state still changes) but then falls through to 0 for
    // an odd address. The ROM's 3.5" firmware walks that sequence at $E1:6A73
    // (LDA $C0EE,X / LDA $C0ED,X / LDA $C0EE,X / LDA $C0EC,X) and expects the
    // odd peek to read as zero while the even ones return status/data.
    let iwmValue = 0
    if (!iwmQ7) {
      if (iwmQ6) {
        // Read status register: bits 0-4 mode, bit 5 is the IWM's /ENBL output
        // (ENABLE or the MC14536 holdover), not the ENABLE latch itself. On a
        // 3.5" drive bit 7 is the selected status function's output, not the
        // 5.25 write-protect sense.
        let status = iwmMode & 0x1F
        if (iwmEnblAsserted()) status |= 0x20
        if (iwmEnable35) {
          status |= iwmGetSense35(iwmDriveIndex, iwmHdsel) << 7
          // The ROM reads the status register once after its final write
          // handshake wait; persist anything the burst wrote.
          iwmFlushWrites35(iwmDriveIndex)
        } else {
          // 5.25" family: bit 7 is the write-protect sense. An empty bay and
          // an asserted PHASE1 both read 1 (gssquared read_sense); ROM 03's
          // power-on drive probe polls this bit and hangs at $FF:5820
          // otherwise.
          status |= iwmReadSense525(iwmDriveIndex) << 7
        }
        iwmValue = status
      } else {
        // Data register. The Logic State Sequencer shifts continuously, so
        // advance it to "now" and return whatever it has latched.
        //
        // Only do that when the selected drive family actually holds media.
        // With an empty bay we keep returning the ROM byte the IWM data
        // register used to mirror: the IIgs power-on disk self-test reads this
        // register before any drive is enabled, and feeding it a live bit
        // stream there derails the boot (see gssquared IWM2.hpp on the ROM03
        // power-on disk self-test).
        if (iigsFloppyHasMedia(iwmDriveIndex)) {
          const spinning = iwmFloppySpinning(iwmDriveIndex, iwmSpindleEnable())
          // The 5.25" Logic State Sequencer is clocked by the CPU, not by wall
          // time: gssquared's Floppy525_woz counts 4 CPU cycles per bit cell in
          // every speed mode (only the 3.5" drive, which uses get_vid_cycles(),
          // follows machine time). Keeping the Disk II bit model in raw cycles
          // preserves the ROM's D5-AA-96 sync loop timing at 2.8 MHz; scaling it
          // to wall time makes the loop re-read each nibble 2.7x before the next
          // bit cell arrives and it never locks on.
          iwmReset525PendingWrites()
          iwmValue = iwmReadDataRegister(iwmDriveIndex, spinning,
            (iwmMode & 1) !== 0, true)
        } else if (iwmEnable35) {
          // An empty 3.5" bay reads as zero.
          iwmValue = 0
        } else {
          // Empty 5.25" bay: the data register sits at 0 (gssquared's
          // Floppy525 read path with no media). ROM 03's power-on disk
          // self-test reads this register before any drive is enabled, and a
          // live bit stream there derails the boot (see gssquared IWM2.hpp on
          // that self-test), so the LSS stays quiet until media is present.
          checkSlotIO(addr)
          iwmValue = 0
        }
      }
    } else if (!iwmQ6) {
      // Handshake register: bit 7 (ready) | bit 6 (underrun). A 3.5" drive
      // in async mode owns these bits while it clocks a queued byte onto
      // the media. The 5.25" family never enters async mode, so the IWM's
      // idle state is ready with no underrun (gssquared reg_handshake after
      // reset is 0x80). ROM 03's write-handshake self-test polls bit 6 and
      // spins at $FF:57B7 if it reads the 0xC0 the 3.5" sync path used to
      // return here.
      if (iwmEnable35) {
        const spinning = iwmFloppySpinning(iwmDriveIndex, iwmEnblAsserted())
        iwmValue = iwmReadHandshake35(iwmDriveIndex, spinning, iigsDiskBitCellCycles35(iwmDriveIndex))
      } else {
        iwmValue = 0x80
      }
    }
    return (reg & 1) === 0 ? iwmValue : 0
  }

  // Apple IIgs STATE register ($C068)
  if (currentMachineName === "APPLE2GS" && addr === 0xC068) {
    let val = 0
    if (SWITCHES.ALTZP.isSet) val |= 0x80
    if (SWITCHES.PAGE2.isSet) val |= 0x40
    if (SWITCHES.AUXRAMREAD.isSet) val |= 0x20
    if (SWITCHES.AUXRAMWRITE.isSet) val |= 0x10
    if (!SWITCHES.BSRREADRAM.isSet) val |= 0x08 // RDROM
    if (SWITCHES.BSRBANK2.isSet) val |= 0x04
    if (iigsRegisters[0x68] & 0x02) val |= 0x02 // ROMBANK (ROM 01 window shift)
    if (SWITCHES.INTCXROM.isSet) val |= 0x01
    return val
  }

  if (addr >= 0xC090) {
    // An empty slot's $C0n0-$C0nF I/O space returns the floating bus, as the
    // empty slot's $Cn00 ROM space does. Russki Duck's loader overwrites its
    // slot variable with $2A and then waits for a byte at $C0B6 with bit 7 set;
    // on a real Apple II that read gets the video byte and the wait ends.
    // The IIgs keeps the old behavior for now.
    if (currentMachineName !== "APPLE2GS" &&
      slotIOCallbackTable[(addr - 0xC080) >> 4] === undefined) {
      return getFloatingBus()
    }
    checkSlotIO(addr)
  } else {
    checkSoftSwitches(addr, false, s6502.cycleCount)
  }
  if (addr >= 0xC050) {
    updateAddressTables()
  }
  return memory[ROMmemoryStart + addr - 0xC000]
}

export const memGetSlotROM = (slot: number, addr: number) => {
  const offset = SLOTstart + (slot - 1) * 0x100 + (addr & 0xFF)
  return memory[offset]
}

export const memSetSlotROM = (slot: number, addr: number, value: number) => {
  if (value >= 0) {
    const offset = SLOTstart + (slot - 1) * 0x100 + (addr & 0xFF)
    memory[offset] = value & 0xFF
  }
}

export const debugSlot = (slot: number, addr: number, oldvalue: number, value = -1) => {
  if (!slotIsActive(slot)) return
  if (((addr - 0xC080) >> 4) === slot || ((addr >> 8) - 0xC0) === slot) {
    let s = `$${s6502.PC.toString(16)}: $${addr.toString(16)} (${oldvalue})`
    if (value >= 0) s += ` = $${value.toString(16)}`
    console.log(s)
  }
}

export const memGet = (addr: number, checkWatchpoints = true): number => {
  let value = 0
  const page = addr >>> 8
  if (isDebugging && checkWatchpoints) {
    const count = heatMapMemGet[addr] + 1
    heatMapMemGet[addr] = count
    if (count > heatMapMemGetMaxValue) {
      heatMapMemGetMaxValue = count
      heatMapMemGetMaxIndex = addr
    }
  }
  // debugSlot(4, addr)
  if (page === 0xC0) {
    value = memGetSoftSwitch(addr)
  } else {
    value = -1
    if (page >= 0xC1 && page <= 0xC7) {
      if (page === 0xC3 && videoTerm.enabled) {
        // Videx VideoTerm: serve ROM bytes directly without calling checkSlotIO.
        // Also support No Slot Clock (NSC) serial bit-stream read at $C3xx for NS.CLOCK.SYSTEM.
        const nscVal = noSlotClock.read(addr)
        value = (nscVal >= 0) ? nscVal : videoTerm.readMemory(addr)
      } else if (page === 0xC3 && vidhd.enabled) {
        if (SWITCHES.SLOTC3ROM.isSet && !SWITCHES.INTCXROM.isSet) {
          // SLOTC3ROM is ON ($C00B): return VidHD slot ROM bytes ($24, $EA, $4C...)
          value = vidhd.readMemory(addr)
        } else {
          // SLOTC3ROM is OFF ($C00A) or INTCXROM is ON: return internal Apple IIe 80-col ROM or NSC
          const nscVal = noSlotClock.read(addr)
          value = (nscVal >= 0) ? nscVal : -1
          checkSlotIO(addr)
        }
      } else if (page == 0xC3 && (SWITCHES.INTCXROM.isSet || !SWITCHES.SLOTC3ROM.isSet)) {
        // NSC answers in slot C3 memory to be compatible with standard ProDOS driver and A2osX
        value = noSlotClock.read(addr)
        checkSlotIO(addr)
      } else {
        // Empty slots return the floating bus, the way gssquared returns
        // floating_bus_read() for any read with no handler behind it.
        if (slotIsActive(page - 0xC0) && !slotHasCard[page - 0xC0]) {
          value = getFloatingBus()
        }
        checkSlotIO(addr)
      }
    } else if (page >= 0xC8 && page <= 0xCD && videoTerm.enabled) {
      value = videoTerm.readMemory(addr)
    } else if (addr === 0xCFFF) {
      manageC800(0xFF)
    }
    if (videoTerm.enabled && videoTerm.active && (addr === 0xFDF0 || addr === 0xFE89 || addr === 0xFB2F)) {
      // Direct execution of Monitor 40-column COUT1 ($FDF0), SETVID/PR#0 ($FE89), or INIT ($FB2F):
      // switch back to 40-column display
      videoTerm.active = false
    }
    if (value < 0) {
      const shifted = addressGetTable[page]
      value = memory[shifted + (addr & 255)]
    }
  }
  if (checkWatchpoints && isWatchpoint(addr, value, false)) {
    setWatchpointBreak(addr)
  }
  return value
}

export const memGetRaw = (addr: number): number => {
  const page = addr >>> 8
  const shifted = addressGetTable[page]
  return memory[shifted + (addr & 255)]
}

const memSetSoftSwitch = (addr: number, value: number) => {
    if (currentMachineName === "APPLE2GS" && addr >= 0xC0B0 && addr <= 0xC0BF) {
      // The IIgs Video Out Controller owns $C0B0-$C0BF. $C0B1 bits 4-5 select the
      // SHR source and, with bit 7 of $C0B5, enable 640x400 interlace, where the
      // second field is scanned from Mega II *main* RAM (gssquared
      // src/devices/voc/voc.cpp: interlace_enabled() is `(reg[1] & 0x30) == 0x30
      // && (reg[5] & 0x80)`, and voc_frame() composites E0 with E1). Nothing here
      // implements it yet, so record every write that would.
      if (shrDbg.voc.length < 128) shrDbg.voc.push((addr & 0xff), value)
    }
    // C029 (NEWVIDEO) - used by both Apple IIgs and VidHD
    if (addr === 0xC029) {
      if (vidhd.enabled || (gsROM && gsROM.length > 0)) {
        vidhd.writeSoftSwitch(value)
      }
      if (currentMachineName === "APPLE2GS" && shrDbg.newvideo.length < 64) {
        shrDbg.newvideo.push(value)
      }
      SWITCHES.NEWVIDEO.isSet = (value & 0x80) !== 0
      iigsRegisters[0x29] = value & 0xE1
      return
    }
    
    // Apple IIgs hardware registers ($C020-$C04F)
    if (currentMachineName === "APPLE2GS" && addr >= 0xC020 && addr <= 0xC04F) {
        // Handle specific IIgs hardware writes
        switch (addr) {
            case 0xC023: // VGC interrupt control
                vgcIntReg = (vgcIntReg & 0xF8) | (value & 0x07)
                if (((vgcIntReg & 0x02) && (vgcIntReg & 0x20)) || ((vgcIntReg & 0x04) && (vgcIntReg & 0x40))) {
                    vgcIntReg |= 0x80
                } else {
                    vgcIntReg &= ~0x80
                }
                iigsRegisters[0x23] = vgcIntReg
                iigsIrqLevelDirty = true
                if (!iigsInterruptPending()) {
                    (globalThis as any).cpu?.clearIrq?.()
                }
                break

            case 0xC026: // ADB Data (command/response queue)
                iigsADB.writeCommand(value)
                break

            case 0xC027: // ADB Status (interrupt enables)
                iigsADB.writeStatus(value)
                break
            
            case 0xC02D: // SLTROMSEL
                iigsSlotRegister = value & 0xF6
                iigsRegisters[0x2D] = iigsSlotRegister
                updateAddressTables()
                break

            case 0xC028: // ROMBANK: every access toggles, data bits ignored
                iigsRegisters[0x68] ^= 0x02
                break

            case 0xC031: // Disk Control Port (EN35 / HDSEL)
                iigsWriteDiskControlPort(value)
                break

            case 0xC030: // Speaker toggle
                // $C030 is still the Apple II toggle-a-bit speaker on the IIgs.
                // The default branch below would just stash the byte in
                // iigsRegisters and never click, because this whole $C020-$C04F
                // range short-circuits the normal softswitch path - which is why
                // the IIgs was completely silent.
                checkSoftSwitches(0xC030, true, s6502.cycleCount)
                break

            case 0xC032: // VGC interrupt clear
                if ((value & 0x40) === 0) vgcIntReg &= ~0x40
                if ((value & 0x20) === 0) vgcIntReg &= ~0x20
                if (((vgcIntReg & 0x02) && (vgcIntReg & 0x20)) || ((vgcIntReg & 0x04) && (vgcIntReg & 0x40))) {
                    vgcIntReg |= 0x80
                } else {
                    vgcIntReg &= ~0x80
                }
                iigsRegisters[0x23] = vgcIntReg
                iigsRegisters[0x32] = value
                if (!iigsInterruptPending()) {
                    (globalThis as any).cpu?.clearIrq?.()
                }
                break

            case 0xC033: // Clock Data
                iigsClock.writeData(value)
                break
            
            case 0xC034: // Clock Control + Border Color
                iigsClock.writeControl(value)
                iigsRegisters[0x34] = value // Also store for border color
                if (currentMachineName === "APPLE2GS") noteBorderColorWrite(value & 0x0F, getIigsBeamPos())
                break

            case 0xC036: // SPEED register: bit 7 = 1 → fast (2.8 MHz in native mode)
            {
                // KEGS (moremem.c): bit 5 always clears; bits 6/5 are cleared by
                // any write except 0x40 on ROM 03, where bit 6 is the power-on
                // status latch.
                let speed = value & ~0x20
                const powerOn = value & 0x60
                if (powerOn !== 0 && (powerOn !== 0x40 || !isIigsRom03())) speed &= ~0x60
                setIigsSpeedRegister(speed)
                iigsRegisters[0x36] = speed
            }
            break

            case 0xC038: // SCC Channel B Control (modem port)
                if (sccRegSelect[0] === 0) {
                    // Same WR0 rule as channel A: bits 5-3 command, bits 2-0
                    // select the next register (command 1 "point high" adds 8).
                    const cmd = (value >> 3) & 0x07
                    sccRegSelect[0] = (value & 0x07) | (cmd === 0x01 ? 0x08 : 0)
                    // WR0 command 5: reset Tx int pending.
                    if (cmd === 0x05) sccTxIrqCondition[0] = false
                } else {
                    const reg = sccRegSelect[0]
                    if (reg === 0x08) {
                        // WR8 via the control port: same transmit buffer as $C03A.
                        sccChannelTxByte(0, value & 0xFF)
                    } else {
                        sccWr[0][reg & 0x0F] = value & 0xFF
                    }
                    sccRegSelect[0] = 0
                }
                break

            case 0xC039: // SCC Channel A Control
                if (sccRegSelect[1] === 0) {
                    // WR0: bits 5-3 are a command, bits 2-0 the register the next
                    // control access reads/writes (command 1 "point high" adds 8).
                    // Getting this wrong mis-routes the following control write:
                    // the ROM serial ISR acknowledges a transmit interrupt with
                    // WR0 command 5 (`LDA #$28 / STA $C039`), whose low nibble is
                    // 8 but is not a register selection at all.
                    const cmd = (value >> 3) & 0x07
                    const reg = (value & 0x07) | (cmd === 0x01 ? 0x08 : 0)
                    sccRegSelect[1] = reg
                    // WR0 command 5: reset Tx int pending. This is how the ROM
                    // serial ISR acks each byte before dequeuing the next one.
                    if (cmd === 0x05) sccTxIrqCondition[1] = false
                } else {
                    const reg = sccRegSelect[1]
                    if (reg === 0x08) {
                        // WR8 via the control port: same transmit buffer as $C03B.
                        sccChannelTxByte(1, value & 0xFF)
                    } else {
                        sccWr[1][reg & 0x0F] = value & 0xFF
                    }
                    sccRegSelect[1] = 0
                }
                break

            case 0xC03A: // SCC Channel B Data (modem port)
                sccChannelTxByte(0, value & 0xFF)
                break

            case 0xC03B: // SCC Channel A Data (built-in printer port)
                sccChannelTxByte(1, value & 0xFF)
                break

            case 0xC03C: // DOC Sound Control
                docAccess.control++
                iigsEnsoniq.writeControl(value)
                break
            case 0xC03D: // DOC Sound Data
                docAccess.data++
                iigsEnsoniq.writeData(value)
                break
            case 0xC03E: // DOC Sound Address Low
                docAccess.addrLow++
                iigsEnsoniq.writeAddrLow(value)
                break
            case 0xC03F: // DOC Sound Address High
                docAccess.addrHigh++
                iigsEnsoniq.writeAddrHigh(value)
                break

            case 0xC041: // INTEN
                iigsRegisters[0x41] = value & 0x1F
                iigsIrqLevelDirty = true
                if (!iigsInterruptPending()) {
                    (globalThis as any).cpu?.clearIrq?.()
                }
                break

            case 0xC047: // CLEARINT - clears the pending interrupt flags
                vblPending = false
                quarterSecondPending = false;
                (globalThis as any).__c047Writes = ((globalThis as any).__c047Writes || 0) + 1
                iigsRegisters[0x47] = value
                iigsIrqLevelDirty = true
                if (!iigsInterruptPending()) {
                    (globalThis as any).cpu?.clearIrq?.()
                }
                break

            default:
                // Other IIgs registers - just store the value
                iigsRegisters[addr & 0xFF] = value
                break
        }
        return
    }

    // Apple IIgs built-in IWM ($C0E0-$C0EF)
    if (currentMachineName === "APPLE2GS" && addr >= 0xC0E0 && addr <= 0xC0EF) {
        const reg = addr & 0x0F
        // gssquared IWM2::write() starts with fast_forward() while the lines
        // still select whatever the previous access left. That matters most for
        // a 3.5" burst: a byte still shifting belongs to the drive that queued
        // it, so it has to finish there before SEL/ENBL/HDSEL reroute the LSS.
        if (iwmEnable35) {
            const settleDrive = IWM_FLOPPY_BASE[5] + iwmDriveSelect
            const settleCycles = iigsDiskBitCellCycles35(settleDrive)
            iwmAdvance35(settleDrive,
                iwmFloppySpinning(settleDrive, iwmEnblAsserted()), settleCycles)
            iwmSettleWriteBurst35(settleCycles)
        }
        switch (reg) {
            case 0x08: iwmSetEnableSwitch(false); break
            case 0x09: iwmSetEnableSwitch(true); break
            case 0x0A: iwmDriveSelect = 0; break
            case 0x0B: iwmDriveSelect = 1; break
            case 0x0C: iwmQ6 = false; break
            case 0x0D: iwmQ6 = true; break
            case 0x0E: iwmQ7 = false; break
            case 0x0F: iwmQ7 = true; break
        }
        // Every IWM access clocks the 5.25" LSS to "now" before the switch is
        // decoded (gssquared IWM2::write starts with fast_forward()). This path
        // only flushes an already latched sync-write byte; it never performs a
        // read, so the data-register read path keeps owning READSHIFT.
        if (!iwmEnable35) {
          const writeDriveIndex = IWM_FLOPPY_BASE[6] + iwmDriveSelect
          iwmAdvance525Write(writeDriveIndex, iwmFloppySpinning(writeDriveIndex, iwmMotorOn), iwmQ7)
        }
        if (!iwmEnable35 && (reg === 0x08 || reg === 0x09)) iwmRebase525Timing()
        const iwmDriveIndex = IWM_FLOPPY_BASE[iwmEnable35 ? 5 : 6] + iwmDriveSelect
        iwmSyncDriveEnables35(iwmEnable35 && iwmEnblAsserted(),
            IWM_FLOPPY_BASE[5] + iwmDriveSelect, iigsCoastCycles())
        if (reg <= 7) {
            iwmStepHead(iwmDriveIndex, reg, iwmEnblAsserted(), (iwmDiskRegister >> 7) & 1)
        }
        if (iwmQ6 && iwmQ7 && (reg & 1)) {
            // Same slot-5 pacer signal for the write direction: the CPU queues a
            // byte at $C0ED and then waits on the handshake for the LSS to shift
            // it onto the media.
            if (iwmEnable35 && iigs35FloppyHasMedia(iwmDriveIndex)) iigs35MarkTransfer()
            if (!iwmEnblAsserted()) {
                // Mode register: only writable while ENABLE is released
                // (gssquared IWM2::write). Switching out of async mode ends a
                // write session, so persist anything the burst wrote.
                if (iwmEnable35) iwmFlushWrites35(iwmDriveIndex)
                iwmMode = value & 0x1F
            } else if (iwmEnable35 && (iwmMode & 0x02)) {
                // 3.5" async write: queue the byte; the LSS clocks it out at
                // the disk bit rate (MODE.H=1).
                iwmWriteDataRegister35(iwmDriveIndex, value,
                    iwmFloppySpinning(iwmDriveIndex, iwmEnblAsserted()),
                    iigsDiskBitCellCycles35(iwmDriveIndex))
            } else if (!iwmEnable35) {
                // 5.25" sync write: load one byte into the shift register. The
                // bits leave on the next $C0E0-$C0EF access (iwmAdvance525Write).
                iwmWriteDataRegister525(iwmDriveIndex, value, reg)
            }
        }
        checkSlotIO(addr, value)
        return
    }
  if (addr === 0xC058 && videoTerm.enabled) {
    // Videx Soft Video Switch: AN0 off -> switch to 40-col display
    videoTerm.active = false
  } else if (addr === 0xC059 && videoTerm.enabled) {
    // Videx Soft Video Switch: AN0 on -> switch to Videx 80-col display
    videoTerm.active = true
  }
  // Apple IIgs STATE register ($C068)
  if (currentMachineName === "APPLE2GS" && addr === 0xC068) {
    SWITCHES.ALTZP.isSet = (value & 0x80) !== 0
    SWITCHES.PAGE2.isSet = (value & 0x40) !== 0
    SWITCHES.AUXRAMREAD.isSet = (value & 0x20) !== 0
    SWITCHES.AUXRAMWRITE.isSet = (value & 0x10) !== 0
    SWITCHES.INTCXROM.isSet = (value & 0x01) !== 0

    const bank2 = (value & 0x04) !== 0
    const readRom = (value & 0x08) !== 0
    const writeEnabled = SWITCHES.BSR_WRITE.isSet
    const bankBase = bank2 ? 0xC080 : 0xC088
    const select = readRom ? (writeEnabled ? 0x01 : 0x02)
                           : (writeEnabled ? 0x03 : 0x00)
    checkSoftSwitches(bankBase + select, false, (globalThis as any).s6502?.cycleCount ?? 0)
    updateAddressTables()
    iigsRegisters[0x68] = value
    return
  }

  // these are write-only soft switches that don't work like the others, since
  // we need the full byte of data being written
  if (currentMachineName !== "APPLE2GS" && (addr === 0xC071 || addr === 0xC073)) {
    // The 0th bank is also AUX memory. A bank past the installed memory is
    // latched too, and selects no RAM (see auxGetPage).
    RamWorksBankSet(value)
  } else if (addr >= 0xC090) {
    checkSlotIO(addr, value)
  } else {
    checkSoftSwitches(addr, true, s6502.cycleCount)
  }
  if (addr <= 0xC00F || addr >= 0xC050) {
    updateAddressTables()
  }
}

export const memSet = (addr: number, value: number) => {
  const page = addr >>> 8
  if (isDebugging) {
    const count = heatMapMemSet[addr] + 1
    heatMapMemSet[addr] = count
    if (count > heatMapMemSetMaxValue) {
      heatMapMemSetMaxValue = count
      heatMapMemSetMaxIndex = addr
    }
  }
  // debugSlot(4, addr, value)
  if (page === 0xC0) {
    observeMemoryWrite(addr, value, "system", null)
    memSetSoftSwitch(addr, value)
  } else {
    if (addr === 0x37 && videoTerm.enabled) {
      // CSW High Byte written: $FD = Monitor COUT1 (40-col), $C3 = Slot 3 Videx (80-col)
      if (value === 0xFD) {
        videoTerm.active = false
      } else if (value === 0xC3) {
        videoTerm.active = true
      }
    }
    if (page >= 0xC1 && page <= 0xC7) {
      observeMemoryWrite(addr, value, "system", null)
      checkSlotIO(addr, value)
    } else if (page >= 0xCC && page <= 0xCD && videoTerm.enabled) {
      observeMemoryWrite(addr, value, "system", null)
      videoTerm.writeMemory(addr, value)
    } else if (addr === 0xCFFF) {
      observeMemoryWrite(addr, value, "system", null)
      manageC800(0xFF)
    }
    const shifted = addressSetTable[page]
    // This will prevent us from setting slot ROM or motherboard ROM
    if (shifted >= ADDRESS_GUARD) return
    const offset = shifted + (addr & 255)
    const effectiveSpace = offset < 0x10000
      ? "main" as const
      : offset >= RamWorksMemoryStart ? "aux" as const : "system" as const
    const effectiveAuxBank = effectiveSpace === "aux"
      ? Math.floor((offset - RamWorksMemoryStart) / 0x10000)
      : null
    observeMemoryWrite(addr, value, effectiveSpace, effectiveAuxBank)
    memory[offset] = value
  }
  if (isWatchpoint(addr, value, true)) {
    setWatchpointBreak(addr)
  }
}

export const memGetC000 = (addr: number) => {
  return memory[ROMmemoryStart + addr - 0xC000]
}

export const memSetC000 = (addr: number, value: number, repeat = 1) => {
  const start = ROMmemoryStart + addr - 0xC000
  memory.fill(value, start, start + repeat)
}

const TEXT_PAGE1 = 0x400
const TEXT_PAGE2 = 0x800

// Apple IIgs text-page sources for the video scanner.
//
// The IIgs's legacy display is scanned out of the Mega II RAM (banks $E0/$E1),
// never out of the 65816 fast RAM in banks $00/$01. $C035 only decides whether
// a CPU access to $0400/$0800 is *redirected* into that RAM (gssquared
// shadow_is_enabled); it says nothing about what the beam reads. So the
// renderer reads Mega II unconditionally, and the write-side mirror in
// shadowIigsWrite is what decides whether an 8-bit store reaches the screen.
//
// Choosing fast RAM instead hides a program that writes the page through
// $E0/$E1 directly - the only way to reach text page 2 on ROM 01, where TEXT2
// shadowing does not exist (gssquared gates it on is_rom03), and no better on
// ROM 03 when the guest sets the inhibit bit. Applecorn's MOS does both, and its
// banner sat invisible behind a stale fast-RAM page on either ROM.
const iigsTextMainSource = (): Uint8Array => megaIIMain

const iigsTextAuxSource = (): Uint8Array => megaIIAux

const offset = [
  0, 0x80, 0x100, 0x180, 0x200, 0x280, 0x300, 0x380, 0x28, 0xA8, 0x128, 0x1A8,
  0x228, 0x2A8, 0x328, 0x3A8, 0x50, 0xD0, 0x150, 0x1D0, 0x250, 0x2D0, 0x350,
  0x3D0,
]

export const getTextPage = (getLores = false) => {
  if (videoTerm.enabled && videoTerm.active && !getLores) {
    // If we're in full graphics mode (GR, HGR2, or full HGR), return empty
    // so the graphics renderer renders the Apple II motherboard graphics.
    if (!SWITCHES.TEXT.isSet && !SWITCHES.MIXED.isSet) {
      return new Uint8Array()
    }
    // If in MIXED mode (4 lines of 40-col text at bottom), Videx Soft Video Switch
    // selects motherboard video output so the 4 lines are rendered in 40-column.
    if (!SWITCHES.TEXT.isSet && SWITCHES.MIXED.isSet) {
      // fall through to standard 40-column text page processing below
    } else {
      return videoTerm.getTextPage()
    }
  }
  let jstart = 0
  let jend = 24
  let is80column = false
  if (getLores) {
    if (SWITCHES.TEXT.isSet || SWITCHES.HIRES.isSet) {
      return new Uint8Array()
    }
    jend = SWITCHES.MIXED.isSet ? 20 : 24
    is80column = auxCardEnabled && SWITCHES.COLUMN80.isSet && SWITCHES.DHIRES.isSet
  } else {
    if (!SWITCHES.TEXT.isSet && !SWITCHES.MIXED.isSet) {
      return new Uint8Array()
    }
    if (!SWITCHES.TEXT.isSet && SWITCHES.MIXED.isSet) jstart = 20
    is80column = auxCardEnabled && SWITCHES.COLUMN80.isSet
  }

  if (is80column) {
    // Only select second 80-column text page if STORE80 is also OFF
    const pageOffset = (SWITCHES.PAGE2.isSet && !SWITCHES.STORE80.isSet) ? TEXT_PAGE2 : TEXT_PAGE1
    const textPage = new Uint8Array(80 * (jend - jstart)).fill(0xA0)
    // Apple IIgs: the video scanner reads the Mega II RAM (banks $E0/$E1), so
    // both halves of the 80-column page come from there - including a page
    // written straight through $E0/$E1, which is how ROM 01 reaches text page 2.
    const iigs = currentMachineName === "APPLE2GS"
    const mainSrc = iigs ? iigsTextMainSource() : memory
    const auxSrc = iigs ? iigsTextAuxSource() : null
    for (let j = jstart; j < jend; j++) {
      const joffset = 80 * (j - jstart)
      for (let i = 0; i < 40; i++) {
        // Interleave the characters, aux memory comes first for each pair.
        const off = pageOffset + offset[j] + i
        textPage[joffset + 2 * i + 1] = mainSrc[off]
        textPage[joffset + 2 * i] = auxSrc ? auxSrc[off] : memory[RamWorksMemoryStart + off]
      }
    }
    return textPage
  }

  // See Video-7 RGB-SL7 manual, section 7.1, p. 35
  // https://mirrors.apple2.org.za/ftp.apple.asimov.net/documentation/hardware/video/Video-7%20RGB-SL7.pdf
  const isVideo7Text = SWITCHES.DHIRES.isSet && !SWITCHES.COLUMN80.isSet && SWITCHES.STORE80.isSet
  if (isVideo7Text) {
    const textPage = new Uint8Array(80 * (jend - jstart))
    for (let j = jstart; j < jend; j++) {
      const joffset = 80 * (j - jstart)
      // Put the actual character in the first half of the line,
      // and the color information in the second half.
      let memoffset = TEXT_PAGE1 + offset[j]
      textPage.set(memory.slice(memoffset, memoffset + 40), joffset)
      memoffset += RamWorksMemoryStart
      textPage.set(memory.slice(memoffset, memoffset + 40), joffset + 40)
    }
    return textPage
  }

  // Normal 40-column text page
  const pageOffset = (SWITCHES.PAGE2.isSet && !SWITCHES.STORE80.isSet) ? TEXT_PAGE2 : TEXT_PAGE1
  const textPage = new Uint8Array(40 * (jend - jstart))
  // Apple IIgs: the scanner reads the Mega II page (see the 80-column path).
  const mainSrc = currentMachineName === "APPLE2GS" ? iigsTextMainSource() : memory
  for (let j = jstart; j < jend; j++) {
    const joffset = 40 * (j - jstart)
    const start = pageOffset + offset[j]
    textPage.set(mainSrc.slice(start, start + 40), joffset)
  }
  return textPage
}

export const getTextPageAsString = () => {
  return Buffer.from(getTextPage().map((n) => (n &= 127))).toString()
}

const hiResSingle = new Uint8Array(40 * 192)
const hiResDouble = new Uint8Array(80 * 192)
let hiResCurrent = hiResSingle
let hiResLines = 192

// The floating bus holds the last byte the video scanner fetched. Every read of
// unmapped or unhandled space returns it, which is what gssquared does:
//
//   mmu.hpp:60        uint8_t floating_bus_val = 0xEE;   (power-on value)
//   mmu.hpp:176-178   set_floating_bus() / floating_bus_read()
//   VideoScannerIIgs::video_cycle()   video_byte = ram[address];
//                                     mmu->set_floating_bus(video_byte);
//   mmu_iigs.cpp:139  read_c0xx() returns floating_bus_read() by default
//   mmu.cpp:47,84     a missing page or read handler returns floating_bus_read()
//
// apple2ts returned Math.random() for empty slot $C0xx space instead. On the
// Apple IIgs slots 1-6 are empty, so every probe of, say, $C300 got a fresh
// random byte, which made the whole machine nondeterministic: the same MCS run
// crashed into a byte ramp on one start and landed in valid code on the next.
let floatingBus = 0xee
export const getFloatingBus = (): number => floatingBus
export const setFloatingBus = (value: number) => { floatingBus = value & 0xff }

export const exportMemoryToHiresLine = (line: number) => {
  const doubleRes = SWITCHES.DHIRES.isSet && SWITCHES.COLUMN80.isSet
  const video7foreground = SWITCHES.DHIRES.isSet && !SWITCHES.COLUMN80.isSet && SWITCHES.STORE80.isSet
  // The Video-7 card only offers its extra 160x192 mode when 80STORE is on, but
  // its AN3 flip-flops still latch while 80STORE is off, so a stale flag alone
  // must not hijack a plain HGR screen. Shufflepuck Cafe is such a case: its
  // text/HGR setup toggles AN3 with 80COL off and leaves VIDEO7_160 set, and
  // rendering that as 160x192 gave colored vertical stripes instead of the HGR
  // picture.
  const video7_160 = SWITCHES.DHIRES.isSet && !SWITCHES.COLUMN80.isSet &&
    SWITCHES.STORE80.isSet && SWITCHES.VIDEO7_160.isSet
  const video7_mono = SWITCHES.DHIRES.isSet && SWITCHES.COLUMN80.isSet && SWITCHES.VIDEO7_MONO.isSet
  // Determine which hi-res buffer to use
  if (doubleRes || video7_160 || video7_mono || video7foreground) {
    if (line === 0) {
      hiResCurrent = hiResDouble
      hiResLines = SWITCHES.MIXED.isSet ? 160 : 192
    }
    // Only select second 80-column text page if STORE80 is also OFF
    const pageOffset = (SWITCHES.PAGE2.isSet && !SWITCHES.STORE80.isSet) ? 0x4000 : 0x2000
    const addr = hiresLineToAddress(pageOffset, line)
    for (let i = 0; i < 40; i++) {
      hiResDouble[line * 80 + 2 * i + 1] = memory[addr + i]
      hiResDouble[line * 80 + 2 * i] = memory[RamWorksMemoryStart + addr + i]
    }
    setFloatingBus(hiResDouble[line * 80 + 79])
  } else {
    if (line === 0) {
      hiResCurrent = hiResSingle
      hiResLines = SWITCHES.MIXED.isSet ? 160 : 192
    }
    const pageOffset = SWITCHES.PAGE2.isSet ? 0x4000 : 0x2000
    const addr = pageOffset + 40 * Math.trunc(line / 64) +
      1024 * (line % 8) + 128 * (Math.trunc(line / 8) & 7)
    hiResSingle.set(memory.slice(addr, addr + 40), line * 40)
    setFloatingBus(hiResSingle[line * 40 + 39])
  }
}

export const getHires = () => {
  if (SWITCHES.TEXT.isSet || !SWITCHES.HIRES.isSet) {
    return new Uint8Array()
  }
  if (hiResLines === 192) {
    return hiResCurrent
  }
  if (hiResCurrent === hiResSingle) {
    return hiResCurrent.slice(0, 40 * hiResLines)
  }
  return hiResCurrent.slice(0, 80 * hiResLines)
}

// Read a block of memory (default 512 bytes = one ProDOS block) exactly as the
// CPU would see it. Each page is looked up separately in the address table,
// because consecutive Apple II pages are not always consecutive in our memory
// array. For example, bank 1 of $D000-$DFFF is stored below bank 2, so a block
// at $DF00 continues at $E000, not at the next offset in the array. The same
// applies to ALTZP ($01xx vs $02xx), 80STORE text/hires pages, and $BFxx/$C0xx.
export const getDataBlock = (addr: number, length = 512) => {
  const data = new Uint8Array(length)
  let dataOffset = 0
  while (dataOffset < length) {
    const currentAddress = (addr + dataOffset) & 0xFFFF
    const pageOffset = currentAddress & 0xFF
    const pageLength = Math.min(0x100 - pageOffset, length - dataOffset)
    const memoryOffset = addressGetTable[currentAddress >>> 8] + pageOffset
    data.set(memory.subarray(memoryOffset, memoryOffset + pageLength), dataOffset)
    dataOffset += pageLength
  }
  return data
}

// Write a block of data into memory exactly as the CPU would, one page at a
// time (see getDataBlock). Pages that are not writable (soft switches, slot
// ROM, or $D000-$FFFF when bank-switched RAM is write protected) are skipped,
// the same as memSet does for a single byte.
export const setMemoryBlock = (addr: number, data: Uint8Array) => {
  let dataOffset = 0
  while (dataOffset < data.length) {
    const currentAddress = (addr + dataOffset) & 0xFFFF
    const pageOffset = currentAddress & 0xFF
    const pageLength = Math.min(0x100 - pageOffset, data.length - dataOffset)
    const shifted = addressSetTable[currentAddress >>> 8]
    if (shifted < ADDRESS_GUARD) {
      memory.set(data.subarray(dataOffset, dataOffset + pageLength), shifted + pageOffset)
    }
    dataOffset += pageLength
  }
}

export const loadMainMemoryBlock = (addr: number, data: Uint8Array) => {
  if (!Number.isInteger(addr) || addr < 0 || addr + data.length > 0xC000) {
    throw new Error("Binary block must fit within main RAM at $0000-$BFFF")
  }
  memory.set(data, addr)
}

export const matchMemory = (addr: number, data: number[]) => {
  for (let i = 0; i < data.length; i++) {
   if (memGet(addr + i, false) !== data[i]) return false
  }
  return true
}

export const getZeroPage = () => {
  const offset = addressGetTable[0]
  const mem = memory.slice(offset, offset + 256)
  return mem
}

export const getBasePlusAuxMemory = () => {
  return memory.slice(0, RamWorksMemoryStart + 0x10000)
}

export const getCurrentMemory = () => {
  const dump = new Uint8Array(0x10000)
  for (let page = 0; page < 256; page++) {
    const offset = addressGetTable[page]
    dump.set(memory.slice(offset, offset + 256), page * 256)
  }
  return dump
}

export const getMainMemory = () => {
  return memory.slice(0, 0x10000)
}

export const getAuxMemory = () => {
  return memory.slice(RamWorksMemoryStart, RamWorksMemoryStart + 0x10000)
}

export const getHgr1Memory = () => {
  return memory.slice(0x2000, 0x4000)
}

export const getHgr2Memory = () => {
  return memory.slice(0x4000, 0x6000)
}

// $C029 NEWVIDEO bit 7 turns on the Super Hi-Res display, and doing so
// linearizes the Mega II aux window $2000-$9FFF. The physical Mega II aux
// interleave is $2000/$6000 halves, so a linear CPU address has to be folded:
//
//   x   = linear - $2000
//   phys = $2000 + ((x & 1) << 14) | (x >> 1)
//
// Without this, getShr() reads the two halves in the wrong order and the screen
// comes out as a repeating garbage tile over correct 80-column text - which is
// exactly what Music Construction Set's main screen did. See
// gssquared/src/mmus/iigs_aux_linear.hpp and mmu_iigs.hpp is_aux_linear(),
// where enabling SHR linearizes aux just as the explicit $C029 bit 6 does.
export const iigsAuxLinearToPhys = (linear: number): number => {
  if (linear < 0x2000 || linear > 0x9fff) return linear
  const x = linear - 0x2000
  return 0x2000 + (((x & 1) << 14) | (x >> 1))
}

// True when the aux $2000-$9FFF window is linearized: either $C029 bit 6 was
// set explicitly, or SHR is on (bit 7). gssquared: is_aux_linear() returns
// g_aux_linear || g_shr_enabled, with the comment that GS/OS draws its boot
// screen with $41 (linear, display off) and then switches to $81, expecting the
// mapping to persist.
export const isIigsAuxLinear = (): boolean => (iigsRegisters[0x29] & 0xc0) !== 0

// $C035 bit 6 (SHADOW_INH_IOLC) turns off I/O and language-card shadowing for
// banks $00/$01: while it is set those banks see plain fast RAM across
// $C000-$CFFF instead of the Mega II soft switches. gssquared:
// is_iolc_shadowed() == !(reg_shadow & SHADOW_INH_IOLC), bank_shadow_read/write.
export const isIigsIolcShadowed = (): boolean => (iigsRegisters[0x35] & 0x40) === 0

// Copy the SHR window out of the Mega II aux array, undoing the interleave when
// the window is linearized. vidhd.extractShrBuffer() expects the linear layout.
const extractShrFromAux = (aux: Uint8Array): Uint8Array => {
  if (!isIigsAuxLinear()) {
    return vidhd.extractShrBuffer(aux, 0)
  }
  // linear[] is indexed by the linear CPU address, so it has to reach $9FFF:
  // 0xA000 bytes, of which $2000-$9FFF is the SHR window handed on below.
  const linear = new Uint8Array(0xa000)
  for (let a = 0x2000; a <= 0x9fff; a++) {
    linear[a] = aux[iigsAuxLinearToPhys(a)]
  }
  // auxMemoryStart is the offset of the aux block, and extractShrBuffer adds
  // $2000 to it itself. `linear` already *is* the linearized $2000-$9FFF window,
  // so it must be passed as 0. Passing 0x2000 here reads linear[0x4000..0xC000],
  // which clamps to 16384 bytes, and processSuperHiRes then rejects the buffer
  // with "shrData.length < 0x8000" and never draws anything - a black screen.
  return vidhd.extractShrBuffer(linear, 0)
}

// Super Hi-Res display on ($C029 bit 7). Same bit the renderer gates on via
// SWITCHES.NEWVIDEO, exposed here so the ADB cursor sync can choose between
// closed-loop (SHR, pixel coordinates) and dead-reckoned relative deltas.
export const isIigsShrActive = (): boolean => SWITCHES.NEWVIDEO.isSet

// SCB (scan line control byte) for an SHR line. Bit 6 is the scanline
// interrupt enable: the VGC raises the scanline IRQ while it scans a line
// whose SCB has that bit set (gssquared VideoScannerIIgs.cpp
// `current_scb & 0x40`). GS/OS's Event Manager uses it to time its cursor
// draw/erase to the cursor's own scanline.
export const iigsShrScb = (line: number): number => memGet24(0xE19D00 + line)

// Super Hi-Res in 320-pixel mode: the line-0 scan control byte has bit 7 clear.
// The IIgs mouse reports its position in screen pixels, so a 320-mode program
// addresses half the horizontal counts a 640-mode one does. gssquared does the
// same `ax >>= 1` in keygloo_mouse_sync.hpp host_to_a2().
export const isIigsShr320 = (): boolean => {
  if (!SWITCHES.NEWVIDEO.isSet) return false
  const physical = isIigsAuxLinear() ? iigsAuxLinearToPhys(0x9d00) : 0x9d00
  return (megaIIAux[physical] & 0x80) === 0
}

// ---- The displayed SHR picture, captured as the beam advances -------------------
//
// getShr() is the window as of *one instant*, and a whole refresh's snapshot taken
// at the frame boundary lands wherever the beam happens to be. Raster-scheduled
// games erase and redraw band by band behind the beam (TimePilot GS's
// gameProcessThings erases everything above zScanLine, then redraws it), so an
// end-of-refresh snapshot can catch the guest mid-pass with a layer erased and not
// yet drawn - cloud bands that vanish on a quarter of the frames, i.e. flicker no
// real IIgs shows. gssquared's scanner never does that: it fetches each scanline's
// 160 bytes as it reaches them, the line's SCB at `hc == 6` and its palette right
// after (VideoScannerIIgs.cpp: linear $2000 + vc*160, `hc >= 7 && hc <= 14`).
// Reproduce that here: patch the display one line at a time as our beam crosses it.
// Same 32 KB of traffic per frame as the snapshot it replaces, just in 200 pieces.
const SHR_LINES = 200
const SHR_LINE_BYTES = 160

// The row index is the SHR row now, not the 192-line beam grid: the run loop hands
// us rows 0-191 for the visible lines and rows 192-199 for the tail lines the VGC
// scans while $C02E reads $E0-$E3 (motherboard.ts). So the scanline interrupt is
// keyed straight to the row whose SCB the VGC is fetching - Modulae puts its timer
// interrupt on row 199's SCB and waits for it at $FF6.
export const iigsShrScanlineAtBeam = (row: number): boolean => {
  if (row < 0 || row >= SHR_LINES) return false
  return (iigsShrScb(row) & 0x40) !== 0
}

const shrBeamFrame = new Uint8Array(0x8000)
// Bytes in shrBeamFrame that a late non-zero store painted. A later late zero
// may only erase one of those; a zero landing on a byte the beam captured as
// background is an erase behind the beam and must leave the captured picture
// alone. Otherwise a raster animation that erases its top band behind the beam
// loses that band in our displayed frame - Kernkompetenz's cube loses its apex.
const shrLatePainted = new Uint8Array(0x8000)
// The last *finished* refresh. A timer callback can begin inside one refresh
// and end inside the next, so the working frame above can hold the end of one
// refresh with the start of another. Sealing the working frame at the boundary
// and posting that completed picture keeps the torn capture out of the UI.
// Nothing is dropped: every boundary seals the frame just finished.
const shrCompleteFrame = new Uint8Array(0x8000)
let shrBeamValid = false
let shrCompleteValid = false
// Rows already captured for this frame. A store reaching one of these rows
// happens behind the beam: the capture will never see it again this frame.
const shrCapturedRows = new Uint8Array(SHR_LINES)
// Which rows of the refresh are drawn by the VGC's SHR scanner (1) and which by
// the Mega II's IIe scanner (0). A IIgs raster program can drop $C029 bit 7 for
// part of the field - the XMAS Demo hides SHR for the bottom scanlines so its
// classic text marquee shows through - so the displayed picture is a mix and the
// UI needs the map to know which half of a row it is looking at.
const shrFrameRowShr = new Uint8Array(SHR_LINES)
const shrCompleteRowShr = new Uint8Array(SHR_LINES)
// Did the refresh just ending / in progress draw any SHR row at all? This is
// latched at the refresh boundary rather than sampled at post time: the beam
// races $C029 inside VBL, so reading the switch when the state is handed to the
// UI says "SHR off" half the time and makes the window resize every frame.
let shrFrameHadShr = false
let shrCompleteHadShr = false
// Did any visible line of this refresh get looked at, SHR or not? Needed so a
// refresh that is entirely IIe (the demo's setup pass, where $C029 bit 7 stays
// clear for the whole field) can flip the display back to the Mega II picture
// instead of leaving the last SHR frame on screen.
let shrFrameHadAny = false

// The 3200-colour "SBC" mode DreamGrafix paints in rewrites the palette slot a
// line's SCB selects while the beam is inside the field (gssquared's
// cycle-accurate scanner fetches the palette per line right after the SCB for
// this reason). Sampling the palette table once per frame - what the renderer
// used to do - shows each line through whichever 16 colours happened to be in
// VRAM at that instant, which is the striping DreamGrafix's 3200 pictures had.
// Keep the palette that belongs to each line's SCB slot as the beam crosses that
// line instead.
const SHR_LINE_PAL_BYTES = 32
const shrBeamLinePal = new Uint8Array(SHR_LINES * SHR_LINE_PAL_BYTES)
const shrCompleteLinePal = new Uint8Array(SHR_LINES * SHR_LINE_PAL_BYTES)
// Complete palette stores folded since the last seal: a refresh that folds fewer
// than SHR_LINES of them never finished the 200-line sweep (see beginShrFrame).
let shrFramePalChunks = 0
// What the last seal actually did, for the ?romtrace=1 recording: how many
// (line, slot) entries the sweep completed inside that refresh, and which source
// the sealed per-line palettes came from. The gate below is the difference
// between a correct and a striped 3200-colour frame, so a live recording has to
// say which side of it the editor is on at each clock instead of leaving it to
// inference from counts.
let shrSealPalChunks = 0
let shrSealPalSource = "none"
// Last few seals, so a recording can tell a stable gate from one that flips
// between "latch" and "cache" frame to frame (a striping picture that only shows
// on some refreshes looks static in a screenshot and cannot be told from a
// permanently wrong palette without this history).
const shrSealLog: { f: number; c: number; s: string; p: string; x: string }[] = []
// FNV-1a over a sealed frame buffer, for the per-seal fingerprints in the log.
const sealedFrameHash = (buf: Uint8Array): string => {
  let h = 0x811c9dc5
  for (let i = 0; i < buf.length; i++) {
    h ^= buf[i]
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

// Called from doReset(): the next SHR frame must start from a full window rather
// than from whatever the previous machine or session left behind.
export const resetShrBeamFrame = () => {
  shrBeamValid = false
  shrCompleteValid = false
  shrCapturedRows.fill(0)
  shrLatePainted.fill(0)
  shrBeamLinePal.fill(0)
  shrCompleteLinePal.fill(0)
  shrRowSlotPal.fill(0)
  shrRowSlotPalMask.fill(0)
  shrRowSlotFresh.fill(0)
  shrBandsReady = false
  shrBandCount = 0
  shrRowBand.fill(-1)
  shrBandSlotRow.fill(-1)
  shrFramePalChunks = 0
  shrFrameRowShr.fill(0)
  shrCompleteRowShr.fill(0)
  shrFrameHadShr = false
  shrCompleteHadShr = false
  resetBorderRaster()
}

// Called at the video refresh boundary, before VBL: the rows captured for the
// new frame start empty there. Resetting at beam line 0 instead is too late -
// the guest writes during VBL after the refresh boundary but before the beam
// reaches line 0, and those stores would still see the old frame's rows marked
// captured and be folded as late draws. That falsely folded TimePilot's mask
// pass over the plane and erased it from the picture.
export const beginShrFrame = () => {
  // The border refresh that just ended is sealed here for the same reason the SHR
  // frame is: the boundary is the only point where the whole picture is in the
  // buffer. See noteBorderColorWrite.
  sealBorderRaster()
  // Seal the refresh that just ended before clearing its row flags. The run
  // loop can start inside one refresh and stop inside the next, so the working
  // buffer can hold the tail of one picture and the head of another; posting the
  // sealed frame is what keeps that torn half-picture off the screen.
  //
  // The seal is gated on "the refresh drew SHR rows", not on shrBeamValid: a
  // raster program that drops SHR for the tail of the field (XMAS Demo's classic
  // text marquee under the logo) leaves the last line captured as IIe, so
  // shrBeamValid is false at every boundary and the seal never runs - the UI
  // then keeps re-showing one frozen refresh and every moving part of the demo
  // (scrolling marquee, snow, stars, the mouse-selected band) stands still.
  if (shrFrameHadShr) {
    // Record which palette source this seal used before the counters are cleared
    // for the next refresh (exposed through getShrDbg for ?romtrace=1 captures).
    shrSealPalChunks = shrFramePalChunks
    shrSealPalSource = "latch"
    shrCompleteFrame.set(shrBeamFrame)
    shrCompleteRowShr.set(shrFrameRowShr)
    shrCompleteLinePal.set(shrBeamLinePal)
    // A row whose slot the guest had already completely rewritten for this band
    // takes its colours from the store capture instead of the beam-time latch.
    // That is the tearing case: DreamGrafix reloads the shared 16-slot table band
    // by band while the beam runs, and above 2.8 MHz its reload can beat the beam
    // to a row - or, at 14.3 MHz and warp, place two bands' tables per window so
    // band k+1 overwrites band k before the beam reaches it. The latch then shows
    // the neighbouring band's colours (the stripes) while the store capture holds
    // exactly the table the guest wrote for that row's own slot.
    //
    // Only rows that differ are replaced, so a frame where the latch already has
    // the right colours is untouched, and rows the guest never wrote keep the
    // latch. 640-mode rows keep the latch too: there the low SCB nibble is a pixel
    // index, not a palette slot, so the (row, slot) cache does not describe them.
    // Rows outside a 16-line band (DreamGrafix's palette strip rows at the top and
    // bottom of the editor's screen share slots with picture rows) are skipped as
    // well, so the cache can never paint chrome with a picture band's colours.
    //
    // The 2.8 MHz path is left byte-identical on purpose: at the reference clock
    // the sweep is raster-locked, the latch already holds the correct per-line
    // palette (measured over every picture row), and this cache must not be able
    // to change what that path displays.
    if (shrFramePalChunks > 0 && shrBandCount > 0 &&
        getIigsCpuCyclesPerRefresh() > 46727) {
      let folded = 0
      for (let y = 0; y < SHR_LINES; y++) {
        if (shrRowBand[y] < 0 || !shrCompleteRowShr[y]) continue
        const scbByte = shrCompleteFrame[0x7d00 + y]
        if ((scbByte & 0x80) !== 0) continue
        const slot = scbByte & 0x0f
        const key = y * 16 + slot
        if (shrRowSlotFresh[key] !== 0xffffffff) continue
        const base = key * SHR_LINE_PAL_BYTES
        const latchBase = y * SHR_LINE_PAL_BYTES
        let same = true
        for (let i = 0; i < SHR_LINE_PAL_BYTES; i++) {
          if (shrRowSlotPal[base + i] !== shrCompleteLinePal[latchBase + i]) {
            same = false
            break
          }
        }
        if (same) continue
        shrCompleteLinePal.set(
          shrRowSlotPal.subarray(base, base + SHR_LINE_PAL_BYTES), latchBase)
        folded++
      }
      if (folded > 0) shrSealPalSource = "cache"
    }

    if (shrDbg.trace) {
      // One entry per sealed refresh (the last twelve are kept): the palette and
      // pixel fingerprints of what actually went to the screen, so a picture that
      // flickers between two states, or a gate decision that flips frame to frame,
      // shows up as alternating hashes instead of being averaged away by the 1 Hz
      // poll. Both hashes are of the sealed buffers, after any cache fold.
      shrSealLog.push({
        f: getIigsBeamFrameCount(),
        c: shrSealPalChunks,
        s: shrSealPalSource,
        p: sealedFrameHash(shrCompleteLinePal),
        x: sealedFrameHash(shrCompleteFrame),
      })
      if (shrSealLog.length > 12) shrSealLog.shift()
    }

    shrCompleteHadShr = true
    shrCompleteValid = true
    shrBeamFrame.set(shrCompleteFrame)
    shrBeamLinePal.set(shrCompleteLinePal)
  } else if (shrFrameHadAny) {
    // A refresh that showed no SHR at all: the display is the IIe picture.
    shrCompleteHadShr = false
  }
  shrBandsReady = false
  shrBandCount = 0
  shrRowBand.fill(-1)
  shrBandSlotRow.fill(-1)
  shrFramePalChunks = 0
  shrRowSlotFresh.fill(0)
  shrFrameHadShr = false
  shrFrameHadAny = false
  shrCapturedRows.fill(0)
  shrFrameRowShr.fill(0)
}

// Fold one linear run of the window into the frame. A run always starts on an
// even offset, so under linearization it splits into two contiguous halves $4000
// apart that interleave byte by byte - the same fold iigsAuxLinearToPhys() does
// per address, without the call.
const captureShrBytes = (aux: Uint8Array, off: number, len: number, linear: boolean,
  dest: Uint8Array, destOff: number) => {
  if (!linear) {
    dest.set(aux.subarray(0x2000 + off, 0x2000 + off + len), destOff)
    return
  }
  let a = 0x2000 + (off >> 1)
  let b = 0x6000 + (off >> 1)
  for (let i = 0; i < len; i += 2) {
    dest[destOff + i] = aux[a++]
    dest[destOff + i + 1] = aux[b++]
  }
}

const captureShrRun = (aux: Uint8Array, off: number, len: number, linear: boolean) => {
  captureShrBytes(aux, off, len, linear, shrBeamFrame, off)
}

// The VGC latches a scanline in three passes (gssquared VideoScannerIIgs takes
// the SCB at hc 6, the 16 palette words as four-byte pairs across hc 7..14, and
// the pixels from hc 25 on). Sampling all three at one instant - the old single
// snapshot at hc 14 - reads the palette words at the *end* of their fetch window
// and the pixels a whole pass early. A 3200-colour program rewrites a band's
// table while the beam is inside the field, so the end-of-window sample catches
// a table that is still being written: the rows a band-table write lands in show
// colours from two different bands, which is exactly the banding DreamGrafix's
// 3200-colour splash showed at 14.3 MHz. Fetching on the VGC's own schedule
// makes every row show what the real scanner latched for it.
//
// row is the SHR row being scanned, not the 192-line beam grid. A guest that
// raster-syncs off $C02E writes row r while that counter reads r, so the memory
// the beam sees on our content line r is row r's state - stretching 200 rows over
// 192 lines (the old 200/192 mapping) put a row's SCB and palette on the next
// row instead, which is the faint band-edge line DreamGrafix's 3200 pictures kept.
// Rows 192-199 never see a content line: the VGC scans them after row 191 while
// $C02E reads $E0-$E3, inside our VBL window, and the run loop stages them there.
let shrLineRow = -1
let shrLineSlot = -1

const shrLineRowFor = (row: number): number => Math.max(0, Math.min(SHR_LINES - 1, row))

// Pass 1, hc 6: the scanline control byte. The row map and the SHR/IIe switch
// land with it, and the slot it selects decides which palette entries pass 2
// latches.
export const captureShrLineStart = (row: number): void => {
  const y = shrLineRowFor(row)
  shrLineRow = y
  shrLineSlot = -1
  if (!isIigsShrActive()) {
    // The VGC is in IIe mode for this line: the picture on it comes from the
    // Mega II scanner, not the SHR window. Only the row map changes - the SHR
    // frame keeps the content it captured while the switch was high, and
    // shrBeamValid stays set so the next SHR line resumes the capture instead of
    // re-snapshotting the whole window from live memory mid-frame.
    shrFrameHadAny = true
    shrFrameRowShr[y] = 0
    return
  }
  shrFrameHadAny = true
  shrFrameHadShr = true
  if (!shrBeamValid) {
    // First SHR line since power-on / $C029 going high: take the whole window
    // once so no row keeps the previous session's content.
    shrBeamFrame.set(getShr())
    shrBeamValid = true
  }
  const aux = megaIIAux
  const linear = isIigsAuxLinear()
  const scbByte = aux[linear ? iigsAuxLinearToPhys(0x9d00 + y) : 0x9d00 + y]
  shrBeamFrame[0x7d00 + y] = scbByte
  shrLineSlot = scbByte & 0x0f
  shrFrameRowShr[y] = 1
}

// Pass 2, hc 7..14: entry pair k is latched at hc 7 + k. Reading the slot's 32
// bytes in eight four-byte steps is what keeps a row's colours on whatever the
// table held at the instant the real VGC took them; the table has to be sampled
// per line because a 3200-colour program rewrites the slot a line's SCB selects
// while the beam is inside the field.
export const captureShrLinePalettePair = (row: number, pair: number): void => {
  if (shrLineSlot < 0 || shrLineRow !== shrLineRowFor(row) || !isIigsShrActive()) return
  const y = shrLineRow
  const off = pair * 4
  const palOff = 0x7e00 + shrLineSlot * SHR_LINE_PAL_BYTES + off
  captureShrBytes(megaIIAux, palOff, 4, isIigsAuxLinear(), shrBeamLinePal, y * SHR_LINE_PAL_BYTES + off)
}

// Pass 3, hc 25: the pixels. The beam is taking this row from memory, so the
// pixels before and after it are no longer late paint and a following late erase
// applies to them; stores that land after this point fold into the displayed
// frame through noteLateShrStore instead.
export const captureShrLinePixels = (row: number): void => {
  if (shrLineSlot < 0 || shrLineRow !== shrLineRowFor(row) || !isIigsShrActive()) return
  const y = shrLineRow
  const aux = megaIIAux
  const linear = isIigsAuxLinear()
  shrLatePainted.fill(0, y * SHR_LINE_BYTES, (y + 1) * SHR_LINE_BYTES)
  captureShrRun(aux, y * SHR_LINE_BYTES, SHR_LINE_BYTES, linear)
  shrCapturedRows[y] = 1
  // The raw window's palette table is a per-frame copy for readers that want the
  // whole 16-slot table (the per-line palettes above cover what a line's SCB
  // selects): refresh it once per frame where the beam is earliest, the same
  // place the old whole-window snapshot sampled it.
  if (y === 0) {
    captureShrRun(aux, 0x7e00, 0x200, linear)
  }
}

// Whole line at once, in the same order the VGC takes it. Kept for callers that
// do not model the beam themselves (tests and the one-shot helpers above).
export const captureShrBeamLine = (row: number): void => {
  captureShrLineStart(row)
  for (let pair = 0; pair < 8; pair++) captureShrLinePalettePair(row, pair)
  captureShrLinePixels(row)
}

// A nonzero store landing on a row that the beam has already captured for this
// frame is a late sprite draw: fold it into the displayed frame immediately.
// The next real refresh would show it, but painting every frame means the
// picture should be complete now, not torn between the capture and the memory.
//
// The destination is deliberately not tested for zero: a transparent sprite's
// pixels land on whatever background the beam already captured, and requiring
// an empty byte there is exactly what dropped Pitfall's player over the green
// foreground and the top of MsPacMan's maze.
//
// There is one exception. TimePilot GS's cloud layer uses palette entries 1 and
// 9, which it erases and redraws behind the beam. A late erase byte (zero) or
// opaque mask (0xFF) landing on a cloud byte would wipe the band the beam
// already captured and bring back the flicker the per-line capture removed.
// Coloured bytes still paint: the plane sprites are opaque pixels drawn over
// the already-captured clouds, and holding them back is exactly what made the
// aircraft flicker and lose body pixels. This exception is only meaningful in
// 320 mode, where a byte holds two palette nibbles; in 640 mode the nibbles are
// not palette indices.
//
// The exception is deliberately scoped to the game that needs it. MSpacMan's
// maze background also uses palette 1 - the same nibbles as the clouds - so a
// blanket rule would drop every sprite pixel drawn over the maze border and
// leave the top-row characters half painted. The active cloud-layer media is
// recorded when a disk mounts (drivestate.ts) rather than guessed from bytes.
let shrCloudLayerFilename = ""
export const setIigsCloudLayerFilename = (filename: string): void => {
  shrCloudLayerFilename = filename
}
const isIigsCloudLayerActive = (): boolean =>
  /time[\s\-_]*pilot/i.test(shrCloudLayerFilename)
const hasTimepilotCloudPixel = (byte: number): boolean => {
  const low = byte & 0x0f
  const high = byte >> 4
  return low === 1 || low === 9 || high === 1 || high === 9
}
// Per-line palettes as the guest defines them, not as the beam happens to find
// the table. A 3200-colour program keeps a different 16-colour set per line, and
// the table has only sixteen slots, so it reloads a slot with the colours of the
// band the beam is about to enter and then reloads it again for the next band
// sixteen lines later (DreamGrafix writes each line's palette into the slot that
// line's SCB selects). The beam-time latch shows whatever the table held at the
// instant it read the slot, so when the guest's reload falls behind the beam -
// the same program at a slower clock spends proportionally longer in its own
// per-frame work - whole bands latch the previous band's colours (or the reset
// table's default ramp), and the picture breaks into stripes that never settle.
//
// The colours the guest wrote are still in its store stream, and the pair
// (line, slot) names them unambiguously: the line is the first picture-band row
// at or after the beam whose SCB selects that slot and that has not already been
// given its colours in this refresh. Cache them per pair, keyed by the
// slot, and keep the cache across refreshes - a 200-line picture needs 6400 bytes
// while the table holds only 512, so a band's colours have to survive the eleven
// other bands' reloads for the picture to be stable at all. The sealed frame then
// takes each line's colours from the cache when the guest has written that line's
// slot completely (see beginShrFrame), and from the latch when it has not, so a
// program that only touches a few entries mid-frame is unaffected. Cleared on a
// video reset / $C029 off; a line whose SCB selects a different slot simply keeps
// using the latch until its new slot is written.
const shrRowSlotPal = new Uint8Array(SHR_LINES * 16 * SHR_LINE_PAL_BYTES)
const shrRowSlotPalMask = new Uint32Array(SHR_LINES * 16)
// Bytes of this refresh's writes, so a line still takes a new palette every frame
// (colour cycling) while a duplicate write inside one refresh is ignored.
const shrRowSlotFresh = new Uint32Array(SHR_LINES * 16)

// Which rows form the picture's sixteen-line colour bands. An SBC 3200-colour
// picture lays its scan-line control bytes out so that a 16-row stretch covers
// all sixteen palette slots exactly once: that stretch is a band, and the row a
// band uses for a slot is unique. Reading the staircases back from the SCB makes
// the geometry work for ascending and descending staircases alike, and it keeps
// DreamGrafix's palette-strip rows (which share slot 14/15 with picture rows but
// do not form a band) out of the cache. A band can be truncated by the bottom
// chrome rows (DreamGrafix's picture stops six rows into its last band); its
// remaining rows still give their slots a row. -1 means "not a band row": those
// rows keep the beam latch. Bit 7 of the SCB marks a 640-mode line, where the low
// nibble is a pixel index instead of a palette slot, so those rows never join a
// band.
const shrRowBand = new Int8Array(SHR_LINES)
const shrBandSlotRow = new Int16Array(16 * 13)
let shrBandCount = 0
let shrBandsReady = false

const buildShrBands = (): void => {
  shrBandsReady = true
  shrRowBand.fill(-1)
  shrBandSlotRow.fill(-1)
  shrBandCount = 0
  const aux = megaIIAux
  const linear = isIigsAuxLinear()
  const slots = new Int8Array(SHR_LINES)
  for (let y = 0; y < SHR_LINES; y++) {
    const scbByte = aux[linear ? iigsAuxLinearToPhys(0x9d00 + y) : 0x9d00 + y]
    slots[y] = (scbByte & 0x80) !== 0 ? -1 : scbByte & 0x0f
  }
  let start = -1
  for (let y = 0; y + 16 <= SHR_LINES && start < 0; y++) {
    let seen = 0
    for (let i = 0; i < 16; i++) {
      const s = slots[y + i]
      if (s < 0) { seen = 0; break }
      seen |= 1 << s
    }
    if (seen === 0xffff) start = y
  }
  if (start < 0) return
  // The first window that covers all sixteen slots is the band boundary, not the
  // first row of the staircase. On a DreamGrafix editor screen rows 1-13 all
  // select slot 15 (top chrome) and the picture's staircase starts at row 14, so
  // the first qualifying window is 13-28: row 13 is that band's slot-15 row and
  // rows 14-28 take slots 14..0. That is the alignment the guest itself uses (the
  // block that fills rows 13-28 starts the row before row 13), and it is what the
  // 2.8 MHz beam latch shows: every slot-15 row carries the table of the block
  // that starts one row earlier, i.e. the next band's slot-15 table. Taking the
  // window one row later instead makes each band's last row use its own band's
  // slot-15 table, which is the one-colour line at every sixteen-line boundary
  // seen above 2.8 MHz.
  //
  // A band is then a run of sixteen rows whose slots walk one step per line in the
  // same direction (DreamGrafix steps slot-1 per row, wrapping 0 -> 15), so the
  // band's last step also names the truncated last band: the editor's bottom
  // chrome rows break the walk after the picture's last seven rows, and those
  // rows still name every slot they use, which is enough to keep the picture's
  // bottom lines out of the neighbouring band's colours.
  if (start + 1 >= SHR_LINES) return
  const step = (slots[start + 1] - slots[start]) & 15
  if (step === 0) return
  let y = start
  for (let b = 0; b < 13 && y < SHR_LINES; b++) {
    let rows = 0
    for (let i = 0; i < 16 && y < SHR_LINES; i++, y++) {
      const s = slots[y]
      if (s < 0) break
      if (i > 0 && ((s - slots[y - 1]) & 15) !== step) break
      const at = b * 16 + s
      if (shrBandSlotRow[at] >= 0) break
      shrRowBand[y] = b
      shrBandSlotRow[at] = y
      rows++
    }
    if (rows === 0) break
    shrBandCount = b + 1
    if (rows < 16) break
  }
}

// The content row the beam is scanning right now; before the field it clamps to
// the first row, so a VBL palette write is measured against the top of the frame.
const shrPaletteBeamRow = (): number => Math.max(0, Math.min(SHR_LINES - 1,
  Math.floor(getIigsBeamPos() / VIDEO_CYCLES_PER_LINE) - 70))

const noteShrPaletteWrite = (screenOff: number, data: number): void => {
  if (!isIigsShrActive()) return
  const rel = screenOff - 0x7e00
  if (rel < 0) return
  const slot = rel >> 5
  if (slot > 15) return
  const bit = rel & 0x1f
  if (!shrBandsReady) buildShrBands()
  if (shrBandCount === 0) return
  // Which line this write is for: the first picture-band row at or after the beam
  // that selects this slot and has not been completed yet this refresh. A band's
  // sixteen slots are reloaded once, band by band, so the next not-yet-written row
  // ahead of the beam is the row the guest is preparing - whether the guest is
  // raster-locked to the beam (2.8/7.1) or writing two bands per poll window
  // (14.3) or four (warp). A write with no such row is behind the beam or a
  // duplicate of a band already written, and is dropped so the latch keeps what
  // the real scanner saw.
  const beamRow = shrPaletteBeamRow()
  let target = -1
  for (let b = 0; b < shrBandCount; b++) {
    const y = shrBandSlotRow[b * 16 + slot]
    if (y < beamRow) continue
    if (shrRowSlotFresh[y * 16 + slot] === 0xffffffff) continue
    target = y
    break
  }
  if (target < 0) return
  // The first complete write per (line, slot) wins inside one refresh, so a
  // second pass over the same line does not blend the next refresh's palette into
  // this one. The cache itself survives refreshes (only a video reset clears it),
  // so a line keeps the colours the guest last wrote for the slot its SCB selects,
  // while colour cycling that rewrites the slot every frame still updates it.
  const key = target * 16 + slot
  const base = key * SHR_LINE_PAL_BYTES
  shrRowSlotPal[base + bit] = data
  shrRowSlotPalMask[key] |= 1 << bit
  shrRowSlotFresh[key] |= 1 << bit
  if (shrRowSlotFresh[key] === 0xffffffff) shrFramePalChunks++
}
const noteLateShrStore = (cpuOffset: number, data: number): void => {
  const screenOff = cpuOffset - 0x2000
  if (screenOff < 0 || screenOff >= 0x8000) return
  if (!isIigsShrActive()) return
  // Every store that reaches the displayed window funnels through here (the four
  // memSet24 paths above), so the raster census belongs here and not in
  // noteShrWrite: that one only sees the bank-$E1/$01/$00-aux sites, and a
  // 3200-colour program's in-field palette reload - the thing the census is for -
  // was missing from the count while the same stores were already feeding the
  // per-(row, slot) cache below.
  if (shrDbg.trace) {
    // The beam position at store time, not at the next instruction boundary: one
    // call is at most a few CPU cycles of staleness, far below one video line.
    noteShrLineCensus(cpuOffset,
      Math.max(0, Math.min(261, Math.floor(getIigsBeamPos() / VIDEO_CYCLES_PER_LINE))))
  }
  // The SCB table and the palette table are latched along with the picture
  // (SCB per line, palette at the start of the frame), so a late write there is
  // not a late pixel draw and has no captured-row flag to consult. Leaving these
  // bytes unfolded kept the displayed frame on a stale palette or fill bit: a
  // guest that updates its palette or SCB dynamically under load could make a
  // captured sprite invisible even though the pixel bytes were folded. Fold the
  // whole table; only pixel bytes take part in the TimePilot cloud exception.
  if (screenOff >= 0x7d00) {
    shrBeamFrame[screenOff] = data
    if (screenOff >= 0x7e00) noteShrPaletteWrite(screenOff, data)
    return
  }
  const row = (screenOff / SHR_LINE_BYTES) | 0
  if (shrCapturedRows[row]) {
    const captured = shrBeamFrame[screenOff]
    // A late zero is the sprite's erase. It has to reach the displayed frame
    // too, or the previous frame's character trails behind the new one. Only
    // the cloud-layer game keeps zero erasures out, and only on cloud bytes:
    // its cloud layer erases behind the beam, and a zero there would wipe the
    // band the beam already captured. Plane erasures land on the old plane
    // pixels, never on cloud bytes, so they still clear as usual.
    // Opaque mask bytes (0xFF) come from the mask pass, which erases the old
    // cloud band behind the beam before drawing the sprites' own pixels.
    // Folding that erase into the displayed frame would wipe the clouds the
    // beam already captured; the redraw still lands in the raw window, so the
    // next pass picks up the sprite pixels.
    if (isIigsCloudLayerActive() &&
        !(shrBeamFrame[0x7d00 + row] & 0x80) &&
        hasTimepilotCloudPixel(captured) && (data === 0 || data === 0xff)) {
      return
    }
    // A zero clears only a byte that a late nonzero painted; a zero landing on
    // a background byte the beam already captured stays behind the beam.
    if (data === 0) {
      if (shrLatePainted[screenOff]) {
        shrLatePainted[screenOff] = 0
        shrBeamFrame[screenOff] = 0
      }
      return
    }
    shrLatePainted[screenOff] = 1
    shrBeamFrame[screenOff] = data
  }
}

// Does the picture on screen come from the VGC's SHR scanner at all? Latched per
// refresh so it does not follow the mid-VBL $C029 race: querying the switch when
// the state is handed to the UI made the window flip between the 640x400 SHR
// geometry and the 560x384 IIe one every frame.
export const isIigsShrFrameActive = (): boolean => shrFrameHadShr || shrCompleteHadShr

// Per-row picture source of the sealed refresh (see shrCompleteRowShr). The UI
// draws the 0 rows from the IIe text page so a mixed field composites the way
// the real VGC does - the XMAS Demo hides SHR under its scrolling marquee.
export const getShrRowMode = (): Uint8Array => shrCompleteRowShr.slice()

// Per-line palettes of the sealed refresh, 32 bytes per SHR line: the 16 0x0RGB
// words that the line's SCB palette slot held while the beam scanned it. Programs
// in the 3200-colour "SBC" mode (DreamGrafix) rewrite that slot per line, so the
// UI has to colour each line from its own copy instead of one table per frame.
//
// Empty when the sealed refresh was not an SHR one: a classic machine driving a
// VidHD card shows SHR artwork but no VGC scanline was ever latched there, so the
// array is all zeros and colouring the picture from it turned the //e screen black.
// Only rows the VGC actually scanned have a per-line colour (see getShrRowMode).
export const getShrLinePalettes = (): Uint8Array =>
  shrCompleteHadShr ? shrCompleteLinePal.slice() : new Uint8Array()

// What the screen shows. Falls back to the raw window while SHR is off, so the
// legacy Mega II display and classic machines are untouched - and so a frame
// captured by a previous IIgs session cannot outlive the machine switch.
export const getShrDisplayed = (): Uint8Array =>
  shrBeamValid && isIigsShrActive() ? shrBeamFrame.slice() : getShr()

// What the run loop posts to the UI. Unlike the working capture above, this is
// only replaced when a refresh ends, so it never mixes the tail of one refresh
// with the head of the next. The working frame is still what tests and probes
// inspect while a refresh is in progress; getShrDisplayed() keeps that meaning.
export const getShrCompletedDisplay = (): Uint8Array =>
  shrCompleteValid && isIigsShrFrameActive() ? shrCompleteFrame.slice() : getShrDisplayed()

// The 65816 ROM's live mouse position, as the guest sees it. ROM 01 publishes
// it in the text-page screen holes ($047C/$057C = X, $04FC/$05FC = Y); ROM 03
// leaves those holes at 0 and publishes it only in the bank-$E1 globals at
// $E1:0190/0191/0192/0193 (keygloo_mouse_sync.hpp read_em_mouse_pos /
// em_mouse_pos_from_bank_globals). Measurement on GS/OS 6.0.1 shows ROM 01
// maps both mirrors to the same value, so each ROM reads the source gssquared
// reads for it.
export const getIigsMousePos = (): { x: number, y: number } => {
  // ROM 03 / GS/OS 6.0.1 leaves the text-page holes at 0 and keeps the live
  // cursor in the $E1/0190-0193 bank globals (gssquared
  // keygloo_mouse_sync.hpp read_em_mouse_pos); reading the holes there pins
  // closed-loop feedback at the origin.
  if (isIigsRom03()) {
    return {
      x: megaIIAux[0x0190] | (megaIIAux[0x0192] << 8),
      y: megaIIAux[0x0191] | (megaIIAux[0x0193] << 8),
    }
  }
  return {
    x: memGet24(0x00047c) | (memGet24(0x00057c) << 8),
    y: memGet24(0x0004fc) | (memGet24(0x0005fc) << 8),
  }
}

// Is the guest's Event Manager running? gssquared uses this to decide whether
// its closed-loop mouse synchronisation is meaningful at all
// (keygloo_mouse_sync.hpp compute_em_active): the Tool Locator pointer at
// $E1/03C8 leads to the tool table, and the word at tool+24 is the Event
// Manager's "active" flag. Programs written for ProDOS 8 keep their own cursor
// and never install a Tool Locator, so the holes getIigsMousePos() reads stay
// at zero and steering against them walks their cursor off screen.
const TOOL_LOCATOR_ACTIVE_OFFSET = 6 * 4

export const iigsEventManagerActive = (): boolean => {
  if (!SWITCHES.NEWVIDEO.isSet) return false
  const toolStart = megaIIAux[0x03c8] | (megaIIAux[0x03c9] << 8) | (megaIIAux[0x03ca] << 16)
  if (toolStart < 0x20000 || toolStart >= 0x7fffe4) return false
  const addr = toolStart + TOOL_LOCATOR_ACTIVE_OFFSET
  const bank = (addr >>> 16) & 0xff
  const offset = addr & 0xffff
  // Never let a bogus pointer read a $C0xx soft switch.
  if (bank === 0 && offset >= 0xc000 && offset < 0xc100) return false
  return (memGet24(addr) | (memGet24(addr + 1) << 8)) !== 0
}

// ---- Debug-only SHR write census -------------------------------------------------
//
// A game that leaves stale sprites on screen is in one of two states, and they look
// identical from the canvas: either the emulator is displaying a buffer the game is
// not redrawing, or the game *is* redrawing the buffer we show and its own erase
// never runs. The only way to tell them apart is where the writes actually land, so
// count them. Four integers and a bounded log; polled through the existing
// ?romtrace=1 request/response path rather than pushed (AGENTS.md §26b).
export const shrDbg = {
  e1: 0,   // direct bank $E1 writes into the displayed $2000-$9FFF window
  e0: 0,   // direct bank $E0 (Mega II main) writes into that window
  b01: 0,  // bank $01 fast-RAM writes that shadowed into the SHR window
  b00: 0,  // bank $00 writes whose effective bank was main (Mega II main)
  b00aux: 0, // bank $00 writes whose effective bank was aux (Mega II aux)
  voc: [] as number[],   // $C0B0-$C0BF writes as addr,value pairs (VOC interlace)
  newvideo: [] as number[], // every $C029 write, oldest first
  // A sprite that never gets erased is often a sprite whose erase is scheduled
  // against the raster and never reaches its slot. $C02E/$C02F are the only way
  // software can see the beam, so the read count says whether a program is
  // raster-syncing at all and the value set says whether it ever gets the
  // scanline it is waiting for.
  vcountReads: 0,
  vcountVals: new Set<number>(),
  // Which instruction is storing into the displayed window, and over what
  // address range. A stale sprite is either "the erase never runs" or "the
  // erase runs somewhere else", and only the caller plus its destination span
  // separates those two. Off unless setShrDbgTrace(true) is asked for, because
  // the map lookup costs more than the four integer counters above.
  trace: false,
  writers: new Map<number, { id: number; n: number; lo: number; hi: number }>(),
  // Per-byte write count within the displayed window, saturating at 255, so a
  // pixel can be classified by how often it was stored to: 1 means the sprite
  // was drawn and never written again (no erase), 2 means something did come
  // back and wrote it (so an erase exists and either targets the wrong bytes or
  // carries the wrong data), and many means it is part of a repeatedly redrawn
  // background. The writer census cannot separate those: it only says which
  // instruction stored, summed over the whole window.
  hits: new Uint8Array(0x8000),
  // Which site stored into a byte *last*. The write count says a byte was drawn
  // and never restored; only attribution says by what. Two bytes that both end
  // up wrong can be "draw site, no erase" or "erase site, wrong data", and the
  // fix is different for each, so record the site id of the final store per byte.
  last: new Uint16Array(0x8000),
  // ... and the site that stored into it *first*. The last writer alone cannot
  // tell a redrawn pixel from a restored one; the (first, last) pair can, and it
  // is the only way to name the erase routine instead of guessing at it.
  first: new Uint16Array(0x8000),
  nextSiteId: 1,
  // The displayed window as it looked at the first dump since the last reset, so
  // "still wrong" has a fixed meaning: the picture before the sprite started
  // moving, not the previous frame.
  ref: null as Uint8Array | null,
  // Chronological trace of the last stores into the SHR window: PC, CPU-window
  // offset and video-clock position. Sparse and bounded; used only by probes that
  // need to know *when* a raster-scanned guest wrote each byte.
  events: [] as { pc: number, offset: number, clock: number, data?: number }[],
  // Raster position of the stores that rewrite the control byte / palette table
  // ($9D00-$9FFF), and of the pixel stores ($2000-$9CFF), indexed by video line
  // (0..261, VBL rows first; visible SHR row = line - 70). A 3200-colour program
  // rewrites a band's palette from inside the field, so the *line* each store
  // lands on decides which rows see that band - and the writer census cannot say
  // it, because a sweep that is one line late is the same instruction storing the
  // same bytes. Only filled while the trace is on.
  palLineN: new Uint16Array(262),     // stores into the palette table $9E00-$9FFF per video line
  palLineLo: new Uint16Array(262),    // lowest such offset that line
  palLineHi: new Uint16Array(262),    // highest such offset that line
  palLineSlots: new Uint16Array(262), // bit s set = palette slot s written that line
  scbLineN: new Uint16Array(262),     // stores into the scan-line control area $9D00-$9DFF per line
  pixLineN: new Uint16Array(262),     // stores into the pixel window per video line
}

export const setShrDbgTrace = (on: boolean) => {
  shrDbg.trace = on
  if (!on) {
    shrDbg.writers.clear()
    shrDbg.events.length = 0
    shrDbg.nextSiteId = 1
    shrDbg.last.fill(0)
    shrDbg.first.fill(0)
    shrDbg.hits.fill(0)
    shrDbg.ref = null
    shrDbg.palLineN.fill(0)
    shrDbg.palLineLo.fill(0)
    shrDbg.palLineHi.fill(0)
    shrDbg.palLineSlots.fill(0)
    shrDbg.scbLineN.fill(0)
    shrDbg.pixLineN.fill(0)
  }
}

const PAL_WINDOW_LO = 0x9e00 // CPU $9E00-$9FFF: the sixteen 32-byte palette slots
const SCB_WINDOW_LO = 0x9d00 // CPU $9D00-$9DFF: the 200 scan-line control bytes
const noteShrLineCensus = (offset: number, line: number) => {
  if (offset >= PAL_WINDOW_LO) {
    const n = shrDbg.palLineN[line]
    if (n < 0xffff) shrDbg.palLineN[line] = n + 1
    if (n === 0) {
      shrDbg.palLineLo[line] = offset
      shrDbg.palLineHi[line] = offset
    } else {
      if (offset < shrDbg.palLineLo[line]) shrDbg.palLineLo[line] = offset
      if (offset > shrDbg.palLineHi[line]) shrDbg.palLineHi[line] = offset
    }
    shrDbg.palLineSlots[line] |= 1 << ((offset - PAL_WINDOW_LO) >> 5)
  } else if (offset >= SCB_WINDOW_LO) {
    const n = shrDbg.scbLineN[line]
    if (n < 0xffff) shrDbg.scbLineN[line] = n + 1
  } else {
    const n = shrDbg.pixLineN[line]
    if (n < 0xffff) shrDbg.pixLineN[line] = n + 1
  }
}

const noteShrWrite = (pc: number, offset: number, data?: number) => {
  const index = offset - 0x2000
  const h = shrDbg.hits[index]
  let w = shrDbg.writers.get(pc)
  if (!w) {
    if (shrDbg.writers.size > 512) return
    w = { id: shrDbg.nextSiteId++, n: 0, lo: offset, hi: offset }
    shrDbg.writers.set(pc, w)
  }
  if (h === 0) shrDbg.first[index] = w.id
  if (h < 255) shrDbg.hits[index] = h + 1
  shrDbg.last[index] = w.id
  w.n++
  if (offset < w.lo) w.lo = offset
  if (offset > w.hi) w.hi = offset
  if (shrDbg.events.length < 8192) {
    shrDbg.events.push({ pc, offset, clock: getIigsVideoClock(), data })
  }
}

const shrWindowHash = (arr: Uint8Array): number => {
  let h = 0x811c9dc5
  for (let i = 0x2000; i < 0xa000; i++) {
    h ^= arr[i]
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

// Row-by-row fingerprints, so two recordings (2.8 vs 7.1 MHz) of the same static
// picture can be diffed without shipping the 8K window through the 1 Hz poll:
// the sealed per-line palette the UI colours each SHR row with, and the displayed
// pixel row. Diffing them says which rows differ, and whether the difference is
// in the colours (the band's palette arrived on the wrong line) or in the pixels
// themselves (the guest left a different picture in the window).
const rowSignature = (buf: Uint8Array, base: number, len: number): string => {
  let h = 0x811c9dc5
  for (let i = 0; i < len; i++) {
    h ^= buf[base + i] ?? 0
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

// $2000-$9CFF is 200 SHR rows of 160 bytes: the 3200-colour mode stores 4 bits
// per pixel, so a row is 320 px, and the SCB picks which 16-colour slot to use.
const SHR_ROW_BYTES = 160

export const getShrDbg = () => {
  const displayed = getShrCompletedDisplay()
  const sealedLinePal = getShrLinePalettes()
  const palSig: string[] = []
  const pixSig: string[] = []
  for (let row = 0; row < SHR_LINES; row++) {
    palSig.push(sealedLinePal.length
      ? rowSignature(sealedLinePal, row * SHR_LINE_PAL_BYTES, SHR_LINE_PAL_BYTES)
      : "")
    pixSig.push(rowSignature(displayed, row * SHR_ROW_BYTES, SHR_ROW_BYTES))
  }
  // What the per-(row, slot) store cache holds for each row's current slot - the
  // source the seal only trusts once a whole sweep finished inside one refresh
  // (DreamGrafix never reaches that gate, so live captures always say "latch").
  // This is the field that answers "would a cache-based 3200-colour fallback show
  // the intended band colours?", so it must be recorded where the latch is, row by
  // row. cacheRows counts picture rows whose slot entry is fully written;
  // cacheMis counts those whose cached bytes differ from the sealed latch.
  const cacheSig: string[] = []
  let cacheRows = 0
  let cacheMis = 0
  for (let row = 0; row < SHR_LINES; row++) {
    const scbByte = displayed[0x7d00 + row] ?? 0
    const slot = scbByte & 0x0f
    if ((scbByte & 0x80) !== 0 || shrRowSlotPalMask[row * 16 + slot] !== 0xffffffff) {
      cacheSig.push("00000000")
      continue
    }
    cacheRows++
    const sig = rowSignature(shrRowSlotPal, (row * 16 + slot) * SHR_LINE_PAL_BYTES, SHR_LINE_PAL_BYTES)
    cacheSig.push(sig)
    if (sig !== palSig[row]) cacheMis++
  }
  let scb = ""
  for (let y = 0; y < 200; y++) scb += (displayed[0x7d00 + y] ?? 0).toString(16).padStart(2, "0")
  return {
    e1: shrDbg.e1,
    e0: shrDbg.e0,
    b01: shrDbg.b01,
    b00: shrDbg.b00,
    b00aux: shrDbg.b00aux,
    voc: shrDbg.voc.slice(),
    newvideo: shrDbg.newvideo.slice(),
    auxHash: shrWindowHash(megaIIAux),
    mainHash: shrWindowHash(megaIIMain),
    c029: iigsRegisters[0x29],
    c035: iigsRegisters[0x35],
    linear: isIigsAuxLinear(),
    shrOn: SWITCHES.NEWVIDEO.isSet,
    // Raster-sync evidence: how often the beam was read, and (with the trace on)
    // which scanline values the reader actually saw.
    vcountReads: shrDbg.vcountReads,
    vcountVals: shrDbg.trace ? Array.from(shrDbg.vcountVals).sort((a, b) => a - b) : undefined,
    // Hottest storing instructions: {pc, writes, low/high offset within the window}
    // 64 sites because at 24 the census covered barely half of a busy game's
    // window writes, and the sprite draw/erase pair sits in the tail.
    writerTotal: shrDbg.e1,
    writerSites: shrDbg.writers.size,
    writers: shrDbg.trace
      ? Array.from(shrDbg.writers.entries())
          .sort((a, b) => b[1].n - a[1].n)
          .slice(0, 64)
          .map(([pc, w]) => ({ id: w.id, pc: pc.toString(16), n: w.n, lo: w.lo.toString(16), hi: w.hi.toString(16) }))
      : undefined,
    // Raster census of the last recording (trace on): which video line each store
    // into the palette table, the scan-line control area and the pixel window
    // landed on. Compact tuples [line, paletteTableStores, slotBits, scbStores,
    // pixelStores] because a full 3200-colour field fills most lines: visible SHR
    // row is line - 70, so a sweep paced like DreamGrafix's own engine shows up
    // as palette stores on lines 68,69,84,85,... (rows -2,-1,14,15,...) with
    // slotBits walking 0x8000 -> 0x0001 across each band.
    storeLines: shrDbg.trace
      ? Array.from({ length: 262 }, (_, line) => line)
          .filter((line) => shrDbg.palLineN[line] > 0 || shrDbg.scbLineN[line] > 0 || shrDbg.pixLineN[line] > 0)
          .map((line) => [
            line,
            shrDbg.palLineN[line],
            shrDbg.palLineN[line] ? shrDbg.palLineSlots[line] : 0,
            shrDbg.palLineN[line] ? shrDbg.palLineLo[line] : 0,
            shrDbg.palLineN[line] ? shrDbg.palLineHi[line] : 0,
            shrDbg.scbLineN[line],
            shrDbg.pixLineN[line],
          ])
      : undefined,
    // The last sealed refresh's palette sweep: how many (line, slot) palette
    // entries it completed, and whether the seal took the per-(row, slot) store
    // cache ("cache", a finished sweep) or the beam-time latch ("latch", an
    // incomplete one). These two fields say directly what the gate chose, so a
    // 2.8 vs 7.1 capture no longer has to be inferred from chunk counts.
    palChunks: shrSealPalChunks,
    palSource: shrSealPalSource,
    // Cache coverage of the live SCB staircase (see cacheSig above): rows with a
    // fully-written (row, slot) entry, and how many of those disagree with the
    // sealed latch. cacheSig is 200 fixed 8-hex row hashes ("00000000" = not
    // covered), so a 2.8 capture's palSig can be diffed against another clock's
    // cacheSig directly in the console.
    cacheSig: cacheSig.join(""),
    cacheRows,
    cacheMis,
    sealLog: shrDbg.trace ? shrSealLog.slice() : undefined,
    // Refresh count at sample time, so a recording's store counts can be turned
    // into per-frame rates (two samples a second apart bound the elapsed time).
    frames: getIigsBeamFrameCount(),
    // What the UI is colouring each SHR row with, and what pixels sit there: 200
    // 8-hex row hashes each, so two recordings (2.8 vs 7.1 MHz) diff row by row
    // without shipping the 8K window - which says whether the bands shift because
    // the sealed palette differs (colours) or because the pixels differ (picture).
    palSig: palSig.join(""),
    pixSig: pixSig.join(""),
    scb,
  }
}


export const resetShrDbg = () => {
  shrDbg.e1 = 0
  shrDbg.e0 = 0
  shrDbg.b01 = 0
  shrDbg.b00 = 0
  shrDbg.voc.length = 0
  shrDbg.newvideo.length = 0
  shrDbg.writers.clear()
  shrDbg.vcountReads = 0
  shrDbg.vcountVals.clear()
  shrDbg.hits.fill(0)
  shrDbg.last.fill(0)
  shrDbg.first.fill(0)
  shrDbg.nextSiteId = 1
  shrDbg.ref = null
  shrDbg.palLineN.fill(0)
  shrDbg.palLineLo.fill(0)
  shrDbg.palLineHi.fill(0)
  shrDbg.palLineSlots.fill(0)
  shrDbg.scbLineN.fill(0)
  shrDbg.pixLineN.fill(0)
  shrSealPalChunks = 0
  shrSealPalSource = "none"
  shrSealLog.length = 0
}

// One-shot raw dump of the buffer the renderer actually displays. The counters
// above say whether writes arrive; this says what the displayed pixels really
// are, so a stale sprite can be blamed on the guest or on us without anyone
// having to look at a screenshot.
export const getShrDump = () => {
  const shr = getShr()
  const scb: number[] = []
  // getShr() is the $2000-$9FFF window, so index 0 is $2000: the scan-line
  // control bytes at CPU $9D00 are at index $7D00 and the palettes at $9E00
  // are at $7E00 (gssquared generate/AppleII.cpp:452).
  for (let y = 0; y < 200; y++) scb.push(shr[0x7d00 + y])
  let bin = ""
  for (let i = 0; i < shr.length; i += 8192) {
    bin += String.fromCharCode.apply(null, Array.from(shr.subarray(i, i + 8192)))
  }
  // The per-byte write census since the trace was armed, alongside the picture
  // it describes: comparing two dumps says which bytes changed, and this says
  // how often each was stored to, which is what separates "never erased" from
  // "erased with the wrong data".
  let hits = ""
  if (shrDbg.trace) {
    for (let i = 0; i < shrDbg.hits.length; i += 8192) {
      hits += String.fromCharCode.apply(null, Array.from(shrDbg.hits.subarray(i, i + 8192)))
    }
  }
  // Per-site attribution of the bytes that are still wrong relative to the first
  // dump taken since the census was reset. "This byte changed and was written
  // once" is only half the diagnosis: the fix differs between a draw instruction
  // whose erase never runs and an erase instruction that restores the wrong data,
  // and only the identity of the *last* storing site separates them. Computed
  // here rather than shipped as a per-byte table because the answer is ~40 rows
  // and the table would be 64KB.
  let attrib: Array<{ id: number; pc: string; from: number; n: number; lo: string; hi: string; ch1: number; ch2: number; chN: number; same: number; code: number[] }> | undefined
  let pairs: Array<{ a: string; b: string; n: number }> | undefined
  if (shrDbg.trace) {
    if (!shrDbg.ref) shrDbg.ref = shr.slice(0, 0x7d00)
    const tally = new Map<number, { ch1: number; ch2: number; chN: number; same: number }>()
    // A byte written more than once and still wrong has an *other* writer, and
    // naming it is the whole point: the first writer is the draw, the last is
    // whatever came back over it. If the second one is a restore, its code is
    // the bug; if it is the same sprite drawn again at the same place, no erase
    // exists and the game is waiting on an event that never arrives.
    const pairTally = new Map<string, number>()
    for (let i = 0; i < 0x7d00; i++) {
      if (shr[i] === shrDbg.ref[i]) continue
      const id = shrDbg.last[i]
      if (!id) continue
      let t = tally.get(id)
      if (!t) {
        t = { ch1: 0, ch2: 0, chN: 0, same: 0 }
        tally.set(id, t)
      }
      const h = shrDbg.hits[i]
      if (h <= 1) t.ch1++
      else {
        if (h === 2) t.ch2++
        else t.chN++
        const f = shrDbg.first[i]
        // "same" is the accumulation proof: this site wrote the byte at least
        // twice and nothing else ever came back over it, so the byte is not a
        // live sprite under the current drawing position but a stale image that
        // the site's own erase should have reclaimed. ch1 alone cannot say that,
        // because the byte under the sprite right now also looks like ch1.
        if (f === id) t.same++
        else {
          const key = f + ":" + id
          pairTally.set(key, (pairTally.get(key) ?? 0) + 1)
        }
      }
    }
    const pcOf = new Map<number, number>()
    for (const [pc, w] of shrDbg.writers) pcOf.set(w.id, pc)
    const hex = (id: number) => {
      const pc = pcOf.get(id)
      return pc === undefined ? "?" : (pc >>> 16).toString(16) + ":" + (pc & 0xffff).toString(16)
    }
    pairs = Array.from(pairTally.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 32)
      .map(([key, n]) => {
        const [f, l] = key.split(":")
        return { a: hex(Number(f)), b: hex(Number(l)), n }
      })
    // Every site that owns a still-wrong byte, ranked by ghost weight rather than
    // total writes: the .slice(0, 12) on the summed sort covered only 112 of the
    // 394 single-write bytes, i.e. the actual ghost owners were in the tail. Code
    // windows ship for the top 40 only, because that is what has to be read.
    attrib = Array.from(shrDbg.writers.entries())
      .filter(([, w]) => tally.has(w.id))
      .map(([pc, w]) => {
        const t = tally.get(w.id)!
        return { id: w.id, pc: pc.toString(16), from: (pc - 96) & 0xffff, n: w.n, lo: w.lo.toString(16), hi: w.hi.toString(16), ch1: t.ch1, ch2: t.ch2, chN: t.chN, same: t.same, code: [] as number[] }
      })
      // Ghost weight, not write count: a site that owns never-erased bytes is the
      // suspect even when it writes far less than the field refresh does.
      .sort((a, b) => ((b.ch1 + b.same) * 2 + b.ch2) - ((a.ch1 + a.same) * 2 + a.ch2) || (b.ch1 + b.ch2 + b.chN) - (a.ch1 + a.ch2 + a.chN))
      .slice(0, 64)
    attrib.slice(0, 40).forEach((row) => {
      // The census PC is the address *after* the operand fetch (AGENTS.md §46), so
      // the bytes of the storing instruction sit before it. A window straddling it
      // is enough to find the instruction boundary and the loop around it offline,
      // and shipping it here saves a whole browser round trip.
      const pc = parseInt(row.pc, 16)
      const bank = (pc >>> 16) & 0xff
      for (let k = 0; k < 256; k++) row.code.push(memGet24((bank << 16) | ((pc - 96 + k) & 0xffff)))
    })
  }
  return {
    len: shr.length,
    scb,
    b64: btoa(bin),
    hitsB64: shrDbg.trace ? btoa(hits) : undefined,
    attrib,
    pairs,
  }
}

export const getShr = (): Uint8Array => {
  if (gsROM && gsROM.length > 0) {
    return extractShrFromAux(megaIIAux)
  }
  if (!vidhd.enabled || !vidhd.active) {
    return new Uint8Array()
  }
  return vidhd.extractShrBuffer(memory, RamWorksMemoryStart)
}
