# Changelog

Subtitly's version is `major.minor.build`: every build of the 0.2 line is 0.2.N. A section headed with a full version
(`## 0.2.5`) is about that build only; the `## 0.2` section covers the whole line until the next one.

## 0.2 — first public release

Subtitly now updates itself quietly from GitHub, and so does its copy of yt-dlp.

### New

- **Automatic updates.** The app checks GitHub Releases about 30 seconds after it starts and every 6 hours, downloads a
  new version in the background (never while it is making subtitles) and installs it when you quit it, or at its next
  start. The tray shows "Restart to update" when one is ready; after an update a short "Updated to vX" note says what
  changed. Settings > Updates: "Update automatically" (on by default), "Check now" and the version you have.
- **Signed updates.** An update is only taken when its release feed carries a valid signature of the Subtitly release
  key, and the download must match the SHA-512 in that signed feed.
- **yt-dlp stays current.** Video sites change every few weeks and the link tool that reads them has to follow. At most
  once a day Subtitly fetches the newest yt-dlp release in the background, checks that its SHA-256 list is signed by
  yt-dlp's own release key and that the download matches it, test-runs it, and uses it from then on; the copy that came
  with the installer stays as the fallback.
- **Linux AppImage** next to the Windows installer, with the same automatic updates.
- **Free without an account.** The first-run setup can be finished without an OpenRouter account: subtitles that
  already exist (next to the video, on the page or in the online search) are free; making them from the sound needs
  your own OpenRouter key and always shows the price first.
- **Subtitles over any player and any browser (Windows 10 and 11).** With *Get subtitles for what's playing* in the
  tray, or *Offer subtitles when a video plays* on, Subtitly offers subtitles in a small card when a video plays in any
  browser (Firefox included) or app and, after your click, shows them in its own window over the video, following play,
  pause and seeking. No extension needed. The card comes by itself once per video, for videos of 20 minutes or more
  (Settings changes the length), on video sites like YouTube only when you switch that on, and never for a site or app
  you answered "Don't offer for …". It makes nothing before you click.
- **A monthly limit from the start.** A new install starts with a limit of €5 a month, shown in the setup's OpenRouter
  step and in Settings, where you change or remove it. Reaching it stops a job before anything is spent, with a plain
  message and a way to Settings.

### Changed

- Browsers: the overlay above is the way for every browser, Firefox included. The extension for Chrome, Edge, Brave,
  Opera and Vivaldi is an optional extra that the app installs from its own folder; there is no Firefox add-on and
  nothing to get from a browser store.
- Windows: the app now installs into `%LOCALAPPDATA%\Programs\Subtitly`. An existing 0.1 install is moved there by the
  new installer: one entry in Apps & features, the right-click entry, "start with Windows" and the VLC scripts point at
  the new place, and your settings, key and history stay.
- Uninstalling also removes the right-click entry and the "start with Windows" entry.
- First-run setup: one way forward on every step ("Skip for now" while nothing is connected), the step counter counts
  only the steps shown, and the VLC item starts off when VLC is not installed.
- Linux: the app's data lives in `~/.config/Subtitly`.
- FFmpeg, which reads the sound of videos, is now one current release on Windows and Linux (FFmpeg 8.1.3, an LGPL
  build) instead of two older programs; every release carries its exact source next to the downloads.
- If the app cannot start (for example another program uses its port), it says so in one plain message and quits,
  instead of staying in the background with no window.
- A video that a page streams from an address inside your home network, or a stream that is live or protected, now
  gets a plain message saying why Subtitly can't listen to it, instead of a general error.
- Pages that are not Subtitly's own (OpenRouter's sign-in and credit pages, "Search elsewhere", any link) open in your
  own browser instead of a window inside the app, and no page inside the app gets the camera, the microphone or any
  other permission.
- The local access token is new at every start and never part of a page: only the app's own windows get it.
- German uses the formal "Sie" throughout.

### Fixed

- Language names inside a sentence are written the way the language writes them ("субтитри на английски", not
  "Английски"); they are capitalised only on their own or at the start of a sentence.
- When subtitles were found, the job's steps say what was found instead of "Reading the film".
- At the window's smallest size the header and Settings fit without scrolling sideways, in every language.
- The Bulgarian build line shows the month's name ("21 ноември"), not its number.
- Settings greys out the VLC options while VLC is switched off, as the setup does.
- An update whose feed did not check out is tried again when its feed changes or at the next start, not refused for good.

## 0.1.7 — 2026-10-18

The last private build: real-use acceptance on Windows with real VLC, Firefox and OpenRouter runs.
