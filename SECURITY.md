# Security

## Reporting a problem

Please report security problems privately, not in a public issue: on GitHub, open
[PreskoBB/subtitly](https://github.com/PreskoBB/subtitly), go to **Security > Report a vulnerability** and describe what
you found and how to reproduce it. You will get an answer within a week. Please give a reasonable time to ship a fix
before you publish details.

Supported: the newest release. Subtitly updates itself, so fixes reach installed copies through the normal update.

## What Subtitly runs on your PC

Subtitly is a desktop app (Electron) with a small local server that its own window, the browser extension and the VLC
scripts talk to. It needs no administrator rights and installs for the current user only.

### The local server

- It listens on **127.0.0.1 only** (port 47123 by default), never on your network.
- Every request must name `127.0.0.1`, `localhost` or `[::1]` with that port as its `Host`, so a web page cannot reach it
  through DNS rebinding.
- A request whose `Origin` is a web site is refused. The server sends no CORS headers to web pages, so another site can
  neither call it nor read its answers.
- Every `/api/*` call except `/api/ping` needs the header `X-Subtitly-Token`: a random token the app makes anew every
  time it starts. The app's own windows get it from the app itself (its main process adds it to their requests to the
  server); no page and no other answer of the server ever contains it, so a program or a browser add-on that fetches the
  app's page gets neither the token nor your settings or history. The token is also written to the app's data folder
  (`%APPDATA%\Subtitly\token` on Windows, a folder only your Windows account can read) for the app's companions on
  your PC: the VLC scripts read it there.
- The browser extension is the one caller without the token: `/api/ext/*` answers only an `Origin` of
  `chrome-extension://<id>` for the extension ids the app knows. Every Firefox add-on (`moz-extension://`) is refused:
  there is no Firefox add-on, and Firefox goes through the overlay like every browser. A web page cannot fake that
  header. What those routes can do is bounded: they never reveal the key or the token, and every paid step still needs
  the price shown and your yes, within your monthly limit.
- Addresses a web page hands over (a stream, a subtitle track) are checked before the app fetches them: no local or
  private network addresses (also after DNS and redirects), so a page cannot make the app reach into your network.

**What this does not stop.** A program that already runs on this PC under your account can read the token file, and
any program on this PC can send whatever `Origin` header it likes, so it can pose as the browser extension towards
`/api/ext/*`. Those routes stay bounded as described above: no key, no token, and paid steps need the price shown and
your yes, within your monthly limit. Talking to the extension through the browser's native messaging, which another
program cannot imitate, is planned for a later version.

### Your OpenRouter key

The key you connect (OAuth PKCE sign-in, or pasted) is stored in the app's data folder: on Windows encrypted with DPAPI
for your Windows account only (`openrouter.key`), on Linux base64 in a file only you can read (mode 0600). It is sent to
`openrouter.ai` and nowhere else, never written to logs (the log masks anything that looks like a key), and removed when
you press "Disconnect".

### Pages and links

The app's window shows the app's own pages only. Every other page (OpenRouter's sign-in and credit pages, "Search
elsewhere", any link) opens in your own browser; only a plain `http(s)` address is handed over, never a file or another
program's protocol. The OpenRouter sign-in is the OAuth PKCE flow in your browser, which hands the key back to a one-time
address on 127.0.0.1 that answers "Connected, you can close this tab". No page inside the app gets the camera, the
microphone, notifications or any other permission.

### Links, VLC, right-click

Video links are read by yt-dlp; files are read by ffmpeg and ffprobe, all shipped with the app and run without a console
window. The right-click entry, "start with Windows" and the VLC scripts are registry values and files under your user
profile, written only when you switch them on and removed when you switch them off. Uninstalling removes the
right-click entry and "start with Windows"; to take the VLC scripts out of VLC too, switch VLC off in Settings first.

## How updates are verified

The app and yt-dlp update themselves. Both refuse anything that does not come from the people who make them, not only
files that are broken.

**The app.** Releases come from GitHub Releases of `PreskoBB/subtitly`. A checksum alone would prove only that the
installer matches the list next to it, and anyone able to write to the release could change both. So:

1. Each release's update feed (`latest.yml` on Windows, `latest-linux.yml` on Linux) is signed with the Subtitly release
   key, an Ed25519 key whose private half stays on the maintainer's PC (never in CI). The signature is the release asset
   `latest.yml.sig` / `latest-linux.yml.sig`.
2. Before downloading anything, the app fetches the feed and its signature itself and checks the signature against the
   public key built into the app (`packages/app/src/updater.ts`, `UPDATE_PUBLIC_KEY`).
3. The signed feed must name exactly the version, installer and SHA-512 the updater found.
4. The download (complete, or only the changed blocks) is then checked against that signed SHA-512 over the whole file
   before it can be installed.

A missing or wrong signature, or any mismatch: the version is not installed, one line goes to the app's log
(`helper.log`) and the window shows nothing alarming; later releases are checked as usual, and the refused one is
checked again when its feed changes or at the next start. Releases are created as
drafts and published only after they are signed, so an installed copy never sees an unsigned release.

The Windows installer itself is not code-signed yet (see `docs/CODE-SIGNING.md`): when you download it the first time,
Windows SmartScreen asks once ("More info" > "Run anyway"). Each release lists the SHA-256 of every file in
`SHA256SUMS.txt`.

**yt-dlp.** At most once a day the app looks for a newer yt-dlp release. It downloads `SHA2-256SUMS` and
`SHA2-256SUMS.sig` and checks the OpenPGP signature against yt-dlp's release key, which is built into Subtitly
(`packages/helper/src/ytdlp-signature.ts`, fingerprint `AC0C BBE6 848D 6A87 3464 AF4E 57CF 6593 3B5A 7581`). Only then
is the program downloaded, checked against that list, and test-run; only a newer version that passes all of this
replaces the one in use, and the copy that came with the installer stays as the fallback. The copy shipped in the
installer went through the same check when the installer was built.

## Building it yourself

Everything that ships is built from this repository by the release workflow (`.github/workflows/release.yml`); the
workflow installs, upgrades and updates the built app on a fresh Windows machine before a release is created. See
"Building from source" in the README.
