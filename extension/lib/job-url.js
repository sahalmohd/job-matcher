/**
 * Job identity: turning whatever URL a page gave us into one stable key per job.
 *
 * Each site keeps the job's id somewhere different, and often in the query
 * string (Indeed's `jk`, LinkedIn's `currentJobId`). Stripping the query makes
 * every Indeed job the same job, so ids are extracted per site instead.
 *
 * Loaded by the service worker and by every content script.
 */
const JobUrl = (() => {
  /** How long after a job switch the old description may still be on screen. */
  const STALE_DETAIL_MS = 5000;

  const onSite = (host, site) => host === site || host.endsWith(`.${site}`);

  /** Canonical URL if this one identifies a specific job, otherwise null. */
  function canonical(u) {
    const q = u.searchParams;

    if (onSite(u.hostname, 'linkedin.com')) {
      // /jobs/view/123 or /jobs/view/some-title-at-company-123
      const inPath = u.pathname.match(/\/jobs\/view\/(?:[^/]*-)?(\d+)\/?$/);
      const id = inPath ? inPath[1] : q.get('currentJobId');
      return id ? `${u.origin}/jobs/view/${id}` : null;
    }

    if (onSite(u.hostname, 'indeed.com')) {
      const id = q.get('jk') || q.get('vjk');
      return id ? `${u.origin}/viewjob?jk=${encodeURIComponent(id)}` : null;
    }

    if (onSite(u.hostname, 'glassdoor.com')) {
      const id = q.get('jl') || q.get('jobListingId');
      if (id) return `${u.origin}/job-listing/j?jl=${encodeURIComponent(id)}`;
      return u.pathname.startsWith('/job-listing/') ? u.origin + u.pathname : null;
    }

    return u.origin + u.pathname.replace(/\/$/, '');
  }

  function parse(url) {
    try {
      return new URL(url);
    } catch {
      return null;
    }
  }

  /** Canonical URL, or the original when it does not identify a job. */
  function normalize(url) {
    if (!url) return '';
    const u = parse(url);
    if (!u) return url.split('?')[0].replace(/\/$/, '');
    return canonical(u) || u.href;
  }

  /** True when the URL points at one specific job rather than, say, a search page. */
  function identifiesJob(url) {
    const u = url && parse(url);
    return !!(u && canonical(u));
  }

  /**
   * The URL to store a job under; unique per job.
   *
   * When the page URL names no job (a search page with the job in a side
   * panel), title and company go in the fragment. The link still opens the
   * page, and two different jobs no longer share a key.
   */
  function forJob(job) {
    const url = job && job.url;
    if (!url) return '';
    const u = parse(url);
    if (!u || canonical(u)) return normalize(url);
    if (u.hash.startsWith('#jm=')) return u.href;
    u.hash = 'jm=' + encodeURIComponent(`${job.title || ''}|${job.company || ''}`.toLowerCase());
    return u.href;
  }

  /** Map key for a job, including jobs with no URL at all. */
  function key(job) {
    return forJob(job) || `${job?.title || ''}|${job?.company || ''}`.toLowerCase();
  }

  /**
   * Decides whether a description read off the page is news.
   *
   * On single-page job sites the URL changes before the description does, so
   * for a moment the previous job's text sits under the new job's id. An
   * unchanged description under a new key is held back for a few seconds; if it
   * is still there after that, it is a genuine repost.
   */
  function createDetailTracker(now = Date.now) {
    const sent = new Map();
    let last = null;
    let pending = null;

    return function isNew(detail) {
      if (!detail || !detail.description) return false;
      const k = key(detail);
      if (sent.get(k) === detail.description) return false;

      if (last && last.key !== k && last.description === detail.description) {
        if (!pending || pending !== k) {
          pending = k;
          last.heldSince = now();
          return false;
        }
        if (now() - last.heldSince < STALE_DETAIL_MS) return false;
      }

      pending = null;
      last = { key: k, description: detail.description };
      sent.set(k, detail.description);
      return true;
    };
  }

  return { normalize, identifiesJob, forJob, key, createDetailTracker, STALE_DETAIL_MS };
})();
