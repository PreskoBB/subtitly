# Changelog

Subtitly's version is `major.minor.build`: every build of the 0.2 line is 0.2.N. A section headed with a full version
(`## 0.2.5`) is about that build only; the `## 0.2` section covers the whole line until the next one.

## 0.2.17

The right file from a Subs folder more often, with code from two people who use Subtitly.

- **Subs folders,** by SmallyBoii (pull request 23). A file next to the video comes before the ones in a folder. A file for
  two episodes ("S01E01-E02") is used for both. "HI" in a name means for the hard of hearing and not Hindi, "forced" is
  seen wherever it stands, and a word of the film's title is no longer read as a language.
- **Persian, Arabic, Urdu and Kurdish** are told apart by the letters Arabic does not have, so older Persian files and
  Arabic typed on a Persian keyboard are recognised too. The idea and the measurements are from alirexha (pull request 21).

## 0.2.16

Old files with two languages are read correctly again.

Two mistakes that came with 0.2.15, both reported by SmallyBoii within an hour.

- **Bulgarian or Russian and English in one old file** came out as gibberish, because the English words were counted for
  the Western encoding. Only lines with letters outside English count now. That also reads Greek, Polish, Czech, Turkish
  and the other languages next to English, which no version did, and Icelandic (issue 25).
- **The advert clean-up** deleted sentences such as "It was created by Walt Disney." near the start and the end of a
  film. A credit has to begin its line now. Betting adverts such as "Play now at 1xbet.com" are removed again (issue 26).

## 0.2.15

No more lines missing from the subtitles, and old files in more languages are read correctly.

Most of these were reported by SmallyBoii.

- **The advert clean-up removed real dialogue.** "I bought it on Amazon.com last week", "Release Andy right now!" and
  "He looked at me.To be honest" were taken for adverts and credits. An address in a sentence now stays, and a credit
  needs a name after it (issue 18).
- **Two subtitles at the same time.** When a sign or a second speaker was on screen together with another line, the first
  one was cut to 0.2 seconds. Both now stay, also in the browser extension, which showed only one of them (issue 16).
- **Old files in more languages.** Subtitle files in Greek, Polish, Czech, Slovak, Hungarian, Romanian, Croatian,
  Slovenian, Turkish, Lithuanian, Latvian, Hebrew and Arabic that are not UTF-8 are read with the right letters
  (issue 13). Old .sub, .ass, .ssa and .smi files next to a film, Bulgarian ones too, could not be read at all and now can.
- **Persian, Vietnamese, Estonian, Albanian, Lithuanian and Latvian** subtitles found online are no longer rejected as
  another language. Neither is Serbian in Latin letters (issue 17).
- **Film names on web pages.** "Free Guy" was searched for as "Guy", "The Watch" as "Netflix", and "Mission: Impossible -
  Fallout" without its second half and its year. Titles that are numbers (24, 9-1-1, 1917) work too (issue 19).
- **Japanese, Chinese, Hindi, Arabic and Urdu** subtitles made from the sound are split where a sentence ends, and
  Japanese has no space after its full stop (issue 20).
- **VLC:** F9 works every time, not only the first time (issue 15).
- **Quitting in the middle of a job:** the card over the video comes back after the next start (issue 4).
- **Get subtitles** asks yt-dlp only once about a kind of page it does not know. That saves 2 to 3 seconds on every other
  video of that site until the app is closed (issue 5).
- **Firefox:** subtitles can run early after a jump, because Firefox does not say when the picture goes on. Subtitly cannot
  see that, so it now says how to set it right: pause and play once (issue 2).

## 0.2.14

The right episode's subtitles, and films with a language in their title are found.

All four were reported by SmallyBoii.

- **A season with one Subs folder.** A video could get another episode's subtitles, because the first file in the right
  language was taken. Now only files of the same episode count, and files that name no episode ("2_English.srt") come
  after them. Next to the video, "Alien 3.en.srt" is no longer taken for Alien (issue 9).
- **Titles with a language or a word like Complete in them.** "The Italian Job" was searched for as "The", and "A Complete
  Unknown" as "A". Such a word is now part of the title when it stands before the year (issue 10).
- **The language of a file in a Subs folder** is read from the end of its name: "No.Time.to.Die.2021.en.srt" is English,
  not Norwegian, so Subtitly no longer offers a paid translation of subtitles that are already there (issue 11).
- **Lines in Chinese, Japanese and Thai** break between words: a Latin word in them stays whole, and a Thai letter keeps
  its marks (issue 12).

## 0.2.13

Old French, German and Spanish subtitle files are read correctly.

- **Subtitle files that are not UTF-8.** Files in French, German, Spanish, Italian, Portuguese, Swedish and other Western
  languages saved in the old Windows encoding were read as Cyrillic, so every accented letter came out wrong. Subtitly
  now looks at where those letters stand in the words. Bulgarian, Russian and Ukrainian files are read as before.
  Reported by SmallyBoii (issue 8).
- The app's window says "Fetching the sound" while the sound of a link or a page is downloaded, and "Listening" only
  once it is being listened to (issue 6).
- Setup: the Opera GX picture for "Load unpacked" shows which button to click (issue 7).

## 0.2.12

Subtitles from the sound for a video in any browser, the part you are watching first, and prices that hold.

This is the first release since 0.2.6. It brings everything listed under 0.2.7 to 0.2.11 below. The main changes:

- **From the sound, in any browser, Firefox included.** When no subtitles are found for a video on a web page, the
  card over the video offers to make them, with the price on the button. No browser extension is needed.
- **The part you are watching comes first.** For a video of ten minutes or more, subtitles start near where you are
  while the rest is still on its way.
- **"At most" is kept.** What you agree to pay is the limit on every path, also when a part fails. When a translation
  needs more, Subtitly asks before it starts.
- **Trying again** keeps the minutes that were already heard, and does not pay for them a second time.
- **Another episode at the same address** no longer gets the last episode's subtitles.

New in 0.2.12 itself:

- Security: a web page could offer a stream description (a DASH manifest) written to fill the computer's memory. The
  length of every address in it, and of all of them together, now has a limit, and such a page is refused.

## 0.2.11

Nobody pays and ends with nothing, and the app reads finished.

- **A translation is priced from its own text when the text says more than the film's length.** A talkative film
  has far more to translate than its length suggests; once the text exists its price comes from the text. When your
  yes no longer covers it, Subtitly asks before the translation starts, with the price of what is left; the lines
  already made stay over the video and one click finishes the rest. A found subtitle file is priced the same way. The
  price is never lower than the price by length.
- "This cost more than the price you agreed to" was not true: Subtitly stops before that. The message now says
  "Stopped at the price you agreed to", keeps what is done and offers to try again.
- **Trying again from another place in the film** gives you the part you are watching now first; minutes that an
  earlier try had heard are kept and not heard again.
- **A lost connection is called a lost connection.** When the page's video could not be reached, the card no longer
  says the page has no video; it says the sound could not be fetched and offers "Try again".
- Browser extension: work kept for a page now goes by the video's length as well as the address, so the next episode
  at the same address never gets the last one's subtitles.
- Settings: even spacing between headings and fields, one kind of arrow on folded parts, the extension card's lines
  start at the same edge; the extension guide's pictures show the control, not the empty page around it; Home no
  longer shows a button that can do nothing while nothing plays. Bulgarian wording read through and corrected.
- A screen asked for in the first moment after the start (Settings from the tray, while the window is still loading) no
  longer sends a person who finished the setup through it again.
- Minutes heard ahead whose cost the provider does not report count against your yes at the list price.

## 0.2.10

The price on the button holds on every path, and the minutes you are watching keep coming.

- **"At most" is kept everywhere.** The part of a film that is heard first now counts against your yes also when it
  fails half-way, and a translation stops instead of costing more than the button said (before, only the listening
  was held to it). What a failed or stopped translation had already paid is counted in the month.
- **The first lines come sooner and do not run out.** The part that is heard first is short (three minutes from where
  you are); the next eight minutes follow while the whole film is still on its way, so the subtitles stay ahead of
  you. The watched minutes are fetched before the rest of the film, and the card's count goes up as parts arrive.
- Minutes that were heard before a job failed (the stream could not be fetched) are kept: trying again does not hear
  or pay for them a second time.
- **Another episode at the same address is another video.** On a site that changes the episode without changing the
  address, the second episode could get the first one's subtitles. Subtitly now also goes by the video's length.
- A price question you answered leaves the Recent list (it used to stay as "Waiting for your OK" next to the finished
  subtitles), and the list follows what happens while the window is open.
- A video you right-click before the setup is finished gets its screen when the setup is done.
- The offer says what you get: "The part you are watching shows first, then the rest."

## 0.2.9

A long film gets subtitles for the minutes you are watching first, and more videos get an offer at all.

- **From where you are, not from the start.** For a video of ten minutes or more, Subtitly now fetches and listens first
  to the part you are watching (from a little before where the video is, eight minutes ahead) and shows it over the
  video, while the whole film is still on its way. Before, nothing showed until the whole film's sound had been
  fetched, and then it was the first five minutes, wherever you were. Those minutes are listened to and translated
  once: the rest of the job goes around them.
- **A player that does not say how long the video is** used to get no offer. Now the card has *From the sound · see
  the price*: Subtitly looks at the page once (free, nothing is listened to), finds the video's length there and shows
  the usual price; only a click on that price starts anything paid.
- **A site that names its video differently from its tab** (an episode's name under the series' tab) used to get no
  subtitles from the page and no sound, and the card said "keep the tab in front" although it was. The address in
  front is now read as a guess and used only when the video found there is as long as the one that plays; when it is
  not, nothing is listened to and the card says to bring the video's tab in front. The card names the site before you
  click ("Uses the tab in front: example.com"), and the click counts for that site only: when another one is in front by
  then, it is not opened and the card asks again.
- Fixed: an ended live stream whose recording is not available was called "too long"; it is "not available" now.
- Fixed (browser extension): a caption file named `.asr.srt` was read as a language called "asr" and its English text
  offered for a paid translation into English; a seek bar's thumbnail file was listed as subtitles.
- PRIVACY.md names every place a title or a link goes: the card's "Search elsewhere" (DuckDuckGo), the hosts subtitle
  files are downloaded from, the one subtitle site without an encrypted address, and when a link from a playing tab is
  kept in History.

## 0.2.8

Subtitles from the sound for a video in any browser, Firefox included: when none are found for free, the card offers to make them, with the price on the button.

- **The sound of any page, no extension.** When a video plays in a browser and no subtitles are found for it, the card
  now offers *Make them from the sound*, with its price ("about X, at most Y"). The price comes from the video's length
  as the player reports it, so it is there at once. After your click Subtitly opens the page a second time, in its own
  hidden and muted window, finds the video's stream there (HLS, DASH or a video file, also inside a frame of another
  site), listens to it and translates. Until now this needed the browser extension, so Firefox never got it.
- **One click away wherever you could end up without subtitles:** when nothing is found, in the list of other files,
  after "No" and "Wrong subtitles?", on the Home page's "Playing now" and in the tray menu.
- **Only the video you are watching.** A stream is listened to only when it is as long as your video. An advert before
  the film, a trailer or another video on the page is never listened to, and nothing is paid for it.
- **The first minutes show while the rest is made** (videos of ten minutes or more), as for files in VLC.
- **The card says what it is doing:** opening the page, fetching the sound, listening, translating, with a Stop button.
  Stop ends it; nothing more is paid.
- **When the sound cannot be had, the card says why in one sentence** and what to do next: the video is protected
  (DRM), the page wants a sign-in or a "not a robot" check (Subtitly never does either), the page has no video it can
  read, it played another video, it did not open, it is on your home network, or it is a live stream. When this
  month's limit is what stands in the way, the card says so before you click, with what is left of it.
- The "Found in English. Translate them…?" card has a second button, *Wrong title*, that leads to the other files and
  to the sound.
- Fixed: a stream whose later pieces could not be fetched gave subtitles for the first part of the video only, with
  nothing said. It now fails with the stream message and can be tried again (the extension's jobs too).
- **A slow player is waited for:** up to a minute while the page is still loading, with a Stop button all the time.
- Privacy: the hidden window has none of your cookies or sign-ins, keeps nothing, and its page cannot reach this PC or
  your home network (WebRTC included). The page's address is used for that one job and is not written to the history or the log. See
  PRIVACY.md and SECURITY.md.

## 0.2.7

The "Need subtitles?" card stays quiet on YouTube in every Firefox, and an ignored card comes back.

- Firefox with more than one profile adds the profile's name to its window title, and Subtitly then did not recognise
  YouTube and other video sites. It does now, in private windows too. While such a video plays in a tab that is not in
  front, the card waits until it can tell which site it is.
- A card nobody answered no longer counts as a "no": it comes back when the video is played or opened again, three times
  at most. Its x still means no for that video.
- A video whose length the player reports late (a slow stream, an ad first) gets its card as soon as the length is known.
- A paused video in one browser no longer keeps the card away from a video that plays in another.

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
