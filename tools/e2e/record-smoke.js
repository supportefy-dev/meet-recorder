#!/usr/bin/env node
// End-to-end smoke test: loads the unpacked extension in real Chromium, records a fake Meet tab
// that plays a 440 Hz tone, stops, and checks the downloaded MP3 is audible all the way through.
//
// Needs a display and a sound server, because headless Chromium's tab capture returns silence:
//   pulseaudio --daemonize=yes --exit-idle-time=-1 && pactl load-module module-null-sink sink_name=fake
//   xvfb-run -a npm run e2e
// Set E2E_SAMPLE_RATE=44100 or 48000 before loading the sink (module-null-sink rate=...) to test
// a device rate; 44.1 kHz is the one that used to break free-tier MP3s.
//
// --allowlisted-extension-id lets tabCapture run without a real toolbar click (activeTab), so
// the service worker's own startRecordingOnTab() is driven directly. No network is used: the
// Meet URL is fulfilled locally by Playwright.
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');
const { chromium } = require('playwright');

const EXTENSION_DIR = path.resolve(__dirname, '..', '..');
const EXTENSION_ID = 'nkgclenbmbahogdndfjhemihefbegkfa'; // fixed by manifest.json "key"
const MEET_URL = 'https://meet.google.com/abc-defg-hij';
const RECORD_SECONDS = Number(process.env.E2E_RECORD_SECONDS || 8);
const FAKE_MEET = `<title>Fake Meet</title><script>
  const c = new AudioContext(); const o = c.createOscillator(); const g = c.createGain();
  g.gain.value = 0.5; o.connect(g).connect(c.destination); o.start();
  setInterval(() => c.state !== 'running' && c.resume(), 200);
</script>`;

function ffmpegMaxDb(file, start, duration) {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const result = spawnSync('ffmpeg', ['-hide_banner', '-ss', String(start), '-t', String(duration), '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  const match = /max_volume: (-?[\d.]+) dB/.exec(result.stderr);
  return match ? Number(match[1]) : null;
}

// chrome.downloads.download() from the extension does not raise Playwright's page "download"
// event, but Playwright still saves the file into downloadsPath, so wait for it there.
async function waitForDownload(dir, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const done = fs.readdirSync(dir).filter(name => !name.endsWith('.crdownload')).map(name => path.join(dir, name));
    const ready = done.find(file => fs.statSync(file).size > 0);
    if (ready) {
      await new Promise(resolve => setTimeout(resolve, 500));
      return ready;
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('no recording was downloaded');
}

(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-recorder-e2e-'));
  const downloads = path.join(work, 'downloads');
  fs.mkdirSync(downloads);
  const context = await chromium.launchPersistentContext(path.join(work, 'profile'), {
    channel: 'chromium',
    headless: false,
    acceptDownloads: true,
    downloadsPath: downloads,
    viewport: { width: 420, height: 720 },
    args: [
      `--disable-extensions-except=${EXTENSION_DIR}`,
      `--load-extension=${EXTENSION_DIR}`,
      `--allowlisted-extension-id=${EXTENSION_ID}`,
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const failures = [];
  try {
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker');
    console.log(`extension loaded: ${worker.url()}`);

    await context.route('https://meet.google.com/**', route => route.fulfill({ contentType: 'text/html', body: FAKE_MEET }));
    const meet = await context.newPage();
    await meet.goto(MEET_URL);
    await meet.bringToFront();

    const started = await worker.evaluate(async url => {
      const [tab] = await chrome.tabs.query({ active: true });
      try {
        // Without the "tabs" permission tab.url is hidden; the popup gets it through activeTab.
        await startRecordingOnTab({ ...tab, url, title: 'Fake Meet' });
        return 'ok';
      } catch (error) {
        return error.message;
      }
    }, MEET_URL);
    if (started !== 'ok') throw new Error(`recording did not start: ${started}`);
    console.log(`recording ${RECORD_SECONDS}s...`);
    await meet.waitForTimeout(RECORD_SECONDS * 1000);

    const popup = await context.newPage();
    const pageErrors = [];
    popup.on('pageerror', error => pageErrors.push(error.message));
    await popup.goto(`chrome-extension://${EXTENSION_ID}/popup.html`);
    await popup.waitForTimeout(800);
    const audioStatus = await popup.locator('body').innerText();
    if (!/Capture signal is healthy/.test(audioStatus)) failures.push('popup did not report a healthy capture signal');
    await popup.screenshot({ path: path.join(work, 'popup-recording.png') });

    const stopped = await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'STOP_RECORDING' }));
    if (!stopped?.ok) throw new Error(`stop failed: ${JSON.stringify(stopped)}`);
    const file = await waitForDownload(downloads, 15000);
    const header = fs.readFileSync(file).subarray(0, 2);
    if (!(header[0] === 0xff && (header[1] & 0xe0) === 0xe0)) failures.push('download is not an MP3 stream');
    if (pageErrors.length) failures.push(`popup errors: ${pageErrors.join('; ')}`);

    const checks = [];
    for (let start = 0; start < RECORD_SECONDS - 1.5; start += 2) checks.push(start);
    const levels = checks.map(start => [start, ffmpegMaxDb(file, start, 1.5)]);
    if (levels.every(([, db]) => db === null)) {
      console.log('ffmpeg not found: skipped the loudness check');
    } else {
      for (const [start, db] of levels) {
        console.log(`  ${start}s: max ${db} dB`);
        if (db === null || db < -40) failures.push(`silent audio at ${start}s (${db} dB)`);
      }
    }
    console.log(`artifacts: ${work}`);
  } finally {
    await context.close();
  }
  if (failures.length) {
    console.error(`FAIL\n- ${failures.join('\n- ')}`);
    process.exit(1);
  }
  console.log('PASS');
})().catch(error => {
  console.error('FAIL', error);
  process.exit(1);
});
