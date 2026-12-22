# ExamFlow v49.3: design polish

A polish pass, not a redesign: the look, the fonts, the colours, the copy and the hero (exam papers orbiting the red nucleus) stay. Only defects were fixed. Checked with screenshots at 1920, 1440, 1280, 768, 390 and 360 px, a design detector and a layout linter, before and after.

## Fixed

| Where | Before | After |
|---|---|---|
| Hero, every size but ~1440 | The 3D nucleus sat at one fixed spot in the scene. On wide screens it drifted into the middle; on tablets it sat on the paragraph; on phones it sat on the "See how it works" button, which was transparent, so the label was unreadable. | The nucleus is placed in the hero's right column (desktop) or under the text (tablet, phone), measured from the page, and rises into place as you scroll. The secondary button has a solid background. |
| Hero scene | Kept drawing 60 times a second on every page (dashboard, an exam), and moved even with "reduce motion" on. | Stops drawing when the landing page isn't shown or the tab is hidden; holds still with reduced motion. The canvas is hidden from screen readers. |
| Landing, keyboard | "Start your first exam", the phone menu items and other link-buttons had no address, so Tab skipped them. | Reachable with Tab and work with Enter and Space. |
| Every page | No visible focus ring on most controls; a black outline around the Admin Monitor's content after navigating. | One focus ring (2px, the accent colour) on keyboard focus only; no outline on containers focused by script. |
| Text | Muted text was 4.3:1 on the paper colour; 187 places set text below 12px. | Muted text 5.3:1 (same hue); small text raised to 12px. |
| Controls | Emoji as icons in buttons, menus (including the Admin Monitor sidebar), tiles and rule lists. | One family of line icons, the same stroke as the landing page's feature icons. User content (questions, options, names) keeps its emoji. |
| Dashboard tiles | Off-palette purple, and a green number below 3:1. | The system's own colours for success, information and warning. |
| Phone dashboard | The teacher's name ran off the edge; each exam row was ~365px tall because its eight action buttons stacked. | The name hides below 480px (the avatar stays); rows are one line and the table scrolls sideways. |
| Phone monitor | "End exam early" was cut off at the edge. | "Review link" shows its icon only, so the header fits. |
| Student start page | "Continue without camera" overflowed its box on phones. | It wraps. |
| Badges | Wrapped mid-word ("2 / correct"). | Stay on one line. |
| Motion | Sections stayed invisible until scrolled into view, even with reduced motion or without JavaScript; pulsing dots never stopped. | Shown at once with reduced motion or no JavaScript; pulses stop with reduced motion. Transitions name their properties instead of `all`. |
| Phone menu | The closed menu sat off-screen to the right and widened the page. | Hidden when closed, and not rendered at all on desktop. |

## New GHUM logo

The "A product by" section on the landing page now shows the new GHUM logo (the stacked version with the tagline, in colour on Night `#0B0705`, as the logo guide says for dark backgrounds), in place of the old dog-and-moon banner. Same frame size, so nothing around it moves; it is a vector, so it stays sharp on every screen, and it is a third of the old image's size. The image description now names Boithok instead of FocusFlow.

## Left as they are (your call)

These are part of ExamFlow's look, or are claims only you can change:

- **Claims on the landing page that are no longer exact:** "∞ students" / "Browser-based, infinite students" / "one link scales infinitely" (the free Firebase plan allows about 4,000 attempts a day; institution servers scale further), "The entire exam encodes into a single URL" (exam links are short codes now), and "Refreshes every 5s" (the monitor is live). Tell me the wording you want.
- **Style choices both design checkers flag but that define the look:** the italic accent word in headings ("*exams*"), the small capital labels above section headings, the mono labels, Fraunces as the display face, the glass panels and the hover lift on cards.
- **The accent colour on tinted backgrounds** measures 4.3–4.5:1 in a few chips. Darkening it would change the brand colour.
