# Subtitly

**Watch anything in your own language.** Subtitly puts subtitles on any video: a file, a link, or whatever is playing in
your browser. Free and open source, for Windows and Linux.

![A film plays without subtitles. One click on Subtitly's card, and the line appears in Spanish, Japanese, Bulgarian, Persian and Greek.](docs/images/hero.webp)

<sub>Film: [Tears of Steel](https://mango.blender.org), (CC) Blender Foundation, CC BY 3.0; one shot, slowed down, with subtitles added.</sub>

[**Download for Windows**](https://github.com/PreskoBB/subtitly/releases/latest/download/Subtitly-Setup.exe) ·
[**Download for Linux**](https://github.com/PreskoBB/subtitly/releases/latest/download/Subtitly-x86_64.AppImage) ·
[What changed](CHANGELOG.md) · [Report a problem](https://github.com/PreskoBB/subtitly/issues)

## Why I made it

In October I wanted to show my father a YouTube video about AI, on our TV. He doesn't know English that well, so it needed
Bulgarian subtitles. I had an AI agent make them for that one video, and then again at twice the size, because he couldn't
read them.

That same evening I started Subtitly, so nobody has to do that by hand. It isn't only for Bulgarian and it isn't only for
my father: you pick your language once, and it works for whatever you watch.

## What makes it different

- **It looks before it makes.** Subtitles that already exist are found first, and that is free. AI runs only when there are
  none in your language.
- **You see the price first.** Nothing paid starts without your yes, and a job never costs more than the most it told you.
  Translating a 45-minute episode is about 3 cents.
- **It works where you watch.** On Windows it puts subtitles over any browser or player, with no extension. It also works
  from VLC, from a file and from a link.
- **It cares about small languages.** The app itself speaks 16 languages, and old subtitle files in Bulgarian, Greek,
  Polish, Turkish and many more are read with the right letters.
- **No tracking, and no Subtitly account or server.** The search asks the subtitle sites by the video's name. The AI steps
  send sound or text to OpenRouter, with your own key.

## Is it looked after?

Yes, by me, and people help. [@SmallyBoii](https://github.com/SmallyBoii) reported most of the bugs fixed in December and
wrote [one of the fixes](https://github.com/PreskoBB/subtitly/pull/23); the way Persian and Arabic are told apart comes from
[@alirexha](https://github.com/alirexha).

I build it with a lot of help from AI, so I lean on tests: bugs that people report get a test that fails before the fix and
passes after it. Every release is installed, upgraded and updated on a clean Windows machine, and built on Linux, before
anyone gets it. If your language comes out wrong, please [tell me](https://github.com/PreskoBB/subtitly/issues). That is what
I can't check myself.

## Download

| | |
|---|---|
| **Windows 10 / 11** | [Subtitly-Setup.exe](https://github.com/PreskoBB/subtitly/releases/latest/download/Subtitly-Setup.exe) |
| **Linux** (x86-64) | [Subtitly-x86_64.AppImage](https://github.com/PreskoBB/subtitly/releases/latest/download/Subtitly-x86_64.AppImage) |
| Any browser, Firefox included | nothing to install: on Windows the app shows subtitles in its own window over the video |
| Chrome, Edge, Brave, Opera, Vivaldi | optionally also the extension, which shows them inside the page: the app's setup walks you through it (it installs the extension from its own folder and keeps it current) |

All releases, with their checksums (`SHA256SUMS.txt`): https://github.com/PreskoBB/subtitly/releases

**Windows says "Windows protected your PC"?** The installer is not code-signed yet (it costs money; see
[docs/CODE-SIGNING.md](docs/CODE-SIGNING.md)), so SmartScreen does not know it. Click **More info**, then **Run anyway**.
This happens once: after that, Subtitly updates itself.

**Linux:** make the file executable and run it: `chmod +x Subtitly-x86_64.AppImage && ./Subtitly-x86_64.AppImage`.
Some distributions need `libfuse2` for AppImages. The AppImage updates itself too.

The installer needs no administrator rights: it installs for your user only, into
`%LOCALAPPDATA%\Programs\Subtitly`, and you remove it from Windows Settings > Apps.

## What it does

![The first-run setup of Subtitly](docs/images/setup-welcome.png)

The result is a normal `.srt` file next to your video (or shown over the web page), never burned into the picture.

- **A file:** right-click a video in Explorer > *Make subtitles with Subtitly*, drag it into the window, or press **F9**
  in VLC (Subtitly adds a small helper to VLC if you want it, and loads the finished subtitles into the playing film).
- **A link:** paste a video link (YouTube, Vimeo and the many other sites [yt-dlp](https://github.com/yt-dlp/yt-dlp)
  reads).
- **Any browser or player, no extension (Windows 10 and 11):** right-click the tray icon > *Get subtitles for what's
  playing*, or keep *Offer subtitles when a video plays* on (the setup asks; Settings changes it). Subtitly then offers
  subtitles in a small card when a video plays in any browser (Firefox included) or app and, after your click, shows
  them in its own window over the video. The card comes by itself for videos of 20 minutes or more (you change the
  length in Settings), on video sites like YouTube only if you switch that on, and never again for a video whose card you
  closed or a site or app you answered *Don't offer for …*. A card you ignored may come back when you play that video again. It makes nothing before you click.
  When no subtitles exist for the video, the card offers to make them from the sound, with the price on the button:
  Subtitly then opens the page a second time in a hidden window of its own, finds the video's stream and listens to it
  (not for protected videos, live streams or pages behind a sign-in). In a long video the part you are watching gets
  its subtitles first, within seconds; the rest of the film follows.
- **A web page, with the optional extension** (Chrome, Edge, Brave, Opera, Vivaldi): the extension finds the video on
  the page and shows the subtitles inside it.

For every video Subtitly tries the free ways first:

1. subtitles already next to the file, or offered by the page itself;
2. an online search of the subtitle sites by the video's name (and, for files, a fingerprint of the file), timed to the
   video's sound;
3. only if that finds nothing, it offers to make them, **with the price shown first**. Nothing paid runs without your
   yes (unless you switch on translating found subtitles without asking, up to an amount per film you choose), and the
   same video is never paid for twice.

Subtitly's interface speaks 16 languages; subtitles can be made in any language the AI models handle.

## What it costs

Subtitly itself is free and open source (MIT). Finding existing subtitles is free. Making new ones uses AI models
through **your own OpenRouter account** (pay as you go, in US dollars; you add credit there). Typical costs on the
shipped defaults, at OpenRouter's prices of November 2026 (the app reads the current prices once a day):

| What | Typical cost |
|---|---|
| Existing subtitles found (file, page or online search) | free |
| Translate existing subtitles, a 45-minute episode | about $0.03 (about €0.03) |
| Make subtitles from the sound, a 45-minute episode (listen + translate) | about $0.20 (about €0.17) |
| Make subtitles from the sound, a 2-hour film (listen + translate) | about $0.53 (about €0.45) |

The price for your video is shown before anything runs, with the most it can cost; a job never goes past that. When
a film turns out to have far more to translate than its length suggested, Subtitly asks again, with the price of what
is left, before it translates. A new install starts with a monthly limit of €5, which you can
change or remove in Settings.

## Privacy, in short

Subtitly runs on your computer and has no server or account of its own, and no telemetry. The audio of a video you
chose to make subtitles from, and subtitle text you translate, go to OpenRouter under your key. It never records your
PC's sound: the audio is always the video's own file or stream. The video's title (and a
file fingerprint) goes to the subtitle sites when it searches. Update checks go to GitHub. Details: [PRIVACY.md](PRIVACY.md).
How the app protects its local server, your key and its updates: [SECURITY.md](SECURITY.md).

## Updates

Subtitly checks GitHub Releases about 30 seconds after it starts and every 6 hours, downloads a new version in the
background (never while it is making subtitles) and installs it when you quit it. Settings > Updates: "Update
automatically" (on by default), "Check now". Every update is checked against a signature made with the Subtitly release
key before it is downloaded. The link tool yt-dlp keeps itself current the same way, at most once a day.

## How it works

```
 what's playing ──────┐
 browser extension ───┤                   ┌─ subtitles next to the file / on the page (free)
 VLC (F9) ────────────┼─▶ Subtitly app ───┼─ subtitle sites, timed to the sound (free)
 right-click ─────────┤   (127.0.0.1)     └─ OpenRouter, your key: speech-to-text, translation (paid, price first)
 drag / paste ────────┘
```

- `packages/app` is the desktop app (Electron): window, tray, the overlay over any player, installer, updates.
- `packages/helper` is the local server (127.0.0.1 only) and the job engine the window, VLC and the extension talk to.
- `packages/core` reads and writes subtitles, talks to OpenRouter, searches subtitle sites, times subtitles to the sound,
  and has a command-line tool (`subtitly`).
- `packages/extension` is the optional browser extension for Chromium browsers.
- `packages/vlc` holds the VLC Lua scripts.

## Building from source

You need Node.js 22 or newer and npm. On Windows, a current `ffmpeg` on the PATH lets every test run.

```
git clone https://github.com/PreskoBB/subtitly.git
cd subtitly
npm ci
npm run build:release        # core, helper, extension and the app bundle, for the version in version.json
npm test                     # every package's tests (no test spends money)
npm run app                  # start the app from source
```

The installer for your system (Windows: NSIS one-click; Linux: AppImage) goes to `dist-release/`:

```
node packages/app/scripts/fetch-ytdlp.mjs     # the newest yt-dlp, checked against its signed SHA2-256SUMS
cd packages/app && npx electron-builder --publish never
```

`npm run build` does the same as `build:release` but first counts the build number up (`tools/version.mjs`).
Releases are built, tested (install, upgrade from the previous release and a real self-update on a fresh Windows
machine) and published by `.github/workflows/release.yml`; see [docs/RELEASING.md](docs/RELEASING.md).

## Licence

MIT, see [LICENSE](LICENSE). The app ships Electron, FFmpeg (an LGPL build, run as separate programs; every release
carries its exact source), yt-dlp and a few npm packages under their own licences:
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
