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

The emoji picker reads `DraftKit/Sources/DraftKit/Resources/emoji.json`. Make it again with `bun apps/ios/scripts/emoji-list.ts` after `emojibase-data` changes in `shared-ui`.

`RoomsEngine` is the only code that talks to the server about chats and writes the saved copy. Screens read it. The rules it follows for order, gaps, reads and retries are in its tests.

`Pages` holds what the screens under More last showed, in memory, so they open at once and refresh behind that. `DESIGN.md` at the repository root has an iPhone section with the design rules.

## Google sign-in
The return link of each app must be in the redirect list of its Supabase project (Authentication, URL Configuration): `draftapp-staging://auth-callback` on staging, `draftapp://auth-callback` on production.

## Tests
```sh
make test-ios
```

## Release to TestFlight
Sign in to your Apple account in Xcode once (Settings, Accounts). Then:

1. Deploy any backend change and database migration that the app needs.
2. Commit your changes in `apps/ios`.
3. Run `make testflight-ios`. It builds the production app and uploads it.
4. In App Store Connect, under TestFlight, wait for Apple to process the build.

The build number is `YYYYMMDDNN`: the date, then the count of uploads that day from `01`. The script sets it, and after an upload it pushes the git tag `ios-build-<number>`, which shows the commit of each build. Uploads made another way are not counted.

The version (`MARKETING_VERSION` in `Config/App.xcconfig`) changes by hand.

`apps/ios/scripts/testflight.sh --no-upload` builds the archive and uploads nothing.

For the App Store, submit a build that is already on TestFlight. External testers need Apple's beta review first: give a description, a feedback email, a privacy policy URL and an email and password sign-in with sample data.

## Usage data
Only production builds send events and session replay to PostHog. `scripts/configure.sh production` takes the public key, and every other address, from the desktop app's `apps/desktop/src/build-config.json`. `App/Common/Analytics.swift` is the only file that knows PostHog, and `docs/analytics.md` lists the events.
