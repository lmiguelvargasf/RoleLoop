import { describe, expect, it, vi } from "vitest";
import { fetchAwanaOpenings } from "../src/server/awana-openings.js";
import { assessGeography } from "../src/domain/geography.js";

const origin = "https://jobs.recruitinglm.ai";
const index = origin + "/awana/careers";
const url = index + "/backend-engineer";
const markup = (data: unknown) =>
  `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
const list = (urls: string[]) =>
  markup([
    { "@type": "Organization", name: "Awana" },
    {
      "@type": "ItemList",
      numberOfItems: urls.length,
      itemListElement: urls.map((url) => ({ url })),
    },
  ]);
const detail = (patch: Record<string, unknown> = {}) =>
  markup({
    "@type": "JobPosting",
    url,
    title: "Backend Engineer",
    description: "Build services for a client.",
    jobLocationType: "TELECOMMUTE",
    applicantLocationRequirements: { "@type": "Country", name: "US" },
    datePosted: "2026-10-10T12:00:00Z",
    validThrough: "2099-01-01T23:59:59Z",
    employmentType: "FULL_TIME",
    ...patch,
  }) +
  `<section id="responsibilities"><div class="careers-reading"><p>Operate distributed services.</p></div></section>
<section id="qualifications"><div class="careers-reading"><p>Experience with Node.js.<br>Benefits Overview<br>Paid time off.</p></div>
<div><p>Nice to have</p><span>Unrated keyword badges</span></div></section>
<form>Upload your resume.</form>`;
const fixture = (pages: Record<string, string | Error>) =>
  vi.fn(async (requested: string) => {
    const page = pages[requested];
    if (typeof page !== "string")
      throw page ?? new Error("Unexpected public URL");
    return { url: requested, text: page };
  });

describe("Awana's public career board", () => {
  it("uses public job links, candidate location and explicit pay from each vacancy", async () => {
    const read = fixture({
      [index]: list([url]),
      [url]: detail({
        baseSalary: {
          currency: "CAD",
          value: { minValue: 125000, maxValue: 150000, unitText: "YEAR" },
        },
      }),
    });
    const { jobs } = await fetchAwanaOpenings(read);
    expect(read.mock.calls.map((c) => c[0])).toEqual([index, url]);
    expect(jobs).toHaveLength(1);
    const [job] = jobs;
    expect(job).toMatchObject({
      title: "Backend Engineer",
      agency: { id: "awana", name: "Awana", exclusive: true },
      companyCountry: "Unknown",
      url,
      sourceKey: "awana:backend-engineer",
      location: "Remote · United States",
      salaryCurrency: "CAD",
      salaryPeriod: "year",
      salaryMin: 125000,
      salaryMax: 150000,
    });
    expect(assessGeography(job, "Ecuador").status).toBe("excluded");
    expect(job.requirements.map((r) => r.text)).toEqual([
      "Experience with Node.js.",
    ]);
    expect(job.description).not.toMatch(
      /paid time off|unrated keyword|upload your resume/i,
    );
  });
  it("retains all permitted countries and leaves an undisclosed salary unknown", async () => {
    const read = fixture({
      [index]: list([url]),
      [url]: detail({
        applicantLocationRequirements: [{ name: "US" }, { name: "EC" }],
      }),
    });
    const {
      jobs: [job],
    } = await fetchAwanaOpenings(read);
    expect(job).toMatchObject({
      salaryMin: null,
      salaryMax: null,
      salaryCurrency: "Unknown",
    });
    expect(assessGeography(job, "Ecuador").status).toBe("eligible");
  });
  it("distinguishes live vacancies, explicit expiry, removal and unreadable details", async () => {
    const stale = index + "/stale",
      removed = index + "/removed",
      unavailable = index + "/unavailable";
    const read = fixture({
      [index]: list([url, stale, removed, unavailable]),
      [url]: detail(),
      [stale]: detail({ url: stale, validThrough: "2020-01-01" }),
      [removed]: new Error("Website returned HTTP 410."),
      [unavailable]: "<h1>Temporarily unavailable</h1>",
    });
    const result = await fetchAwanaOpenings(read);
    expect(result.jobs.map((j) => j.url)).toEqual([url]);
    expect(result.unreadUrls).toEqual([unavailable]);
  });
  it("accepts a published empty list and rejects unexpected indexes and foreign URLs", async () => {
    await expect(
      fetchAwanaOpenings(fixture({ [index]: list([]) })),
    ).resolves.toEqual({ jobs: [] });
    await expect(
      fetchAwanaOpenings(fixture({ [index]: "<h1>Unavailable</h1>" })),
    ).rejects.toThrow("ItemList");
    const read = fixture({
      [index]: list(["https://example.com/awana/careers/other"]),
    });
    await expect(fetchAwanaOpenings(read)).rejects.toThrow("unexpected");
    expect(read).toHaveBeenCalledTimes(1);
  });
});
