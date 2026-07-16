require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { chromium } = require("playwright");
const express = require("express");
const bodyParser = require("body-parser");
const {
  searchUsers,
  getUserDetails,
  getRateLimitStatus,
  pickEmailFromUrlString,
  fetchEmailFromWebsite,
  fetchEmailFromProfileReadme,
  fetchContactFromRecentCommits,
  fetchEmailFromTopRepoDocs,
  crawlPublicWebsiteContacts
} = require("./utils");
const {
  listEmailedContacts,
  markEmailSent,
  withEmailFlags
} = require("./db");

const app = express();
const PORT = process.env.PORT || 5000;
const EMAIL_CATEGORIES = ["gmail", "outlook", "proton", "icloud", "yahoo", "personal", "education", "company"];
const EMAIL_CATEGORY_LABELS = {
  gmail: "Gmail",
  outlook: "Outlook/Microsoft",
  proton: "Proton Mail",
  icloud: "iCloud Mail",
  yahoo: "Yahoo Mail",
  personal: "Other Personal",
  education: "Education",
  company: "Company"
};
const OUTLOOK_DOMAINS = new Set(["outlook.com", "hotmail.com", "live.com", "msn.com"]);
const PROTON_DOMAINS = new Set(["proton.me", "protonmail.com", "protonmail.ch", "pm.me"]);
const ICLOUD_DOMAINS = new Set(["icloud.com", "me.com", "mac.com"]);
const YAHOO_DOMAINS = new Set(["yahoo.com", "ymail.com", "rocketmail.com"]);
const PERSONAL_DOMAINS = new Set([
  "aol.com",
  "aim.com",
  "fastmail.com",
  "fastmail.fm",
  "hey.com",
  "tuta.com",
  "tutamail.com",
  "tutanota.com",
  "tutanota.de",
  "mail.com",
  "email.com",
  "inbox.com",
  "gmx.com",
  "gmx.net",
  "gmx.de",
  "zoho.com",
  "zohomail.com",
  "yandex.com",
  "yandex.ru",
  "mail.ru",
  "bk.ru",
  "list.ru",
  "inbox.ru",
  "qq.com",
  "163.com",
  "126.com"
]);

function getEmailDomain(email) {
  const parts = String(email || "").trim().toLowerCase().split("@");
  return parts.length === 2 ? parts[1] : "";
}

function isEducationDomain(domain) {
  return (
    domain.endsWith(".edu") ||
    domain.includes(".edu.") ||
    /^edu\./.test(domain) ||
    /\.ac\.[a-z]{2,}$/.test(domain)
  );
}

function classifyEmail(email) {
  const domain = getEmailDomain(email);
  if (!domain) return null;
  if (domain === "gmail.com" || domain === "googlemail.com") return "gmail";
  if (OUTLOOK_DOMAINS.has(domain) || /^(outlook|hotmail|live|msn)\./.test(domain)) return "outlook";
  if (PROTON_DOMAINS.has(domain)) return "proton";
  if (ICLOUD_DOMAINS.has(domain)) return "icloud";
  if (YAHOO_DOMAINS.has(domain) || /^yahoo\.[a-z.]+$/.test(domain)) return "yahoo";
  if (PERSONAL_DOMAINS.has(domain)) return "personal";
  if (isEducationDomain(domain)) return "education";
  return "company";
}

function normalizeEmailCategories(value) {
  let rawCategories;
  if (Array.isArray(value)) {
    rawCategories = value;
  } else if (value && typeof value === "object") {
    rawCategories = Object.entries(value).filter(([, enabled]) => Boolean(enabled)).map(([key]) => key);
  } else {
    rawCategories = EMAIL_CATEGORIES;
  }

  return [...new Set(rawCategories.map((category) => String(category).toLowerCase()))]
    .filter((category) => EMAIL_CATEGORIES.includes(category));
}

app.use(bodyParser.json());
app.use(express.static("public")); // serve UI

app.get("/github/rate-limit", async (req, res) => {
  try {
    res.json(await getRateLimitStatus());
  } catch (err) {
    res.status(500).json({ error: "github_rate_limit_failed", message: err.message });
  }
});

app.post("/gmail/compose", (req, res) => {
  const { to, subject, body } = req.body || {};

  if (!to || !subject || !body) {
    res.status(400).json({
      error: "gmail_compose_missing_fields",
      message: "Provide to, subject, and body."
    });
    return;
  }

  try {
    const browserPath = chromium.executablePath();
    if (!fs.existsSync(browserPath)) {
      res.status(500).json({
        error: "playwright_browser_missing",
        message: "Playwright Chromium is not installed. Run: npx playwright install chromium"
      });
      return;
    }

    const logsDir = path.join(__dirname, "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const logPath = path.join(logsDir, `gmail-compose-${Date.now()}.log`);
    const logStream = fs.createWriteStream(logPath, { flags: "a" });

    const child = spawn(process.execPath, [path.join(__dirname, "scripts", "gmail-compose.js")], {
      cwd: __dirname,
      detached: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
      env: {
        ...process.env,
        GMAIL_TO: String(to),
        GMAIL_SUBJECT: String(subject),
        GMAIL_BODY: String(body)
      }
    });

    child.stdout.pipe(logStream);
    child.stderr.pipe(logStream);
    child.once("close", (code) => {
      logStream.write(`\nExited with code ${code}\n`);
      logStream.end();
    });

    child.once("spawn", () => {
      res.json({ ok: true, pid: child.pid, log: path.relative(__dirname, logPath) });
    });
    child.once("error", (err) => {
      res.status(500).json({ error: "gmail_compose_failed", message: err.message });
    });
  } catch (err) {
    res.status(500).json({ error: "gmail_compose_failed", message: err.message });
  }
});

app.post("/email/mark-sent", (req, res) => {
  const { email, username, name, profile, provider, subject } = req.body || {};

  if (!email) {
    res.status(400).json({
      error: "email_mark_sent_missing_email",
      message: "Provide email."
    });
    return;
  }

  try {
    const flag = markEmailSent({ email, username, name, profile, provider, subject });
    res.json({ ok: true, flag });
  } catch (err) {
    res.status(500).json({ error: "email_mark_sent_failed", message: err.message });
  }
});

app.get("/email/emailed-profiles", (req, res) => {
  try {
    const contacts = listEmailedContacts(req.query.limit);
    const users = contacts.map((contact) => {
      const emailCategory = classifyEmail(contact.email);
      return {
        username: contact.username || (contact.email ? contact.email.split("@")[0] : ""),
        profile: contact.profile || "",
        avatarUrl: null,
        name: contact.name || null,
        email: contact.email,
        emailCategory,
        emailCategoryLabel: emailCategory ? EMAIL_CATEGORY_LABELS[emailCategory] : null,
        publicEmail: contact.email,
        emailSource: "SQLite emailed flag",
        nameSource: contact.name ? "SQLite emailed flag" : null,
        createdAt: null,
        location: null,
        company: null,
        blog: null,
        emailed: true,
        emailedAt: contact.lastSentAt,
        emailSendCount: contact.sendCount,
        emailProvider: contact.provider || null,
        emailSubject: contact.subject || null
      };
    });

    res.json({
      ok: true,
      totalCountRaw: users.length,
      totalCountAfterFilter: users.length,
      users
    });
  } catch (err) {
    res.status(500).json({ error: "email_emailed_profiles_failed", message: err.message });
  }
});

app.post("/web/contact-lookup", async (req, res) => {
  const { target, maxPages = 25, emailCategories } = req.body || {};
  const selectedEmailCategories = normalizeEmailCategories(emailCategories);
  const activeCategoryFilter = selectedEmailCategories.length === EMAIL_CATEGORIES.length
    ? null
    : new Set(selectedEmailCategories);

  if (!target || !String(target).trim()) {
    res.status(400).json({
      error: "web_contact_lookup_missing_target",
      message: "Provide a website or domain."
    });
    return;
  }

  try {
    const lookup = await crawlPublicWebsiteContacts(target, { maxPages });
    const normalized = new URL(lookup.normalizedTarget);
    const host = normalized.hostname.replace(/^www\./i, "");
    const users = lookup.contacts.map((contact) => {
      const emailCategory = classifyEmail(contact.email);
      const local = String(contact.email || "").split("@")[0] || "contact";
      return {
        username: contact.name || `${local}@${host}`,
        profile: contact.sourceUrl || lookup.normalizedTarget,
        avatarUrl: null,
        name: contact.name || null,
        email: contact.email,
        emailCategory,
        emailCategoryLabel: emailCategory ? EMAIL_CATEGORY_LABELS[emailCategory] : null,
        publicEmail: contact.email,
        emailSource: contact.emailSource || "Website lookup",
        nameSource: contact.nameSource || null,
        createdAt: null,
        location: null,
        company: host,
        blog: contact.sourceUrl || lookup.normalizedTarget,
        sourceType: "website",
        webSourceUrl: contact.sourceUrl || lookup.normalizedTarget,
        webSources: contact.sources || [],
        confidence: contact.confidence
      };
    });

    let filteredUsers = activeCategoryFilter
      ? users.filter((user) => user.emailCategory && activeCategoryFilter.has(user.emailCategory))
      : users;
    filteredUsers = withEmailFlags(filteredUsers);

    res.json({
      ok: true,
      query: {
        target,
        normalizedTarget: lookup.normalizedTarget,
        maxPages: Number(maxPages) || 25,
        emailCategories: selectedEmailCategories
      },
      pagesScanned: lookup.pagesScanned,
      scannedUrls: lookup.scannedUrls,
      totalCountRaw: users.length,
      totalCountAfterFilter: filteredUsers.length,
      users: filteredUsers
    });
  } catch (err) {
    res.status(500).json({ error: "web_contact_lookup_failed", message: err.message });
  }
});

/**
 * ONLY FEATURE: Search GitHub users by keyword + location + created date range
 * Body:
 * {
 *   keyword?, country?, createdFrom?, createdTo?,
 *   perPage=20, page=1,
 *   emailOnly=true, scrapeWebsite=false, scrapeReadme=false, scrapeRepoDocs=false, scrapeCommits=false,
 *   emailCategories=["gmail","outlook","proton","icloud","yahoo","personal","education","company"]
 * }
 */
app.post("/github/search-users", async (req, res) => {
  const {
    keyword,
    country,
    createdFrom,
    createdTo,
    perPage = 20,
    page = 1,
    emailOnly = true,
    scrapeWebsite = false,
    scrapeReadme = false,
    scrapeRepoDocs = false,
    scrapeCommits = false,
    emailCategories
  } = req.body || {};
  const selectedEmailCategories = normalizeEmailCategories(emailCategories);
  const activeCategoryFilter = selectedEmailCategories.length === EMAIL_CATEGORIES.length
    ? null
    : new Set(selectedEmailCategories);

  try {
    // Call GitHub Search API
    const raw = await searchUsers({
      keyword,
      location: country,
      createdFrom,
      createdTo,
      perPage: Math.min(Number(perPage) || 20, 100),
      page: Number(page) || 1
    });

    const totalCountRaw = raw.total_count || 0;

    // Enrich results with profile details and best-effort email extraction
    const detailed = await Promise.all(
      (raw.items || []).map(async (u) => {
        try {
          const profile = await getUserDetails(u.login);

          // Prefer public profile email
          let name = profile.name || null;
          let nameSource = name ? "GitHub profile" : null;
          let email = (profile.email && String(profile.email).trim()) || null;
          let emailSource = email ? "GitHub profile" : null;

          // If not, check "blog" field for mailto: or embedded email
          if (!email && profile.blog) {
            email = pickEmailFromUrlString(profile.blog);
            if (email) emailSource = "GitHub profile link";
          }

          const commitLookup = scrapeCommits && (!email || !name)
            ? fetchContactFromRecentCommits(u.login)
            : Promise.resolve(null);

          if (!email || !name) {
            const emailLookups = [];

            // Optionally fetch public contact surfaces in parallel.
            if (scrapeWebsite && profile.blog && /^https?:\/\//i.test(profile.blog)) {
              emailLookups.push(
                fetchEmailFromWebsite(profile.blog).then((foundEmail) => ({
                  email: foundEmail,
                  source: "Homepage"
                }))
              );
            }
            if (scrapeReadme) {
              emailLookups.push(
                fetchEmailFromProfileReadme(u.login).then((foundEmail) => ({
                  email: foundEmail,
                  source: "Profile README"
                }))
              );
            }
            if (scrapeRepoDocs) {
              emailLookups.push(fetchEmailFromTopRepoDocs(u.login));
            }

            const [foundContacts, commitContact] = await Promise.all([
              Promise.all(emailLookups),
              commitLookup
            ]);

            if (!email) {
              const foundContact = foundContacts.find((contact) => contact && contact.email);
              if (foundContact) {
                email = foundContact.email;
                emailSource = foundContact.source || "Public source";
              } else if (commitContact && commitContact.email) {
                email = commitContact.email;
                emailSource = commitContact.source || "Public commit metadata";
              }
            }

            if (!name && commitContact && commitContact.name) {
              name = commitContact.name;
              nameSource = commitContact.source || "Public commit metadata";
            }
          }
          const emailCategory = email ? classifyEmail(email) : null;

          return {
            username: u.login,
            profile: `https://github.com/${u.login}`,
            avatarUrl: u.avatar_url || profile.avatar_url || null,
            name,
            email: email || null,               // unified email used for filtering
            emailCategory,
            emailCategoryLabel: emailCategory ? EMAIL_CATEGORY_LABELS[emailCategory] : null,
            publicEmail: profile.email || null, // original public email, if any
            emailSource,
            nameSource,
            createdAt: profile.created_at || null,
            location: profile.location || null,
            company: profile.company || null,
            blog: profile.blog || null
          };
        } catch {
          return {
            username: u.login,
            profile: `https://github.com/${u.login}`,
            avatarUrl: u.avatar_url || null,
            name: null,
            email: null,
            emailCategory: null,
            emailCategoryLabel: null,
            publicEmail: null,
            emailSource: null,
            nameSource: null,
            createdAt: null,
            location: country || null,
            company: null,
            blog: null
          };
        }
      })
    );

    // Apply filters AFTER enrichment because contact emails may come from profile/homepage/README.
    let users = emailOnly ? detailed.filter((u) => !!u.email) : detailed;
    if (activeCategoryFilter) {
      users = users.filter((u) => u.emailCategory && activeCategoryFilter.has(u.emailCategory));
    }
    users = withEmailFlags(users);

    res.json({
      query: {
        keyword,
        country,
        createdFrom,
        createdTo,
        perPage,
        page,
        emailOnly,
        scrapeWebsite,
        scrapeReadme,
        scrapeRepoDocs,
        scrapeCommits,
        emailCategories: selectedEmailCategories
      },
      // totalCountRaw is the GitHub-reported total for the query BEFORE post-filtering
      totalCountRaw,
      // totalCountAfterFilter helps your UI know how many items on this page after emailOnly filter
      totalCountAfterFilter: users.length,
      users
    });
  } catch (err) {
    res.status(500).json({ error: "github_user_search_failed", message: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`✅ GitHub User Search running at http://localhost:${PORT}`);
  if (!process.env.GITHUB_TOKEN) {
    console.log("ℹ️ Using unauthenticated GitHub API (60 req/hour). Set GITHUB_TOKEN to raise limits.");
  } else {
    console.log("🔐 Using GitHub token from environment.");
  }
});
