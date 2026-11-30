import { describe, expect, it } from "vitest";
import {
  ASSESSMENT_RULES_VERSION,
  assessOpportunity,
  orderOpportunities,
  preferencesFingerprint,
} from "../src/domain/rules.js";
import { recommendationForJob } from "../src/shared/job-recommendations.js";
import { AssessmentSchema, type Opportunity } from "../src/shared/types.js";
import { demoOpportunities, demoWorkspace } from "./fixtures.js";

const now = new Date("2026-11-07T12:00:00Z");
function setup(patch: Partial<Opportunity> = {}) {
  const workspace = demoWorkspace();
  const job = { ...demoOpportunities(now)[0], ...patch };
  const assess = () => {
    job.assessment = assessOpportunity(
      job,
      workspace.profile,
      workspace.preferences,
      now,
    );
  };
  assess();
  return {
    job,
    workspace,
    assess,
    result: () => recommendationForJob(job, workspace.preferences),
  };
}

function assessSemanticFit(candidate: ReturnType<typeof setup>) {
  const { job, workspace } = candidate;
  job.assessment = assessOpportunity(
    job,
    workspace.profile,
    workspace.preferences,
    now,
    job.requirements.map((requirement) => ({
      requirementId: requirement.id,
      requirement: requirement.text,
      essential: requirement.essential,
      evidenceIds: [requirement.id === "ns-1" ? "demo-e1" : "demo-e2"],
      status: "matched" as const,
      explanation: "Verified CV work supports the requirement.",
    })),
  );
}

describe("job priority", () => {
  it("uses the client's stated market for an agency placement", () => {
    const candidate = setup({
      company: "Coderio",
      sourceKey: "lever:coderio:vacancy",
      agency: { id: "coderio", name: "Coderio", clientName: "Example Client" },
      description: "We are headquartered in New York City.",
    });
    expect(candidate.result().priority).toBeNull();
    candidate.job.description += " Example Client is headquartered in Seattle.";
    expect(candidate.result().priorityReason).toContain("Seattle");
  });

  it.each([
    "We are headquartered in Seattle, WA.",
    "Northstar Tools is based in Miami, FL.",
    "Headquarters: SF",
    "Headquarters: NYC",
    "We are headquartered in San Jose, CA.",
  ])("flags a stated employer base with undisclosed salary: %s", (description) => {
    const candidate = setup({ description, salaryMin: null, salaryMax: null });
    expect(candidate.result()).toMatchObject({
      priority: "high_priority",
      priorityReason: expect.any(String),
    });
  });

  it.each([
    "We are based in Austin, Minnesota.",
    "We are headquartered in San José, Costa Rica.",
    "A client is headquartered in Seattle.",
  ])("ignores other places and employers: %s", (description) => {
    expect(setup({ description }).result().priority).toBeNull();
  });

  it("recognizes a verified company board even without an HQ statement", () => {
    const candidate = setup({
      company: "fal",
      source: "ashby",
      sourceKey: "ashby:fal-ai:opening-123",
      description: "Build production systems.",
    });
    expect(candidate.result()).toMatchObject({
      priority: "high_priority",
      priorityReason: expect.stringContaining("San Francisco"),
      prioritySource: expect.stringMatching(/^https:\/\/fal\.ai\//),
    });
  });

  it("keeps a market flag when the role is excluded and ignores role and office locations", () => {
    const candidate = setup({
      location: "San Francisco, CA",
      remoteScope: "onsite",
      description: "The role is based in San Francisco. We have an office in Seattle.",
    });
    expect(candidate.result()).toMatchObject({
      priority: null,
      recommendable: false,
    });

    candidate.job.description =
      "We are headquartered in Seattle. This role is onsite in San Francisco.";
    candidate.assess();
    expect(candidate.result()).toMatchObject({
      priority: "high_priority",
      recommendable: false,
    });
  });

  it("uses Dream Job for proven fit and a standout monthly salary floor", () => {
    const candidate = setup({
      description:
        "We are headquartered in Austin, TX. Fully remote worldwide.",
      salaryMin: 10000,
      salaryMax: 14000,
      salaryPeriod: "month",
    });
    expect(candidate.result().priority).toBe("high_priority");
    assessSemanticFit(candidate);
    expect(candidate.result()).toMatchObject({
      priority: "dream_job",
      priorityReason: expect.any(String),
      recommendable: true,
      score: 100,
    });
  });

  it.each<Partial<Opportunity>>([
    { salaryMin: 115000 }, // Clears the minimum premium but misses the target.
    { salaryMin: null },
    { salaryCurrency: "CAD" },
    { salaryPeriod: "unknown" },
    { description: "Fully remote worldwide. Pay varies by location." },
    { description: "Fully remote worldwide. Base salary is for U.S. candidates." },
    {
      description: "Build production systems.",
      location: "Remote",
      remoteScope: "unknown",
    },
  ])("requires applicable pay and confirmed eligibility for Dream Job: %j", (patch) => {
    const candidate = setup({ salaryMin: 120000, ...patch });
    assessSemanticFit(candidate);
    expect(candidate.result().score).toBe(100);
    expect(candidate.result().priority).toBeNull();
  });

  it("requires evidence for every essential qualification and a positive salary benchmark", () => {
    const candidate = setup({ salaryMin: 120000 });
    assessSemanticFit(candidate);
    expect(candidate.result().priority).toBe("dream_job");

    candidate.job.assessment!.matches[0].evidenceIds = [];
    expect(candidate.result().priority).toBeNull();

    assessSemanticFit(candidate);
    candidate.workspace.preferences.minimumSalary = 0;
    candidate.workspace.preferences.targetSalary = null;
    expect(candidate.result().priority).toBeNull();
  });

  it("orders ready jobs before market-priority jobs needing verification and keeps priority within each group", () => {
    const ordinary = setup({ id: "a-ordinary" });
    assessSemanticFit(ordinary);
    const highPriority = setup({
      id: "b-market",
      description: "We are headquartered in Seattle. Fully remote worldwide.",
    });
    const dream = setup({ id: "c-dream", salaryMin: 120000 });
    assessSemanticFit(dream);
    const ordinaryVerify = setup({ id: "a-ordinary-verify" });
    const outsideTarget = setup({ id: "d-outside-target", title: "Civil Engineer" });
    const excluded = setup({
      id: "e-excluded-market",
      description: "We are headquartered in Seattle.",
      salaryMin: 20000,
      salaryMax: 30000,
    });

    expect(
      orderOpportunities(
        [ordinary.job, highPriority.job, dream.job, excluded.job, outsideTarget.job, ordinaryVerify.job],
        dream.workspace.preferences,
        now,
      ).map((opportunity) => opportunity.id),
    ).toEqual([
      "c-dream",
      "a-ordinary",
      "b-market",
      "a-ordinary-verify",
      "d-outside-target",
      "e-excluded-market",
    ]);
  });
});

describe("recommendation groups", () => {
  it("keeps a complete, evidenced fit ready even when only a nonbinding date is unknown", () => {
    const candidate = setup({ publishedAt: null });
    assessSemanticFit(candidate);
    expect(candidate.job.assessment!.recommendation).toBe("review");
    expect(candidate.result()).toMatchObject({ group: "ready", question: undefined });

    candidate.workspace.preferences.dateMode = "strict";
    expect(candidate.result()).toMatchObject({
      group: "verify", question: expect.stringContaining("original posting date"),
    });
  });

  it.each([
    [{ salaryMin: null, salaryMax: null }, /salary/i],
    [{ companyCountry: "Unknown" }, /employer.*target countries/i],
    [{ sourceTimezoneRestrictions: [-6] }, /UTC offset at your work location/i],
    [{ description: "Fully remote worldwide. Base salary is for U.S. candidates." }, /salary range available in Ecuador/i],
    [{ description: "Fully remote worldwide. Starting salary is $120,000 depending on experience and subject to market rate adjustment." }, /salary range available in Ecuador/i],
    [{ description: "Fully remote worldwide. You must overlap with US business hours." }, /hours or time.zone overlap/i],
    [{ requirementsTruncated: true }, /full posting/i],
  ] satisfies [Partial<Opportunity>, RegExp][])("gives a specific check for a material unknown: %j", (patch, question) => {
    const candidate = setup(patch);
    assessSemanticFit(candidate);
    expect(candidate.result()).toMatchObject({ group: "verify", question: expect.stringMatching(question) });
  });

  it("keeps experience-based pay ready when the range applies and no local adjustment is stated", () => {
    const candidate = setup({ description: "Fully remote worldwide. Starting salary depends on experience." });
    assessSemanticFit(candidate);
    expect(candidate.result().group).toBe("ready");
  });

  it("respects the working country for U.S.-specific pay and preserves the existing badge rule", () => {
    const candidate = setup({
      description: "Fully remote worldwide. Base salary is for U.S. candidates.",
      salaryMin: 120000,
    });
    candidate.workspace.preferences.country = "United States";
    assessSemanticFit(candidate);
    expect(candidate.result()).toMatchObject({ group: "ready", priority: null });
  });

  it("uses current salary and employer-country policies with older checks", () => {
    const candidate = setup({ salaryMin: null, salaryMax: null, companyCountry: "Unknown" });
    assessSemanticFit(candidate);
    candidate.job.assessment!.unknowns = [];
    expect(candidate.result().group).toBe("verify");
    candidate.workspace.preferences.missingSalary = "exclude";
    expect(candidate.result().group).toBeNull();
    const employer = setup({ companyCountry: "Unknown" });
    assessSemanticFit(employer);
    employer.job.assessment!.unknowns = [];
    expect(employer.result().question).toMatch(/target countries/i);
    employer.workspace.preferences.companyCountry = "";
    expect(employer.result().group).toBe("ready");
  });

  it("requires support for each essential, while preferred gaps leave the role ready", () => {
    const candidate = setup();
    assessSemanticFit(candidate);
    const matches = candidate.job.assessment!.matches;
    matches.find((match) => !match.essential)!.status = "missing";
    expect(candidate.result().group).toBe("ready");
    const required = matches.find((match) => match.essential)!;
    required.status = "partial";
    expect(candidate.result()).toMatchObject({
      group: "verify", question: expect.stringContaining(required.requirement),
    });
    required.status = "matched";
    required.evidenceIds = [];
    expect(candidate.result().group).toBe("verify");
  });

  it("keeps old or failed assessments out of the ready group", () => {
    const candidate = setup();
    expect(candidate.result().group).toBe("verify");
    assessSemanticFit(candidate);
    candidate.job.assessment!.fitEvaluation!.failureReason = "Evaluation timed out.";
    expect(candidate.result()).toMatchObject({ group: "verify", question: expect.stringMatching(/retry/i) });
    candidate.job.assessment!.fitEvaluation = undefined;
    expect(candidate.result().group).toBeNull();
    expect(setup({ title: "Civil Engineer" }).result().group).toBeNull();
    expect(setup({ stage: "archived" }).result().group).toBeNull();
  });
});

describe("practical job recommendations", () => {
  it("explains semantic fit with the concrete career summary", () => {
    const candidate = setup();
    candidate.job.assessment!.fitEvaluation!.method = "semantic";
    candidate.job.assessment!.fitSummary =
      "You have built production backends and led full-stack delivery. Confirm compensation before applying.";
    expect(candidate.result().reason).toBe(
      "You have built production backends and led full-stack delivery.",
    );
  });

  it("ranks strong unresolved-country fit over a weak eligible job", () => {
    const strong = setup({
      id: "strong",
      location: "Remote",
      description: "Build software.",
      remoteScope: "unknown",
    });
    const weak = setup({ id: "weak" });
    weak.job.requirements[0].skills = ["Rust"];
    weak.assess();
    expect(strong.result().question).toBe("Confirm hiring from Ecuador.");
    expect(strong.result().recommendable).toBe(true);
    expect(
      orderOpportunities(
        [weak.job, strong.job],
        strong.workspace.preferences,
        now,
      )[0].id,
    ).toBe("strong");
  });

  it("uses country uncertainty meaningfully and salary uncertainty lightly", () => {
    const confirmed = setup({ id: "confirmed" });
    const salary = setup({ id: "salary", salaryMin: null, salaryMax: null });
    const location = setup({
      id: "location",
      location: "Remote",
      description: "Build software.",
      remoteScope: "unknown",
    });
    expect(confirmed.result().rankScore - salary.result().rankScore).toBe(2);
    expect(confirmed.result().rankScore - location.result().rankScore).toBe(12);
    expect(salary.result().recommendable).toBe(true);
    expect(salary.result().question).toMatch(/Salary/);
  });

  it("shows a missing essential capability before an undisclosed salary", () => {
    const candidate = setup({ salaryMin: null, salaryMax: null });
    candidate.workspace.preferences.essentialMatch = 60;
    candidate.job.requirements.push({
      id: "aws",
      text: "Operate AWS infrastructure",
      skills: ["AWS"],
      essential: true,
      hard: false,
    });
    candidate.assess();
    expect(candidate.result().recommendable).toBe(true);
    expect(candidate.result().question).toBe(
      "Required experience not evidenced: Operate AWS infrastructure.",
    );
    candidate.job.location = "Remote";
    candidate.job.description = "Build software.";
    candidate.job.remoteScope = "unknown";
    candidate.assess();
    expect(candidate.result().question).toBe("Confirm hiring from Ecuador.");
  });

  it.each([
    {
      location: "Bangalore, India",
      remoteScope: "unknown" as const,
      description: "Remote role based in India.",
    },
    {
      location: "North America only",
      remoteScope: "unknown" as const,
      description:
        "Remote role. Candidates must be based in the United States or Canada.",
    },
    { salaryMin: 20000, salaryMax: 30000 },
  ])("retains hard exclusions despite perfect skills: %j", (patch) => {
    const candidate = setup(patch);
    expect(candidate.job.assessment!.essentialScore).toBe(100);
    expect(candidate.result().recommendable).toBe(false);
  });

  it("respects the explicit undisclosed-salary exclusion policy", () => {
    const candidate = setup({ salaryMin: null, salaryMax: null });
    candidate.workspace.preferences.missingSalary = "exclude";
    candidate.assess();
    expect(candidate.result().recommendable).toBe(false);
  });

  it("does not show zero when requirements could not be evaluated", () => {
    for (const requirements of [
      [],
      [
        {
          id: "scope",
          text: "Own product outcomes",
          skills: [],
          essential: true,
          hard: false,
        },
      ],
    ]) {
      const candidate = setup({ requirements });
      expect(candidate.result().score).toBeNull();
      expect(candidate.result().fitLabel).toBe(
        requirements.length ? "Needs AI evaluation" : "Requirements unavailable",
      );
      expect(candidate.result().recommendable).toBe(false);
    }
    const candidate = setup();
    candidate.job.assessment = null;
    expect(candidate.result().score).toBeNull();
  });

  it("counts unassessed requirements against the minimum without presenting a percentage", () => {
    const candidate = setup();
    candidate.job.requirements.push({
      id: "scope",
      text: "Own product outcomes",
      skills: [],
      essential: true,
      hard: false,
    });
    candidate.assess();
    expect(candidate.result().fitLabel).toBe("Needs AI evaluation");
    expect(candidate.result().score).toBeNull();
    expect(candidate.result().recommendable).toBe(false);
    candidate.workspace.preferences.essentialMatch = 60;
    expect(candidate.result().recommendable).toBe(true);
    expect(candidate.result().reason).toContain("TypeScript and React");
    expect(candidate.result().question).toContain(
      "uses skill tags",
    );
  });

  it("never presents skill-tag fallback as a completed experience assessment", () => {
    const candidate = setup();
    expect(candidate.job.assessment!.fitEvaluation).toMatchObject({
      method: "skills", status: "partial",
    });
    expect(candidate.job.assessment!.recommendation).toBe("review");
    expect(candidate.result().score).toBeNull();
    expect(candidate.result().fitLabel).toBe("Needs AI evaluation");
    expect(candidate.result().question).toContain("skill tags");
    // Legacy complete skill snapshots must not expose a misleading score.
    candidate.job.assessment!.fitEvaluation!.status = "complete";
    expect(candidate.result().score).toBeNull();
  });

  it("explains why a percentage is unavailable instead of labeling every case partial", () => {
    const excluded = setup({ location: "United States", remoteScope: "us" });
    expect(excluded.result().fitLabel).toBe("Excluded by criteria");
    expect(excluded.result().score).toBeNull();

    const failed = setup();
    failed.job.assessment!.fitEvaluation!.failureReason = "AI request timed out.";
    expect(failed.result().fitLabel).toBe("Evaluation failed");
    expect(failed.result().score).toBeNull();

    const truncated = setup({ descriptionTruncated: true });
    expect(truncated.result().fitLabel).toBe("Incomplete job description");
    const requirements = setup({ requirementsTruncated: true });
    expect(requirements.result().fitLabel).toBe("Incomplete requirements");
  });

  it("uses preferred qualifications to break required-fit ties before freshness", () => {
    const supported = setup({ id: "supported", publishedAt: "2026-10-01T12:00:00Z" });
    const unsupported = setup({ id: "unsupported" });
    unsupported.job.requirements.find((entry) => !entry.essential)!.skills = ["AWS"];
    unsupported.assess();
    expect(supported.result().rankScore).toBe(unsupported.result().rankScore);
    expect(orderOpportunities([unsupported.job, supported.job], supported.workspace.preferences, now)[0].id).toBe("supported");
    expect(supported.result().recommendable).toBe(unsupported.result().recommendable);
  });

  it("does not let half of the requirements satisfy a strict match minimum", () => {
    const candidate = setup();
    candidate.workspace.preferences.essentialMatch = 85;
    candidate.job.requirements.push(...["scope", "outcomes"].map((id) => ({
      id, text: `Own ${id}`, skills: [], essential: true, hard: false,
    })));
    candidate.assess();
    expect(candidate.job.assessment!.fitEvaluation!.assessedRequired).toBe(2);
    expect(candidate.job.assessment!.fitEvaluation!.totalRequired).toBe(4);
    expect(candidate.result().recommendable).toBe(false);
    expect(candidate.result().rankScore).toBe(50);
  });

  it("accepts complete semantic evaluation without skill tags", () => {
    const candidate = setup({
      requirements: [
        {
          id: "scope",
          text: "Build operational tools",
          skills: [],
          essential: true,
          hard: false,
        },
      ],
    });
    candidate.job.assessment = assessOpportunity(
      candidate.job,
      candidate.workspace.profile,
      candidate.workspace.preferences,
      now,
      [
        {
          requirementId: "scope",
          requirement: "Build operational tools",
          essential: true,
          status: "matched",
          evidenceIds: ["demo-e1"],
          explanation: "Built an internal operations application.",
        },
      ],
    );
    expect(candidate.result().score).toBe(100);
    expect(candidate.result().recommendable).toBe(true);
    expect(candidate.job.assessment.fitEvaluation?.method).toBe("semantic");
  });

  it("does not let common skills certify specialist or leadership experience", () => {
    for (const title of [
      "Embedded Linux Senior Software Engineer",
      "Principal Software Engineer",
    ]) {
      const candidate = setup({ title });
      expect(candidate.job.assessment!.essentialScore).toBe(100);
      expect(candidate.result().score).toBeNull();
      expect(candidate.result().recommendable).toBe(false);
      expect(candidate.result().reason).toContain("not established");
    }
  });

  it("checks essential specialty experience even under a generalist title", () => {
    const candidate = setup();
    candidate.job.requirements.push({
      id: "embedded",
      text: "Build embedded firmware and kernel drivers with TypeScript tooling",
      skills: ["TypeScript"],
      essential: true,
      hard: false,
    });
    candidate.assess();
    expect(candidate.job.assessment!.essentialScore).toBe(100);
    expect(candidate.result().recommendable).toBe(false);
    expect(candidate.result().score).toBeNull();
    expect(candidate.result().reason).toContain("embedded");
  });

  it("does not substitute common skills for an unconfirmed mandatory credential", () => {
    const candidate = setup();
    candidate.workspace.preferences.essentialMatch = 70;
    candidate.job.requirements.push({
      id: "license",
      text: "Must hold a professional engineering license and use TypeScript",
      skills: ["TypeScript"],
      essential: true,
      hard: true,
    });
    candidate.assess();
    expect(candidate.job.assessment!.essentialScore).toBe(83);
    expect(candidate.result().recommendable).toBe(false);
  });

  it.each([
    [
      "Must hold a professional engineering license",
      "Licensed professional engineer, license PE-12345.",
      "certification",
    ],
    [
      "A computer science degree is required",
      "Bachelor of Science degree in computer science.",
      "education",
    ],
    [
      "A computer science degree or equivalent professional experience",
      "Built and maintained software applications for an operations team.",
      "experience",
    ],
  ] as const)(
    "accepts semantically supported credentials or stated alternatives: %s",
    (text, evidenceText, category) => {
      const candidate = setup({
        requirements: [
          { id: "credential", text, skills: [], essential: true, hard: true },
        ],
      });
      candidate.workspace.profile.cache!.facts!.evidence.push({
        id: "credential-proof",
        text: evidenceText,
        skills: [],
        category,
        verified: true,
        role: "",
        company: "",
        period: "",
      });
      candidate.job.assessment = assessOpportunity(
        candidate.job,
        candidate.workspace.profile,
        candidate.workspace.preferences,
        now,
        [
          {
            requirementId: "credential",
            requirement: text,
            essential: true,
            status: "matched",
            evidenceIds: ["credential-proof"],
            explanation: "The cited verified CV evidence meets this condition.",
          },
        ],
      );
      expect(candidate.job.assessment.matches[0].status).toBe("matched");
      expect(candidate.result().recommendable).toBe(true);
      expect(candidate.result().question).toBeUndefined();
    },
  );

  it("rejects semantic credential claims backed only by unrelated skill evidence", () => {
    const text =
      "Must hold a professional engineering license and use TypeScript";
    const candidate = setup({
      requirements: [
        {
          id: "license",
          text,
          skills: ["TypeScript"],
          essential: true,
          hard: true,
        },
      ],
    });
    candidate.job.assessment = assessOpportunity(
      candidate.job,
      candidate.workspace.profile,
      candidate.workspace.preferences,
      now,
      [
        {
          requirementId: "license",
          requirement: text,
          essential: true,
          status: "matched",
          evidenceIds: ["demo-e1"],
          explanation: "The model overstated related skills as a license.",
        },
      ],
    );
    expect(candidate.job.assessment.matches[0].status).toBe("partial");
    expect(candidate.result().recommendable).toBe(false);
  });

  it("does not confuse software licenses or API authorization with personal credentials", () => {
    const candidate = setup({
      requirements: [
        {
          id: "software",
          text: "Implement API authorization and manage open-source licenses using TypeScript",
          skills: ["TypeScript"],
          essential: true,
          hard: true,
        },
      ],
    });
    expect(candidate.job.assessment!.matches[0].status).toBe("matched");
    expect(candidate.result().recommendable).toBe(true);
  });

  it("retains tenure questions when the required experience otherwise fits", () => {
    const candidate = setup();
    candidate.workspace.preferences.essentialMatch = 70;
    candidate.job.requirements.push({
      id: "years",
      text: "At least 5 years of TypeScript experience",
      skills: ["TypeScript"],
      essential: true,
      hard: true,
    });
    candidate.assess();
    expect(candidate.result().recommendable).toBe(true);
    expect(candidate.result().question).toContain("5 years");
  });

  it("requires applied specialty evidence", () => {
    const candidate = setup({
      title: "Embedded Linux Senior Software Engineer",
    });
    candidate.workspace.profile.cache!.facts!.evidence.push({
      id: "embedded",
      text: "Developed embedded firmware and kernel drivers.",
      skills: ["Linux"],
      category: "skills",
      verified: true,
      role: "",
      company: "",
      period: "",
    });
    candidate.assess();
    expect(candidate.result().recommendable).toBe(false);
    candidate.workspace.profile.cache!.facts!.evidence.at(-1)!.category =
      "experience";
    candidate.assess();
    expect(candidate.result().recommendable).toBe(true);
  });

  it("lets a semantic assessment establish transferable leadership scope", () => {
    const candidate = setup({
      title: "Principal Software Engineer",
      requirements: [
        {
          id: "leadership",
          text: "Lead delivery of technical architecture",
          skills: [],
          essential: true,
          hard: false,
        },
      ],
    });
    candidate.job.assessment = assessOpportunity(
      candidate.job,
      candidate.workspace.profile,
      candidate.workspace.preferences,
      now,
      [
        {
          requirementId: "leadership",
          requirement: "Lead delivery of technical architecture",
          essential: true,
          status: "matched",
          evidenceIds: ["demo-e2"],
          explanation:
            "The verified work demonstrates the requested technical ownership.",
        },
      ],
    );
    expect(candidate.job.assessment.fitEvaluation?.concerns).toEqual([]);
    expect(candidate.result().recommendable).toBe(true);
  });

  it("does not let a rejected semantic match establish leadership scope", () => {
    const candidate = setup({
      title: "Principal Software Engineer",
      requirements: [{
        id: "leadership",
        text: "Lead architecture with a required professional certification",
        skills: ["React"], essential: true, hard: true,
      }],
    });
    candidate.job.assessment = assessOpportunity(
      candidate.job, candidate.workspace.profile, candidate.workspace.preferences, now,
      [{
        requirementId: "leadership",
        requirement: candidate.job.requirements[0].text,
        essential: true, status: "matched", evidenceIds: ["demo-e1"],
        explanation: "An overstated match against unrelated application experience.",
      }],
    );
    expect(candidate.job.assessment.matches[0].status).toBe("partial");
    expect(candidate.job.assessment.fitEvaluation!.concerns).toContain(
      "The role's leadership scope is not established in your CV.",
    );
  });

  it("keeps unrelated and explicitly lower-seniority roles out", () => {
    expect(setup({ title: "Civil Engineer" }).result().recommendable).toBe(
      false,
    );
    const candidate = setup({ title: "Junior Software Engineer" });
    candidate.workspace.preferences.roles = ["Senior Software Engineer"];
    candidate.assess();
    expect(candidate.result().recommendable).toBe(false);
    expect(candidate.result().reason).toContain("seniority");
  });

  it("uses freshness and industry only to break practical-fit ties", () => {
    const strong = setup({ id: "strong", publishedAt: "2026-07-01T12:00:00Z" });
    const weak = setup({
      id: "weak",
      description: "Developer tools. Fully remote worldwide.",
    });
    weak.job.requirements[0].skills = ["Rust"];
    weak.assess();
    expect(
      orderOpportunities(
        [weak.job, strong.job],
        strong.workspace.preferences,
        now,
      )[0].id,
    ).toBe("strong");
    const fresh = setup({ id: "fresh" });
    expect(
      orderOpportunities(
        [strong.job, fresh.job],
        strong.workspace.preferences,
        now,
      )[0].id,
    ).toBe("fresh");
  });

  it("does not fill a shortlist with unsupported jobs at a relaxed minimum", () => {
    const candidate = setup();
    candidate.workspace.preferences.essentialMatch = 0;
    candidate.job.requirements.forEach((req) => {
      req.skills = ["Rust"];
    });
    candidate.assess();
    expect(candidate.result().recommendable).toBe(false);
  });

  it("stamps current metadata and accepts legacy snapshots", () => {
    const candidate = setup();
    expect(candidate.job.assessment!.preferencesFingerprint).toBe(
      preferencesFingerprint(candidate.workspace.preferences),
    );
    expect(candidate.job.assessment!.rulesVersion).toBe(
      ASSESSMENT_RULES_VERSION,
    );
    const {
      fitEvaluation,
      preferencesFingerprint: _fingerprint,
      ...legacy
    } = candidate.job.assessment!;
    expect(AssessmentSchema.parse(legacy).fitEvaluation).toBeUndefined();
  });
});
