import { FramePacer } from "./framepacer"

describe("FramePacer", () => {
  test.each([30, 50, 59.94, 60, 75, 90, 119.88, 120, 144, 240])(
    "targets 60 FPS on a %s Hz display without skipping slower callbacks",
    (refreshRate) => {
      const pacer = new FramePacer()
      const frames: number[] = []
      const callbacks = Math.round(refreshRate * 30)
      for (let i = 0; i <= callbacks; i++) {
        const timestamp = i * 1000 / refreshRate
        if (pacer.shouldRender(timestamp)) frames.push(timestamp)
      }

      if (refreshRate <= 60) {
        expect(frames).toHaveLength(callbacks + 1)
      } else {
        const fps = (frames.length - 1) * 1000 / (frames[frames.length - 1] - frames[0])
        expect(fps).toBeGreaterThan(59.8)
        expect(fps).toBeLessThan(60.2)
      }
    },
  )

  test("recovers immediately after a long pause without a catch-up burst", () => {
    const pacer = new FramePacer()
    expect(pacer.shouldRender(0)).toBe(true)
    expect(pacer.shouldRender(8)).toBe(false)
    expect(pacer.shouldRender(5000)).toBe(true)
    expect(pacer.shouldRender(5008)).toBe(false)
    expect(pacer.shouldRender(5016.67)).toBe(true)
  })

  test("tolerates small timestamp variations on a 60 Hz display", () => {
    const pacer = new FramePacer()
    for (let i = 0; i < 600; i++) {
      const timestamp = i * 1000 / 60 + (i % 2 ? -0.2 : 0.2)
      expect(pacer.shouldRender(timestamp)).toBe(true)
    }
  })
})
