// node-fetch v3 is ESM; dynamic import keeps CommonJS compatibility
const fetch = (...args) => import("node-fetch").then(({ default: fetch }) => fetch(...args));

const SEARCH_CACHE_TTL_MS = 2 * 60 * 1000;
const PROFILE_CACHE_TTL_MS = 30 * 60 * 1000;
const RATE_LIMIT_CACHE_TTL_MS = 15 * 1000;
const WEBSITE_EMAIL_CACHE_TTL_MS = 60 * 60 * 1000;
const README_EMAIL_CACHE_TTL_MS = 30 * 60 * 1000;
const REPO_CACHE_TTL_MS = 30 * 60 * 1000;
const COMMIT_CONTACT_CACHE_TTL_MS = 60 * 60 * 1000;
const REPO_DOC_EMAIL_CACHE_TTL_MS = 60 * 60 * 1000;
const WEB_CONTACT_CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_CACHE_ITEMS = 1500;
const MAX_REPOS_FOR_COMMIT_LOOKUP = 4;
const MAX_REPOS_FOR_DOC_LOOKUP = 3;
const MAX_COMMITS_PER_REPO = 10;
const MAX_CONTENT_BYTES = 1024 * 1024;
const MAX_WEB_LOOKUP_PAGES = 60;
const MAX_WEB_LOOKUP_BYTES = 2 * 1024 * 1024;
const REPO_CONTACT_PATHS = ["CONTACT.md", "SECURITY.md", ".github/SECURITY.md", "package.json"];
const WEBSITE_CONTACT_PATHS = [
  "/",
  "/contact",
  "/contact-us",
  "/about",
  "/about-us",
  "/team",
  "/people",
  "/staff",
  "/leadership",
  "/company",
  "/careers",
  "/jobs",
  "/press",
  "/media",
  "/support",
  "/help",
  "/impressum",
  "/legal",
  "/privacy",
  "/security"
];
const CONTACT_URL_RE = /contact|about|team|people|staff|leadership|founder|company|careers|jobs|press|media|support|help|impressum|legal|privacy|security/i;
const SKIP_URL_RE = /\.(?:7z|avi|css|docx?|eot|gif|gz|ico|jpe?g|js|json|map|mov|mp3|mp4|pdf|png|rar|rss|svg|tar|tgz|ttf|webm|webp|woff2?|xml|zip)(?:$|[?#])/i;
const GENERIC_NAME_RE = /^(?:about|account|admin|all rights reserved|blog|careers|company|contact|contact us|copyright|customer support|data protection|email|facebook|follow us|founder outreach|github|hello|help|home|impressum|instagram|legal|linkedin|media|menu|newsletter|people|press|privacy|privacy policy|security|staff|subscribe|support|team|terms|terms of service|twitter|x|youtube)$/i;

const searchCache = new Map();
const profileCache = new Map();
const rateLimitCache = new Map();
const websiteEmailCache = new Map();
const readmeEmailCache = new Map();
const repoCache = new Map();
const commitContactCache = new Map();
const repoDocEmailCache = new Map();
const webContactCache = new Map();

function trimCache(cache) {
  while (cache.size > MAX_CACHE_ITEMS) {
    cache.delete(cache.keys().next().value);
  }
}

async function cached(cache, key, ttlMs, loader) {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now) {
    return hit.promise || hit.value;
  }

  const promise = Promise.resolve().then(loader);
  cache.set(key, { expiresAt: now + ttlMs, promise });

  try {
    const value = await promise;
    cache.set(key, { expiresAt: Date.now() + ttlMs, value });
    trimCache(cache);
    return value;
  } catch (err) {
    cache.delete(key);
    throw err;
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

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
const GITHUB_NOREPLY_RE = /(?:noreply|no-reply|users\.noreply\.github\.com|github\.com)$/i;
const BOT_EMAIL_RE = /(?:bot@|dependabot|actions@github\.com|github-actions)/i;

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
  return cached(searchCache, url, SEARCH_CACHE_TTL_MS, async () => {
    const res = await fetchWithTimeout(url, { headers: ghHeaders() }, 10000);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GitHub Search error ${res.status}: ${text}`);
    }
    return res.json();
  });
}

/** Get public profile details for a username (returns public email if the user exposed it). */
async function getUserDetails(username) {
  const url = `https://api.github.com/users/${username}`;
  return cached(profileCache, username.toLowerCase(), PROFILE_CACHE_TTL_MS, async () => {
    const res = await fetchWithTimeout(url, { headers: ghHeaders() }, 8000);
    if (!res.ok) throw new Error(`GitHub API error: ${res.status}`);
    return res.json();
  });
}

async function getRateLimitStatus() {
  return cached(rateLimitCache, "rate_limit", RATE_LIMIT_CACHE_TTL_MS, async () => {
    const res = await fetchWithTimeout("https://api.github.com/rate_limit", { headers: ghHeaders() }, 6000);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GitHub Rate Limit error ${res.status}: ${text}`);
    }

    const data = await res.json();
    const formatResource = (resource) => {
      if (!resource) return null;
      return {
        limit: resource.limit,
        remaining: resource.remaining,
        used: resource.used,
        reset: resource.reset,
        resetIso: new Date(resource.reset * 1000).toISOString()
      };
    };

    return {
      tokenLoaded: Boolean(process.env.GITHUB_TOKEN),
      core: formatResource(data.resources && data.resources.core),
      search: formatResource(data.resources && data.resources.search),
      graphql: formatResource(data.resources && data.resources.graphql)
    };
  });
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

function decodeHtmlEntities(value) {
  return String(value || "")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&commat;/gi, "@")
    .replace(/&period;/gi, ".")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function cleanEmail(email) {
  const match = String(email || "").match(EMAIL_RE_SINGLE);
  return match ? match[0].toLowerCase() : null;
}

function isUsefulEmail(email) {
  const normalized = cleanEmail(email);
  if (!normalized) return false;
  if (GITHUB_NOREPLY_RE.test(normalized)) return false;
  if (BOT_EMAIL_RE.test(normalized)) return false;
  if (/@example\.(com|org|net)$/i.test(normalized)) return false;
  return true;
}

function pickBestEmailFromText(text) {
  const matches = extractEmailsFromText(text);
  if (!matches || !matches.length) return null;

  const unique = [...new Set(matches.map(cleanEmail).filter(Boolean))];
  const useful = unique.filter(isUsefulEmail);
  const candidates = useful.length ? useful : unique.filter((email) => !GITHUB_NOREPLY_RE.test(email));
  if (!candidates.length) return null;

  return candidates.sort((a, b) => {
    const ap = +/^(info|contact|hello|team|admin|support)@/i.test(a);
    const bp = +/^(info|contact|hello|team|admin|support)@/i.test(b);
    return bp - ap;
  })[0];
}

function normalizeObfuscatedEmailText(text) {
  let normalized = decodeHtmlEntities(text)
    .replace(/\s*(?:\[|\(|\{)\s*at\s*(?:\]|\)|\})\s*/gi, "@")
    .replace(/\s*(?:\[|\(|\{)\s*dot\s*(?:\]|\)|\})\s*/gi, ".")
    .replace(/\s+where\s+/gi, "@");

  for (let i = 0; i < 3; i += 1) {
    normalized = normalized
      .replace(/([a-z0-9._%+-]+)\s+at\s+([a-z0-9.-]+)/gi, "$1@$2")
      .replace(/([a-z0-9_-]+)\s+dot\s+([a-z]{2,})/gi, "$1.$2")
      .replace(/([a-z0-9._%+-]+@[\w.-]+)\s+dot\s+([a-z]{2,})/gi, "$1.$2");
  }

  return normalized;
}

function extractEmailsFromText(text) {
  const candidates = [
    String(text || ""),
    normalizeObfuscatedEmailText(text)
  ];
  const emails = [];

  for (const candidate of candidates) {
    const matches = candidate.match(EMAIL_RE_GLOBAL);
    if (matches) emails.push(...matches);
  }

  return [...new Set(emails.map(cleanEmail).filter(Boolean))];
}

function decodeCloudflareEmail(hex) {
  if (!hex || hex.length < 4 || hex.length % 2 !== 0) return null;
  try {
    const key = parseInt(hex.slice(0, 2), 16);
    let decoded = "";
    for (let i = 2; i < hex.length; i += 2) {
      decoded += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
    }
    return cleanEmail(decoded);
  } catch {
    return null;
  }
}

function extractCloudflareEmails(html) {
  const emails = [];
  const re = /data-cfemail=["']([a-f0-9]+)["']/gi;
  let match;
  while ((match = re.exec(String(html || "")))) {
    const email = decodeCloudflareEmail(match[1]);
    if (email) emails.push(email);
  }
  return [...new Set(emails)];
}

function cleanName(name) {
  const value = String(name || "").trim().replace(/\s+/g, " ");
  if (!value || value.length < 2 || value.length > 80) return null;
  if (/bot|\[bot\]|github|dependabot/i.test(value)) return null;
  if (GENERIC_NAME_RE.test(value)) return null;
  if (/^[^a-zA-Z]*$/.test(value)) return null;
  return value;
}

function htmlToText(html) {
  return decodeHtmlEntities(String(html || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(?:br|p|div|li|tr|td|h[1-6]|section|article|address)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim());
}

function findNameInText(text) {
  const cleaned = htmlToText(text)
    .replace(EMAIL_RE_GLOBAL, " ")
    .replace(/\b(?:email|e-mail|mail|contact|phone|tel|mobile|office)\b\s*:?\s*/gi, " ");
  const re = /\b([A-Z][a-z]+(?:[-'][A-Z][a-z]+)?(?:\s+[A-Z][a-z]+(?:[-'][A-Z][a-z]+)?){1,3})\b/g;
  let match;
  while ((match = re.exec(cleaned))) {
    const name = cleanName(match[1]);
    if (name) return name;
  }
  return null;
}

function extractMailtoContacts(html, sourceUrl) {
  const contacts = [];
  const re = /<a\b[^>]*href\s*=\s*["']mailto:([^"'>\s?]+)(?:\?[^"'>]*)?["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = re.exec(String(html || "")))) {
    const email = cleanEmail(decodeHtmlEntities(match[1]));
    if (!isUsefulEmail(email)) continue;

    const label = htmlToText(match[2]);
    const name = cleanName(label) || findNameInText(label);
    contacts.push({
      email,
      name,
      sourceUrl,
      emailSource: "mailto link",
      nameSource: name ? `mailto link on ${sourceUrl}` : null,
      confidence: name ? 0.92 : 0.82
    });
  }
  return contacts;
}

function extractPageContacts(html, sourceUrl) {
  const contacts = extractMailtoContacts(html, sourceUrl);
  const cfEmails = extractCloudflareEmails(html);
  for (const email of cfEmails) {
    if (isUsefulEmail(email)) {
      contacts.push({
        email,
        name: null,
        sourceUrl,
        emailSource: "Cloudflare protected email",
        nameSource: null,
        confidence: 0.76
      });
    }
  }

  const blocks = [];
  const containerRe = /<(address|article|div|li|section|tr)\b[\s\S]*?<\/\1>/gi;
  let containerMatch;
  while ((containerMatch = containerRe.exec(String(html || "")))) {
    blocks.push(containerMatch[0]);
  }
  blocks.push(...String(html || "").split(/<\/(?:address|article|div|li|p|section|td|tr)>/i));
  for (const block of blocks) {
    const text = htmlToText(block);
    if (!text || text.length < 5) continue;

    const emails = extractEmailsFromText(text);
    if (!emails.length) continue;

    const name = findNameInText(text);
    for (const email of emails) {
      if (!isUsefulEmail(email)) continue;
      contacts.push({
        email,
        name,
        sourceUrl,
        emailSource: text.includes(email) ? "website page" : "obfuscated website text",
        nameSource: name ? `near email on ${sourceUrl}` : null,
        confidence: name ? 0.78 : 0.62
      });
    }
  }

  const pageText = htmlToText(html);
  for (const email of extractEmailsFromText(pageText)) {
    if (!isUsefulEmail(email)) continue;
    contacts.push({
      email,
      name: null,
      sourceUrl,
      emailSource: "website page",
      nameSource: null,
      confidence: 0.55
    });
  }

  return contacts;
}

function mergeContact(contactMap, contact) {
  if (!contact || !isUsefulEmail(contact.email)) return;
  const email = cleanEmail(contact.email);
  const existing = contactMap.get(email);
  if (!existing) {
    contactMap.set(email, { ...contact, email });
    return;
  }

  if (!existing.name && contact.name) {
    existing.name = contact.name;
    existing.nameSource = contact.nameSource;
  }
  if ((contact.confidence || 0) > (existing.confidence || 0)) {
    existing.emailSource = contact.emailSource || existing.emailSource;
    existing.sourceUrl = contact.sourceUrl || existing.sourceUrl;
    existing.confidence = contact.confidence;
  }
  if (!existing.sources) existing.sources = [existing.sourceUrl].filter(Boolean);
  if (contact.sourceUrl && !existing.sources.includes(contact.sourceUrl)) existing.sources.push(contact.sourceUrl);
}

function normalizeWebsiteTarget(input) {
  const raw = String(input || "").trim();
  if (!raw) throw new Error("Provide a website or domain.");
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const url = new URL(withProtocol);
  url.hash = "";
  if (!url.pathname || url.pathname === "") url.pathname = "/";
  return url;
}

function normalizeHost(hostname) {
  return String(hostname || "").toLowerCase().replace(/^www\./, "");
}

function isSameWebsite(candidate, root) {
  const rootHost = normalizeHost(root.hostname);
  const candidateHost = normalizeHost(candidate.hostname);
  return candidateHost === rootHost || candidateHost.endsWith(`.${rootHost}`);
}

function scoreContactUrl(url) {
  const value = `${url.pathname} ${url.search}`.toLowerCase();
  if (SKIP_URL_RE.test(value)) return -1;
  let score = 0;
  if (/contact/.test(value)) score += 10;
  if (/about|team|people|staff|leadership|founder/.test(value)) score += 8;
  if (/company|careers|jobs|press|media|support|help/.test(value)) score += 5;
  if (/impressum|legal|privacy|security/.test(value)) score += 4;
  if (url.pathname === "/" || url.pathname === "") score += 3;
  return CONTACT_URL_RE.test(value) || score > 0 ? score : -1;
}

function extractLinksFromHtml(html, baseUrl, rootUrl) {
  const links = [];
  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match;
  while ((match = re.exec(String(html || "")))) {
    const href = decodeHtmlEntities(match[1]).trim();
    if (!href || /^mailto:|^tel:|^javascript:/i.test(href)) continue;
    try {
      const url = new URL(href, baseUrl);
      url.hash = "";
      if (!/^https?:$/i.test(url.protocol)) continue;
      if (!isSameWebsite(url, rootUrl)) continue;
      const score = scoreContactUrl(url);
      if (score < 0) continue;
      links.push({ url: url.toString(), score });
    } catch {
      // ignore malformed hrefs
    }
  }
  return links;
}

async function fetchPublicTextPage(url) {
  try {
    const res = await fetchWithTimeout(url, {
      headers: {
        "User-Agent": "GitHubUserSearch/1.2 (+public contact lookup)",
        "Accept": "text/html,application/xhtml+xml,text/plain,application/xml;q=0.9,*/*;q=0.3"
      },
      redirect: "follow"
    }, 8000);
    if (!res.ok) return null;

    const contentType = res.headers.get("content-type") || "";
    if (contentType && !/(?:text|html|xml|json|javascript)/i.test(contentType)) return null;

    const text = await res.text();
    if (!text) return null;
    return {
      url: res.url || url,
      contentType,
      text: text.length > MAX_WEB_LOOKUP_BYTES ? text.slice(0, MAX_WEB_LOOKUP_BYTES) : text
    };
  } catch {
    return null;
  }
}

async function fetchSitemapUrls(rootUrl, limit) {
  const sitemapUrl = new URL("/sitemap.xml", rootUrl.origin);
  const page = await fetchPublicTextPage(sitemapUrl.toString());
  if (!page) return [];

  const urls = [];
  const re = /<loc>\s*([^<]+)\s*<\/loc>/gi;
  let match;
  while ((match = re.exec(page.text))) {
    try {
      const url = new URL(decodeHtmlEntities(match[1]).trim());
      if (!isSameWebsite(url, rootUrl)) continue;
      const score = scoreContactUrl(url);
      if (score < 0) continue;
      urls.push({ url: url.toString(), score: score + 1 });
    } catch {
      // ignore malformed sitemap entries
    }
  }

  return urls
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(0, limit));
}

function webLookupCacheKey(target, maxPages) {
  return `${String(target || "").trim().toLowerCase()}::${maxPages}`;
}

async function crawlPublicWebsiteContacts(target, options = {}) {
  const maxPages = Math.min(Math.max(Number(options.maxPages) || 25, 1), MAX_WEB_LOOKUP_PAGES);
  const startUrl = normalizeWebsiteTarget(target);
  const key = webLookupCacheKey(startUrl.toString(), maxPages);

  return cached(webContactCache, key, WEB_CONTACT_CACHE_TTL_MS, async () => {
    const queue = [];
    const seen = new Set();
    const scannedUrls = [];
    const contactsByEmail = new Map();

    const addUrl = (candidate) => {
      try {
        const url = candidate instanceof URL ? candidate : new URL(candidate, startUrl);
        url.hash = "";
        if (!/^https?:$/i.test(url.protocol)) return;
        if (!isSameWebsite(url, startUrl)) return;
        if (SKIP_URL_RE.test(url.pathname)) return;
        const normalized = url.toString();
        if (seen.has(normalized)) return;
        seen.add(normalized);
        queue.push(normalized);
      } catch {
        // ignore invalid candidates
      }
    };

    addUrl(startUrl);
    for (const path of WEBSITE_CONTACT_PATHS) addUrl(new URL(path, startUrl.origin));

    let firstPage = true;
    while (queue.length && scannedUrls.length < maxPages) {
      const current = queue.shift();
      let page = await fetchPublicTextPage(current);

      if (!page && firstPage && startUrl.protocol === "https:") {
        const httpFallback = new URL(startUrl.toString());
        httpFallback.protocol = "http:";
        page = await fetchPublicTextPage(httpFallback.toString());
        if (page) addUrl(httpFallback);
      }

      firstPage = false;
      if (!page) continue;

      scannedUrls.push(page.url);
      for (const contact of extractPageContacts(page.text, page.url)) {
        mergeContact(contactsByEmail, contact);
      }

      if (scannedUrls.length === 1) {
        const discovered = [
          ...extractLinksFromHtml(page.text, page.url, startUrl),
          ...(await fetchSitemapUrls(startUrl, maxPages))
        ]
          .sort((a, b) => b.score - a.score)
          .slice(0, maxPages * 2);

        for (const item of discovered) addUrl(item.url);
      }
    }

    const contacts = [...contactsByEmail.values()]
      .sort((a, b) => (b.confidence || 0) - (a.confidence || 0))
      .map((contact) => ({
        email: contact.email,
        name: contact.name || null,
        sourceUrl: contact.sourceUrl || null,
        sources: contact.sources || [contact.sourceUrl].filter(Boolean),
        emailSource: contact.emailSource || "website page",
        nameSource: contact.nameSource || null,
        confidence: Number((contact.confidence || 0).toFixed(2))
      }));

    return {
      target: target,
      normalizedTarget: startUrl.toString(),
      pagesScanned: scannedUrls.length,
      scannedUrls,
      contacts
    };
  });
}

async function listUserRepos(username, limit = 8) {
  if (!username) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 8, 1), 20);
  const key = `${username.toLowerCase()}:${safeLimit}`;

  return cached(repoCache, key, REPO_CACHE_TTL_MS, async () => {
    const url = `https://api.github.com/users/${encodeURIComponent(username)}/repos?type=owner&sort=pushed&direction=desc&per_page=${safeLimit}`;
    const res = await fetchWithTimeout(url, { headers: ghHeaders() }, 8000);
    if (!res.ok) return [];
    const repos = await res.json();
    return Array.isArray(repos) ? repos.filter((repo) => repo && !repo.archived && !repo.disabled) : [];
  });
}

function decodeContentPayload(data) {
  if (!data || data.type !== "file") return "";
  if (Number(data.size) > MAX_CONTENT_BYTES) return "";

  if (typeof data.content === "string" && data.encoding === "base64") {
    try {
      return Buffer.from(data.content.replace(/\s/g, ""), "base64").toString("utf8");
    } catch {
      return "";
    }
  }

  return typeof data.content === "string" ? data.content : "";
}

async function fetchRepoReadmeText(owner, repo) {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/readme`;
  const res = await fetchWithTimeout(url, { headers: ghHeaders() }, 6000);
  if (!res.ok) return "";
  const data = await res.json();
  return decodeContentPayload(data);
}

async function fetchRepoPathText(owner, repo, filePath) {
  const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;
  const res = await fetchWithTimeout(url, { headers: ghHeaders() }, 6000);
  if (!res.ok) return "";
  const data = await res.json();
  return decodeContentPayload(data);
}

/**
 * (Optional) Fetch a website and try to extract the first email found in page content.
 */
async function fetchEmailFromWebsite(url) {
  return cached(websiteEmailCache, url, WEBSITE_EMAIL_CACHE_TTL_MS, async () => {
    try {
      const res = await fetchWithTimeout(url, {
        headers: { "User-Agent": "GitHubUserSearch/1.2" }
      }, 3500);
      if (!res.ok) return null;

      const text = await res.text();
      return pickBestEmailFromText(text);
    } catch {
      return null;
    }
  });
}

/**
 * Try to fetch a user's profile README and extract an email.
 * A user's profile README lives in repo `${username}/${username}`.
 */
async function fetchEmailFromProfileReadme(username) {
  if (!username) return null;
  return cached(readmeEmailCache, username.toLowerCase(), README_EMAIL_CACHE_TTL_MS, async () => {
    try {
      // Use GitHub API to resolve default branch + download_url
      const apiUrl = `https://api.github.com/repos/${username}/${username}/readme`;
      const res = await fetchWithTimeout(apiUrl, { headers: ghHeaders() }, 6000);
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
        const r = await fetchWithTimeout(data.download_url, { headers: { "User-Agent": "GitHubUserSearch/1.2" } }, 6000);
        if (!r.ok) return null;
        readmeText = await r.text();
      }
      if (!readmeText) return null;

      return pickBestEmailFromText(readmeText);
    } catch {
      return null;
    }
  });
}

async function fetchContactFromRecentCommits(username) {
  if (!username) return null;

  return cached(commitContactCache, username.toLowerCase(), COMMIT_CONTACT_CACHE_TTL_MS, async () => {
    try {
      const repos = (await listUserRepos(username, MAX_REPOS_FOR_COMMIT_LOOKUP))
        .filter((repo) => repo && repo.name)
        .slice(0, MAX_REPOS_FOR_COMMIT_LOOKUP);

      let fallbackName = null;
      for (const repo of repos) {
        const url = `https://api.github.com/repos/${encodeURIComponent(repo.owner.login)}/${encodeURIComponent(repo.name)}/commits?author=${encodeURIComponent(username)}&per_page=${MAX_COMMITS_PER_REPO}`;
        const res = await fetchWithTimeout(url, { headers: ghHeaders() }, 8000);
        if (!res.ok) continue;

        const commits = await res.json();
        if (!Array.isArray(commits)) continue;

        for (const item of commits) {
          const author = item && item.commit && item.commit.author ? item.commit.author : null;
          const committer = item && item.commit && item.commit.committer ? item.commit.committer : null;
          const name = cleanName(author && author.name) || cleanName(committer && committer.name);
          if (name && !fallbackName) fallbackName = name;

          const email = [author && author.email, committer && committer.email]
            .map(cleanEmail)
            .find(isUsefulEmail);
          if (email) {
            return {
              email,
              name,
              source: `public commit in ${repo.full_name || `${repo.owner.login}/${repo.name}`}`
            };
          }
        }
      }

      return fallbackName ? { email: null, name: fallbackName, source: "public commit metadata" } : null;
    } catch {
      return null;
    }
  });
}

async function fetchEmailFromTopRepoDocs(username) {
  if (!username) return null;

  return cached(repoDocEmailCache, username.toLowerCase(), REPO_DOC_EMAIL_CACHE_TTL_MS, async () => {
    try {
      const repos = (await listUserRepos(username, MAX_REPOS_FOR_DOC_LOOKUP))
        .filter((repo) => repo && repo.name)
        .slice(0, MAX_REPOS_FOR_DOC_LOOKUP);

      for (const repo of repos) {
        const owner = repo.owner && repo.owner.login ? repo.owner.login : username;
        const repoName = repo.name;
        const readmeText = await fetchRepoReadmeText(owner, repoName);
        const readmeEmail = pickBestEmailFromText(readmeText);
        if (readmeEmail) {
          return {
            email: readmeEmail,
            source: `README in ${repo.full_name || `${owner}/${repoName}`}`
          };
        }

        for (const filePath of REPO_CONTACT_PATHS) {
          const text = await fetchRepoPathText(owner, repoName, filePath);
          const email = pickBestEmailFromText(text);
          if (email) {
            return {
              email,
              source: `${filePath} in ${repo.full_name || `${owner}/${repoName}`}`
            };
          }
        }
      }

      return null;
    } catch {
      return null;
    }
  });
}

module.exports = {
  searchUsers,
  getUserDetails,
  getRateLimitStatus,
  pickEmailFromUrlString,
  fetchEmailFromWebsite,
  fetchEmailFromProfileReadme,
  listUserRepos,
  fetchContactFromRecentCommits,
  fetchEmailFromTopRepoDocs,
  crawlPublicWebsiteContacts
};
