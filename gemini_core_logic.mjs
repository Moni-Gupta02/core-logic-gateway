import { GoogleGenerativeAI } from "@google/generative-ai";

/** Nexus blueprint — logic extraction. Output must be JSON only. */
export const GEMINI_CORE_LOGIC_SYSTEM = `Act as a Senior Technical Architect.
Analyze the provided requirement text.
Remove all conversational fluff and manager speak.
Transform requirements into concrete technical implementation bullets (APIs, data model, validation rules, UX copy, monitoring, tests).
Do NOT copy input lines verbatim — rephrase and expand with engineering detail while staying faithful to the intent.
Output ONLY valid JSON (no markdown fences).`;

export function extractJsonObjectFromModelText(text) {
  const trimmed = String(text ?? "").trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1].trim() : trimmed;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) throw new Error("No JSON object in model response");
  return JSON.parse(body.slice(start, end + 1));
}

export function normalizeCoreLogicList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s).trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(/\r?\n/)
      .map((l) => l.replace(/^[-*]\s*/, "").trim())
      .filter(Boolean);
  }
  return [];
}

export async function listGeminiModels(apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, { method: "GET" });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json?.error?.message ?? `HTTP ${res.status}`;
    throw new Error(`ListModels failed: ${msg}`);
  }
  const models = json.models ?? [];
  return models
    .map((m) => ({
      name: m.name,
      displayName: m.displayName,
      supportedGenerationMethods: m.supportedGenerationMethods ?? [],
    }))
    .filter((m) => m.name);
}

/**
 * @param {string} apiKey
 * @param {string} modelId
 * @param {{ bucket?: string, planningTitle?: string, featureTitle?: string, siblingFeatureTitles?: string[], rawLines?: string[], debugGemini?: boolean }} ctx
 */
export async function geminiRefineCoreLogicBullets(apiKey, modelId, ctx) {
  const genAI = new GoogleGenerativeAI(apiKey);
  const seen = new Set();
  const norm = (s) => String(s ?? "").trim().replace(/^models\//, "");
  const candidates = [
    norm(modelId),
    "gemini-pro-latest",
    "gemini-2.5-pro",
    "gemini-2.5-flash",
    "gemini-flash-latest",
    "gemini-1.5-pro-latest",
    "gemini-1.5-pro-002",
    "gemini-1.5-pro",
  ]
    .map((s) => String(s ?? "").trim())
    .filter(Boolean)
    .filter((s) => (seen.has(s) ? false : (seen.add(s), true)));
  if (ctx?.debugGemini) {
    console.log(`Gemini model candidates: ${candidates.join(", ")}`);
  }

  const categoryHint = ctx.bucket === "bugs" || ctx.bucket === "bug" ? "Bug" : "Todo";
  const featureList = (ctx.siblingFeatureTitles ?? []).join(", ") || ctx.featureTitle;
  const rawLines = (ctx.rawLines ?? []).map((l) => String(l).trim()).filter(Boolean);
  const userPrompt = `Hierarchy context:
- Planning (Level 1): ${ctx.planningTitle}
- Feature (Level 2): ${ctx.featureTitle}
- User chose type (Level 3): ${categoryHint}

Features under this Planning (for Feature_ID): ${featureList}

Raw input lines (may be messy — extract and refine into technical bullets):
${rawLines.map((l, i) => `${i + 1}. ${l}`).join("\n")}

Set "Category" to "${categoryHint}" exactly (same as user's choice).
Each Core_Logic item must be a distinct technical bullet derived from the input (not a copy-paste).
Respond with JSON only: {"Category":"${categoryHint}","Core_Logic":["..."],"Feature_ID":"..."}`;

  function isGeminiModelNotFound(err) {
    const msg = String(err?.message ?? err);
    return msg.includes("is not found") || msg.includes("ListModels");
  }

  function isGeminiHighDemand503(err) {
    const msg = String(err?.message ?? err);
    return msg.includes("[503") || msg.includes("high demand") || msg.includes("Service Unavailable");
  }

  async function sleep(ms) {
    await new Promise((r) => setTimeout(r, ms));
  }

  async function tryModel(mid) {
    if (ctx?.debugGemini) console.log(`Gemini trying model: ${mid}`);
    const model = genAI.getGenerativeModel({
      model: mid,
      systemInstruction: GEMINI_CORE_LOGIC_SYSTEM,
    });
    const result = await model.generateContent(userPrompt);
    const text = result.response.text();
    return extractJsonObjectFromModelText(text);
  }

  let lastErr = null;
  let parsed = null;
  for (let ci = 0; ci < candidates.length; ci++) {
    const mid = candidates[ci];
    try {
      parsed = await tryModel(mid);
      break;
    } catch (e) {
      lastErr = e;
      const msg = String(e?.message ?? e);
      if (ctx?.debugGemini) console.log(`Gemini model failed (${mid}): ${msg}`);
      if (isGeminiModelNotFound(e)) continue;
      if (isGeminiHighDemand503(e)) {
        const backoffMs = 800 * (ci + 1);
        if (ctx?.debugGemini) console.log(`Gemini: high demand on ${mid}, backoff ${backoffMs}ms...`);
        await sleep(backoffMs);
        continue;
      }
      throw e;
    }
  }

  if (!parsed && lastErr) {
    if (isGeminiModelNotFound(lastErr)) {
      if (ctx?.debugGemini) console.log("Gemini: discovering models via ListModels...");
      const models = await listGeminiModels(apiKey);
      const usable = models
        .filter((m) => m.supportedGenerationMethods.includes("generateContent"))
        .map((m) => m.name.replace(/^models\//, ""));

      const preferredOrder = [
        ...usable.filter((n) => n.includes("gemini-1.5-pro")),
        ...usable.filter((n) => n.includes("gemini-1.5-flash")),
        ...usable.filter((n) => n.includes("gemini-2.5-pro")),
        ...usable.filter((n) => n.includes("gemini-2") && n.includes("flash")),
        ...usable,
      ].filter((n, i, a) => a.indexOf(n) === i);

      if (!preferredOrder.length) throw lastErr;

      for (let mi = 0; mi < Math.min(preferredOrder.length, 5); mi++) {
        const picked = preferredOrder[mi];
        if (ctx?.debugGemini) console.log(`Gemini: picked model from ListModels: ${picked}`);
        try {
          parsed = await tryModel(picked);
          break;
        } catch (e) {
          lastErr = e;
          if (isGeminiHighDemand503(e)) {
            const backoffMs = 800 * (mi + 1);
            if (ctx?.debugGemini)
              console.log(`Gemini: high demand, backing off ${backoffMs}ms then trying next...`);
            await sleep(backoffMs);
            continue;
          }
          throw e;
        }
      }
    }
  }

  if (!parsed) throw lastErr ?? new Error("Gemini call failed");

  const core = normalizeCoreLogicList(parsed.Core_Logic ?? parsed.core_logic);
  if (!core.length) throw new Error("Gemini returned empty Core_Logic");
  const cat = String(parsed.Category ?? parsed.category ?? categoryHint).trim();
  const fid = String(parsed.Feature_ID ?? parsed.feature_id ?? ctx.featureTitle).trim();
  return { category: cat, coreLogic: core, featureId: fid };
}
