import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import PrinterDialog from "./printerdialog"
import type { Printer } from "./iwii"

// jsdom has no canvas backend; the dialog and the copy preview only need
// drawImage to exist, and the preview must not log "destinationCtx is NULL!"
// for every animation frame while the zoom tests run.
const originalGetContext = HTMLCanvasElement.prototype.getContext

// The dialog only reads pages, the live driver canvas and a handful of
// predicate/action methods off the shared driver, so a plain stub is enough to
// exercise the preview. `as unknown as Printer` keeps it terse.
const makePrinter = (pages: string[]): Printer => ({
  getPages: () => pages,
  getCanvas: () => undefined,
  hasData: () => pages.length > 0,
  hasRenderedData: () => true,
  reprint: () => {},
  reset: () => {},
  print: () => {},
  formfeed: () => {},
} as unknown as Printer)

describe("PrinterDialog preview zoom", () => {
  let container: HTMLDivElement
  let root: Root

  beforeAll(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    HTMLCanvasElement.prototype.getContext = function () {
      return { drawImage: () => {} } as unknown as CanvasRenderingContext2D
    } as unknown as typeof HTMLCanvasElement.prototype.getContext
  })

  afterAll(() => {
    HTMLCanvasElement.prototype.getContext = originalGetContext
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT
  })

  beforeEach(() => {
    container = document.createElement("div")
    document.body.appendChild(container)
    act(() => {
      root = createRoot(container)
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  const renderDialog = (pages: string[]) => {
    act(() => {
      root.render(<PrinterDialog open onClose={() => {}} canvas={document.createElement("canvas")}
        printer={makePrinter(pages)} />)
    })
  }

  const click = (element: Element) => {
    act(() => {
      element.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })
  }

  // Both preview surfaces share one zoom state: the printed pages and the live
  // screen copy are rendered on the same paper strip, and whichever one the
  // user clicks has to magnify. The copy used to be unclickable, which read as
  // "clicking the preview does nothing".
  const expectTogglesZoom = (element: Element | null) => {
    expect(element).not.toBeNull()
    const target = element as HTMLElement
    const widthAtRest = target.style.width
    expect(widthAtRest).not.toBe("")
    expect(target.style.cursor).toBe("zoom-in")

    click(target)
    expect(parseFloat(target.style.width)).toBeCloseTo(parseFloat(widthAtRest) * 2.5, 1)
    expect(target.style.cursor).toBe("zoom-out")

    click(target)
    expect(target.style.width).toBe(widthAtRest)
    expect(target.style.cursor).toBe("zoom-in")
  }

  it("clicking a printed page image toggles it between 1x and 2.5x", () => {
    renderDialog(["data:image/png;base64,AAAA"])
    expectTogglesZoom(container.querySelector("img.printer-canvas"))
  })

  it("clicking the live screen copy toggles it between 1x and 2.5x", () => {
    renderDialog([])
    expectTogglesZoom(container.querySelector("canvas.printer-canvas"))
  })

  it("zooms every page and the screen copy together", () => {
    renderDialog(["data:image/png;base64,AAAA", "data:image/png;base64,BBBB"])
    const pages = container.querySelectorAll("img.printer-canvas")
    const copy = container.querySelector("canvas.printer-canvas")
    expect(pages).toHaveLength(2)

    click(pages[0])
    expect(parseFloat((pages[0] as HTMLElement).style.width)).toBeCloseTo(489.6 * 2.5, 1)
    expect(parseFloat((pages[1] as HTMLElement).style.width)).toBeCloseTo(489.6 * 2.5, 1)
    expect(parseFloat((copy as HTMLElement).style.width)).toBeCloseTo(1224, 1)

    click(copy as Element)
    expect(parseFloat((pages[0] as HTMLElement).style.width)).toBeCloseTo(489.6, 1)
    expect(parseFloat((copy as HTMLElement).style.width)).toBeCloseTo(1224 / 2.5, 1)
  })
})
