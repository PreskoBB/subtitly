# Subtitly privacy policy

Last updated: 20 December 2026. Applies to Subtitly 0.2 and later: the desktop app (Windows, Linux), its browser
extension and its VLC scripts.

**In short:** Subtitly runs on your computer. It has no account, no server of its own and no telemetry: nobody behind
Subtitly sees what you watch. It sends something out only to do what you asked: to find existing subtitles, to make
new ones with your own OpenRouter account, to read a video link you gave it, and to check for its own updates.

## What leaves your computer, and to whom

| When | What is sent | To whom |
|---|---|---|
| You make subtitles **from the sound** (always after you saw the price and said yes) | The video's audio track, compressed, and the language you want | [OpenRouter](https://openrouter.ai), under **your own** OpenRouter key; OpenRouter passes it to the speech-recognition model shown in Settings (by default ElevenLabs Scribe) |
| You make subtitles **in another language** (translation; price first, your yes, unless you switched on "Translate found subtitles without asking", off by default, up to the amount per film you set) | The subtitle text (the lines and their timing), the source and target language | OpenRouter, under your key; OpenRouter passes it to the translation model shown in Settings (another model only when that one fails and you accept its price) |
| The app shows prices (at most once a day) | Nothing about you: a plain request for OpenRouter's public list of model prices, without your key | OpenRouter (`openrouter.ai/api/v1/models`) |
| You connect OpenRouter, or the app shows your credit | The sign-in (OAuth with PKCE, in your own browser; the key comes back to the app on `127.0.0.1`); then requests for your key's credit and month's spending | OpenRouter |
| The app looks for **existing subtitles** (free, before anything paid) | The video's title and year, season and episode, and the IMDb id when the app found one; for a file also its OpenSubtitles hash (a short fingerprint of the file's first and last 64 KB) and size. Never the file itself | OpenSubtitles (`rest.opensubtitles.org`; a subtitle file it offers is then downloaded from `dl.opensubtitles.org` or `www.opensubtitles.org`); the OpenSubtitles add-on and the title catalogue of Stremio (`opensubtitles-v3.strem.io`, `v3-cinemeta.strem.io`); Subsunacs (`subsunacs.net`); subs.sab.bz (`http://subs.sab.bz`: this site has no encrypted address, so the title searched there and the file it returns can be read on the network on their way); YIFY Subtitles (`yifysubtitles.ch`) |
| A title in another language or alphabet ("Матрицата") that the title catalogue above does not know needs its IMDb id | The title and the language of the page it came from, nothing else | Wikidata (`www.wikidata.org`), asked only when that catalogue found nothing |
| You paste a **video link**, or ask for subtitles on a web page | The link, to that site (yt-dlp reads the video's details, subtitles or audio from it, as a browser would) | The site the link points to |
| On a web page, when you press the extension's button | The page's address and title, how long the video is, the text of the page's own subtitle tracks, and the address of the video stream with the request headers the page's player uses for it (Referer, Origin, User-Agent and that site's cookies for the stream), so the app can read the stream like the player does | Subtitly on your own computer (`127.0.0.1`) only |
| The extension without the app (an OpenRouter key typed into the extension's own options) | The subtitle text to translate, after the price and your yes | OpenRouter, under that key |
| A YouTube page | The page's address, to read its captions (yt-dlp, site extractors only) | YouTube |
| "Offer subtitles when a video plays" (Windows; the setup asks, Settings switches it off) and "Get subtitles for what's playing" in the tray | Nothing before you click its offer: Subtitly reads the title and position that a player reports to Windows (its media controls) on your computer; it never records sound or the screen. After your click the title is searched like a file's (the row on existing subtitles above). In Firefox, Chrome and Edge, after you click Get subtitles or Yes, the app reads the playing tab's address once for that search; it is never written to the log. With that address the app asks the site for the video's own subtitles, as for a pasted link; when it uses them (or, on a video site yt-dlp reads, makes them from the sound through that link), the job in History keeps the link, as it does for a link you paste. For every other page the address stays in memory and is gone when the app closes. When no window is titled after the video (some sites name their video differently from their tab), the address of the tab in front is read as a guess and used only if the video found there is as long as the one that plays. The card names that site before the click that would open its page, and when another site is in front at the click, nothing of it is opened and the card asks again | The subtitle sites; the site of the playing tab |
| You click **Make them from the sound** for a video that plays in a browser (0.2.8; always after you saw the price), or **From the sound · see the price** when the player does not say how long the video is (0.2.9; the page is opened the same way to measure the video, nothing is listened to or sent to OpenRouter) | The app opens the page's address a second time, in a hidden, muted window of its own: a fresh visit without your cookies or sign-ins, so the site sees one more visitor from your IP address, with a plain Chromium browser instead of your own. The app then fetches the video's stream from the site, as the page's player does, and the sound goes to OpenRouter as in the first row. The window keeps nothing (no cookies, no cache) and is closed after at most a minute. The address is used for that one job: it is not written to the history or the log | The site of the playing tab and the sites its player loads from; OpenRouter |
| You click **Search elsewhere** on the card | The video's title and the language you want, as a web search, opened in a window of the app | DuckDuckGo (`duckduckgo.com`) |
| You cast to a TV | The video and its subtitles stream over your home network | Your Chromecast / Google TV |
| **Updates** (about 30 s after the start and every 6 hours; off in Settings > Updates) | A normal download request for the newest release's update list and, when there is a newer version, its installer | GitHub (`github.com`, the releases of `PreskoBB/subtitly`) |
| **yt-dlp updates** (at most once a day) | A normal download request for the newest yt-dlp release | GitHub (the releases of `yt-dlp/yt-dlp`) |

OpenRouter and the model providers handle what you send them under their own terms and privacy policies, and the
charges go to your OpenRouter account. You can see each request in your OpenRouter activity. Subtitly never sends your
key anywhere but OpenRouter.

GitHub, the subtitle sites and the sites of the links you open see your IP address, like any download or web page.

## What is never sent

- No telemetry, usage statistics, crash reports or advertising identifiers. Subtitly has no analytics of any kind.
- Your video files themselves (only the audio of a video you chose to make subtitles from, to OpenRouter).
- Your files' names or folders, your history, your settings.
- Anything from your microphone, your screen or your computer's sound: Subtitly never records them.

## What is stored on your computer

In the app's data folder (`%APPDATA%\Subtitly` on Windows, `~/.config/Subtitly` on Linux), readable by your user
account only:

- `settings.json`: your choices (languages, models, monthly limit, which integrations are on, update setting);
- `openrouter.key`: your OpenRouter key, encrypted with Windows DPAPI for your account (Linux: a file only you can read);
- `jobs.json` and `records/`: your history (which video, which language, how the subtitles were made, the cost). A job
  made from the sound of a page a browser plays keeps the video's title, never the page's or the stream's address;
- `cache/`: text only, the subtitles made and the words recognised, so the same video is never paid for twice;
- `spend.json`: what you spent per month, for the monthly limit; `prices.json`: the last public price list from
  OpenRouter;
- `helper.log` (past 1 MB it becomes `helper.old.log`): a technical log for troubleshooting (keys are masked);
  `crash.log` (capped the same way): errors the app caught instead of showing them; `token`: the local access token, a
  new one at every start; `update.json`: the update state (the version you had, a downloaded update);
- `overlay/` (only with "Offer subtitles when a video plays"): which videos you were already asked about and their subtitle timing
  correction, both under a salted fingerprint of the video, never its title (`answered.json`, `offsets.json`, `unfinished.json` for a video whose subtitles were being made, `salt`),
  and the subtitles found for a video you clicked; `settings.json` can hold the site or app names you chose with
  "Don't offer for …", and nothing else about what you play;
- `browser-extension/`: the copy of the optional browser extension that Chromium browsers load, kept up to date by the
  app.

Temporary audio for a job is written to `%LOCALAPPDATA%\Subtitly\work` (Linux: the system's temporary folder) and
deleted when the job ends. Updated copies of yt-dlp are kept in `%LOCALAPPDATA%\Subtitly\yt-dlp` (Linux:
`~/.local/share/subtitly/yt-dlp`), a downloaded app update in `%LOCALAPPDATA%\subtitly-updater`.
Finished subtitles are saved next to the video (or in `Videos\Subtitly` for links and web pages).

Uninstalling Subtitly keeps the data folder, so a reinstall picks up where you left off. To remove everything, delete
those folders. "Disconnect" in Settings deletes the key.

## Children

Subtitly is a general-purpose tool and collects no personal data from anyone.

## Changes

Changes to this policy ship with a new version and are listed in `CHANGELOG.md`. The current text is always at
https://github.com/PreskoBB/subtitly/blob/main/PRIVACY.md and on https://presko.dev/subtitly/privacy/.

## Contact

Questions: open an issue on https://github.com/PreskoBB/subtitly/issues. Security problems: see `SECURITY.md`.
