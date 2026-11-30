import {
  assessOpportunity,
  ASSESSMENT_RULES_VERSION,
  localDay,
  opportunityFingerprint,
  orderOpportunities,
  preferencesFingerprint,
  profileFingerprint,
} from "../domain/rules.js";
import { matchesTargetRole } from "../shared/discovery.js";
import { recommendationForJob } from "../shared/job-recommendations.js";
import { similarJobKey } from "../shared/today.js";
import {
  AssessmentSchema,
  careerFacts,
  type Assessment,
  type Opportunity,
  type Preferences,
  type Run,
  type Workspace,
} from "../shared/types.js";
import { fetchAgencyOpenings } from "./agency-sources.js";
import { assessWithAI, FIT_PROMPT_VERSION } from "./fit.js";
import type { WorkspaceStore } from "./store.js";

const SHORTLIST_LIMIT = 5;
const EVALUATION_LIMIT = 20;
const shortlistKey = "agency-shortlist";
type AgencyFit = {
  sourceKey: string;
  fingerprint: string;
  at: number;
  assessment: Assessment;
};

export async function readAgencyShortlist(
  store: WorkspaceStore,
): Promise<string[] | undefined> {
  const saved = await store.runtime<{ ids?: unknown }>(shortlistKey);
  return Array.isArray(saved?.ids) &&
    saved.ids.every((id) => typeof id === "string")
    ? saved.ids
    : undefined;
}

function cleanJobUrl(link: string): string {
  try {
    const url = new URL(link);
    if (["jobs.ashbyhq.com", "jobs.lever.co"].includes(url.hostname)) {
      // A public requisition and its application form identify the same job.
      url.pathname = url.pathname.replace(
        /^(\/[^/]+\/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})(?:\/(?:application|apply))?\/?$/i,
        "$1",
      );
    }
    for (const key of [...url.searchParams.keys()])
      if (key.startsWith("utm_")) url.searchParams.delete(key);
    return url.href;
  } catch {
    return "";
  }
}

function listingKeys(job: Opportunity): string[] {
  return [job.sourceKey, cleanJobUrl(job.url), similarJobKey(job)].filter(Boolean);
}

function trackedOrArchivedKeys(jobs: Opportunity[]) {
  return new Set(
    jobs
      .filter(
        (job) =>
          job.kind === "job" && (job.application || job.stage === "archived"),
      )
      .flatMap(listingKeys),
  );
}

function available(job: Opportunity) {
  return (
    job.kind === "job" &&
    !job.application &&
    job.stage !== "archived" &&
    (!job.sourceExpiresAt || Date.parse(job.sourceExpiresAt) > Date.now())
  );
}

export function agencyShortlistIds(
  ids: string[],
  jobs: Opportunity[],
  preferences: Preferences,
): string[] {
  if (!ids.length) return [];
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const seen = trackedOrArchivedKeys(jobs);
  return ids
    .filter((id) => {
      const job = byId.get(id);
      if (
        !job?.agency ||
        !available(job) ||
        !recommendationForJob(job, preferences).recommendable
      )
        return false;
      const keys = listingKeys(job);
      if (keys.some((key) => seen.has(key))) return false;
      keys.forEach((key) => seen.add(key));
      return true;
    })
    .slice(0, SHORTLIST_LIMIT);
}

export async function searchAgencyRoles(
  store: WorkspaceStore,
  workspace: Workspace,
  run: Run,
  summary: NonNullable<Run["summary"]>,
  progress: (amount: number, message: string) => Promise<void>,
): Promise<string> {
  const { preferences, profile } = workspace;
  if (
    !preferences.roles.some((role) => role.trim()) ||
    !preferences.country.trim()
  )
    throw new Error(
      "Set your target roles and working country in Search preferences, then search agency roles.",
    );
  if (!careerFacts(profile)?.evidence.some((entry) => entry.verified))
    throw new Error(
      "Upload your CV and wait for its experience to finish processing before searching agency roles.",
    );

  const initialProfile = profileFingerprint(profile);
  const initialPreferences = preferencesFingerprint(preferences);
  async function checkPreferences() {
    const current = await store.getWorkspace();
    if (
      profileFingerprint(current.profile) !== initialProfile ||
      preferencesFingerprint(current.preferences) !== initialPreferences
    )
      throw new Error(
        "Your CV or search preferences changed. Search agency roles again for your updated profile.",
      );
  }

  const context = { runId: run.id, category: "search" as const };
  await progress(10, "Checking recruiting agency boards for open roles");
  const [boards, saved, previousIds] = await Promise.all([
    fetchAgencyOpenings(preferences),
    store.listAllOpportunities(),
    readAgencyShortlist(store),
  ]);
  summary.sourcesChecked = boards.length;
  const failedBoards = new Set(
    boards.filter((board) => board.error).map((board) => board.agencyId),
  );
  summary.sourcesFailed = failedBoards.size;
  const unreadListings = new Set(
    boards.flatMap((board) => (board.unreadUrls ?? []).map(cleanJobUrl)).filter(Boolean),
  );
  const conflicts = { hiringLocation: 0, salary: 0 };
  const scan: NonNullable<typeof summary.agencyScan> = {
    boards: boards.map((board) => ({
      id: board.agencyId,
      name: board.label,
      ...(board.error ? {} : { openings: board.jobs.length }),
      ...(board.unreadUrls?.length ? { unread: board.unreadUrls.length } : {}),
    })),
    titleMatches: 0,
    eligible: 0,
    conflicts,
  };
  summary.agencyScan = scan;
  for (const board of boards) {
    const issue = board.error || board.warning;
    if (issue)
      await store.event(
        `${board.label}: ${issue}`,
        "warning",
        undefined,
        context,
      );
  }
  run.summary = summary;
  if (!boards.length || failedBoards.size === boards.length) {
    await store.save("runs", run);
    throw new Error(
      "All agency boards were unavailable. Your previous shortlist was kept. Retry the agency search.",
    );
  }
  const bySource = new Map(
    saved
      .filter((job) => job.kind === "job")
      .map((job) => [job.sourceKey, job]),
  );
  const byUrl = new Map(
    saved
      .filter((job) => job.kind === "job" && cleanJobUrl(job.url))
      .map((job) => [cleanJobUrl(job.url), job]),
  );
  const skipped = trackedOrArchivedKeys(saved);
  const candidates: Opportunity[] = [];
  const seen = new Set<string>();
  for (const board of boards) {
    for (const listing of board.jobs) {
      if (!listing.agency) continue;
      const existing =
        bySource.get(listing.sourceKey) ?? byUrl.get(cleanJobUrl(listing.url));
      const retainedClient =
        board.agencyId === "silver-dev" &&
        board.warning &&
        existing?.agency?.id === board.agencyId &&
        !listing.agency.clientName
          ? existing.agency.clientName
          : undefined;
      const opening = retainedClient
        ? {
            ...listing,
            company: retainedClient,
            agency: { ...listing.agency, clientName: retainedClient },
          }
        : listing;
      if (!matchesTargetRole(opening.title, preferences.roles, opening.company))
        continue;
      scan.titleMatches++;
      if (!available(opening) || (existing && !available(existing))) continue;
      const keys = listingKeys(opening);
      if (keys.some((key) => skipped.has(key) || seen.has(key))) continue;
      // A feed can link to the original ATS posting. Keep its source and identity.
      const job =
        existing && existing.sourceKey !== opening.sourceKey
          ? {
              ...opening,
              id: existing.id,
              sourceKey: existing.sourceKey,
              source: existing.source,
              sourceId: existing.sourceId,
              companyId: existing.companyId,
              sourceAttributionUrl: existing.sourceAttributionUrl,
              sourceExpiresAt:
                opening.sourceExpiresAt ?? existing.sourceExpiresAt,
            }
          : { ...opening, id: existing?.id ?? opening.id };
      const assessment = assessOpportunity(job, profile, preferences);
      if (assessment.blockers.length) {
        if (assessment.geography?.status === "excluded") conflicts.hiringLocation++;
        if (assessment.blockers.some((reason) => /\bsalar(?:y|ies)\b/i.test(reason)))
          conflicts.salary++;
        continue;
      }
      keys.forEach((key) => seen.add(key));
      candidates.push({ ...job, assessment });
    }
  }

  scan.eligible = candidates.length;
  const now = new Date();
  const ranked = orderOpportunities(
    candidates,
    preferences,
    now,
    "sourceKey",
  ).slice(0, EVALUATION_LIMIT);
  const [cached, lastScan] = await Promise.all([
    store.runtimeMany<{ fingerprint: string; at: number }>(
      ranked.map((job) => `fit:${job.id}`),
    ),
    store.runtime<{ entries?: AgencyFit[] }>("agency-fit-cache"),
  ]);
  const agencyFits = new Map(
    (Array.isArray(lastScan?.entries) ? lastScan.entries : [])
      .filter(
        (entry) =>
          entry && AssessmentSchema.safeParse(entry.assessment).success,
      )
      .map((entry) => [entry.sourceKey, entry]),
  );
  const nextFits: AgencyFit[] = [];
  const savedById = new Map(saved.map((job) => [job.id, job]));
  const fitKey = (job: Opportunity) =>
    `${FIT_PROMPT_VERSION}:${opportunityFingerprint(job)}:${initialProfile}:${initialPreferences}:${store.actorUserId ?? "api"}`;
  const evaluated: Opportunity[] = [];
  const failedKeys = new Set<string>();
  for (let offset = 0; offset < ranked.length; offset += 3) {
    await progress(
      30 + Math.floor((50 * offset) / ranked.length),
      `Checking CV fit for agency roles (${offset}/${ranked.length})`,
    );
    await Promise.all(
      ranked.slice(offset, offset + 3).map(async (job) => {
        const previous = savedById.get(job.id);
        const fingerprint = fitKey(job);
        const agencyFit = agencyFits.get(job.sourceKey);
        const scanFit =
          agencyFit?.fingerprint === fingerprint ? agencyFit : undefined;
        const fit = scanFit ?? cached.get(`fit:${job.id}`);
        try {
          const previousAssessment =
            scanFit?.assessment ?? previous?.assessment;
          const canReuse =
            previousAssessment?.fitEvaluation?.method === "semantic" &&
            previousAssessment.rulesVersion === ASSESSMENT_RULES_VERSION &&
            fit?.fingerprint === fingerprint &&
            now.getTime() >= fit.at &&
            now.getTime() - fit.at < 86400000 &&
            localDay(new Date(previousAssessment.evaluatedAt)) ===
              localDay(new Date());
          const assessment = canReuse
            ? previousAssessment
            : await assessWithAI(job, workspace, store.actorUserId);
          if (assessment.fitEvaluation?.failureReason) {
            // A local-only match can start a first shortlist. While retrying,
            // keep prior verified results ahead of a failed model fallback.
            if (!previousIds?.length) evaluated.push({ ...job, assessment });
            throw new Error(assessment.fitEvaluation.failureReason);
          }
          evaluated.push({ ...job, assessment });
          if (assessment.fitEvaluation?.method === "semantic")
            nextFits.push({
              sourceKey: job.sourceKey,
              fingerprint,
              assessment,
              at: canReuse ? fit.at : now.getTime(),
            });
        } catch (error) {
          listingKeys(job).forEach((key) => failedKeys.add(key));
          summary.evaluationFailures = (summary.evaluationFailures ?? 0) + 1;
          await store.event(
            `${job.company} · ${job.title}: ${error instanceof Error ? error.message : "Fit evaluation unavailable."}`,
            "warning",
            previous?.id,
            { ...context, category: "evaluation" },
          );
        }
      }),
    );
  }
  summary.evaluated = evaluated.length;
  const withoutRequirements = evaluated.filter(
    (job) => !job.requirements.some((item) => item.essential),
  ).length;
  if (withoutRequirements) scan.withoutRequirements = withoutRequirements;
  await checkPreferences();
  await progress(85, "Saving the best matching agency roles");
  const selected: string[] = [];
  const latest = await store.listAllOpportunities();
  const trackedNow = trackedOrArchivedKeys(latest);
  for (const job of orderOpportunities(
    evaluated,
    preferences,
    now,
    "sourceKey",
  )) {
    if (selected.length >= SHORTLIST_LIMIT) break;
    if (
      listingKeys(job).some((key) => trackedNow.has(key)) ||
      !recommendationForJob(job, preferences).recommendable
    )
      continue;
    const { opportunity: imported, created } =
      await store.importOpportunityWithStatus(job);
    if (
      !available(imported) ||
      opportunityFingerprint(imported) !== opportunityFingerprint(job)
    )
      continue;
    const assessed = await store.saveDerivedOpportunity(imported, {
      ...imported,
      stage: ["drafted", "approved", "tested"].includes(imported.stage)
        ? imported.stage
        : job.assessment?.recommendation === "ready"
          ? "ready"
          : "review",
      assessment: job.assessment,
      updatedAt: new Date(
        Math.max(Date.now(), Date.parse(imported.updatedAt) + 1),
      ).toISOString(),
    });
    if (
      !assessed?.agency ||
      !available(assessed) ||
      !recommendationForJob(assessed, preferences).recommendable
    )
      continue;
    if (
      assessed.assessment?.fitEvaluation?.method === "semantic" &&
      !assessed.assessment.fitEvaluation.failureReason
    )
      await store.setRuntime(`fit:${assessed.id}`, {
        fingerprint: fitKey(assessed),
        at: Date.now(),
      });
    selected.push(assessed.id);
    if (created) summary.newOpportunities++;
    else summary.existingOpportunities++;
  }
  await checkPreferences();
  // Interrupted searches cannot erase the last published shortlist. On a
  // partial scan, retain eligible prior rows only for the unavailable source
  // or evaluation. Healthy boards can legitimately return no matches.
  const partial = !!(summary.sourcesFailed || summary.evaluationFailures || unreadListings.size);
  const previousToKeep = partial
    ? (previousIds ?? []).filter((id) => {
        const job = savedById.get(id);
        return (
          job?.agency &&
          (failedBoards.has(job.agency.id) ||
            unreadListings.has(cleanJobUrl(job.url)) ||
            listingKeys(job).some((key) => failedKeys.has(key)))
        );
      })
    : [];
  const ids = agencyShortlistIds(
    [...selected, ...previousToKeep],
    await store.listAllOpportunities(),
    preferences,
  );
  await store.setRuntime("agency-fit-cache", { entries: nextFits });
  await store.setRuntime(shortlistKey, { ids });
  scan.shortlisted = ids.length;
  run.outcome = partial ? "partial" : "success";
  const retained = ids.filter((id) => !selected.includes(id)).length;
  const result = ids.length
    ? `${ids.length} agency ${ids.length === 1 ? "role matches" : "roles match"} your profile${retained ? ` · ${retained} from the previous shortlist` : ""}`
    : "No open agency roles matched your CV and search preferences";
  const message = partial
    ? `${result} · some sources or evaluations need retry`
    : result;
  await store.save("runs", run);
  await store.event(
    message,
    partial ? "warning" : "success",
    undefined,
    context,
  );
  return message;
}
