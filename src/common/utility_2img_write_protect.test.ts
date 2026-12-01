import { is2ImgWriteProtected, set2ImgWriteProtected } from "./utility"

// A .2mg records "read only" in its 2IMG header flags word ($10 little-endian,
// bit 31). The Disk menu checkbox and the file have to agree, so the flag
// helpers are the one place that reads and writes that bit.
const twoImg = (flags = 0) => {
  const data = new Uint8Array(64 + 1024)
  data.set([0x32, 0x49, 0x4d, 0x47]) // "2IMG"
  data[0x13] = flags
  return data
}

describe("2IMG write-protect flag helpers", () => {
  test("reads bit 31 of the little-endian flags word", () => {
    expect(is2ImgWriteProtected(twoImg(0x00))).toBe(false)
    expect(is2ImgWriteProtected(twoImg(0x80))).toBe(true)
    // Bit 31 is the high byte's top bit; other flag bits are not the lock.
    expect(is2ImgWriteProtected(twoImg(0x7f))).toBe(false)
    expect(is2ImgWriteProtected(twoImg(0x40))).toBe(false)
  })

  test("ignores data that is not a 2IMG container", () => {
    expect(is2ImgWriteProtected(undefined)).toBe(false)
    expect(is2ImgWriteProtected(new Uint8Array(10))).toBe(false)
    const po = new Uint8Array(64)
    expect(is2ImgWriteProtected(po)).toBe(false)
    expect(set2ImgWriteProtected(po, true)).toBe(false)
    expect(po[0x13]).toBe(0)
  })

  test("sets and clears the lock while leaving other flags alone", () => {
    const data = twoImg(0x41)

    expect(set2ImgWriteProtected(data, true)).toBe(true)
    expect(data[0x13]).toBe(0xc1)
    expect(is2ImgWriteProtected(data)).toBe(true)

    // Already locked: nothing to do and nothing to persist.
    expect(set2ImgWriteProtected(data, true)).toBe(false)

    expect(set2ImgWriteProtected(data, false)).toBe(true)
    expect(data[0x13]).toBe(0x41)
    expect(is2ImgWriteProtected(data)).toBe(false)
  })
})
