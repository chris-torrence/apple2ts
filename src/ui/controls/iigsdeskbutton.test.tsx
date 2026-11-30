import { act } from "react"
import { createRoot } from "react-dom/client"
import IigsDeskButton from "./iigsdeskbutton"
import { i18n } from "../../i18n"

const mockState = { machineName: "APPLE2GS", passIigsDeskPanel: jest.fn() }

jest.mock("../main2worker", () => ({
  handleGetMachineName: () => mockState.machineName,
  passIigsDeskPanel: () => mockState.passIigsDeskPanel(),
}))

// @ts-expect-error set act environment flag for React 18+
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const render = (machineName: string) => {
  mockState.machineName = machineName
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  act(() => root.render(<IigsDeskButton />))
  return { container, root }
}

const button = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>("#tour-iigs-desk-button")

beforeEach(() => {
  mockState.passIigsDeskPanel.mockClear()
  i18n.setLanguage("en")
})

test("the IIgs offers a one-click ROM Desk Accessories button", () => {
  const { container, root } = render("APPLE2GS")
  try {
    const element = button(container)
    expect(element).not.toBeNull()
    expect(element!.getAttribute("aria-label")).toBe("Desk Accessories (Ctrl + Open Apple + Esc)")
    expect(element!.title).toBe("Desk Accessories (Ctrl + Open Apple + Esc)")
    expect(element!.querySelector("svg")).not.toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})

test("clicking the button asks the worker for the ADB desk-manager sequence", () => {
  const { container, root } = render("APPLE2GS")
  try {
    act(() => button(container)!.click())
    expect(mockState.passIigsDeskPanel).toHaveBeenCalledTimes(1)
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})

test.each(["APPLE2P", "APPLE2EU", "APPLE2EE"])(
  "a classic machine (%s) has no ADB keyboard and therefore no desk button",
  (machineName: string) => {
    const { container, root } = render(machineName)
    try {
      expect(button(container)).toBeNull()
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })
