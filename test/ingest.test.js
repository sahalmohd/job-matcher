'use strict';

// End-to-end behaviour of saving, re-scoring and scanning, run against the real
// background.js with only Chrome, the network and the clock replaced.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadScripts, LIB_DIR, REPO_ROOT } = require('../eval/load');
const { createChromeMock } = require('./helpers/chrome-mock');

const RESUME =
  'Senior backend engineer with 8 years of experience. Python, Kafka, Kubernetes, AWS, ' +
  'PostgreSQL, Docker, Terraform. Built streaming data platforms and REST APIs.';
const DESC = 'We need Python, Kafka, Kubernetes, AWS and PostgreSQL to build streaming data platforms.';
const OTHER_DESC = 'Looking for Java, Spring and Oracle experience to maintain a billing system.';

function load({ local = {}, fetch } = {}) {
  const mock = createChromeMock({ localData: { resumeText: RESUME, ...local } });
  const quiet = { log() {}, warn() {}, debug() {}, error: console.error };
  const bg = loadScripts(
    [
      ...['job-url', 'vocab', 'tfidf', 'matcher'].map((f) => path.join(LIB_DIR, `${f}.js`)),
      path.join(REPO_ROOT, 'extension', 'background.js'),
    ],
    [
      'ingestJobs', 'rescoreAllMatches', 'clearMatches', 'getStoredMatches', 'runScheduledScan',
      'getScanState', 'getScanStatus', 'checkLLMStatus', 'prioritiseForEnrichment', 'JobUrl',
    ],
    {
      chrome: mock.chrome,
      importScripts: () => {},
      fetch: fetch || (async () => { throw new Error('network disabled in tests'); }),
      AbortSignal, clearTimeout, setInterval, clearInterval, URLSearchParams,
      setTimeout: (fn, ms) => setTimeout(fn, ms / 200),
      console: quiet,
    }
  );
  return { ...bg, mock };
}

const job = (url, title, description = '', extra = {}) =>
  ({ url, title, company: 'Acme', location: 'Remote', description, platform: 'linkedin', ...extra });
const view = (id) => `https://www.linkedin.com/jobs/view/${id}`;

/** A backend whose AI gives every job `score()`; `judge(job)` false means embeddings only. */
function backend({ score = () => 92, judge = () => true, before } = {}) {
  const calls = [];
  const fetch = async (url, opts) => {
    if (!url.endsWith('/api/score')) return { ok: true, json: async () => ({}) };
    const { jobs } = JSON.parse(opts.body);
    calls.push(jobs);
    if (before) await before(calls.length);
    return {
      ok: true,
      json: async () => ({
        results: jobs.map((j) => {
          const llmScore = judge(j) ? score(j) : null;
          return { id: j.id, stage1Score: 60, llmScore, finalScore: llmScore ?? 60 };
        }),
      }),
    };
  };
  return { fetch, calls, local: { settings: { llmEnabled: true, serverUrl: 'http://backend' } } };
}

// --- Job identity ---

test('job URLs keep the id that identifies the job', () => {
  const { JobUrl } = load();
  const same = [
    ['https://www.indeed.com/viewjob?jk=a1&from=serp', 'https://www.indeed.com/viewjob?jk=a1'],
    ['https://www.indeed.com/jobs?q=dev&vjk=a1', 'https://www.indeed.com/viewjob?jk=a1'],
    ['https://www.indeed.com/rc/clk?jk=a1&bb=x', 'https://www.indeed.com/viewjob?jk=a1'],
    ['https://www.linkedin.com/jobs/view/123/?trk=x', view(123)],
    ['https://www.linkedin.com/jobs/view/data-engineer-at-acme-123', view(123)],
    ['https://www.linkedin.com/jobs/search/?currentJobId=123&keywords=x', view(123)],
    ['https://www.glassdoor.com/job-listing/dev-JV_1.htm?jl=9&src=x', 'https://www.glassdoor.com/job-listing/j?jl=9'],
    ['https://www.glassdoor.com/partner/jobListing.htm?pos=1&jobListingId=9', 'https://www.glassdoor.com/job-listing/j?jl=9'],
  ];
  for (const [input, expected] of same) {
    assert.equal(JobUrl.normalize(input), expected);
    assert.equal(JobUrl.normalize(expected), expected, 'normalizing twice changes nothing');
  }
});

test('jobs read off a page whose URL names no job stay separate', () => {
  const { JobUrl } = load();
  const url = 'https://www.glassdoor.com/Job/jobs.htm?q=dev';
  const a = JobUrl.forJob({ url, title: 'A', company: 'X' });
  assert.notEqual(a, JobUrl.forJob({ url, title: 'B', company: 'X' }));
  assert.equal(JobUrl.forJob({ url: a, title: 'A', company: 'X' }), a);
});

test('a description left on screen after switching jobs is not credited to the new one', () => {
  const { JobUrl } = load();
  let clock = 0;
  const isNew = JobUrl.createDetailTracker(() => clock);
  const at = (id, description) => ({ url: view(id), title: 'T', description });

  assert.equal(isNew(at(1, 'first')), true);
  assert.equal(isNew(at(1, 'first')), false, 'already sent');
  assert.equal(isNew(at(2, 'first')), false, 'URL moved on, text has not');
  assert.equal(isNew(at(2, 'second')), true);

  assert.equal(isNew(at(3, 'second')), false);
  clock += JobUrl.STALE_DETAIL_MS;
  assert.equal(isNew(at(3, 'second')), true, 'still there later: a genuine repost');
});

// --- Saving ---

test('Indeed jobs are not collapsed into one', async () => {
  const bg = load();
  const url = (id) => `https://www.indeed.com/viewjob?jk=${id}`;
  await bg.ingestJobs(['a', 'b', 'c'].map((id) => job(url(id), `Engineer ${id}`, DESC)), 'indeed');
  await bg.ingestJobs([job(url('d'), 'Engineer d', DESC)], 'indeed');
  assert.equal((await bg.getStoredMatches()).length, 4);
});

test('seeing only the card of a known job keeps its description and score', async () => {
  const bg = load();
  const title = 'Senior Backend Engineer, Streaming Data Platform';
  await bg.ingestJobs([job(view(1), title, DESC, { fullDescription: true })], 'linkedin');
  const [before] = await bg.getStoredMatches();

  await bg.ingestJobs([job(view(1), title, '')], 'linkedin');
  await bg.ingestJobs([job(view(1), title, 'Snippet text. '.repeat(20))], 'linkedin');

  const [after] = await bg.getStoredMatches();
  assert.equal(after.job.description, DESC);
  assert.equal(after.score, before.score);
});

test('a full description replaces a snippet and is scored', async () => {
  const bg = load();
  const title = 'Senior Backend Engineer, Streaming Data Platform';
  await bg.ingestJobs([job(view(1), title, OTHER_DESC + OTHER_DESC)], 'linkedin');
  const [before] = await bg.getStoredMatches();
  await bg.ingestJobs([job(view(1), title, DESC, { fullDescription: true })], 'linkedin');
  const [after] = await bg.getStoredMatches();
  assert.equal(after.job.description, DESC);
  assert.ok(after.score > before.score);
});

test('a card and a detail of one job in the same message are stored once', async () => {
  const bg = load();
  await bg.ingestJobs(
    [job(view(1), 'Backend Engineer', DESC, { fullDescription: true }), job(view(1), 'Backend Engineer')],
    'linkedin'
  );
  const stored = await bg.getStoredMatches();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].job.description, DESC);
});

// --- AI scores ---

test('an AI score survives the job being seen again and Re-score', async () => {
  const ai = backend();
  const bg = load(ai);
  const j = job(view(1), 'Backend Engineer', DESC, { fullDescription: true });

  await bg.ingestJobs([j], 'linkedin');
  assert.equal((await bg.getStoredMatches())[0].score, 92);

  await bg.ingestJobs([j], 'linkedin');
  assert.equal((await bg.getStoredMatches())[0].score, 92);
  assert.equal(ai.calls.length, 1, 'an unchanged job is not judged twice');

  await bg.rescoreAllMatches();
  const [match] = await bg.getStoredMatches();
  assert.equal(match.score, 92);
  assert.ok(match.localScore < 92 && match.localScore > 0);
});

test('a changed description is judged again', async () => {
  const ai = backend({ score: (j) => (j.description === DESC ? 92 : 15) });
  const bg = load(ai);
  await bg.ingestJobs([job(view(1), 'Backend Engineer', DESC, { fullDescription: true })], 'linkedin');
  await bg.ingestJobs([job(view(1), 'Backend Engineer', OTHER_DESC, { fullDescription: true })], 'linkedin');
  assert.equal((await bg.getStoredMatches())[0].score, 15);
});

test('a score made against an old resume is not kept by Re-score', async () => {
  const ai = backend();
  const bg = load(ai);
  await bg.ingestJobs([job(view(1), 'Backend Engineer', DESC)], 'linkedin');

  const store = bg.mock.chrome.storage.local._store;
  store.resumeText = 'Registered nurse, ICU ward, patient care.';
  store.settings = { llmEnabled: false };
  await bg.rescoreAllMatches();

  const [match] = await bg.getStoredMatches();
  assert.equal(match.llmScore, undefined);
  assert.equal(match.score, match.localScore);
});

test('an embedding score never replaces an AI score', async () => {
  let judging = true;
  const ai = backend({ judge: () => judging });
  const bg = load(ai);
  await bg.ingestJobs([job(view(1), 'Backend Engineer', DESC)], 'linkedin');

  // As stored by versions that did not record the resume: sent for judging again.
  const store = bg.mock.chrome.storage.local._store;
  store.matches = store.matches.map(({ resumeKey, ...m }) => m);
  judging = false;
  await bg.rescoreAllMatches();

  assert.equal(ai.calls.length, 2);
  assert.equal((await bg.getStoredMatches())[0].score, 92);
});

test('slow AI scoring neither blocks saving nor undoes what happened meanwhile', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const ai = backend({ before: (n) => (n === 1 ? gate : null) });
  const bg = load(ai);

  const first = bg.ingestJobs([job(view(1), 'Backend Engineer', DESC)], 'linkedin');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await bg.getStoredMatches()).length, 1, 'shown with its local score straight away');

  await bg.ingestJobs([job(view(2), 'Data Engineer', DESC)], 'linkedin');
  release();
  await first;
  assert.equal((await bg.getStoredMatches()).length, 2);
});

test('matches cleared during AI scoring stay cleared', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const bg = load(backend({ before: () => gate }));
  const saving = bg.ingestJobs([job(view(1), 'Backend Engineer', DESC)], 'linkedin');
  await new Promise((r) => setTimeout(r, 10));
  await bg.clearMatches();
  release();
  await saving;
  assert.equal((await bg.getStoredMatches()).length, 0);
});

// --- Backend status ---

test('backend status is reported in the shape the popup reads', async () => {
  const chat = { available: true, modelReady: true, configuredModel: 'chat-model' };
  const embeddings = { available: true, modelReady: true, configuredModel: 'embed-model' };
  const check = async (body) => {
    const bg = load({ fetch: async () => ({ ok: true, json: async () => body }) });
    return bg.checkLLMStatus('http://backend');
  };

  const ready = await check({ chat, embeddings });
  assert.equal(ready.available && ready.modelReady, true);
  assert.equal(ready.configuredModel, 'chat-model + embed-model');

  const missing = await check({ chat, embeddings: { ...embeddings, modelReady: false, hint: 'pull it' } });
  assert.equal(missing.available, true);
  assert.equal(missing.modelReady, false);
  assert.equal(missing.hint, 'pull it');

  const down = await check({ chat: { available: false, error: 'refused' }, embeddings: { available: false } });
  assert.equal(down.available, false);
  assert.equal(down.error, 'refused');
});

// --- Scans ---

/** Stand in for LinkedIn: answer each page load the way the content script would. */
function simulateLinkedIn(bg, cards, { onDetail } = {}) {
  const { chrome, listeners } = bg.mock;
  const visited = [];
  const statuses = [];
  const send = (tabId, message) => {
    for (const fn of listeners.message) fn(message, { tab: { id: tabId } }, () => {});
  };
  const load = (tabId, url) => setTimeout(() => {
    const card = cards.find((c) => c.url === url);
    if (card) {
      visited.push(card.title);
      if (onDetail && onDetail(tabId, visited.length)) return;
      send(tabId, { type: 'SCAN_JOB_DETAIL', job: { ...card, description: DESC } });
    } else {
      send(tabId, { type: 'SCAN_JOBS_LIST', jobs: url.includes('start=') ? [] : cards });
    }
  }, 2);

  const { create, update } = chrome.tabs;
  chrome.tabs.create = async (o) => { const tab = await create(o); load(tab.id, o.url); return tab; };
  chrome.tabs.update = async (id, o) => { const tab = await update(id, o); load(id, o.url); return tab; };

  const { set } = chrome.storage.local;
  chrome.storage.local.set = (items, cb) => {
    if (items.scanStatus) statuses.push(items.scanStatus.p1.state);
    return set(items, cb);
  };
  return { visited, statuses };
}

const PROFILE = { searchProfiles: [{ id: 'p1', keywords: 'backend engineer', enabled: false, interval: 60 }] };
const settle = () => new Promise((r) => setTimeout(r, 30));

test('a successful scan never reports an error, and opens relevant jobs first', async () => {
  const bg = load({ local: PROFILE });
  const cards = Array.from({ length: 30 }, (_, i) =>
    job(view(100 + i), i >= 25 ? 'Backend Engineer' : 'Office Assistant'));
  const { visited, statuses } = simulateLinkedIn(bg, cards);

  const result = await bg.runScheduledScan('p1');
  await settle();

  assert.equal(result.status, 'ok');
  assert.equal(statuses.includes('error'), false);
  assert.equal(statuses.at(-1), 'idle');
  assert.deepEqual(visited.slice(0, 5), Array(5).fill('Backend Engineer'));
  assert.equal(bg.mock.tabs.size, 0);
  assert.equal(await bg.getScanState(), null);
});

test('closing the scan tab stops the scan and frees the lock', async () => {
  const bg = load({ local: PROFILE });
  const cards = [1, 2, 3, 4].map((i) => job(view(i), `Backend Engineer ${i}`));
  let closed = false;
  const { visited } = simulateLinkedIn(bg, cards, {
    onDetail: (tabId, count) => {
      if (closed || count !== 2) return false;
      closed = true;
      bg.mock.chrome.tabs.remove(tabId);
      return true;
    },
  });

  const result = await bg.runScheduledScan('p1');
  await settle();

  assert.match(result.error, /tab was closed/);
  assert.equal(visited.length, 2, 'no further pages are opened');
  assert.equal((await bg.getScanStatus()).p1.state, 'error');
  assert.equal(await bg.getScanState(), null);

  assert.equal((await bg.runScheduledScan('p1')).status, 'ok', 'the next scan can run');
});
