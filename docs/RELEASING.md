# Releasing Subtitly (maintainer notes)

## The update signing key: back it up now

Installed copies of Subtitly only install an update whose feed (`latest.yml`, `latest-linux.yml`) is signed with the
Subtitly release key. Its public half is built into the app (`UPDATE_PUBLIC_KEY` in `packages/app/src/updater.ts`); the
private half is **one file on the maintainer's PC**:

    secrets/update-signing-key.pem      (git-ignored; never in CI, never in a chat, never printed)

**If that file is lost, no installed copy can ever update itself again**: every user would have to download and install
a new version by hand, and that new version would carry a new key. If it leaks, anyone who can also upload to the
GitHub release can ship an "update"; replace the key at once (a new release with a new `UPDATE_PUBLIC_KEY`, signed with
the old key one last time while it is still trusted).

Back it up today, off this PC, in two places, for example:

1. a password manager entry (Bitwarden: a secure note with the file's text, or the file as an attachment);
2. a USB stick kept somewhere else, or an encrypted archive (7-Zip with AES-256 and a strong password) on a cloud drive.

Check a backup: copy it to another folder and run
`node tools/sign-release.mjs --public --key <copy>`: it must print the same key as `UPDATE_PUBLIC_KEY`.

## A release, step by step

1. Everything committed, `npm test` green, the last full build done (`npm run build` at the root bumps `version.json`
   to the version you release, for example 0.2.5). `CHANGELOG.md` has a `## 0.2.5` section, or the `## 0.2` section
   covers it: its first plain line is the "Updated to v0.2.5" note in the app, the whole section is the release text.
2. Export the public tree from the private working repository and push it (the private repository's `export/` folder).
3. Tag the public repository: `git tag v0.2.5 && git push origin v0.2.5`. The release workflow builds and tests
   everything on fresh GitHub runners (tests, installer install/uninstall, upgrade from the previous release, a real
   self-update of the installed app) and creates a **draft** release with the installers, the update feeds, the
   extension zip and `SHA256SUMS.txt`.
4. On the maintainer's PC: `node tools/sign-release.mjs --release v0.2.5`. It downloads the draft's `latest.yml` and
   `latest-linux.yml`, signs them, checks the signatures with the key the app pins, uploads `latest.yml.sig` and
   `latest-linux.yml.sig`, adds them to `SHA256SUMS.txt`, and publishes the release. Drafts are invisible to installed
   copies, so none of them ever sees the release unsigned. Nothing else is needed: there is no browser store and no
   Firefox add-on to sign. On Windows every browser, Firefox included, works through the app's overlay; the optional
   extension for Chromium browsers is the zip the workflow builds, and the app installs it from its own folder.
5. Within six hours every installed copy that has "Update automatically" on downloads it in the background and installs
   it when it quits.

## FFmpeg: the pinned build and its release assets

The app ships one FFmpeg build (ffmpeg + ffprobe, an LGPL build of
[BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds)) for Windows and Linux. The version, the four files and
their SHA-256 are written in `packages/app/scripts/fetch-ffmpeg.mjs` (`FFMPEG`). BtbN's autobuild links disappear after
a while, so the files live in a prerelease of this repository named after the version, `deps-ffmpeg-<version>`
(today `deps-ffmpeg-8.1.3`):

- `ffmpeg-<version>-win64-lgpl-shared-<branch>.zip` and `ffmpeg-<version>-linux64-lgpl-shared-<branch>.tar.xz`, what the
  build fetches (`npm run build` at the root, or `node packages/app/scripts/fetch-ffmpeg.mjs`) and checks;
- `ffmpeg-source-<version>.tar.gz`, the exact FFmpeg source tree, and `ffmpeg-build-info.txt`, the build scripts'
  commit and each platform's configuration: the release workflow attaches both to every Subtitly release, which is how
  the LGPL source offer is met (THIRD-PARTY-NOTICES.md points at them).

**Before the first tag of a repository** (and after a change of FFmpeg version), create that prerelease there with the
same four files. Mark it a **prerelease**: the app's updater and the stable `releases/latest/download/...` links follow
the newest *non-prerelease*, which must stay a Subtitly release. From the copy in the repository you build from
(`<your-repo>` below; a fork has its own):

    gh release download deps-ffmpeg-8.1.3 --repo <your-repo> --dir F:\some\scratch\ffmpeg-deps
    gh release create deps-ffmpeg-8.1.3 F:\some\scratch\ffmpeg-deps\* --repo PreskoBB/subtitly --prerelease --title "FFmpeg 8.1.3 (build dependency)" --notes "The FFmpeg build Subtitly ships, and its source. Not a Subtitly release."

To move to a newer FFmpeg: pick an LGPL build of a release branch from BtbN (`*-lgpl-shared-*`), put its two archives,
the source tarball of the same commit and a new build-info file in a new `deps-ffmpeg-<version>` prerelease, update
`FFMPEG` (version, tag, names, SHA-256), run `npm test` (the stream tests run the bundled ffmpeg) and the installer check.

## The media-session reader

`resources/bin/subtitly-media-session.exe` (Windows; the overlay reads players with it) is compiled from
`native/media-session` on every build of the installer (`packages/app/scripts/build-media-session.mjs`, MSVC: the
GitHub Windows runner has it; locally Visual Studio Build Tools with C++ and a Windows SDK). The copy committed in
`native/media-session/bin` is for development only and never ships; the public repository has no binary of it at all.

Stable download links (they always point at the newest published release):

- Windows: `https://github.com/PreskoBB/subtitly/releases/latest/download/Subtitly-Setup.exe`
- Linux: `https://github.com/PreskoBB/subtitly/releases/latest/download/Subtitly-x86_64.AppImage`
- Chromium extension zip: `.../releases/latest/download/Subtitly-extension-chromium.zip`

## Testing an update feed of your own

A test copy can use a local feed and a key of its own (both together, never the key alone):

    node tools/sign-release.mjs --new-key --key F:\some\scratch\test-update-key.pem     (prints its public key)
    node tools/sign-release.mjs F:\feed\v0.2.6\latest.yml --key F:\some\scratch\test-update-key.pem
    set SUBTITLY_UPDATE_URL=http://127.0.0.1:8080/v0.2.6/
    set SUBTITLY_UPDATE_PUBKEY=<the printed public key>
    set SUBTITLY_UPDATE_NO_INSTALL=1        (on a PC that also has a real install: download and check, never install)

The release workflow's update test (`packages/app/scripts/update-e2e.mjs`) does exactly this with a throwaway key.
