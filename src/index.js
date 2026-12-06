// ─── Constants ───────────────────────────────────────────────────────────────

const FM_SCRIPT = 'Manage: LegisScan Pull New Bills';
const ROW_HEIGHT = 92;
const GROUP_HEIGHT = 28;
const OVERSCAN = 5;
const ACTION_TIMEOUT_MS = 180000;
const EXPLAIN_TIMEOUT_MS = 180000;
const STATE_STORAGE_KEY = 'legisact.billSelection.state';

const BULK_TIMEOUT_MS = 600000;

const STANCES = ['Support', 'Watch', 'Oppose'];
// The statusImport value each action saves (script "Manage: LegisScan Pull New Bills" writes the same values).
const NEW_STATUS = { Following: 'Following', Unfollow: 'Disconnected', Ignore: 'Ignore', Restore: 'New', Inactive: 'Inactive' };
const TABS = ['all', 'following', 'connected', 'disconnected', 'ignored', 'review', 'inactive'];
const TAB_COUNT_IDS = {
  following: 'countFollowing',
  review: 'countReview',
  connected: 'countConnected',
  disconnected: 'countDisconnected',
  ignored: 'countIgnored',
  all: 'countAll',
  inactive: 'countInactive',
};
const DEFAULT_DIR = {
  status_date: 'desc',
  intro_date: 'desc',
  follow_score: 'desc',
  number: 'asc',
  recommendation: 'asc',
  issue_category: 'asc',
  status: 'asc',
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ─── State ───────────────────────────────────────────────────────────────────

let allBills = [];
let visibleBills = [];
let items = []; // what the list draws: bills, plus category group headers
let offsets = []; // top position of each item
let selectedId = '';
let activeTab = 'review';
let sortKey = 'status_date';
let sortDir = 'desc';
let currentState = '';
let status = 'idle'; // idle | loading | ready | error
// Monitored Bills (BillMonitor) membership: bill_id → true when connected to LegiScan, false when disconnected.
// null when FileMaker did not send it, and then statusImport alone decides the group.
let monitor = null;
const pending = new Map(); // bill_id → { mode, timer }
let bulk = null; // the bulk action in progress: { mode, ids, timer }
let bulkConfirm = ''; // the bulk action waiting for Yes/Cancel: '' or a key of BULK
const explanations = new Map(); // bill_id → explanation HTML already fetched
const explainRequests = new Map(); // bill_id → timeout timer
let explainBillId = ''; // the bill the popup is showing, if it is open
let explainReturnFocus = null;

const emptyFilters = () => ({
  search: '',
  category: '',
  recommendation: '',
  billStatus: [],
  statusDateFrom: '',
  statusDateTo: '',
  introDateFrom: '',
  introDateTo: '',
  followMin: 0,
  followMax: 100,
});
let filters = emptyFilters();

const $ = (id) => document.getElementById(id);

// ─── Helpers ─────────────────────────────────────────────────────────────────

function parseScore(val) {
  const n = parseInt(val, 10);
  return isNaN(n) ? 0 : Math.max(0, Math.min(100, n));
}

function isErrorValue(val) {
  return !val || String(val).startsWith('?');
}

function clean(val) {
  return isErrorValue(val) ? '' : String(val);
}

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? '');
  if (!m) return clean(iso);
  return `${MONTHS[parseInt(m[2], 10) - 1]} ${parseInt(m[3], 10)}, ${m[1]}`;
}

/**
 * The group a bill belongs to. Inactive wins over everything. Otherwise a bill
 * on Monitored Bills is Connected or Disconnected by its LegiScan flag there.
 */
function tabOf(bill) {
  const s = String(bill.statusImport ?? '').toLowerCase();
  if (s === 'inactive') return 'inactive';
  if (monitor && monitor.has(bill.bill_id)) {
    if (monitor.get(bill.bill_id)) return 'connected';
    // A disconnected bill on Monitored Bills can be ignored; it stays on Monitored Bills.
    return s === 'ignore' ? 'ignored' : 'disconnected';
  }
  if (s === 'following' || s === 'imported') return 'connected';
  if (s === 'disconnected') return monitor ? 'review' : 'disconnected';
  if (s === 'ignore') return 'ignored';
  return 'review';
}

function onMonitoredBills(bill) {
  const tab = tabOf(bill);
  return tab === 'connected' || tab === 'disconnected';
}

function recommendationOf(bill) {
  return STANCES.includes(bill.recommendation) ? bill.recommendation : '';
}

function billLabel(bill) {
  return clean(bill.number) || 'This bill';
}

function plural(n, word) {
  return `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
}

function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function inFileMaker() {
  return typeof FileMaker !== 'undefined';
}

function isDev() {
  return window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
}

function runScript(param) {
  FileMaker.PerformScript(FM_SCRIPT, JSON.stringify(param));
}

function toast(message, isError = false) {
  const el = document.createElement('div');
  el.className = isError ? 'toast toast-error' : 'toast';
  el.textContent = message;
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), isError ? 9000 : 3500);
}

// ─── Filtering and sorting ───────────────────────────────────────────────────

function matchesFilters(bill) {
  const search = filters.search.toLowerCase().trim();
  if (search && !bill._haystack.includes(search)) return false;
  if (filters.category && bill.issue_category !== filters.category) return false;
  if (filters.recommendation && bill.recommendation !== filters.recommendation) return false;
  if (filters.billStatus.length && !filters.billStatus.includes(bill.status ?? '')) return false;

  const follow = parseScore(bill.follow_score);
  if (follow < filters.followMin || follow > filters.followMax) return false;

  const inRange = (value, from, to) => {
    if (!from && !to) return true;
    if (!value) return false;
    return !(from && value < from) && !(to && value > to);
  };
  if (!inRange(bill.status_date, filters.statusDateFrom, filters.statusDateTo)) return false;
  if (!inRange(bill.intro_date, filters.introDateFrom, filters.introDateTo)) return false;
  return true;
}

function compareBills(a, b) {
  const byNumber = String(a.number ?? '').localeCompare(String(b.number ?? ''), undefined, { numeric: true });
  let cmp;
  if (sortKey === 'follow_score') {
    cmp = parseScore(a.follow_score) - parseScore(b.follow_score);
  } else if (sortKey === 'number') {
    cmp = byNumber;
  } else {
    const av = clean(a[sortKey]);
    const bv = clean(b[sortKey]);
    if (!av !== !bv) return av ? -1 : 1; // blanks always go last
    cmp = av.localeCompare(bv);
  }
  if (cmp === 0) return byNumber;
  return sortDir === 'asc' ? cmp : -cmp;
}

function buildItems() {
  items = [];
  offsets = [];
  let top = 0;
  let currentGroup = null;
  visibleBills.forEach((bill) => {
    if (sortKey === 'issue_category') {
      const group = clean(bill.issue_category) || 'Uncategorized';
      if (group !== currentGroup) {
        currentGroup = group;
        items.push({ group, height: GROUP_HEIGHT });
        offsets.push(top);
        top += GROUP_HEIGHT;
      }
    }
    items.push({ bill, height: ROW_HEIGHT });
    offsets.push(top);
    top += ROW_HEIGHT;
  });
  $('listSpacer').style.height = `${top}px`;
}

/**
 * Recalculates what is on screen.
 * keepScroll leaves the list where it is, for changes the user did not ask to
 * navigate with (a saved action or a refresh).
 */
function applyFilters({ keepScroll = false } = {}) {
  const previousIndex = selectedId ? visibleBills.findIndex((b) => b.bill_id === selectedId) : -1;
  const base = allBills.filter(matchesFilters);

  const counts = Object.fromEntries(TABS.map((t) => [t, 0]));
  base.forEach((b) => {
    const tab = tabOf(b);
    counts[tab] += 1;
    if (tab !== 'inactive') counts.all += 1; // Inactive bills appear in no other group
    if (tab === 'connected' || tab === 'disconnected') counts.following += 1; // Following = Connected + Disconnected
  });
  TABS.forEach((t) => { $(TAB_COUNT_IDS[t]).textContent = counts[t].toLocaleString(); });

  if (activeTab === 'all') visibleBills = base.filter((b) => tabOf(b) !== 'inactive');
  else if (activeTab === 'following') visibleBills = base.filter(onMonitoredBills);
  else visibleBills = base.filter((b) => tabOf(b) === activeTab);
  visibleBills.sort(compareBills);
  buildItems();

  if (!visibleBills.some((b) => b.bill_id === selectedId)) {
    const next = visibleBills[Math.min(Math.max(previousIndex, 0), visibleBills.length - 1)];
    selectedId = next ? next.bill_id : '';
  }

  $('listCount').textContent = plural(visibleBills.length, 'bill');
  updateBulkControls();
  $('billCount').textContent = allBills.length ? `${allBills.length.toLocaleString()} bills loaded` : '';
  updateMoreFiltersState();

  if (!keepScroll) {
    $('listScroll').scrollTop = 0;
    scrollSelectedIntoView();
  }
  renderList();
  renderDetail();
}

const applyFiltersSoon = debounce(() => applyFilters(), 120);

function moreFiltersActive() {
  return (
    filters.billStatus.length +
    [filters.statusDateFrom, filters.statusDateTo, filters.introDateFrom, filters.introDateTo].filter(Boolean).length +
    (filters.followMin > 0 || filters.followMax < 100 ? 1 : 0)
  );
}

function updateMoreFiltersState() {
  const n = moreFiltersActive();
  const btn = $('btnMoreFilters');
  btn.textContent = n ? `More filters (${n})` : 'More filters';
  btn.classList.toggle('has-active', n > 0);
}

// ─── List rendering (only the rows on screen are drawn) ──────────────────────

function firstVisibleIndex(scrollTop) {
  let lo = 0;
  let hi = items.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (offsets[mid] <= scrollTop) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function recBadge(bill) {
  const rec = recommendationOf(bill);
  return rec
    ? `<span class="badge badge-${rec.toLowerCase()}">${rec}</span>`
    : '<span class="badge">No recommendation</span>';
}

function statusBadge(bill) {
  if (pending.has(bill.bill_id)) return '<span class="badge badge-saving">Saving…</span>';
  const tab = tabOf(bill);
  if (tab === 'connected') return '<span class="badge badge-connected">Connected</span>';
  if (tab === 'disconnected') return '<span class="badge badge-disconnected">Disconnected</span>';
  if (tab === 'ignored') return '<span class="badge">Ignored</span>';
  if (tab === 'inactive') return '<span class="badge">Inactive</span>';
  return '<span class="badge">Needs review</span>';
}

function rowHtml(item, top) {
  if (item.group) {
    return `<div class="group" style="top:${top}px;height:${item.height}px">${escHtml(item.group)}</div>`;
  }
  const bill = item.bill;
  const showStatus = activeTab === 'all' || activeTab === 'following' || pending.has(bill.bill_id);
  const showGoto = onMonitoredBills(bill) && !pending.has(bill.bill_id);
  const score = isErrorValue(bill.follow_score) ? '' : `Score ${parseScore(bill.follow_score)}`;
  const meta = [clean(bill.issue_category), clean(bill.status), formatDate(bill.status_date)].filter(Boolean).join(' · ');
  const goto = showGoto
    ? `<span class="row-goto" data-goto="${escHtml(bill.bill_id)}" title="Open this bill on the Monitored Bills layout">Go to Record</span>`
    : '';
  return `<button type="button" class="row${bill.bill_id === selectedId ? ' is-selected' : ''}${showGoto ? ' has-goto' : ''}" data-id="${escHtml(bill.bill_id)}" aria-current="${bill.bill_id === selectedId}" style="top:${top}px;height:${item.height}px">
    <span class="row-top"><span class="row-num">${escHtml(clean(bill.number))}</span>${recBadge(bill)}${showStatus ? statusBadge(bill) : ''}<span class="row-score">${score}</span></span>
    <span class="row-summary">${escHtml(clean(bill.summary) || clean(bill.title))}</span>
    <span class="row-meta">${escHtml(meta)}</span>${goto}
  </button>`;
}

function renderList() {
  const scroller = $('listScroll');
  const spacer = $('listSpacer');
  const empty = $('listEmpty');

  if (!items.length) {
    spacer.innerHTML = '';
    empty.hidden = false;
    empty.textContent = emptyMessage();
    return;
  }
  empty.hidden = true;

  const scrollTop = scroller.scrollTop;
  const bottom = scrollTop + scroller.clientHeight;
  const start = Math.max(0, firstVisibleIndex(scrollTop) - OVERSCAN);
  let html = '';
  for (let i = start; i < items.length; i += 1) {
    if (offsets[i] > bottom + OVERSCAN * ROW_HEIGHT) break;
    html += rowHtml(items[i], offsets[i]);
  }
  spacer.innerHTML = html;
}

function emptyMessage() {
  if (status === 'loading') return 'Loading bills…';
  if (status === 'error') return 'The bill data could not be read. Try Refresh.';
  if (!allBills.length) return currentState ? 'No bills found for this state.' : 'Choose a state to load bills.';
  return 'No bills match these filters.';
}

function scrollSelectedIntoView() {
  const index = items.findIndex((it) => it.bill && it.bill.bill_id === selectedId);
  if (index < 0) return;
  const scroller = $('listScroll');
  const top = offsets[index];
  const bottom = top + items[index].height;
  if (top < scroller.scrollTop) scroller.scrollTop = top;
  else if (bottom > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = bottom - scroller.clientHeight;
}

function selectBill(id) {
  selectedId = id;
  scrollSelectedIntoView();
  renderList();
  renderDetail();
}

function moveSelection(step) {
  const index = visibleBills.findIndex((b) => b.bill_id === selectedId);
  const next = visibleBills[index + step];
  if (next) selectBill(next.bill_id);
}

// ─── Detail rendering ────────────────────────────────────────────────────────

const EXPLAIN_BUTTON = '<div class="decision-explain"><button type="button" class="btn btn-quiet" data-explain>Explain with ChatGPT</button></div>';

function decisionHtml(bill) {
  if (pending.has(bill.bill_id)) {
    return `<div class="decision"><p class="section-label">Your tracking decision</p><p class="decision-note">Saving your decision on ${escHtml(billLabel(bill))}…</p></div>`;
  }

  // Following is a read-only view of Monitored Bills: change a bill's status from its own tab.
  if (activeTab === 'following') {
    return `<div class="decision">
      <p class="section-label">Your tracking decision</p>
      ${EXPLAIN_BUTTON}
      <p class="decision-note">${escHtml(`This bill is on Monitored Bills and ${tabOf(bill) === 'connected' ? 'connected to' : 'disconnected from'} LegiScan. Following only lists bills; use the Connected or Disconnected tab to change it. A bill leaves Following only when its Monitored Bills record is deleted.`)}</p>
    </div>`;
  }

  const tab = tabOf(bill);
  const inactiveButton = '<button type="button" class="btn btn-quiet" data-action="Inactive">Move to Inactive</button>';

  if (tab === 'inactive') {
    const where = monitor && monitor.has(bill.bill_id)
      ? 'This bill is still on Monitored Bills, so moving it out of Inactive puts it in Disconnected.'
      : 'Moving it to Needs review lets you connect or ignore it again.';
    return `<div class="decision">
      <p class="section-label">Your tracking decision</p>
      <div class="decision-buttons"><button type="button" class="btn btn-quiet" data-action="Restore">Move to Needs review</button></div>
      ${EXPLAIN_BUTTON}
      <p class="decision-note">${escHtml(`This bill is inactive and appears in no other group. ${where}`)}</p>
    </div>`;
  }

  if (tab === 'connected') {
    return `<div class="decision">
      <p class="section-label">Your tracking decision</p>
      <div class="decision-buttons"><button type="button" class="btn btn-quiet" data-action="Unfollow">Disconnect bill</button><span class="decision-gap"></span>${inactiveButton}</div>
      ${EXPLAIN_BUTTON}
      <p class="decision-note">This bill is connected to LegiScan. Disconnecting keeps it on Monitored Bills and moves it to Disconnected. Moving it to Inactive also disconnects it.</p>
    </div>`;
  }

  const rec = recommendationOf(bill);
  const stanceButtons = STANCES.map((stance) => {
    const cls = stance === rec ? 'btn btn-primary' : 'btn btn-quiet';
    return `<button type="button" class="${cls}" data-action="Following" data-stance="${stance}">${stance}</button>`;
  }).join('');
  let secondary = '';
  const monitoredIgnored = tab === 'ignored' && monitor && monitor.has(bill.bill_id);
  if (tab === 'ignored') secondary = `<button type="button" class="btn btn-quiet" data-action="Restore">${monitoredIgnored ? 'Move to Disconnected' : 'Move to Needs review'}</button>`;
  if (tab === 'review') secondary = '<button type="button" class="btn btn-quiet" data-action="Ignore">Ignore bill</button>';
  const verb = tab === 'disconnected' ? 'reconnects' : 'connects';
  const recNote = rec
    ? `The recommended stance, ${rec}, is highlighted.`
    : 'This bill has no recommended stance.';
  let note = `Choosing a stance ${verb} the bill to LegiScan. ${recNote}`;
  if (tab === 'disconnected') note = `This bill is on Monitored Bills but disconnected from LegiScan, so it no longer updates. Choosing a stance ${verb} it. ${recNote}`;
  if (monitoredIgnored) note = `This bill is on Monitored Bills, disconnected from LegiScan, and ignored. Choosing a stance reconnects it. ${recNote}`;

  return `<div class="decision">
    <p class="section-label">${tab === 'disconnected' ? 'Reconnect this bill as' : 'Connect this bill as'}</p>
    <div class="decision-buttons">${stanceButtons}<span class="decision-gap"></span>${secondary}${inactiveButton}</div>
    ${EXPLAIN_BUTTON}
    <p class="decision-note">${escHtml(note)}</p>
  </div>`;
}

function fact(label, value) {
  return value ? `<div><dt>${escHtml(label)}</dt><dd>${escHtml(value)}</dd></div>` : '';
}

function renderDetail() {
  const pane = $('detail');
  const bill = visibleBills.find((b) => b.bill_id === selectedId);
  if (!bill) {
    const message = allBills.length ? 'Select a bill to review it.' : '';
    pane.innerHTML = `<div class="empty">${escHtml(message)}</div>`;
    return;
  }

  const summary = clean(bill.summary);
  const title = clean(bill.title);
  const score = isErrorValue(bill.follow_score) ? '' : `${parseScore(bill.follow_score)} / 100`;
  const confidence = isErrorValue(bill.confidence_score) ? '' : `${parseScore(bill.confidence_score)} / 100`;
  const kicker = [currentState, clean(bill.number)].filter(Boolean).join(' · ');

  pane.innerHTML = `
    <div class="detail-kicker"><span>${escHtml(kicker)}</span>${statusBadge(bill)}</div>
    <h1 class="detail-title">${escHtml(summary || title || 'No summary available')}</h1>
    <div class="detail-section">${recBadge(bill)}</div>
    ${summary && title ? `<div class="detail-section"><p class="section-label">Official title</p><p class="detail-text">${escHtml(title)}</p></div>` : ''}
    ${clean(bill.last_action) ? `<div class="detail-section"><p class="section-label">Last action</p><p class="detail-text">${escHtml(clean(bill.last_action))}</p></div>` : ''}
    <dl class="detail-grid">
      ${fact('Bill status', clean(bill.status))}
      ${fact('Latest activity', formatDate(bill.status_date))}
      ${fact('Introduced', formatDate(bill.intro_date))}
      ${fact('Category', clean(bill.issue_category))}
      ${fact('Follow score', score)}
      ${fact('Confidence', confidence)}
    </dl>
    ${/^https?:\/\//i.test(clean(bill.url)) ? '<div class="detail-section"><button type="button" class="link-btn" data-action="openUrl">Open bill on LegiScan</button></div>' : ''}
    ${decisionHtml(bill)}
  `;
  pane.scrollTop = 0;
}

// ─── Bill actions ────────────────────────────────────────────────────────────

const DONE_MESSAGE = {
  Following: (label, stance) => `${label} connected as ${stance}.`,
  Unfollow: (label) => `${label} disconnected and moved to Disconnected.`,
  Ignore: (label) => `${label} ignored.`,
  Restore: (label, stance, bill) => (bill && tabOf(bill) === 'disconnected'
    ? `${label} is on Monitored Bills, so it moved to Disconnected.`
    : `${label} moved to Needs review.`),
  Inactive: (label) => `${label} moved to Inactive.`,
};

/** Updates what this screen knows about a bill after FileMaker saved an action. */
function applySavedAction(bill, mode, { disconnected = true } = {}) {
  if (NEW_STATUS[mode]) bill.statusImport = NEW_STATUS[mode];
  if (!monitor) return;
  if (mode === 'Following') monitor.set(bill.bill_id, true);
  if (mode === 'Unfollow') monitor.set(bill.bill_id, false);
  if (mode === 'Inactive' && disconnected && monitor.has(bill.bill_id)) monitor.set(bill.bill_id, false);
}

function clearPending(id) {
  const entry = pending.get(id);
  if (entry) clearTimeout(entry.timer);
  pending.delete(id);
  return entry;
}

function startAction(bill, mode, stance) {
  if (pending.has(bill.bill_id) || bulk || activeTab === 'following') return; // Following is read-only

  if (!inFileMaker() && !isDev()) {
    toast('This action only works inside FileMaker.', true);
    return;
  }

  const timer = setTimeout(() => {
    pending.delete(bill.bill_id);
    toast(`No response for ${billLabel(bill)}. Refresh to check whether it saved.`, true);
    renderList();
    renderDetail();
  }, ACTION_TIMEOUT_MS);
  pending.set(bill.bill_id, { mode, stance, timer });

  // Move to the next bill right away when this one is about to leave the tab.
  if ((activeTab !== 'all' || mode === 'Inactive') && visibleBills.length > 1) {
    const index = visibleBills.findIndex((b) => b.bill_id === bill.bill_id);
    const next = visibleBills[index + 1] ?? visibleBills[index - 1];
    if (next) selectedId = next.bill_id;
    scrollSelectedIntoView();
  }
  renderList();
  renderDetail();

  if (inFileMaker()) {
    runScript({
      mode,
      bill_id: bill.bill_id,
      stance: stance ? stance.toLowerCase() : '',
      issue_category: clean(bill.issue_category),
    });
  } else {
    // Local preview only: nothing is saved anywhere.
    setTimeout(() => window.billActionResult({ bill_id: bill.bill_id, mode, ok: true }), 400);
  }
}

/**
 * Called by FileMaker via "Perform JavaScript in Web Viewer" once the server
 * script has finished.
 * @param {string|Object} data - { bill_id, mode, ok, error }
 */
window.billActionResult = function (data) {
  let result = data;
  if (typeof data === 'string') {
    try {
      result = JSON.parse(data);
    } catch (e) {
      toast('FileMaker sent back a result that could not be read. Refresh to check the bill.', true);
      return;
    }
  }

  const id = String(result.bill_id ?? '');
  const entry = clearPending(id);
  const bill = allBills.find((b) => b.bill_id === id);
  const label = bill ? billLabel(bill) : 'The bill';

  if (result.ok) {
    const disconnectFailed = Array.isArray(result.disconnectFailed) && result.disconnectFailed.length > 0;
    if (bill) applySavedAction(bill, result.mode, { disconnected: !disconnectFailed });
    const message = DONE_MESSAGE[result.mode];
    if (message) toast(message(label, entry?.stance ?? '', bill));
    if (disconnectFailed) toast(`LegiScan did not confirm the disconnect for ${label}. It is inactive here, but may still be monitored on LegiScan. Try again later.`, true);
  } else {
    const code = result.error ? ` (FileMaker error ${result.error})` : '';
    toast(`${label} was not updated${code}. Nothing changed on this screen.`, true);
  }
  applyFilters({ keepScroll: true });
};

// ─── Bulk actions: Ignore all, Move all to Disconnected / Ignored / Inactive ─

const BULK = {
  IgnoreAll: {
    // Only bills that still need review can be ignored.
    targets: () => visibleBills.filter((b) => tabOf(b) === 'review' && !pending.has(b.bill_id)),
    shown: () => activeTab === 'review' || activeTab === 'all',
    button: (n) => `Ignore all ${n.toLocaleString()}`,
    question: (n) => `Ignore ${plural(n, 'bill')}?`,
    yes: 'Ignore',
    pendingMode: 'Ignore',
    saved: 'Ignore',
    done: (n) => `${plural(n, 'bill')} ignored.`,
    none: 'No bills were ignored',
  },
  DisconnectAll: {
    targets: () => visibleBills.filter((b) => tabOf(b) === 'connected' && !pending.has(b.bill_id)),
    shown: () => activeTab === 'connected',
    button: (n) => `Move all ${n.toLocaleString()} to Disconnected`,
    question: (n) => `Disconnect ${plural(n, 'bill')} from LegiScan? They stay on Monitored Bills.`,
    yes: 'Disconnect',
    pendingMode: 'Unfollow',
    saved: 'Unfollow',
    done: (n) => `${plural(n, 'bill')} disconnected and moved to Disconnected.`,
    none: 'No bills were disconnected',
  },
  IgnoreDisconnectedAll: {
    targets: () => visibleBills.filter((b) => tabOf(b) === 'disconnected' && !pending.has(b.bill_id)),
    shown: () => activeTab === 'disconnected',
    button: (n) => `Move all ${n.toLocaleString()} to Ignored`,
    question: (n) => `Move ${plural(n, 'bill')} to Ignored? They stay on Monitored Bills.`,
    yes: 'Move to Ignored',
    pendingMode: 'Ignore',
    saved: 'Ignore',
    done: (n) => `${plural(n, 'bill')} moved to Ignored.`,
    none: 'No bills were moved to Ignored',
  },
  InactiveAll: {
    targets: () => visibleBills.filter((b) => tabOf(b) !== 'inactive' && !pending.has(b.bill_id)),
    shown: () => activeTab !== 'inactive' && activeTab !== 'following',
    button: (n) => `Move all ${n.toLocaleString()} to Inactive`,
    question: (n) => {
      const connected = BULK.InactiveAll.targets().filter((b) => tabOf(b) === 'connected').length;
      return `Move ${plural(n, 'bill')} to Inactive?${connected ? ` ${plural(connected, 'connected bill')} will be disconnected from LegiScan.` : ''}`;
    },
    yes: 'Move to Inactive',
    pendingMode: 'Inactive',
    saved: 'Inactive',
    done: (n) => `${plural(n, 'bill')} moved to Inactive.`,
    none: 'No bills were moved to Inactive',
  },
};

function updateBulkControls() {
  Object.entries(BULK).forEach(([mode, def]) => {
    const btn = $(`btn${mode}`);
    const n = def.targets().length;
    btn.hidden = !def.shown() || !n || Boolean(bulk) || Boolean(bulkConfirm);
    btn.textContent = def.button(n);
  });
  const confirm = $('bulkConfirm');
  const def = BULK[bulkConfirm];
  const n = def ? def.targets().length : 0;
  if (!def || !n || !def.shown() || bulk) {
    bulkConfirm = '';
    confirm.hidden = true;
    return;
  }
  confirm.hidden = false;
  $('bulkConfirmText').textContent = def.question(n);
  $('bulkYes').textContent = def.yes;
}

function askBulk(mode) {
  if (!inFileMaker() && !isDev()) {
    toast('This action only works inside FileMaker.', true);
    return;
  }
  bulkConfirm = mode;
  updateBulkControls();
  $('bulkNo').focus();
}

function finishBulk() {
  if (!bulk) return null;
  const done = bulk;
  clearTimeout(done.timer);
  done.ids.forEach((id) => pending.delete(id));
  bulk = null;
  return done;
}

function runBulk() {
  const mode = bulkConfirm;
  const def = BULK[mode];
  bulkConfirm = '';
  if (!def) return;
  const targets = def.targets();
  if (!targets.length) {
    updateBulkControls();
    return;
  }
  const ids = targets.map((b) => b.bill_id);
  const timer = setTimeout(() => {
    finishBulk();
    toast('No response from FileMaker. Refresh to check which bills changed.', true);
    applyFilters({ keepScroll: true });
  }, BULK_TIMEOUT_MS);
  bulk = { mode, ids, timer };
  ids.forEach((id) => pending.set(id, { mode: def.pendingMode, stance: '', timer }));
  applyFilters({ keepScroll: true });

  if (inFileMaker()) {
    runScript({ mode, state: currentState, bill_ids: ids });
  } else {
    // Local preview only: nothing is saved anywhere.
    setTimeout(() => window.billBulkResult({ mode, ok: true, bill_ids: ids, skipped: [], disconnectFailed: [] }), 400);
  }
}

/**
 * Called by FileMaker via "Perform JavaScript in Web Viewer" once a bulk action has finished.
 * @param {string|Object} data - { mode, ok, error, bill_ids, skipped, failed, disconnectFailed }
 */
window.billBulkResult = function (data) {
  let result = data;
  if (typeof data === 'string') {
    try {
      result = JSON.parse(data);
    } catch (e) {
      result = { ok: false };
    }
  }
  const done = finishBulk();
  const mode = result.mode || done?.mode || 'IgnoreAll';
  const def = BULK[mode] ?? BULK.IgnoreAll;
  const asSet = (list) => new Set((Array.isArray(list) ? list : []).map(String));
  const skipped = asSet(result.skipped);
  const disconnectFailed = asSet(result.disconnectFailed);
  let changed = 0;

  if (result.ok) {
    const ids = asSet(result.bill_ids);
    allBills.forEach((bill) => {
      if (!ids.has(bill.bill_id) || skipped.has(bill.bill_id)) return;
      applySavedAction(bill, def.saved, { disconnected: !disconnectFailed.has(bill.bill_id) });
      changed += 1;
    });
    if (result.failed) toast(`${def.done(changed)} ${plural(result.failed, 'bill')} could not be updated. Refresh to check them.`, true);
    else toast(def.done(changed));
    if (disconnectFailed.size) {
      const where = mode === 'DisconnectAll' ? 'They are still connected here.' : 'They are inactive here, but may still be monitored on LegiScan.';
      toast(`LegiScan did not confirm the disconnect for ${plural(disconnectFailed.size, 'bill')}. ${where}`, true);
    }
  } else {
    toast(`${def.none}${result.error ? ` (FileMaker error ${result.error})` : ''}. Nothing changed on this screen.`, true);
  }
  applyFilters({ keepScroll: true });
};

// ─── Explain with ChatGPT ────────────────────────────────────────────────────

function stateName() {
  const select = $('stateSelect');
  const option = select.options[select.selectedIndex];
  return option && option.value ? option.textContent.trim() : currentState;
}

function chatGptPrompt(bill) {
  const title = (clean(bill.title) || clean(bill.summary)).trim().replace(/\.+$/, '');
  const shortTitle = title.length > 400 ? `${title.slice(0, 400)}…` : title;
  const year = /^\d{4}/.test(clean(bill.intro_date)) ? clean(bill.intro_date).slice(0, 4) : '';
  const parts = [
    `Explain ${stateName()} ${billLabel(bill)}${year ? ` (introduced ${year})` : ''}${shortTitle ? `: "${shortTitle}"` : ''}.`,
    'Summarize what it does, who it affects, and arguments for and against. Also include the legislative journey, including the changes created by adopted amendments; a concise summary; a one-sentence summary for publication to the public; and some options for a short title with "- 2026" at the end.',
  ];
  if (/^https?:\/\//i.test(clean(bill.url))) parts.push(`LegiScan: ${clean(bill.url)}`);
  return parts.join(' ');
}

// Opens a new chat in the user's default browser, where they are signed in to ChatGPT.
// Goes through FileMaker's Open URL (script mode openUrl) so the page doesn't load inside the web viewer.
function openInChatGPT(bill) {
  const url = `https://chatgpt.com/?q=${encodeURIComponent(chatGptPrompt(bill))}`;
  if (inFileMaker()) runScript({ mode: 'openUrl', url });
  else window.open(url, '_blank');
}

// ─── ChatGPT explanation popup (no longer opened by the button; kept for reference) ───

function setBackgroundInert(on) {
  document.querySelectorAll('.topbar, .filters, #mainSplit').forEach((el) => { el.inert = on; });
}

function showExplainLoading() {
  $('explainBody').innerHTML = '<div class="explain-message"><span class="spinner" aria-hidden="true"></span><p>Getting the explanation. A new one can take up to a minute.</p></div>';
}

function showExplainError(message) {
  $('explainBody').innerHTML = `<div class="explain-message"><p>${escHtml(message)}</p><button type="button" class="btn btn-quiet" data-explain-retry>Try again</button></div>`;
}

function showExplainHtml(html) {
  // Sandboxed without allow-scripts, so no script in the returned HTML can run.
  const frame = document.createElement('iframe');
  frame.className = 'explain-frame';
  frame.title = 'ChatGPT explanation';
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.srcdoc = html;
  $('explainBody').replaceChildren(frame);
}

function requestExplanation(bill) {
  const id = bill.bill_id;
  if (explanations.has(id)) {
    showExplainHtml(explanations.get(id));
    return;
  }
  showExplainLoading();
  if (explainRequests.has(id)) return;

  if (!inFileMaker() && !isDev()) {
    showExplainError('Explanations only work inside FileMaker.');
    return;
  }

  explainRequests.set(id, setTimeout(() => {
    explainRequests.delete(id);
    if (explainBillId === id) showExplainError('No response from FileMaker. Try again in a moment.');
  }, EXPLAIN_TIMEOUT_MS));

  if (inFileMaker()) {
    runScript({ mode: 'explain', bill_id: id });
  } else {
    // Local preview only: a sample, not a real explanation.
    setTimeout(() => window.billExplanationResult({
      bill_id: id,
      ok: true,
      html: `<!DOCTYPE html><html><head><style>body{font-family:Arial,sans-serif}h1{font-size:1.5em;color:#333}p{color:#666}</style></head><body><h1>Bill: Sample explanation</h1><p><strong>Summary:</strong> ${escHtml(clean(bill.summary))}</p><h1>Current Law</h1><p>Local preview only.</p></body></html>`,
    }), 600);
  }
}

function openExplanation(bill) {
  explainBillId = bill.bill_id;
  explainReturnFocus = document.activeElement;
  $('explainTitle').textContent = `${billLabel(bill)}: ChatGPT explanation`;
  $('explainModal').hidden = false;
  setBackgroundInert(true);
  requestExplanation(bill);
  $('explainClose').focus();
}

function closeExplanation() {
  explainBillId = '';
  $('explainModal').hidden = true;
  $('explainBody').replaceChildren();
  setBackgroundInert(false);
  if (explainReturnFocus?.isConnected) explainReturnFocus.focus();
  explainReturnFocus = null;
}

/**
 * Called by FileMaker via "Perform JavaScript in Web Viewer" once the server
 * script has finished.
 * @param {string|Object} data - { bill_id, ok, html, error, message }
 */
window.billExplanationResult = function (data) {
  let result = data;
  if (typeof data === 'string') {
    try {
      result = JSON.parse(data);
    } catch (e) {
      if (explainBillId) showExplainError('FileMaker sent back a result that could not be read.');
      return;
    }
  }

  const id = String(result.bill_id ?? '');
  clearTimeout(explainRequests.get(id));
  explainRequests.delete(id);

  if (result.ok && result.html) explanations.set(id, result.html);
  if (explainBillId !== id) return; // the popup was closed or moved on

  if (result.ok && result.html) {
    showExplainHtml(result.html);
  } else {
    const code = result.error ? ` (FileMaker error ${result.error})` : '';
    showExplainError(result.message || `The explanation could not be loaded${code}.`);
  }
};

// ─── Loading data ────────────────────────────────────────────────────────────

function requestData(state) {
  status = 'loading';
  allBills = [];
  visibleBills = [];
  applyFilters();

  if (inFileMaker()) {
    runScript({ mode: 'loadData', state });
  } else if (isDev()) {
    loadDevData();
  } else {
    status = 'error';
    applyFilters();
  }
}

function loadDevData() {
  fetch('./data.json')
    .then((r) => r.json())
    // Local preview: pretend the first bills marked Following are on Monitored Bills, every third one disconnected.
    .then((data) => window.loadBills(data, data
      .filter((b) => ['following', 'imported'].includes(String(b.statusImport).toLowerCase()))
      .map((b, i) => `${b.bill_id},${i % 3 === 2 ? '' : '1'}`)
      .join('|')))
    .catch((e) => console.warn('Dev: could not auto-load data.json:', e));
}

/**
 * Reads the Monitored Bills list FileMaker sends: one "bill_id,legisScanActive"
 * row per BillMonitor record, rows separated by | or new lines.
 * Returns null when nothing was sent (an older FileMaker script).
 */
function parseMonitor(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw);
  if (text.startsWith('?')) return null; // a FileMaker SQL error
  const map = new Map();
  text.split(/[|\r\n]+/).forEach((row) => {
    const [id, flag = ''] = row.split(',');
    const billId = (id ?? '').trim();
    if (!billId) return;
    const active = flag.trim() !== '' && flag.trim() !== '0';
    map.set(billId, (map.get(billId) ?? false) || active);
  });
  return map;
}

/**
 * Called by FileMaker via "Perform JavaScript in Web Viewer".
 * @param {string|Array} data - JSON string or array of bill objects
 * @param {string} [monitorRows] - Monitored Bills rows, see parseMonitor
 */
window.loadBills = function (data, monitorRows) {
  monitor = parseMonitor(monitorRows);
  let bills = data;
  if (typeof data === 'string') {
    try {
      bills = JSON.parse(data);
    } catch (e) {
      console.error('loadBills: failed to parse JSON', e);
      bills = null;
    }
  }
  const valid = Array.isArray(bills);
  status = valid ? 'ready' : 'error';

  const previous = selectedId;
  // A record with no bill_id can't be followed or ignored, so it isn't listed.
  allBills = valid ? bills.filter((b) => b && !isErrorValue(b.bill_id)) : [];
  allBills.forEach((b) => {
    b.bill_id = String(b.bill_id);
    b._haystack = [b.number, clean(b.summary), b.title].join(' ').toLowerCase();
  });
  selectedId = allBills.some((b) => b.bill_id === previous) ? previous : '';

  buildFilterOptions();
  applyFilters();
};

function setSelectOptions(id, values) {
  const sel = $(id);
  const current = sel.value;
  while (sel.options.length > 1) sel.remove(1);
  values.forEach((v) => sel.add(new Option(v, v)));
  sel.value = values.includes(current) ? current : '';
  return sel.value;
}

function uniqueValues(key) {
  return [...new Set(allBills.map((b) => clean(b[key])).filter(Boolean))].sort();
}

function buildFilterOptions() {
  filters.category = setSelectOptions('filterCategory', uniqueValues('issue_category'));
  filters.recommendation = setSelectOptions('filterRecommendation', uniqueValues('recommendation'));

  const statuses = uniqueValues('status');
  filters.billStatus = filters.billStatus.filter((s) => statuses.includes(s));
  $('billStatusChips').innerHTML = statuses
    .map((s) => `<button type="button" class="chip" data-status="${escHtml(s)}" aria-pressed="${filters.billStatus.includes(s)}">${escHtml(s)}</button>`)
    .join('');
}

// ─── Filters UI ──────────────────────────────────────────────────────────────

function syncSlider() {
  $('followLabel').textContent = `${filters.followMin}–${filters.followMax}`;
  $('followFill').style.left = `${filters.followMin}%`;
  $('followFill').style.width = `${filters.followMax - filters.followMin}%`;
}

function clearAllFilters() {
  filters = emptyFilters();
  $('searchInput').value = '';
  ['filterCategory', 'filterRecommendation', 'statusDateFrom', 'statusDateTo', 'introDateFrom', 'introDateTo'].forEach((id) => { $(id).value = ''; });
  $('followMin').value = 0;
  $('followMax').value = 100;
  document.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', 'false'));
  syncSlider();
  applyFilters();
}

function setTab(tab) {
  activeTab = tab;
  bulkConfirm = '';
  document.querySelectorAll('.tab').forEach((t) => {
    const active = t.dataset.tab === tab;
    t.classList.toggle('is-active', active);
    t.setAttribute('aria-selected', String(active));
  });
  applyFilters();
}

function updateSortButton() {
  const btn = $('sortDir');
  btn.textContent = sortDir === 'asc' ? '↑' : '↓';
  btn.setAttribute('aria-label', sortDir === 'asc' ? 'Sort ascending' : 'Sort descending');
}

function saveState(state) {
  try {
    localStorage.setItem(STATE_STORAGE_KEY, state);
  } catch (e) { /* storage is optional here */ }
}

function readSavedState() {
  try {
    return localStorage.getItem(STATE_STORAGE_KEY) ?? '';
  } catch (e) {
    return '';
  }
}

function setupEventListeners() {
  $('searchInput').addEventListener('input', (e) => {
    filters.search = e.target.value;
    applyFiltersSoon();
  });

  $('filterCategory').addEventListener('change', (e) => { filters.category = e.target.value; applyFilters(); });
  $('filterRecommendation').addEventListener('change', (e) => { filters.recommendation = e.target.value; applyFilters(); });

  ['statusDateFrom', 'statusDateTo', 'introDateFrom', 'introDateTo'].forEach((id) => {
    $(id).addEventListener('change', (e) => { filters[id] = e.target.value; applyFilters(); });
  });

  $('followMin').addEventListener('input', (e) => {
    const v = Math.min(parseInt(e.target.value, 10), filters.followMax);
    e.target.value = v;
    filters.followMin = v;
    syncSlider();
    applyFiltersSoon();
  });
  $('followMax').addEventListener('input', (e) => {
    const v = Math.max(parseInt(e.target.value, 10), filters.followMin);
    e.target.value = v;
    filters.followMax = v;
    syncSlider();
    applyFiltersSoon();
  });

  $('billStatusChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const value = chip.dataset.status;
    const on = chip.getAttribute('aria-pressed') !== 'true';
    chip.setAttribute('aria-pressed', String(on));
    filters.billStatus = on ? [...filters.billStatus, value] : filters.billStatus.filter((s) => s !== value);
    applyFilters();
  });

  $('btnMoreFilters').addEventListener('click', (e) => {
    const panel = $('moreFilters');
    panel.hidden = !panel.hidden;
    e.currentTarget.setAttribute('aria-expanded', String(!panel.hidden));
    renderList();
  });

  $('clearFilters').addEventListener('click', clearAllFilters);

  document.querySelectorAll('.tab').forEach((t) => {
    t.addEventListener('click', () => setTab(t.dataset.tab));
  });

  $('sortSelect').addEventListener('change', (e) => {
    sortKey = e.target.value;
    sortDir = DEFAULT_DIR[sortKey];
    updateSortButton();
    selectedId = ''; // a new order starts from the top of the list
    applyFilters();
  });
  $('sortDir').addEventListener('click', () => {
    sortDir = sortDir === 'asc' ? 'desc' : 'asc';
    updateSortButton();
    selectedId = '';
    applyFilters();
  });

  $('stateSelect').addEventListener('change', (e) => {
    currentState = e.target.value;
    saveState(currentState);
    updateRefreshButton();
    if (currentState) {
      requestData(currentState);
    } else {
      status = 'idle';
      allBills = [];
      visibleBills = [];
      buildFilterOptions();
      applyFilters();
    }
  });

  $('btnRefresh').addEventListener('click', () => {
    if (currentState) requestData(currentState);
    else if (isDev()) loadDevData();
  });

  // Opens the Monitored Bills window, or brings it forward if it is already open.
  $('btnMonitoredBills').addEventListener('click', () => {
    if (inFileMaker()) runScript({ mode: 'openMonitoredBills' });
    else toast('Monitored Bills only opens inside FileMaker.', true);
  });

  // The list redraws as it scrolls.
  let scrollFrame = 0;
  $('listScroll').addEventListener('scroll', () => {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      renderList();
    });
  });
  window.addEventListener('resize', () => renderList());

  $('listSpacer').addEventListener('click', (e) => {
    const goto = e.target.closest('[data-goto]');
    if (goto) {
      if (inFileMaker()) runScript({ mode: 'goToRecord', bill_id: goto.dataset.goto });
      else toast('Go to Record only works inside FileMaker.', true);
      return;
    }
    const row = e.target.closest('.row');
    if (row) selectBill(row.dataset.id);
  });

  $('btnIgnoreAll').addEventListener('click', () => askBulk('IgnoreAll'));
  $('btnDisconnectAll').addEventListener('click', () => askBulk('DisconnectAll'));
  $('btnIgnoreDisconnectedAll').addEventListener('click', () => askBulk('IgnoreDisconnectedAll'));
  $('btnInactiveAll').addEventListener('click', () => askBulk('InactiveAll'));
  $('bulkNo').addEventListener('click', () => {
    bulkConfirm = '';
    updateBulkControls();
  });
  $('bulkYes').addEventListener('click', runBulk);

  $('detail').addEventListener('click', (e) => {
    const bill = visibleBills.find((b) => b.bill_id === selectedId);
    if (!bill) return;
    if (e.target.closest('[data-explain]')) {
      openInChatGPT(bill);
      return;
    }
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    if (btn.dataset.action === 'openUrl') {
      if (inFileMaker()) runScript({ mode: 'openUrl', url: bill.url });
      else window.open(bill.url, '_blank');
      return;
    }
    startAction(bill, btn.dataset.action, btn.dataset.stance);
  });

  $('explainClose').addEventListener('click', closeExplanation);
  $('explainModal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) {
      closeExplanation();
    } else if (e.target.closest('[data-explain-retry]')) {
      const bill = allBills.find((b) => b.bill_id === explainBillId);
      if (bill) requestExplanation(bill);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (explainBillId) {
      if (e.key === 'Escape') closeExplanation();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    if (e.target.closest?.('input, select, textarea')) return;
    e.preventDefault();
    moveSelection(e.key === 'ArrowDown' ? 1 : -1);
  });
}

function updateRefreshButton() {
  $('btnRefresh').disabled = !currentState && !isDev();
}

// ─── Init ────────────────────────────────────────────────────────────────────

setupEventListeners();
syncSlider();
updateSortButton();

currentState = readSavedState();
$('stateSelect').value = currentState;
if ($('stateSelect').value !== currentState) currentState = '';
updateRefreshButton();
applyFilters();
try {
  localStorage.removeItem('legisact.billSelection.view'); // Quick review was removed
} catch (e) { /* storage is optional here */ }

if (inFileMaker() && currentState) {
  requestData(currentState);
} else if (isDev()) {
  loadDevData();
}
