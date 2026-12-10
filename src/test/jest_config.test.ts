describe("Jest quarantine selection", () => {
  const lifecycle = process.env.npm_lifecycle_event
  const ci = process.env.CI

  afterEach(() => {
    if (lifecycle === undefined) delete process.env.npm_lifecycle_event
    else process.env.npm_lifecycle_event = lifecycle
    if (ci === undefined) delete process.env.CI
    else process.env.CI = ci
    jest.resetModules()
  })

  test.each([
    ["test", undefined, true],
    ["test", "false", true],
    ["test:all", "true", false],
    [undefined, undefined, false],
    [undefined, "true", true],
    [undefined, "false", false],
  ])("lifecycle %s and CI %s select quarantine: %s", (event, ciValue, quarantined) => {
    if (event === undefined) delete process.env.npm_lifecycle_event
    else process.env.npm_lifecycle_event = event
    if (ciValue === undefined) delete process.env.CI
    else process.env.CI = ciValue

    jest.resetModules()
    const config: { testPathIgnorePatterns: string[] } = require("../../jest.config.cjs")
    const ignored = (path: string) => config.testPathIgnorePatterns.some(pattern => new RegExp(pattern).test(path))
    expect(ignored("/src/worker/gs_cycles.test.ts")).toBe(quarantined)
    expect(ignored("/src/common/prodos_hdv_4cade_export.test.ts")).toBe(quarantined)
    expect(ignored("/src/worker/devices/vera/vera.test.ts")).toBe(false)
  })
})
