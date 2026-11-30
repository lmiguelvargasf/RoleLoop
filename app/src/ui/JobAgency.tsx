import type { Opportunity } from "../shared/types";

export function jobCompanyLabel(job: Opportunity): string {
  return job.agency ? `Recruiting agency · ${job.agency.name}` : job.company;
}

export function AgencyClient({ job }: { job: Opportunity }) {
  if (!job.agency?.clientName) return null;
  return (
    <small className="job-client-name">Client · {job.agency.clientName}</small>
  );
}
