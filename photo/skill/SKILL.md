---
name: photo-composite
description: Scripted, non-destructive photo compositing and retouching on this Mac with the `photo` engine (Bun/TypeScript over a Rust library), rembg, iopaint, ImageMagick and an image generator (Gemini, Nano Banana Pro). Use when placing a person into another image, cutting out or cleaning a matte, removing an object, recoloring clothing, or merging a generator edit back into a full-res photo.
---

# photo-composite

## Principles

- Parametric, CAD-timeline style: inputs never overwritten; every step a script or recipe entry, re-rendered from inputs.
- Complaint -> change a parameter upstream, re-render forward; never patch a render.
- Recipes: `variants.json`, entries chained by `extends`, each stating only its difference; `_`-prefixed = base, skipped when rendering all.
- New attempt -> new name; never overwrite one.
- Delete nothing (variants, intermediates, renders, rounds, scratch) until the user calls the work final: the user backtracks.
- Source pixels over generated: generator only where pixels must be invented or restyled, merged back only there.
- Face pixels always from source, proven by pixel diff, never eyeballed.
- User may prefer the generator for one effect, a script for another -> keep both as recipe parameters, mixed per region.
- User judges by comparison: labeled contact sheets, with/without each effect, parameter sweeps. Mock colors up by script before asking the generator for them.
- Pick values off full-frame tiles at viewing size: 100% crops exaggerate small shifts -> crop picks come out too strong (measured: −28 L from crops too dark; −12 L off a full-frame sheet accepted). Edges: judge at 100%.
- Defect spotted -> fix before delivery; noted and shipped = the next complaint.

## Layout and toolchain

- One persistent folder per job, `~/Downloads/<job>/working`, never `/tmp`: `scripts/` (the job's Bun scripts), `assets/` (inputs, masks, mattes, plates), `out/` (renders), `scratch/` (sheets, probes), `../round-N/` (what the user sees).
- Bun/TypeScript scripts; Rust for hot per-pixel loops; purpose-built CLIs (ImageMagick, rembg, iopaint, ffmpeg) where best; never Python (user preference: env setup is the pain).
- Job-specific scripts -> job folder; reusable operations -> the engine.
- `<repo>` below = the repo this skill ships in, as an absolute path: `realpath <this skill's folder>/../..`.
- Engine: `photo` in `<repo>/photo`. CLI `photo/cli.ts`; library `photo/image.ts` (Float32 planes, one `map` for per-pixel math over aligned images, Size/Box/Point shapes); Rust kernels in `photo/engine` via bun:ffi; every read and write goes through `magick`.
- Import from a job: tsconfig `"paths": { "@photo/*": ["<repo>/photo/*"] }`, `<repo>/photo/dylib.d.ts` in `include`, then `import { read, map, write } from '@photo/image'`; type-check with `bunx tsc --noEmit`.
- Source imports load `<repo>/target/release/libphoto.dylib` -> `cargo build --release --workspace` in `<repo>` once, again after engine changes.
- `photo --help`: verbs, flags, every job-file field. `command -v photo` empty -> `bun <repo>/photo/cli.ts` (`bun run build` in `<repo>` puts the binary on PATH).
- `variants.json`, `genfill.json`: edit by exact-string replacement, parse after every edit (`bun -e 'await Bun.file("variants.json").json()'`); sed and line splicing broke them twice. `photo genfill` validates `genfill.json` itself and names the bad field.

## Coordinates

- `photo grid <source> <out> [<factor>]`: copy scaled by factor (default 0.25), grid labeled in full-res coordinates -> read SAM points and crop boxes off it.

## Matte

- Clean photo first, matte second: BiRefNet grabs anything held by or touching the subject (glass, bag, pet).
- Matte the highest-contrast version and reuse it: a recolor moves no geometry.
- Re-matting after a recolor (scripted or generator) dropped a low-contrast limb (pale sleeve on pale water) -> union with the pre-recolor matte.
- Trace the whole silhouette at 100% over magenta; low-contrast stretches drop out silently.
- SAM stops where hair crosses a garment -> person matte minus masks already made, inside a box around the piece, opened.
- Soft-edge color: push interior color outward; unmixing I = αF + (1−α)B was unstable.
- Portrait-mode blur bakes background into outer hair, matte calls it solid -> gray see-through fringe on a ragged contour; closed-form matting made it more transparent, not cleaner.
- Fringe fix: steepen the alpha ramp, round the contour, carry inner hair color out through the band; print alpha across the edge to size the band.

## Remove and fill

- Grain-density mask: `localGrain` (local std of a high-pass) + threshold finds film grain, skin texture, glitter where color and edges fail (measured grain: person 4–14, smooth sky ~1); then close, keep the largest component or drop small ones, fill holes.
- Look-alike grain (glitter vs grainy sky) -> separate by Lab b*.
- Fill holes only under an area threshold (`fillHoles(mask, maxArea)`): an unbounded fill closes letter loops.
- Large hole in smooth sky -> `harmonicFill` at 1/4 scale; LaMa smeared gray at every size tried on a hole 27% of the frame.
- Small or structured holes -> LaMa; thin strokes, lettering: grown mask, LaMa on a crop around it.
- Flat fills read airbrushed -> modulate ~2% with multi-scale cloud noise, add grain matching the surroundings, no color shift; stronger reads as blotches.
- Repair by fill: restrict source pixels by color and region.
- Unconverged relaxation looks like bad data -> raise iterations before blaming the input.

## Recolor

- Garment recolor in Lab: move the garment's median to the target hex; folds from smoothed lightness around the median, scaled by a gain (raising it clips highlights); halve the a*/b* spread.
- Hair and skin crossing a garment (lighter or off-hue) take only the neighboring garment's shift, in proportion to how much garment shows through.
- Target colors after the global grade, else the grade tints them.
- Neighboring garments exclude each other's eroded mask; overlapping local edits share one normalized weight budget, else seams go dark or halo.
- Masks cover every garment pixel, pieces seen past hair included -> check each garment against the source in the first mockups (a sleeve stayed unrecolored through six mockup palettes, unnoticed).
- Piece recolored toward the background's lightness vanishes, reads cut out (measured L 86 on L 89, vs L 38 on L 81 in the source) -> own mask, darker target, swept on a full-frame sheet.
- Generator flattens shading, redraws hair -> never lift lightness or texture from the pre-generator photo where it redrew; the hair ghosts.

## Hair, skin, placement

- Color changes shaped like hair or a face (dye, tips) -> generator, then merge; the scripted version was rejected.
- Flat decal on a face never conforms -> face-conforming effects: generator or nothing.
- Scripted hair effects: per lock (connected component, bottom at the 99th-percentile row), not per column; locks hang diagonally.
- Scale the subject by silhouette width and area vs the person replaced, not face size; a turned-away subject with a matched face still reads small.
- Classify in Lab: a* separates skin, b* olive/green cloth; HSV hue on skin is noise.

## Verify

- Face: face-polygon pixel diff at source resolution = 0, on top of the merge's face-pixel count.
- Composite-level diffs catch bloom and light wrap from nearby edits -> trace each difference to one before calling it drift.
- Rounds: diff vs the previous round, print the changed-pixel bbox; every change inside a region meant to be touched.
- Limbs, garments: source vs render side by side at 100%, whole silhouette, each piece's lightness printed against the background beside it.
- Script refactor: `magick compare -metric AE a b null:` reports 0.
- Port to a new engine (reordered float sums, parallel reductions): exact 0 unreachable (measured: alignment agreed to 1e-6; downstream thresholded masks enlarged that to ≤866 px at ≤5/255 in a merge) -> bound the diff, trace it to a threshold before accepting.
- Before/after comparison -> each side in its own sandbox copy; a baseline run overwriting the tested stage's inputs faked a 1,958-px regression.
- Banding in a large PNG preview: usually the viewer -> count unique colors on a crop (`magick in.png -crop WxH+X+Y +repage -format %k info:`) before chasing it.

## Print

- Needed ppi ≈ 3438 ÷ viewing distance in inches (1 arcminute acuity); 3900 px square at 20×20 in = 195 ppi, fine from ~18 in.
- Send baseline sRGB 8-bit JPEG.
- Aspect differs from the print -> crop; don't extend.

## Deliver

- `../round-N/`: final, labeled contact sheets or before/after crops of each fix, face check.
- Reply: folder path, one line per requested fix.

## Tools and traps

- Person matte (rembg, uv tool): `rembg i -m birefnet-portrait -om in.png matte.png`.
- Garment/prop mask (SAM): `rembg i -m sam -om -x '{"sam_prompt": [{"type": "point", "data": [x, y], "label": 1}]}' in.png out.png`; `label` 0 excludes; full-res coordinates; close and fill holes after.
- Models download on first use to `~/.u2net` (measured: birefnet-portrait 928 MB, SAM vit_b 343 MB encoder + 16 MB decoder), reused across jobs -> first use in the background, one model at a time, wait on a non-empty output file.
- Object removal (LaMa): `uv tool install --python 3.11 iopaint`, then `iopaint run --model lama --device mps --image DIR --mask DIR --output DIR`; model `~/.cache/torch/hub/checkpoints/big-lama.pt` (196 MB).
- Invent or restyle pixels -> generator: the user runs it, the agent writes the crop and prompt. Read [GENERATOR.md](GENERATOR.md) first.
- Labeled tile: `magick in -crop WxH+X+Y +repage -resize 50% -font '/System/Library/Fonts/Supplemental/Arial Bold.ttf' -pointsize 28 -annotate +14+12 "label" out`. No `+repage` -> label lands off-canvas; font names (`Arial-Bold`) don't resolve, paths do.
- Contact sheet: `magick \( \( <tile> \) \( <tile> \) +append \) \( <next row> \) -append sheet.jpg`; `magick montage` fails with `unable to read font`.
- Matte preview: `magick src.png matte.png -alpha off -compose CopyOpacity -composite -compose over -background '#ff00ff' -flatten out.jpg`. No `-compose over` -> `-flatten` inherits CopyOpacity: black frame, magenta silhouette.
- Flicker compare (two frames): lossless WebP, `magick -delay 70 -loop 0 a.png b.png -define webp:lossless=true out.webp`. Every GIF encoder alters the frame difference (measured 5–19% of values off by >6 levels, gifski q100 included); ImageMagick's APNG writer silently saves frame 1 twice.
- ffmpeg decoding a looping APNG never stops without `-ignore_loop 1` (wrote ~9 GB of frames).
- Large PNG writes from magick: `-define png:compression-level=1` 5× faster (0.55 s vs 2.70 s at 3900²), +11% size, same pixels; the engine's `write` already does this.
- HEIC: `magick in.HEIC -auto-orient out.png`, else rotated.
