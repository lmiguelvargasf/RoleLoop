import { randomUUID } from "node:crypto";
import { load, type CheerioAPI } from "cheerio";
import { z } from "zod";
import {
  extractRequirementDetails,
  plainText,
  publishedSalary,
  remoteScope,
  REQUIREMENT_EXTRACTION_VERSION,
  SALARY_EXTRACTION_VERSION,
  safeFetchText,
} from "../domain/connectors.js";
import { OpportunitySchema, type Opportunity } from "../shared/types.js";
import type { AgencyOpeningResult } from "./agency-sources.js";

const origin = "https://jobs.recruitinglm.ai";
const indexUrl = origin + "/awana/careers";
const maxDetails = 40;
const indexSchema = z.object({
  numberOfItems: z.number().int().nonnegative(),
  itemListElement: z.array(z.object({ url: z.string().url() })),
});
const region = z.object({ name: z.string() });
const place = z.object({
  address: z.object({ addressCountry: z.string().optional() }),
});
const jobSchema = z.object({
  title: z.string().trim().min(1),
  description: z.string().trim().min(1),
  url: z.string().url(),
  datePosted: z.string().optional(),
  validThrough: z.string().optional(),
  jobLocationType: z.string().optional(),
  applicantLocationRequirements: z.union([region, z.array(region)]).optional(),
  jobLocation: z.union([place, z.array(place)]).optional(),
  employmentType: z.union([z.string(), z.array(z.string())]).optional(),
  baseSalary: z
    .object({
      currency: z.string().optional(),
      value: z.object({
        minValue: z.number().nonnegative().optional(),
        maxValue: z.number().nonnegative().optional(),
        value: z.number().nonnegative().optional(),
        unitText: z.string().optional(),
      }),
    })
    .optional(),
});

function structuredData($: CheerioAPI, type: string) {
  for (const script of $('script[type="application/ld+json"]').toArray()) {
    const data = JSON.parse($(script).text());
    const entries = Array.isArray(data) ? data : (data?.["@graph"] ?? [data]);
    const record = entries.find(
      (entry: Record<string, unknown>) => entry?.["@type"] === type,
    );
    if (record) return record;
  }
  throw new Error(`Awana did not publish a readable ${type}.`);
}

function jobUrl(raw: string): string {
  const link = new URL(raw);
  const slug = /^\/awana\/careers\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/i.exec(
    link.pathname,
  )?.[1];
  if (
    link.origin !== origin ||
    !slug ||
    slug === "status" ||
    link.username ||
    link.password ||
    link.search ||
    link.hash
  )
    throw new Error("Awana returned an unexpected public job link.");
  return indexUrl + "/" + slug;
}

function isoDate(raw: string | undefined) {
  if (!raw) return undefined;
  if (!Number.isFinite(Date.parse(raw)))
    throw new Error("Awana published an unreadable job date.");
  return new Date(raw).toISOString();
}

async function readJob(
  url: string,
  read: typeof safeFetchText,
): Promise<Opportunity | null> {
  const result = await read(url, 0, origin);
  if (jobUrl(result.url) !== url)
    throw new Error("The Awana listing redirected to a different role.");
  const $ = load(result.text);
  const job = jobSchema.parse(structuredData($, "JobPosting"));
  if (jobUrl(job.url) !== url)
    throw new Error("Awana's job details did not match the requested role.");
  const expires = isoDate(job.validThrough);
  if (expires && Date.parse(expires) <= Date.now()) return null;
  if (
    /\b(?:talent (?:pool|community|network)|general application|future openings?)\b/i.test(
      job.title,
    )
  )
    return null;

  const essentials = new Map(
    $("dt")
      .map((_, dt) => [
        [$(dt).text().trim(), $(dt).next("dd").text().trim()] as [
          string,
          string,
        ],
      ])
      .get(),
  );
  const regionNames = [job.applicantLocationRequirements ?? []]
    .flat()
    .map(({ name }) => name);
  if (!regionNames.length && !essentials.get("Location"))
    for (const entry of [job.jobLocation ?? []].flat())
      if (entry.address.addressCountry)
        regionNames.push(entry.address.addressCountry);
  const regions = regionNames.map((name) => {
    if (!/^[A-Z]{2}$/.test(name)) return name;
    return new Intl.DisplayNames(["en"], { type: "region" }).of(name) ?? name;
  });
  const workModel =
    essentials.get("Work model") ||
    (job.jobLocationType === "TELECOMMUTE" ? "Remote" : "");
  const location =
    [workModel, regions.join(", ") || essentials.get("Location")]
      .filter(Boolean)
      .join(" · ") || "Unknown";
  const duties = plainText(
    $("#responsibilities .careers-reading").first().html() ?? "",
    true,
  );
  // Use the posted qualification prose. Sidebar skill tags and application
  // forms are separate. Some listings append a benefits pitch to this field.
  const qualifications = plainText(
    $("#qualifications .careers-reading").first().html() ?? "",
    true,
  )
    .split(
      /^(?:benefits(?: overview)?|what we offer|join our client)\s*[:!]?\s*$/im,
    )[0]
    .trim();
  const employment = [job.employmentType ?? []]
    .flat()
    .join(", ")
    .replaceAll("_", "-");
  const text = [
    plainText(job.description, true),
    employment && `Employment type: ${employment}`,
    duties && `## Responsibilities\n${duties}`,
    qualifications && `## Qualifications\n${qualifications}`,
  ]
    .filter(Boolean)
    .join("\n");
  const description = text.slice(0, 50000);
  const pay = job.baseSalary?.value;
  const unit = pay?.unitText?.toLowerCase();
  const salary =
    pay &&
    (pay.value !== undefined ||
      pay.minValue !== undefined ||
      pay.maxValue !== undefined)
      ? {
          salaryMin: pay.minValue ?? pay.value ?? null,
          salaryMax: pay.maxValue ?? pay.value ?? null,
          salaryCurrency: job.baseSalary?.currency || "Unknown",
          salaryPeriod: ["year", "month", "hour"].includes(unit ?? "")
            ? unit
            : "unknown",
        }
      : publishedSalary(
          "",
          essentials.get("Compensation")
            ? `Salary: ${essentials.get("Compensation")}`
            : description,
        );
  const now = new Date().toISOString();
  const scope = remoteScope(location + "\n" + description);
  return OpportunitySchema.parse({
    id: randomUUID(),
    kind: "job",
    title: job.title,
    company: "Awana",
    companyCountry: "Unknown",
    agency: { id: "awana", name: "Awana", exclusive: true },
    source: "Awana",
    sourceKey: `awana:${url.slice(indexUrl.length + 1)}`,
    url,
    publishedAt: isoDate(job.datePosted) ?? null,
    sourceExpiresAt: expires,
    location,
    remoteScope: /^(?:hybrid|on[- ]?site|office)$/i.test(workModel)
      ? "onsite"
      : scope === "us" && regions.length > 1
        ? "unknown"
        : scope,
    description,
    descriptionTruncated: text.length > description.length,
    ...extractRequirementDetails(description),
    requirementsVersion: REQUIREMENT_EXTRACTION_VERSION,
    salaryCurrency: "Unknown",
    salaryPeriod: "unknown",
    ...salary,
    salaryVersion: SALARY_EXTRACTION_VERSION,
    firstSeenAt: now,
    updatedAt: now,
  });
}

/** The provider explicitly permits public careers pages. Read their published
 * ItemList and JobPosting metadata without contacting embed or API endpoints. */
export async function fetchAwanaOpenings(
  read: typeof safeFetchText = safeFetchText,
): Promise<Pick<AgencyOpeningResult, "jobs" | "unreadUrls" | "warning">> {
  const index = await read(indexUrl, 0, origin);
  if (index.url.replace(/\/$/, "") !== indexUrl)
    throw new Error("Awana's public careers index moved.");
  const list = indexSchema.parse(structuredData(load(index.text), "ItemList"));
  const urls = [
    ...new Set(list.itemListElement.map((item) => jobUrl(item.url))),
  ];
  if (urls.length !== list.numberOfItems)
    throw new Error(
      "Awana's advertised role count does not match its listed openings.",
    );
  const jobs: Opportunity[] = [];
  const unreadUrls = urls.slice(maxDetails);
  for (
    let offset = 0;
    offset < Math.min(urls.length, maxDetails);
    offset += 3
  ) {
    const batch = urls.slice(offset, Math.min(offset + 3, maxDetails));
    const results = await Promise.allSettled(
      batch.map((url) => readJob(url, read)),
    );
    for (const [i, result] of results.entries()) {
      if (result.status === "fulfilled") {
        if (result.value) jobs.push(result.value);
      } else if (
        !/Website returned HTTP (?:404|410)\./.test(String(result.reason))
      )
        unreadUrls.push(batch[i]);
    }
  }
  return unreadUrls.length
    ? {
        jobs,
        unreadUrls,
        warning: `${unreadUrls.length} Awana role details could not be checked.`,
      }
    : { jobs };
}
