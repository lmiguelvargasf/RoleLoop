import type { Opportunity, Preferences } from "./types.js";
import { normalizeCountry } from "../domain/geography.js";

export type JobPriority = {
  priority: "high_priority" | "dream_job" | null;
  priorityReason: string | null;
  prioritySource: string | null;
};

const noPriority: JobPriority = {
  priority: null,
  priorityReason: null,
  prioritySource: null,
};

// Additional metros reflect above-national tech wages in May 2025 BLS OEWS.
// https://www.bls.gov/oes/tables.htm
const priorityMarkets = [
  ["San Francisco", "(?:San Francisco|SF)(?: Bay Area)?", "CA|California"],
  ["New York City", "New York(?: City)?|NYC", "NY|New York"],
  ["Austin", "Austin", "TX|Texas"],
  ["Miami", "Miami", "FL|Florida"],
  ["Seattle", "Seattle", "WA|Washington"],
  ["San Jose area", "San Jos[eé]|Silicon Valley|Sunnyvale|Santa Clara", "CA|California"],
  ["Boston area", "Boston|Cambridge(?=[ ,(]+(?:MA|Massachusetts)\\b)", "MA|Massachusetts"],
  ["Boulder", "Boulder", "CO|Colorado"],
  ["Los Angeles", "Los Angeles", "CA|California"],
  ["San Diego", "San Diego", "CA|California"],
].map(([market, cities, region]) => {
  const state = `(?:[\\s,]+(?:${region})\\b|\\s*\\((?:${region})\\))?`;
  const country = "(?:[\\s,]+(?:United States(?: of America)?|U\\.?S\\.?A?\\.?)\\b)?";
  const end = "(?=$|[.!?;\\n·•|]|[\\s,]+(?:and|but|with|where)\\b)";
  return { market, location: new RegExp(`^(?:${cities})${state}${country}${end}`, "i") };
});

// Official employer statements or filings, keyed by ATS board identity so
// existing records and unrelated employers with similar names are handled.
const verifiedHeadquarters = new Map([
  ["ashby:ashby", [
    "San Francisco",
    "https://www.sec.gov/Archives/edgar/data/1913750/000191375024000001/xslFormDX01/primary_doc.xml",
  ]],
  ["ashby:fal-ai", ["San Francisco", "https://fal.ai/about"]],
  ["ashby:savvy", ["New York City", "https://www.savvywealth.com/about"]],
  ["ashby:wagmo", ["New York City", "https://wagmo.io/careers"]],
  ["ashby:whippy", ["Los Angeles", "https://www.whippy.ai/about"]],
  ["greenhouse:mozilla", [
    "San Francisco",
    "https://stateof.mozilla.org/pdf/Mozilla%20Fdn%202024%20-%20AuditedFinancials.pdf",
  ]],
  ["lever:coderio", ["New York City", "https://www.coderio.com/contact/"]],
  ["lever:luxurypresence", [
    "Los Angeles",
    "https://www.luxurypresence.com/blogs/introducing-ai-lead-nurture/",
  ]],
]);

export function employerMarketPriority(opportunity: Opportunity): JobPriority {
  if (opportunity.kind !== "job") return noPriority;
  const board = opportunity.sourceKey.split(":", 2).join(":").toLowerCase();
  const verified = opportunity.agency ? undefined : verifiedHeadquarters.get(board);
  if (verified) {
    const [market, source] = verified;
    return {
      priority: "high_priority",
      priorityReason: `Employer headquarters in ${market}.`,
      prioritySource: source,
    };
  }

  const description = opportunity.description;
  if (!/\b(?:headquarter|hq\b|based in\b)/i.test(description))
    return noPriority;
  const company = (opportunity.agency ? opportunity.agency.clientName ?? "" : opportunity.company)
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const employer = (opportunity.agency
    ? ["our client", "the client", company]
    : ["our company", "the company", company]).filter(Boolean).join("|");
  // On a recruiter board, "we" and unqualified HQ labels can describe the agency.
  const subject = opportunity.agency
    ? `(?:${employer}) is`
    : `(?:we(?: are|['’]re)|(?:${employer}) is)`;
  const hqLabel = opportunity.agency ? "client " : "(?:company )?";
  const headquarters = new RegExp(
    "(?:^|[.!?]\\s+|\\n)\\s*(?:(?:#{1,6}|[-*•])\\s*)?" +
      `(?:${hqLabel}(?:headquarters|hq)\\s*:\\s*|${subject}\\s+` +
      "(?:(?:currently|now)\\s+)?(?:headquartered|based) in\\s+)",
    "gi",
  );
  for (const match of description.matchAll(headquarters)) {
    const place = description.slice(match.index + match[0].length);
    const known = priorityMarkets.find(({ location }) => location.test(place));
    if (known)
      return {
        priority: "high_priority",
        priorityReason: `The listing places the employer in ${known.market}.`,
        prioritySource: null,
      };
  }
  return noPriority;
}

// Pay that varies geographically needs confirmation for the applicant's location.
const locationDependentPay =
  /\b(?:pay|salary|compensation)\b[^.!?\n]{0,120}\b(?:based on|depend(?:s|ing) on|var(?:ies|y) by|adjusted for|differ(?:s|ing) by)\b[^.!?\n]{0,50}\b(?:location|geograph(?:y|ic(?:al)?))\b/i;
const usPay =
  /\b(?:pay|salary|compensation|range)\b[^!?\n]{0,70}\b(?:u\.?s\.?|united states)(?:\s*[- ]\s*(?:only|based))?\s+(?:employees|candidates|applicants|hires)\b|\b(?:u\.?s\.?|united states)\s*(?:only|[- ]based)\b[^.!?\n]{0,70}\b(?:pay|salary|compensation|range)\b/i;
const marketAdjustedPay =
  /\b(?:pay|salary|compensation|range)\b[^.!?\n]{0,240}\b(?:subject to (?:a )?(?:local )?market[ -]rate adjustments?|adjusted (?:for|to) (?:the )?local market)\b/i;

export function payLocationNeedsConfirmation(
  description: string,
  workingCountry: string,
): boolean {
  return locationDependentPay.test(description) || marketAdjustedPay.test(description) ||
    (usPay.test(description) && normalizeCountry(workingCountry) !== "united states");
}

export function exceptionalPublishedSalary(
  opportunity: Opportunity,
  preferences: Preferences,
): number | null {
  const { salaryCurrency, salaryPeriod, salaryMin, salaryMax } = opportunity;
  const threshold = Math.max(
    preferences.minimumSalary * 1.25,
    preferences.targetSalary ?? 0,
  );
  if (
    threshold <= 0 ||
    salaryCurrency.toUpperCase() !== "USD" ||
    (salaryPeriod !== "year" && salaryPeriod !== "month") ||
    salaryMin === null ||
    (salaryMax !== null && salaryMax < salaryMin) ||
    locationDependentPay.test(opportunity.description) ||
    usPay.test(opportunity.description)
  )
    return null;

  const annual = salaryMin * (salaryPeriod === "month" ? 12 : 1);
  return Number.isFinite(annual) && annual >= threshold ? annual : null;
}
