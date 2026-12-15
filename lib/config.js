// The only home for Pro pricing, links, the license public key, the early-bird offer and the
// AI notes values. Read by license.js, settings.js, subscription.js, audio-prep.js, captions.js,
// ai-store.js, offscreen.js, service-worker.js, options.js and popup.js. Never duplicate a value
// from here.
(function (root, factory) {
  const config = factory();
  root.MeetRecorderConfig = config;
  if (typeof module !== 'undefined' && module.exports) module.exports = config;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const price = 4.99;
  const currency = 'USD';
  return Object.freeze({
    product: 'meet-recorder-pro',
    price,
    currency,
    paypalUrl: `https://www.paypal.com/paypalme/BashOM/${price.toFixed(2)}${currency}`,
    donateUrl: 'https://paypal.me/BashOM',
    repoUrl: 'https://github.com/supportefy-dev/meet-recorder',
    keyPrefix: 'BASH1-',
    formatVersion: 1,
    publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEPMsagPYeN2co6gKUxcYHg/FZqdF4e/tlg06QZWSG4iTuZkXP3vhfpvXVoD1QkBxek9eGviIHzeT6SSRaLu1lcA==',
    licenseStorageKey: 'license',
    settingsStorageKey: 'recordingSettings',
    earlyBird: Object.freeze({ open: false, seats: 100, claimEmail: 'bash@supportefy.com' }),
    freeLimits: Object.freeze({ maxMinutes: 40, warnMinutes: Object.freeze([35, 39]) }),
    ai: Object.freeze({
      // Set to the Worker's URL once it is deployed. Nothing calls it yet.
      apiBase: '',
      prices: Object.freeze({ monthly: 12, yearly: 120 }),
      monthlyMinutes: 600,
      trialMinutes: 30,
      askPerMeeting: 30,
      aiCopyHours: 24,
      captionsCoverage: 0.9,
      offlineGraceDays: 7,
      keyPrefix: 'MRAI-',
      subscriptionStorageKey: 'aiSubscription',
      installIdStorageKey: 'aiInstallId',
      dbName: 'meet-recorder-ai',
      dbVersion: 1,
      // AI copies: mono MP3 pieces of about a minute. lamejs silently encodes silence whenever it
      // has to resample by a non-integer ratio (48 kHz to the 22.05 kHz it picks for 32 kbps
      // mono), so audio-prep.js decimates to exactly pieceSampleRate first and lame never
      // resamples. See tests/audio-prep.test.js.
      pieceSampleRate: 16000,
      pieceBitrate: 32,
      pieceMinSec: 55,
      pieceMaxSec: 65,
      // RMS below this (about -54 dBFS) is a quiet buffer; a piece made only of quiet buffers is silent.
      quietRms: 0.002,
    }),
  });
});
