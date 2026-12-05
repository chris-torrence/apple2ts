import { shrRowSourceIsMixed } from "./graphics"

// A classic machine with a VidHD card reports the same 200-entry per-row picture source
// as an Apple IIgs, but every entry is zero: the worker never latched a SHR refresh
// there. That is not "all 200 rows came from the IIe scanner" - the picture lives in the
// aux window and has to be shown untouched. Reading it the other way is what put the
// text page over Total Replay's //e box art (text-shaped stripes on a black screen).

test("a classic VidHD picture has no SHR rows and must not get text rows painted over it", () => {
  expect(shrRowSourceIsMixed(new Uint8Array(200))).toBe(false)
})

test("a pure SHR refresh has nothing to fill from the text page", () => {
  expect(shrRowSourceIsMixed(new Uint8Array(200).fill(1))).toBe(false)
})

test("a refresh that mixed SHR and Mega II rows needs the text page for the rest", () => {
  // The XMAS Demo drops SHR under its high-ASCII marquee: the picture rows stay SHR
  // and the marquee rows come from the text page, so this is the case the overlay is for.
  const rowMode = new Uint8Array(200).fill(1)
  for (let y = 192; y < 200; y++) rowMode[y] = 0
  expect(shrRowSourceIsMixed(rowMode)).toBe(true)

  rowMode.fill(0)
  rowMode[0] = 1
  expect(shrRowSourceIsMixed(rowMode)).toBe(true)
})

test("an unlatched or truncated row source is ignored", () => {
  expect(shrRowSourceIsMixed(undefined)).toBe(false)
  expect(shrRowSourceIsMixed(new Uint8Array())).toBe(false)
  expect(shrRowSourceIsMixed(new Uint8Array(199).fill(1))).toBe(false)
})
