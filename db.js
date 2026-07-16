const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const dataDir = path.join(__dirname, "data");
fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, "email-flags.sqlite"));
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS emailed_contacts (
    email TEXT PRIMARY KEY,
    username TEXT,
    name TEXT,
    profile TEXT,
    provider TEXT,
    subject TEXT,
    first_sent_at TEXT NOT NULL,
    last_sent_at TEXT NOT NULL,
    send_count INTEGER NOT NULL DEFAULT 1
  );
`);

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

const getFlagStmt = db.prepare(`
  SELECT
    email,
    username,
    name,
    profile,
    provider,
    subject,
    first_sent_at AS firstSentAt,
    last_sent_at AS lastSentAt,
    send_count AS sendCount
  FROM emailed_contacts
  WHERE email = ?
`);

const markSentStmt = db.prepare(`
  INSERT INTO emailed_contacts (
    email,
    username,
    name,
    profile,
    provider,
    subject,
    first_sent_at,
    last_sent_at,
    send_count
  )
  VALUES (
    @email,
    @username,
    @name,
    @profile,
    @provider,
    @subject,
    @now,
    @now,
    1
  )
  ON CONFLICT(email) DO UPDATE SET
    username = COALESCE(NULLIF(excluded.username, ''), emailed_contacts.username),
    name = COALESCE(NULLIF(excluded.name, ''), emailed_contacts.name),
    profile = COALESCE(NULLIF(excluded.profile, ''), emailed_contacts.profile),
    provider = COALESCE(NULLIF(excluded.provider, ''), emailed_contacts.provider),
    subject = COALESCE(NULLIF(excluded.subject, ''), emailed_contacts.subject),
    last_sent_at = excluded.last_sent_at,
    send_count = emailed_contacts.send_count + 1
`);

const listEmailedContactsStmt = db.prepare(`
  SELECT
    email,
    username,
    name,
    profile,
    provider,
    subject,
    first_sent_at AS firstSentAt,
    last_sent_at AS lastSentAt,
    send_count AS sendCount
  FROM emailed_contacts
  ORDER BY last_sent_at DESC
  LIMIT ?
`);

function getEmailFlag(email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  return getFlagStmt.get(normalized) || null;
}

function getEmailFlags(emails) {
  const normalized = [...new Set((emails || []).map(normalizeEmail).filter(Boolean))];
  if (!normalized.length) return new Map();

  const placeholders = normalized.map(() => "?").join(",");
  const rows = db.prepare(`
    SELECT
      email,
      username,
      name,
      profile,
      provider,
      subject,
      first_sent_at AS firstSentAt,
      last_sent_at AS lastSentAt,
      send_count AS sendCount
    FROM emailed_contacts
    WHERE email IN (${placeholders})
  `).all(...normalized);

  return new Map(rows.map((row) => [row.email, row]));
}

function markEmailSent({ email, username, name, profile, provider, subject }) {
  const normalized = normalizeEmail(email);
  if (!normalized) {
    throw new Error("Email is required.");
  }

  markSentStmt.run({
    email: normalized,
    username: username || "",
    name: name || "",
    profile: profile || "",
    provider: provider || "",
    subject: subject || "",
    now: new Date().toISOString()
  });

  return getEmailFlag(normalized);
}

function listEmailedContacts(limit = 500) {
  const safeLimit = Math.min(Math.max(Number(limit) || 500, 1), 5000);
  return listEmailedContactsStmt.all(safeLimit);
}

function withEmailFlags(users) {
  const flags = getEmailFlags((users || []).map((user) => user.email));
  return (users || []).map((user) => {
    const flag = flags.get(normalizeEmail(user.email));
    return {
      ...user,
      emailed: Boolean(flag),
      emailedAt: flag ? flag.lastSentAt : null,
      emailSendCount: flag ? flag.sendCount : 0
    };
  });
}

module.exports = {
  getEmailFlag,
  getEmailFlags,
  listEmailedContacts,
  markEmailSent,
  normalizeEmail,
  withEmailFlags
};
