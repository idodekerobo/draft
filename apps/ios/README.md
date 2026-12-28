# Draft for iPhone

A native SwiftUI app: Home, Channels, DMs and More (routines, context, activity, connections, settings). iOS 18 or later, Xcode 26.

## Run it
From the repository root:

```sh
make run-local            # the local backend, on staging (in its own terminal)
make run-ios              # the simulator
make run-ios phone=1      # a connected iPhone on the same Wi-Fi as this Mac
```

`make seed-ios` makes a test team on staging and prints its sign-in. `make unseed-ios` deletes it.

A simulator or phone talks to this Mac by its own name (`<name>.local:8787`). The staging and production apps are separate apps and can be installed side by side.

## Where things are
| Folder | What it holds |
|---|---|
| `DraftKit/` | A Swift package with no screens: models, API calls, sign-in, room sync, the outbox, Home. Tests run on the Mac with `swift test`. |
| `App/` | The screens, one folder per tab. |
| `Config/` | Build settings. `scripts/configure.sh` writes `Generated.xcconfig` from `.env.staging`, or from the desktop app's `build-config.json` for production, with public values only. |
| `UITests/` | Tests that drive the app against staging. |

`RoomsEngine` is the only code that talks to the server about chats and writes the saved copy. Screens read it. The rules it follows for order, gaps, reads and retries are in its tests.

`Pages` holds what the screens under More last showed, in memory, so they open at once and refresh behind that. `DESIGN.md` at the repository root has an iPhone section with the design rules.

## Google sign-in
The return link of each app must be in the redirect list of its Supabase project (Authentication, URL Configuration): `draftapp-staging://auth-callback` on staging, `draftapp://auth-callback` on production.

## Tests
```sh
make test-ios
```

## Usage data
Only production builds send events and session replay to PostHog. `scripts/configure.sh production` takes the public key, and every other address, from the desktop app's `apps/desktop/src/build-config.json`. `App/Common/Analytics.swift` is the only file that knows PostHog, and `docs/analytics.md` lists the events.
