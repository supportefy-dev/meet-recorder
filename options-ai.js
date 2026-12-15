// The AI notes card on the Settings page: subscribe, restore or paste a key, manage it, and the
// two AI settings (Meet captions, notes language). Hidden until the AI server is configured.
(() => {
  const aiConfig = MeetRecorderConfig.ai;
  const aiClient = MeetRecorderAIApi.client();
  const card = document.querySelector('#ai');
  const body = document.querySelector('#aiBody');
  const captionsSwitch = document.querySelector('#aiCaptions');
  const languageButtons = [...document.querySelectorAll('.ai-lang button')];
  const MEET_ORIGINS = { origins: ['https://meet.google.com/*'] };
  let plan = 'monthly';
  let panel = null;
  let waiting = null;
  let note = '';

  const esc = text => String(text ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const money = amount => new Intl.NumberFormat('en-US', { style: 'currency', currency: MeetRecorderConfig.currency, maximumFractionDigits: 0 }).format(amount);
  const day = ms => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const hours = minutes => {
    const value = Math.round((minutes / 60) * 10) / 10;
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  };

  async function stored() {
    const key = aiConfig.subscriptionStorageKey;
    const record = (await chrome.storage.local.get(key))[key];
    return { record, status: MeetRecorderSubscription.statusOf(record) };
  }

  function plansHtml() {
    const { monthly, yearly } = aiConfig.prices;
    const free = Math.round(12 - yearly / monthly);
    return `<p class="ai-sub">After a meeting: the transcript, a summary, decisions and action items, then ask the meeting anything. Nothing is sent unless you click AI notes.</p>
      <div class="ai-plans" role="radiogroup" aria-label="Plan">
        <button type="button" role="radio" class="ai-plan" data-plan="monthly" aria-checked="${plan === 'monthly'}"><small>Monthly</small><b>${money(monthly)}</b><small>a month</small></button>
        <button type="button" role="radio" class="ai-plan" data-plan="yearly" aria-checked="${plan === 'yearly'}"><small>Yearly</small><b>${money(yearly)}</b><small>a year</small>${free > 0 ? `<em>${free} months free</em>` : ''}</button>
      </div>
      <ul class="ai-features">
        <li>${hours(aiConfig.monthlyMinutes)} hours of meetings a month</li><li>Transcript with speakers and times</li>
        <li>Summary, decisions, action items</li><li>Translate notes Arabic and English</li>
        <li>Ask the meeting, ${aiConfig.askPerMeeting} questions each</li><li>Every Pro feature while subscribed</li>
      </ul>
      <button type="button" class="btn btn-primary ai-cta" data-act="subscribe">Subscribe ${plan === 'yearly' ? `yearly · ${money(yearly)}` : `monthly · ${money(monthly)}`}</button>
      ${waiting ? '<div class="ai-wait"><span class="ai-orb" aria-hidden="true"></span><span><b>Finish paying in the Stripe tab.</b><br>Your key appears here by itself. No copy and paste.</span><button type="button" class="btn btn-ghost" data-act="cancel">Cancel</button></div>' : ''}
      <div class="ai-links"><button type="button" class="link" data-act="restore">Restore by email</button><button type="button" class="link" data-act="paste">Have a key? Paste it</button></div>
      ${panel === 'restore' ? '<form class="ai-row" data-form="restore"><input type="email" required placeholder="Email you paid with" aria-label="Email you paid with" autocomplete="email"><button type="submit" class="btn btn-primary">Send</button></form><p class="ai-small">If this email has an active subscription, we email a new key. The old key stops working.</p>' : ''}
      ${panel === 'paste' ? '<form class="ai-row" data-form="paste"><input required placeholder="MRAI-..." aria-label="AI notes key" spellcheck="false" autocomplete="off"><button type="submit" class="btn btn-primary">Activate</button></form>' : ''}
      <p class="ai-small">Secure payment by Stripe. Cancel any time.</p>`;
  }

  function activeHtml(status) {
    const used = Number(status.minutesUsed) || 0;
    const cap = Number(status.minutesCap) || aiConfig.monthlyMinutes;
    const full = used >= cap;
    const left = Math.max(0, cap - used);
    return `<p class="ai-sub">${status.plan === 'yearly' ? `Yearly · ${money(aiConfig.prices.yearly)} a year` : `Monthly · ${money(aiConfig.prices.monthly)} a month`} · every Pro feature included</p>
      <div class="ai-usage ${full ? 'full' : ''}"><div><b>${hours(used)} of ${hours(cap)} h used</b><span>${status.windowEnd ? `Renews ${day(status.windowEnd)}` : ''}</span></div><i><b style="width:${Math.min(100, used / cap * 100)}%"></b></i></div>
      <p class="ai-small">${full ? `You used all ${hours(cap)} hours this month. Saved notes, Translate and Ask keep working.` : `About ${Math.floor(left / 45)} meetings of 45 minutes left this month.`}</p>
      <div class="ai-actions"><button type="button" class="btn btn-primary" data-act="portal">Manage subscription</button><button type="button" class="btn" data-act="remove">Remove key from this computer</button></div>`;
  }

  function lapsedHtml(status) {
    const offline = status?.active === true;
    return `<div class="banner warn"><span><b>${offline ? 'We could not check your subscription' : 'Your subscription is not active'}</b><p>${offline ? `It was last checked over ${aiConfig.offlineGraceDays} days ago. Connect to the internet and open this page again.` : 'AI notes and Pro are off. Your saved notes stay on this computer.'}</p></span></div>
      <div class="ai-actions">${offline ? '<button type="button" class="btn btn-primary" data-act="refresh">Check again</button>' : '<button type="button" class="btn btn-primary" data-act="portal">Update card</button><button type="button" class="btn" data-act="restart">Subscribe again</button>'}<button type="button" class="btn" data-act="remove">Remove key</button></div>`;
  }

  async function render() {
    const { record, status } = await stored();
    let html;
    if (status && MeetRecorderSubscription.isActive(status, Date.now())) html = activeHtml(status);
    else if (status) html = lapsedHtml(status);
    else html = plansHtml();
    body.innerHTML = (note ? `<p class="ai-note" role="status">${esc(note)}</p>` : '') + html;
    card.dataset.state = record ? 'key' : 'none';
    const settings = await MeetRecorderSettings.load();
    captionsSwitch.setAttribute('aria-checked', String(settings.aiCaptions));
    languageButtons.forEach(button => button.setAttribute('aria-checked', String(button.dataset.lang === settings.aiNotesLanguage)));
  }

  function say(text) {
    note = text;
    render();
  }

  async function saveSetting(patch) {
    await MeetRecorderSettings.save({ ...(await MeetRecorderSettings.load()), ...patch });
    const toast = document.querySelector('#saveStatus');
    toast.textContent = 'Saved';
    toast.classList.add('on');
    setTimeout(() => toast.classList.remove('on'), 1600);
  }

  async function subscribe() {
    note = '';
    const installId = await aiClient.installId();
    const { url } = await aiClient.checkout({ plan, installId });
    await chrome.tabs.create({ url });
    waiting = new AbortController();
    render();
    try {
      await aiClient.waitForClaim({ installId, signal: waiting.signal });
      waiting = null;
      say('You are subscribed. AI notes and every Pro feature are on.');
    } catch (error) {
      const cancelled = waiting?.signal.aborted;
      waiting = null;
      say(cancelled ? '' : error.message);
    }
  }

  body.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.plan) { plan = button.dataset.plan; render(); return; }
    const act = button.dataset.act;
    try {
      if (act === 'subscribe') await subscribe();
      if (act === 'cancel') waiting?.abort();
      if (act === 'restore' || act === 'paste') { panel = panel === act ? null : act; note = ''; render(); }
      if (act === 'restart') { await aiClient.removeKey(); plan = 'monthly'; note = ''; }
      if (act === 'refresh') { await aiClient.refreshStatus(); render(); }
      if (act === 'remove') { await aiClient.removeKey(); say('Key removed from this computer. Your subscription itself is unchanged.'); }
      if (act === 'portal') {
        const { record } = await stored();
        const { url } = await aiClient.portal({ key: record.key });
        await chrome.tabs.create({ url });
      }
    } catch (error) {
      say(error.message);
    }
  });

  body.addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target;
    const input = form.querySelector('input');
    const submit = form.querySelector('button');
    submit.disabled = true;
    try {
      if (form.dataset.form === 'restore') {
        await aiClient.restore({ email: input.value.trim() });
        panel = null;
        say('If that email has an active subscription, a new key is on its way.');
      } else {
        await aiClient.activateKey(input.value.trim());
        panel = null;
        say('Key activated. AI notes and every Pro feature are on.');
      }
    } catch (error) {
      submit.disabled = false;
      say(error.message);
    }
  });

  captionsSwitch.addEventListener('click', async () => {
    const turningOn = captionsSwitch.getAttribute('aria-checked') !== 'true';
    if (turningOn) {
      const granted = await chrome.permissions.request(MEET_ORIGINS).catch(() => false);
      if (!granted) { say('Chrome did not allow reading Meet captions, so the recorded audio is used.'); return; }
    } else {
      await chrome.permissions.remove(MEET_ORIGINS).catch(() => false);
    }
    captionsSwitch.setAttribute('aria-checked', String(turningOn));
    await saveSetting({ aiCaptions: turningOn });
  });

  languageButtons.forEach(button => button.addEventListener('click', async () => {
    languageButtons.forEach(item => item.setAttribute('aria-checked', String(item === button)));
    await saveSetting({ aiNotesLanguage: button.dataset.lang });
  }));

  MeetRecorderSubscription.onChange(() => render());

  async function init() {
    if (!aiClient.available()) return;
    card.hidden = false;
    await render();
    const { record } = await stored();
    if (record) aiClient.refreshStatus().then(render).catch(() => {});
    if (location.hash === '#ai') card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  init();
})();
