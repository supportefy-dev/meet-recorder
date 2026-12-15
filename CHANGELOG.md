# Changelog

All notable changes to Recorder for Google Meet™ are listed here. Versions follow the extension's `manifest.json`. Download any version from [Releases](https://github.com/supportefy-dev/meet-recorder/releases).

## [4.5.5] - 2026-12-15

### Changed

- **Include my mic** is now on by default, so your own voice is in the recording unless you turn it off. The first time, the call starts recording right away and Chrome then asks once for the microphone; the mic joins the running recording. Turning it off is remembered.
- The recording notice and the privacy policy now say the mic is included by default and how to turn it off.

## [4.5.4] - 2026-12-15

### Changed

- A new look for the popup, Settings and the microphone page, with automatic dark mode. The popup now fits on screen in every state, with larger text and real icons.
- One main button: **Start recording** turns into **Stop and save** in place. While recording, **Add my mic** and **Pause** sit in a small row underneath.
- A live waveform and a clear "Hearing the call" status replace the three level meters.
- Free recordings show how much of the 40 minutes is left, and the bar turns amber in the last 5 minutes.
- Pro features open a short Pro sheet inside the popup instead of a new tab, so you never leave your Meet call mid-recording.
- On Settings, free users see Recorder Pro first, and a small "Saved" note confirms every change.

### Added

- If the active tab is not a Google Meet call, the popup says so before you press anything and offers **Open Google Meet**.
- After saving, the popup shows the file name, length and size, with **Show in folder** and **New recording**. It also tells you when your mic was off, so your own voice is not in the file.
- **Include my mic** lets you turn your microphone on before you start recording.
- When the start and stop keyboard shortcut is set in Chrome, the main button shows it.

### Fixed

- Free MP3 recordings (64 kbps) went silent after the first half second on computers whose audio output runs at 44.1 kHz. The recorder now always processes audio at 48 kHz, so every MP3 and WAV quality keeps the full recording on any audio device.
- Short recordings no longer report their size as "0.0 MB".

## [4.5.3] - 2026-12-03

### Changed

- The early bird offer is closed, so the Settings page no longer offers free Pro keys by email. Keys already claimed keep working and never expire. Pro stays a one-time $4.99 purchase.
- The store name is now **Recorder for Google Meet™: Record Meet Audio & Video (MP3, MP4)**, with a summary and listing copy that say what it records and what Pro adds. The toolbar and popup keep the short name.

## [4.5.2] - 2026-11-26

### Changed

- The extension's short description now says video recording is part of Recorder Pro, matching the store listing. No change to how the extension works.

## [4.5.1] - 2026-11-18

### Fixed

- Recordings failed to start with "Extension storage is not available." The recorder engine now reads your settings and Pro license through the extension's background worker, so saved recording settings also take effect again.
- The Settings page can scroll down to the Recorder Pro card again.

## [4.5.0] - 2026-09-30

### Added

- Recorder Pro, a one-time $4.99 upgrade: unlimited recording length, video as WEBM or MP4, MP3 at 128 or 192 kbps and lossless WAV, muting or switching the recording mic mid-recording, separate Meet-only and mic-only files, pause and resume, a file name template with a Downloads subfolder, and a start/stop keyboard shortcut (Alt+Shift+R).
- A Settings page for recording options and the Pro license. Keys are checked offline on your computer; nothing is sent anywhere.
- Early bird: the first 100 people who claim get a free Pro key by email; keys never expire.
- A one-time recording notice in the popup, before the first recording, covering what is captured and that everyone's consent is your responsibility.

### Changed

- The free tier records audio (MP3, 64 kbps) up to 40 minutes per recording; a recording that reaches the limit is saved automatically, with warnings at 35 and 39 minutes. The recording mic can still be enabled for free.
- The popup footer now links to Settings and GitHub; the donation link moved to the Settings page.
- Renamed from Meet Recorder to Recorder for Google Meet™, with a non-affiliation notice and seller identification, to comply with Chrome Web Store trademark and disclosure policy.

## [4.4.7] - 2026-09-30

### Changed

- Renamed from Google Meet Recorder to Meet Recorder.
- The extension now keeps the same ID in every future version, so loading a newer folder keeps your saved settings. Coming from 4.4.6 or earlier, the ID changes once and the saved microphone choice does not carry over.
- Rewrote the README with a quick start, features, screenshots, browser support, known limitations, and permissions.

### Added

- The popup footer is visible again, with **Donate** and **GitHub** links.
- [Privacy policy](PRIVACY.md): nothing is collected, and recordings never leave your computer.

## [4.4.6] - 2026-08-09

### Added

- A compact **GitHub** link in the popup privacy footer, opened in a new tab with safe external-link attributes.

## [4.4.5] - 2026-08-09

First public release.

- Record Meet audio directly to compact 64 kbps MP3 files.
- Record Meet video with mixed tab audio to WEBM.
- Enable, mute, unmute, and switch the recording microphone independently of Google Meet.
- Monitor Meet, microphone, and final recording levels live.
- Keep recording when the extension popup is closed.
- Process and save everything locally, with no account or cloud upload.

[4.4.7]: https://github.com/supportefy-dev/meet-recorder/releases/tag/v4.4.7
[4.4.6]: https://github.com/supportefy-dev/meet-recorder/releases/tag/v4.4.6
[4.4.5]: https://github.com/supportefy-dev/meet-recorder/releases/tag/v4.4.5
