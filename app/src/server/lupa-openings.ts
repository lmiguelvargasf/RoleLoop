import { randomUUID } from "node:crypto";
import { load, type CheerioAPI } from "cheerio";
import { z } from "zod";
import {
  extractRequirementDetails, plainText, publishedSalary, remoteScope,
  REQUIREMENT_EXTRACTION_VERSION, safeFetchText, SALARY_EXTRACTION_VERSION,
} from "../domain/connectors.js";
import { OpportunitySchema, type Opportunity } from "../shared/types.js";

const origin = "https://roles.lupahire.com";
const boardUrl = origin + "/";
const detailPath = /^\/positions\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\/?$/i;
const poolTitle = /\b(?:talent (?:network|pool|pipeline)|future opportunities|general application|(?:the )?lupa network|pool$)\b/i;
const position = z.object({
  id: z.string(), status: z.string(), position_type: z.string().nullish(),
  job_description: z.string().nullish(), location: z.string().nullish(),
  budget_amount_min: z.number().nullish(), budget_amount_max: z.number().nullish(),
  budget_frequency: z.string().nullish(), budget_currency: z.string().nullish(),
});
type Position = z.infer<typeof position>;
type Card = { id: string; url: string; title: string; location: string; pay: string; position?: Position; body?: string };

// The public page sends full position descriptions as byte-length-prefixed text
// and links its visible cards to those records. Read only those two frame types.
// Unknown formats fall back to the ordinary role detail pages.
function publishedPositions($: CheerioAPI) {
  const rows = new Map<string, Position>();
  const texts = new Map<string, string>();
  const chunks: string[] = [];
  for (const script of $("script").toArray()) {
    const call = /^self\.__next_f\.push\((\[.*\])\);?$/s.exec($(script).text().trim());
    if (!call) continue;
    try {
      const [type, data] = JSON.parse(call[1]);
      if (type === 1 && typeof data === "string") chunks.push(data);
    } catch { /* New script formats do not invalidate the visible cards. */ }
  }
  const bytes = Buffer.from(chunks.join(""));
  let pos = 0;
  while (pos < bytes.length) {
    if (bytes[pos] === 10 || bytes[pos] === 13) { pos++; continue; }
    const colon = bytes.indexOf(58, pos);
    if (colon < 0) break;
    const id = bytes.toString("ascii", pos, colon);
    if (!/^[\da-f]*$/i.test(id)) break;
    if (bytes[colon + 1] === 84) { // T<hex UTF-8 byte length>,<plain text>
      const comma = bytes.indexOf(44, colon + 2);
      if (comma < 0) break;
      const length = bytes.toString("ascii", colon + 2, comma);
      if (!/^[\da-f]{1,8}$/i.test(length)) break;
      pos = comma + 1 + parseInt(length, 16);
      if (pos > bytes.length) break;
      texts.set(id, bytes.toString("utf8", comma + 1, pos));
    } else {
      const newline = bytes.indexOf(10, colon + 1);
      const end = newline < 0 ? bytes.length : newline;
      const model = bytes.toString("utf8", colon + 1, end);
      pos = end + 1;
      if (!model.startsWith("[") || !model.includes('"positions":[')) continue;
      try {
        JSON.parse(model, (key, value) => {
          if (key === "positions" && Array.isArray(value)) {
            for (const raw of value) {
              const parsed = position.safeParse(raw);
              if (parsed.success) rows.set(parsed.data.id.toLowerCase(), parsed.data);
            }
          }
          return value;
        });
      } catch { /* Incomplete metadata uses the detail page instead. */ }
    }
  }
  return { rows, texts };
}

async function readIndex() {
  let page: string | undefined = boardUrl;
  const visited = new Set<string>();
  const cards = new Map<string, Card>();
  while (page) {
    if (visited.size >= 20 || visited.has(page))
      throw new Error("Lupa’s job index could not be read through its last page.");
    visited.add(page);
    const response = await safeFetchText(page, 0, origin);
    const $ = load(response.text);
    const { rows, texts } = publishedPositions($);
    const grid = $('[data-testid="position-grid"], #job-listings');
    const entries = grid.find('a[href*="/positions/"]').add('a[data-testid="position-card"]');
    if (!entries.length && !/\bno (?:open |matching )?(?:jobs|positions|openings)\b/i.test(grid.text()))
      throw new Error("Lupa’s job index did not contain a readable list of openings.");
    for (const entry of entries.toArray()) {
      const card = $(entry);
      const href = card.attr("href") ?? "";
      const url = URL.canParse(href, page) ? new URL(href, page) : undefined;
      const id = url?.origin === origin ? detailPath.exec(url.pathname)?.[1].toLowerCase() : undefined;
      if (!id || url?.username || url?.password)
        throw new Error("Lupa’s job index contained an unrecognized role link.");
      const title = card.find("h2,h3").first().text().trim();
      if (!title) throw new Error("Lupa’s job index contained an untitled position.");
      const meta = rows.get(id);
      if (meta && (meta.status !== "open" || meta.position_type === "inbound")) continue;
      if (poolTitle.test(title)) continue;
      const full = meta?.job_description;
      const body = full?.startsWith("$") ? texts.get(full.slice(1)) : full ?? undefined;
      const pay = card.find("span").filter((_, span) => /\d/.test($(span).text()) && /[$€£]|\b(?:USD|CAD|EUR|GBP)\b/.test($(span).text())).last().text();
      cards.set(id, {
        id, title, url: boardUrl + "positions/" + id, position: meta,
        body,
        location: meta?.location || card.find("svg.lucide-globe").parent().text().trim() || "Unknown",
        pay,
      });
    }
    if (cards.size > 500) throw new Error("Lupa’s job index exceeds the supported listing limit.");
    const next = $('a[rel="next"]').first().attr("href") ||
      $("a[href]").filter((_, a) => /^(?:next(?: page)?|load more|show more)$/i.test($(a).text().trim())).first().attr("href");
    if (!next && $("button:not([disabled])").toArray().some((button) => /^(?:next(?: page)?|load more|show more)$/i.test($(button).text().trim())))
      throw new Error("Lupa’s next index page could not be read.");
    if (!next) break;
    const target: URL = new URL(next, page);
    if (target.origin !== origin || target.pathname !== "/" || target.username || target.password ||
        [...target.searchParams.keys()].some((key) => key !== "page") || !/^\d+$/.test(target.searchParams.get("page") ?? ""))
      throw new Error("Lupa supplied an unsupported index page.");
    page = target.href;
  }
  return [...cards.values()];
}

async function readOpening(card: Card): Promise<Opportunity | undefined> {
  let body = card.body;
  if (!body?.trim()) {
    const page = await safeFetchText(card.url, 0, origin).catch((error) => {
      if (error instanceof Error && /^Website returned HTTP (404|410)\.$/.test(error.message)) return;
      throw error;
    });
    if (!page) return;
    const $ = load(page.text);
    const doc = $(".document-viewer").first();
    if (new URL(page.url).pathname.replace(/\/$/, "") !== new URL(card.url).pathname ||
        !doc.length || !$("h1").text().trim() || !$('[data-testid="apply-button"]').length)
      throw new Error("The individual opening is unavailable.");
    body = plainText(doc.html() ?? "", true);
  }
  const full = body.split(/^\s*(?:#{1,6}\s*)?(?:application|how to apply|apply now|application form|other open positions)\s*:?\s*$/im, 1)[0].trim();
  if (!full) throw new Error("The role description is unavailable.");
  const description = full.slice(0, 50000);
  const meta = card.position;
  const pay = publishedSalary("", "Compensation: " + card.pay);
  const periods: Record<string, Opportunity["salaryPeriod"]> = { annual: "year", monthly: "month", hourly: "hour" };
  const now = new Date().toISOString();
  return OpportunitySchema.parse({
    id: randomUUID(), kind: "job", company: "Lupa Hire", title: card.title, description,
    descriptionTruncated: description.length < full.length, location: card.location,
    remoteScope: remoteScope(card.location + "\n" + description), url: card.url,
    source: "Lupa Hire", sourceKey: "lupa-hire:" + card.id,
    agency: { id: "lupa-hire", name: "Lupa Hire", exclusive: true },
    ...extractRequirementDetails(description), requirementsVersion: REQUIREMENT_EXTRACTION_VERSION,
    salaryMin: meta?.budget_amount_min ?? pay?.salaryMin ?? null,
    salaryMax: meta?.budget_amount_max ?? pay?.salaryMax ?? null,
    salaryCurrency: meta?.budget_currency || pay?.salaryCurrency || "Unknown",
    salaryPeriod: periods[meta?.budget_frequency ?? ""] ?? pay?.salaryPeriod ?? "unknown",
    salaryVersion: SALARY_EXTRACTION_VERSION,
    publishedAt: null, firstSeenAt: now, updatedAt: now,
  });
}

export async function fetchLupaOpenings() {
  const cards = await readIndex();
  const jobs: Opportunity[] = [];
  const unreadUrls: string[] = [];
  // Most cards contain the complete published record. Bound the fallback
  // reads when the publisher supplies only an individual detail page.
  for (let offset = 0; offset < cards.length; offset += 4) {
    const batch = cards.slice(offset, offset + 4);
    const results = await Promise.allSettled(batch.map(readOpening));
    results.forEach((result, i) => {
      if (result.status === "rejected") unreadUrls.push(batch[i].url);
      else if (result.value) jobs.push(result.value);
    });
  }
  return unreadUrls.length ? {
    jobs, unreadUrls,
    warning: "Could not read " + unreadUrls.length + " individual Lupa opening(s).",
  } : { jobs };
}
