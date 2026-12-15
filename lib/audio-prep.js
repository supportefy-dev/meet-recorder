// Audio preparation for the AI copies: stereo to mono, decimation to the piece sample rate, and
// the rule that cuts the stream into standalone pieces of about a minute. Pure functions and
// small state machines only, so the cut rule and the timing can be node-tested without a real
// AudioContext. Piece times count only the samples pushed, so a paused recording (whose writers
// push nothing) yields times in recording time with the pauses left out.
(function (root, factory) {
  const mod = factory();
  root.MeetRecorderAudioPrep = mod;
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function downmix(left, right) {
    const mono = new Float32Array(left.length);
    if (!right || right === left) {
      mono.set(left);
      return mono;
    }
    for (let index = 0; index < left.length; index += 1) mono[index] = (left[index] + right[index]) / 2;
    return mono;
  }

  function rms(samples) {
    if (!samples.length) return 0;
    let energy = 0;
    for (let index = 0; index < samples.length; index += 1) energy += samples[index] * samples[index];
    return Math.sqrt(energy / samples.length);
  }

  // Windowed-sinc low-pass (Hamming) with unity gain at DC, cut at 90% of the output Nyquist.
  function lowPassTaps(factor) {
    const length = 8 * factor + 1;
    const middle = (length - 1) / 2;
    const cutoff = 0.45 / factor;
    const taps = new Float64Array(length);
    let sum = 0;
    for (let n = 0; n < length; n += 1) {
      const x = n - middle;
      const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
      const window = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (length - 1));
      taps[n] = sinc * window;
      sum += taps[n];
    }
    for (let n = 0; n < length; n += 1) taps[n] /= sum;
    return taps;
  }

  // Streaming decimator: low-pass, then every factor-th sample. Only whole ratios are allowed,
  // because that is what keeps the encoder from resampling (see config.ai.pieceSampleRate).
  function createDownsampler(inputRate, outputRate) {
    const factor = inputRate / outputRate;
    if (!Number.isInteger(factor) || factor < 1) {
      throw new Error(`AI copies need a whole sample rate ratio, got ${inputRate} Hz to ${outputRate} Hz.`);
    }
    const taps = lowPassTaps(factor);
    let history = new Float32Array(taps.length - 1);
    let consumed = 0;
    let nextInput = 0;

    function push(input) {
      const work = new Float32Array(history.length + input.length);
      work.set(history);
      work.set(input, history.length);
      const workStart = consumed - history.length;
      const lastInput = consumed + input.length - 1;
      const count = nextInput > lastInput ? 0 : Math.floor((lastInput - nextInput) / factor) + 1;
      const output = new Float32Array(count);
      for (let k = 0; k < count; k += 1) {
        const position = nextInput - workStart;
        let sum = 0;
        for (let j = 0; j < taps.length; j += 1) sum += taps[j] * work[position - j];
        output[k] = sum;
        nextInput += factor;
      }
      history = work.slice(work.length - history.length);
      consumed += input.length;
      return output;
    }

    return { factor, push };
  }

  // Cuts at the end of the first quiet buffer once the piece is at least minSec long, and always
  // at exactly maxSec (splitting the buffer there). push and finish return events in order:
  // { type: 'data', samples } to encode into the current piece, and { type: 'cut', piece } when
  // the current piece is complete, piece being { index, startSec, durationSec, silent }. A piece
  // is silent when none of its buffers reached quietRms.
  function createPieceCutter({ sampleRate, minSec, maxSec, quietRms }) {
    const minSamples = Math.round(minSec * sampleRate);
    const maxSamples = Math.round(maxSec * sampleRate);
    let index = 0;
    let pieceStart = 0;
    let pieceSamples = 0;
    let pieceLoud = false;

    function cut(events) {
      events.push({
        type: 'cut',
        piece: { index, startSec: pieceStart / sampleRate, durationSec: pieceSamples / sampleRate, silent: !pieceLoud },
      });
      index += 1;
      pieceStart += pieceSamples;
      pieceSamples = 0;
      pieceLoud = false;
    }

    function push(samples) {
      const events = [];
      if (!samples.length) return events;
      const quiet = rms(samples) < quietRms;
      let rest = samples;
      while (pieceSamples + rest.length >= maxSamples) {
        const room = maxSamples - pieceSamples;
        if (room) events.push({ type: 'data', samples: rest.subarray(0, room) });
        pieceSamples += room;
        if (!quiet) pieceLoud = true;
        cut(events);
        rest = rest.subarray(room);
      }
      if (!rest.length) return events;
      events.push({ type: 'data', samples: rest });
      pieceSamples += rest.length;
      if (!quiet) pieceLoud = true;
      if (quiet && pieceSamples >= minSamples) cut(events);
      return events;
    }

    function finish() {
      const events = [];
      if (pieceSamples) cut(events);
      return events;
    }

    return { push, finish };
  }

  return { downmix, rms, createDownsampler, createPieceCutter };
});
