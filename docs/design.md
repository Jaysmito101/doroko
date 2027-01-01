# Design system

How Doroko looks, and what to build pages from. **Open `#/design` in the app** to see every colour, size, icon and shared component as it is now, in light and dark.

Flat and neutral, hairline borders, one accent colour, tight corners, compact pages. Made for a phone first.

- Values: `web/styles/tokens.css`
- Components: `web/ui.tsx`, plus `Menu` (`web/menu.tsx`), `toast` (`web/api.ts`) and `Icon` (`web/icons.tsx`)
- Layout helpers: `stack`, `cluster`, `row`, `grow`, `truncate`, `muted`, `faint`, `small`, `xs` at the top of `web/styles/components.css`

## Rules

1. **Use what is there.** Look at `#/design` before making anything. Add a new component to `ui.tsx` only when a second page needs it.
2. **No values by hand.** Colours, text sizes, corners and spacing come from the tokens, so both themes and phones work by themselves.
3. **Phone first.** Write for 390px, then add `@media (min-width: 900px)` for the desktop layout. Whatever is tapped is at least `--hit` (44px) high there; the shared components already are.
4. **One main action.** At most one `primary` button in a view. `danger` is for what cannot be undone.
5. **Every state.** Loading (`Spinner`), failed (`ErrorBox` with a retry) and nothing there yet (`Empty` with what to do next).
6. **Colour is never the only sign.** Say it in a word or with an icon too. No emoji as icons.
7. **Keyboard and screen readers.** Real buttons and links, a `label` on every `IconButton`, and the focus ring stays.

## Which value

| For | Use |
|---|---|
| Icon and its text | `--sp-1` |
| Controls next to each other | `--sp-2` |
| Rows inside a card | `--sp-3` |
| Inside a card, the edge of a page | `--sp-4` |
| Between sections | `--sp-5` |
| Badges, inline code | `--r-1` |
| Buttons, inputs | `--r-2` |
| Cards | `--r-3` |
| Sheets, dialogs | `--r-4` |
| Hints, times | `--fs-xs` |
| Buttons, labels, lists | `--fs-sm` |
| Body | `--fs-md` |
| Page title | `--fs-lg` |

`1px` and `2px` are fine for lines and fine adjustments, `50%` for something round. Charts take `--viz-1`, `--viz-2` and so on in that order, with `--viz-0` for the rest.

## Which component

| You need | Use | Not |
|---|---|---|
| An action | `Button`, `IconButton` | a bare `<button>` |
| A row to tap | `Item` in a `List` | a clickable `div` |
| More than two actions on one thing | `Menu` | a row of buttons |
| Two to four views to switch between | `Segmented` | `Select` |
| One choice of many | `Select` | a native `<select>` |
| Parts of a page with an address of their own | `Tabs` | `Segmented` |
| A task that returns to this page | `Sheet` | a new page |
| The result of an action | `toast` | `Notice` |
| Something to know about this page | `Notice` | `toast` |
| Details few people need | `Disclosure` | more text |

## The check

`web/design.test.ts` fails when a file gets **more** handmade colours, text sizes, corners, spacing, bare buttons or native selects than it had. What was there before is counted in `web/design-baseline.json`, and that list may only shrink. Having fewer never fails: run `--update` when a cleanup is done, or leave it to the next one.

- `bun scripts/design-check.ts` says what is new and where.
- `bun scripts/design-check.ts --list web/styles/chat.css` lists everything handmade in a file, for a cleanup.
- `bun scripts/design-check.ts --update` writes the new counts down after a cleanup, or after code moved to another file. It refuses to raise a total. After a merge conflict in the baseline, take either side and run it.
- **When one is right as it is,** such as a colour inside a terminal, say why on its line or the line above: `/* design-ok: the terminal's own black */`.

A new token or component must also be added to the design page (`web/designtokens.ts`, `web/design.tsx`); the same test says so.
