#!/usr/bin/env node
/**
 * Core Logic document builder (terminal only)
 *
 * No Redmine, Slack, or database.
 * Same Markdown layout: Planning → Feature → Todo/Bug.
 *
 * Usage:
 *   node core_logic_doc.mjs init -f ./Core_Logic.md --project "My App" ...
 *   node core_logic_doc.mjs add -f ./Core_Logic.md
 *   node core_logic_doc.mjs add -f ./Core_Logic.md --doc-id <id> --credentials ./gdoc.credentials.json
 *
 * Optional Gemini 1.5 Pro (Nexus blueprint — core logic extraction):
 *   export GEMINI_API_KEY="..."   # or pass --gemini-key
 *   export GEMINI_MODEL="gemini-1.5-pro-latest"   # optional
 *   node core_logic_doc.mjs add -f ./Core_Logic.md ...   # refines pasted lines when key is set
 *   Add --no-gemini to skip refinement even if GEMINI_API_KEY is set.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { parseArgs } from "node:util";
import { google } from "googleapis";
import { geminiRefineCoreLogicBullets, listGeminiModels } from "./gemini_core_logic.mjs";

function geminiTroubleshootHint(err) {
  const msg = String(err?.message ?? err);
  if (msg.includes("API_KEY_INVALID") || msg.includes("API key not valid")) {
    return (
      "Your GEMINI_API_KEY is invalid/restricted for the Gemini API. Create a new key in Google AI Studio " +
      "and ensure it can call the Gemini API."
    );
  }
  if (msg.includes("Quota exceeded") || msg.includes("[429")) {
    return (
      "You hit Gemini API quota/rate limits (429). Wait for the retry delay shown, or increase quota/billing. " +
      "You can also try again later."
    );
  }
  if (msg.includes("[503") || msg.includes("high demand")) {
    return "Gemini is under high demand (503). Retry after a minute; spikes are temporary.";
  }
  if (msg.includes("is not found") || msg.includes("ListModels")) {
    return "Model name not available for this key. Run: node core_logic_doc.mjs gemini-models and set GEMINI_MODEL.";
  }
  return "";
}

const PLANNING_RE = /^### Planning:\s*(.+)\s*$/;
const FEATURE_RE = /^#### Feature:\s*(.+)\s*$/;
const CORE_LOGIC_HDR_RE = /^\*\*\s*core logic\s*—\s*(todos|bugs)\s*\*\*$/i;

function coreLogicHeader(kind) {
  const label = kind === "bugs" ? "Bugs" : "Todos";
  return `**Core logic — ${label}**`;
}

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function stripBullet(line) {
  const s = line.trim();
  if (s.startsWith("- ")) return s.slice(2).trim();
  if (s.startsWith("* ")) return s.slice(2).trim();
  return null;
}

function planningStarts(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (PLANNING_RE.test(lines[i])) out.push(i);
  }
  return out;
}

function featureStarts(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (FEATURE_RE.test(lines[i])) out.push(i);
  }
  return out;
}

function parseFeatureBlock(block) {
  if (!block.length) return { title: "Untitled", noteLines: [], todos: [], bugs: [] };
  const m = block[0].match(FEATURE_RE);
  const title = m ? m[1].trim() : "Untitled";
  const rest = block.slice(1);
  const noteLines = [];
  const todos = [];
  const bugs = [];
  let mode = "note";
  for (const raw of rest) {
    const s = raw.trim();
    const hdr = s.match(CORE_LOGIC_HDR_RE);
    if (hdr) {
      mode = hdr[1].toLowerCase();
      continue;
    }
    if (mode === "note") {
      if (s) noteLines.push(raw.trimEnd());
    } else if (mode === "todos") {
      const b = stripBullet(raw);
      if (b != null && b !== "_None yet._") todos.push(b);
    } else if (mode === "bugs") {
      const b = stripBullet(raw);
      if (b != null && b !== "_None yet._") bugs.push(b);
    }
  }
  while (noteLines.length && noteLines[noteLines.length - 1] === "") noteLines.pop();
  return { title, noteLines, todos, bugs };
}

function parsePlanningBlock(block) {
  if (!block.length) return { title: "Empty", descriptionLines: [], features: [] };
  const m = block[0].match(PLANNING_RE);
  const title = m ? m[1].trim() : "Untitled";
  const body = block.slice(1);
  const fstarts = featureStarts(body);
  if (!fstarts.length) {
    let desc = body.map((ln) => ln.trimEnd());
    while (desc.length && desc[desc.length - 1] === "") desc.pop();
    while (desc.length && desc[0] === "") desc.shift();
    return { title, descriptionLines: desc, features: [] };
  }
  const first = fstarts[0];
  let descLines = body.slice(0, first).map((ln) => ln.trimEnd());
  while (descLines.length && descLines[descLines.length - 1] === "") descLines.pop();
  while (descLines.length && descLines[0] === "") descLines.shift();
  const features = [];
  for (let j = 0; j < fstarts.length; j++) {
    const start = fstarts[j];
    const end = j + 1 < fstarts.length ? fstarts[j + 1] : body.length;
    features.push(parseFeatureBlock(body.slice(start, end)));
  }
  return { title, descriptionLines: descLines, features };
}

function trimTrailingDocSeparators(preamble) {
  const out = [...preamble];
  while (out.length && out[out.length - 1].trim() === "") out.pop();
  while (out.length && out[out.length - 1].trim() === "---") {
    out.pop();
    while (out.length && out[out.length - 1].trim() === "") out.pop();
  }
  return out;
}

function parseMarkdown(text) {
  const lines = text.split(/\r?\n/);
  const starts = planningStarts(lines);
  if (!starts.length) {
    throw new Error(
      "No '### Planning:' section found. Run: node core_logic_doc.mjs init --file ..."
    );
  }
  const preamble = trimTrailingDocSeparators(lines.slice(0, starts[0]));
  const plannings = [];
  for (let k = 0; k < starts.length; k++) {
    const start = starts[k];
    const end = k + 1 < starts.length ? starts[k + 1] : lines.length;
    plannings.push(parsePlanningBlock(lines.slice(start, end)));
  }
  return { preambleLines: preamble, plannings };
}

function updateLastUpdated(preamble, today) {
  return preamble.map((line) =>
    line.includes("| **Last updated** |") ? `| **Last updated** | ${today} |` : line
  );
}

function defaultPreamble(project, client, owner) {
  const today = todayISO();
  return [
    `# Core Logic — ${project}`,
    "",
    "### Project metadata",
    "",
    "| Field | Value |",
    "|-------|-------|",
    `| **Project name** | ${project} |`,
    `| **Product / client** | ${client} |`,
    `| **Doc owner** | ${owner} |`,
    `| **Last updated** | ${today} |`,
    "",
    "### Table of contents",
    "",
    "_Add links to Planning sections here, or rely on your editor’s outline._",
  ];
}

function renderDoc(doc) {
  const parts = [];
  if (doc.preambleLines.length) {
    parts.push(doc.preambleLines.join("\n").replace(/\s+$/, ""));
    parts.push("");
    parts.push("---");
    parts.push("");
  }
  for (let pi = 0; pi < doc.plannings.length; pi++) {
    const p = doc.plannings[pi];
    parts.push(`### Planning: ${p.title}`);
    parts.push("");
    for (const d of p.descriptionLines) parts.push(d);
    if (p.descriptionLines.length) parts.push("");
    for (const f of p.features) {
      parts.push(`#### Feature: ${f.title}`);
      parts.push("");
      for (const n of f.noteLines) parts.push(n);
      if (f.noteLines.length) parts.push("");
      parts.push(coreLogicHeader("todos"));
      parts.push("");
      if (!f.todos.length) parts.push("_None yet._");
      else for (const t of f.todos) parts.push(`- ${t}`);
      parts.push("");
      parts.push(coreLogicHeader("bugs"));
      parts.push("");
      if (!f.bugs.length) parts.push("_None yet._");
      else for (const b of f.bugs) parts.push(`- ${b}`);
      parts.push("");
    }
    if (pi < doc.plannings.length - 1) {
      parts.push("---");
      parts.push("");
    }
  }
  return parts.join("\n").replace(/\s+$/, "") + "\n";
}

/** Piped stdin: readline often drops answers after the first prompt; use a line queue instead. */
function readStdinLineQueue() {
  try {
    const raw = fs.readFileSync(0, "utf8");
    return raw.split(/\r?\n/).map((s) => s.replace(/\r/g, ""));
  } catch (e) {
    // Some environments report non-TTY but have no readable piped stdin.
    if (e && (e.code === "EAGAIN" || e.code === "EBADF")) return null;
    throw e;
  }
}

function createAsk(lineQueue) {
  let i = 0;
  return async (prompt) => {
    const line = lineQueue[i++] ?? "";
    if (prompt) process.stdout.write(prompt);
    process.stdout.write(`${line}\n`);
    return line;
  };
}

async function menuPick(ask, label, items, allowNew) {
  console.log("");
  console.log(label);
  items.forEach((name, idx) => console.log(`  ${idx + 1}) ${name}`));
  if (allowNew) console.log("  n) Create new");
  const choice = (await ask("Choice (number or n): ")).trim().toLowerCase();
  if (allowNew && choice === "n") return { action: "new", index: null };
  const n = parseInt(choice, 10);
  if (!Number.isNaN(n) && n >= 1 && n <= items.length) return { action: "pick", index: n - 1 };
  console.error("Invalid choice.");
  return { action: "invalid", index: null };
}

async function readBulletsUntilBlank(ask) {
  console.log("\nPaste Core logic bullets (one per line). Empty line to finish.");
  const bullets = [];
  while (true) {
    const line = await ask("");
    if (line === "") break;
    bullets.push(line.trim());
  }
  return bullets;
}

/** User must answer only t/b here; description comes in the bullet step. */
function parseTodoBugChoice(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
  if (!s) return null;
  if (/^(b|bug|bugs)$/.test(s) || s.startsWith("bug")) return "bugs";
  if (/^(t|todo|todos)$/.test(s) || s.startsWith("todo")) return "todos";
  const c0 = s[0];
  if (c0 === "b") return "bugs";
  if (c0 === "t") return "todos";
  return null;
}

async function askTodoOrBug(ask) {
  while (true) {
    const wt = (
      await ask(
        "\nTodo or bug? Type only t (todo) or b (bug), then Enter. You will paste the description next.\n> "
      )
    ).trim();
    const bucket = parseTodoBugChoice(wt);
    if (bucket) return bucket;
    console.error("Invalid: type a single letter t or b (not your task text yet).");
  }
}

function collectAllTabs(rootTabs) {
  const out = [];
  function walk(tabs) {
    for (const t of tabs ?? []) {
      out.push(t);
      if (t.childTabs?.length) walk(t.childTabs);
    }
  }
  walk(rootTabs);
  return out;
}

function sanitizeOAuthCode(raw) {
  let s = String(raw ?? "").trim();
  const fromQuery = s.match(/[?&]code=([^&]+)/);
  if (fromQuery) s = decodeURIComponent(fromQuery[1]);
  const amp = s.indexOf("&");
  if (amp !== -1) s = s.slice(0, amp);
  return s.trim();
}

async function loadDocsAuth(credentialsPath, tokenPath, ask) {
  if (!credentialsPath) throw new Error("Missing --credentials <path-to-credentials-json>.");
  const creds = JSON.parse(fs.readFileSync(path.resolve(credentialsPath), "utf8"));

  // Service account (non-interactive). Requires the target Doc to be shared with client_email.
  if (creds.type === "service_account" && creds.client_email && creds.private_key) {
    return new google.auth.JWT({
      email: creds.client_email,
      key: creds.private_key,
      scopes: ["https://www.googleapis.com/auth/documents"],
    });
  }

  // OAuth client (interactive first run, then token cache).
  // Accept both standard downloaded JSON formats:
  // - { "installed": { ... } } / { "web": { ... } }
  // - legacy-ish flat: { "type":"installed", client_id, client_secret, redirect_uris: [...] }
  const info = creds.installed ?? creds.web ?? (creds.type === "installed" ? creds : null);
  if (!info?.client_id || !info?.client_secret) {
    throw new Error(
      "Invalid credentials JSON. Expected OAuth client (installed/web) or service_account."
    );
  }

  const oAuth2Client = new google.auth.OAuth2(
    info.client_id,
    info.client_secret,
    (info.redirect_uris && info.redirect_uris[0]) || "urn:ietf:wg:oauth:2.0:oob"
  );

  const absTokenPath = path.resolve(tokenPath ?? ".gdoc.token.json");
  if (fs.existsSync(absTokenPath)) {
    oAuth2Client.setCredentials(JSON.parse(fs.readFileSync(absTokenPath, "utf8")));
    return oAuth2Client;
  }

  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: "offline",
    scope: ["https://www.googleapis.com/auth/documents"],
    prompt: "consent",
  });
  console.log("\nOpen this URL in your browser, then paste the code here:\n");
  console.log(authUrl);
  console.log("");
  const code = sanitizeOAuthCode(await ask("Authorization code: "));
  if (!code) throw new Error("No authorization code provided.");
  const { tokens } = await oAuth2Client.getToken(code);
  oAuth2Client.setCredentials(tokens);
  fs.writeFileSync(absTokenPath, JSON.stringify(tokens, null, 2), "utf8");
  console.log(`Saved token to ${absTokenPath}`);
  return oAuth2Client;
}

function tabTitleToIdMap(tabsTree) {
  const map = new Map();
  for (const t of collectAllTabs(tabsTree)) {
    const title = t.tabProperties?.title?.trim();
    const tabId = t.tabProperties?.tabId;
    if (title && tabId) map.set(title, tabId);
  }
  return map;
}

async function ensurePlanningTabId(docs, docId, planningTitle) {
  const remote = await docs.documents.get({ documentId: docId, includeTabsContent: true });
  const byTitle = tabTitleToIdMap(remote.data.tabs);
  const tabTitleRaw = String(planningTitle ?? "").trim();
  // Google Docs tab titles must be <= 50 chars.
  const tabTitle = tabTitleRaw.length <= 50 ? tabTitleRaw : `${tabTitleRaw.slice(0, 49)}…`;
  if (byTitle.has(tabTitle)) return byTitle.get(tabTitle);

  const createResp = await docs.documents.batchUpdate({
    documentId: docId,
    requestBody: {
      requests: [
        {
          addDocumentTab: {
            tabProperties: { title: tabTitle },
          },
        },
      ],
    },
  });
  const tabId = createResp.data.replies?.[0]?.addDocumentTab?.tabProperties?.tabId;
  if (!tabId) throw new Error(`Could not create Google Doc tab for Planning «${planningTitle}».`);
  // Seed new tab to match the reference document layout (title + Features Overview).
  const title = String(planningTitle ?? "").trim();
  const subtitle = ""; // optional; keep blank unless you later wire a planning description
  const seed =
    `${title}\n` +
    (subtitle ? `${subtitle}\n` : "") +
    `\nFeatures Overview\n`;
  await docs.documents.batchUpdate({
    documentId: docId,
    requestBody: {
      requests: [
        { insertText: { text: seed, location: { tabId, index: 1 } } },
        // Title: bold black + blue divider line under (matches reference).
        {
          updateTextStyle: {
            range: { tabId, startIndex: 1, endIndex: 1 + title.length },
            textStyle: {
              weightedFontFamily: { fontFamily: "Arial" },
              fontSize: { magnitude: 20, unit: "PT" },
              bold: true,
              foregroundColor: { color: { rgbColor: { red: 0.10, green: 0.10, blue: 0.10 } } },
            },
            fields: "weightedFontFamily,fontSize,bold,foregroundColor",
          },
        },
        {
          updateParagraphStyle: {
            range: { tabId, startIndex: 1, endIndex: 1 + title.length + 1 },
            paragraphStyle: {
              spaceBelow: { magnitude: 6, unit: "PT" },
              borderBottom: {
                color: { color: { rgbColor: { red: 0.12, green: 0.25, blue: 0.58 } } },
                width: { magnitude: 3, unit: "PT" },
                padding: { magnitude: 1, unit: "PT" },
                dashStyle: "SOLID",
              },
            },
            fields: "spaceBelow,borderBottom",
          },
        },
      ],
    },
  });

  // Apply "Features Overview" style using actual paragraph indexes (avoids fragile math).
  try {
    const remote2 = await docs.documents.get({ documentId: docId, includeTabsContent: true });
    const tab2 = collectAllTabs(remote2.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
    const paras2 = tabParagraphs(tab2);
    const p = paras2.find((x) => String(x.textTrim ?? "").trim().toLowerCase() === "features overview");
    if (p && typeof p.startIndex === "number") {
      await docs.documents.batchUpdate({
        documentId: docId,
        requestBody: {
          requests: [
            {
              updateTextStyle: {
                range: { tabId, startIndex: p.startIndex, endIndex: p.startIndex + "Features Overview".length },
                textStyle: featuresOverviewTextStyle(),
                fields: "weightedFontFamily,fontSize,bold,foregroundColor",
              },
            },
          ],
        },
      });
    }
  } catch {
    // best-effort; style isn't critical for correctness
  }
  return tabId;
}

function stableId(prefix, parts) {
  const h = crypto.createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 12);
  return `${prefix}_${h}`;
}

async function hideMarkerLineByText(docs, docId, tabId, markerId) {
  const remote = await docs.documents.get({ documentId: docId, includeTabsContent: true });
  const tab = collectAllTabs(remote.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
  if (!tab) return;

  const content = tab?.documentTab?.body?.content ?? [];
  for (const el of content) {
    const p = el.paragraph;
    if (!p) continue;
    const txt = paragraphTextRuns(p).replace(/\r/g, "");
    if (txt.trim() !== markerId) continue;
    const startIndex = el.startIndex;
    const endIndex = el.endIndex;
    if (typeof startIndex !== "number" || typeof endIndex !== "number") continue;
    await docs.documents.batchUpdate({
      documentId: docId,
      requestBody: {
        requests: [
          {
            updateTextStyle: {
              range: { tabId, startIndex, endIndex },
              textStyle: {
                foregroundColor: { color: { rgbColor: { red: 1, green: 1, blue: 1 } } },
                backgroundColor: { color: { rgbColor: { red: 1, green: 1, blue: 1 } } },
                fontSize: { magnitude: 1, unit: "PT" },
                bold: false,
                italic: false,
              },
              fields: "foregroundColor,backgroundColor,fontSize,bold,italic",
            },
          },
        ],
      },
    });
    return;
  }
}

function basicRefineLine(s) {
  let out = String(s ?? "").trim();
  if (!out) return out;
  out = out.replace(/\bpls\b/gi, "please");
  out = out.replace(/\brupees?\b/gi, "rupees");
  out = out.replace(/\bruppes\b/gi, "rupees");
  out = out.replace(/\bprodouts\b/gi, "products");
  out = out.replace(/\bfixx\b/gi, "fix");
  out = out.replace(/\bindiann+\b/gi, "Indian");
  out = out.replace(/([a-zA-Z])\1{3,}/g, "$1$1"); // cooool -> cool
  out = out.replace(/\s+/g, " ");
  // Capitalize first letter if it's a plain sentence.
  if (/^[a-z]/.test(out)) out = out[0].toUpperCase() + out.slice(1);
  return out;
}

function looksLikePromptLeak(lines) {
  const joined = lines.map((s) => String(s)).join("\n");
  return (
    joined.includes("Act as a Senior Technical Architect") ||
    joined.includes("Remove all conversational fluff") ||
    joined.includes("manager speak") ||
    joined.includes("Output ONLY valid JSON")
  );
}

function tabParagraphs(tab) {
  const content = tab?.documentTab?.body?.content ?? [];
  const paras = [];
  for (const el of content) {
    const p = el.paragraph;
    if (!p) continue;
    const text = (p.elements ?? [])
      .map((pe) => pe.textRun?.content ?? "")
      .join("")
      .replace(/\r/g, "");
    paras.push({
      startIndex: el.startIndex ?? null,
      endIndex: el.endIndex ?? null,
      text,
      textTrim: text.trim(),
    });
  }
  return paras;
}

async function boldMetadataLinesInTab(docs, docId, tabId) {
  const remote = await docs.documents.get({ documentId: docId, includeTabsContent: true });
  const tab = collectAllTabs(remote.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
  if (!tab) return;
  const paras = tabParagraphs(tab);
  for (const p of paras) {
    const t = String(p.textTrim ?? "");
    if (!t) continue;
    const isDate = /^Date:\s*\d{4}-\d{2}-\d{2}\s*$/.test(t);
    const isSource = /^Source:\s*\S[\s\S]*$/.test(t);
    const isDateSourceTabLine = /^Date:\s*\d{4}-\d{2}-\d{2}\tSource:\s*\S/.test(t);
    if (!isDate && !isSource && !isDateSourceTabLine) continue;
    if (typeof p.startIndex !== "number" || typeof p.endIndex !== "number") continue;
    // endIndex includes the newline; keep it bold too.
    await docs.documents.batchUpdate({
      documentId: docId,
      requestBody: {
        requests: [
          {
            updateTextStyle: {
              range: { tabId, startIndex: p.startIndex, endIndex: p.endIndex },
              textStyle: { ...coreBodyTextStyle(), bold: true },
              fields: "weightedFontFamily,fontSize,foregroundColor,bold",
            },
          },
        ],
      },
    });
  }
}

function paragraphTextRuns(paragraph) {
  return (paragraph?.elements ?? []).map((pe) => pe.textRun?.content ?? "").join("");
}

function docEndIndexFromTab(tab) {
  const content = tab?.documentTab?.body?.content ?? [];
  let maxEnd = 1;
  for (const el of content) {
    if (typeof el.endIndex === "number") maxEnd = Math.max(maxEnd, el.endIndex);
  }
  return Math.max(1, maxEnd - 1);
}

function findFeatureParagraphIndex(paras, featureTitle) {
  const norm = (s) =>
    String(s ?? "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
  const ft = norm(featureTitle);
  return paras.findIndex((p) => {
    const t = norm(p.textTrim);
    // Accept both legacy and screenshot formats:
    // - "Feature: <title>"
    // - "Feature 1: <title>" (or any number)
    const m = t.match(/^feature(?:\s+\d+)?\s*:\s*(.+)$/i);
    if (!m) return false;
    return norm(m[1]) === ft;
  });
}

function isCoreLogicHeaderLine(line, bucket) {
  const s = String(line ?? "").trim();
  if (!s) return false;
  const m = s.match(/core logic\s*—\s*(todos|bugs)/i);
  if (!m) return false;
  return m[1].toLowerCase() === bucket;
}

function isAnyCoreLogicHeaderLine(line) {
  return /core logic\s*—\s*(todos|bugs)/i.test(String(line ?? "").trim());
}

async function insertTextAt(docs, docId, tabId, index, text) {
  await docs.documents.batchUpdate({
    documentId: docId,
    requestBody: {
      requests: [{ insertText: { text, location: { tabId, index } } }],
    },
  });
}

async function deleteRange(docs, docId, tabId, startIndex, endIndex) {
  if (typeof startIndex !== "number" || typeof endIndex !== "number") return;
  if (endIndex <= startIndex) return;
  await docs.documents.batchUpdate({
    documentId: docId,
    requestBody: {
      requests: [{ deleteContentRange: { range: { tabId, startIndex, endIndex } } }],
    },
  });
}

async function removeLoneFeaturesDash(docs, docId, tabId) {
  const remote = await docs.documents.get({ documentId: docId, includeTabsContent: true });
  const tab = collectAllTabs(remote.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
  if (!tab) return;
  const content = tab?.documentTab?.body?.content ?? [];

  // Find the structural element whose paragraph text is exactly "Features:" or "Features Overview".
  let featuresElIdx = -1;
  for (let i = 0; i < content.length; i++) {
    const p = content[i]?.paragraph;
    if (!p) continue;
    const txt = paragraphTextRuns(p).replace(/\r/g, "").trim();
    if (/^(Features:|Features Overview)\s*$/i.test(txt)) {
      featuresElIdx = i;
      break;
    }
  }
  if (featuresElIdx === -1) return;

  // Delete the first bullet paragraph after Features: that is empty/blank.
  for (let i = featuresElIdx + 1; i < Math.min(content.length, featuresElIdx + 25); i++) {
    const el = content[i];
    const p = el?.paragraph;
    if (!p) continue;
    const txt = paragraphTextRuns(p).replace(/\r/g, "");
    const ttrim = txt.trim();
    if (/^Feature(?:\s+\d+)?\s*:\s*/i.test(ttrim)) return;

    // Sometimes a lone "-" is inserted (not a bullet). Remove it.
    if (ttrim === "-") {
      await deleteRange(docs, docId, tabId, el.startIndex, el.endIndex);
      return;
    }
    const hasBullet = Boolean(p.bullet);
    if (!hasBullet) continue;

    // A blank bullet often has only "\n" as its textRun content.
    const visible = ttrim.replace(/[•\-\u2022]/g, "").trim();
    const isBlankBullet = visible === "";
    if (isBlankBullet) {
      await deleteRange(docs, docId, tabId, el.startIndex, el.endIndex);
      return;
    }
  }
}

async function removeDuplicateFeaturesHeaders(docs, docId, tabId) {
  const remote = await docs.documents.get({ documentId: docId, includeTabsContent: true });
  const tab = collectAllTabs(remote.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
  if (!tab) return;
  const paras = tabParagraphs(tab);
  const idxs = [];
  for (let i = 0; i < paras.length; i++) {
    if (/^(Features:|Features Overview)\s*$/i.test(paras[i].textTrim)) idxs.push(i);
  }
  // Keep the first one, delete the rest (and any immediate lone "-" after it).
  for (let k = 1; k < idxs.length; k++) {
    const i = idxs[k];
    await deleteRange(docs, docId, tabId, paras[i].startIndex, paras[i].endIndex);
    if (paras[i + 1]?.textTrim === "-") {
      await deleteRange(docs, docId, tabId, paras[i + 1].startIndex, paras[i + 1].endIndex);
    }
  }
}

async function rehHideAllMarkersInTab(docs, docId, tabId) {
  const remote = await docs.documents.get({ documentId: docId, includeTabsContent: true });
  const tab = collectAllTabs(remote.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
  if (!tab) return;
  const paras = tabParagraphs(tab);
  for (const p of paras) {
    if (!/^NEXUS_FEATURE_[0-9a-f]{12}$/i.test(p.textTrim)) continue;
    await hideMarkerLineByText(docs, docId, tabId, p.textTrim);
  }
}

async function removeStrayFeatureTitleLines(docs, docId, tabId) {
  // Multi-pass: indexes shift after deletions.
  for (let pass = 0; pass < 3; pass++) {
    const remote = await docs.documents.get({ documentId: docId, includeTabsContent: true });
    const tab = collectAllTabs(remote.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
    if (!tab) return;
    const paras = tabParagraphs(tab);
    let changed = false;

    // Walk feature sections and remove paragraphs that exactly equal the feature title
    // OR look like a truncated prefix (e.g. "Checking the M20 to").
    for (let i = 0; i < paras.length; i++) {
      const line = paras[i].textTrim;
      const m = line.match(/^Feature(?:\s+\d+)?\s*:\s*(.+)\s*$/i);
      if (!m) continue;
      const featureTitle = m[1].trim().toLowerCase().replace(/\s+/g, " ");
      const nextFeatureIdx = paras.findIndex((p, j) => j > i && /^Feature(?:\s+\d+)?\s*:\s*/i.test(p.textTrim));
      const end = nextFeatureIdx === -1 ? paras.length : nextFeatureIdx;

      for (let j = i + 1; j < end; j++) {
        const t = paras[j].textTrim.toLowerCase().replace(/\s+/g, " ");
        const isExact = t && t === featureTitle;
        const isPrefix =
          t &&
          featureTitle.startsWith(t) &&
          t.length >= 8 &&
          featureTitle.length - t.length >= 4 &&
          // avoid deleting valid short headings/labels
          !/^core logic\b/i.test(paras[j].textTrim) &&
          !/^features:\b/i.test(paras[j].textTrim);
        if (isExact || isPrefix) {
          await deleteRange(docs, docId, tabId, paras[j].startIndex, paras[j].endIndex);
          changed = true;
          break;
        }
      }
      if (changed) break;
    }

    if (!changed) return;
  }
}

async function cmdCleanupGDocTab(values) {
  const docId = (values["doc-id"] ?? "").trim();
  const planningTab = (values["planning-tab"] ?? "").trim();
  if (!docId) {
    console.error("Missing --doc-id <google-doc-id>.");
    return 1;
  }
  if (!planningTab) {
    console.error('Missing --planning-tab "<Planning tab title>".');
    return 1;
  }

  const lineQueue = !process.stdin.isTTY ? readStdinLineQueue() : null;
  const piped = Array.isArray(lineQueue);
  const rl = piped ? null : readline.createInterface({ input, output });
  const ask = piped ? createAsk(lineQueue) : async (p) => rl.question(p);
  try {
    const auth = await loadDocsAuth(values.credentials, values.token, ask);
    const gdocs = google.docs({ version: "v1", auth });
    const remote = await gdocs.documents.get({ documentId: docId, includeTabsContent: true });
    const allTabs = collectAllTabs(remote.data.tabs);
    const tab = allTabs.find((t) => (t.tabProperties?.title ?? "").trim() === planningTab);
    const tabId = tab?.tabProperties?.tabId;
    if (!tabId) {
      console.error(`Tab not found: ${planningTab}`);
      return 1;
    }

    // Run in passes because deletes shift indices.
    for (let pass = 0; pass < 3; pass++) {
      await removeDuplicateFeaturesHeaders(gdocs, docId, tabId);
      await removeLoneFeaturesDash(gdocs, docId, tabId);
      await rehHideAllMarkersInTab(gdocs, docId, tabId);
      await removeStrayFeatureTitleLines(gdocs, docId, tabId);
    }
    console.log(`Cleaned Google Doc tab «${planningTab}».`);
    return 0;
  } catch (e) {
    console.error(e?.message ?? e);
    return 1;
  } finally {
    if (rl) rl.close();
  }
}

async function insertTextAtWithStyle(docs, docId, tabId, index, text, textStyle) {
  const end = index + text.length;
  await docs.documents.batchUpdate({
    documentId: docId,
    requestBody: {
      requests: [
        { insertText: { text, location: { tabId, index } } },
        {
          updateTextStyle: {
            range: { tabId, startIndex: index, endIndex: end },
            textStyle,
            fields: Object.keys(textStyle).join(","),
          },
        },
      ],
    },
  });
}

function coreBodyTextStyle() {
  return {
    weightedFontFamily: { fontFamily: "Arial" },
    fontSize: { magnitude: 11, unit: "PT" },
    foregroundColor: { color: { rgbColor: { red: 0.12, green: 0.12, blue: 0.12 } } },
  };
}

function coreHeaderTextStyle() {
  return {
    weightedFontFamily: { fontFamily: "Arial" },
    fontSize: { magnitude: 12, unit: "PT" },
    bold: true,
    // Match screenshot: blue section header, no highlight block.
    foregroundColor: { color: { rgbColor: { red: 0.12, green: 0.25, blue: 0.58 } } },
  };
}

function numberBoxTextStyle() {
  return {
    weightedFontFamily: { fontFamily: "Arial" },
    fontSize: { magnitude: 11, unit: "PT" },
    bold: true,
    // Plain numbering (no blue box).
    foregroundColor: { color: { rgbColor: { red: 0.10, green: 0.10, blue: 0.10 } } },
  };
}

function metaBarTextStyle() {
  return {
    weightedFontFamily: { fontFamily: "Arial" },
    fontSize: { magnitude: 10, unit: "PT" },
    bold: true,
    foregroundColor: { color: { rgbColor: { red: 0.22, green: 0.22, blue: 0.22 } } },
  };
}

/** Date / Source row (table cells or plain line): no fill, clear labels. */
function dateSourceLineStyle() {
  return {
    weightedFontFamily: { fontFamily: "Arial" },
    fontSize: { magnitude: 10.5, unit: "PT" },
    bold: true,
    foregroundColor: { color: { rgbColor: { red: 0.18, green: 0.18, blue: 0.18 } } },
    backgroundColor: {},
  };
}

function featuresOverviewTextStyle() {
  return {
    weightedFontFamily: { fontFamily: "Arial" },
    fontSize: { magnitude: 14, unit: "PT" },
    bold: true,
    foregroundColor: { color: { rgbColor: { red: 0.12, green: 0.25, blue: 0.58 } } },
  };
}

function featureBannerTextStyle() {
  return {
    weightedFontFamily: { fontFamily: "Arial" },
    fontSize: { magnitude: 14, unit: "PT" },
    bold: true,
    strikethrough: false,
    foregroundColor: { color: { rgbColor: { red: 0.12, green: 0.12, blue: 0.12 } } },
    backgroundColor: {},
  };
}

/** Subtle divider under the feature title (Docs API has no text shadow). */
function featureTitleParagraphStyle() {
  return {
    namedStyleType: "NORMAL_TEXT",
    borderBottom: {
      color: { color: { rgbColor: { red: 0.78, green: 0.80, blue: 0.84 } } },
      width: { magnitude: 1, unit: "PT" },
      padding: { magnitude: 2, unit: "PT" },
      dashStyle: "SOLID",
    },
    spaceBelow: { magnitude: 4, unit: "PT" },
  };
}

/** UTF-16 code unit length (matches Google Docs indices). */
function utf16Len(s) {
  return [...String(s ?? "")].length;
}

/** First structural element in a table cell that is a paragraph; insert index inside that paragraph. */
function firstParagraphInsertIndexInCell(tableWrap, rowIdx, colIdx) {
  const tbl = tableWrap?.table;
  const cell = tbl?.tableRows?.[rowIdx]?.tableCells?.[colIdx];
  const inner = cell?.content ?? [];
  for (const innerEl of inner) {
    if (innerEl?.paragraph != null && typeof innerEl.startIndex === "number") {
      return innerEl.startIndex + 1;
    }
  }
  return null;
}

function findTableElementNearInsert(tab, insertIndex) {
  const content = tab?.documentTab?.body?.content ?? [];
  let best = null;
  for (const el of content) {
    if (!el?.table || typeof el.startIndex !== "number") continue;
    if (el.startIndex >= insertIndex - 2 && el.startIndex <= insertIndex + 2) {
      if (!best || el.startIndex < best.startIndex) best = el;
    }
  }
  if (best) return best;
  for (const el of content) {
    if (!el?.table || typeof el.startIndex !== "number") continue;
    if (el.startIndex >= insertIndex - 3 && (!best || el.startIndex < best.startIndex)) best = el;
  }
  return best;
}

/** Insert index in the body immediately after a table (inside the following paragraph, if any). */
function bodyInsertIndexAfterTable(tab, tableStartIndex) {
  const content = tab?.documentTab?.body?.content ?? [];
  for (let i = 0; i < content.length; i++) {
    const el = content[i];
    if (!el?.table || el.startIndex !== tableStartIndex) continue;
    const next = content[i + 1];
    if (next?.paragraph != null && typeof next.startIndex === "number") {
      return next.startIndex + 1;
    }
    if (typeof el.endIndex === "number") return Math.max(1, el.endIndex - 1);
  }
  return null;
}

async function styleDateSourceTableCells(docs, docId, tabId, tableWrap) {
  const row = tableWrap?.table?.tableRows?.[0];
  if (!row?.tableCells?.length) return;
  const requests = [];
  for (const cell of row.tableCells) {
    for (const innerEl of cell.content ?? []) {
      if (!innerEl?.paragraph || typeof innerEl.startIndex !== "number" || typeof innerEl.endIndex !== "number")
        continue;
      const s = innerEl.startIndex + 1;
      const e = innerEl.endIndex - 1;
      if (e <= s) continue;
      requests.push({
        updateTextStyle: {
          range: { tabId, startIndex: s, endIndex: e },
          textStyle: dateSourceLineStyle(),
          fields: "weightedFontFamily,fontSize,bold,foregroundColor,backgroundColor",
        },
      });
      break;
    }
  }
  if (!requests.length) return;
  await docs.documents.batchUpdate({
    documentId: docId,
    requestBody: { requests },
  });
}

/** Insert 1×2 Date | Source table at insertIndex. Returns { startIndex, endIndex } or null (table rolled back on failure). */
async function insertDateSourceTable(docs, docId, tabId, insertIndex, dateStr, sourceStr) {
  let tableStart = null;
  try {
    await docs.documents.batchUpdate({
      documentId: docId,
      requestBody: {
        requests: [{ insertTable: { rows: 1, columns: 2, location: { tabId, index: insertIndex } } }],
      },
    });
    const remote = await docs.documents.get({ documentId: docId, includeTabsContent: true });
    const tab = collectAllTabs(remote.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
    const tableEl = findTableElementNearInsert(tab, insertIndex);
    if (!tableEl?.table || typeof tableEl.startIndex !== "number") return null;
    tableStart = tableEl.startIndex;
    const idx0 = firstParagraphInsertIndexInCell(tableEl, 0, 0);
    const idx1 = firstParagraphInsertIndexInCell(tableEl, 0, 1);
    if (typeof idx0 !== "number" || typeof idx1 !== "number") {
      await deleteRange(docs, docId, tabId, tableEl.startIndex, tableEl.endIndex);
      return null;
    }
    const text0 = `Date: ${dateStr}`;
    const text1 = `Source: ${sourceStr}`;
    const len0 = utf16Len(text0);
    // InsertTextRequest only accepts location.index (inside a paragraph), not tableCellLocation.
    const idx1After = idx1 + len0;
    await docs.documents.batchUpdate({
      documentId: docId,
      requestBody: {
        requests: [
          { insertText: { text: text0, location: { tabId, index: idx0 } } },
          { insertText: { text: text1, location: { tabId, index: idx1After } } },
        ],
      },
    });
    const remote2 = await docs.documents.get({ documentId: docId, includeTabsContent: true });
    const tab2 = collectAllTabs(remote2.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
    const tableEl2 = findTableElementNearInsert(tab2, tableStart);
    if (!tableEl2 || typeof tableEl2.endIndex !== "number") return null;
    try {
      await docs.documents.batchUpdate({
        documentId: docId,
        requestBody: {
          requests: [
            {
              updateTableColumnProperties: {
                tableStartLocation: { tabId, index: tableEl2.startIndex },
                columnIndices: [0],
                tableColumnProperties: {
                  widthType: "FIXED_WIDTH",
                  width: { magnitude: 120, unit: "PT" },
                },
                fields: "widthType,width",
              },
            },
            {
              updateTableColumnProperties: {
                tableStartLocation: { tabId, index: tableEl2.startIndex },
                columnIndices: [1],
                tableColumnProperties: {
                  widthType: "FIXED_WIDTH",
                  width: { magnitude: 220, unit: "PT" },
                },
                fields: "widthType,width",
              },
            },
          ],
        },
      });
    } catch {
      // optional layout
    }
    try {
      await styleDateSourceTableCells(docs, docId, tabId, tableEl2);
    } catch {
      // optional
    }
    return { startIndex: tableStart, endIndex: tableEl2.endIndex };
  } catch (e) {
    console.error(`insertDateSourceTable: ${e?.message ?? e}`);
    try {
      if (typeof tableStart === "number") {
        const remote = await docs.documents.get({ documentId: docId, includeTabsContent: true });
        const tab = collectAllTabs(remote.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
        const tableEl = findTableElementNearInsert(tab, tableStart);
        if (tableEl && typeof tableEl.startIndex === "number" && typeof tableEl.endIndex === "number") {
          await deleteRange(docs, docId, tabId, tableEl.startIndex, tableEl.endIndex);
        }
      }
    } catch {
      // ignore rollback errors
    }
    return null;
  }
}

async function upsertGDocFeatureAppend(
  docs,
  docId,
  tabId,
  planningTitle,
  featureTitle,
  bucket,
  lines,
  featureNote,
  sourceTag
) {
  let markerToHide = null;
  const remote = await docs.documents.get({ documentId: docId, includeTabsContent: true });
  const tabs = collectAllTabs(remote.data.tabs);
  const tab = tabs.find((t) => t.tabProperties?.tabId === tabId);
  if (!tab) throw new Error(`Could not load tab for Planning «${planningTitle}».`);

  const paras = tabParagraphs(tab);
  const featuresHdrIdx = paras.findIndex((p) => /^(Features:|Features Overview)\s*$/i.test(p.textTrim));
  const featureIdx = findFeatureParagraphIndex(paras, featureTitle);

  // Best-effort cleanup: remove an accidental lone "-" under Features:.
  await removeLoneFeaturesDash(docs, docId, tabId);
  await removeDuplicateFeaturesHeaders(docs, docId, tabId);

  // Ensure feature exists (and is listed under Features:)
  if (featureIdx === -1) {
    if (featuresHdrIdx !== -1 && typeof paras[featuresHdrIdx].endIndex === "number") {
      // In the screenshot format, "Features Overview" is not a bullet list.
      // So we do NOT insert a "- Feature" line under it.
    }
    const end = docEndIndexFromTab(tab);
    // Create a feature block closer to the screenshot.
    // Keep spacing tight: no leading blank line before Feature.
    const featureHeading = `Feature 1: ${featureTitle}\n`;
    markerToHide = stableId("NEXUS_FEATURE", [planningTitle, featureTitle]);
    const cleanNote = String(featureNote ?? "").trim();
    const noteLine =
      cleanNote && cleanNote !== "_Optional product note._" && cleanNote !== "Optional product note."
        ? `${cleanNote}\n`
        : "";
    const whatHdr = `What needs to be done:\n`;
    // Only create the selected bucket header up-front (blueprint: avoid clutter).
    const hdr = bucket === "bugs" ? "Core logic — Bugs" : "Core logic — Todos";
    // Keep exactly one blank line between Feature heading and "What needs...".
    // (featureHeading ends with "\n"; we add one more "\n" here.)
    // Avoid double blank lines; the later meta insert already starts with "\n".
    const section = featureHeading + noteLine + `\n${whatHdr}\n${hdr}\n`;
    // insertText at `end` places the first character of `section` at index `end` (not end+1).
    const fhLen = utf16Len(featureHeading);
    const featureHeadingStart = end;
    const featureHeadingEndExclusive = end + fhLen;

    await docs.documents.batchUpdate({
      documentId: docId,
      requestBody: {
        requests: [
          { insertText: { text: section, location: { tabId, index: end } } },
          // Feature line: no fill; light bottom border (API has no text shadow).
          {
            updateParagraphStyle: {
              range: { tabId, startIndex: end, endIndex: featureHeadingEndExclusive },
              paragraphStyle: featureTitleParagraphStyle(),
              fields: "namedStyleType,borderBottom,spaceBelow",
            },
          },
          {
            updateTextStyle: {
              range: { tabId, startIndex: featureHeadingStart, endIndex: featureHeadingEndExclusive },
              textStyle: featureBannerTextStyle(),
              fields: "weightedFontFamily,fontSize,bold,foregroundColor,backgroundColor,strikethrough",
            },
          },
          // Style "What needs to be done:" label.
          {
            updateTextStyle: {
              range: {
                tabId,
                startIndex: end + section.indexOf("What needs to be done:"),
                endIndex: end + section.indexOf("What needs to be done:") + "What needs to be done:".length,
              },
              textStyle: { ...coreBodyTextStyle(), bold: true },
              fields: "weightedFontFamily,fontSize,foregroundColor,bold",
            },
          },
          // Style the Core logic header inside this newly inserted section.
          {
            updateTextStyle: {
              range: {
                tabId,
                startIndex: end + section.indexOf(hdr),
                endIndex: end + section.indexOf(hdr) + hdr.length,
              },
              textStyle: coreHeaderTextStyle(),
              fields: "weightedFontFamily,fontSize,bold,foregroundColor",
            },
          },
        ],
      },
    });
  }

  // Reload after potential inserts so indexes are correct.
  const remote2 = await docs.documents.get({ documentId: docId, includeTabsContent: true });
  const tabs2 = collectAllTabs(remote2.data.tabs);
  const tab2 = tabs2.find((t) => t.tabProperties?.tabId === tabId);
  const paras2 = tabParagraphs(tab2);

  const fIdx = findFeatureParagraphIndex(paras2, featureTitle);
  if (fIdx === -1) throw new Error(`Failed to create/find feature section for «${featureTitle}».`);

  // Feature section end = next feature start or end-of-doc.
  const nextFeatureIdx = paras2.findIndex((p, i) => i > fIdx && /^Feature(?:\s+\d+)?\s*:/i.test(p.textTrim));
  const sectionEnd = nextFeatureIdx === -1 ? paras2.length : nextFeatureIdx;

  // Ensure bucket header exists within feature section.
  let hdrIdx = -1;
  for (let i = fIdx + 1; i < sectionEnd; i++) {
    if (isCoreLogicHeaderLine(paras2[i].textTrim, bucket)) {
      hdrIdx = i;
      break;
    }
  }
  if (hdrIdx === -1) {
    const insertAfter = paras2[fIdx].endIndex;
    if (typeof insertAfter !== "number") throw new Error("Cannot compute insert index for feature header.");
    await insertTextAt(
      docs,
      docId,
      tabId,
      Math.max(1, insertAfter - 1),
      `\nCore logic — ${bucket === "bugs" ? "Bugs" : "Todos"}\n`
    );
    // Reload again to get correct indexes
    const remote3 = await docs.documents.get({ documentId: docId, includeTabsContent: true });
    const tab3 = collectAllTabs(remote3.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
    const paras3 = tabParagraphs(tab3);
    const fIdx3 = findFeatureParagraphIndex(paras3, featureTitle);
    const nextFeatureIdx3 = paras3.findIndex((p, i) => i > fIdx3 && /^Feature(?:\s+\d+)?\s*:/i.test(p.textTrim));
    const sectionEnd3 = nextFeatureIdx3 === -1 ? paras3.length : nextFeatureIdx3;
    for (let i = fIdx3 + 1; i < sectionEnd3; i++) {
      if (isCoreLogicHeaderLine(paras3[i].textTrim, bucket)) {
        hdrIdx = i;
        // Style the header we just inserted.
        const startIndex = paras3[i].startIndex;
        if (typeof startIndex === "number") {
          const text = paras3[i].textTrim;
          await docs.documents.batchUpdate({
            documentId: docId,
            requestBody: {
              requests: [
                {
                  updateTextStyle: {
                    range: { tabId, startIndex, endIndex: startIndex + text.length },
                    textStyle: coreHeaderTextStyle(),
                    fields: "weightedFontFamily,fontSize,bold,foregroundColor",
                  },
                },
              ],
            },
          });
        }
        paras2.splice(0, paras2.length, ...paras3);
        break;
      }
    }
  }

  // Find insertion point: after last bullet under this bucket until next bucket header/feature.
  let insertIndex = null;
  const hdrEnd = hdrIdx + 1;
  let lastBulletEnd = null;
  for (let i = hdrEnd; i < sectionEnd; i++) {
    const t = paras2[i].textTrim;
    if (!t) continue;
    if (isAnyCoreLogicHeaderLine(t)) break;
    if (/^Feature(?:\s+\d+)?\s*:/i.test(t)) break;
    if (t.startsWith("- ")) lastBulletEnd = paras2[i].endIndex;
  }
  // Insert at paragraph boundary (endIndex points after the paragraph's newline).
  if (typeof lastBulletEnd === "number") insertIndex = Math.max(1, lastBulletEnd);
  else {
    let anchorIdx = hdrIdx;
    for (let i = hdrIdx + 1; i < sectionEnd; i++) {
      if (/^NEXUS_FEATURE_[0-9a-f]{12}$/i.test(paras2[i].textTrim)) {
        anchorIdx = i;
        break;
      }
    }
    const anchorEnd = paras2[anchorIdx].endIndex;
    if (typeof anchorEnd !== "number") throw new Error("Cannot compute insert index for bucket header.");
    insertIndex = Math.max(1, anchorEnd);
  }

  const ftLower = String(featureTitle ?? "").trim().toLowerCase();
  const ftNorm = ftLower.replace(/\s+/g, " ");
  const cleanLines = lines
    .map((ln) => String(ln ?? "").trim())
    .filter(Boolean)
    // Don't allow the feature title itself to become a core-logic bullet.
    .filter((ln) => ln.toLowerCase().replace(/\s+/g, " ") !== ftNorm)
    // Don't allow truncated prefixes of the feature title.
    .filter((ln) => {
      const n = ln.toLowerCase().replace(/\s+/g, " ");
      return !(ftNorm.startsWith(n) && n.length >= 8 && ftNorm.length - n.length >= 4);
    })
  const dateStr = todayISO();
  const srcStr = (sourceTag && String(sourceTag).trim()) || "call";
  const numbered = cleanLines.map((ln, i) => `${i + 1}\t${ln}\n`).join("");

  const tableInfo = await insertDateSourceTable(docs, docId, tabId, insertIndex, dateStr, srcStr);

  if (!numbered) {
    // nothing to append
  } else {
    // One empty line between Date/Source block and the first numbered row.
    const gapBeforeNumbers = "\n\n";
    const metaCore = `Date: ${dateStr}\tSource: ${srcStr}`;
    let listStart;
    if (!tableInfo) {
      await insertTextAt(docs, docId, tabId, insertIndex, `\n${metaCore}${gapBeforeNumbers}${numbered}`);
      listStart = insertIndex + utf16Len(`\n${metaCore}${gapBeforeNumbers}`);
    } else {
      const remoteN = await docs.documents.get({ documentId: docId, includeTabsContent: true });
      const tabN = collectAllTabs(remoteN.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
      let appendAt = bodyInsertIndexAfterTable(tabN, tableInfo.startIndex);
      if (typeof appendAt !== "number") appendAt = Math.max(1, tableInfo.endIndex - 1);
      await insertTextAt(docs, docId, tabId, appendAt, `${gapBeforeNumbers}${numbered}`);
      listStart = appendAt + utf16Len(gapBeforeNumbers);
    }
    const blockStart = listStart - utf16Len(gapBeforeNumbers);
    const blockEnd = blockStart + utf16Len(`${gapBeforeNumbers}${numbered}`);
    const numberStyleRequests = [];
    let cursor = listStart;
    for (let i = 0; i < cleanLines.length; i++) {
      const nStr = String(i + 1);
      numberStyleRequests.push({
        updateTextStyle: {
          range: { tabId, startIndex: cursor, endIndex: cursor + utf16Len(nStr) },
          textStyle: numberBoxTextStyle(),
          fields: "weightedFontFamily,fontSize,bold,foregroundColor",
        },
      });
      cursor += utf16Len(nStr) + 1 + utf16Len(String(cleanLines[i])) + 1; // number + "\t" + text + "\n"
    }

    await docs.documents.batchUpdate({
      documentId: docId,
      requestBody: {
        requests: [
          {
            updateTextStyle: {
              range: { tabId, startIndex: blockStart, endIndex: blockEnd },
              textStyle: coreBodyTextStyle(),
              fields: "weightedFontFamily,fontSize,foregroundColor",
            },
          },
          ...numberStyleRequests,
        ],
      },
    });
  }

  if (markerToHide) {
    const remoteM = await docs.documents.get({ documentId: docId, includeTabsContent: true });
    const tabM = collectAllTabs(remoteM.data.tabs).find((t) => t.tabProperties?.tabId === tabId);
    const endM = docEndIndexFromTab(tabM);
    await insertTextAt(docs, docId, tabId, endM, `\n${markerToHide}\n`);
    await hideMarkerLineByText(docs, docId, tabId, markerToHide);
  }

  // Post-insert cleanup to keep the tab readable.
  await removeDuplicateFeaturesHeaders(docs, docId, tabId);
  await removeLoneFeaturesDash(docs, docId, tabId);
  await removeStrayFeatureTitleLines(docs, docId, tabId);
  // Ensure Date/Source lines are bold even if index ranges drift.
  await boldMetadataLinesInTab(docs, docId, tabId);
}

function tabBodyEndInsertIndex(tab) {
  const content = tab?.documentTab?.body?.content ?? [];
  if (!content.length) return 1;
  let maxEnd = 1;
  for (const el of content) {
    if (typeof el.endIndex === "number") maxEnd = Math.max(maxEnd, el.endIndex);
  }
  return Math.max(1, maxEnd - 1);
}

async function appendTextToPlanningTab(docs, docId, tabId, text) {
  try {
    await docs.documents.batchUpdate({
      documentId: docId,
      requestBody: {
        requests: [{ insertText: { text, endOfSegmentLocation: { tabId } } }],
      },
    });
  } catch {
    const remote = await docs.documents.get({ documentId: docId, includeTabsContent: true });
    const tabs = collectAllTabs(remote.data.tabs);
    const tab = tabs.find((t) => t.tabProperties?.tabId === tabId);
    const idx = tabBodyEndInsertIndex(tab);
    await docs.documents.batchUpdate({
      documentId: docId,
      requestBody: {
        requests: [{ insertText: { text, location: { tabId, index: idx } } }],
      },
    });
  }
}

async function cmdSyncGDocCreateOnly(values) {
  const filePath = path.resolve(values.file ?? "Core_Logic.md");
  if (!fs.existsSync(filePath)) {
    console.error(`File not found: ${filePath}  Run init first.`);
    return 1;
  }
  const docId = (values["doc-id"] ?? "").trim();
  if (!docId) {
    console.error("Missing --doc-id <google-doc-id> (from your Doc URL).");
    return 1;
  }

  let local;
  try {
    local = parseMarkdown(fs.readFileSync(filePath, "utf8"));
  } catch (e) {
    console.error(e.message);
    return 1;
  }

  const lineQueue = !process.stdin.isTTY ? readStdinLineQueue() : null;
  const piped = Array.isArray(lineQueue);
  const rl = piped ? null : readline.createInterface({ input, output });
  const ask = piped ? createAsk(lineQueue) : async (p) => rl.question(p);
  try {
    const auth = await loadDocsAuth(values.credentials, values.token, ask);
    const docs = google.docs({ version: "v1", auth });

    const remote = await docs.documents.get({ documentId: docId, includeTabsContent: true });
    const allTabs = collectAllTabs(remote.data.tabs);

    const byTitle = new Map();
    for (const t of allTabs) {
      const title = t.tabProperties?.title?.trim();
      const tabId = t.tabProperties?.tabId;
      if (title && tabId) byTitle.set(title, tabId);
    }

    let created = 0;
    let skipped = 0;
    for (const p of local.plannings) {
      const tabTitle = p.title;
      if (byTitle.has(tabTitle)) {
        skipped++;
        continue;
      }

      const features = p.features?.map((f) => f.title).filter(Boolean) ?? [];
      const text =
        `Planning: ${p.title}\n\nFeatures:\n` +
        (features.length ? features.map((x) => `- ${x}`).join("\n") : "- (none yet)") +
        "\n";

      try {
        const createResp = await docs.documents.batchUpdate({
          documentId: docId,
          requestBody: {
            requests: [
              {
                addDocumentTab: {
                  tabProperties: { title: tabTitle },
                },
              },
            ],
          },
        });

        const reply = createResp.data.replies?.[0]?.addDocumentTab;
        const tabId = reply?.tabProperties?.tabId;
        if (!tabId) {
          console.error(`Created tab '${tabTitle}' but did not receive tabId; skipping write.`);
          created++;
          continue;
        }

        await docs.documents.batchUpdate({
          documentId: docId,
          requestBody: {
            requests: [
              {
                insertText: {
                  text,
                  location: { tabId, index: 1 },
                },
              },
            ],
          },
        });

        byTitle.set(tabTitle, tabId);
        created++;
        console.log(`Created tab: ${tabTitle}`);
      } catch (e) {
        console.error(
          `Could not create tab '${tabTitle}'. If tab-creation isn't enabled on your account yet, create it once manually in the Doc and re-run.`
        );
        console.error(e?.message ?? String(e));
        return 1;
      }
    }

    console.log(`\nDone. Created ${created} planning tab(s), skipped ${skipped} existing tab(s).`);
    return 0;
  } finally {
    if (rl) rl.close();
  }
}

async function cmdInit(values) {
  const filePath = path.resolve(values.file ?? "Core_Logic.md");
  if (fs.existsSync(filePath) && !values.force) {
    console.error(`Refusing to overwrite existing file: ${filePath}  (use --force)`);
    return 1;
  }
  const rl = readline.createInterface({ input, output });
  try {
    const project =
      values.project?.trim() ||
      (await rl.question("Project name: ")).trim() ||
      "Untitled project";
    // Do not prompt for optional metadata. If not provided, store "—".
    const client = values.client?.trim() || "—";
    const owner = values.owner?.trim() || "—";
    const planTitle =
      values.planning?.trim() ||
      (await rl.question("First Planning (milestone) title: ")).trim() ||
      "Milestone 1";
    const planDesc =
      values["planning-desc"]?.trim() ||
      (await rl.question("Short Planning description (one line, optional): ")).trim() ||
      "_Scope and done-when for this milestone._";

    let features = [];
    if (values["no-feature"]) {
      features = [];
    } else if (values.feature !== undefined) {
      const ft = values.feature.trim();
      if (ft) features = [{ title: ft, noteLines: ["_Optional product note._"], todos: [], bugs: [] }];
    } else {
      const featTitle = (await rl.question("First Feature title (optional, Enter to skip): ")).trim();
      if (featTitle)
        features = [{ title: featTitle, noteLines: ["_Optional product note._"], todos: [], bugs: [] }];
    }

    const doc = {
      preambleLines: defaultPreamble(project, client, owner),
      plannings: [
        {
          title: planTitle,
          descriptionLines: [planDesc],
          features,
        },
      ],
    };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, renderDoc(doc), "utf8");
    console.log(`Wrote ${filePath}`);
    return 0;
  } finally {
    rl.close();
  }
}

async function cmdAdd(values) {
  const filePath = path.resolve(values.file ?? "Core_Logic.md");
  if (!fs.existsSync(filePath)) {
    console.error(`File not found: ${filePath}  Run init first.`);
    return 1;
  }
  let doc;
  try {
    doc = parseMarkdown(fs.readFileSync(filePath, "utf8"));
  } catch (e) {
    console.error(e.message);
    return 1;
  }
  const today = todayISO();
  doc.preambleLines = updateLastUpdated(doc.preambleLines, today);

  const lineQueue = !process.stdin.isTTY ? readStdinLineQueue() : null;
  const piped = Array.isArray(lineQueue);
  const rl = piped ? null : readline.createInterface({ input, output });
  const ask = piped ? createAsk(lineQueue) : async (p) => rl.question(p);
  try {
    const debugGemini = Boolean(values["debug-gemini"]);
    const nonInteractive = Boolean(values["no-interactive"]);
    const forcedPlanning = String(values["planning-title"] ?? "").trim();
    const forcedFeature = String(values["feature-title"] ?? "").trim();
    const forcedBucket = String(values.bucket ?? "").trim().toLowerCase();
    const forcedSource = String(values.source ?? "").trim().toLowerCase();
    const forcedText = values.text === undefined ? "" : String(values.text ?? "");
    const forcedBulletsRaw = Array.isArray(values.bullet)
      ? values.bullet.map((x) => String(x))
      : values.bullet !== undefined
        ? [String(values.bullet)]
        : [];

    function normBucket(b) {
      const s = String(b ?? "").trim().toLowerCase();
      if (s === "todo" || s === "todos") return "todos";
      if (s === "bug" || s === "bugs") return "bugs";
      return "";
    }
    function normSource(s) {
      const x = String(s ?? "").trim().toLowerCase();
      if (["whatsapp", "call", "email", "other"].includes(x)) return x;
      return "other";
    }
    function splitTextToBullets(text) {
      return String(text ?? "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    }

    function ensurePlanning(docObj, title, desc) {
      const t = String(title ?? "").trim();
      if (!t) return null;
      const existing = docObj.plannings.find((pp) => pp.title === t);
      if (existing) return existing;
      const d = String(desc ?? "").trim() || "_Scope and done-when._";
      const np = { title: t, descriptionLines: [d], features: [] };
      docObj.plannings.push(np);
      return np;
    }
    function ensureFeature(planningObj, title, note) {
      const t = String(title ?? "").trim();
      if (!t) return null;
      const existing = planningObj.features.find((ff) => ff.title === t);
      if (existing) return existing;
      const clean = String(note ?? "").trim();
      const noteLines = clean ? [`_${clean}_`] : ["_Optional product note._"];
      const nf = { title: t, noteLines, todos: [], bugs: [] };
      planningObj.features.push(nf);
      return nf;
    }

    let p;
    if (nonInteractive) {
      if (!forcedPlanning) {
        console.error("Missing --planning-title in --no-interactive mode.");
        return 1;
      }
      p = ensurePlanning(doc, forcedPlanning, values["planning-desc"]);
    } else {
      console.log("\n--- Planning (milestone) ---");
      const names = doc.plannings.map((pp) => pp.title);
      let { action, index } = await menuPick(ask, "Select Planning:", names, true);
      if (action === "invalid") return 1;
      if (action === "new") {
        let title = "";
        while (!title) {
          title = (await ask("New Planning title (or q to cancel): ")).trim();
          if (title.toLowerCase() === "q") return 1;
          if (!title) console.error("Title required.");
        }
        const desc =
          (await ask("Planning description (optional): ")).trim() || "_Scope and done-when._";
        p = { title, descriptionLines: [desc], features: [] };
        doc.plannings.push(p);
      } else {
        p = doc.plannings[index];
      }
    }

    let f;
    if (nonInteractive) {
      if (!forcedFeature) {
        console.error("Missing --feature-title in --no-interactive mode.");
        return 1;
      }
      f = ensureFeature(p, forcedFeature, values["feature-note"]);
    } else {
      console.log("\n--- Feature ---");
      const fnames = p.features.map((ff) => ff.title);
      const fpick = await menuPick(ask, "Select Feature under this Planning:", fnames, true);
      if (fpick.action === "invalid") return 1;
      if (fpick.action === "new") {
        let ft = "";
        while (!ft) {
          ft = (await ask("New Feature title (or q to cancel): ")).trim();
          if (ft.toLowerCase() === "q") return 1;
          if (!ft) console.error("Title required.");
        }
        const note = (await ask("Optional note under Feature (one line, Enter to skip): ")).trim();
        const noteLines = note ? [`_${note}_`] : ["_Optional product note._"];
        f = { title: ft, noteLines, todos: [], bugs: [] };
        p.features.push(f);
      } else {
        f = p.features[fpick.index];
      }
    }
    if (debugGemini) console.log(`Selected: Planning «${p.title}», Feature «${f.title}».`);

    let bucket;
    if (nonInteractive) {
      bucket = normBucket(forcedBucket);
      if (!bucket) {
        console.error('Missing/invalid --bucket in --no-interactive mode (use "todo" or "bug").');
        return 1;
      }
    } else {
      console.log("\n--- Work type ---");
      bucket = await askTodoOrBug(ask);
    }

    let src;
    if (nonInteractive) {
      src = normSource(forcedSource);
    } else {
      src =
        (await ask("\nSource (whatsapp / call / email / other) [other]: ")).trim().toLowerCase() ||
        "other";
      if (!["whatsapp", "call", "email", "other"].includes(src)) src = "other";
    }

    let bullets;
    if (nonInteractive) {
      bullets = [
        ...forcedBulletsRaw.flatMap(splitTextToBullets),
        ...splitTextToBullets(forcedText),
      ];
    } else {
      bullets = await readBulletsUntilBlank(ask);
    }
    if (!bullets.length) {
      console.error("No bullets entered; nothing to write.");
      return 1;
    }

    const geminiKey = (values["gemini-key"] ?? process.env.GEMINI_API_KEY ?? "").trim();
    if (debugGemini) {
      console.log("\n--- Gemini debug ---");
      console.log(`Enabled by key: ${geminiKey ? "yes" : "no"}`);
      console.log(`--no-gemini: ${values["no-gemini"] ? "yes" : "no"}`);
      console.log(`GEMINI_MODEL: ${(process.env.GEMINI_MODEL ?? "").trim() || "(not set)"}`);
    }
    if (geminiKey && !values["no-gemini"]) {
      const modelId = (process.env.GEMINI_MODEL ?? "gemini-pro-latest").trim();
      console.log("\n--- Gemini (Core logic extraction, Nexus blueprint) ---");
      try {
        const refined = await geminiRefineCoreLogicBullets(geminiKey, modelId, {
          bucket,
          planningTitle: p.title,
          featureTitle: f.title,
          siblingFeatureTitles: p.features.map((x) => x.title),
          rawLines: bullets,
          debugGemini,
        });
        if (looksLikePromptLeak(refined.coreLogic)) {
          throw new Error("Gemini returned prompt-like text (refinement rejected).");
        }
        bullets = refined.coreLogic;
        if (refined.featureId && refined.featureId !== f.title) {
          console.log(`Note: suggested feature "${refined.featureId}" (keeping current «${f.title}»).`);
        }
        console.log("Refined Core_Logic:");
        for (const line of bullets) console.log(`  - ${line}`);
        if (debugGemini) console.log(`Gemini refined bullets: ${bullets.length}`);
      } catch (e) {
        const hint = geminiTroubleshootHint(e);
        console.error(
          `Gemini failed (${e?.message ?? e}); using your raw lines. ` +
            `If this is a model-name issue, set GEMINI_MODEL (e.g. gemini-pro-latest or gemini-2.5-pro).`
        );
        if (hint) console.error(`Gemini hint: ${hint}`);
        if (debugGemini) console.log(`Gemini fallback bullets: ${bullets.length}`);
      }
    } else if (debugGemini) {
      console.log("Gemini not used (missing key or --no-gemini).");
    }

    bullets = bullets.map(basicRefineLine).filter(Boolean);

    const addedLines = [];
    for (const b of bullets) {
      const line = String(b ?? "").trim();
      if (!line) continue;
      addedLines.push(line);
      const withSrc = `[${src}] ${line}`;
      if (bucket === "todos") f.todos.push(withSrc);
      else f.bugs.push(withSrc);
    }
    if (debugGemini) {
      console.log("\n--- Debug: lines to be written ---");
      console.log(`Bucket: ${bucket}`);
      console.log(`Planning: ${p.title}`);
      console.log(`Feature: ${f.title}`);
      for (const ln of addedLines) console.log(`  - ${ln}`);
    }

    fs.writeFileSync(filePath, renderDoc(doc), "utf8");
    console.log(`\nUpdated ${filePath} under Planning «${p.title}» / Feature «${f.title}» (${bucket}).`);

    const gdocId = (values["doc-id"] ?? "").trim();
    const credPath = (values.credentials ?? "").trim();
    if (gdocId && credPath) {
      console.log("\n--- Google Doc ---");
      try {
        const auth = await loadDocsAuth(credPath, values.token, ask);
        const gdocs = google.docs({ version: "v1", auth });
        const tabId = await ensurePlanningTabId(gdocs, gdocId, p.title);
        const noteForDoc = (f.noteLines?.[0] ?? "").replace(/^_+|_+$/g, "").trim();
        await upsertGDocFeatureAppend(
          gdocs,
          gdocId,
          tabId,
          p.title,
          f.title,
          bucket,
          addedLines,
          noteForDoc,
          src
        );
        console.log(`Updated Google Doc tab «${p.title}» (Feature «${f.title}», ${bucket}).`);
      } catch (e) {
        console.error(`Google Doc sync failed: ${e?.message ?? e}`);
        return 1;
      }
    }

    return 0;
  } finally {
    if (rl) rl.close();
  }
}

async function cmdGeminiModels(values) {
  const key = (values["gemini-key"] ?? process.env.GEMINI_API_KEY ?? "").trim();
  if (!key) {
    console.error("Missing Gemini API key. Set GEMINI_API_KEY or pass --gemini-key.");
    return 1;
  }
  try {
    const models = await listGeminiModels(key);
    const usable = models.filter((m) => m.supportedGenerationMethods.includes("generateContent"));
    for (const m of usable) console.log(m.name);
    console.log(`\nTotal models: ${models.length}. Usable for generateContent: ${usable.length}.`);
    return 0;
  } catch (e) {
    console.error(e?.message ?? e);
    return 1;
  }
}

function printHelp() {
  console.log(`\
Core Logic Markdown builder (no Slack / Redmine / DB)

  node core_logic_doc.mjs init [options]
  node core_logic_doc.mjs add [options]
  node core_logic_doc.mjs sync-gdoc-create [options]
  node core_logic_doc.mjs gemini-models [options]
  node core_logic_doc.mjs cleanup-gdoc-tab [options]

Options (init):
  -f, --file <path>     Output file (default: Core_Logic.md)
      --project <name>
      --client <text>
      --owner <text>
      --planning <title>
      --planning-desc <text>
      --feature <title>   First feature (optional)
      --no-feature        Planning only at init
      --force             Overwrite existing file

Options (add):
  -f, --file <path>     File to update (default: Core_Logic.md)
      --doc-id <id>     After interactive add, append to this Google Doc (Planning = tab)
      --credentials <path>  OAuth or service-account JSON (required with --doc-id)
      --token <path>    OAuth token cache (default: .gdoc.token.json)
      --gemini-key <k>  Google AI Studio API key (or set GEMINI_API_KEY)
      --no-gemini       Skip Gemini refinement even if GEMINI_API_KEY is set
      --debug-gemini    Print Gemini debug logs
  Env: GEMINI_API_KEY, optional GEMINI_MODEL (default: gemini-pro-latest). You may also pass values like models/gemini-2.5-pro.

Options (sync-gdoc-create):
  -f, --file <path>           Local markdown file (default: Core_Logic.md)
      --doc-id <id>           Google Doc id (from the URL)
      --credentials <path>    OAuth client JSON (Google Cloud)
      --token <path>          Token cache path (default: .gdoc.token.json)

Options (gemini-models):
      --gemini-key <k>        Google AI Studio API key (or set GEMINI_API_KEY)

Options (cleanup-gdoc-tab):
      --doc-id <id>           Google Doc id (from the URL)
      --planning-tab <title>  Which Planning tab to clean (exact tab title)
      --credentials <path>    OAuth client JSON / installed JSON
      --token <path>          Token cache path (default: .gdoc.token.json)
`);
}

async function main() {
  const [, , sub, ...rest] = process.argv;
  if (!sub || sub === "-h" || sub === "--help") {
    printHelp();
    return sub ? 0 : 1;
  }

  const { values } = parseArgs({
    args: rest,
    options: {
      file: { type: "string", short: "f" },
      project: { type: "string" },
      client: { type: "string" },
      owner: { type: "string" },
      planning: { type: "string" },
      "planning-desc": { type: "string" },
      feature: { type: "string" },
      "no-feature": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "doc-id": { type: "string" },
      credentials: { type: "string" },
      token: { type: "string" },
      "gemini-key": { type: "string" },
      "no-gemini": { type: "boolean", default: false },
      "debug-gemini": { type: "boolean", default: false },
      "planning-tab": { type: "string" },
      "no-interactive": { type: "boolean", default: false },
      "planning-title": { type: "string" },
      "feature-title": { type: "string" },
      "feature-note": { type: "string" },
      bucket: { type: "string" },
      source: { type: "string" },
      bullet: { type: "string", multiple: true },
      text: { type: "string" },
    },
    strict: false,
  });

  if (sub === "init") return await cmdInit(values);
  if (sub === "add") return await cmdAdd(values);
  if (sub === "sync-gdoc-create") return await cmdSyncGDocCreateOnly(values);
  if (sub === "gemini-models") return await cmdGeminiModels(values);
  if (sub === "cleanup-gdoc-tab") return await cmdCleanupGDocTab(values);
  console.error(`Unknown command: ${sub}`);
  printHelp();
  return 1;
}

main()
  .then((code) => {
    process.exit(code ?? 0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
