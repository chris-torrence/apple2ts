import { receiveCommData } from "../serial/serialhub"
import { getScreenSize } from "../../graphics"
import { imageWriterDumpGeometry } from "./dumpgeometry"


const esc = (...cmds: (string | number)[]): Uint8Array => {
  const result: number[] = []
  for (const cmd of cmds) {
    if (typeof cmd === "string") {
      result.push(27, ...cmd.split("").map(c => c.charCodeAt(0)))
    } else {
      result.push(cmd)
    }
  }
  return new Uint8Array(result)
}

type COLOR =
{
  name: string
  color: string
  rgb: [number, number, number]
  pen1: number
  pen2: number
}

// const loresHex: string[] = [
//   "#000000", //black -> Black
//   "#DD0033", //red -> Orange+Purple
//   "#000099", //dk blue -> Black+Purple
//   "#DD22DD", //purple -> Magenta
//   "#007722", //dk green -> Green
//   "#555555", //gray -> Green+Purple
//   "#2222FF", //med blue -> Cyan+Purple
//   "#66AAFF", //lt blue -> Magenta+Cyan
//   "#885500", //brown -> Black+Orange
//   "#FF6600", //orange -> Orange
//   "#AAAAAA", //grey -> Yellow+Purple
//   "#FF9988", //pink -> Yellow+Magenta
//   "#11DD00", //lt green -> Green
//   "#FFFF00", //yellow -> Yellow
//   "#4AFDC5", //aqua -> Yellow+Cyan
//   "#FFFFFF"] //white -> Yellow+Magenta

const combinePens: Array<COLOR> = [
  {name: "White", color: "#FFFFFF", rgb: [255, 255, 255], pen1: -1, pen2: -1},
  {name: "Black", color: "#000000", rgb: [0, 0, 0], pen1: 0, pen2: 0},
  {name: "Yellow", color: "#FFFF00", rgb: [255, 255, 0], pen1: 1, pen2: -1},
  {name: "Red", color: "#DD0033", rgb: [221, 0, 51], pen1: 2, pen2: 2},
  {name: "Blue", color: "#0000CC", rgb: [0, 0, 204], pen1: 3, pen2: 3},
  {name: "Orange", color: "#FF6600", rgb: [255, 102, 0], pen1: 4, pen2: -1},
  {name: "Green", color: "#009900", rgb: [0, 153, 0], pen1: 5, pen2: -1},
  {name: "Purple", color: "#990099", rgb: [153, 0, 153], pen1: 6, pen2: -1},
  {name: "Gray", color: "#555555", rgb: [85, 85, 85], pen1: 0, pen2: -1},
  {name: "Dark Blue", color: "#000099", rgb: [0, 0, 153], pen1: 0, pen2: 3},
  {name: "Pink", color: "#FF9988", rgb: [255, 153, 136], pen1: 2, pen2: -1},
  {name: "Gray2", color: "#AAAAAA", rgb: [170, 170, 170], pen1: 0, pen2: -1},
  {name: "Light Blue", color: "#66AAFF", rgb: [102, 170, 255], pen1: 3, pen2: -1},
  {name: "Brown", color: "#773e00", rgb: [119, 62, 0], pen1: 0, pen2: 4},
  {name: "Aqua", color: "#4AFDC5", rgb: [74, 253, 197], pen1: 3, pen2: 5},
  {name: "Dark Green", color: "#007722", rgb: [0, 119, 34], pen1: 5, pen2: 5},
]
const findClosestColorIndex = (r: number, g: number, b: number, inverse = false): number => {
  let index = 0
    const brightness = (r + g + b) / 3
  // Find the closet matching color index for the pixel
  if (brightness > 240) {
    index = inverse ? 1 : 0
  } else if (brightness < 15) {
    index = inverse ? 0 : 1
  } else {
    // We need to find the closest color in the colors array
    // using simple Euclidean distance in RGB space
    let minDistance = 10000
    for (let i = 0; i < combinePens.length; i++) {
      const [cr, cg, cb] = combinePens[i].rgb
      const distance = Math.sqrt((r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2)
      if (distance < minDistance) {
        minDistance = distance
        index = i
      }
    }
  }
  return index
}

export const imagewriterDumpScreen = async (inverse = false) => {
  // Take the Apple II screen canvas and send it to the serial printer
  const canvas = document.getElementById("hiddenCanvas") as HTMLCanvasElement
  const [sourceWidth, sourceHeight] = getScreenSize()
  const { columns, rows, height } = imageWriterDumpGeometry(sourceWidth, sourceHeight)
  // Scale the active screen geometry into the printer's 1152-dot row width.
  const scaledCanvas = document.createElement("canvas")
  scaledCanvas.width = columns
  scaledCanvas.height = height
  const context = scaledCanvas.getContext("2d", { alpha: false })
  if (!context) return
  context.drawImage(canvas, 0, 0, sourceWidth, sourceHeight, 0, 0, columns, height)
  const imageData = context.getImageData(0, 0, columns, height)
  const pixels = imageData.data as Uint8ClampedArray

  // Map every pixel to the closest pen combination once; the per-colour loops
  // below then only compare pen numbers.
  const colorIndices = new Uint8Array(columns * height)
  for (let i = 0; i < columns * height; i++) {
    colorIndices[i] = findClosestColorIndex(pixels[i * 4], pixels[i * 4 + 1], pixels[i * 4 + 2], inverse)
  }

  // Dumping the screen to the printer:
  // <ESC>+p  to switch to 144 dpi (1152 dot columns for the full page width)
  // <ESC>+>  to switch to unidirectional mode
  // Each 16-dot block is printed in two passes one 1/144 inch apart, with the
  // second pass filling the dot rows the first pass leaves out, so the page gets
  // 144 dpi vertically as well.  Every colour pass starts with a carriage return
  // because graphics data leaves the print head where it stopped.
  const controlSetup = esc(13, "n", "p", ">")
  receiveCommData(controlSetup)
  const nDotsPerColor: Array<number> = new Array(combinePens.length).fill(0)

  for (let block = 0; block < rows; block++) {
    for (let vpass = 0; vpass < 2; vpass++) {
      for (let pass = 0; pass < 2; pass++) {
        for (let color = 0; color < 7; color++) {
          const rowData = new Array(columns).fill(0)
          let hasColor = false
          // Dot row vpass + 2 * bit of this block; the two passes interleave.
          for (let bit = 0; bit < 8; bit++) {
            const rowBase = (block * 16 + vpass + bit * 2) * columns
            for (let col = 0; col < columns; col++) {
              const index = colorIndices[rowBase + col]
              const pen = pass ? combinePens[index].pen2 : combinePens[index].pen1
              if (pen === color) {
                hasColor = true
                nDotsPerColor[index]++
                rowData[col] |=  (1 << bit)
              }
            }
          }
          if (!hasColor) continue
          // Send the control code and row data to the printer.
          // A carriage return first, because every pass starts at the left
          // margin: graphics data leaves the print head where it stopped (the
          // printer does not return the carriage by itself).
          // Send <ESC>+g144 to set the graphics mode for 144 * 8 = 1152 dots
          const controlCode = esc(13, `K${String.fromCharCode(color + 48)}`, "g144")
          const rowBytes = new Uint8Array(rowData)
          const dataToSend = new Uint8Array(controlCode.length + rowBytes.length)
          dataToSend.set(controlCode, 0)
          dataToSend.set(rowBytes, controlCode.length)
          receiveCommData(dataToSend)
        }
      }
      // First pass to second pass: one dot pitch (1/144 inch).  After the
      // second pass: 15/144 inch, so the next block starts 16 dots down.
      receiveCommData(esc(vpass === 0 ? "T01" : "T15"))
      // <Ctrl>+J to advance the paper
      receiveCommData(new Uint8Array([10]))
    }
  }
  // Print to console the number of dots printed for each color
  for (let i = 0; i < combinePens.length; i++) {
    console.log(`Dots printed for ${combinePens[i].name}: ${nDotsPerColor[i]}`)
  }
  // Send the control codes to reset the printer to default settings
  // <ESC>+n to switch back to Extended pitch (72 dpi)
  // <ESC>+E to switch back to default Elite pitch (96 dpi)
  // <ESC>+A to set the line spacing to default 24/144 inch
  // <ESC>+K0 to reset to black color
  // <ESC>+< to switch back to bidirectional mode
  const controlFinish = esc("n", "E", "A", "K0", "<")
  receiveCommData(controlFinish)
}
