# Issue 214 light automatic conversion verification

Date: 2026-12-30

Everything here was run on a **4-core Linux server** (KVM guest, Intel Haswell model, kernel
6.8, no GPU, no battery). It is not a laptop. It says nothing about an Apple Silicon Mac, a
Windows computer, battery life, heat or fan noise.

## What automatic runs do

| | Automatic run | Reader's request |
| --- | --- | --- |
| Linux CPU / disk | nice 19, idle I/O class | unchanged |
| macOS | `PRIO_DARWIN_BG` (CPU, disk and memory; efficiency cores) | unchanged |
| Windows | below-normal priority class, low memory priority | unchanged |
| On battery | Text Layer pages only; OCR waits | ignores the battery |
| Time allowances | six times as long | unchanged |

- The helper lowers itself before it starts any other thread, so the OCR engine's threads
  inherit the priority. Before this change it ran at nice 0 with no I/O class.
- Windows's "background mode" is not used: it also caps the working set at a few tens of
  megabytes, far below what recognition needs. The disk priority is therefore unchanged there.
- Linux has no per-process memory priority.
- A slow run must not be recorded as "gave up": a page gets an hour instead of 10 minutes,
  opening and text extraction 30 minutes instead of 5 (18 instead of 3 for the opening check).

## Automated evidence

- `src-tauri/tests/helper_priority.rs` reads nice value and I/O class of every thread of the
  live helper, engine threads included (Linux only).
- `src-tauri/tests/automatic_conversion.rs` covers the battery rule with a stand-in power
  source, and the longer allowances.
- `src-tauri/src/power.rs` tests the Linux reading on made-up `/sys/class/power_supply`
  folders and the Windows rule on made-up `GetSystemPowerStatus` values.
- `src/__tests__/automatic-conversion.test.ts` covers waiting and resuming in the coordinator.
  Power is asked about every 30 seconds, only while the Document being read has OCR waiting.

## Smoothness during automatic OCR

### Method

`scripts/measure-conversion-smoothness.mjs` opens a 30-page text PDF in the real reader surface
in headless Playwright browsers, while a release build of the real helper recognizes the three
pages of `scanned-statement.pdf` over and over (every page forced through OCR, restarted as soon
as it finishes, after a 5-second head start). Conditions alternate order between repeats, and
each has 5 runs:

- **none**: no helper;
- **normal**: the helper as before this change;
- **low**: the helper as automatic conversion now starts it;
- **low@0**: low priority and also held to one core with `taskset` (Chromium only).

Each run measures:

- **page jump** and **zoom**: time from the scroll or zoom action until the last new page image
  has loaded (median of 4 per run);
- **frames**: `requestAnimationFrame` intervals while 60 wheel steps go down and 60 back, 30 ms
  apart; "slow" is over 33.4 ms.

The existing scrolling check's measure (time for a wheel step to settle) waits for 150 ms of
quiet and so hides differences this size; it was not used.

### Results

Median of 5 runs, with lowest to highest in brackets. Times in ms.

Chromium:

| Condition | Page jump | Zoom | Frame p95 | Frame p99 | Slow frames | OCR pages/min |
| --- | --- | --- | --- | --- | --- | --- |
| none | 560 (470-634) | 535 (366-582) | 17 | 33 | 0.2% (0.0-1.4) | - |
| normal | 2021 (757-2175) | 578 (529-740) | 50 | 67 | 9.6% (7.6-11.7) | 34 (33-35) |
| low | 562 (526-1539) | 426 (380-565) | 33 | 33 | 2.0% (1.8-2.3) | 26 (23-30) |
| low@0 | 594 (513-1158) | 445 (413-564) | 33 | 33 (33-50) | 1.9% (1.6-4.0) | 25 (23-27) |

WebKit (the engine of the Linux app; here it renders in software at about 15 frames a second
even when idle, so its frame figures are only comparable with each other):

| Condition | Page jump | Zoom | Frame p50 | Frame p95 | Frame p99 | OCR pages/min |
| --- | --- | --- | --- | --- | --- | --- |
| none | 1519 (1447-1599) | 607 (581-625) | 67 (66-68) | 103 (99-105) | 112 (107-115) | - |
| normal | 2239 (2132-2686) | 1003 (946-1105) | 131 (130-137) | 204 (186-224) | 273 (234-284) | 34 (32-35) |
| low | 1671 (1440-1721) | 674 (651-724) | 74 (73-75) | 115 (114-117) | 141 (131-144) | 24 (23-26) |

### Reading them

- At normal priority OCR was plainly felt: WebKit frames took twice as long, and Chromium page
  jumps usually took more than three times as long.
- At low priority WebKit stayed within about 10% of idle for jumps, zooms and frames (p99
  25% worse). Chromium's median jump and zoom matched idle; 2% of frames were still slow
  against 0.2%, and one of five runs had a slow jump (1.5 s).
- OCR itself ran about 25-30% slower while the browser was busy.
- Holding the engine to one core changed nothing measurable, so automatic runs are not limited
  to fewer threads. `pdf-inspector` already gives the engine two threads on a 4-core machine.

## Not verified

- macOS and Windows: none of the priority or power code has been run there. The power module
  and the helper's sandbox module type-check for `aarch64-apple-darwin` and
  `x86_64-pc-windows-msvc`; the rest of those builds is left to CI.
- The macOS slowdown in the background state is not known; six is an allowance, not a
  measurement.
- Linux power reading on real hardware: this server lists no power supply.
- The measurements used a browser and a directly started helper, not the packaged app.

## To be measured on a laptop (issue 215)

Not run. Fill in on the installed app.

| Check | Apple Silicon macOS | Windows | Linux |
| --- | --- | --- | --- |
| Scrolling and zooming smooth during automatic OCR | _not run_ | _not run_ | _not run_ |
| Seconds a page, automatic and requested | _not run_ | _not run_ | _not run_ |
| Helper priority seen in the system monitor | _not run_ | _not run_ | _not run_ |
| On battery: text pages convert, OCR waits | _not run_ | _not run_ | _not run_ |
| Unplugged during OCR: page finishes, then waits | _not run_ | _not run_ | _not run_ |
| Resumes within 30 s of power returning | _not run_ | _not run_ | _not run_ |
| A request on battery runs at once | _not run_ | _not run_ | _not run_ |
