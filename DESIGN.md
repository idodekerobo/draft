# Draft design system

This document records the approved redesign for web and desktop. It supersedes prior visual decisions: cool gray surfaces, blue action colors, textured paper, and card-like decoration are no longer the design direction.

## Principles

- Use smooth paper surfaces in light mode and warm charcoal surfaces in dark mode.
- Reserve orange for brand, selected navigation, links, focus, and active actions. Status colors remain independent.
- Keep typography native to each platform, with a 4px spacing scale and restrained borders.
- Shared UI components consume semantic CSS variables from `shared-ui/src/styles/tokens.css`.
- Preserve platform behavior and existing application data. Visual examples never replace live content.

## Color tokens

| Role | Light | Dark |
| --- | --- | --- |
| Main background | `#FAF8F5` | `#211F1D` |
| Sidebar | `#F2EFEA` | `#292623` |
| Elevated surface | `#FFFDFA` | `#322E2A` |
| Primary text | `#292521` | `#F3EFE9` |
| Secondary text | `#6E675F` | `#B5ACA2` |
| Divider | `#E4DED6` | `#433D36` |
| Selected background | `#F8E7D8` | `#37322D` |
| Selected text | `#A94312` | `#F3EFE9` |
| Primary action fill | `#A94312` | `#F3EFE9` |
| Primary action label | `#FFFDFA` | `#292521` |
| Link and focus | `#A94312` | `#FF914D` |
| Unread dot | `#805500` | `#E8BA55` |
| Brand gradient | `#FFDE59` to `#FF914D` | Same |

Inputs and meaningful control boundaries use the stronger border token. Decorative dividers use the subtle border token. The unread dot on a session row has its own token, `--color-unread`, so it can change without touching status colors. Success, warning, and error always pair color with text or an icon. Toggle thumbs use elevated surface colors rather than action label colors.

A mention (`@Name`) uses the link color on the selected background, in sent messages and while typing.

## Type and layout

Use the system UI font stack and system monospace stack. Interface text is 14px, supporting text 13px, document text 16px with 1.75 line height, page titles 30px, and document titles 34px. Reader text is at most 650px wide; standard pages are at most 900px. Navigation is approximately 208px wide and document lists approximately 210px. Controls use 7–8px radii and floating notices use 10px. Keep surfaces smooth, without texture.

## Themes

Support Light, Dark, and System. Store the local preference at `draft.theme`; explicit preferences apply before first paint, and System follows OS changes. Settings control all screens, including signed-out and invitation flows. Do not sync theme at account level or add a palette editor.

## Responsive behavior

Web supports 360px and wider, including zoom and larger text. At 720px and below, navigation scrolls horizontally and Context uses a grouped document selector above the reader. Below 1000px, connection status sits below the name and actions use their own column; on phones actions can wrap below the row. Settings descriptions and controls stack when needed. Keep horizontal overflow inside code and table regions. The viewport covers safe areas; coarse-pointer inputs use 16px text to prevent iOS focus zoom; touch hover is gated and tappable controls use manipulation touch action. No zoom restriction is used. Desktop retains its native shell and 800×560 minimum size.

## Motion and accessibility

Use `cubic-bezier(0.23, 1, 0.32, 1)`. Pointer press feedback is 120ms and scales to 0.98; toggle travel is 160ms. Inline panels and activity details use 200ms opacity and up to 3px movement; successful connection notices use 180ms opacity and up to 6px movement. Theme, navigation, context selection, and search remain immediate. Gate hover effects to hover-capable fine pointers and honor reduced motion. Keep visible keyboard focus, accessible labels, semantic current-view state, keyboard access to filtering and navigation, and at least 4.5:1 text contrast and 3:1 focus/control-boundary contrast. Real-device checks are required to confirm safe areas, browser chrome, keyboard resize, and touch feedback.

## Craft and interaction guidance

- Design product screens around the user's next decision. Put the routine and its next scheduled activity before secondary results and edit controls. Use plain language and distinguish an actual run from a scheduled check.
- Preserve familiar placement and grouping: controls stay close to the row they affect, and editors expand beside their context. Show advanced choices only when needed. Every control has a visible label or an accessible name.
- Use motion to acknowledge input, explain a state change, or maintain spatial context. Frequent navigation, search, and keyboard-initiated actions remain immediate. Avoid decorative entrance sequences, scroll effects, and perpetual motion in product screens.
- Press feedback begins on pointer down; commit happens on activation. Use the existing 120ms / 0.98 press response, 160ms toggle travel, and 200ms inline-panel transition. Specify transition properties explicitly. Transitions can reverse when the user changes direction; gesture-driven interactions use interruptible springs only when needed.
- Keep focus visible, preserve focus when content changes, and return focus to the trigger when an editor closes. Pending saves expose progress, errors stay near the relevant field, and successful saves show the updated next activity immediately.
- Honor reduced motion and gate hover to fine pointers. Smooth opaque surfaces remain the material standard; Apple-inspired craft comes from responsive feedback, consistent spatial relationships, typography, and accessible behavior.
- Align shared row controls in dedicated columns, even when some rows offer additional actions. Dense lists keep essential timing visible and keep explanations and editing in a focused details view when inline expansion disrupts alignment. Paused toggle thumbs must remain distinct from their tracks in both themes.
- Use Sonner for transient schedule feedback, mounted once at the application root and themed with Draft semantic surface tokens. Keep errors relevant to a field beside that field.
- Connection flows never fall back to their starting state while a connection is loading or being confirmed. Keep the panel on its busy step (disabled action, progress label such as "Connecting…" or "Confirming…") until the refreshed status confirms the connection, then let the row switch to Connected. Reset local step or phase state only after that refresh finishes.
- Prototypes clearly identify sample data and simulated saves. Include loading, empty, error, paused, and partial-data states before turning a design into production UI.

## Loading states

Every component that waits for data shows a skeleton while it first loads. A bare "Loading…" line or a blank area is not enough.

- Match the skeleton to the shape of the content (header, rows, composer), so the page does not jump when data arrives. Keep titles and other text already known.
- Build skeletons from the primitives in `shared-ui/src/loading/`. The shimmer is the one allowed looping motion, and it stops for reduced motion.
- Give the loading region `role="status"` and an accessible label such as "Loading what needs you".
- Show the skeleton only when there is nothing to show. With cached data, keep it on screen and refresh in the background; never swap content back to a skeleton.
- Button and save actions keep their progress labels ("Connecting…"), not skeletons.

## Platform distinctions

Web connects every hosted tool, including Slack and its channels. Desktop retains repository selection, editing, session mode, history, profile switching, and native window controls. Both Connections pages support client-side trimmed case-insensitive search through provider names and agent aliases. Search does not affect connection state or leave the client. Onboarding lists remain unfiltered.

## iPhone app

The app in `apps/ios` follows this document with native SwiftUI parts. Colors, words, themes and loading rules are the same. These points differ:

- **Type:** use the system text styles, so text grows with the person's setting. The pixel sizes above are for web and desktop.
- **Corners:** use 10px for controls and 14px for cards. System lists keep their own shape.
- **Press:** buttons Draft draws shrink to 0.98 in 120ms, through the styles in `App/Common/Look.swift`. With reduced motion they only fade.
- **Press and hold:** what can be held shows it at once. A message lights up and draws in while the finger is down (`HoldAction`).
- **Skeletons:** build them from the bones in `App/Common/Skeletons.swift`. They pulse instead of shimmer, and appear after 150ms so a quick answer shows none. Spinners are for actions, such as opening a file, and for older items at the end of a list.
- **Saved content:** a page shows what it last had and refreshes behind it. Chats and Home chat are saved on the phone. Pages under More stay in memory until sign-out.
- **Instant changes:** show a change at once when it is easy to undo and rarely fails, such as a routine switch or a message. Put it back and say why when the save fails. A decision, such as approving a person, waits for the server.

## Decision log

- Mentions use the link color so they stand out in both themes, including while the message is typed.
- Require a content-shaped loading skeleton for every component that waits for data.
- Keep native type sizes and rounder corners on iPhone, and share everything else.
- Adopt warm paper and charcoal surfaces with restrained orange accents across shared components.
- Preserve Light / Dark / System and the `draft.theme` key.
- Add opt-in shared `ToolList` search for Connections only.
- Optimize web phone behavior without copying web navigation into the desktop shell.
- Connect Slack on web as on desktop: Draft's backend lists channels, because Slack's API refuses browser calls.
- Store provider artwork in `shared-ui/src/integrations/logos` and render it through shared `ProviderLogo`, with a fixed 28px slot and neutral icon fallback. The current preview assets have local provenance records, but upstream license terms remain unverified.
