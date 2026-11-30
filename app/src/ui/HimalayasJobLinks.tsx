import { useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import {
  externalHimalayasApplicationUrl,
  himalayasJobGuid,
  type HimalayasApplicationResult,
} from "../shared/himalayas-application";
import { isExpiredFeedListing } from "../shared/opportunity-views";
import type { Opportunity } from "../shared/types";
import { api, safeUrl, write } from "./api";

function Link({ href, label }: { href: string; label: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="text-link">
      {label}
      <ArrowUpRight size={14} aria-hidden="true" />
    </a>
  );
}

function EmployerApplication({ jobId }: { jobId: string }) {
  const [result, setResult] = useState<HimalayasApplicationResult>();
  const [busy, setBusy] = useState(false);
  const requested = useRef(false);
  const hintId = useId();
  const path = `/opportunities/${encodeURIComponent(jobId)}/employer-application`;

  useEffect(() => {
    const controller = new AbortController();
    api<{ url: string | null }>(path, { signal: controller.signal })
      .then(({ url }) => {
        if (
          !controller.signal.aborted &&
          !requested.current &&
          url &&
          externalHimalayasApplicationUrl(url)
        )
          setResult({ kind: "link", url });
      })
      .catch(() => {
        // The original listing and explicit lookup remain available.
      });
    return () => controller.abort();
  }, [path]);

  async function requestLink() {
    requested.current = true;
    setBusy(true);
    try {
      const response = await write<HimalayasApplicationResult>(path);
      if (
        (response.kind === "link" &&
          !externalHimalayasApplicationUrl(response.url)) ||
        (response.kind === "connect" && !safeUrl(response.authorizationUrl))
      )
        throw new Error("Himalayas returned an invalid link.");
      setResult(response);
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError"))
        setResult({
          kind: "unavailable",
          message:
            error instanceof Error
              ? error.message
              : "Couldn’t get the employer application link.",
        });
    } finally {
      setBusy(false);
    }
  }

  if (result?.kind === "link")
    return <Link href={result.url} label="Open employer application" />;

  return (
    <div className="himalayas-application-lookup">
      <p className="muted" id={hintId}>
        Requesting the link marks this job as applied in your Himalayas tracker.
      </p>
      <button
        type="button"
        className="button"
        disabled={busy}
        onClick={() => void requestLink()}
        aria-describedby={hintId}
      >
        {busy ? "Getting employer link…" : "Get employer application link"}
      </button>
      {result?.kind === "connect" && (
        <p role="status">
          <Link href={result.authorizationUrl} label="Connect Himalayas" /> then
          return here and request the link again.
        </p>
      )}
      {result?.kind === "unavailable" && <p role="status">{result.message}</p>}
    </div>
  );
}

/** Compare destinations without ever rewriting the URL used for Apply. */
function listingDestination(value: string) {
  const url = new URL(value);
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_.*|ref|referrer)$/i.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return url.href;
}

export function HimalayasJobLinks({ job }: { job: Opportunity }) {
  const guid = himalayasJobGuid(job);
  const listing = safeUrl(job.sourceAttributionUrl ?? guid ?? "");
  const application = safeUrl(job.url);
  const direct = externalHimalayasApplicationUrl(job.url);
  const hosted =
    application &&
    /^https:\/\/(?:[a-z0-9-]+\.)*himalayas\.app\//i.test(application);
  const sameListing =
    hosted &&
    listing &&
    listingDestination(application) === listingDestination(listing);
  return (
    <div className="himalayas-job-links">
      <div className="button-row">
        {(direct || hosted) && (
          <Link
            href={job.url}
            label={direct ? "Apply directly" : "Apply via Himalayas"}
          />
        )}
        {listing && !sameListing && (
          <Link href={listing} label="View on Himalayas" />
        )}
      </div>
      {guid && hosted && !isExpiredFeedListing(job) && (
        <EmployerApplication key={job.id} jobId={job.id} />
      )}
    </div>
  );
}
