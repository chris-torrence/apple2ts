import { getDriveStateByIndex } from "./drivestate"
import { iwmGetSense35, iwmStepHead } from "./diskdata"
import { doSetMachineName } from "../motherboard"
import { setIsTesting } from "../worker2main"

// The built-in IIgs slot-5 drive is a 3.5" mechanism whether or not a disk is in
// it. ZZ Copy launched from a slot-7 hard drive polls selector 1 (disk in place)
// before it offers "Insert source"; if the empty bay falls back to the 5.25"
// status path, that selector has no disk-in-place meaning and the program goes
// straight to "Reading..." against an empty drive. The drive identity therefore
// cannot depend on media having been mounted at least once.
//
// The second bay (index 5) is the external drive connector: it is only a 3.5"
// mechanism while it holds media (decodeDisk sets is35). Claiming it up front
// reports two Sony drives to GS/OS; on ROM 03 GS/OS 6.0.1 then grew its boot
// allocation by one device, parked a relocation record on a bank boundary, and
// the Finder failed to start with $110A (AGENTS.md section 11.9). A real IIgs
// without an external drive does not answer for drive 2 either.
test("the built-in IIgs slot-5 drive uses the 3.5-inch status path", () => {
  setIsTesting()
  doSetMachineName("APPLE2GS")

  const ds = getDriveStateByIndex(4)
  expect(ds.is35).toBe(true)
  expect(ds.diskInPlace).toBe(false)
  // The external connector is not a mechanism until media arrives.
  const external = getDriveStateByIndex(5)
  expect(external.is35).toBe(false)

  // Selector 0x1 (CA0/CA1/CA2=0, SEL=1) is disk-in-place: 1 = no disk.
  // The CA lines are the four IWM head lines; LSTRB is low while selecting.
  iwmStepHead(4, 6, true)
  iwmStepHead(4, 0, true)
  iwmStepHead(4, 2, true)
  iwmStepHead(4, 4, true)
  expect(iwmGetSense35(4, 1)).toBe(1)
})
