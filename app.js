require("dotenv").config();
const express = require("express");
const bodyParser = require("body-parser");
const {
  searchUsers,
  getUserDetails,
  pickEmailFromUrlString,
  fetchEmailFromWebsite,
  fetchEmailFromProfileReadme
} = require("./utils");

const app = express();
const PORT = process.env.PORT || 5000;

app.use(bodyParser.json());
app.use(express.static("public")); // serve UI

/**
 * ONLY FEATURE: Search GitHub users by keyword + location + created date range
 * Body:
 * {
 *   keyword?, country?, createdFrom?, createdTo?,
 *   perPage=20, page=1,
 *   emailOnly=true, scrapeWebsite=false, scrapeReadme=false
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
    scrapeReadme = false
  } = req.body || {};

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
          let email = (profile.email && String(profile.email).trim()) || null;

          // If not, check "blog" field for mailto: or embedded email
          if (!email && profile.blog) {
            email = pickEmailFromUrlString(profile.blog);
          }

          // Optionally fetch homepage and try to find an email
          if (!email && scrapeWebsite && profile.blog && /^https?:\/\//i.test(profile.blog)) {
            email = await fetchEmailFromWebsite(profile.blog);
          }

          // Optionally fetch profile README and try to find an email
          if (!email && scrapeReadme) {
            email = await fetchEmailFromProfileReadme(u.login);
          }

          return {
            username: u.login,
            profile: `https://github.com/${u.login}`,
            avatarUrl: u.avatar_url || profile.avatar_url || null,
            name: profile.name || null,
            email: email || null,               // unified email used for filtering
            publicEmail: profile.email || null, // original public email, if any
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
            publicEmail: null,
            createdAt: null,
            location: country || null,
            company: null,
            blog: null
          };
        }
      })
    );

    // Apply email-only filter AFTER enrichment (affects displayed count)
    const users = emailOnly ? detailed.filter((u) => !!u.email) : detailed;

    res.json({
      query: { keyword, country, createdFrom, createdTo, perPage, page, emailOnly, scrapeWebsite, scrapeReadme },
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
