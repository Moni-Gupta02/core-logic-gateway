#!/usr/bin/env node
import "dotenv/config";
import { App } from "@slack/bolt";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  createDbPool,
  initSchema,
  saveRequirement,
  searchPlannings,
  searchFeaturesWithPlanning,
} from "./db.mjs";
import { geminiRefineCoreLogicBullets } from "./gemini_core_logic.mjs";

function mustGetEnv(name) {
  const v = String(process.env[name] ?? "").trim();
  if (!v) throw new Error(`Missing env var: ${name}`);
  return v;
}

function assertLooksLikeSlackToken(kind, token) {
  const t = String(token ?? "").trim();
  if (!t) return;
  if (kind === "bot" && !/^xoxb-/.test(t)) {
    throw new Error(
      `SLACK_BOT_TOKEN looks wrong (expected it to start with "xoxb-"). ` +
        `Go to Slack App → OAuth & Permissions → Install/Reinstall to Workspace → copy "Bot User OAuth Token".`
    );
  }
}

function parseReqText(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return { planning: "", feature: "", bucket: "", source: "other", bullets: [] };
  const lines = raw.split(/\r?\n/).map((l) => l.trimEnd());

  const kv = new Map();
  const bullets = [];

  const keyAliases = new Map([
    ["planning", "planning"],
    ["plan", "planning"],
    ["milestone", "planning"],
    ["feature", "feature"],
    ["worktype", "bucket"],
    ["work type", "bucket"],
    ["type", "bucket"],
    ["bucket", "bucket"],
    ["source", "source"],
    ["desc", "description"],
    ["description", "description"],
  ]);

  const toKey = (k) =>
    keyAliases.get(String(k ?? "").trim().toLowerCase().replace(/\s+/g, " ")) ?? "";

  const normalizeBullet = (s) => {
    const t = String(s ?? "").trim();
    if (!t) return "";
    return t.replace(/^[-*•]\s+/, "").trim();
  };

  // Format A: key-value lines, plus bullets (with or without "description -")
  // planning - Milestone 1
  // feature - Payments
  // worktype - todo
  // source - call
  // description -
  // - Add refund API
  // - Show refund status...
  const looksLikeKeyValue = lines.some((l) => /^\s*(planning|feature|work\s*type|worktype|source|description)\s*[-:]/i.test(l));
  if (looksLikeKeyValue) {
    let inDesc = false;
    for (const rawLine of lines) {
      const line = String(rawLine ?? "").trim();
      if (!line) continue;

      const m = line.match(/^([a-zA-Z ]{3,20})\s*[-:]\s*(.*)$/);
      if (m) {
        const k = toKey(m[1]);
        const v = String(m[2] ?? "").trim();
        if (k) {
          kv.set(k, v);
          inDesc = k === "description";
          continue;
        }
      }

      const b = normalizeBullet(line);
      if (b) bullets.push(b);
      inDesc = inDesc || /^[-*•]\s+/.test(line);
    }

    return {
      planning: kv.get("planning") ?? "",
      feature: kv.get("feature") ?? "",
      bucket: kv.get("bucket") ?? "",
      source: kv.get("source") ?? "other",
      bullets,
    };
  }

  // Format B (legacy): single header line "Planning | Feature | todo/bug | source" + bullets in next lines
  const header = (lines[0] ?? "").trim();
  const rest = lines.slice(1);
  const hasPipes = header.includes("|");
  if (!hasPipes) {
    // Format C (freeform): plain text, no header. We'll auto-pick Planning/Feature later.
    for (const l of lines) {
      const b = normalizeBullet(l);
      if (b) bullets.push(b);
    }
    return { planning: "", feature: "", bucket: "", source: "other", bullets };
  }
  const parts = header.split("|").map((s) => s.trim()).filter(Boolean);
  const [planning, feature, bucket, source] = parts;
  for (const l of rest) {
    const b = normalizeBullet(l);
    if (b) bullets.push(b);
  }
  return {
    planning: planning ?? "",
    feature: feature ?? "",
    bucket: bucket ?? "",
    source: source ?? "other",
    bullets,
  };
}

function extractTitlesFromMarkdown(mdText) {
  const plannings = [];
  const features = [];
  for (const line of String(mdText ?? "").split(/\r?\n/)) {
    const p = line.match(/^###\s+Planning:\s*(.+)\s*$/);
    if (p) plannings.push(p[1].trim());
    const f = line.match(/^####\s+Feature:\s*(.+)\s*$/);
    if (f) features.push(f[1].trim());
  }
  return {
    plannings: [...new Set(plannings)].filter(Boolean),
    features: [...new Set(features)].filter(Boolean),
  };
}

function scoreTitleAgainstText(title, text) {
  const t = String(title ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const body = String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t || !body) return 0;
  if (body.includes(t)) return 100 + t.length;
  const words = t.split(" ").filter((w) => w.length >= 3);
  if (!words.length) return 0;
  let hits = 0;
  for (const w of words) if (body.includes(w)) hits++;
  return hits * 10 + Math.min(15, t.length / 4);
}

function pickBestTitle(titles, text) {
  let best = "";
  let bestScore = 0;
  for (const t of titles ?? []) {
    const s = scoreTitleAgainstText(t, text);
    if (s > bestScore) {
      bestScore = s;
      best = t;
    }
  }
  // Require at least 1 "word hit" unless the whole title is included.
  return bestScore >= 10 ? best : "";
}

function tiedBestTitles(titles, needle) {
  const uniq = [...new Set((titles ?? []).filter(Boolean))];
  if (!uniq.length || !String(needle ?? "").trim()) return [];
  const scores = uniq.map((t) => ({ t, s: scoreTitleAgainstText(t, needle) }));
  const best = Math.max(0, ...scores.map((x) => x.s));
  // Require stronger-than-1-word overlap to avoid unrelated matches.
  // (1 word hit ~= 10 points; full-title substring is 100+)
  if (best < 20) return [];
  return scores.filter((x) => x.s === best).map((x) => x.t);
}

function tiedBestFeatureRows(rows, needle, { combo } = { combo: true }) {
  const scored = (rows ?? []).map((r) => ({
    planning_title: r.planning_title,
    title: r.title,
    score: combo
      ? scoreTitleAgainstText(`${r.planning_title} ${r.title}`, needle)
      : scoreTitleAgainstText(r.title, needle),
  }));
  const best = Math.max(0, ...scored.map((x) => x.score));
  // Same stronger threshold as planning.
  if (best < 20) return [];
  return scored.filter((x) => x.score === best);
}

function slackPlainText(s, max = 75) {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

// (debug helpers removed; DB search now logs directly from SQL results)

async function resolvePlanningFeatureFromDb(dbPool, planning, feature, needle) {
  let planningDbOptions = null;
  let featureDbOptions = null;

  if (!dbPool) return { planning, feature, planningDbOptions, featureDbOptions };

  const debugEnabled = String(process.env.DEBUG_DB_MATCH ?? "").trim() === "1";
  const planningHits = !planning ? await searchPlannings(dbPool, needle, 10) : [];
  const featureHits = !feature ? await searchFeaturesWithPlanning(dbPool, needle, 10) : [];

  if (debugEnabled) {
    console.log(
      `[DBMATCH] needle="${String(needle).slice(0, 160).replace(/\s+/g, " ")}"${String(needle).length > 160 ? "…" : ""}`
    );
    console.log(
      `[DBMATCH] planning hits: ${planningHits
        .slice(0, 5)
        .map((x) => `${Number(x.score).toFixed(3)}:${x.title}`)
        .join(" | ") || "(none)"}`
    );
    console.log(
      `[DBMATCH] feature hits : ${featureHits
        .slice(0, 5)
        .map((x) => `${Number(x.score).toFixed(3)}:${x.planning_title}→${x.title}`)
        .join(" | ") || "(none)"}`
    );
  }

  // Treat scores close to the best as "ambiguous" and show a dropdown.
  const scoreClose = (a, b) => Math.abs(Number(a) - Number(b)) <= 0.03;

  if (!planning && planningHits.length) {
    const best = planningHits[0];
    const strongEnough = Number(best.score) >= 0.25;
    if (strongEnough) {
      const ties = planningHits.filter((x) => scoreClose(x.score, best.score)).map((x) => x.title);
      if (ties.length === 1) planning = ties[0];
      else if (ties.length > 1) planningDbOptions = ties.slice(0, 25);
    }
  }

  if (!feature && featureHits.length) {
    const best = featureHits[0];
    const strongEnough = Number(best.score) >= 0.25;
    if (strongEnough) {
      const ties = featureHits
        .filter((x) => scoreClose(x.score, best.score))
        .slice(0, 25)
        .map((r) => ({
          text: slackPlainText(`${r.planning_title} → ${r.title}`),
          value: `${r.planning_title}|||${r.title}`,
        }));

      if (ties.length === 1) {
        const [p, f] = String(ties[0].value).split("|||");
        planning = planning || p;
        feature = f;
      } else if (ties.length > 1) {
        featureDbOptions = ties;
        const [p, f] = String(ties[0].value).split("|||");
        planning = planning || p;
        feature = f;
        if (planningDbOptions?.length > 1) planningDbOptions = null;
      }
    }
  }

  return { planning, feature, planningDbOptions, featureDbOptions };
}

function readModalStateFromView(view) {
  const values = view?.state?.values ?? {};
  const planning = String(values.planning_block?.planning_input?.value ?? "").trim();
  const feature = String(values.feature_block?.feature_input?.value ?? "").trim();
  const type = String(values.type_block?.type_select?.selected_option?.value ?? "todo").trim();
  const source = normalizeSource(values.source_block?.source_select?.selected_option?.value ?? "call");
  const bulletsRaw = String(values.bullets_block?.bullets_input?.value ?? "");
  const bullets = bulletsRaw
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^[-*•]\s+/, ""))
    .filter(Boolean);
  return { planning, feature, type, source, bullets, bulletsRaw };
}

function featureSelectOptionsFromPairValues(pairValues) {
  if (!pairValues?.length) return null;
  return pairValues.map((v) => ({
    text: slackPlainText(String(v).includes("|||") ? String(v).replace("|||", " → ") : v),
    value: v,
  }));
}

function buildReqApproveModalView({
  privateMetadata,
  planning,
  feature,
  bucket,
  source,
  bullets,
  planningDbOptions,
  featureDbPairValues,
}) {
  const featureDbOptions = featureSelectOptionsFromPairValues(featureDbPairValues);
  const blocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          (planningDbOptions?.length > 1 || featureDbOptions?.length > 1
            ? "*DB matches:* Multiple rows matched your text — use the dropdowns to pick the right planning/feature. Fields stay editable.\n"
            : "*AI suggestion:* I mapped this requirement to the planning/feature below. You can edit before approval.\n") +
          (planningDbOptions?.length > 1 || featureDbOptions?.length > 1
            ? "_Changing a dropdown updates the text fields._"
            : ""),
      },
    },
    {
      type: "input",
      block_id: "planning_block",
      label: { type: "plain_text", text: "Planning" },
      element: {
        type: "plain_text_input",
        action_id: "planning_input",
        initial_value: planning,
      },
    },
  ];

  if (planningDbOptions?.length > 1) {
    const opts = planningDbOptions.map((t) => ({
      text: { type: "plain_text", text: slackPlainText(t) },
      value: t,
    }));
    const initial = opts.find((o) => o.value === planning) ?? opts[0];
    blocks.push({
      type: "input",
      block_id: "planning_db_block",
      optional: true,
      label: { type: "plain_text", text: "Planning (pick from DB if ambiguous)" },
      element: {
        type: "static_select",
        action_id: "planning_db_pick",
        initial_option: initial,
        options: opts,
      },
    });
  }

  blocks.push({
    type: "input",
    block_id: "feature_block",
    label: { type: "plain_text", text: "Feature" },
    element: {
      type: "plain_text_input",
      action_id: "feature_input",
      initial_value: feature,
    },
  });

  if (featureDbOptions?.length > 1) {
    const cur = featureDbOptions.find((o) => o.value === `${planning}|||${feature}`) ?? featureDbOptions[0];
    blocks.push({
      type: "input",
      block_id: "feature_db_block",
      optional: true,
      label: { type: "plain_text", text: "Feature (pick from DB if ambiguous)" },
      element: {
        type: "static_select",
        action_id: "feature_db_pick",
        initial_option: { text: { type: "plain_text", text: cur.text }, value: cur.value },
        options: featureDbOptions.map((o) => ({
          text: { type: "plain_text", text: o.text },
          value: o.value,
        })),
      },
    });
  }

  blocks.push(
    {
      type: "input",
      block_id: "type_block",
      label: { type: "plain_text", text: "Work type" },
      element: {
        type: "static_select",
        action_id: "type_select",
        initial_option: {
          text: { type: "plain_text", text: bucket.startsWith("bug") ? "Bug" : "Todo" },
          value: bucket.startsWith("bug") ? "bug" : "todo",
        },
        options: [
          { text: { type: "plain_text", text: "Todo" }, value: "todo" },
          { text: { type: "plain_text", text: "Bug" }, value: "bug" },
        ],
      },
    },
    {
      type: "input",
      block_id: "source_block",
      label: { type: "plain_text", text: "Source" },
      element: {
        type: "static_select",
        action_id: "source_select",
        initial_option: {
          text: { type: "plain_text", text: source[0].toUpperCase() + source.slice(1) },
          value: source,
        },
        options: [
          { text: { type: "plain_text", text: "WhatsApp" }, value: "whatsapp" },
          { text: { type: "plain_text", text: "Call" }, value: "call" },
          { text: { type: "plain_text", text: "Email" }, value: "email" },
        ],
      },
    },
    {
      type: "input",
      block_id: "bullets_block",
      label: { type: "plain_text", text: "Core logic bullets (one per line)" },
      element: {
        type: "plain_text_input",
        action_id: "bullets_input",
        multiline: true,
        initial_value: bullets.map((b) => `- ${b}`).join("\n"),
      },
    }
  );

  return {
    type: "modal",
    callback_id: "req_approve_view",
    private_metadata: privateMetadata,
    title: { type: "plain_text", text: "Approve Requirement" },
    submit: { type: "plain_text", text: "Approve" },
    close: { type: "plain_text", text: "Cancel" },
    blocks,
  };
}

function inferBucketFromText(text) {
  const s = String(text ?? "").toLowerCase();
  if (/\b(bug|error|issue|crash|fail|broken|not working)\b/.test(s)) return "bug";
  return "todo";
}

function normalizeSource(source) {
  const s = String(source ?? "").trim().toLowerCase();
  if (["whatsapp", "call", "email"].includes(s)) return s;
  return "call";
}

function inferBulletsFromFreeform(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return [];
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // If user already wrote multiple lines, treat them as bullets.
  if (lines.length >= 2) return lines.map((l) => l.replace(/^[-*•]\s+/, "").trim()).filter(Boolean);
  // Otherwise split by sentences.
  return raw
    .split(/[.;]\s+|\n+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function hasExplicitBullets(rawText) {
  const lines = String(rawText ?? "").split(/\r?\n/).slice(1);
  return lines.some((l) => /^\s*[-*•]\s+/.test(l));
}

function basicEnhanceBullet(s) {
  let out = String(s ?? "").trim();
  if (!out) return "";
  // Remove common conversational filler.
  out = out.replace(/\b(pls|please|kindly|thanks|thank you|basically|actually|maybe|i think)\b/gi, "");
  out = out.replace(/\s+/g, " ").trim();
  // Normalize leading dash markers if any.
  out = out.replace(/^[-*•]\s+/, "");

  const lower = out.toLowerCase();
  // Generic action-verb upgrades (works even without Gemini).
  // "Check/Verify/Confirm/Ensure ..." -> "Validate ...; log ...; handle mismatch"
  if (/^(check|checking|verify|verifying|confirm|confirming|ensure|ensuring)\b/i.test(out)) {
    const rest = out
      .replace(/^(check|checking|verify|verifying|confirm|confirming|ensure|ensuring)\b[:\-\s]*/i, "")
      .trim();
    const target = rest || "the expected behavior";
    return `Validate ${target}; log the result; if it fails, surface a clear error and remediation.`;
  }
  // "Add ..." -> make it engineering-oriented
  if (/^add\b/i.test(out)) {
    const rest = out.replace(/^add\b[:\-\s]*/i, "").trim();
    return rest
      ? `Implement ${rest} (include tests and edge-case handling).`
      : `Implement the requested change (include tests and edge-case handling).`;
  }
  // "Fix ..." -> include regression test
  if (/^fix\b/i.test(out)) {
    const rest = out.replace(/^fix\b[:\-\s]*/i, "").trim();
    return rest
      ? `Fix ${rest}; add a regression test and confirm expected behavior.`
      : `Fix the issue; add a regression test and confirm expected behavior.`;
  }
  // Common operational patterns -> turn into actionable engineering bullet.
  if (/\b504\b/.test(lower) || lower.includes("gateway timeout") || lower.includes("timeout") || lower.includes("not responding") || lower.includes("hang")) {
    // Keep original context (URL/domain) if present.
    const url = (out.match(/https?:\/\/\S+/i)?.[0] ?? "").replace(/[),.;:]+$/, "");
    const where = url ? ` for ${url}` : "";
    return `Handle ${url ? "504 gateway timeout" : "timeout"}${where} with retries (exponential backoff) and user-friendly error message.`;
  }
  if (/\b503\b/.test(lower) || lower.includes("service unavailable") || lower.includes("unavailable")) {
    const url = (out.match(/https?:\/\/\S+/i)?.[0] ?? "").replace(/[),.;:]+$/, "");
    const where = url ? ` for ${url}` : "";
    return `Handle service unavailability${where} by retrying safely and falling back gracefully.`;
  }
  if (lower.includes("error") || lower.includes("fail") || lower.includes("failed") || lower.includes("issue")) {
    return enhanceErrorLikeBullet(out);
  }
  // Capitalize first letter if it looks like a sentence.
  if (/^[a-z]/.test(out)) out = out[0].toUpperCase() + out.slice(1);
  return out;
}

function enhanceErrorLikeBullet(original) {
  const out = String(original ?? "").trim();
  const lower = out.toLowerCase();
  const url = (out.match(/https?:\/\/\S+/i)?.[0] ?? "").replace(/[),.;:]+$/, "");
  const where = url ? ` for ${url}` : "";
  // Keep it concise and engineering-oriented.
  if (lower.includes("not working") || lower.includes("not respond") || lower.includes("does not")) {
    return `Add error handling${where} for this failure mode (log details, retry where safe, and surface a clear message).`;
  }
  return `Handle this error/failure${where} (validate inputs, add retry/fallback where appropriate, and ensure proper logging).`;
}

function lightCleanBullet(s) {
  let out = String(s ?? "").trim();
  if (!out) return "";
  out = out.replace(/\b(pls|please|kindly|thanks|thank you)\b/gi, "");
  out = out.replace(/\s+/g, " ").trim();
  out = out.replace(/^[-*•]\s+/, "");
  if (/^[a-z]/.test(out)) out = out[0].toUpperCase() + out.slice(1);
  return out;
}

function enhanceBulletsLocally(bullets, { aggressive = true } = {}) {
  const input = (bullets ?? []).map((b) => String(b ?? ""));
  const mapped = input.map((b) => (aggressive ? basicEnhanceBullet(b) : lightCleanBullet(b)));
  const out = mapped.filter(Boolean);
  if (String(process.env.ENHANCE_DEBUG ?? "").trim() === "1") {
    const changed = input.some((b, i) => String(mapped[i] ?? "").trim() !== String(b ?? "").trim());
    console.log(
      `[ENHANCE] ran aggressive=${aggressive}. in=${input.length} out=${out.length} changed=${changed ? "yes" : "no"}`
    );
    console.log("[ENHANCE] before:", input);
    console.log("[ENHANCE] mapped:", mapped);
    console.log("[ENHANCE] after :", out);
  }
  return out;
}

function sanitizeTitle(s, { maxLen }) {
  let out = String(s ?? "")
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s\-&/().]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!out) return "";
  if (out.length > maxLen) out = out.slice(0, maxLen).trim();
  // Avoid ending with dangling punctuation
  out = out.replace(/[\-–—,:;(/]+$/g, "").trim();
  return out;
}

function titleFromText(text, { maxWords, maxLen }) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  const firstLine = raw.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  const firstSentence = firstLine.split(/[.!?]/)[0] ?? firstLine;
  const words = firstSentence
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, maxWords);
  return sanitizeTitle(words.join(" "), { maxLen });
}

async function proposeTitlesWithGemini({ apiKey, text, existingPlannings, existingFeatures }) {
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: String(process.env.GEMINI_MODEL ?? "gemini-2.5-flash").replace(/^models\//, ""),
    systemInstruction:
      "You are an assistant that names software planning milestones and features.\n" +
      "Return JSON only. No markdown.\n" +
      "Rules:\n" +
      "- planning_title: 3-8 words, milestone-ish.\n" +
      "- feature_title: 2-6 words, a concrete feature area.\n" +
      "- Prefer choosing from the provided existing lists when relevant.\n" +
      '- If nothing matches, create reasonable new titles based on the text.\n' +
      'JSON schema: {"planning_title":"...","feature_title":"..."}',
  });

  const prompt =
    "Text:\n" +
    text +
    "\n\nExisting planning titles:\n" +
    (existingPlannings?.length ? existingPlannings.join(" | ") : "(none)") +
    "\n\nExisting feature titles:\n" +
    (existingFeatures?.length ? existingFeatures.join(" | ") : "(none)") +
    "\n\nReturn JSON only.";

  const result = await model.generateContent(prompt);
  const out = result.response.text().trim();
  const fence = out.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1].trim() : out;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) throw new Error("Gemini: no JSON returned");
  const parsed = JSON.parse(body.slice(start, end + 1));
  return {
    planning: sanitizeTitle(parsed.planning_title ?? parsed.planning ?? "", { maxLen: 60 }),
    feature: sanitizeTitle(parsed.feature_title ?? parsed.feature ?? "", { maxLen: 50 }),
  };
}

function safeAckText(s) {
  const t = String(s ?? "").trim();
  return t.length ? t : "OK";
}

function slackErrorCode(err) {
  const e = err ?? {};
  const fromData = String(e?.data?.error ?? "").trim();
  if (fromData) return fromData;
  const fromErr = String(e?.error ?? "").trim();
  if (fromErr) return fromErr;
  const m = String(e?.message ?? "").match(/An API error occurred:\s*(\S+)/i);
  return m ? m[1].trim() : "";
}

async function postToUser(client, userId, text) {
  if (!userId) return;
  try {
    const dm = await client.conversations.open({ users: userId });
    const channel = dm?.channel?.id;
    if (!channel) return;
    await client.chat.postMessage({ channel, text });
  } catch {
    // As a last resort, do nothing.
  }
}

/** Ephemeral in-channel, or DM if the bot is not a member (not_in_channel). */
async function postEphemeralOrDm(client, { channel, user, text }) {
  try {
    await client.chat.postEphemeral({ channel, user, text });
  } catch (e) {
    if (slackErrorCode(e) === "not_in_channel") {
      await postToUser(client, user, text);
      return;
    }
    throw e;
  }
}

async function refineBulletsWithGemini(apiKey, { rawText, rawLines, planningTitle, featureTitle, bucket }) {
  const key = String(apiKey ?? "").trim();
  if (!key) return [];
  const modelName = String(process.env.GEMINI_MODEL ?? "gemini-2.5-flash").replace(/^models\//, "");
  let lines = (rawLines ?? []).map((l) => String(l).trim()).filter(Boolean);
  if (!lines.length) lines = inferBulletsFromFreeform(rawText);
  if (!lines.length) return [];

  try {
    console.log(`[GEMINI] refineBullets: model=${modelName} lines=${lines.length}`);
    const refined = await geminiRefineCoreLogicBullets(key, modelName, {
      bucket: bucket?.startsWith("bug") ? "bug" : "todo",
      planningTitle: planningTitle || "Untitled planning",
      featureTitle: featureTitle || "Untitled feature",
      siblingFeatureTitles: [],
      rawLines: lines,
      debugGemini: String(process.env.GEMINI_DEBUG ?? "").trim() === "1",
    });
    return refined.coreLogic ?? [];
  } catch (e) {
    console.log(`[GEMINI] refineBullets: failed: ${e?.message ?? String(e)}`);
    return [];
  }
}

function runCoreLogicAdd({ file, planning, feature, bucket, source, bullets, docId, credentials, token }) {
  return new Promise((resolve, reject) => {
    const args = [
      "core_logic_doc.mjs",
      "add",
      "--no-interactive",
      "-f",
      file,
      "--planning-title",
      planning,
      "--feature-title",
      feature,
      "--bucket",
      bucket,
      "--source",
      source,
      ...bullets.flatMap((b) => ["--bullet", b]),
    ];
    if (docId && credentials) {
      args.push("--doc-id", docId, "--credentials", credentials);
      if (token) args.push("--token", token);
    }

    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolve({ out, err });
      const msg = err || out || `core_logic_doc.mjs exited with code ${code}`;
      reject(new Error(msg));
    });
  });
}

function runCoreLogicInitIfMissing({ file, planningTitle }) {
  return new Promise((resolve, reject) => {
    if (fs.existsSync(file)) return resolve();
    const project = String(process.env.CORE_LOGIC_PROJECT ?? "Core Logic").trim() || "Core Logic";
    const args = [
      "core_logic_doc.mjs",
      "init",
      "--force",
      "-f",
      file,
      "--project",
      project,
      "--planning",
      planningTitle,
      "--planning-desc",
      "_Auto-created by Slack bot._",
      "--no-feature",
    ];
    const child = spawn(process.execPath, args, { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolve();
      reject(new Error(err || `core_logic_doc.mjs init failed with code ${code}`));
    });
  });
}

async function main() {
  const signingSecret = mustGetEnv("SLACK_SIGNING_SECRET");
  const token = mustGetEnv("SLACK_BOT_TOKEN");
  assertLooksLikeSlackToken("bot", token);
  const port = Number(process.env.PORT ?? "3000") || 3000;

  const file = String(process.env.CORE_LOGIC_FILE ?? "Core_Logic.md").trim() || "Core_Logic.md";
  const docId = String(process.env.GDOC_ID ?? "").trim();
  const credentials = String(process.env.GDOC_CREDENTIALS ?? "").trim();
  const tokenPath = String(process.env.GDOC_TOKEN ?? "").trim();
  const dbPool = createDbPool();
  await initSchema(dbPool);

  const app = new App({
    token,
    signingSecret,
    socketMode: false,
  });

  // Simple health check for ngrok/browser.
  // Bolt's default receiver handles /slack/events; GET / can look "dead" otherwise.
  const receiverApp = app?.receiver?.app;
  if (receiverApp?.get) {
    receiverApp.get("/", (_req, res) => res.status(200).send("OK"));
    receiverApp.get("/health", (_req, res) => res.status(200).json({ ok: true }));
  }

  // /req "Planning | Feature | todo/bug | source" newline bullets...
  app.command("/req", async ({ command, ack, client, body }) => {
    await ack();
    try {
      const parsed = parseReqText(command.text);
      let planning = parsed.planning || "";
      let feature = parsed.feature || "";
      let bucket = String(parsed.bucket ?? "").trim().toLowerCase();
      let source = String(parsed.source ?? "call").trim().toLowerCase();
      let bullets = parsed.bullets ?? [];

      const absFile = path.resolve(file);
      const rawText = String(command.text ?? "").trim();
      const geminiKey = String(process.env.GEMINI_API_KEY ?? "").trim();
      const skipGeminiBullets = String(process.env.GEMINI_REFINE_BULLETS_ALWAYS ?? "").trim() === "0";
      const useGeminiBullets = Boolean(geminiKey) && !skipGeminiBullets;
      const forceGeminiTitles = String(process.env.GEMINI_PROPOSE_TITLES_ALWAYS ?? "").trim() === "1";
      const explicitBullets = hasExplicitBullets(rawText);

      let planningDbOptions = null;
      let featureDbPairValues = null;

      const needle = [rawText, ...bullets].join("\n");

      // DB first: reuse existing planning/features when text matches; ambiguous → dropdowns in the modal.
      if (!planning || !feature) {
        const dbRes = await resolvePlanningFeatureFromDb(dbPool, planning, feature, needle);
        planning = dbRes.planning;
        feature = dbRes.feature;
        planningDbOptions = dbRes.planningDbOptions;
        featureDbPairValues = dbRes.featureDbOptions?.map((o) => o.value) ?? null;
      }

      const deferPlanningToDbPick = Boolean(planningDbOptions?.length && !planning);

      // If DB (and explicit header) did not fully resolve, DO NOT infer from Core_Logic.md.
      // Fall back to Gemini (if enabled) and then a heuristic title-from-text.
      if (!planning || !feature) {
        if ((!planning && !deferPlanningToDbPick) || !feature) {
          if (geminiKey && forceGeminiTitles) {
            try {
              console.log(`[GEMINI] proposeTitles: enabled. explicitBullets=${explicitBullets}`);
              const proposed = await proposeTitlesWithGemini({
                apiKey: geminiKey,
                text: rawText,
                existingPlannings: [],
                existingFeatures: [],
              });
              if (!deferPlanningToDbPick) planning = planning || proposed.planning;
              feature = feature || proposed.feature;
            } catch {
              console.log(`[GEMINI] proposeTitles: failed (falling back).`);
            }
          }
        }

        if (!deferPlanningToDbPick && !planning) {
          planning = titleFromText(rawText, { maxWords: 7, maxLen: 60 }) || "Untitled planning";
        }
        if (!feature) feature = titleFromText(rawText, { maxWords: 4, maxLen: 50 }) || "Untitled feature";
      }

      if (!bucket) bucket = inferBucketFromText(rawText);
      source = normalizeSource(source || "call");
      // Refine with Gemini when API key is set (set GEMINI_REFINE_BULLETS_ALWAYS=0 to skip).
      let geminiRefined = false;
      if (useGeminiBullets) {
        console.log(
          `[GEMINI] refineBullets: running. explicitBullets=${explicitBullets} bulletsBefore=${bullets.length}`
        );
        const geminiBullets = await refineBulletsWithGemini(geminiKey, {
          rawText,
          rawLines: bullets.length ? bullets : inferBulletsFromFreeform(rawText),
          planningTitle: planning,
          featureTitle: feature,
          bucket,
        });
        console.log(
          `[GEMINI] refineBullets: got ${geminiBullets.length} bullets. ` +
            `before=${bullets.length} ${geminiBullets[0] ? `first="${geminiBullets[0].slice(0, 80)}"` : ""}`
        );
        if (geminiBullets.length) {
          bullets = geminiBullets;
          geminiRefined = true;
        }
      } else if (geminiKey) {
        console.log("[GEMINI] refineBullets: skipped (GEMINI_REFINE_BULLETS_ALWAYS=0).");
      }
      // Heuristic fallback if bullets still empty.
      if (!bullets.length) bullets = inferBulletsFromFreeform(rawText);
      // After Gemini: light cleanup only. Without Gemini: template-based local enhance.
      bullets = enhanceBulletsLocally(bullets, { aggressive: !geminiRefined });

      if (!["todo", "bug", "todos", "bugs"].includes(bucket)) {
        bucket = "todo";
      }
      const planningOk = Boolean(planning) || Boolean(planningDbOptions?.length);
      if (!planningOk || !feature) {
        await postEphemeralOrDm(client, {
          channel: command.channel_id,
          user: command.user_id,
          text: "I could not infer planning/feature. Please add at least a short requirement sentence.",
        });
        return;
      }
      if (!bullets.length) {
        await postEphemeralOrDm(client, {
          channel: command.channel_id,
          user: command.user_id,
          text: "I could not extract technical logic bullets. Please add more details and retry `/req`.",
        });
        return;
      }

      const privateMetadata = JSON.stringify({
        absFile,
        planningDbOptions: planningDbOptions ?? null,
        featureDbPairValues: featureDbPairValues ?? null,
        bucket: bucket.startsWith("bug") ? "bug" : "todo",
        source,
        channelId: command.channel_id,
        userId: command.user_id,
      });

      const modalView = buildReqApproveModalView({
        privateMetadata,
        planning,
        feature,
        bucket,
        source,
        bullets,
        planningDbOptions,
        featureDbPairValues,
      });

      await client.views.open({
        trigger_id: body.trigger_id,
        view: modalView,
      });
    } catch (e) {
      await postEphemeralOrDm(client, {
        channel: command.channel_id,
        user: command.user_id,
        text: `Failed: ${e?.message ?? String(e)}`,
      });
    }
  });

  app.action("planning_db_pick", async ({ ack, body, client }) => {
    await ack();
    try {
      const view = body?.view;
      if (!view?.id) return;

      const md = JSON.parse(String(view.private_metadata ?? "{}"));
      const { feature, type, source, bullets } = readModalStateFromView(view);
      const planningPicked = String(body?.actions?.[0]?.selected_option?.value ?? "").trim();
      const planning = planningPicked;

      const allPairs = Array.isArray(md.featureDbPairValues) ? md.featureDbPairValues : null;
      const filteredPairs = allPairs
        ? allPairs.filter((v) => String(v).startsWith(`${planning}|||`)).slice(0, 25)
        : null;

      const nextFeature =
        filteredPairs?.length && filteredPairs.some((v) => String(v).endsWith(`|||${feature}`))
          ? feature
          : filteredPairs?.[0]
            ? String(filteredPairs[0]).split("|||")[1]
            : feature;

      const nextView = buildReqApproveModalView({
        privateMetadata: JSON.stringify(md),
        planning,
        feature: nextFeature,
        bucket: type,
        source,
        bullets,
        planningDbOptions: md.planningDbOptions ?? null,
        featureDbPairValues: filteredPairs ?? allPairs,
      });

      await client.views.update({
        view_id: view.id,
        hash: view.hash,
        view: nextView,
      });
    } catch (e) {
      console.error(`planning_db_pick failed: ${e?.message ?? String(e)}`);
    }
  });

  app.action("feature_db_pick", async ({ ack, body, client }) => {
    await ack();
    try {
      const view = body?.view;
      if (!view?.id) return;

      const md = JSON.parse(String(view.private_metadata ?? "{}"));
      const { type, source, bullets } = readModalStateFromView(view);
      const picked = String(body?.actions?.[0]?.selected_option?.value ?? "").trim();
      if (!picked.includes("|||")) return;

      const [planning, feature] = picked.split("|||");

      const allPairs = Array.isArray(md.featureDbPairValues) ? md.featureDbPairValues : null;
      const filteredPairs = allPairs
        ? allPairs.filter((v) => String(v).startsWith(`${planning}|||`)).slice(0, 25)
        : null;

      const nextView = buildReqApproveModalView({
        privateMetadata: JSON.stringify(md),
        planning,
        feature,
        bucket: type,
        source,
        bullets,
        planningDbOptions: md.planningDbOptions ?? null,
        featureDbPairValues: filteredPairs ?? allPairs,
      });

      await client.views.update({
        view_id: view.id,
        hash: view.hash,
        view: nextView,
      });
    } catch (e) {
      console.error(`feature_db_pick failed: ${e?.message ?? String(e)}`);
    }
  });

  app.view("req_approve_view", async ({ ack, body, view, client }) => {
    let md = {};
    let requirementId = null;
    try {
      const { planning, feature, type, source, bullets } = readModalStateFromView(view);

      if (!planning || !feature || !bullets.length) {
        const errors = {};
        if (!planning) errors.planning_block = "Planning is required";
        if (!feature) errors.feature_block = "Feature is required";
        if (!bullets.length) errors.bullets_block = "Add at least one bullet";
        await ack({
          response_action: "errors",
          errors,
        });
        return;
      }
      await ack();

      md = JSON.parse(String(view.private_metadata ?? "{}"));
      await runCoreLogicInitIfMissing({ file: md.absFile, planningTitle: planning });
      let coreLogicErr = null;
      try {
        await runCoreLogicAdd({
          file: md.absFile,
          planning,
          feature,
          bucket: type,
          source,
          bullets,
          docId,
          credentials,
          token: tokenPath,
        });
      } catch (e) {
        coreLogicErr = e;
        console.error(`Core logic update failed (continuing to DB): ${e?.message ?? String(e)}`);
      }

      requirementId = await saveRequirement(dbPool, {
        planningTitle: planning,
        planningDescription: null,
        featureTitle: feature,
        logicSummary: bullets.slice(0, 2).join(" | "),
        type,
        source,
        coreLogic: bullets.map((b) => `- ${b}`).join("\n"),
      });

      const docConfigured = Boolean(docId && credentials);
      let docNote = "";
      if (!docConfigured) {
        docNote =
          " Google Doc was not touched (set `GDOC_ID` + `GDOC_CREDENTIALS` in `.env`, restart the app, reinstall OAuth if needed).";
      } else if (coreLogicErr) {
        const hint = String(coreLogicErr?.message ?? coreLogicErr ?? "").trim().slice(0, 350);
        docNote = ` Google Doc did not update: ${hint || "see server log for core_logic_doc.mjs stderr."}`;
      } else {
        docNote = " + Google Doc";
      }

      const successText =
        `Approved and updated \`${md.absFile}\`${docNote}` + `${requirementId ? ` + DB id: \`${requirementId}\`` : ""}.`;
      await postEphemeralOrDm(client, {
        channel: md.channelId ?? body.user.id,
        user: md.userId ?? body.user.id,
        text: successText,
      });
    } catch (e) {
      // If bot isn't in the channel, ephemeral fails with not_in_channel.
      // Fallback to DM the user so the approval flow still feels responsive.
      if (slackErrorCode(e) === "not_in_channel") {
        await postToUser(
          client,
          md?.userId ?? body.user.id,
          `Approved and updated \`${md?.absFile ?? ""}\`${
            docId && credentials ? " + Google Doc" : ""
          }${requirementId ? ` + DB id: \`${requirementId}\`` : ""}.`
        );
        return;
      }
      console.error(`Failed after approval: ${e?.message ?? String(e)}`);
    }
  });

  await app.start(port);
  // eslint-disable-next-line no-console
  console.log(`Slack app running on port ${port}`);
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e);
  process.exit(1);
});

