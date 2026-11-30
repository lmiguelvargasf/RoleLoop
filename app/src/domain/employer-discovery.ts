import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { load } from "cheerio";
import {
  companyBoardFromUrl,
  matchesTargetRole,
  normalizeSource,
  sourceIdentity,
  sourceKind,
} from "../shared/discovery.js";
import type { Opportunity, Source, Workspace } from "../shared/types.js";
import { discover, isPublicAddress, safeFetchText } from "./connectors.js";
import { employerBoardLeads } from "./employer-board-leads.js";
import { isLatam } from "./geography.js";
import { assessOpportunity, ASSESSMENT_RULES_VERSION } from "./rules.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const RESPONSE_LIMIT = 4 * 1024 * 1024;
const MAX_COMPANIES = 12;
const MAX_PUBLISHED_BOARDS = 6;
const MAX_BOARDS = 5;
const MCP_URL = "https://mcp.himalayas.app/mcp";

type Cache = {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
};
type Cached<T> =
  | { at: number; value: T }
  | { at: number; error: string; errorContext?: string };
type Employer = { name: string; slug: string; discoveredFrom: string };
type Board = NonNullable<ReturnType<typeof companyBoardFromUrl>>;
type Careers = { website: string | null; board: Board | null };
type PublishedEmployer = {
  name: string;
  discoveredFrom: string;
  careers: { website: string; board: Board };
  headquarters?: { country: string; source: string };
};
const CAREERS_CONTEXT =
  /careers?|\bjobs\b|\bjoin[-_\s]*(?:us|our[-_\s]*team)\b|\bopen(?:ings|[-_\s]*(?:roles|positions))\b|vacanc|apply|work[-_\s]*(?:with|for)[-_\s]*us/i;
export type EmployerDiscoveryResult = {
  boards: { source: Source; opportunities: Opportunity[] }[];
  companiesFound: number;
  boardsChecked: number;
  errors: string[];
};

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex").slice(0, 24);
const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : "Company research failed.").slice(
    0,
    240,
  );

async function cached<T>(
  cache: Cache,
  key: string,
  ttl: number,
  read: () => Promise<T>,
  errorContext = "",
): Promise<T> {
  const saved = await cache.get<Cached<T>>(key);
  const age = saved ? Date.now() - saved.at : Infinity;
  if (saved && age >= 0) {
    if (
      "error" in saved &&
      age < HOUR &&
      (saved.errorContext ?? "") === errorContext
    )
      throw new Error(saved.error);
    if ("value" in saved && age < ttl) return saved.value;
  }
  try {
    const value = await read();
    await cache.set(key, { at: Date.now(), value });
    return value;
  } catch (error) {
    await cache.set(key, {
      at: Date.now(),
      error: errorText(error),
      errorContext,
    });
    throw error;
  }
}

// Only fixed, public HTTPS API endpoints call this helper. Employer websites
// use safeFetchText, which validates and pins DNS, including every redirect.
async function apiText(
  url: string,
  body?: unknown,
  apiKey?: string,
): Promise<string> {
  const endpoint = new URL(url);
  const authenticated =
    apiKey &&
    !body &&
    endpoint.origin === "https://himalayas.app" &&
    !endpoint.username &&
    !endpoint.password &&
    (endpoint.pathname === "/jobs/api" ||
      endpoint.pathname.startsWith("/jobs/api/"));
  if (authenticated && /[^\x21-\x7e]/.test(apiKey))
    throw new Error(
      "Himalayas API key has an invalid format. Update the server configuration.",
    );
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: body ? "application/json, text/event-stream" : "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(authenticated ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok)
    throw new Error(`Employer directory returned HTTP ${response.status}.`);
  if (Number(response.headers.get("content-length")) > RESPONSE_LIMIT)
    throw new Error("Employer directory response was too large.");
  const reader = response.body?.getReader();
  if (!reader)
    throw new Error("Employer directory returned an empty response.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > RESPONSE_LIMIT)
        throw new Error("Employer directory response was too large.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

function httpsUrl(value: string): URL {
  if (value.length > 2000) throw new Error("Company website URL is too long.");
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    host === "localhost" ||
    (!host.includes(".") && !isIP(host)) ||
    /\.(localhost|local|internal|invalid|test|onion)$/.test(host) ||
    (isIP(host) && !isPublicAddress(host))
  )
    throw new Error("Company research requires a public HTTPS website.");
  return url;
}

/** Accept observed board URLs only, never a company-name-derived slug. */
export function employerBoardFromUrl(input: string): Board | null {
  try {
    return companyBoardFromUrl(httpsUrl(input));
  } catch {
    return null;
  }
}

async function directoryEmployers(
  role: string,
  country: string,
  cache: Cache,
  prioritizePay: boolean,
  apiKey?: string,
) {
  const sort = prioritizePay ? "salaryDesc" : "recent";
  const query = hash(JSON.stringify([role.toLowerCase(), country.toLowerCase(), sort]));
  const employers = new Map<string, Employer>();
  // Cache pages separately so a later failure preserves earlier leads and can
  // retry independently. Changes to the key invalidate failures only.
  const errorContext = apiKey ? hash(apiKey) : "";
  let error: string | undefined;
  try {
    for (let page = 1; page <= 2; page++) {
      const params = new URLSearchParams({ q: role, country, sort, page: String(page) });
      const found = await cached(cache, `employers:query:v3:${query}:${page}`, DAY, async () => {
        let data: unknown;
        try {
          data = JSON.parse(
            await apiText(
              `https://himalayas.app/jobs/api/search?${params}`,
              undefined,
              apiKey,
            ),
          );
        } catch (error) {
          if (error instanceof SyntaxError)
            throw new Error("Employer directory returned invalid JSON.");
          throw error;
        }
        if (
          !data ||
          typeof data !== "object" ||
          !("jobs" in data) ||
          !Array.isArray(data.jobs)
        )
          throw new Error("Employer directory returned an invalid jobs list.");
        // Cache public employer identity only.
        const matches: Employer[] = [];
        for (const job of data.jobs) {
          if (
            !job ||
            typeof job.companyName !== "string" ||
            !job.companyName.trim() ||
            job.companyName.length > 200 ||
            typeof job.companySlug !== "string" ||
            !/^[a-z0-9][a-z0-9-]{0,99}$/.test(job.companySlug) ||
            typeof job.title !== "string" ||
            !matchesTargetRole(job.title, [role], job.companyName) ||
            (typeof job.expiryDate === "number" &&
              job.expiryDate * 1000 <= Date.now())
          )
            continue;
          matches.push({
            name: job.companyName.trim(),
            slug: job.companySlug,
            discoveredFrom: `https://himalayas.app/companies/${job.companySlug}`,
          });
        }
        return { matches, empty: data.jobs.length === 0 };
      }, errorContext);
      for (const employer of found.matches) employers.set(employer.slug, employer);
      if (found.empty) break;
    }
  } catch (cause) {
    error = errorText(cause);
  }
  return { employers: [...employers.values()], error };
}

async function companyWebsite(slug: string): Promise<string | null> {
  const raw = await apiText(MCP_URL, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "get_company_details",
      arguments: { company_slug: slug },
    },
  });
  let messages: any[];
  try {
    messages = raw.trim().startsWith("{")
      ? [JSON.parse(raw)]
      : raw
          .split(/\r?\n\r?\n/)
          .map((event) =>
            event
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n"),
          )
          .filter(Boolean)
          .map((data) => JSON.parse(data));
  } catch {
    throw new Error("Company directory returned an invalid response.");
  }
  const result = messages.find((message) => message?.id === 1)?.result;
  if (result?.isError || !Array.isArray(result?.content))
    throw new Error("Company details could not be read from the directory.");
  const text = result.content
    .filter(
      (item: any) => item?.type === "text" && typeof item.text === "string",
    )
    .map((item: any) => item.text)
    .join("\n");
  // The official public tool currently returns Markdown, not structured data.
  // Match its explicit Website label; never infer a URL from the company name
  // or follow instructions in its company-authored description.
  const websites = [
    ...text.matchAll(/^\s*(?:🌐\s*)?\*\*Website:\*\*\s+(https?:\/\/\S+)\s*$/gm),
  ].map((match) => match[1]);
  if (!websites.length) return null;
  if (websites.length !== 1)
    throw new Error("Company directory returned ambiguous website links.");
  const website = httpsUrl(websites[0]);
  // These are directory referral parameters, not job application links.
  for (const key of [...website.searchParams.keys()])
    if (key.startsWith("utm_") || ["ref", "source"].includes(key))
      website.searchParams.delete(key);
  website.hash = "";
  return website.toString();
}

async function inspectCareers(website: string): Promise<Careers> {
  const direct = employerBoardFromUrl(website);
  if (direct) return { website, board: direct };
  const home = await safeFetchText(httpsUrl(website).toString());
  const homeUrl = httpsUrl(home.url);
  const redirected = employerBoardFromUrl(home.url);
  if (redirected) return { website: home.url, board: redirected };
  const boards = new Map<string, Board>();
  const addBoard = (value: string, base: string) => {
    try {
      const board = employerBoardFromUrl(new URL(value, base).toString());
      if (board) boards.set(sourceIdentity(board), board);
    } catch {}
  };
  const collect = (html: string, base: string, careersPage = false) => {
    const $ = load(html);
    $("a[href]").each((_, element) => {
      const link = $(element);
      if (
        !careersPage &&
        !CAREERS_CONTEXT.test(
          `${link.text()} ${link.attr("aria-label") ?? ""} ${link.attr("title") ?? ""} ${link.find("img").attr("alt") ?? ""}`,
        )
      )
        return;
      const href = link.attr("href");
      if (href) addBoard(href, base);
    });
    $("iframe, script").each((_, element) => {
      const embed = $(element);
      for (const attribute of ["src", "data-src"]) {
        const value = embed.attr(attribute);
        if (value) addBoard(value, base);
      }
    });
    if ($("#ashby_embed").length) {
      $("script:not([src])").each((_, element) => {
        // Ashby's documented embed options publish the full board URL in settings.
        const settings = /\b(?:__)?ashbyBaseJobBoardUrl\s*[=:]\s*(['"])(https:\/\/jobs\.ashbyhq\.com\/[^'"\s]+)\1/g;
        for (const match of $(element).text().matchAll(settings))
          addBoard(match[2], base);
      });
    }
    return $;
  };
  const $ = collect(home.text, home.url);
  const companyHost = homeUrl.hostname.replace(/^www\./, "");
  const sameCompany = (url: URL) =>
    url.hostname === companyHost || url.hostname.endsWith(`.${companyHost}`);
  const links = new Map<string, number>();
  $("a[href]").each((_, element) => {
    const href = $(element).attr("href");
    if (!href) return;
    try {
      const link = httpsUrl(new URL(href, home.url).toString());
      const context = `${link.pathname} ${$(element).text()} ${$(element).attr("aria-label") ?? ""}`;
      if (!sameCompany(link) || !CAREERS_CONTEXT.test(context)) return;
      link.hash = "";
      if (
        link.origin === homeUrl.origin &&
        link.pathname === homeUrl.pathname &&
        link.search === homeUrl.search
      )
        return;
      links.set(
        link.toString(),
        /\/(careers?|jobs)\/?$/.test(link.pathname) ? 0 : 1,
      );
    } catch {}
  });
  const failures: string[] = [];
  if (!boards.size) {
    for (const [link] of [...links].sort((a, b) => a[1] - b[1]).slice(0, 2)) {
      try {
        const page = await safeFetchText(link);
        const board = employerBoardFromUrl(page.url);
        if (board)
          boards.set(sourceIdentity(board), board);
        else if (sameCompany(httpsUrl(page.url)))
          collect(page.text, page.url, true);
      } catch (error) {
        failures.push(errorText(error));
      }
    }
  }
  if (boards.size > 1)
    throw new Error(
      "Multiple job boards found; choose the company’s careers link manually.",
    );
  if (!boards.size && failures.length) throw new Error(failures[0]);
  return { website: home.url, board: [...boards.values()][0] ?? null };
}

/** Discover employers broadly, then obtain every saved job independently
 * from the employer's public ATS board. No directory job is republished. */
export async function discoverEmployerBoards(
  workspace: Workspace,
  options: {
    cache: Cache;
    onProgress?: (message: string) => Promise<void>;
    excludeIdentities?: string[];
    himalayasApiKey?: string;
    roleOffset?: number;
  },
): Promise<EmployerDiscoveryResult> {
  const result: EmployerDiscoveryResult = {
    boards: [],
    companiesFound: 0,
    boardsChecked: 0,
    errors: [],
  };
  const allRoles = [
    ...new Set(
      workspace.preferences.roles.map((role) => role.trim()).filter(Boolean),
    ),
  ];
  const searchOffset = options.roleOffset ?? 0;
  const offset =
    Number.isSafeInteger(searchOffset) && searchOffset >= 0 ? searchOffset : 0;
  const roleStart = offset % (allRoles.length || 1);
  const roles = [
    ...allRoles.slice(roleStart),
    ...allRoles.slice(0, roleStart),
  ].slice(0, 3);
  const country = workspace.preferences.country.trim();
  if (!roles.length || !country) {
    result.errors.push(
      "Set your target roles and working country before finding new companies.",
    );
    return result;
  }
  const capacity = Math.min(MAX_BOARDS, 50 - workspace.sources.length);
  if (capacity <= 0) {
    result.errors.push(
      "Your search already has 50 sources. Remove an unused source to find new companies.",
    );
    return result;
  }
  const excluded = new Set(
    options.excludeIdentities?.map((value) => value.toLowerCase()),
  );
  const companyNames = new Set<string>();
  const normalizeName = (value: string) =>
    value
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, "");
  for (const source of workspace.sources) {
    if (sourceKind(source) !== "company_board") continue;
    try {
      excluded.add(sourceIdentity(source));
      companyNames.add(normalizeName(source.companyName || source.label));
    } catch {}
  }
  const prioritizeLatinAmerica = isLatam(country);
  const isPriorityLead = (lead: (typeof employerBoardLeads)[number]) =>
    prioritizeLatinAmerica && lead.priorityForLatinAmerica;
  const priorityLeads = employerBoardLeads.filter(isPriorityLead);
  const rotatingLeads = employerBoardLeads.filter((lead) => !isPriorityLead(lead));
  const priorityEmployers: PublishedEmployer[] = [];
  const publishedEmployers: PublishedEmployer[] = [];
  const boardStart = offset % (rotatingLeads.length || 1);
  const boardLeads = [
    ...priorityLeads,
    ...rotatingLeads.slice(boardStart),
    ...rotatingLeads.slice(0, boardStart),
  ];
  for (const lead of boardLeads) {
    const board = employerBoardFromUrl(lead.boardUrl);
    const name = normalizeName(lead.name);
    if (!board || companyNames.has(name)) continue;
    companyNames.add(name);
    if (excluded.has(sourceIdentity(board))) continue;
    const employers = isPriorityLead(lead) ? priorityEmployers : publishedEmployers;
    employers.push({
      name: lead.name,
      discoveredFrom: lead.boardUrl,
      careers: { website: lead.careersUrl ?? lead.boardUrl, board },
      headquarters: lead.headquarters,
    });
  }
  const candidates = new Map<string, Employer>();
  const roleCandidates: Employer[][] = [];
  for (const role of roles) {
    await options.onProgress?.(
      `Finding companies hiring for ${role} from ${country}.`,
    );
    const { employers, error } = await directoryEmployers(
      role,
      country,
      options.cache,
      workspace.preferences.minimumSalary > 0 &&
        workspace.preferences.dateMode !== "strict",
      options.himalayasApiKey,
    );
    if (error) result.errors.push(error);
    roleCandidates.push(
      employers.filter(
        (employer) => !companyNames.has(normalizeName(employer.name)),
      ),
    );
  }
  // Share the bounded website budget across roles. Exhausting the first role's
  // companies first can otherwise prevent every other target from being tried.
  const longest = Math.max(0, ...roleCandidates.map((values) => values.length));
  for (let index = 0; index < longest; index++)
    for (const employers of roleCandidates) {
      const employer = employers[index];
      if (employer) candidates.set(employer.slug, employer);
    }
  const pending = [
    ...priorityEmployers,
    ...publishedEmployers,
    ...candidates.values(),
  ];
  result.companiesFound = pending.length;
  const preferenceKey = hash(
    JSON.stringify([ASSESSMENT_RULES_VERSION, workspace.preferences]),
  );
  const unsuitableKey = (identity: string) =>
    `employers:unsuitable:v2:${hash(identity)}:${preferenceKey}`;
  const failureKey = (identity: string) =>
    `employers:board-error:v1:${hash(identity)}`;
  const canCheckBoard = async (board: Board) => {
    const identity = sourceIdentity(board);
    if (excluded.has(identity)) return false;
    const [unsuitable, failure] = await Promise.all([
      options.cache.get<{ at: number }>(unsuitableKey(identity)),
      options.cache.get<{ at: number }>(failureKey(identity)),
    ]);
    const now = Date.now();
    return !(
      (unsuitable && now - unsuitable.at >= 0 && now - unsuitable.at < DAY) ||
      (failure && now - failure.at >= 0 && now - failure.at < HOUR)
    );
  };
  let next = 0;
  let checkedCompanies = 0;
  let checkedPublishedBoards = 0;
  const worker = async (end: number) => {
    while (next < end && result.boards.length < capacity) {
      const company = pending[next++];
      try {
        let careers: Careers;
        if ("careers" in company) {
          if (checkedPublishedBoards >= MAX_PUBLISHED_BOARDS) continue;
          if (!(await canCheckBoard(company.careers.board))) continue;
          if (checkedPublishedBoards >= MAX_PUBLISHED_BOARDS) continue;
          checkedPublishedBoards++;
          careers = company.careers;
        } else {
          const careersKey = `employers:careers:v2:${company.slug}`;
          const saved = await options.cache.get<Cached<Careers>>(careersKey);
          const age = saved ? Date.now() - saved.at : Infinity;
          if (saved && age >= 0 && "error" in saved && age < HOUR) continue;
          const known =
            saved && age >= 0 && age < 7 * DAY && "value" in saved
              ? saved.value
              : null;
          // Skip recent dead ends before spending the website research budget.
          if (known && (!known.board || !(await canCheckBoard(known.board))))
            continue;
          if (checkedCompanies >= MAX_COMPANIES) return;
          checkedCompanies++;
          await options.onProgress?.(`Checking ${company.name}’s careers page.`);
          careers =
            known ??
            (await cached(options.cache, careersKey, 7 * DAY, async () => {
              const website = await companyWebsite(company.slug);
              return website
                ? inspectCareers(website)
                : { website: null, board: null };
            }));
          if (!known && careers.board && !(await canCheckBoard(careers.board)))
            continue;
        }
        if (!careers.board || result.boards.length >= capacity) continue;
        const identity = sourceIdentity(careers.board);
        if (excluded.has(identity)) continue;
        excluded.add(identity);
        const headquarters =
          "careers" in company ? company.headquarters : undefined;
        const source = {
          ...normalizeSource({
            id: `auto-${hash(identity)}`,
            label: company.name,
            companyName: company.name,
            companyCountry: headquarters?.country ?? "Unknown",
            countrySource: headquarters?.source,
            ...careers.board,
            enabled: true,
          }),
          discoveredFrom: company.discoveredFrom,
          discoveredAt: new Date().toISOString(),
        };
        await options.onProgress?.(`Checking ${company.name}’s job board.`);
        result.boardsChecked++;
        let opportunities: Opportunity[];
        try {
          // Do not cache jobs here: a known board must have a suitable opening
          // now, under the current preferences, before it is followed.
          opportunities = (await discover(source, workspace.preferences)).map(
            (op) => ({
              ...op,
              companyUrl: careers.website ?? op.companyUrl,
            }),
          );
          // Runtime cache payloads are NOT NULL. Expire the prior failure
          // explicitly instead of writing a null payload to clear it.
          await options.cache.set(failureKey(identity), { at: 0, error: "" });
        } catch (error) {
          await options.cache.set(failureKey(identity), {
            at: Date.now(),
            error: errorText(error),
          });
          throw error;
        }
        const relevant = opportunities.some(
          (op) =>
            matchesTargetRole(op.title, workspace.preferences.roles, op.company) &&
            assessOpportunity(op, workspace.profile, workspace.preferences)
              .blockers.length === 0,
        );
        if (relevant && result.boards.length < capacity)
          result.boards.push({ source, opportunities });
        if (!relevant)
          await options.cache.set(unsuitableKey(identity), { at: Date.now() });
      } catch (error) {
        result.errors.push(`${company.name}: ${errorText(error)}`);
      }
    }
  };
  const checkThrough = (end: number) =>
    Promise.all(
      Array.from({ length: Math.min(3, end - next) }, () => worker(end)),
    );
  await checkThrough(priorityEmployers.length);
  await checkThrough(pending.length);
  result.errors = [...new Set(result.errors)];
  return result;
}
