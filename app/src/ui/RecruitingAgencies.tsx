import { ArrowUpRight } from "lucide-react";
import { recruitingAgencies } from "../shared/recruiting-agencies";
import "./RecruitingAgencies.css";

export function RecruitingAgencies() {
  return (
    <ul className="recruiting-agencies" aria-label="LATAM recruiting agencies">
      {recruitingAgencies.map((agency) => (
        <li className="recruiting-agency" key={agency.id}>
          <h2>{agency.name}</h2>
          <p>{agency.description}</p>
          <p className="recruiting-agency-model">{agency.hiringModel}</p>
          <div className="button-row recruiting-agency-actions">
            <AgencyLink
              name={agency.name}
              action={agency.candidateAction}
              url={agency.candidateUrl}
            />
            {agency.jobsUrl && agency.jobsAction && (
              <AgencyLink
                name={agency.name}
                action={agency.jobsAction}
                url={agency.jobsUrl}
              />
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

function AgencyLink({
  name,
  action,
  url,
}: {
  name: string;
  action: string;
  url: string;
}) {
  return (
    <a
      className="button secondary"
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${action} (${name}, opens in a new tab)`}
    >
      {action}
      <ArrowUpRight size={13} aria-hidden="true" />
    </a>
  );
}
