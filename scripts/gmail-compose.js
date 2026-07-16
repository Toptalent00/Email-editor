#!/usr/bin/env node
require("dotenv").config();

const path = require("path");
const { chromium } = require("playwright");

function getArg(name, fallback = "") {
  const key = `--${name}`;
  const exactIndex = process.argv.indexOf(key);
  if (exactIndex >= 0) return process.argv[exactIndex + 1] || "";

  const prefix = `${key}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function printUsage() {
  console.log(`
Usage:
  npm run gmail:compose -- --to test@example.com --subject "Hello" --body "This is a test"

Optional:
  --profile .gmail-playwright-profile  Reuse this browser profile for Gmail login
  --send --confirm-send               Click Send after filling the message

Environment fallbacks:
  GMAIL_TO, GMAIL_SUBJECT, GMAIL_BODY, GMAIL_PROFILE_DIR
`);
}

async function waitForFirstVisible(page, locators, timeoutMs, label) {
  const started = Date.now();
  let lastError = null;

  while (Date.now() - started < timeoutMs) {
    for (const locator of locators) {
      try {
        const first = locator.first();
        if ((await first.count()) > 0 && await first.isVisible()) return first;
      } catch (err) {
        lastError = err;
      }
    }
    await page.waitForTimeout(350);
  }

  const suffix = lastError && lastError.message ? ` Last error: ${lastError.message}` : "";
  throw new Error(`Could not find ${label}.${suffix}`);
}

async function fillGmailDraft({ to, subject, body, profileDir, shouldSend }) {
  console.log(`Launching Chromium with Gmail profile: ${profileDir}`);
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    viewport: { width: 1280, height: 900 }
  });

  console.log("Chromium launched.");
  const page = await context.newPage();
  for (const existingPage of context.pages()) {
    if (existingPage !== page && existingPage.url() === "about:blank") {
      await existingPage.close().catch(() => {});
    }
  }
  page.setDefaultTimeout(30000);

  console.log("Opening Gmail. If a login screen appears, sign in once in the browser window.");
  await page.goto("https://mail.google.com/mail/u/0/#inbox", { waitUntil: "domcontentloaded" });

  const composeButton = await waitForFirstVisible(page, [
    page.getByRole("button", { name: /^Compose$/i }),
    page.locator('div[role="button"][gh="cm"]'),
    page.locator('div[role="button"][aria-label*="Compose"]')
  ], 180000, "Gmail Compose button");
  await composeButton.click();

  const toField = await waitForFirstVisible(page, [
    page.locator('textarea[name="to"]'),
    page.locator('input[aria-label="To recipients"]'),
    page.locator('input[aria-label*="To"]'),
    page.locator('div[role="textbox"][aria-label*="To"]')
  ], 30000, "To field");
  await toField.fill(to);
  await toField.press("Enter").catch(() => {});

  const subjectField = await waitForFirstVisible(page, [
    page.locator('input[name="subjectbox"]'),
    page.locator('input[aria-label="Subject"]')
  ], 30000, "Subject field");
  await subjectField.fill(subject);

  const bodyField = await waitForFirstVisible(page, [
    page.locator('div[aria-label="Message Body"][role="textbox"]'),
    page.locator('div[role="textbox"][aria-label*="Message Body"]'),
    page.locator(".Am.Al.editable").filter({ hasText: /^$/ })
  ], 30000, "message body field");
  await bodyField.fill(body);

  if (shouldSend) {
    const sendButton = await waitForFirstVisible(page, [
      page.locator('div[role="button"][data-tooltip^="Send"]'),
      page.locator('div[role="button"][aria-label^="Send"]'),
      page.getByRole("button", { name: /^Send/i })
    ], 30000, "Send button");
    await sendButton.click();
    await page.waitForTimeout(2000);
    console.log(`Sent message to ${to}.`);
  } else {
    console.log("Draft is ready in Gmail. Review it there and click Send manually.");
  }

  return context;
}

async function main() {
  const to = getArg("to", process.env.GMAIL_TO || "").trim();
  const subject = getArg("subject", process.env.GMAIL_SUBJECT || "").trim();
  const body = getArg("body", process.env.GMAIL_BODY || "");
  const profileDir = path.resolve(getArg(
    "profile",
    process.env.GMAIL_PROFILE_DIR || path.join(process.cwd(), ".gmail-playwright-profile")
  ));
  const sendRequested = hasFlag("send");
  const shouldSend = sendRequested && hasFlag("confirm-send");

  if (!to || !subject || !body) {
    printUsage();
    process.exit(1);
  }

  if (sendRequested && !shouldSend) {
    console.error("Send was requested, but --confirm-send is also required.");
    process.exit(1);
  }

  const context = await fillGmailDraft({ to, subject, body, profileDir, shouldSend });

  if (!shouldSend) {
    console.log("Leaving browser open for review. Press Ctrl+C here when finished.");
    await new Promise(() => {});
  }

  await context.close();
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
