# Zuse Code web app

The React workspace is built with Vite and TypeScript. It uses the same-origin
API, keeps development credentials scoped to the current tab, and needs no
external fonts or image services.

## Development

Run these commands from the repository root:

```sh
npm run api       # API on port 3001
npm run ui        # Vite on port 5173, with API proxying
npm run build:ui  # Type-check and build to web/dist
npm run test:ui   # Playwright tests with deterministic API fixtures
```

Set `ZUSE_DEV_API_ORIGIN` when the API runs on a different origin. Production
assets are served by Fastify. Existing `/chat/:id` URLs remain supported.

## Organization

```text
public/brand/       Original SVG wordmark, icon, and favicon
src/
  app/             Application composition, navigation, session list polling
  components/      Shared brand, icons, dialog, Markdown, and layout
  features/
    auth/          Sign-in page and authentication lifecycle hook
    settings/      Browser preferences and GitHub repository access
    sessions/      New-task form, conversation, timeline, and session management
      components/  Repository fields, task composer, questions, management dialog
      hooks/       Source discovery and saved-session streaming
    reviews/       Review and publishing flow, diff, and recorded results
    usage/         Account allowance details
  lib/             Same-origin API client, SSE utilities, date formatting
  hooks/           Shared media preferences and interruptible drawer interaction
  styles/          Theme tokens, base rules, shared controls, feature layouts
  types/           Public browser API contracts
  main.tsx         React entry point
```

Keep feature-specific components and hooks with their feature. Promote a
component into `components/` when multiple features use it. Shared API contracts
belong in `types/`; server-only configuration and credentials do not.

`styles/index.css` defines the stylesheet order. Change colors and sizing in
`tokens.css`, shared controls in `components.css`, and feature layouts in their
respective stylesheets. Narrow-screen adaptations live in `responsive.css`.

Browser-test request fixtures must match API paths at the origin root so they
do not intercept Vite modules under directories such as `src/features/auth/`.

## Interaction and accessibility

The mobile drawer follows its edge grip with Pointer Events, preserves release
velocity, projects momentum to choose a destination, and settles with a critically
damped spring. Retargeting starts from the displayed position and velocity. The
spring solution and boundary behavior live in `lib/motion.ts` and are checked by
`npx tsx --test test/web-motion.test.ts`.

The drawer also supports Escape, traps keyboard focus while open, restores focus
on dismissal, and makes the workspace inert. The narrow grip preserves vertical
scrolling in the session list. Reduced motion switches to immediate placement;
press feedback still uses color. Reduced transparency uses solid materials, and
increased contrast strengthens text and surface boundaries. Layout and type use
`rem` units to respect the system text size.

Keyboard input bypasses motion through `useInputModality`; pointer-driven drawer
gestures retain their spring. Drawer transforms are written directly to the panel
to avoid changing an inherited CSS variable on every frame. Hover styling is
restricted to devices with a fine pointer and hover support. `StableLabel` reserves
space for both idle and loading button copy so asynchronous work does not shift
the form. Review and PR actions open in a desktop dialog or inline on mobile.
The diff scrolls independently.

## Workspace preferences

Use Ctrl+K or Cmd+K to start a task. The project list groups sessions by repository.
Pinning and hiding projects change the sidebar in this browser. GitHub handles
app permissions through the account page. The server controls the model and
execution mode.

Text drafts are opt-in and stored in local storage by account and conversation.
Images and credentials are excluded. Turning off draft storage clears saved
drafts. Notifications require browser permission and an open workspace tab.
The draft PR preference is included in the plan before approval and only affects
new pull requests.
