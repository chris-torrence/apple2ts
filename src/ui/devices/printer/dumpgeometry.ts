// The ImageWriter II prints graphics one vertical dot column at a time, and the
// horizontal density is selected with a character pitch command.  "ESC p" gives
// 144 dots per inch, which allows 1152 dots on one line (a full eight inch
// printable width).  Vertically a graphics byte is always eight wires spaced
// 1/72 inch apart, so 144 dpi vertical detail comes from printing each 16-dot
// block twice with a 1/144 inch line feed in between: the two passes interleave
// and together fill every other dot row of the block.
export const DUMP_COLUMNS = 1152
export const DUMP_BLOCK_ROWS = 16

export interface DumpGeometry {
  columns: number
  rows: number
  height: number
}

// Scale the active screen geometry to the printer's 1152-dot row width and round
// the height up to whole 16-dot blocks, so an SHR picture is printed at the full
// page width instead of being squeezed into 560 dots.
export const imageWriterDumpGeometry = (sourceWidth: number, sourceHeight: number): DumpGeometry => {
  const rows = Math.max(1, Math.ceil((sourceHeight * DUMP_COLUMNS / sourceWidth) / DUMP_BLOCK_ROWS))
  return { columns: DUMP_COLUMNS, rows, height: rows * DUMP_BLOCK_ROWS }
}
