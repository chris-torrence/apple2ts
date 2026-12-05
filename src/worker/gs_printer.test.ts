import {
  doBoot, doReset, doSetMachineName, doSetRunMode, resetCpuSpeedForTesting,
} from "./motherboard"
import { getTextPageAsString, iigsInterruptPending, memGet, memSet } from "./memory"
import { sendKeySequence } from "./devices/keyboard"
import { RUN_MODE } from "../common/utility"
import { setIsTesting } from "./worker2main"
import * as w2m from "./worker2main"

// The IIgs built-in printer port is SCC channel A ($C038-$C03B), not a slot
// card. Applesoft's PR#1 hands printing to the internal slot-1 firmware at
// $FF:C100, which polls the SCC receiver/transmitter status (RR0) through
// $C039 and pushes each byte through $C03B. The old stub reported "transmit
// buffer empty" and nothing else and dropped the data writes, so the firmware
// never left its output loop: the machine froze on the first PRINT.
//
// This is the minimal end-to-end check: type PR#1 + PRINT "HELLO" in Applesoft
// and require the exact byte stream the IIe path produces plus a live machine
// afterwards. ROM 03 carries the same printer firmware (its $FF:C100 stub
// reads RR0 through the same `LDA $BFFD,Y` table entry, Y = $3C -> $C039), so
// the hardware fix covers both ROMs; this test uses the default ROM 01, which
// is the only one that reaches Applesoft with no disk mounted.

const PRINT_STREAM = [
  0x8d, 0x8a, 0xdd, 0xd0, 0xd2, 0xc9, 0xce, 0xd4, 0xa0, 0xa2,
  0xc8, 0xc5, 0xcc, 0xcc, 0xcf, 0xa2, 0x8d, 0x8a,
  0xc8, 0xc5, 0xcc, 0xcc, 0xcf, 0x8d, 0x8a, 0x8d, 0x8a, 0xdd,
]

const pump = (frames: number) => {
  for (let f = 0; f < frames; f++) jest.advanceTimersByTime(17)
}

// sendKeySequence delivers keys from the run loop, so pump frames while waiting.
// Bounding the pump keeps a regression (the guest stops consuming keys) from
// turning into a 30 s jest timeout: typeText returns false instead.
const typeText = async (text: string, maxFrames = 900): Promise<boolean> => {
  let settled = false
  const done = sendKeySequence({ keys: text, timeoutMs: 30000 }).then(() => {
    settled = true
  })
  for (let f = 0; f < maxFrames && !settled; f++) {
    jest.advanceTimersByTime(17)
    await Promise.resolve()
  }
  if (!settled) return false
  await done
  return true
}

const runPrintTest = async () => {
  doSetMachineName("APPLE2GS")
  doBoot()
  doSetRunMode(RUN_MODE.RUNNING, false)
  pump(600)
  // No floppy media, so the reset takes the warm path straight to Applesoft.
  doReset()
  pump(500)
  expect(getTextPageAsString()).toContain("]")

  const tx: number[] = []
  const origTx = w2m.passTxCommData
  ;(w2m as any).passTxCommData = (data: Uint8Array) => {
    for (const b of data) tx.push(b)
  }
  try {
    expect(await typeText("PR#1\r")).toBe(true)
    pump(60)
    expect(await typeText("PRINT \"HELLO\"\r")).toBe(true)
    pump(150)
  } finally {
    ;(w2m as any).passTxCommData = origTx
  }

  // The firmware's own echo of the typed line, the CR/LF-separated text and the
  // trailing prompt, all with the high bit set the way the IIe printer path does.
  expect(tx).toEqual(PRINT_STREAM)

  // Still running and taking keyboard input: back to the screen and print there.
  expect(await typeText("PR#0\r")).toBe(true)
  expect(await typeText("PRINT 42\r")).toBe(true)
  pump(120)
  expect(getTextPageAsString()).toContain("42")
}

test("IIgs Applesoft PR#1 prints instead of freezing", async () => {
  jest.useFakeTimers()
  setIsTesting()
  try {
    await runPrintTest()
  } finally {
    doSetRunMode(RUN_MODE.PAUSED, false)
    resetCpuSpeedForTesting()
    jest.useRealTimers()
  }
}, 300000)

// The same printer port must also carry data *back* to the computer. GS/OS's
// ImageWriter II driver sends ESC '?' to ask which printer is attached and waits
// for the ID string before it prints; with no receive side the Print Manager
// job hung at "Printing in progress". A real ImageWriter answers while the query
// is still going out, so the SCC device itself queues the reply in the $C03B
// write (as GSport's virtual ImageWriter does when it decodes ESC '?'), and the
// driver then polls RR0 bit 0 (receive character available) through $C039 and
// reads $C03B for each byte. The reply ends with a CR because the driver reads
// it as a line (max 8 bytes); GS/OS 6's ImageWriter driver holds the bytes at
// $3E7E and scans them for "IW" + "10", then checks for 'C' (color ribbon) and
// 'F' (sheet feeder).
const IWII_ID_STRING = [0x00, 0x49, 0x57, 0x31, 0x30, 0x43, 0x46, 0x0d]

const sendPrinterQuery = () => {
  memSet(0xC03B, 0x1B) // ESC
  memSet(0xC03B, 0x3F) // '?' = "send me your ID string"
}

test("IIgs printer port returns the ImageWriter II ID string", () => {
  jest.useFakeTimers()
  setIsTesting()
  try {
    doSetMachineName("APPLE2GS")
    doBoot()
    doSetRunMode(RUN_MODE.RUNNING, false)
    pump(600)
    doReset()
    pump(500)

    // What GS/OS's ImageWriter driver sends when it opens the printer: ESC 'H'
    // (reset) followed by ESC '?' (identify).
    const selectRR0 = () => {
      // Writing the control register twice selects RR0 even if a previous
      // access left the register pointer on another register.
      memSet(0xC039, 0x00)
      memSet(0xC039, 0x00)
    }
    memSet(0xC03B, 0x1B)
    memSet(0xC03B, 0x48)
    selectRR0()
    expect(memGet(0xC039) & 0x01).toBe(0x00) // no reply for ESC 'H'
    sendPrinterQuery()

    for (const expected of IWII_ID_STRING) {
      selectRR0()
      expect(memGet(0xC039) & 0x01).toBe(0x01) // Rx character available
      expect(memGet(0xC03B)).toBe(expected)
    }
    selectRR0()
    expect(memGet(0xC039) & 0x01).toBe(0x00) // queue drained
    expect(memGet(0xC03B)).toBe(0x00)

    // The ImageWriter driver also waits for "all sent" (RR1 bit 0) after it
    // writes a command; without it the ESC '?' handshake never starts.
    memSet(0xC039, 0x00)
    memSet(0xC039, 0x01) // select RR1
    expect(memGet(0xC039) & 0x01).toBe(0x01)
  } finally {
    doSetRunMode(RUN_MODE.PAUSED, false)
    resetCpuSpeedForTesting()
    jest.useRealTimers()
  }
}, 120000)

// GS/OS's ImageWriter driver never polls the receive register: the reply is
// taken out of the FIFO by the ROM's serial-port IRQ handler, which selects RR3
// on $C039 to find the pending source and then reads $C03B. RR3 used to report
// nothing, so the identity reply queued but was never read and the print job sat
// at "Printing in progress". Model it the way gssquared's Z85C30 does: WR1 bits 3-4
// hold the Rx interrupt mode, WR9 bit 3 is the master enable, RR2 is the vector
// and RR3 carries channel A's pending bits in bits 3-5 (bit 5 = Rx, bit 4 = Tx).
test("IIgs printer port raises the SCC receive interrupt", () => {
  jest.useFakeTimers()
  setIsTesting()
  try {
    doSetMachineName("APPLE2GS")
    // Interrupt on all received characters (WR1 = $10) and master enable (WR9
    // bit 3), the mode GS/OS's printer driver uses.
    memSet(0xC039, 0x01)
    memSet(0xC039, 0x10)
    memSet(0xC039, 0x09)
    memSet(0xC039, 0x08)
    // The vector the firmware would return from RR2.
    memSet(0xC039, 0x02)
    memSet(0xC039, 0x05)

    sendPrinterQuery()

    // Data waiting + Rx interrupts enabled + master enable = the line the ROM
    // firmware answers.
    expect(iigsInterruptPending()).toBe(true)
    memSet(0xC039, 0x03) // select RR3
    expect(memGet(0xC039) & 0x20).toBe(0x20) // channel A receive pending
    memSet(0xC039, 0x02) // select RR2
    expect(memGet(0xC039)).toBe(0x05) // interrupt vector (WR2)

    // Reading the FIFO clears the pending bit, like the RR0 bit-0 condition.
    for (const expected of IWII_ID_STRING) expect(memGet(0xC03B)).toBe(expected)
    expect(iigsInterruptPending()).toBe(false)
    memSet(0xC039, 0x03)
    expect(memGet(0xC039) & 0x20).toBe(0x00)
  } finally {
    doSetRunMode(RUN_MODE.PAUSED, false)
    resetCpuSpeedForTesting()
    jest.useRealTimers()
  }
}, 120000)

// The ROM serial ISR is what moves GS/OS's queued output bytes into $C03B; it is
// entered on the SCC *transmit* interrupt, not from the print driver's own code.
// RR3's channel A Tx pending bit (bit 4) latches when the transmitter empties
// while WR1 bit 1 enables Tx interrupts, survives RR3 reads, and drops only when
// software writes the next byte or issues WR0 command 5 ("reset Tx int
// pending"). Without the latch no byte ever reaches the printer port at all,
// which is exactly the observed "Printing in progress" hang: port reads but no
// writes. Bit layout follows the Z85C30 register map used by gssquared
// (Docs/SCC8530_Serial.md).
test("IIgs printer port raises the SCC transmit interrupt", () => {
  jest.useFakeTimers()
  setIsTesting()
  try {
    doSetMachineName("APPLE2GS")
    // Tx interrupt enable (WR1 bit 1) and master enable (WR9 bit 3).
    memSet(0xC039, 0x01)
    memSet(0xC039, 0x02)
    memSet(0xC039, 0x09)
    memSet(0xC039, 0x08)

    // A transmit completes instantly here, so writing a byte latches the
    // condition the Z85C30 reports in RR3 bit 4.
    memSet(0xC03B, 0x48)
    memSet(0xC039, 0x03) // select RR3
    expect(memGet(0xC039) & 0x10).toBe(0x10) // channel A transmit pending
    expect(iigsInterruptPending()).toBe(true)

    // Reading RR3 does not acknowledge it.
    memSet(0xC039, 0x03)
    expect(memGet(0xC039) & 0x10).toBe(0x10)

    // WR0 command 2 (reset ext/status ints) must leave the Tx bit alone...
    memSet(0xC039, 0x10)
    memSet(0xC039, 0x03)
    expect(memGet(0xC039) & 0x10).toBe(0x10)

    // ...WR0 command 5 is the ack the ISR issues before dequeuing the next byte.
    memSet(0xC039, 0x28)
    memSet(0xC039, 0x03)
    expect(memGet(0xC039) & 0x10).toBe(0x00)
    expect(iigsInterruptPending()).toBe(false)

    // The next queued byte latches it again, so the ISR keeps draining.
    memSet(0xC03B, 0x49)
    memSet(0xC039, 0x03)
    expect(memGet(0xC039) & 0x10).toBe(0x10)
  } finally {
    doSetRunMode(RUN_MODE.PAUSED, false)
    resetCpuSpeedForTesting()
    jest.useRealTimers()
  }
}, 120000)

// DeluxePaint II's print driver leaves receive interrupts off (its failing job
// logged WR1A = 0x00 while RR3A read $20 on every poll) and picks the identity
// reply up from RR0. RR3 used to take its channel A Rx IP bit from the raw FIFO
// length, so the queued reply held bit 5 asserted forever - and the ROM serial
// firmware's ISR loops on RR3 until it reads zero, so the machine wedged inside
// FF:B7xx, never returned to the app and the job stuck at "Printing in
// progress". Zilog's rule for IP bits (gssquared Docs/SCC8530_Serial.md): "if
// the IE bit is not set by enabling interrupts, then the IP for that source is
// never set." The reply must still be fetchable: the Z85C30 mirrors the receive
// FIFO in RR8, read through the channel's control port, which is the form the
// firmware's receive path uses.
test("IIgs SCC keeps Rx IP off while Rx interrupts are disabled, and RR8 delivers the reply", () => {
  jest.useFakeTimers()
  setIsTesting()
  try {
    doSetMachineName("APPLE2GS")
    doBoot()
    doSetRunMode(RUN_MODE.RUNNING, false)
    pump(600)
    doReset()
    pump(500)

    // DP II's driver state: no interrupts enabled on channel A (WR1 = $00),
    // master interrupt enable on (WR9 bit 3).
    memSet(0xC039, 0x01)
    memSet(0xC039, 0x00)
    memSet(0xC039, 0x09)
    memSet(0xC039, 0x08)
    sendPrinterQuery()

    // The reply is queued and visible in RR0...
    memSet(0xC039, 0x00)
    memSet(0xC039, 0x00)
    expect(memGet(0xC039) & 0x01).toBe(0x01) // Rx character available
    // ...but it is not an interrupt source, so RR3 and the IRQ line stay clear.
    memSet(0xC039, 0x03)
    expect(memGet(0xC039) & 0x20).toBe(0x00) // no channel A receive pending
    expect(iigsInterruptPending()).toBe(false)
    // The ISR polls RR3 to decide whether to loop, so it must read zero.
    memSet(0xC039, 0x03)
    expect(memGet(0xC039)).toBe(0x00)

    // RR8 (control port, WR0 "point high" command 1) hands the bytes over.
    for (const expected of IWII_ID_STRING) {
      memSet(0xC039, 0x08)
      expect(memGet(0xC039)).toBe(expected)
    }
    memSet(0xC039, 0x00)
    memSet(0xC039, 0x00)
    expect(memGet(0xC039) & 0x01).toBe(0x00) // RR8 reads drained the FIFO
  } finally {
    doSetRunMode(RUN_MODE.PAUSED, false)
    resetCpuSpeedForTesting()
    jest.useRealTimers()
  }
}, 120000)

// GS/OS's own print stack does not go through the IIe slot-1 firmware at all.
// Its driver hands the ROM serial firmware a byte with the data bank in E1 and
// the firmware writes that byte on SCC *channel B*: FF:4AB2 reads RR0 through
// FF:C17A (`LDA $BFFD,Y`, slot-table entry Y = $3B -> $C038) and then stores the
// byte to $C03A. The wait loop at FF:4A4E/FF:4A52 only leaves when RR0 reports
// CTS (bit 5 set makes `BIT #$20` see hw ^ $2C as clear and the routine ends with
// carry set), so a channel-B stub that returned only "Tx buffer empty" held the
// whole machine in that loop and the app stayed at "Printing in progress" - the
// reported ROM 01/ROM 03 hang. Channel B now reports the same handshake lines as
// the printer port on channel A, and its data port both reaches the printer sink
// and answers the ImageWriter identity query, because that is where GS/OS's
// driver listens for the reply.
test("IIgs SCC channel B is a ready printer path for the GS/OS print stack", () => {
  jest.useFakeTimers()
  setIsTesting()
  try {
    doSetMachineName("APPLE2GS")
    doBoot()
    doSetRunMode(RUN_MODE.RUNNING, false)
    pump(600)
    doReset()
    pump(500)

    // RR0 as the ROM output loop reads it: Tx buffer empty | DCD | CTS. Without
    // CTS the loop at FF:4A52 never terminates.
    const selectRR0B = () => {
      memSet(0xC038, 0x00)
      memSet(0xC038, 0x00)
    }
    selectRR0B()
    const rr0B = memGet(0xC038)
    expect(rr0B & 0x04).toBe(0x04) // Tx buffer empty
    expect(rr0B & 0x08).toBe(0x08) // DCD
    expect(rr0B & 0x20).toBe(0x20) // CTS - what the wait loop needs
    expect(rr0B & 0x01).toBe(0x00) // no receive data yet

    // RR1 "all sent" for a driver that waits for the command to leave.
    memSet(0xC038, 0x00)
    memSet(0xC038, 0x01)
    expect(memGet(0xC038) & 0x01).toBe(0x01)

    // Data written through the channel B data port reaches the printer, and the
    // ESC '?' query is answered on channel B, not on channel A.
    const tx: number[] = []
    const origTx = w2m.passTxCommData
    ;(w2m as any).passTxCommData = (data: Uint8Array) => {
      for (const b of data) tx.push(b)
    }
    try {
      memSet(0xC03A, 0x1B)
      memSet(0xC03A, 0x48)
      memSet(0xC03A, 0x1B)
      memSet(0xC03A, 0x3F)
    } finally {
      ;(w2m as any).passTxCommData = origTx
    }
    expect(tx).toEqual([0x1B, 0x48, 0x1B, 0x3F])

    for (const expected of IWII_ID_STRING) {
      selectRR0B()
      expect(memGet(0xC038) & 0x01).toBe(0x01) // Rx character available
      expect(memGet(0xC03A)).toBe(expected)
    }
    selectRR0B()
    expect(memGet(0xC038) & 0x01).toBe(0x00) // queue drained
  } finally {
    doSetRunMode(RUN_MODE.PAUSED, false)
    resetCpuSpeedForTesting()
    jest.useRealTimers()
  }
}, 120000)
