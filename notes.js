const config = MeetRecorderConfig;
const store = MeetRecorderAIStore;
const subscription = MeetRecorderSubscription;
const transcriptLib = MeetRecorderTranscript;
const jobs = MeetRecorderAIJobs;
const client = MeetRecorderAIApi.client();
const main = document.querySelector('#main');
const list = document.querySelector('#meetingList');
const toast = document.querySelector('#toast');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const HOUR_MS = 3600000;
const NOTE_HINTS = ['Finding decisions, owners and due dates', 'Matching each task to who said it', 'Checking every date against the transcript', 'Unknown owners and dates stay blank'];
const SUGGESTIONS = ['What was decided?', 'Who owns what, and by when?', 'What are the open questions?'];

const params = new URLSearchParams(location.search);
let recordings = [];
let selectedId = params.get('id');
let tab = 'notes';
let showLanguage = 'original';
let query = '';
const runs = new Map();
const errors = new Map();
const freshNotes = new Set();
let timers = [];
let subscriptionStatus = null;

const escapeHtml = text => String(text ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const later = (fn, ms) => { const id = setTimeout(fn, reduceMotion ? 0 : ms); timers.push(id); return id; };
const clearTimers = () => { timers.forEach(clearTimeout); timers = []; };
const timeChip = seconds => `<button type="button" class="time" data-at="${Math.floor(seconds)}">${transcriptLib.formatTime(seconds)}</button>`;

function say(text) {
  toast.textContent = text;
  toast.classList.add('on');
  clearTimeout(say.timer);
  say.timer = setTimeout(() => toast.classList.remove('on'), 2400);
}

function dateLabel(ms) {
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function clockLabel(ms) {
  return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function copyLeft(recording, now = Date.now()) {
  return Number.isFinite(recording.aiCopyExpiresAt) ? recording.aiCopyExpiresAt - now : -1;
}

function stateOf(recording) {
  if (runs.has(recording.id) || recording.job) return { cls: 'busy', label: 'Processing' };
  if (recording.notes) return { cls: 'ready', label: 'Ready' };
  const left = copyLeft(recording);
  if (left > 0) return { cls: 'expiring', label: `AI copy expires in ${Math.max(1, Math.ceil(left / HOUR_MS))} h` };
  return { cls: 'gone', label: 'AI copy expired' };
}

async function access() {
  const key = config.ai.subscriptionStorageKey;
  const stored = await chrome.storage.local.get([key, config.ai.trialStorageKey]);
  const record = stored[key];
  subscriptionStatus = subscription.statusOf(record);
  if (subscription.isActive(subscription.statusOf(record), Date.now())) return { auth: { key: record.key }, trial: false };
  if (!stored[config.ai.trialStorageKey]) return { auth: { installId: await client.installId() }, trial: true };
  return null;
}

/* ---------- meeting list ---------- */
function renderList() {
  document.querySelector('#emptyList').hidden = recordings.length > 0;
  list.innerHTML = recordings.map(recording => {
    const state = stateOf(recording);
    return `<button type="button" class="meeting" data-id="${escapeHtml(recording.id)}" aria-current="${recording.id === selectedId}">
      <b>${escapeHtml(recording.title || 'Meeting')}</b>
      <small>${dateLabel(recording.startedAt)} · ${transcriptLib.formatLength(recording.durationSec)}</small>
      <span class="state ${state.cls}">${state.cls === 'busy' ? '<i></i>' : ''}${state.label}</span></button>`;
  }).join('');
}

list.addEventListener('click', event => {
  const button = event.target.closest('.meeting');
  if (!button) return;
  selectedId = button.dataset.id;
  tab = 'notes';
  showLanguage = 'original';
  query = '';
  history.replaceState(null, '', `?id=${encodeURIComponent(selectedId)}`);
  render();
});

/* ---------- views ---------- */
// "You used 10 of 10 hours. Renews Jan 13." when the cached status has the numbers.
function capMessage(error) {
  const status = subscriptionStatus;
  const windowEnd = error.windowEnd ?? status?.windowEnd;
  if (!status?.minutesCap || !windowEnd) return error.message;
  const hours = minutes => String(Math.round(minutes / 6) / 10);
  return `You used ${hours(Math.min(status.minutesUsed, status.minutesCap))} of ${hours(status.minutesCap)} hours. Renews ${dateLabel(new Date(windowEnd).getTime())}.`;
}

function bannerFor(recording) {
  const error = errors.get(recording.id);
  if (!error) return recording.micUsed === false && recording.notes
    ? '<div class="banner info"><span><b>Your own voice was not recorded.</b><p>The mic was off, so these notes only include the other people.</p></span></div>'
    : '';
  const until = copyLeft(recording) > 0 ? clockLabel(recording.aiCopyExpiresAt) : null;
  const action = error.code === 'cap' || error.code === 'trial_used' || error.code === 'unauthorized'
    ? '<button type="button" class="btn" data-go="settings">Open AI notes settings</button>'
    : '<button type="button" class="btn" data-go="retry">Try again</button>';
  const extra = error.code === 'unavailable' && until ? ` Your AI copy is kept until ${until}.` : '';
  const extraCap = error.code === 'cap' ? ' Saved notes, Translate and Ask keep working.' : '';
  return `<div class="banner ${error.code === 'cap' ? 'warn' : 'err'}"><span><b>${escapeHtml(error.code === 'cap' ? capMessage(error) : error.message)}</b><p>${escapeHtml((extra + extraCap).trim())}</p></span>${action}</div>`;
}

function headHtml(recording, actions) {
  const source = recording.job?.source || recording.source;
  return `<div class="head"><div><h1>${escapeHtml(recording.title || 'Meeting')}</h1>
    <small>${new Date(recording.startedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} · ${transcriptLib.formatLength(recording.durationSec)}</small>
    ${source ? `<span class="source">${source === 'captions' ? 'From Meet captions' : 'From the recorded audio'}</span>` : ''}</div>
    ${actions ? `<div class="tools">${actions}</div>` : ''}</div>`;
}

function shownNotes(recording) {
  if (showLanguage !== 'original' && recording.translations?.[showLanguage]) return recording.translations[showLanguage];
  return recording.notes;
}

function notesHtml(recording) {
  const notes = shownNotes(recording);
  const arabic = notes.language === 'ar';
  const fresh = freshNotes.has(recording.id);
  const items = notes.actionItems || [];
  const labels = arabic ? ['الملخص', 'القرارات', 'المهام', 'بدون مسؤول', 'بدون موعد'] : ['Summary', 'Decisions', 'Action items', 'No owner', 'No due date'];
  return `<div class="${arabic ? 'rtl' : ''} ${fresh ? 'fresh' : ''}" ${arabic ? 'dir="rtl" lang="ar"' : ''}>
    <section class="block card"><h2>${labels[0]}</h2><p id="summary">${fresh ? '' : escapeHtml(notes.summary)}</p></section>
    ${notes.decisions?.length ? `<section class="block card" style="animation-delay:.1s"><h2>${labels[1]}</h2><ul>${notes.decisions.map((decision, index) => `<li style="animation-delay:${fresh ? 1.1 + index * .22 : 0}s">${escapeHtml(decision)}</li>`).join('')}</ul></section>` : ''}
    ${items.length ? `<section class="block card" style="animation-delay:.2s"><h2>${labels[2]}</h2>${items.map((item, index) => `<div class="item" style="animation-delay:${fresh ? 1.9 + index * .28 : 0}s"><span>${escapeHtml(item.task)}<span class="who"><span class="${item.owner ? '' : 'none'}">${escapeHtml(item.owner || labels[3])}</span><span class="${item.due ? '' : 'none'}">${escapeHtml(item.due || labels[4])}</span></span></span>${Number.isFinite(item.at) ? timeChip(item.at) : ''}</div>`).join('')}</section>` : ''}
  </div>`;
}

function transcriptHtml(recording) {
  const needle = query.trim().toLowerCase();
  const rows = (recording.transcript || []).filter(line => !needle || line.text.toLowerCase().includes(needle) || line.speaker.toLowerCase().includes(needle));
  const mark = text => {
    const safe = escapeHtml(text);
    if (!needle) return safe;
    const pattern = new RegExp(escapeHtml(needle).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    return safe.replace(pattern, found => `<mark>${found}</mark>`);
  };
  return `<div class="search"><input id="search" type="search" placeholder="Search the transcript" aria-label="Search the transcript" value="${escapeHtml(query)}"><span>${rows.length} lines</span></div>
    <div id="lines">${rows.map(line => {
      const gap = /^\[not transcribed/i.test(line.text);
      const you = line.speaker === transcriptLib.YOU;
      return `<div class="line" data-start="${Math.floor(line.startSec)}">${timeChip(line.startSec)}<span class="speaker ${you ? 'you' : 'them'}">${escapeHtml(line.speaker)}</span><span class="${gap ? 'gap' : ''}" dir="auto">${mark(line.text)}</span></div>`;
    }).join('')}</div>`;
}

function answerHtml(text) {
  return escapeHtml(text).replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g, (whole, stamp) => {
    const seconds = stamp.split(':').map(Number).reduce((total, part) => total * 60 + part, 0);
    return timeChip(seconds);
  });
}

function askHtml(recording, trial) {
  if (trial) {
    return `<div class="locked card"><h2>Ask the meeting is part of AI notes</h2><p>Your free trial covers notes and the transcript. Subscribe to ask questions and get answers with the time they were said.</p><button type="button" class="btn btn-primary" data-go="settings">Subscribe · $${config.ai.prices.monthly} a month</button></div>`;
  }
  const asks = recording.asks || [];
  const left = Number.isFinite(recording.asksLeft) ? recording.asksLeft : config.ai.askPerMeeting;
  const pending = runs.get(`ask:${recording.id}`);
  return `<div class="chat" id="chat">${asks.length || pending ? '' : '<p class="hint-text">Ask anything about this meeting. Answers come only from the transcript, with the time it was said.</p>'}
    ${asks.map((entry, index) => `<div class="q" dir="auto">${escapeHtml(entry.question)}</div><div class="a" dir="auto" ${index === asks.length - 1 && entry.streaming ? 'id="streaming"' : ''}>${entry.streaming ? '' : answerHtml(entry.answer)}</div>`).join('')}
    ${pending ? `<div class="q" dir="auto">${escapeHtml(pending.question)}</div><div class="a thinking"><span class="mini-orb"></span><span id="thinking">Searching the transcript</span></div>` : ''}</div>
    <div class="suggest">${SUGGESTIONS.map(text => `<button type="button" data-ask="${escapeHtml(text)}">${escapeHtml(text)}</button>`).join('')}</div>
    <form class="askbar" id="askForm"><input id="askInput" maxlength="1000" placeholder="Ask about this meeting" aria-label="Ask about this meeting" autocomplete="off" ${left <= 0 || pending ? 'disabled' : ''}><button type="submit" class="btn btn-primary" ${left <= 0 || pending ? 'disabled' : ''}>Ask</button></form>
    <p class="quota">${left} of ${config.ai.askPerMeeting} questions left for this meeting</p>`;
}

async function startHtml(recording) {
  const allowed = await access();
  const left = copyLeft(recording);
  if (left <= 0) {
    return `${headHtml(recording)}<div class="start card"><h2>The AI copy of this meeting expired</h2><p>AI copies are kept for ${config.ai.aiCopyHours} hours after a recording and then deleted from this computer. Your recording file is still in Downloads.</p></div>`;
  }
  const until = clockLabel(recording.aiCopyExpiresAt);
  return `${headHtml(recording)}<div class="start card"><div class="orb" aria-hidden="true"><i></i><i></i><i></i></div>
    <h2>${allowed ? 'Turn this meeting into notes' : 'Get AI notes for this meeting'}</h2>
    <p>${allowed?.trial ? `Your free trial covers the first ${config.ai.trialMinutes} minutes: notes and transcript.` : 'Transcript, summary, decisions and action items.'} Only the parts with speech leave this computer. The AI copy is kept until ${until}.</p>
    ${allowed ? `<button type="button" class="btn btn-primary" data-go="start">${allowed.trial ? 'Try AI notes free' : 'Write AI notes'}</button>` : '<button type="button" class="btn btn-primary" data-go="settings">See AI notes plans</button>'}</div>`;
}

function processingHtml(recording, run) {
  return `${headHtml(recording)}<div class="proc"><div class="orb" aria-hidden="true"><i></i><i></i><i></i></div>
    <h2 id="procTitle">Getting your meeting ready</h2><p class="sub" id="procSub">Only the parts with speech leave this computer.</p>
    <div class="stages"><span id="stage1">${run.source === 'captions' ? 'Send captions' : 'Upload and transcribe'}</span><span id="stage2">Write notes</span></div>
    <div id="procBody"></div>
    <p class="keep">You can close this tab. It picks up where it left off.</p></div>`;
}

async function render() {
  clearTimers();
  renderList();
  const recording = recordings.find(item => item.id === selectedId) || recordings[0];
  if (!recording) {
    main.innerHTML = '<div class="start card"><h2>No meetings yet</h2><p>Record a Google Meet call, then choose AI notes when it is saved.</p></div>';
    return;
  }
  selectedId = recording.id;
  const run = runs.get(recording.id);
  if (run) {
    main.innerHTML = processingHtml(recording, run);
    paintProgress(recording, run);
    return;
  }
  if (!recording.notes) {
    main.innerHTML = bannerFor(recording) + await startHtml(recording);
    return;
  }
  const allowed = await access();
  const trial = !allowed || allowed.trial;
  const target = recording.notes.language === 'ar' ? 'en' : 'ar';
  const translateLabel = showLanguage === 'original' ? (target === 'ar' ? 'Translate to Arabic' : 'Translate to English') : 'Show original';
  const actions = `${trial ? '' : `<button type="button" class="btn" data-act="translate" data-target="${target}">${translateLabel}</button>`}
    <button type="button" class="btn" data-act="copy">Copy as Markdown</button><button type="button" class="btn" data-act="export">Export .md</button>
    <button type="button" class="btn btn-danger" data-act="delete">Delete</button>`;
  const left = Number.isFinite(recording.asksLeft) ? recording.asksLeft : config.ai.askPerMeeting;
  main.innerHTML = `${bannerFor(recording)}${headHtml(recording, actions)}
    <div class="tabs" role="tablist">${[['notes', 'Notes'], ['transcript', 'Transcript'], ['ask', 'Ask']].map(([key, label]) => `<button type="button" role="tab" data-tab="${key}" aria-selected="${tab === key}">${label}${key === 'ask' ? `<em>${trial ? 'Subscribe' : left}</em>` : ''}</button>`).join('')}</div>
    <div class="pane" id="pane">${tab === 'notes' ? notesHtml(recording) : tab === 'transcript' ? transcriptHtml(recording) : askHtml(recording, trial)}</div>`;
  if (tab === 'notes' && freshNotes.has(recording.id)) typeSummary(recording);
  if (tab === 'ask') streamAnswer(recording);
  bindPane(recording);
}

function bindPane(recording) {
  const search = document.querySelector('#search');
  if (search) {
    search.addEventListener('input', () => {
      query = search.value;
      const caret = search.selectionStart;
      document.querySelector('#pane').innerHTML = transcriptHtml(recording);
      const next = document.querySelector('#search');
      next.focus();
      next.setSelectionRange(caret, caret);
      bindPane(recording);
    });
  }
  const form = document.querySelector('#askForm');
  if (form) form.addEventListener('submit', event => { event.preventDefault(); ask(recording, document.querySelector('#askInput').value); });
  const chat = document.querySelector('#chat');
  if (chat) chat.lastElementChild?.scrollIntoView({ block: 'nearest' });
}

/* ---------- smart motion ---------- */
function typeSummary(recording) {
  const target = document.querySelector('#summary');
  const words = shownNotes(recording).summary.split(' ');
  let count = 0;
  target.innerHTML = '<span class="caret"></span>';
  const step = () => {
    if (!target.isConnected) return;
    count += 1;
    target.innerHTML = escapeHtml(words.slice(0, count).join(' ')) + (count < words.length ? '<span class="caret"></span>' : '');
    if (count < words.length) later(step, 32);
    else freshNotes.delete(recording.id);
  };
  later(step, 250);
}

function streamAnswer(recording) {
  const target = document.querySelector('#streaming');
  if (!target) return;
  const entry = recording.asks[recording.asks.length - 1];
  const tokens = entry.answer.split(/(\[\d{1,2}:\d{2}(?::\d{2})?\]|\s+)/).filter(Boolean);
  let shown = '';
  let index = 0;
  const step = () => {
    if (!target.isConnected) return;
    if (index >= tokens.length) {
      entry.streaming = false;
      target.innerHTML = answerHtml(entry.answer);
      return;
    }
    shown += tokens[index];
    index += 1;
    target.innerHTML = answerHtml(shown) + '<span class="caret"></span>';
    later(step, /^\[/.test(tokens[index - 1]) ? 140 : 28);
  };
  step();
}

// One tile per minute of recording time. pieces is the whole AI copy, order the pieces with
// speech in upload order. Each tile lists the upload positions it waits for.
function minutesOf(pieces, order) {
  const minutes = new Map();
  for (const piece of pieces) {
    const minute = Math.floor(piece.startSec / 60);
    if (!minutes.has(minute)) minutes.set(minute, { minute, waits: [] });
  }
  order.forEach((piece, position) => minutes.get(Math.floor(piece.startSec / 60)).waits.push(position));
  return [...minutes.values()].sort((a, b) => a.minute - b.minute).map(tile => ({ ...tile, silent: tile.waits.length === 0 }));
}

// How many pieces are uploaded, counting the ones a resumed job finished before.
function uploadedCount(run, event) {
  return Math.max(0, run.order.length - event.total) + event.done;
}

let scanFrame = 0;
function paintProgress(recording, run) {
  const title = document.querySelector('#procTitle');
  const sub = document.querySelector('#procSub');
  const body = document.querySelector('#procBody');
  const stage1 = document.querySelector('#stage1');
  const stage2 = document.querySelector('#stage2');
  if (!title) return;
  const event = run.last || { stage: 'prepare' };
  stage1.className = event.stage === 'upload' || event.stage === 'prepare' ? 'on' : 'ok';
  stage2.className = event.stage === 'notes' ? 'on' : event.stage === 'done' ? 'ok' : '';
  if (event.stage === 'prepare') {
    title.textContent = 'Getting your meeting ready';
    return;
  }
  if (event.stage === 'upload') {
    if (!body.querySelector('.tiles')) {
      body.innerHTML = `<div class="tiles" style="--cols:${Math.min(24, Math.max(1, run.tiles.length))}">${run.tiles.map(tile => `<b class="${tile.silent ? 'skip' : ''}"></b>`).join('')}</div>
        <div class="legend"><span>done</span><span class="l-skip">silence, skipped</span></div><div class="scan"><canvas id="scan" height="54"></canvas></div>`;
      startScan(run);
    }
    const uploaded = uploadedCount(run, event);
    const tiles = [...body.querySelectorAll('.tiles b')];
    const spoken = run.tiles.filter(tile => !tile.silent);
    const finished = spoken.filter(tile => tile.waits.every(position => position < uploaded)).length;
    run.tiles.forEach((tile, index) => {
      if (tile.silent) return;
      const done = tile.waits.every(position => position < uploaded);
      tiles[index].className = done ? 'done' : tile.waits.includes(uploaded) ? 'up' : '';
    });
    const silent = run.tiles.length - spoken.length;
    title.textContent = run.source === 'captions' ? 'Sending the Meet captions' : `Transcribing ${finished} of ${spoken.length} minutes with speech`;
    sub.textContent = silent && run.source !== 'captions' ? `${silent} silent minute${silent === 1 ? '' : 's'} skipped. ${silent === 1 ? 'It never leaves' : 'They never leave'} your computer.` : 'Every line gets a speaker and a time.';
    return;
  }
  cancelAnimationFrame(scanFrame);
  title.textContent = 'Writing your notes';
  body.innerHTML = '<div class="skeleton" aria-hidden="true"><i></i><i></i><i></i><i></i></div>';
  let hint = 0;
  sub.textContent = NOTE_HINTS[0];
  const rotate = () => {
    if (!sub.isConnected) return;
    sub.style.opacity = 0;
    later(() => { hint = (hint + 1) % NOTE_HINTS.length; sub.textContent = NOTE_HINTS[hint]; sub.style.opacity = 1; }, 200);
    later(rotate, 1500);
  };
  later(rotate, 1500);
}

function startScan(run) {
  const canvas = document.querySelector('#scan');
  const ratio = devicePixelRatio || 1;
  canvas.width = canvas.clientWidth * ratio;
  canvas.height = 54 * ratio;
  const context = canvas.getContext('2d');
  context.scale(ratio, ratio);
  const width = canvas.clientWidth;
  const probe = document.createElement('i');
  canvas.after(probe);
  const colorOf = name => { probe.style.color = `var(${name})`; return getComputedStyle(probe).color; };
  const done = colorOf('--live');
  const idle = colorOf('--line-strong');
  probe.remove();
  const bars = 96;
  const heights = Array.from({ length: bars }, (_, index) => {
    const tile = run.tiles[Math.floor(index / bars * run.tiles.length)];
    return tile?.silent ? .05 : .2 + Math.abs(Math.sin(index * 1.3) * Math.cos(index * .37)) * .75;
  });
  const draw = () => {
    if (!canvas.isConnected) return;
    const event = run.last;
    const progress = run.order.length ? uploadedCount(run, event || { total: run.order.length, done: 0 }) / run.order.length : 0;
    run.shown = (run.shown || 0) + (progress - (run.shown || 0)) * .08;
    context.clearRect(0, 0, width, 54);
    heights.forEach((level, index) => {
      const height = Math.max(3, level * 46);
      context.fillStyle = index / bars < run.shown ? done : idle;
      context.beginPath();
      context.roundRect(index * width / bars + 1, (54 - height) / 2, Math.max(1, width / bars - 2), height, 2);
      context.fill();
    });
    scanFrame = requestAnimationFrame(draw);
  };
  draw();
}

/* ---------- actions ---------- */
async function startNotes(recording) {
  if (runs.has(recording.id)) return;
  const run = { source: recording.job?.source || null, tiles: [], order: [], last: { stage: 'prepare' } };
  runs.set(recording.id, run);
  const allowed = await access();
  if (!allowed) { runs.delete(recording.id); location.href = 'options.html#ai'; return; }
  const settings = await MeetRecorderSettings.load();
  const pieces = await store.getPieces(recording.id);
  run.order = jobs.uploadable(pieces, []);
  run.tiles = minutesOf(pieces, run.order);
  errors.delete(recording.id);
  await render();
  try {
    const finished = await jobs.run({
      recordingId: recording.id,
      client,
      store,
      auth: allowed.auth,
      language: settings.aiNotesLanguage,
      captionsEnabled: settings.aiCaptions,
      onProgress: event => {
        run.last = event;
        if (event.source) run.source = event.source;
        if (event.stage === 'upload' && allowed.trial) chrome.storage.local.set({ [config.ai.trialStorageKey]: Date.now() });
        if (selectedId === recording.id) paintProgress(recording, run);
      },
    });
    runs.delete(recording.id);
    freshNotes.add(finished.id);
    await refresh();
    if (selectedId === recording.id) say('Your notes are ready. Saved on this computer.');
  } catch (error) {
    runs.delete(recording.id);
    if (error.code === 'trial_used') chrome.storage.local.set({ [config.ai.trialStorageKey]: Date.now() });
    errors.set(recording.id, { code: error.code || 'server', message: error.message || 'Something went wrong.', windowEnd: error.windowEnd });
    await refresh();
  }
}

async function ask(recording, question) {
  const text = String(question || '').trim();
  const allowed = await access();
  if (!text || !allowed || allowed.trial || runs.has(`ask:${recording.id}`)) return;
  runs.set(`ask:${recording.id}`, { question: text });
  await render();
  later(() => { const label = document.querySelector('#thinking'); if (label) label.textContent = 'Reading the parts that match'; }, 700);
  try {
    const history = (recording.asks || []).map(({ question: q, answer }) => ({ question: q, answer }));
    const reply = await client.ask({ key: allowed.auth.key, recordingId: recording.id, transcript: recording.transcript, question: text, history });
    const asks = [...(recording.asks || []).map(({ question: q, answer, at }) => ({ question: q, answer, at })), { question: text, answer: reply.answer, at: Date.now() }];
    await store.updateRecording(recording.id, { asks, asksLeft: reply.left });
    runs.delete(`ask:${recording.id}`);
    await refresh();
    const current = recordings.find(item => item.id === recording.id);
    current.asks[current.asks.length - 1].streaming = !reduceMotion;
    await render();
  } catch (error) {
    runs.delete(`ask:${recording.id}`);
    say(error.message || 'Could not ask the meeting.');
    await render();
  }
}

async function translate(recording, target) {
  if (showLanguage !== 'original') { showLanguage = 'original'; await render(); return; }
  if (recording.translations?.[target]) { showLanguage = target; tab = 'notes'; await render(); return; }
  const allowed = await access();
  if (!allowed || allowed.trial) return;
  say(target === 'ar' ? 'Translating to Arabic' : 'Translating to English');
  try {
    const reply = await client.translate({ key: allowed.auth.key, notes: recording.notes, target });
    await store.updateRecording(recording.id, { translations: { ...(recording.translations || {}), [target]: reply.notes } });
    showLanguage = target;
    tab = 'notes';
    await refresh();
    say('Translated. Saved with the notes.');
  } catch (error) {
    say(error.message || 'Could not translate the notes.');
  }
}

function markdownOf(recording) {
  return transcriptLib.toMarkdown({ ...recording, notes: shownNotes(recording) });
}

function fileNameOf(recording) {
  const slug = (recording.title || 'meeting').toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, '-').replace(/^-+|-+$/g, '') || 'meeting';
  const date = new Date(recording.startedAt);
  return `${slug}-${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}.md`;
}

function confirmDelete(recording) {
  const dialog = document.createElement('div');
  dialog.className = 'confirm';
  dialog.innerHTML = `<div role="alertdialog" aria-modal="true" aria-labelledby="confirmTitle"><h2 id="confirmTitle">Delete these notes?</h2>
    <p>This removes the notes, transcript, translations and any AI copy of this meeting from this computer. The recording in Downloads stays.</p>
    <div class="row"><button type="button" class="btn" data-confirm="no">Cancel</button><button type="button" class="btn btn-primary" data-confirm="yes">Delete</button></div></div>`;
  document.body.append(dialog);
  dialog.querySelector('[data-confirm="no"]').focus();
  dialog.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button && event.target !== dialog) return;
    dialog.remove();
    if (button?.dataset.confirm !== 'yes') return;
    await store.deleteRecording(recording.id);
    selectedId = null;
    await refresh();
    say('Deleted from this computer.');
  });
}

function jumpTo(seconds) {
  tab = 'transcript';
  query = '';
  render().then(() => {
    const lines = [...document.querySelectorAll('.line')];
    const line = lines.filter(row => Number(row.dataset.start) <= seconds).pop() || lines[0];
    if (!line) return;
    line.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' });
    line.classList.add('flash');
    setTimeout(() => line.classList.remove('flash'), 1600);
  });
}

main.addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button) return;
  const recording = recordings.find(item => item.id === selectedId);
  if (button.dataset.tab) { tab = button.dataset.tab; await render(); return; }
  if (button.dataset.at) { jumpTo(Number(button.dataset.at)); return; }
  if (button.dataset.ask) { ask(recording, button.dataset.ask); return; }
  if (button.dataset.go === 'settings') { location.href = 'options.html#ai'; return; }
  if (button.dataset.go === 'start' || button.dataset.go === 'retry') { startNotes(recording); return; }
  const act = button.dataset.act;
  if (act === 'translate') translate(recording, button.dataset.target);
  if (act === 'copy') {
    try { await navigator.clipboard.writeText(markdownOf(recording)); say('Copied as Markdown'); } catch { say('The browser blocked copying.'); }
  }
  if (act === 'export') {
    const url = URL.createObjectURL(new Blob([markdownOf(recording)], { type: 'text/markdown' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: fileNameOf(recording) });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  if (act === 'delete') confirmDelete(recording);
});

async function refresh() {
  recordings = (await store.listRecordings()).sort((a, b) => b.startedAt - a.startedAt);
  await render();
}

async function init() {
  chrome.runtime.sendMessage({ type: 'AI_CLEANUP' }).catch(() => {});
  await refresh();
  const recording = recordings.find(item => item.id === selectedId);
  const resume = recordings.filter(item => item.job && !item.notes && copyLeft(item) > 0);
  if (recording && !recording.notes && params.get('start') === '1' && copyLeft(recording) > 0 && await access()) startNotes(recording);
  resume.forEach(item => startNotes(item));
}

init();
