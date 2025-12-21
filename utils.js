// node-fetch v3 is ESM; dynamic import keeps CommonJS compatibility
const fetch = (...args) => import("node-fetch").then(({ default: fetch }) => fetch(...args));

function ghHeaders() {
  const headers = {
    "User-Agent": "GitHubUserSearch/1.2",
    "Accept": "application/vnd.github+json"
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return headers;
}

// Balanced email pattern
const EMAIL_RE_GLOBAL = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}/gi;
const EMAIL_RE_SINGLE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}/i;

/**
 * Search GitHub users by keyword, location, and created date range.
 */
async function searchUsers({ keyword, location, createdFrom, createdTo, perPage = 20, page = 1 }) {
  if (!keyword && !location && !createdFrom && !createdTo) {
    throw new Error("Provide at least one of: 'keyword', 'location', or 'created' date filter.");
  }

  const qParts = [];
  if (keyword)   qParts.push(`${JSON.stringify(keyword)}`);            // free-text
  if (location)  qParts.push(`location:${JSON.stringify(location)}`);  // quoted for spaces
  if (createdFrom && createdTo) qParts.push(`created:${createdFrom}..${createdTo}`);
  else if (createdFrom)         qParts.push(`created:>=${createdFrom}`);
  else if (createdTo)           qParts.push(`created:<=${createdTo}`);

  const q = qParts.join(" ");
  const url = `https://api.github.com/search/users?q=${encodeURIComponent(q)}&per_page=${perPage}&page=${page}`;
  const res = await fetch(url, { headers: ghHeaders() });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub Search error ${res.status}: ${text}`);
  }
  return res.json();
}

/** Get public profile details for a username (returns public email if the user exposed it). */
async function getUserDetails(username) {
  const url = `https://api.github.com/users/${username}`;
  const res = await fetch(url, { headers: ghHeaders() });
  if (!res.ok) throw new Error(`GitHub API error: ${res.status}`);
  return res.json();
}

/**
 * Extract an email from a string that might be a URL (including "mailto:" form)
 * - Handles "mailto:alice@example.com"
 * - Handles "https://site.com/contact/alice@example.com"
 */
function pickEmailFromUrlString(str) {
  if (!str || typeof str !== "string") return null;
  const s = str.trim();

  const mailto = s.match(/^mailto:\s*([^?]+)/i);
  if (mailto && mailto[1]) {
    const candidate = mailto[1].trim();
    const m = candidate.match(EMAIL_RE_SINGLE);
    if (m) return m[0].toLowerCase();
  }

  const m = s.match(EMAIL_RE_SINGLE);
  if (m) return m[0].toLowerCase();

  return null;
}

/**
 * (Optional) Fetch a website and try to extract the first email found in page content.
 */
async function fetchEmailFromWebsite(url) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, {
      headers: { "User-Agent": "GitHubUserSearch/1.2" },
      signal: controller.signal
    });
    clearTimeout(timeout);
    if (!res.ok) return null;

    const text = await res.text();
    const matches = text.match(EMAIL_RE_GLOBAL);
    if (!matches || !matches.length) return null;

    const sorted = matches
      .map((e) => e.toLowerCase())
      .sort((a, b) => {
        const an = +/noreply|no-reply/.test(a);
        const bn = +/noreply|no-reply/.test(b);
        return an - bn; // emails without 'noreply' first
      });
    return sorted[0];
  } catch {
    return null;
  }
}

/**
 * Try to fetch a user's profile README and extract an email.
 * A user's profile README lives in repo `${username}/${username}`.
 */
async function fetchEmailFromProfileReadme(username) {
  if (!username) return null;
  try {
    // Use GitHub API to resolve default branch + download_url
    const apiUrl = `https://api.github.com/repos/${username}/${username}/readme`;
    const res = await fetch(apiUrl, { headers: ghHeaders() });
    if (!res.ok) return null; // repo likely missing
    const data = await res.json();

    let readmeText = "";
    if (data && data.content && typeof data.content === "string") {
      // API may inline Base64 content
      try { readmeText = Buffer.from(data.content, "base64").toString("utf8"); }
      catch { readmeText = ""; }
    }
    if (!readmeText && data && data.download_url) {
      // Fallback to download_url
      const r = await fetch(data.download_url, { headers: { "User-Agent": "GitHubUserSearch/1.2" } });
      if (!r.ok) return null;
      readmeText = await r.text();
    }
    if (!readmeText) return null;

    const matches = readmeText.match(EMAIL_RE_GLOBAL);
    if (!matches || !matches.length) return null;
    const sorted = matches
      .map((e) => e.toLowerCase())
      .sort((a, b) => {
        const an = +/noreply|no-reply/.test(a);
        const bn = +/noreply|no-reply/.test(b);
        return an - bn;
      });
    return sorted[0];
  } catch {
    return null;
  }
}

module.exports = {
  searchUsers,
  getUserDetails,
  pickEmailFromUrlString,
  fetchEmailFromWebsite
  ,fetchEmailFromProfileReadme
};
