import { beforeEach, describe, expect, it, vi } from "vitest";
import { safeFetchText } from "../src/domain/connectors.js";
import { fetchLupaOpenings } from "../src/server/lupa-openings.js";

vi.mock("../src/domain/connectors.js", async (original) => ({
  ...await original<typeof import("../src/domain/connectors.js")>(),
  safeFetchText: vi.fn(),
}));

const origin = "https://roles.lupahire.com";
const id = "37957bb6-718b-4123-bb66-b5f81f701cee";
const second = "822fc88d-64ae-4dd1-aa89-7d89815d0c4b";
const pool = "e08727fa-fe5b-494e-b35e-238f25f98665";
const roleUrl = origin + "/positions/" + id;
const roleCard = (key: string, title: string) =>
  '<a data-testid="position-card" href="/positions/' + key + '"><h3>' + title +
  '</h3><span><svg class="lucide-globe"></svg>Remote LATAM</span><span>$2,000 - $3,000 / monthly</span></a>';
const index = (content: string) => '<div data-testid="position-grid">' + content + '</div>';
const chunk = (data: string) => '<script>self.__next_f.push(' + JSON.stringify([1, data]) + ')</script>';
const detail = (description: string) =>
  '<main><h1>Engineer</h1><a data-testid="apply-button">Apply Now</a><div class="document-viewer">' +
  description + '</div><h2>Other Open Positions</h2><p>Unrelated job</p><form>Upload your CV</form></main>';
const read = vi.mocked(safeFetchText);

beforeEach(() => { read.mockReset(); });

describe("Lupa's public job board", () => {
  it("reads the advertised job and explicit pay from the index without fetching individual pages or importing pools", async () => {
    const text = "Résumé / remote Latin America\nRequirements\n- Build platform software\nApplication\nPrivate application questions";
    const model = ["$", "div", null, { positions: [
      { id, status: "open", position_type: "client", job_description: "$b",
        budget_amount_min: 80000, budget_amount_max: 110000, budget_currency: "CAD",
        budget_frequency: "annual", created_at: "2026-10-10", location: "Remote - Latam" },
      { id: pool, status: "open", position_type: "inbound" },
    ] }];
    const stream = "b:T" + Buffer.byteLength(text).toString(16) + "," + text +
      "a:" + JSON.stringify(model) + "\n";
    read.mockResolvedValue({ url: origin + "/", text: index(
      roleCard(id, "Senior Backend Engineer") + roleCard(pool, "Open to work") + roleCard(second, "Talent Partner Pool"),
    ) + chunk(stream.slice(0, 12)) + chunk(stream.slice(12)) });
    const result = await fetchLupaOpenings();
    expect(read).toHaveBeenCalledTimes(1);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]).toMatchObject({
      title: "Senior Backend Engineer", sourceKey: "lupa-hire:" + id, url: roleUrl,
      agency: { id: "lupa-hire", exclusive: true }, salaryCurrency: "CAD",
      salaryPeriod: "year", salaryMin: 80000, salaryMax: 110000,
      location: "Remote - Latam", companyCountry: "Unknown", publishedAt: null,
    });
    expect(result.jobs[0].description).toBe(text.split("\nApplication")[0]);
    expect(result.unreadUrls).toBeUndefined();
  });

  it("follows same-origin pages, reads only the role content and reports unavailable details", async () => {
    read.mockImplementation(async (url, _redirects, allowed) => {
      expect(allowed).toBe(origin);
      if (url === origin + "/") return { url, text: index(roleCard(id, "Engineer")) + '<a rel="next" href="?page=2">Next</a>' };
      if (url === origin + "/?page=2") return { url, text: index(roleCard(second, "Designer") + roleCard(id, "Engineer")) };
      if (url === roleUrl) return { url, text: detail("<h2>Overview</h2><p>Build software in LATAM.</p><h2>Application</h2><p>Application instructions</p>") };
      throw new Error("Detail unavailable");
    });
    const result = await fetchLupaOpenings();
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]).toMatchObject({ salaryCurrency: "Unknown", salaryPeriod: "month", salaryMin: 2000, salaryMax: 3000 });
    expect(result.jobs[0].description).toContain("Build software in LATAM.");
    expect(result.jobs[0].description).not.toMatch(/other open positions|unrelated job|application|your CV/i);
    expect(result.unreadUrls).toEqual([origin + "/positions/" + second]);
    expect(result.warning).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(4);
  });

  it.each([
    "<main>This board has moved.</main>",
    index(roleCard(id,"Engineer")) + '<a rel="next" href="https://example.org/?page=2">Next</a>',
    index(roleCard(id,"Engineer")) + "<button>Load more</button>",
    index('<a data-testid="position-card" href="https://example.org/positions/' + id + '"><h3>Fake</h3></a>'),
  ])("fails an incomplete or foreign index rather than interpreting it as a successful full refresh", async (html) => {
    read.mockResolvedValue({ url: origin + "/", text: html });
    await expect(fetchLupaOpenings()).rejects.toThrow(/index|page|link/);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("recognizes an explicit empty board", async () => {
    read.mockResolvedValue({ url: origin + "/", text: index("<p>No open positions.</p>") });
    await expect(fetchLupaOpenings()).resolves.toEqual({ jobs: [] });
  });

  it.each([404, 410])("drops listings explicitly removed by the publisher (HTTP %d)", async (status) => {
    read.mockResolvedValueOnce({ url: origin + "/", text: index(roleCard(id, "Engineer")) })
      .mockRejectedValueOnce(new Error("Website returned HTTP " + status + "."));
    await expect(fetchLupaOpenings()).resolves.toEqual({ jobs: [] });
  });
});
