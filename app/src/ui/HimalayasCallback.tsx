import { useEffect, useState } from "react";
import type { AuthConfig } from "../shared/types.js";
import { api, setApiContext, write } from "./api";
import { getAuthClient } from "./auth-client";

// Start once before rendering, including under React StrictMode. Clear the
// OAuth query before initializing Supabase, which also handles login URLs.
export async function finishHimalayasLogin() {
  const query = new URLSearchParams(location.search);
  history.replaceState(null, "", location.pathname);
  if (query.has("error"))
    throw new Error("Himalayas sign-in was declined or interrupted.");
  const code = query.get("code"),
    state = query.get("state");
  if (
    !code ||
    !state ||
    (query.has("iss") && query.get("iss") !== "https://mcp.himalayas.app")
  )
    throw new Error(
      "This sign-in link is incomplete. Start again from the job in RoleLoop.",
    );
  const config = await api<AuthConfig>("/auth/config");
  const client = getAuthClient(config.supabaseUrl, config.anonKey);
  const {
    data: { session },
  } = await client.auth.getSession();
  if (!session)
    throw new Error(
      "Sign in to RoleLoop in the original tab, then request the employer link again.",
    );
  setApiContext({
    token: session.access_token,
    userId: session.user.id,
    workspaceId: null,
  });
  await write("/account/himalayas/complete", { code, state });
}

export function HimalayasCallback({
  completion,
}: {
  completion: Promise<string>;
}) {
  const [message, setMessage] = useState("Finishing Himalayas sign-in…");
  useEffect(() => {
    let active = true;
    void completion.then((result) => {
      if (active) setMessage(result);
    });
    return () => {
      active = false;
    };
  }, [completion]);
  return (
    <main className="page form-page">
      <header className="page-heading">
        <h1>Himalayas connection</h1>
      </header>
      <p role="status">{message}</p>
    </main>
  );
}
