'use strict';

// Runs each content script against a stand-in page. The stand-in only answers
// selectors, so this checks that the scripts run and what they report, not that
// their selectors still match the live sites.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EXT = path.join(__dirname, '..', 'extension');

function runContentScript(site, { href, mode = 'interactive', card, detail = {} }) {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  const entry = manifest.content_scripts.find((c) => c.js.some((f) => f.endsWith(`/${site}.js`)));
  const sent = [];
  const timers = [];
  const el = (textContent, extra = {}) => ({ textContent, closest: () => null, dataset: {}, ...extra });
  const lookup = (map) => (selector) => {
    const hit = Object.keys(map).find((key) => selector.includes(key));
    return hit ? map[hit] : null;
  };
  const cardEl = {
    querySelector: lookup({ [card.titleSelector]: el(card.title, { href: card.href, dataset: card.dataset || {} }) }),
  };
  const context = vm.createContext({
    URL, console: { log() {} }, clearTimeout() {},
    window: { location: new URL(href), scrollTo() {} },
    document: {
      body: { scrollHeight: 0 },
      querySelectorAll: () => [cardEl],
      querySelector: lookup(Object.fromEntries(Object.entries(detail).map(([k, v]) => [k, el(v)]))),
    },
    MutationObserver: class { observe() {} },
    setInterval() {},
    setTimeout: (fn) => timers.push(fn),
    chrome: {
      runtime: {
        sendMessage(message, cb) {
          sent.push(message);
          if (cb) cb(message.type === 'GET_TAB_MODE' ? { mode } : { status: 'ok' });
        },
      },
    },
  });
  // Load exactly the files the manifest lists, in its order.
  for (const file of entry.js) vm.runInContext(fs.readFileSync(path.join(EXT, file), 'utf8'), context);
  for (let i = 0; i < 20 && timers.length; i++) timers.shift()();

  // Objects from the vm have another realm's prototypes; compare plain copies.
  return JSON.parse(JSON.stringify(sent)).filter((m) => m.jobs).flatMap((m) => m.jobs);
}

const LINKEDIN_CARD = {
  titleSelector: '/jobs/view/', title: 'Backend Engineer',
  href: 'https://www.linkedin.com/jobs/view/7/?trk=x',
};

for (const mode of ['interactive', 'scan']) {
  test(`LinkedIn cards and the selected job are reported (${mode})`, () => {
    const jobs = runContentScript('linkedin', {
      href: 'https://www.linkedin.com/jobs/search/?currentJobId=8',
      mode,
      card: LINKEDIN_CARD,
      detail: { 'jobs-description__content': 'A full description of the job.' },
    });
    assert.deepEqual(jobs.map((j) => j.url).sort(), [
      'https://www.linkedin.com/jobs/view/7',
      'https://www.linkedin.com/jobs/view/8',
    ]);
    assert.equal(jobs.find((j) => j.url.endsWith('/8')).fullDescription, true);
  });
}

test('Indeed cards and the selected job are reported by job id', () => {
  const jobs = runContentScript('indeed', {
    href: 'https://www.indeed.com/jobs?q=dev&vjk=b2',
    card: {
      titleSelector: 'jobTitle', title: 'Backend Engineer',
      href: 'https://www.indeed.com/pagead/clk?mo=r&ad=xyz', dataset: { jk: 'a1' },
    },
    detail: { jobDescriptionText: 'A full description of the job.' },
  });
  assert.deepEqual(jobs.map((j) => j.url).sort(), [
    'https://www.indeed.com/viewjob?jk=a1',
    'https://www.indeed.com/viewjob?jk=b2',
  ]);
});

test('Glassdoor cards are reported by job id', () => {
  const jobs = runContentScript('glassdoor', {
    href: 'https://www.glassdoor.com/Job/jobs.htm?q=dev',
    card: {
      titleSelector: 'job-title', title: 'Backend Engineer',
      href: 'https://www.glassdoor.com/job-listing/dev-JV_1.htm?jl=9&src=x',
    },
  });
  assert.deepEqual(jobs.map((j) => j.url), ['https://www.glassdoor.com/job-listing/j?jl=9']);
});
