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
| Reading | `Charter`, `Iowan Old Style`, Georgia (`--ds-font-reading`) | Article title, page titles, headline numbers; article body when the reader picks Serif |
| Code | `SFMono-Regular` stack (`--ds-font-mono`) | Code, IDs, URLs in tables |

- Weights: 400 and 600. Nothing else.
- Interface sizes: 12px (`xs`, meta and counts), 14px (`sm`, body and controls), 16px (`md`, section heading), 20px (`xl`, page heading). The article title is 26px in the reading face. The body defaults to 16px sans at 1.7 line height; the "Aa" button in the article toolbar switches typeface (Sans or Serif), size (15, 16 or 18px) and line width (36, 42 or 52rem), stored per browser.
- Monospace only for code and machine values, never for ordinary metadata.

## Color

Warm paper and sand carry the interface: cream content, a sand sidebar, warm brown-black ink and warm lines. Each colored token has one meaning.

| Token | Meaning |
|---|---|
| `--ds-accent` | Unread, in terracotta: the unread dot and unread counts. Also the focus ring. Never a button fill. |
| Mantine `primaryColor` (`ink`) | The one primary action on a screen: a warm ink button with paper text. Cream with ink text in dark mode. |
| `--ds-rust` | Failure: failing feeds, errors, destructive actions. |
| `--ds-sage` / `--ds-sage-surface` | Current selection: ink text on a flat sand fill. Not a hue. |
| `--ds-chart-1`, `-2`, `-3` | Chart series, in that order: warm gray, slate, amber. The accent is never a chart series. |

- Favorites use a star in the text color, not a hue.
- Read entries are told apart by title weight, text color and a small check mark, never by a background.
- Article links are ink with an underline.
- Dark mode uses the same roles on warm brown-black surfaces.

## Pages outside the reader

Subscriptions, charts, settings and administration pages share one structure, built from `ApplicationPage.tsx`:

- The page sits on `paper`; the sidebar on `canvas`, as in the reader. The settings, subscriptions and charts sidebars are 240px wide.
- `ApplicationContent` (data pages, up to 72rem) or `ApplicationSettingsContent` (forms, up to 46rem) holds the page, left-aligned. Its header is the page title in the reading face, an optional one-line description, and page actions on the right.
- `ApplicationWorkSurface` is a section: a 1px rule above, then the content. `ApplicationSectionHeader` gives it a 16px heading, an optional description, and actions on the right. Sections are never boxes; a section inside a section is just a heading.
- `ApplicationSummary` shows headline numbers as one line of facts ("29 feeds · 22 healthy · 6 failing"), the value in the reading face. Failure counts use `tone: 'failure'`. No metric tiles.
- Tables sit directly on the page: a stronger rule under the header, hairlines between rows, no stripes, no header background, no outer border. Numbers are right-aligned and tabular.
- Forms: one column, fields at most 28rem wide, labels above fields. The submit button sits under the last field, left-aligned. A form has at most one filled (ink) button; other actions are default or subtle.
- Destructive actions live in their own section at the end of the page, as rows: what it does on the left, a red outline button on the right.
- Empty states are one sentence and, if there is one, the action that fills the space. No illustrations.

## Shape and depth

- Radius: 4px on controls, inputs, menus, dialogs and code blocks. 0 on panes. Favicons keep their own 3px rounding.
- Shadow: only `--ds-shadow-float`, on menus, popovers and dialogs. Buttons, rows and panes have none.
- No blur, glass, gradients or glows.

## Motion

- State changes only: hover color, disclosure rotation, overlays opening. 120–180ms.
- No lift on hover, no shrink on press, no entrance animations on list rows.
- `prefers-reduced-motion` turns transitions off.

## Feed health in the sidebar

Every feed row is one line: icon, name and unread count. A feed whose last refresh failed adds a small warning mark in `--ds-rust` right after its name. The row's tooltip and screen readers get the reason, such as `HTTP 403 · updated 3 days ago`, and the feed audit lists every failure in full. Broken feeds stay visible where you read without turning the list into an error log.
