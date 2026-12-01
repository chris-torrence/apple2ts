import fs from "node:fs"
import path from "node:path"
import { canDriveTakeImage, is2ImgWriteProtected, isThreePointFiveInchImage } from "../../../common/utility"
import { classifyImageKind, stripTwoImgHeader } from "../../../common/prodos_hdv"
import { getBlankDiskFilename } from "./blankdisk"

const diskDir = path.resolve(__dirname, "../../../../public/disks")
const readDisk = (name: string) => new Uint8Array(fs.readFileSync(path.join(diskDir, name)))

describe("getBlankDiskFilename", () => {
  it("gives the IIgs slot-5 bays a 3.5\" image", () => {
    expect(getBlankDiskFilename(4)).toBe("blank.2mg")
    expect(getBlankDiskFilename(5)).toBe("blank.2mg")
  })

  it("keeps the 5.25\" welcome disk for the slot-6 and slot-7 bays", () => {
    expect(getBlankDiskFilename(2)).toBe("blank.woz")
    expect(getBlankDiskFilename(3)).toBe("blank.woz")
    expect(getBlankDiskFilename(0)).toBe("blank.woz")
    expect(getBlankDiskFilename(1)).toBe("blank.woz")
  })
})

describe("blank disk images", () => {
  it("blank.2mg is an unlocked, bootable ProDOS 2.4.3 volume on 800 KB media", () => {
    const raw = readDisk("blank.2mg")
    const payload = stripTwoImgHeader(raw)
    expect(isThreePointFiveInchImage("blank.2mg", raw.length)).toBe(true)
    expect(is2ImgWriteProtected(raw)).toBe(false)
    expect(payload.length).toBe(1600 * 512)
    // A structurally valid ProDOS volume, not just zeroed blocks.
    expect(classifyImageKind("blank.2mg", payload)).toBe("prodos")
    // ProDOS 8 boot block 0 ($01 $38 ...) means the bay can start it.
    expect(payload[0]).toBe(0x01)
    expect(payload[1]).toBe(0x38)
    // The volume carries the same ProDOS 2.4.3 welcome-disk files as blank.woz.
    const text = Buffer.from(payload).toString("latin1")
    expect(text).toContain("PRODOS.2.4.3")
    for (const name of ["PRODOS", "BASIC.SYSTEM", "STARTUP", "COPY2PLUS", "NS.CLOCK.SYSTEM"]) {
      expect(text).toContain(name)
    }
  })

  it("only a slot-5 bay accepts blank.2mg, and only a slot-6 bay accepts blank.woz", () => {
    const raw = readDisk("blank.2mg")
    expect(canDriveTakeImage(4, "blank.2mg", raw.length, true)).toBe(true)
    expect(canDriveTakeImage(5, "blank.2mg", raw.length, true)).toBe(true)
    expect(canDriveTakeImage(2, "blank.2mg", raw.length, true)).toBe(false)

    // Handing the slot-5 bay a 5.25" WOZ is what made the insert jump to S6D1.
    const woz = readDisk("blank.woz")
    expect(canDriveTakeImage(4, "blank.woz", woz.length, true)).toBe(false)
    expect(canDriveTakeImage(2, "blank.woz", woz.length, true)).toBe(true)
  })
})
