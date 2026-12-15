// The AI notes subscription as cached on this computer, and the one Pro decision every surface
// uses. chrome.storage.local holds { key, status } under config.ai.subscriptionStorageKey, where
// status is { active, plan, windowEnd, minutesUsed, minutesCap, checkedAt } from the last good
// status check. Pro is a valid offline BASH1- key or an active subscription checked within the
// offline grace period. isActive and pro are pure so the grace edges can be node-tested.
(function (root, factory) {
  const mod = factory();
  root.MeetRecorderSubscription = mod;
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const config = (typeof globalThis !== 'undefined' && globalThis.MeetRecorderConfig) ||
    (typeof require !== 'undefined' ? require('./config.js') : null);
  const DAY_MS = 86400000;
  // MRAI- plus 32 random bytes in base64url without padding.
  const KEY_BODY = /^[A-Za-z0-9_-]{43}$/;

  function isKey(text) {
    if (typeof text !== 'string' || !text.startsWith(config.ai.keyPrefix)) return false;
    return KEY_BODY.test(text.slice(config.ai.keyPrefix.length));
  }

  // The cached status, or null when there is no well-formed key next to it.
  function statusOf(record) {
    if (!record || !isKey(record.key) || !record.status || typeof record.status !== 'object') return null;
    return record.status;
  }

  // True when the last good check said active and it is no older than the offline grace period.
  // A check stamped in the future (clock moved back) does not count.
  function isActive(cache, now) {
    if (!cache || cache.active !== true) return false;
    const checkedAt = Number(cache.checkedAt);
    if (!Number.isFinite(checkedAt) || !Number.isFinite(now)) return false;
    const age = now - checkedAt;
    return age >= 0 && age <= config.ai.offlineGraceDays * DAY_MS;
  }

  function pro(licenseStatus, cache, now) {
    return Boolean(licenseStatus?.pro) || isActive(cache, now);
  }

  function storageArea(area) {
    if (area) return area;
    const chromeRef = typeof chrome !== 'undefined' ? chrome : null;
    if (!chromeRef?.storage?.local) throw new Error('Extension storage is not available.');
    return chromeRef.storage.local;
  }

  // Reads the cached status. area is any { get(keys) } store, e.g. the offscreen document's
  // service worker bridge; it defaults to chrome.storage.local.
  async function load(area) {
    const key = config.ai.subscriptionStorageKey;
    const stored = await storageArea(area).get(key);
    return statusOf(stored[key]);
  }

  // Calls listener(status) whenever another surface changes the cached subscription.
  function onChange(listener) {
    const chromeRef = typeof chrome !== 'undefined' ? chrome : null;
    if (!chromeRef?.storage?.onChanged) return () => {};
    const handler = (changes, area) => {
      const key = config.ai.subscriptionStorageKey;
      if (area !== 'local' || !(key in changes)) return;
      listener(statusOf(changes[key].newValue));
    };
    chromeRef.storage.onChanged.addListener(handler);
    return () => chromeRef.storage.onChanged.removeListener(handler);
  }

  return { isKey, statusOf, isActive, pro, load, onChange };
});
