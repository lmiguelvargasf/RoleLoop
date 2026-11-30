import {
  assessGeography,
  normalizeCountry,
  type GeographyAssessment,
} from "../domain/geography.js";
import { matchesTargetRole } from "./discovery.js";
import {
  employerMarketPriority,
  exceptionalPublishedSalary,
  payLocationNeedsConfirmation,
  type JobPriority,
} from "./job-priority.js";
import type { Opportunity, Preferences } from "./types.js";

export const JOB_RECOMMENDATION_RULES_VERSION = 16;

export function unknownCompanyCountry(value: string): boolean {
  return ["", "unknown", "unspecified", "not specified", "to confirm"].includes(
    value.trim().toLowerCase(),
  );
}

export function credentialCondition(text: string): {
  kind:
    | "degree"
    | "license"
    | "clearance"
    | "citizenship"
    | "authorization"
    | "certification";
  acceptsExperience: boolean;
} | null {
  if (
    /\bdegree\b/i.test(text) &&
    !/\bdegree of (?:autonomy|freedom|complexity|responsibility)\b/i.test(text)
  )
    return {
      kind: "degree",
      acceptsExperience:
        /\b(?:equivalent|comparable)\b.{0,70}\bexperience\b/i.test(text),
    };
  const patterns = [
    ["clearance", /\b(?:security )?clearance\b/i],
    ["citizenship", /\bcitizen(?:ship)?\b/i],
    ["authorization", /\bwork authori[sz]ation\b|\bauthori[sz]ed to work\b/i],
    ["license", /\blicen[sc](?:e|ed)\b/i],
    ["certification", /\bcertification|\bcertified\b/i],
  ] as const;
  for (const [kind, pattern] of patterns) {
    if (!pattern.test(text)) continue;
    if (
      kind === "license" &&
      /\b(?:software|open[ -]source) licen[sc]|\blicen[sc]ed software\b/i.test(
        text,
      )
    )
      continue;
    return { kind, acceptsExperience: false };
  }
  return null;
}
const geographyCache = new WeakMap<
  Opportunity,
  {
    country: string;
    location: string;
    description: string;
    remoteScope: Opportunity["remoteScope"];
    title: string;
    timezones: Opportunity["sourceTimezoneRestrictions"];
    value: GeographyAssessment;
  }
>();

function currentGeography(
  opportunity: Opportunity,
  preferences: Preferences,
): GeographyAssessment {
  const assessment = opportunity.assessment;
  const saved = assessment?.geography;
  // Bootstrap refreshes derived assessments before returning the collection.
  // Reusing that result avoids parsing every long listing again on each poll.
  if (
    saved &&
    assessment!.rulesVersion >= JOB_RECOMMENDATION_RULES_VERSION &&
    normalizeCountry(saved.workingCountry) ===
      normalizeCountry(preferences.country)
  )
    return {
      status: saved.status,
      blockers: saved.status === "excluded" ? saved.reasons : [],
      unknowns: saved.status === "excluded" ? [] : saved.reasons,
    };
  const cached = geographyCache.get(opportunity);
  if (
    cached &&
    cached.country === preferences.country &&
    cached.location === opportunity.location &&
    cached.description === opportunity.description &&
    cached.remoteScope === opportunity.remoteScope &&
    cached.title === opportunity.title &&
    cached.timezones === opportunity.sourceTimezoneRestrictions
  )
    return cached.value;
  const value = assessGeography(opportunity, preferences.country);
  geographyCache.set(opportunity, {
    country: preferences.country,
    location: opportunity.location,
    description: opportunity.description,
    remoteScope: opportunity.remoteScope,
    title: opportunity.title,
    timezones: opportunity.sourceTimezoneRestrictions,
    value,
  });
  return value;
}

function geographyQuestion(geography: GeographyAssessment, workingCountry: string) {
  const timezoneReason = /UTC offsets|time.zone|working hours/i;
  const timezoneIssue = geography.unknowns.find((reason) => timezoneReason.test(reason));
  if (
    geography.status === "review" &&
    (!timezoneIssue || geography.unknowns.some((reason) => !timezoneReason.test(reason)))
  ) {
    return workingCountry
      ? `Confirm hiring from ${workingCountry}.`
      : "Set your working country to check hiring eligibility.";
  }
  if (timezoneIssue?.includes("UTC offsets"))
    return "Check that the UTC offset at your work location is on the employer’s list.";
  if (timezoneIssue)
    return "Confirm that you can work the hours or time-zone overlap the employer requires.";
}

export type JobRecommendation = JobPriority & {
  recommendable: boolean;
  group: "ready" | "verify" | null;
  reason: string;
  question?: string;
  fitLabel: string;
  /** Assessed required-qualification coverage, never a hiring probability. */
  score: number | null;
  /** Internal practical-fit ordering; intentionally not shown as a percentage. */
  rankScore: number;
  /** Preferred qualifications break required-fit ties; never bypass a minimum. */
  preferredScore: number;
};

/** Display only complete, evidence-based required-qualification scores. */
export function requiredQualificationFit(
  opportunity: Opportunity,
): Pick<JobRecommendation, "score" | "fitLabel"> {
  const assessment = opportunity.assessment;
  const quality = assessment?.fitEvaluation;
  const required = opportunity.requirements.filter(
    (requirement) => requirement.essential,
  );
  const complete =
    quality?.status === "complete" &&
    quality.method === "semantic" &&
    !quality.failureReason &&
    quality.assessedRequired === required.length &&
    quality.totalRequired === required.length &&
    !opportunity.descriptionTruncated &&
    !opportunity.requirementsTruncated &&
    required.length > 0;
  const score = complete ? assessment!.essentialScore : null;
  const fitLabel = complete
    ? "Required match"
    : quality?.failureReason
      ? "Evaluation failed"
      : !required.length
        ? "Requirements unavailable"
        : opportunity.descriptionTruncated
          ? "Incomplete job description"
          : opportunity.requirementsTruncated
            ? "Incomplete requirements"
            : "Needs AI evaluation";
  return { score, fitLabel };
}

/** Shared by server ordering and the browser. Requires no Node-only imports. */
export function recommendationForJob(
  opportunity: Opportunity,
  preferences: Preferences,
): JobRecommendation {
  const assessment = opportunity.assessment;
  const quality = assessment?.fitEvaluation;
  const required = opportunity.requirements.filter(
    (requirement) => requirement.essential,
  );
  const { score, fitLabel } = requiredQualificationFit(opportunity);
  const complete = score !== null;
  const marketPriority = employerMarketPriority(opportunity);
  const result: JobRecommendation = {
    ...marketPriority,
    recommendable: false,
    group: null,
    reason:
      "Your experience has not been evaluated against the required qualifications.",
    fitLabel,
    score,
    rankScore: -100,
    preferredScore: 0,
  };
  if (opportunity.kind !== "job") return result;

  const geography = currentGeography(opportunity, preferences);
  const missingSalary = opportunity.salaryMin === null && opportunity.salaryMax === null;
  const salaryExcluded = missingSalary && preferences.missingSalary === "exclude";
  if (
    geography.status === "excluded" ||
    salaryExcluded ||
    assessment?.recommendation === "excluded" ||
    assessment?.blockers.length
  ) {
    return {
      ...result,
      fitLabel: complete ? fitLabel : "Excluded by criteria",
      reason:
        geography.blockers[0] ||
        assessment?.blockers[0] ||
        (salaryExcluded ? "Your salary policy excludes undisclosed pay." : "Outside your current preferences."),
      rankScore: -200,
    };
  }
  if (
    !matchesTargetRole(
      opportunity.title,
      preferences.roles,
      opportunity.company,
    )
  )
    return {
      ...result,
      fitLabel: complete ? fitLabel : "Outside target roles",
      reason: "The role is outside your selected career targets.",
      rankScore: -150,
    };
  if (quality?.concerns?.length)
    return { ...result, reason: quality.concerns[0], rankScore: -50 };
  if (!assessment || !quality || !quality.assessedRequired || !required.length)
    return result;

  const assessed = required.filter(
    (requirement) =>
      quality.method === "semantic" || requirement.skills.length > 0,
  );
  const matches = assessed.map((requirement) =>
    assessment.matches.find((match) => match.requirementId === requirement.id),
  );
  const supported = matches.filter(
    (match) =>
      match && match.status !== "missing" && match.evidenceIds.length > 0,
  );
  const coverage = required.length
    ? (matches.reduce(
        (total, match) =>
          total +
          (match?.evidenceIds.length
            ? match.status === "matched"
              ? 1
              : match.status === "partial"
                ? 0.5
                : 0
            : 0),
        0,
      ) /
        required.length) *
      100
    : 0;
  const completeness = Math.min(1, quality.assessedRequired / required.length);
  // Partial parsing may identify a promising role, but cannot imply a complete
  // evaluation or outrank an equally strong, thoroughly assessed role.
  const fit = complete ? score! : Math.min(75, coverage);
  const preferred = opportunity.requirements.filter(
    (requirement) => !requirement.essential,
  );
  const preferredScore = preferred.length
    ? (preferred.reduce((total, requirement) => {
        const match = assessment.matches.find(
          (entry) => entry.requirementId === requirement.id,
        );
        return (
          total +
          (match?.evidenceIds.length
            ? match.status === "matched"
              ? 1
              : match.status === "partial"
                ? 0.5
                : 0
            : 0)
        );
      }, 0) /
        preferred.length) *
      100
    : 0;
  const mandatoryGap = required.some((requirement) => {
    const match = assessment.matches.find(
      (entry) => entry.requirementId === requirement.id,
    );
    // Tenure can be a reasonable confirmation question. Required credentials
    // and legal conditions cannot be substituted with unrelated common skills.
    const credential = credentialCondition(requirement.text);
    return (
      (requirement.hard && match?.status === "missing") ||
      (credential &&
        !credential.acceptsExperience &&
        match?.status !== "matched")
    );
  });
  const condition = assessment.unknowns.find((unknown) =>
    /^(Confirm this stated condition independently:|Mandatory requirement not confirmed:)/.test(
      unknown,
    ),
  );
  const salaryIssue = assessment.unknowns.find((unknown) =>
    /salary|compensation|pay-period/i.test(unknown),
  );
  const workingCountry = preferences.country.trim() || "your working country";
  const payVariesByLocation =
    !missingSalary && payLocationNeedsConfirmation(opportunity.description, preferences.country);
  const salaryQuestion = payVariesByLocation
    ? `Confirm the salary range available in ${workingCountry}.`
    : missingSalary
      ? "Salary is undisclosed. Ask the employer for the range."
      : salaryIssue;
  const countryQuestion = geographyQuestion(geography, preferences.country.trim());
  const missingEssential =
    quality.assessedRequired === required.length
      ? required.find((requirement) =>
          assessment.matches.some(
            (match) =>
              match.requirementId === requirement.id &&
              match.status === "missing",
          ),
        )
      : undefined;
  // Complete semantic comparisons cover all required qualifications in order.
  const unresolvedEssential = complete && required.find((_, index) =>
    matches[index]?.status !== "matched" || !matches[index]?.evidenceIds.length,
  );
  const experienceQuestion = missingEssential
    ? `Required experience not evidenced: ${missingEssential.text.replace(/[.!]$/, "")}.`
    : unresolvedEssential
      ? `Check your experience against this requirement: ${unresolvedEssential.text}`
      : undefined;
  const checkDate = preferences.dateMode === "strict" &&
    (!opportunity.publishedAt || assessment.unknowns.some((unknown) =>
      /posting date|publication timestamp/i.test(unknown),
    ));
  const question =
    countryQuestion ||
    condition ||
    experienceQuestion ||
    salaryQuestion ||
    (preferences.companyCountry.trim() &&
      (assessment.unknowns.some((unknown) => /headquarters/i.test(unknown)) ||
        unknownCompanyCountry(opportunity.companyCountry))
      ? `Confirm the employer is based in one of your target countries (${preferences.companyCountry}).`
      : undefined) ||
    (checkDate ? "Confirm the original posting date falls within your search window." : undefined) ||
    (opportunity.descriptionTruncated || opportunity.requirementsTruncated
      ? "Check the full posting for requirements missing from the saved listing."
      : undefined) ||
    (quality.failureReason ? "Retry the fit evaluation to check the required experience." : undefined) ||
    (!complete
      ? quality.method === "skills"
        ? "Review the required experience; this comparison uses skill tags."
        : "Review the remaining required experience."
      : undefined);
  const recommendable =
    opportunity.stage !== "archived" &&
    !mandatoryGap &&
    supported.length > 0 &&
    (complete
      ? score! >= preferences.essentialMatch
      : coverage >= preferences.essentialMatch && completeness >= 0.5);
  const exceptionalFit =
    recommendable &&
    score !== null &&
    score >= 90 &&
    geography.status === "eligible" &&
    quality.assessedRequired === required.length &&
    supported.length === required.length &&
    !quality.failureReason &&
    !condition &&
    !salaryIssue;
  const exceptionalSalary = exceptionalFit
    ? exceptionalPublishedSalary(opportunity, preferences)
    : null;
  const priority: JobPriority =
    exceptionalSalary === null || score === null
      ? marketPriority
      : {
          priority: "dream_job",
          priorityReason: `${Math.round(score)}% required match and a published base salary starting at USD ${exceptionalSalary.toLocaleString("en-US")} per year.`,
          prioritySource: null,
        };
  const firstSupport =
    supported.find(
      (match) =>
        match?.status === "matched" &&
        required.some(
          (requirement) =>
            requirement.id === match.requirementId &&
            requirement.skills.length > 0,
        ),
    ) ||
    supported.find((match) => match?.status === "matched") ||
    supported[0];
  const firstSentence = (text: string) => text.split(/(?<=[.!?])\s+/)[0];
  const summary =
    quality.method === "semantic" && assessment.fitSummary
      ? firstSentence(assessment.fitSummary)
      : undefined;
  const requirement =
    firstSupport &&
    firstSentence(firstSupport.requirement).replace(/[.!]$/, "");
  return {
    ...priority,
    recommendable,
    group: recommendable ? (question ? "verify" : "ready") : null,
    reason:
      summary && summary.length <= 350
        ? summary
        : requirement
          ? `${firstSupport?.status === "matched" ? "Your experience supports" : "Your experience partly supports"}: ${requirement}.`
          : "The required experience is not supported by your CV.",
    question,
    fitLabel,
    score,
    rankScore:
      fit -
      (geography.status === "review" ? 12 : 0) -
      (condition ? 6 : 0) -
      (salaryIssue ? 2 : 0) -
      (mandatoryGap ? 20 : 0),
    preferredScore,
  };
}
