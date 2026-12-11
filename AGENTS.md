# Repository guidance

## VERA audio timing

- At normal speed, the CPU scheduler advances 17,030 cycles per 16.6881 ms. Keep the CPU-cycle-to-time conversion used for VERA PCM FIFO status in `src/worker/devices/vera/video.ts` consistent with that rate, rather than assuming exactly 1 MHz. The AudioWorklet renders against the audio device clock independently of the worker's FIFO model.
- A mismatch can make the worker report that the FIFO is draining faster than the AudioWorklet consumes it. During continuous Freegemas PCM music, the output FIFO can fill and discard samples; a user reported intermittent pops after about 20 seconds and confirmed they disappeared after the clock correction. This is a user listening report, not a measurement of FIFO overflow.
- Run `npx jest src/worker/devices/vera/vera.test.ts --runInBand` and `npm run test:vera-audio-clock` after changing VERA audio timing. For a manual regression, run at normal speed, boot a local Freegemas VERA HDV, and listen through at least 30 seconds of gameplay music with and without sound effects. Automated tests do not replace browser listening tests.

## IIgs 3200-colour (DreamGrafix) work in progress

Status as of 2026-12-11. Everything described below is committed to branch `fix/gs-dg3200` (code HEAD `40900735`, plus the documentation commit on top; both pushed to `origin/fix/gs-dg3200`). The working tree is clean. Only the new issue-4 investigation in this file is new, and it made no code change.

### TL;DR for a fresh agent

- Already fixed and committed: 3200-colour Super Hi-Res display at 2.8 MHz, and picviewer at every speed. These are the known-good behaviour; do not regress them.
- Committed and user-accepted: the `iwii.ts` printer-decoder fix (a mono print of a 3200-colour picture prints the picture instead of garbage).
- Committed (commits `17f2c5c6`, `40900735`) and live-verified: the DreamGrafix **editor** palette fix above 2.8 MHz (see "The fix that is now in the tree"). 2.8/7.1/14.3 canvases are pixel-identical (max channel-summed difference 0 over the whole screen) and the sealed 7.1/14.3 palette differs from the 2.8 one only on chrome row 12, whose entries that row's pixels never select.
- Open: colour printing from DreamGrafix prints wrong and then hangs DreamGrafix (issue 3, untouched).
- Open: at 14.3 MHz, pressing a key while a game's demo is still loading can leave the guest in a black-screen 1 MHz loop (issue 4). Root-caused on 2026-12-11 to a guest DP value; **no code change made**, and the user decided on 2026-12-11 to think about the fix before any implementation. Do not implement an automatic downclock without the user's go-ahead.
- Do not design display changes from guesses. A previous speculative fix passed its unit tests and still broke picviewer at 7.1 MHz in live use; it was reverted the same day. Every change here must have measurements behind it, 2.8 MHz must stay byte-identical, and picviewer must not regress.

### State

- Branch `fix/gs-dg3200`: the last code commit is `40900735`; the commit you are reading this in is a docs-only commit on top of it. All pushed to `origin/fix/gs-dg3200`. `a2c4d8bf` is the merge of upstream `889e54b9` "Limit GUI refresh to 60 fps; speed up warp speed; ..." into `b0747e1b`.
- Upstream merge changed the warp speed to `40 * CYCLES` = 681 200 cycles/refresh (was 408 720) and added `src/ui/framepacer.ts` (60 fps cap) plus `src/ui/canvas.tsx` render gating, `src/ui/framepacer.test.ts` and `src/test/jest_config.test.ts`. `src/worker/gs_speed.test.ts` expectations were updated to 681 200.
- Committed: the per-line SHR palette pipeline (`src/worker/memory.ts`: beam-time latch `shrBeamLinePal`, per-(row, slot) store cache `shrRowSlotPal`/mask, seal in `beginShrFrame`) and its consumer in `src/ui/graphics.ts` (`processSuperHiRes`).
- Committed in `17f2c5c6` (band geometry, beam-relative attribution, seal fold + tests), `40900735` (start the band window on the first fully-covered row) and `d7e22810` (mono print of 3200-colour screens); the working tree is clean - nothing is left uncommitted.
- The temporary DG engine probe that produced the pacing numbers was a `.test.ts` in `src/worker/` and has been deleted from the tree; a copy lives outside the repo at `%TEMP%\dg3200\probe\dg_engine_probe.test.ts` (copy back into `src/worker/` and run it as a test, then delete again).

### The fix that is now in the tree (`src/worker/memory.ts`)

Goal: at clocks above 2.8 MHz the per-line palette should be the one DreamGrafix *intended* for each picture row, not whatever the shared 16-slot table happened to hold when the beam passed.

1. **Band geometry from the SCB** (`buildShrBands`, `shrRowBand`, `shrBandSlotRow`, `shrBandCount`, `shrBandsReady`). Read the 200 scan-line control bytes from aux `$9D00+row`; bit 7 marks a 640-mode line and never joins a band. A band is a run of rows whose low nibble walks one step per line in the same direction (DreamGrafix steps `slot-1`, wrapping 0 -> 15), so 16 rows cover all sixteen slots once; each band maps `slot -> row`. The walk also names the *truncated* last band: DreamGrafix's bottom chrome rows break the walk after the picture's last six rows, and those six rows still name every slot they use (rows 158-163 for slots 14..9). Rows that are not in a band keep the beam latch. **Do not "rotate" the window start**: any 16-row window of a cyclic staircase is also a permutation, so a speculative one-row shift (start 13 -> 14, justified as "the picture's bands start on row 14") also passes unit tests but is wrong - the live 2.8 MHz latch proved that the window must start on the *first* row that covers all sixteen slots (row 13 on the editor screen) and that the band-closing row carries the **next** block's slot-15 table (measured: blocks land on rows 12, 28, 44, ..., 156, and row 29 latches block 1's slot 15, row 45 block 2's, ...). The shift painted one bright line per band boundary above 2.8 MHz; it was removed on 2026-12-10 and the case is pinned by "the editor's band-closing row keeps the next band's slot-15 table" in `gs_shr_line_palette.test.ts`.
2. **Beam-relative attribution** (`noteShrPaletteWrite`). A store into table `$7E00+slot*32` targets band `b` = the first band that own a row for that slot at or after the beam row (`shrPaletteBeamRow()` = `beamPos/65 - 70`), skipping `(row, slot)` entries already complete this refresh. Writes behind the beam, duplicates and slots with no row in the band are dropped, so the latch keeps what the real scanner saw and the cache only holds genuinely intended tables. There is no global writer cursor any more; `shrRowSlotFresh`/mask decide completion.
3. **Seal fold** (`beginShrFrame`). Per row, when the refresh wrote palette chunks (`shrFramePalChunks > 0`), bands were built (`shrBandCount > 0`) **and** `getIigsCpuCyclesPerRefresh() > 46727` (i.e. above 2.8 MHz; this is the structural guarantee that the 2.8 path is byte-identical), a row whose cache entry is complete this refresh (`shrRowSlotFresh[key] === 0xffffffff`) and whose 32 cache bytes differ from the latch is sealed from the cache instead of from the latch. Chrome rows, 640-mode rows, non-captured rows and rows whose cache equals the latch are untouched; the seal records `shrSealPalSource = "cache"` only if at least one row was folded. picviewer has one static slot per band, so `shrBandCount === 0` -> pure latch, unchanged.
4. `resetShrBeamFrame`/`beginShrFrame` clear `shrBandsReady`, `shrBandCount`, `shrRowBand`, `shrBandSlotRow`, `shrFramePalChunks` every refresh; bands are rebuilt on the next palette store.

### Measured engine behaviour (DG 3200 sweep harness, outside the repo)

The harness extracts DreamGrafix 1.06's own sweep payload from the 2IMG (800K payload at file offset 64; the 13-block payload is byte-identical at volume `$6634-$8055` and `$11058`), runs it as a bank-2 guest at `$0800`, records block starts and slot-15 words, and seals the per-line palettes through the real `beginShrFrame`/`captureShr*` path. Copy it back into `src/worker/` to re-run.

- Engine shape: prologue (`LDA $E1C02E / CMP #$7F / BNE`), then 13 unrolled blocks of 256 `PEI dp` = 512 bytes each (slots 15..8 from `$2000+512k`, slots 7..0 from `$2100+512k`), each block preceded by `LDA $E1C02E / INA / AND #$0007 / BNE`. 14 poll sites (`$6634,$6646,$685c,...,$7f4e`).
- `$C02E` is `(vert >> 1) & 0xff` (`readIigsVideoCounter`), so `(vcount+1)&7==0` holds on exactly the two rows at content row `16k-2`/`16k-1`; that is DG's own two-row raster window. Block starts: 2.8 `-2,14,30,...,190`; 7.1 identical; 14.3 two blocks per boundary (`-2,-1,14,15,...,164`); warp four blocks per 2-row window (copy ~0.48 rows there). Copy duration: ~7.3 rows at 2.8, ~2.9 at 7.1, ~1.4 at 14.3.
- Sealed per-line palettes with the new code (harness staircase, `15-(row%16)`): 2.8 unchanged (`0-15:1010 16-31:1111 ... 176-191:1b1b 192-198:1c1c 199:1b1b`, `palSource "latch"`, chunks 198-199); 7.1/14.3/warp now **band-correct and identical to 2.8** (`palSource "cache"`, `cacheMis 0`). Before the attribution/fold work only 2.8 and 7.1 were correct.
- Live editor staircase (harness: chrome rows 0-13 slot 15, picture rows 14-163 descending `slot=(28-row)&15`, bottom chrome 164-172 slot 14, 173-199 slot 15): cache is exactly band-correct `14-29:1010 30-45:1111 ... 142-157:1818 158-163:1919`, `cacheMis 0`, and the truncated last band is what makes rows 158-163 land in band 9 instead of falling back to the latch. Without the truncated-band support row 158 (the user's 「一條線」) is not covered.
- Harness traps: write SCB/palette through the aux bank (`memSet24(0x012000+0x7d00+row)`, `$C029=0x80`, `$C035=0`, `$C003=0`, `$C005=0` before aux-bank writes); `jest.useFakeTimers()` before `doRunBinary`; re-`getCPU()` after setup; no per-instruction `console.log` inside CPU hooks; snapshot `getShrLinePalettes()` before restoring machine state (`doSetMachineName` -> `doReset` -> `resetShrBeamFrame` clears it).

### Live editor measurement (user capture, `?romtrace=1`, 2026-12-10, pre-fix code)

Captured by the user with `rose 3200` open: three samples (`28x` = 804 frames, `71x` = 362, `143x` = 180) plus screenshots. All three sealed with `palSource: "latch"` and chunks 153, because the old seal gate required `>= SHR_LINES`; under the new fold those 153 cache chunks are used.

- 2.8: 10 palette-table blocks per frame, first store on video line 82 (SHR row 12), then rows 28,44,...,156; each 512-byte block spread over 8 rows, slots descending 15..0. 4665 stores/frame = 10 x 512 minus 274 (the last block is short).
- 7.1: the same 10 blocks, each in 3 rows (12/13/14), 478 bytes/block, still one block per 16-row boundary. Sealed per-line palette **identical to 2.8 for picture rows 14-157**; the only row diffs were chrome row 12 and row 158 (first row of the last, partially written band). That row-158 line is what the new fold + truncated-band support targets.
- 14.3: DG writes two blocks per boundary (rows 12,28,44,60,76, ~990 bytes each, 4733/frame) and finishes its whole sweep by row ~78; band `k+1`'s table overwrites band `k`'s in the shared table, so the per-line palette differs from 2.8 continuously on rows 14-147 (pixels and SCB identical). This is DG's own pacing and would happen on real 14.3 MHz hardware; it is what the cache fold is meant to reconstruct.
- Host throughput note: the footer speed is measured emulated cycles per wall-clock ms, not the setting (2.71 at 2.8 means ~97% of real time; 4.04 at 7.1 while tracing means ~57%).

### Verification done this session

- `gs_shr_line_palette.test.ts` now has three fold tests. The two older ones pin "above 2.8 MHz a torn band is sealed from the store capture" (mode 2: rows 0/7/14 = band-0 colours, row 15 = folded band-0 slot 0, rows 16/24/31 = band-1 colours) and "at 2.8 MHz the seal keeps the band-latched colours" (mode 1: row 14 = `0x10+1`, row 15 = `0x20+0` latch, row 16 = `0x20+15`); the second is the 2.8 byte-identical guarantee. The new one, "the editor's band-closing row keeps the next band's slot-15 table" (`editorScb`/`editorSweep`), replays DreamGrafix's own ten-block store schedule against the *editor's* SCB staircase (fourteen slot-15 chrome rows, picture rows 14-163 on `(28-row)&15`) at 2.8/14.3/warp and asserts (a) the 2.8 latch closes each band with the next block's slot-15 table (`row 29 = 0x2f`, `row 45 = 0x3f`, truncated band `row 157 = 0xaf` .. `row 163 = 0xa9`), (b) the sealed 14.3/warp palette comes from `"cache"`, and (c) every row 13-163 is byte-equal to the 2.8 reference. Verified sensitive: with the removed one-row rotation patched back in, this test fails on row 29 (and the rest of the boundary rows), so it pins exactly the defect the user reported.
- Batch run green: `gs_shr_line_palette` (9/9), `gs_shr_late_store`, `memory`, `graphics_shr_rowmode`, `gs_speed` = 80/80 tests, 5/5 suites. `tsc --noEmit -p tsconfig.json` clean; `git status` shows only `src/worker/memory.ts` and `src/worker/gs_shr_line_palette.test.ts`.
- Live re-check, post-fix (agent-driven headless Chrome + CDP): the worker change hot-reloaded the page, so GS/OS 6.0.4 was re-booted and DreamGrafix re-launched from the desktop volume icon, `DrmGfx.sys16`, File -> Open -> `Pics.3200` -> `ROSE.3200`, Edit -> SBC 3200, cursor parked on the picture so the continuous sweep runs (`palChunks` 151, `cacheRows` 154). With the cursor still, at each speed through the on-screen "Emulator Speed" popup:
  - 2.8 MHz: `palSource "latch"` (no fold at all - the byte-identical path), sealed palette unchanged from before the fix.
  - 7.1/14.3 MHz: `palSource "cache"` (the fold engages and only folds band rows).
  - sealed `palSig` 7.1 vs 2.8 and 14.3 vs 2.8: one differing row, **row 12** (chrome; its palette entries are not selected by that row's pixels). Before the fix the same comparison listed rows `12, 29, 45, 61, 77, 93, 109, 125, 141, 157`.
  - rendered comparison of the three screenshots (`paldiff.ps1`, per-SHR-row max channel-summed difference, rows 0-199, x 20-900): **0 differing rows** for 2.8 vs 7.1 and 2.8 vs 14.3; a full-canvas pixel scan gives max difference **0** for both. The user's band-boundary tram lines and the `158` line are gone.
  - the raw SHR window dump (`__shrDump`) is identical between the three speeds (`dumpSame71/143 = true`), confirming there is no pixel-data divergence either.
- The earlier idle-state self-check (below) is superseded by this one: with the sweep active the fold now folds, and the result is pixel-identical across clocks.

### Open issue 3: colour print is wrong and DreamGrafix hangs

- Observed: console fills with `SSC unknown softswitch 6/7/e/f` (`src/worker/devices/superserial/serial.ts:302`, hot path) while printing; the DG progress dialog stays on "Sheets left to print: 1" and never returns.
- The emulated ImageWriter II identity reply is `IW10CF` (`C` = colour ribbon, `F` = sheet feeder), so GS/OS's driver takes the colour path for Chroma `Color`; the mono path prints and completes, so the handshake only breaks on the colour path.
- Strong suspicion: the guest polls an unimplemented Super Serial Card soft switch while printing in colour and waits forever. Needs a one-shot printer-byte / SSC-access capture to confirm before any change.
- Printer data path: guest writes the IIgs SCC channel A register file ($C038-$C03B in `memory.ts` with `IWII_ID_STRING` / `sccRxQueue`) -> sink from `setIigsSccPrinterSink` (`motherboard.ts` ~892) -> `passTxCommData` (`worker2main.ts` ~235) -> `MSG_WORKER.COMM_DATA` -> `receiveCommData` (`main2worker.ts` ~910) -> `serialhub.ts` ~87 -> `receivePrinterData` -> `iwii.ts`. The page is wired by `registerSetPrinting` (`imagewriter.tsx` ~147). `gs_printer.test.ts` documents the SSC/SCC model that made the mono case work; read it before touching `serial.ts`. `imagewriterdumpscreen.ts` holds a reference multi-pass colour stream.

### Open issue 4: 14.3 MHz + a key press during a demo load leaves a black screen (root-caused 2026-12-11, no fix yet)

Repro (agent-driven CDP harness, real ~14.3 MHz machine):

- Boot `?boot=1&machine=APPLE2GS&speed=14.3mhz&s5d1=<dgsrv>/rastan1.woz&s5d2=<dgsrv>/rastan2.woz` (Rastan, a ProDOS 8 game, 5.25" disks in slot 5, both bays), wait ~45 s for the title/demo, press `K`, wait ~7 s, press `1`. The 1P game never appears: black screen, footer pinned at `1.03 MHz`, frames keep ticking (FPS 60) but the disk never progresses.
- Controls with the same keys: 2.8 and 7.1 both play the 1P game to GAME OVER; 14.3 with no keys runs the idle demo to GAME OVER; 14.3 with keys pressed on the title screen loads fine. The defect is specific to *pressing a key while the demo is still running above 2.8 MHz*.
- Switching to 2.8 MHz during the stall does not recover (footer stays `1.03 MHz`): by then the guest is in its own 1 MHz slow mode. The footer reads `1.03 MHz` in that state because `getIigsCpuCyclesPerRefresh()` returns the fixed 17030 cycles/refresh whenever the guest sits in `$C036` slow mode, whatever the selected clock.

Root cause (from TEMP worker instrumentation + an HTTP diag sink, both since removed):

- The guest is stuck in its **own game code**, bank `$03` (RAM), in a copy loop `$C12E`-`$C1DD` that it entered together with `$C036` slow mode. Decoded: `LDA $0226C2 / INC $C12F / AND #$007F / ASL / TAX / LDY $C1ED,X / LDA $22 / ASL / TAX / LDA $021634,X / ADC $20 / TAX`, then four-byte chunk copies (`B9 xx 00`, `25 28`, `9F xx 00 01`) and `$C1D1 LDA $20 / CLC / ADC #$0004 / STA $20 / DEC $24 / BEQ +3 / JMP $C12E`. A PC ring showed one deterministic path, every PC hit exactly 128 times.
- `DEC $24` is a **direct-page** countdown; at fault time the guest's **DP is `$FFBA`**, which is not a legal direct page (bank-0 `$FFBA` is ROM), so the decrement never lands and the loop can never finish. Writing `D = 0` from the instrumentation at the second stall dump unblocked it at once (footer returned to 14.3 MHz) - DP is the trap.
- The DP value comes from the game's own loader epilogue at bank `$03` `$371E7`-`$371E9` = `PLB; PLD`, followed by `SEP #$20 / LDA $E0C035 / ORA #$18 / STA $E0C035 / REP #$20 / CLI / RTL`; the trace shows it returning from a ROM routine at `$FF:BA3E`-`$FF:BA9D` immediately before. So the **stack/DP state is already wrong when the game reaches that epilogue** (`DB` is also garbage, `$61`). This is a guest-state divergence above 2.8 MHz, not a ROM/disk-driver bug we can point at.
- `$FFBA` never appears at 2.8 or 7.1 - the same key sequence there never reaches the bank-3 `$C12E` path at all (no stall dump in 120-150 s runs, and the game plays). So this is a guest path only taken above 2.8 MHz.
- Ruled out: instruction batching (forcing `batchingEnabled = false` at 14.3 stalls identically, same `D`/`DB`/`S`); display/palette code (unrelated); the disk-load accelerations are *not* conclusively implicated - with `gsDiskLoadAccelerationEnabled = false` the 14.3 run came out clean, but the host only sustained 5.3 MHz in that configuration, so it is not a clean 14.3 test.
- Jest cannot reproduce it: there the keys land on the title screen rather than mid-demo, and Jest runs with the load accelerations disabled.

Recommended fix (user has NOT approved it): keep 14+ MHz while idle/loading, but **drop to the 2.8 MHz reference when the user starts playing**. The natural trigger is the first user input (keyboard or joystick) after the machine has been idle for a while (>~20 s), applied worker-side *before* the input reaches the guest, so that whatever load the input starts runs at 2.8. On 2026-12-11 the user chose to think about this before any implementation - do not implement an automatic downclock without their go-ahead. Rejected as contrary to the user's wish: capping the clock to 2.8 while slot-5 media are loading (it would make 14+ loads slow).

Instrumentation recipe if the investigation resumes (nothing of this is in the tree): a TEMP block in `doAdvance6502` (`src/worker/motherboard.ts`) recorded `((PB<<16)|PC)`, A and D per pass into typed-array rings; when `isIigsSlowMode()` persisted for more than `17030 * 90` cycles it POSTed a JSON snapshot (registers, DP words, 0x120 code bytes at the PC page, last 200 PCs, hot-PC census, stack) with `fetch` to `http://127.0.0.1:8898/diag?d=<json>` (a tiny Node sink), and it also dumped the first time DP became `$FFBA`. `%TEMP%\dg3200\` holds the scratch driver `sched.mjs` (boot URL + timed key list + footer polling), `dgsrv.js` (static disk server on 8899 with CORS) and `cdp.mjs` (CDP ops). All of that is scratch, never part of the repo.

### Constraints learned from this work

- Do not change display or printer code without data that justifies the change; earlier speculative iterations were rejected hard (「越改越爛」).
- 2.8 MHz is the reference: any fix must leave the 2.8 MHz path byte-identical, and picviewer at 7.1/14.3 must not regress. The fold is hard-gated on `getIigsCpuCyclesPerRefresh() > 46727` and pinned by a unit test.
- On this host `npx` is blocked; run Jest as `.\node_modules\.bin\jest.cmd <files> --runInBand` and typecheck with `.\node_modules\.bin\tsc.cmd --noEmit -p tsconfig.json`. Jest prints `[exit code: 1]` even when suites pass; judge by the `Tests:`/`Suites:` lines.
- Suites that fail independently of this work: `gs_floppy_late`, `gs_rom03_reset`, `gs_rom03`, `gs_basic_sound`, `gs_cycles`, `gs_trace_boot`, `fixture_test`.
- A full `jest` run writes artifacts such as `gs_*_out.txt` and `*.bmp` into the repo; some are tracked fixtures, so check `git status` afterwards and `git checkout --` the ones the run touched.

### Technical background (why the editor tears above 2.8 and picviewer does not)

- 320-mode Super Hi-Res: the scan-line control byte (SCB) at `$7D00+row` has its low nibble select one of 16 palette *slots*; each slot is 32 bytes of 4-bit-per-channel colour in the table at `$7E00` (CPU `$9E00`). A DreamGrafix 3200-colour picture uses 16-line bands: to draw band `b` the guest must have band `b`'s tables in the shared 16 slots while the beam scans rows `16b..16b+15`, so it rewrites the table 13 times per field (a raster sweep, measured to the instruction level).
- The emulator captures the palette per line at that line's beam time (`captureShrBeamLine`). At 2.8 MHz (and mostly at 7.1) that latch reproduces the intended per-line palette because DG is raster-locked. At 14.3 and warp DG itself starts a block before the previous band is finished, so the shared table holds two bands' tables at once and the latch picks up the wrong one for some rows; the per-(row, slot) store cache reconstructs the intended table there (harness-verified).
- gssquared reference (`c:\dev\gssquared`, user's suggested model): `src/devices/displaypp/VideoScannerIIgs.cpp` reads the SCB at `iigs_aux_linear_to_phys(0x9D00 + vc)` and samples the palette per line with no palette cache; `Docs/CompatibilityGS.md` notes DreamGrafx works "nicely even in SBC 3200 mode". gssquared only runs at 2.8 MHz, so it gives no 7.1/14.3 guidance, but it confirms per-line sampling is the right model.

### Code map

- `src/worker/memory.ts`
  - `SHR_LINES` = 200, `SHR_LINE_PAL_BYTES` = 32.
  - `resetShrBeamFrame()` (~3000) - per-reset state; `beginShrFrame()` (~3030) - seals the frame, folds cache rows above 2.8 MHz into `shrCompleteLinePal`, clears the band/frame counters.
  - `captureShrBeamLine(row)` (~3210) - called at each line's beam time; copies the 8 palette pairs and the pixels.
  - `buildShrBands()` (~3340) - band geometry from the SCB (see above); `shrRowBand`/`shrBandSlotRow`/`shrBandCount`/`shrBandsReady` declared just above it.
  - `shrPaletteBeamRow()` (~3440), `noteShrPaletteWrite()` (~3445) - beam-relative attribution into `shrRowSlotPal`; key `row*16+slot`; fresh mask `0xffffffff` when all 32 bytes arrived in the same refresh; `shrFramePalChunks` counts completed chunks.
  - `noteLateShrStore()` (~3495) - entry point from the four `memSet24` store paths.
  - `getShrLinePalettes()` (~3530) - 200x32 sealed palettes handed to the UI; `getShrDbg()` (~3560), `getShrDump()` - debug census and displayed-buffer dump.
- `src/worker/motherboard.ts`: `VIDEO_CYCLES_PER_LINE` = 65, `VIDEO_CYCLES_PER_FRAME` = 17030, VBL = 65*70, `iigsBeamPos`, content row = `beamPos/65 - 70`, `getIigsCpuCyclesPerRefresh()` (returns 17030 in `$C036` slow mode), `isIigsSlowMode()`, `doSetSpeedMode()`, `setIigsBeamPosForTesting()`, `setIigsSccPrinterSink()`.
- `src/worker/motherboard.ts` browser-only disk-load accelerations (relevant to issue 4; from upstream PRs #552/#559, not a regression of this branch): `gsDiskLoadAccelerationEnabled = !isJestWorker` (~343, so Jest never uses them), `advanceGsAztecDelay`/`gsAztecDelaySkip` (~346-408, fast-forwards the 5.25"/slot-6 loader delay loop and resumes at `gsLoaderDelayResumePc`), `releaseGsSlot5EnblHoldover` (~435-500, retires the 3.5" `/ENBL` holdover), `skipGsSlot5SettleDelay` (~534-561, zeroes the DP counters `$68/$69` and resumes the 3.5" settle routine at `$5EA1`), `setGsDiskLoadAccelerationForTesting` (turns the media turbo in `memory.ts` on/off too) and the slot-5 turbo pacer in the run loop (~2250-2400). They are hooks off the per-pass PC check at `~2160-2181`; only `skipGsSlot5SettleDelay`/`advanceGsAztecDelay` write guest state (PC and DP-held counters).
- `src/common/machine_profile.ts` `GS_SPEED`: mode 0 = 17030, 1 = 46727 (2.8 MHz, default), 2 = 118486 (7.1), 3 = 238640 (14.3), 4 = 681200 (warp, post-merge). The classic profile has different numbers; do not read the mode number as a GS clock.
- UI: `src/ui/graphics.ts` `processSuperHiRes()` applies the per-line palettes; `src/ui/main2worker.ts` `handleGetShrLinePalettes()`/`handleGetShrRowMode()` read `machineState.shrPalettes`/`shrRowMode`; `src/ui/framepacer.ts` (new upstream) caps the render loop at 60 fps.
- Tests: `src/worker/gs_shr_line_palette.test.ts` (helpers `resetShr`, `setSlot`, `setScb`, `beamToRow`, `rowPalette`, `staircase`, `paletteSweep`; the fold tests use `tearFirstBand`, and the editor alignment test uses `editorScb`/`editorSweep`), `src/worker/gs_shr_late_store.test.ts`, `src/worker/memory.test.ts`, `src/ui/graphics_shr_rowmode.test.ts`, `src/worker/gs_speed.test.ts`.

### Diagnostics that already exist (no code changes needed)

Load the app with `?romtrace=1`. While the flag is on, the UI polls the worker once per second and replaces `window.__romTrace` with a fresh sample (values are at most a second old). Globals: `__romTraceReset()`, `__romTracePeek(addrs)`, `__romTraceWatch(addrs, ranges)`, `__shrDbgReset()`, `__shrDump(reset?)`, `__shrTrace(on)`, `__shrCode(addrs)`, `__shrWindow(regions)`.

- `window.__romTrace.shrDbg` (census, refreshed by the 1 Hz poll): `vcountReads` counts every read of `$C02E`/`$C02F`; with `__shrTrace(true)`, `storeLines` gives compact `[videoLine, paletteTableStores, slotBits, paletteLo, paletteHi, scbStores, pixelStores]` tuples, and `writers` names the instruction of every store into the displayed window. The census is filled in `noteLateShrStore`, the single funnel every store passes through.
- `palChunks` / `palSource`: how many `(line, slot)` palette entries the last sealed refresh completed, and whether the sealed palettes came from `"cache"` (new fold folded at least one row) or `"latch"`. `sealLog` holds the last 12 seals as `{f, c, s, p, x}`; `p`/`x` are FNV-1a hashes of the sealed palette buffer / sealed 32K window, so a flickering picture shows up as alternating values.
- `cacheSig` / `cacheRows` / `cacheMis`: what the per-(row, slot) store cache holds for each row's current SCB slot, as 200 8-hex hashes; `cacheRows` = rows whose entry is fully written, `cacheMis` = covered rows that disagree with the sealed `palSig`. This is the field that answers "would the cache fold reproduce the 2.8 palette at this clock?".
- `frames`, `palSig` (200 8-hex hashes of the sealed per-line palette), `pixSig` (hashes of the displayed 160-byte pixel rows), `scb` (200 SCB bytes as hex). Two samples a second apart give the frame delta, turning census counts into per-frame rates.
- `__shrDump(reset?)` asks for one raw dump of the displayed 8K SHR buffer and parks it on `window.__shrDumpResult` as `{len, scb, b64}`; pass `true` to zero the write census at the same moment.
- `__shrCode(addrs)` -> `window.__romTrace.codeBlocks`; `__shrWindow([{a, n}])` -> `window.__shrCodeResult`; `__romTracePeek(addrs)` -> `window.__romTrace.peekValues`.
- Everything above is only recorded while the trace is on; display code is untouched and the 2.8 MHz path is unchanged. A diagnostic session is still a reload with a different URL, so ask before switching the user's session to `?romtrace=1`.

### Driving the emulator yourself (browser verification without asking the user)

The GUI can be driven from the terminal in this environment; the notes that said it could not are obsolete.

- A headless Chrome is running with CDP on `http://127.0.0.1:9223`. `GET /json/list` and `PUT /json/new?<url>` work; targets are closed with `GET /json/close/<id>`.
- Boot: `http://localhost:6502/?boot=1&machine=APPLE2GS&speed=2.8mhz&romtrace=1&s5d1=http://127.0.0.1:8899/GSOS6.0.4/System.Disk.po&s5d2=http://127.0.0.1:8899/Dream%20Grafix/Dream%20Grafix.2mg`. A tiny local server (`%TEMP%\dg3200\dgsrv.js`, port 8899) serves `C:\dev\emu\ap2\DISKS` with `Access-Control-Allow-Origin: *`; the 2IMG must keep its subdirectory in the URL. The DG 2IMG is **not** self-booting (`UNABLE TO LOAD PRODOS`), so boot GS/OS and mount DG in S5,D2.
- GS/OS boot takes ~60 s (2.8 MHz, headless rAF). Then double-click `DreamGrafix` on the desktop, `Pics.3200`, `ROSE.3200`. Clicks must hold the button for ~110-140 ms (`Input.dispatchMouseEvent` press, wait, release) or the guest misses the press; double-click adds a second press/release after ~140 ms.
- Speed switching: no keyboard shortcut reaches the GS profile (Ctrl+digits go to the guest by design). Click the `Emulator Speed` toolbar button (title attribute; reachable in the DOM via `[...document.querySelectorAll('button')].find(e => e.title === 'Emulator Speed').click()`) and then click the menu item by text (`2.8 MHz (Normal GS)`, `7.1 MHz (Zip GS basic)`, `14.3 MHz (Zip GSX Supra)`). A speed switch restarts the video clock, so the trace `frames` counter restarts mid-frame.
- Drive with a small CDP script (`%TEMP%\dg3200\cdp.mjs`, ops list: new/connect/eval/shot/click/move/key/type/wait). Screenshots come back as PNG and can be read directly.
- To exercise the palette sweep, DG must be doing a full repaint; opening the picture and the editor's own redraw do this, while idle + small paint strokes do not (`chunks: 0`).

### Acceptance criteria (do not claim a fix without these)

1. 2.8 MHz must be unchanged (byte-identical path; pinned by a unit test).
2. picviewer at 7.1 and 14.3 must stay correct - it is the current known-good case.
3. The DreamGrafix editor must be correct at 7.1 and 14.3, including the last band's first row (`158`) and the chrome rows.
4. Printing: mono print of a 3200-colour picture works today; colour print must not regress it.
5. Speed handling above 2.8 MHz: the user's use case is "leave it at 14+ MHz while the machine loads / while they are away, then play at 2.8 MHz", and a user who presses a key mid-demo must not end up at the black-screen 1 MHz loop of issue 4. Any change here must be measured at a real ~14.3 MHz (footer `~14.3`), must leave 2.8 and 7.1 untouched, and must not slow down 14+ loading beyond what the user asked for. Do not implement the recommended auto-downclock until the user approves the trigger policy.

### Environment and session notes (this machine)

- Windows, working directory `C:\dev\apple2ts`. The emulator UI is the Vite dev server on `http://localhost:6502` (`npm start`; port from `vite.config.ts`). Source changes appear after a page reload (Ctrl+F5). The chat GUI is `http://127.0.0.1:3080`. Keep both running; do not start a replacement server unless asked.
- GS/OS and DreamGrafix disk images are the user's local files, not in the repo; they live under `C:\dev\emu\ap2\DISKS`.
- Reply to the user in Traditional Chinese. Approval prompts are disabled in this session: never request sandbox escalation. Do not commit or push unless asked; this section was committed together with the documentation update at the user's request. Remove TEMP instrumentation from the tree before reporting, and check `git status` afterwards - the branch should be clean and in sync with `origin/fix/gs-dg3200`.
