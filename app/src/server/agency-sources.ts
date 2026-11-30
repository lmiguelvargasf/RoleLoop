import { z } from "zod";
import { discover, safeFetchText } from "../domain/connectors.js";
import { countryLabelInProse } from "../domain/geography.js";
import { agencyBoards, type AgencyBoard } from "../shared/recruiting-agencies.js";
import type { Opportunity, Preferences } from "../shared/types.js";
import { fetchLupaOpenings } from "./lupa-openings.js";
import { fetchAwanaOpenings } from "./awana-openings.js";

export interface AgencyOpeningResult {
  agencyId: string;
  label: string;
  jobs: Opportunity[];
  error?: string;
  warning?: string;
  unreadUrls?: string[];
}

// Silver publishes named clients and clean role titles alongside the same
// requisitions on Ashby. Match on its application link, never on job title.
const silverJobs = z.object({
  jobs: z.array(z.object({
    company: z.string().nullable(),
    role: z.string(),
    silverDev: z.boolean(),
    applyUrl: z.string(),
  })),
});

function requisitionId(link: string, board: AgencyBoard): string | undefined {
  if (!URL.canParse(link)) return;
  const url = new URL(link);
  const host = board.provider === "ashby" ? "jobs.ashbyhq.com" : "jobs.lever.co";
  if (url.protocol !== "https:" || url.host !== host || url.username || url.password) return;
  const path = /^\/([^/]+)\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(?:\/(?:apply|application))?\/?$/i.exec(url.pathname);
  if (path && path[1].toLowerCase() === board.board.toLowerCase()) return path[2].toLowerCase();
}

async function silverClients(board: AgencyBoard) {
  const { text } = await safeFetchText("https://silver.dev/api/v1/jobs");
  const { jobs } = silverJobs.parse(JSON.parse(text));
  const clients = new Map<string, (typeof jobs)[number]>();
  for (const job of jobs) {
    const id = requisitionId(job.applyUrl, board);
    if (id) clients.set(id, job);
  }
  return clients;
}

const talentCall = /\b(?:future opportunities|future openings|general application|general interest|expression of interest|talent (?:pool|network|community|pipeline)|join (?:our|the) (?:network|talent pool)|open application)\b/i;
// This Silver posting solicits candidates for existing and prospective clients,
// without a specific vacancy. Its title does not use a standard pool label.
const silverRelocationPool = "358d6295-e81b-4dea-9d4c-b695aabe1459";

// Only explicit statements about the client behind this opening qualify.
// General claims about an agency's customers or a team's working hours do not.
function clientCountryFromPosting(description: string): string | undefined {
  const text = description.replace(/\b(?:U\.S\.(?:A\.)?|U\.K\.)/g, (name, offset) => {
    const next = description.slice(offset + name.length);
    const sentenceEnd = /^\s+[A-Z][a-z]/.test(next);
    return name.replaceAll(".", "") + (sentenceEnd ? "." : "");
  });
  const countries = new Set<string>();
  const phrases = [
    /\b(?:our|the) client(?:\s+is|,)\s+(?:a (?:company|startup|firm) )?(?:headquartered|based) in\s+([^\n.,;!?()]{1,70}?)(?=[.,;!?()\n]|$|\s+(?:with|and (?:is|has|hires))\b)/gi,
    /\b(?:our|the) client(?:\s+is|,)\s+(?:an?\s+)?([^\n.,;!?()]{1,55}?)[- ]based (?:company|startup|firm|business|organization)\b/gi,
    /\b(?:join|support|work (?:with|for))\s+one of our ([^\n.,;!?()]{1,55}?)(?:[- ]based)? clients\b/gi,
  ];
  for (const phrase of phrases) {
    for (const match of text.matchAll(phrase)) {
      const country = countryLabelInProse(match[1]);
      if (country) countries.add(country);
    }
  }
  if (countries.size === 1) return [...countries][0];
}

async function readBoard(board: AgencyBoard, preferences: Preferences) {
  if (board.provider === "lupa" || board.provider === "awana") {
    const result = board.provider === "lupa" ? await fetchLupaOpenings() : await fetchAwanaOpenings();
    for (const job of result.jobs) {
      const country = clientCountryFromPosting(job.description);
      if (country && job.agency && !job.agency.clientCountry) {
        job.agency.clientCountry = country;
        job.companyCountry = country;
        job.companyCountrySource = job.url;
      }
    }
    return result;
  }
  let warning: string | undefined;
  const clientDetails = board.id === "silver-dev" ? silverClients(board).catch(() => {
    warning = "Silver.dev client details are unavailable. Openings come from its published Ashby board.";
    return undefined;
  }) : undefined;
  const [listings, clients] = await Promise.all([
    discover({
      id: "",
      label: board.name,
      provider: board.provider,
      board: board.board,
      enabled: true,
    }, preferences),
    clientDetails,
  ]);
  const jobs: Opportunity[] = [];
  for (const listing of listings) {
    const id = requisitionId(listing.url, board);
    if (
      !id || !listing.description.trim() || !listing.title.trim() ||
      listing.title === "Untitled role" || talentCall.test(listing.title) ||
      (board.id === "silver-dev" && id === silverRelocationPool)
    ) continue;
    const silver = clients?.get(id);
    const clientName = silver && !silver.silverDev ? silver.company?.trim() : undefined;
    const clientCountry = silver?.silverDev ? undefined : clientCountryFromPosting(listing.description);
    jobs.push({
      ...listing,
      company: clientName || board.name,
      companyCountry: clientCountry ?? "Unknown",
      companyCountrySource: clientCountry ? listing.url : undefined,
      title: silver?.role.trim() || listing.title.trim(),
      source: board.name,
      agency: {
        id: board.id,
        name: board.name,
        exclusive: true,
        ...(clientName ? { clientName } : {}),
        ...(clientCountry ? { clientCountry } : {}),
      },
    });
  }
  return warning ? { jobs, warning } : { jobs };
}

export async function fetchAgencyOpenings(preferences: Preferences): Promise<AgencyOpeningResult[]> {
  return Promise.all(agencyBoards.map(async (board) => {
    const source = { agencyId: board.id, label: board.name };
    try {
      return { ...source, ...await readBoard(board, preferences) };
    } catch (error) {
      return {
        ...source,
        jobs: [],
        error: error instanceof Error ? error.message : "The agency board could not be read.",
      };
    }
  }));
}
