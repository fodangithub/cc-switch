# Miss Whale 8-Frame Sprite Sheet Generation Prompts

Save generated 8-frame sheets (`4 columns × 2 rows`, pure `#FFFFFF` background, 16:9 landscape, generous white padding between frames, no grid lines/labels) to `F:\tmp\ds-miss-whale-8f\<name>.png`, then run:

```powershell
python scripts\process-pet-sprites.py --input F:\tmp\ds-miss-whale --input-8f F:\tmp\ds-miss-whale-8f
```

Always attach `F:\tmp\ds-miss-whale\main.jpg` AND the matching 4-frame reference `F:\tmp\ds-miss-whale\<name>.jpg`.

## Status
- [x] `fast-token-transit.png` (generated & packed — 8 frames)
- [x] `stand-idle.png` (generated & packed — 8 frames)
- [x] `idle.png` (generated & packed — 8 frames)
- [x] `sleep.png` (generated & packed — 8 frames)
- [x] `slow-token-transit.png` (generated & packed — 8 frames)
- [x] `grep.png` (generated & packed — 8 frames)
- [x] `web-search.png` (generated & packed — 8 frames)
- [x] `bash-terminal.png` (generated & packed — 8 frames)
- [x] `edit-write.png` (generated & packed — 8 frames)
- [x] `think.png` (generated & packed — 8 frames)
- [x] `subagent.png` (generated & packed — 8 frames)
- [x] `milestone-celebrate.png` (generated & packed — 8 frames)
- [x] `error-failover.png` (generated & packed — 8 frames)
- [x] `pat-happy.png` (generated & packed — 8 frames)
- [x] `drag-held.png` (generated & packed — 8 frames)

## Common Layout Prefix
> Expand the attached 4-frame chibi pixel-art reference sprite sheet of Miss Whale (using `main.jpg` for exact character consistency: blue-to-cyan wavy long hair, curved ahoge, white frilly maid headband with cyan bow, whale-fin ears, navy maid dress with white frilly apron & blue whale icon, white socks, dark navy shoes, blue whale tail, crisp dark navy pixel outlines) into a smooth **8-frame** sprite sheet arranged strictly in a **4 columns × 2 rows** grid on a **pure solid `#FFFFFF` white background** (16:9 widescreen). Leave generous pure-white gaps between all 8 sprites so tails, hair, and effects never touch. No grid lines, borders, numbers, or labels. Identical scale and feet baseline across all 8 cells.

## Per-Clip Frame Breakdowns (Row 1 = Frames 1–4, Row 2 = Frames 5–8)
1. **`idle.png` (`idle_fish`)**: (1) notices small blue pixel fish swimming in from right, (2) eyes sparkle reaching out, (3) gently catches fish, (4) hugs fish against chest with rosy cheeks, (5) squeezes fish happily with closed eyes & 2 pink pixel hearts, (6) joyful grin with floating hearts & tail wag, (7) gently releases fish waving, (8) happy smile as fish swims away with sparkle.
2. **`sleep.png` (`doze` 1–4 / `sleep` 5–8)**: (1) seated cute wide yawn, (2) eyelids drooping half-shut, (3) head nodding forward sleepily, (4) head bobbing gently half-asleep; (5) peacefully asleep eyes closed with tiny `z`, (6) gentle inhale with `zZ`, (7) translucent blue sleeping bubble expanding with `ZzZ`, (8) bubble gently shrinking with calm breathing.
3. **`slow-token-transit.png` (`token_slow`, facing left)**: (1) left foot forward contact, (2) weight down + subtle hair/skirt bounce, (3) passing pose legs close, (4) upward push-off; (5) right foot forward contact with warm smile, (6) weight down + tail sway, (7) passing pose, (8) upward push-off looping to frame 1.
4. **`grep.png` (`read_book`, 1–6 loop + 7–8 finish)**: (1) holding open dark gold-trimmed book, (2) eyes scanning left page, (3) eyes scanning right page + hand lifts to corner, (4) mid-page-flip fluttering white page, (5) page settles + focused reading with tail wag, (6) flipping next page; (7) eyes light up spotting a match with sparkle, (8) proud beaming closed-eye smile holding glowing book.
5. **`web-search.png` (`web_computer`, 1–6 loop + 7–8 finish)**: (1) typing on glowing cyan whale laptop, (2) pixel Earth globe pops up top-left with loading dots, (3) globe rotates while typing, (4) holds up glowing cyan magnifying glass, (5) inspects results with starry eyes, (6) brisk typing with cyan glow; (7) delighted gasp with cyan sparkles bursting, (8) beaming closed-eye grin with wagging tail & sparkles.
6. **`bash-terminal.png` (`terminal_hack`, 1–6 loop + 7–8 finish)**: (1) green holographic eye visor + floating terminal & neon keyboard activate, (2) fast left-hand typing, (3) rapid two-hand typing with scrolling code, (4) pressing enter with green pixel sparks, (5) visor lens glint flash, (6) lively typing burst with green sparks; (7) terminal switches to green checkmark & `OK/SUCCESS` as visor fades, (8) beaming smile flashing peace sign (`V`) beside `OK/SUCCESS`.
7. **`edit-write.png` (`craft_edit`, 1–6 loop + 7–8 finish)**: (1) oversized ornate fountain pen poised over blue blueprint, (2) smooth left-to-right ink stroke with gold sparkles, (3) focused lean-in sketching, (4) sweeping flourish stroke brightening blueprint, (5) adjusting blueprint corner, (6) neat finishing stroke with glitter; (7) starry-eyed admiration lifting pen, (8) proud beaming smile showing glowing blueprint.
8. **`think.png` (`think_cloud`, 1–6 loop + 7–8 finish)**: (1) hand on chin + empty white thought cloud top-right, (2) slight tilt + `.` dot, (3) focused brow + `..`, (4) cute `o` mouth + `...`, (5) eyes glancing up while `...` pulses, (6) tapping chin pondering; (7) golden pixel lightbulb flashes inside cloud with rays & starry eyes, (8) joyful open-mouth eureka pumping both fists with glowing lightbulb.
9. **`subagent.png` (`summon_subagent`)**: (1) raises golden star wand with sparkle, (2) conjures first glowing cyan whale spirit on right, (3) second blue whale spirit appears upper-left, (4) excited smile as spirits orbit with cyan-lavender ribbon, (5) three whale spirits orbiting smoothly in full arc, (6) luminous ribbon sweeps across front with stars, (7) spirits glide to flanking positions, (8) confident smile with twin spirits looping to frame 1.
10. **`milestone-celebrate.png` (`celebrate_milestone`)**: (1) anticipation crouch with sparkling eyes, (2) springing upward raising arms as confetti pops, (3) mid-air joyful jump with colorful confetti, (4) peak jump with bright golden pixel halo & stars, (5) floating down beaming amidst confetti, (6) soft landing bounce with tail wag, (7) clasping hands cheerfully near chest, (8) warm proud smile with drifting confetti.
11. **`error-failover.png` (`failover_alert`)**: (1) red `!` pops up + startled mini-hop, (2) wide flustered eyes hands near cheeks, (3) cyan sweat-drop sliding down temple with worried mouth, (4) nervous trembling hands with larger sweat-drop, (5) dizzy spiral eyes (`@_@`) with small white steam puff, (6) dizzy sway with larger steam puff, (7) shaking off dizziness with knitting eyebrows, (8) cute determined puffed-cheek fist-clench ready to retry.
12. **`pat-happy.png` (`patted`, opaque peach hand with dark outline)**: (1) gentle hand descending with surprised happy eyes, (2) hand lands softly on headband with `:3` blush, (3) cozy stroke left with `^ ^` eyes & 1 pink heart, (4) cozy stroke right with 2 hearts, (5) blissful `:3` smile with 3–4 floating hearts, (6) hand lifting gently as hearts drift up, (7) shy wave with sparkling eyes, (8) joyful happy wave with lingering hearts.
13. **`drag-held.png` (`held_drag`)**: (1) surprised `o` mouth dangling mid-air, (2) whale tail swings down/left kicking left foot, (3) tail swings right kicking right foot, (4) rosy blush rising wiggling hands, (5) flustered `> <` eyes & big blush kicking both feet, (6) wiggly `> <` struggle swishing tail, (7) pouting puffed-cheek annoyed stare, (8) blinking pouty sway looping to frame 1.
