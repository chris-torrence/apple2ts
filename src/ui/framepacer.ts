const frameInterval = 1000 / 60
const timestampTolerance = 0.5

export class FramePacer {
  private nextFrameTime: number | null = null

  shouldRender(timestamp: number): boolean {
    if (this.nextFrameTime === null || timestamp - this.nextFrameTime > frameInterval) {
      this.nextFrameTime = timestamp + frameInterval
      return true
    }
    if (timestamp + timestampTolerance < this.nextFrameTime) return false

    // Keep the deadline's fractional remainder so 75/144 Hz displays don't
    // drift toward a lower rate. A long pause instead starts a fresh schedule.
    this.nextFrameTime += frameInterval
    return true
  }
}
