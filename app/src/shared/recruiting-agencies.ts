export interface AgencyBoard {
  id: string;
  name: string;
  provider: "ashby" | "lever" | "lupa" | "awana";
  board: string;
  openingsUrl: string;
}

// Public job boards that publish individual requisitions. A board identifies
// the recruiter, not necessarily the end client or its headquarters.
export const agencyBoards: readonly AgencyBoard[] = [
  { id: "lupa-hire", name: "Lupa Hire", provider: "lupa", board: "lupa-hire", openingsUrl: "https://roles.lupahire.com/#job-listings" },
  { id: "awana", name: "Awana", provider: "awana", board: "awana", openingsUrl: "https://jobs.recruitinglm.ai/awana/careers" },
  { id: "silver-dev", name: "Silver.dev", provider: "ashby", board: "silver", openingsUrl: "https://jobs.ashbyhq.com/Silver" },
  { id: "sierra-studio", name: "Sierra Studio", provider: "ashby", board: "sierra-studio", openingsUrl: "https://jobs.ashbyhq.com/sierra-studio" },
  { id: "devsavant", name: "DevSavant", provider: "ashby", board: "devsavant", openingsUrl: "https://jobs.ashbyhq.com/devsavant" },
  { id: "coderio", name: "Coderio", provider: "lever", board: "coderio", openingsUrl: "https://jobs.lever.co/coderio" },
  { id: "blue-coding", name: "Blue Coding", provider: "lever", board: "bluecoding", openingsUrl: "https://jobs.lever.co/bluecoding" },
];
