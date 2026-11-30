type EmployerBoardLead = {
  name: string;
  boardUrl: string;
  careersUrl?: string;
  headquarters?: { country: string; source: string };
  priorityForLatinAmerica?: boolean;
};

// Official employer boards checked on 2026-11-29. Keep the rotating boards
// interleaved by provider. Priority affects check order, not job eligibility.
export const employerBoardLeads: readonly EmployerBoardLead[] = [
  {
    name: "Distru",
    boardUrl: "https://jobs.lever.co/distru",
    careersUrl: "https://www.distru.com/careers",
  },
  {
    name: "Supabase",
    boardUrl: "https://jobs.ashbyhq.com/supabase",
    careersUrl: "https://supabase.com/careers",
  },
  {
    name: "Coderio",
    boardUrl: "https://jobs.lever.co/coderio",
    careersUrl: "https://www.coderio.com/contact/careers-enquiry/",
    headquarters: {
      country: "United States",
      source: "https://www.coderio.com/contact/",
    },
  },
  {
    name: "Savvy Wealth",
    boardUrl: "https://jobs.ashbyhq.com/savvy",
    careersUrl: "https://www.savvywealth.com/careers",
  },
  {
    name: "Traackr",
    boardUrl: "https://jobs.lever.co/traackr",
  },
  {
    name: "Whippy",
    boardUrl: "https://jobs.ashbyhq.com/whippy",
  },
  {
    name: "Toptal",
    boardUrl: "https://jobs.lever.co/toptal",
    careersUrl: "https://www.toptal.com/careers",
  },
  {
    name: "DevSavant",
    boardUrl: "https://jobs.ashbyhq.com/devsavant",
  },
  {
    name: "Luxury Presence",
    boardUrl: "https://jobs.lever.co/luxurypresence",
    careersUrl: "https://www.luxurypresence.com/careers/open-positions/",
  },
  {
    name: "Trust Wallet",
    boardUrl: "https://jobs.ashbyhq.com/trust-wallet",
    careersUrl: "https://trustwallet.com/careers",
  },
  {
    name: "Blue Coding",
    boardUrl: "https://jobs.lever.co/bluecoding",
    careersUrl: "https://www.bluecoding.com/join-our-team",
  },
  {
    name: "Worldly",
    boardUrl: "https://jobs.ashbyhq.com/worldly",
    careersUrl: "https://worldly.io/careers/",
    headquarters: {
      country: "United States",
      source: "https://worldly.io/privacy-policy/",
    },
  },
  {
    name: "Muttdata",
    boardUrl: "https://jobs.lever.co/muttdata",
    careersUrl: "https://www.muttdata.ai/culture",
  },
  {
    name: "Wagmo",
    boardUrl: "https://jobs.ashbyhq.com/wagmo",
    careersUrl: "https://wagmo.io/careers",
    headquarters: { country: "United States", source: "https://wagmo.io/careers" },
    priorityForLatinAmerica: true,
  },
  {
    name: "fal",
    boardUrl: "https://jobs.ashbyhq.com/fal-ai",
    careersUrl: "https://fal.ai/careers",
    headquarters: { country: "United States", source: "https://fal.ai/careers" },
    priorityForLatinAmerica: true,
  },
];
