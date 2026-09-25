# Generator round trip

- Gemini app, Nano Banana Pro. The user runs it; the agent writes the job, crop and prompt; `photo genfill` crops, merges, measures.

## Measured behavior

- Returns ~1 MP whatever it's sent: 1024² from 2300², 922×1152 from 1520×1900. The app offers aspect ratio only; more resolution -> AI Studio or the API.
- Framing held within 3 px and 0.1% scale -> registration absorbs it.
- Every pixel redrawn; limbs near the edit re-posed; skin detail invented (104–113% of the source's fine detail at the same size).
- Face motion: median 0.3–0.5 px, 99th percentile 2.7–5.4 px -> never ship the generator's face.
- Tone shifts 1–2 Lab units; garment colors land ~19 L darker than the requested hex.
- Hair dye follows real strands nearly 1:1, softer; placement drifts.

## Job file (`genfill.json`)

- `photo --help` lists every field; don't restate them from memory.
- `crop` tight to the edit area: output budget fixed, every margin pixel costs detail.
- `replace`: SAM mask, closed, holes filled, grown by `grow`; `polygons` add what SAM missed (collar, hands).
- `protect`: hand-drawn face polygon, forced to source pixels. `face`: the `[x, y, width, height]` box `diff` measures.
- `recolor: true` for a restyle with no invented geometry: restores the fine-detail band the resize lost instead of adding grain.
- `extends` chains jobs, same as `variants.json`.

## Rehearse

- Before the real result, merge the upload as its own result: warp ≈ identity, 0 face pixels touched.
- Once per job type, also merge a synthetic perturbation (shift, 0.3° rotation, 1% scale, tint, blur, downsize); a rehearsal caught a mask missing collar and hands.

## Prompt

- Per change: region, target, what to keep within it; then pin everything else.

```
Edit this photo. Make only these changes and keep everything else identical — the face, expression, skin, hair shape and length, pose, background, lighting, framing and aspect ratio.

1. <Region>: <change> to <color name> (about #RRGGBB). Keep its <texture>, sheen and folds.
2. <Region>: <change>.

Don't change the cut or style of any clothing.
```

```
Remove the <object> completely, including <attached parts>. Fill in what it was covering: <each covered region, named>. Do not change the face, expression, or the hair around the face in any way. Keep the exact same framing, crop, camera angle, lighting, colors and sharpness. Do not zoom, re-center, or crop.
```

- Requested hex -> pass through the inverse of any later global grade; still off-target -> snap afterwards with a recipe garment recolor.

## Merge

- `photo genfill upload <job> --out ../genfill` writes `<job>-upload.jpg`; the user runs the prompt on it, downloads the result; then `photo genfill merge <job> <file> --out assets`.
- Merge registers on everything outside the grown replace area, then again only where the two agree; matches tone; restores detail (`recolor`) or adds matching grain; prints the warp and the count of face pixels the generator touched: must be 0.
- Seam follows agreement (low-frequency match), not the replace mask: the generator re-poses limbs beside the edit -> its pixels win wherever the two disagree.
- Writes `<stem>-merged.png` and `keep-<stem>.png` (white = source kept), no matte -> rembg the merged image, then the union rule in SKILL.md Matte.
- `photo genfill diff <job> <file>`: face motion, color shift (ΔE), fine detail at native size, as `<job>-compare.jpg` panels and a lossless `<job>-flicker.webp`.
