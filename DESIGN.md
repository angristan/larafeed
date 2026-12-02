# Design

Larafeed is a private feed reader. People open it to get through unread entries, read articles, and notice feeds that stopped working. The interface should feel quiet and dense, and stay out of the way of the text.

The theme lives in `src/client/theme.ts`. Every font, color, radius, shadow and font size in the client comes from the lists below. To add a value, add it here and in the theme in the same change, with the reason.

## Layout

- The app fills the window. Panes meet edge to edge and are separated by 1px lines. Panes have no corners, borders around them, or shadows.
- Desktop reader: navigation rail, sources sidebar, entry list, article. The sidebar sits on `canvas`; the list and article sit on `paper`.
- Group with spacing, alignment and type before adding a box. Use a bordered surface only for something you can act on as a unit, such as a form, a table or a dialog. Do not put a box inside a box.

## Type

| Role | Family | Use |
|---|---|---|
| Interface | `system-ui` stack (`--ds-font-sans`) | Navigation, lists, controls, labels |
| Reading | `Charter`, `Iowan Old Style`, Georgia (`--ds-font-reading`) | Article title and body |
| Code | `SFMono-Regular` stack (`--ds-font-mono`) | Code, IDs, URLs in tables |

- Weights: 400 and 600. Nothing else.
- Interface sizes: 12px (`xs`, meta and counts), 14px (`sm`, body and controls), 16px (`md`, section heading), 20px (`xl`, page heading). The article uses 17px body text and a 26px title.
- Monospace only for code and machine values, never for ordinary metadata.

## Color

Neutral grays carry the interface. Each colored token has one meaning.

| Token | Meaning |
|---|---|
| `--ds-accent` | Unread: the unread dot, unread counts, and the one primary action on a screen. Also the focus ring. |
| `--ds-rust` | Failure: failing feeds, errors, destructive actions. |
| `--ds-sage` / `--ds-sage-surface` | Current selection: ink text on a flat gray fill. Not a hue. |
| `--ds-sky` | Secondary data series in charts. |

- Favorites use a star in the text color, not a hue.
- Read entries are told apart by title weight, text color and a small check mark, never by a background.
- Article links are ink with an underline.
- Dark mode uses the same roles on neutral dark grays.

## Shape and depth

- Radius: 4px on controls, inputs, menus, dialogs and code blocks. 0 on panes. Favicons keep their own 3px rounding.
- Shadow: only `--ds-shadow-float`, on menus, popovers and dialogs. Buttons, rows and panes have none.
- No blur, glass, gradients or glows.

## Motion

- State changes only: hover color, disclosure rotation, overlays opening. 120–180ms.
- No lift on hover, no shrink on press, no entrance animations on list rows.
- `prefers-reduced-motion` turns transitions off.

## Feed health in the sidebar

A feed that is refreshing normally shows its name and unread count. A feed whose last refresh failed shows a second line in `--ds-rust`, such as `HTTP 403 · updated 3 days ago`. The row's tooltip gives the full error. This keeps broken feeds visible where you read, instead of on a separate dashboard.
