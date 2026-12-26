# Design

Talking Cards is a study tool inside someone else's app. It should feel like part of Obsidian, and get out of
the way of the card.

**Principles**
1. The card is the loudest thing on the review screen; the next tap is the loudest thing everywhere else.
2. One primary button per screen.
3. Numbers answer "what should I do now?" first, "how am I doing?" second, quietly.
4. Colour means a card's state or a grade, never decoration.

**Colour.** Obsidian theme variables only, so every theme and dark mode works. No fixed colours.
| Meaning | Variable |
|---|---|
| Due / Good | `--color-green` |
| New / Easy | `--color-blue` |
| Learning / Again | `--color-red` |
| Hard | `--color-orange` |
| Primary action, progress | `--interactive-accent` |

Labels on buttons stay `--text-normal`; the grade's colour is a stripe, because themes' greens and oranges
are often too pale to read as text. State is always written out as well as coloured.

**Type.** The theme's fonts. Three sizes: the one big number (today), normal, and `--font-ui-smaller` for facts. Numbers
that change or line up are tabular.

**Shape and space.** Spacing in steps of 4px. `--radius-m` for rows and buttons, `--radius-l` for the card. One soft
shadow, only on the card, because it's the only thing you can pick up.

**Touch.** Anything tapped while studying is at least 44px high and in the bottom third of a phone.

**Motion.** The card follows the finger and leaves; nothing else moves. "Reduce motion" (ours or the system's) stops it.

**Words.** Say what happens: "Study", "12 cards to study", "Buried until tomorrow. Undo brings it back."
