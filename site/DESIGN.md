---
name: Crewmunk public site
description: A bilingual specimen sheet for following one request from the project board to a trial.
colors:
  paper: "#f8f8f3"
  ink: "#192236"
  text: "#3e4959"
  iris: "#344daf"
  line: "#cdd1d4"
  night: "#19223a"
  moon: "#edf0ff"
  periwinkle: "#c5cfff"
  hover: "#263d94"
  selected: "#e9edfa"
  white: "#fff"
typography:
  display:
    fontFamily: '"Bricolage Grotesque", system-ui, sans-serif'
    fontSize: "clamp(48px, 5.95vw, 88px)"
    fontWeight: 660
    lineHeight: 0.97
    letterSpacing: "-.04em"
  headline:
    fontFamily: '"Bricolage Grotesque", system-ui, sans-serif'
    fontSize: "clamp(37px, 4.45vw, 67px)"
    fontWeight: 600
    lineHeight: 1.02
    letterSpacing: "-.04em"
  phase:
    fontFamily: '"Instrument Serif", Georgia, serif'
    fontSize: "clamp(30px, 3.2vw, 48px)"
    fontWeight: 400
    lineHeight: 1.06
  title:
    fontSize: "clamp(19px, 1.65vw, 25px)"
    fontWeight: 590
    lineHeight: 1.25
  lead:
    fontSize: "clamp(16px, 1.34vw, 20px)"
    lineHeight: 1.48
  caption:
    fontSize: "13px"
    lineHeight: 1.5
rounded:
  action: "5px"
  enlarge: "3px"
spacing:
  edge: "clamp(18px, 4.8vw, 80px)"
  action-gap: "12px"
  caption-gap: "14px"
components:
  action:
    backgroundColor: "{colors.iris}"
    textColor: "{colors.white}"
    rounded: "{rounded.action}"
    padding: "9px 15px"
  action-hover:
    backgroundColor: "{colors.hover}"
  language:
    textColor: "{colors.text}"
  close:
    textColor: "{colors.ink}"
    padding: "7px 11px"
  caption:
    typography: "{typography.caption}"
    textColor: "{colors.text}"
  roadmap-row:
    textColor: "{colors.moon}"
    padding: "15px 0"
---
# Design System: Crewmunk public site

## Overview

**Creative North Star: "The specimen sheet"**

A reader can follow a request by inspecting three working screens. Warm paper surrounds each exhibit. The blue curves behind the screenshot come from an enlarged, rotated Crewmunk mark.

The roadmap changes the reading rhythm. On a dark field, italic phase names sit beside numbered priorities. Fine rules keep each title and its explanation together.

**Key Characteristics:**

- A real screen, an ordinal and a caption form one exhibit.
- A sans-serif statement pairs with a blue italic outcome.
- The future roadmap occupies a continuous dark field.

## Colors

### Primary

Iris blue identifies the action, caption counter and italic outcome. Pale blue marks the selected exhibit. The primary action darkens on hover.

### Secondary

Periwinkle carries phase names and the release heading on night blue. Moon provides the main roadmap text.

### Neutral

Paper runs through the masthead, demonstration, dialog and footer. Ink sets headings, a softer slate sets explanatory text, and a light grey line divides navigation and exhibit choices.

**The roadmap field rule.** Keep the pale phase title and the darker blue field together so the roadmap reads as one section.

## Typography

Bricolage Grotesque carries headings, prose, navigation and controls. The opening statement uses tightly spaced letters and a compact line height. Its second line switches to Instrument Serif italic at 1.08 times the heading size. The same italic face sets phase titles in the roadmap. Numbers in the captions and priority list use tabular figures.

The lead grows from 16 to 20 px on larger screens. At 680 px and below it uses 16 px, while the display range becomes 45–64 px. The 13 px captions keep a separate column for their counters in both languages.

## Layout

A centered column stops at 1280 px with fluid outer margins. The opening aligns the large heading with a short introduction and action. Below it, a wide screenshot shares a row with a narrower index. Roadmap phase names and their ordered features align on a separate two-column grid.

At 880 px and below the board preview focuses on the request within an 8 px inset. It shows a 495-source-pixel-wide region beginning at (390, 1060) in the 2304 × 1406 board original. The request and gallery previews fit their whole screenshots. At 680 px and below, the enhanced gallery places the frame and caption above three equal-width thumbnail controls. Without JavaScript the index precedes the three stacked exhibits. The roadmap folds to one column with each phase above its list.

## Elevation & Depth

The blue exhibit mount is flat. A soft shadow (0 7px 20px at 20% black) separates the screenshot from the mount in the contained view. The narrow board crop drops the shadow. Opening an image places the paper dialog above a dark translucent backdrop.

## Shapes

Square corners define the mount, index rows, thumbnails and roadmap lists. Small radii distinguish the main action (5 px) and the enlarge label (3 px). The logo curves remain visible behind the rectangular screenshot.

## Components

**Language navigation.** The current EN or FR link is bold with a blue underline. At 435 px and below the masthead retains the roadmap and language links. The language switch carries the selected exhibit and, when scrolled, the current reading section.

**Follow action.** The filled arrow link opens the request exhibit. The compact version retains a 44 px minimum height. Links and buttons show a 3 px focus outline with 4 px of offset.

**Exhibit index.** On wide screens each row pairs a thumbnail with a title and short explanation. Selection adds a pale fill and arrow. On mobile the selected thumbnail gets an Iris border. Keyboard navigation follows the orientation of the controls. A manual change reveals the new screenshot over 360 ms only when the reader has no preference for reduced motion.

**Caption and original.** Localized captions, controls and alternative text accompany the same French screenshots in both editions. The request detail predates the Iris redesign. The enlarge link opens the uncropped image in a dialog where supported, with a link to the original file.

**Roadmap row.** A two-digit rank precedes each feature title, and the explanation aligns under that title. A full-width rule introduces a phase while lighter-weight visual separation between features stays inside the list.

## Do's and Don'ts

- **Do** keep the request visible in the narrow board crop and the complete board available on enlargement.
- **Do** localize the explanation around each screenshot while preserving the language and content of the original.
- **Don't** introduce automatic progression between exhibits.
- **Don't** apply the capture reveal when reduced motion is requested.
