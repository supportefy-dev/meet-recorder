// Display formatting for the popup: pure functions, so the exact strings can be node-tested.
(function (root, factory) {
  const mod = factory();
  root.MeetRecorderFormat = mod;
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const pad = value => String(value).padStart(2, '0');

  function clock(seconds) {
    const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    const rest = total % 60;
    return hours ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${pad(minutes)}:${pad(rest)}`;
  }

  function elapsedSeconds(state, now) {
    if (!state?.recording || !state.startedAt) return 0;
    const end = state.paused && state.pausedSince ? state.pausedSince : now;
    return Math.max(0, (end - state.startedAt - (state.pausedAccumMs || 0)) / 1000);
  }

  function bytes(count) {
    const value = Math.max(0, Number(count) || 0);
    if (value < 1024 * 1024) return `${value ? Math.max(1, Math.round(value / 1024)) : 0} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
  }

  function baseName(path) {
    return String(path || '').split(/[\\/]/).pop();
  }

  function freeProgress(seconds, config) {
    const capSeconds = config.freeLimits.maxMinutes * 60;
    const left = Math.max(0, capSeconds - Math.floor(seconds));
    return {
      ratio: Math.min(1, Math.max(0, seconds / capSeconds)),
      warn: seconds >= config.freeLimits.warnMinutes[0] * 60,
      leftLabel: `${Math.floor(left / 60)}:${pad(left % 60)} left`,
    };
  }

  return { clock, elapsedSeconds, bytes, baseName, freeProgress };
});
