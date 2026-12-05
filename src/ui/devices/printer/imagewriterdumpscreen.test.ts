import { imageWriterDumpGeometry } from "./dumpgeometry"

describe("ImageWriter screen dump geometry", () => {
  test("legacy 560x384 screen is scaled to the full 1152-dot page width", () => {
    // 384 * 1152 / 560 = 790.3 dots tall, rounded up to 50 blocks of 16 dots.
    expect(imageWriterDumpGeometry(560, 384)).toEqual({ columns: 1152, rows: 50, height: 800 })
  })

  test("640x400 Apple IIgs Super Hi-Res keeps its aspect on the full page width", () => {
    // 400 * 1152 / 640 = 720 dots tall = 45 blocks of 16 dots.
    expect(imageWriterDumpGeometry(640, 400)).toEqual({ columns: 1152, rows: 45, height: 720 })
  })

  test("never produces zero rows", () => {
    expect(imageWriterDumpGeometry(640, 1).rows).toBe(1)
  })
})
