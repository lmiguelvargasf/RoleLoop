import type { Opportunity } from "./types.js";

export type HimalayasApplicationResult =
  | { kind: "link"; url: string }
  | { kind: "connect"; authorizationUrl: string }
  | { kind: "unavailable"; message: string };

export function himalayasJobSlugs(guid: string) {
  if (
    !/^https:\/\/[^/]/i.test(guid) ||
    /[\s\\]/.test(guid) ||
    !URL.canParse(guid)
  )
    return null;
  const url = new URL(guid);
  if (url.origin !== "https://himalayas.app" || url.username || url.password)
    return null;
  const path = /^\/companies\/([^/]+)\/jobs\/([^/]+)\/?$/.exec(url.pathname);
  if (!path) return null;
  try {
    const company_slug = decodeURIComponent(path[1]);
    const job_slug = decodeURIComponent(path[2]);
    const slug = /^[\p{L}\p{M}\p{N}._~+-]+$/u;
    return slug.test(company_slug) && slug.test(job_slug)
      ? { company_slug, job_slug }
      : null;
  } catch {
    return null;
  }
}

export function himalayasJobGuid(opportunity: Opportunity): string | null {
  if (
    opportunity.kind !== "job" ||
    !opportunity.sourceKey.startsWith("himalayas:")
  )
    return null;
  const slugs = himalayasJobSlugs(
    opportunity.sourceKey.slice("himalayas:".length),
  );
  if (!slugs) return null;
  return `https://himalayas.app/companies/${encodeURIComponent(slugs.company_slug)}/jobs/${encodeURIComponent(slugs.job_slug)}`;
}

/** Preserve the provider's full destination, including application tokens and referral parameters. */
export function externalHimalayasApplicationUrl(value: string): string | null {
  if (
    !/^https:\/\/[^/]/i.test(value) ||
    !URL.canParse(value) ||
    value.length > 8192 ||
    /[\s\\]/.test(value)
  )
    return null;
  const url = new URL(value);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !host.includes(".") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    /(^|\.)(himalayas\.app|localhost|local|internal|test|invalid|onion)$/.test(
      host,
    )
  )
    return null;
  return value;
}
