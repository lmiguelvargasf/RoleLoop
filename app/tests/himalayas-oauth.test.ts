import { createHash, randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { appDir, settings } from "../src/server/config.js";
import {
  cachedHimalayasLink,
  completeHimalayasLogin,
  disconnectHimalayas,
  hasHimalayasConnection,
  himalayasAccessToken,
  himalayasConnectionId,
  saveHimalayasLink,
  startHimalayasLogin,
} from "../src/server/himalayas-oauth.js";

const ids: string[] = [];
function user() {
  const id = randomUUID();
  ids.push(id);
  return id;
}
const token = (access: string, refresh?: string, expires = 3600) =>
  Response.json({
    access_token: access,
    refresh_token: refresh,
    expires_in: expires,
    token_type: "Bearer",
  });
const network = () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
async function connect(
  id: string,
  fetch: ReturnType<typeof network>,
  expires = 3600,
) {
  fetch.mockResolvedValueOnce(Response.json({ client_id: "public-roleloop" }));
  const auth = new URL((await startHimalayasLogin(id)).authorizationUrl);
  fetch.mockResolvedValueOnce(token("access", "refresh", expires));
  await completeHimalayasLogin(
    id,
    "one-use-code",
    auth.searchParams.get("state")!,
  );
  return (await himalayasConnectionId(id))!;
}
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await Promise.all(
    ids
      .splice(0)
      .map((id) =>
        rm(resolve(appDir, ".local/himalayas", id + ".json"), { force: true }),
      ),
  );
});

it("binds the public client's loopback callback, PKCE verifier and one-use state to the initiating account", async () => {
  const fetch = network();
  const owner = user(),
    other = user();
  const appOrigin = `http://localhost:${settings.apiPort}`;
  await expect(
    startHimalayasLogin(owner, "https://example.test"),
  ).rejects.toThrow("locally");
  fetch.mockResolvedValueOnce(Response.json({ client_id: "public-roleloop" }));
  const auth = new URL(
    (await startHimalayasLogin(owner, appOrigin)).authorizationUrl,
  );
  const state = auth.searchParams.get("state")!;
  expect(auth.origin + auth.pathname).toBe(
    "https://mcp.himalayas.app/authorize",
  );
  expect(auth.searchParams.get("resource")).toBe(
    "https://mcp.himalayas.app/mcp",
  );
  expect(auth.searchParams.get("scope")).toBe("read_jobs write_jobs");
  expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
  const redirectUri = appOrigin + "/himalayas/callback";
  expect(auth.searchParams.get("redirect_uri")).toBe(redirectUri);
  const [registration, options] = fetch.mock.calls[0];
  expect(registration).toBe("https://mcp.himalayas.app/oauth/register");
  expect(options?.redirect).toBe("error");
  expect(JSON.parse(String(options?.body))).toMatchObject({
    token_endpoint_auth_method: "none",
    redirect_uris: [redirectUri],
  });
  await expect(completeHimalayasLogin(other, "code", state)).rejects.toThrow(
    "new Himalayas sign-in",
  );
  await expect(completeHimalayasLogin(owner, "code", "wrong")).rejects.toThrow(
    "new Himalayas sign-in",
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockResolvedValueOnce(token("secret", "refresh"));
  await completeHimalayasLogin(owner, "code", state);
  const [url, init] = fetch.mock.calls[1];
  const exchange = new URLSearchParams(String(init?.body));
  expect(url).toBe("https://mcp.himalayas.app/oauth/token");
  expect(init?.redirect).toBe("error");
  expect(Object.fromEntries(exchange)).toMatchObject({
    client_id: "public-roleloop",
    redirect_uri: redirectUri,
    code: "code",
    grant_type: "authorization_code",
    resource: "https://mcp.himalayas.app/mcp",
  });
  expect(
    createHash("sha256")
      .update(exchange.get("code_verifier")!)
      .digest("base64url"),
  ).toBe(auth.searchParams.get("code_challenge"));
  expect(
    (await stat(resolve(appDir, ".local/himalayas", owner + ".json"))).mode &
      0o777,
  ).toBe(0o600);
  expect(await himalayasAccessToken(owner)).toBe("secret");
  expect(await himalayasAccessToken(other)).toBeNull();
  await expect(completeHimalayasLogin(owner, "code", state)).rejects.toThrow(
    "new Himalayas sign-in",
  );
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("shares an unexpired sign-in across job tabs and starts fresh after it expires", async () => {
  vi.useFakeTimers();
  const id = user(),
    fetch = network();
  fetch.mockResolvedValueOnce(Response.json({ client_id: "public-roleloop" }));
  const [first, second] = await Promise.all([
    startHimalayasLogin(id),
    startHimalayasLogin(id),
  ]);
  expect(first.authorizationUrl).toBe(second.authorizationUrl);
  const original = new URL(first.authorizationUrl);
  vi.advanceTimersByTime(10 * 60 * 1000);
  await expect(
    completeHimalayasLogin(id, "code", original.searchParams.get("state")!),
  ).rejects.toThrow("new Himalayas sign-in");
  const replacement = new URL((await startHimalayasLogin(id)).authorizationUrl);
  expect(replacement.searchParams.get("state")).not.toBe(
    original.searchParams.get("state"),
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await hasHimalayasConnection(id)).toBe(false);
});

it("serializes concurrent refreshes, retains credentials on outages and drops a revoked grant", async () => {
  vi.useFakeTimers();
  const id = user(),
    fetch = network();
  const connection = await connect(id, fetch, 10);
  fetch.mockResolvedValueOnce(
    Response.json({ error: "server_error" }, { status: 503 }),
  );
  await expect(himalayasAccessToken(id)).rejects.toThrow("token exchange");
  expect(await himalayasConnectionId(id)).toBe(connection);
  fetch.mockResolvedValueOnce(token("rotated", "rotated-refresh"));
  expect(
    await Promise.all([himalayasAccessToken(id), himalayasAccessToken(id)]),
  ).toEqual(["rotated", "rotated"]);
  expect(fetch).toHaveBeenCalledTimes(4);
  await disconnectHimalayas(id, "access");
  expect(await himalayasAccessToken(id, connection)).toBe("rotated");
  vi.advanceTimersByTime(3600 * 1000);
  fetch.mockResolvedValueOnce(
    Response.json({ error: "invalid_grant" }, { status: 400 }),
  );
  expect(await himalayasAccessToken(id)).toBeNull();
  const body = new URLSearchParams(String(fetch.mock.calls.at(-1)?.[1]?.body));
  expect(body.get("refresh_token")).toBe("rotated-refresh");
  expect(await hasHimalayasConnection(id)).toBe(false);
});

it("keeps recently resolved links private to the current connection, including after reconnect or disconnect", async () => {
  vi.useFakeTimers();
  const id = user(),
    other = user(),
    fetch = network();
  const connection = await connect(id, fetch);
  const guid = "https://himalayas.app/companies/acme/jobs/architect";
  const href = "https://jobs.example.test/architect";
  await Promise.all([
    saveHimalayasLink(id, connection, guid, href),
    saveHimalayasLink(id, connection, guid + "-2", href + "-2"),
  ]);
  expect(await cachedHimalayasLink(id, guid)).toBe(href);
  expect(await cachedHimalayasLink(id, guid + "-2")).toBe(href + "-2");
  expect(await cachedHimalayasLink(other, guid)).toBeNull();
  vi.advanceTimersByTime(24 * 3600 * 1000);
  expect(await cachedHimalayasLink(id, guid)).toBeNull();
  await saveHimalayasLink(id, connection, guid, href);
  const signIn = new URL((await startHimalayasLogin(id)).authorizationUrl);
  fetch.mockResolvedValueOnce(token("new-account", "new-refresh"));
  await completeHimalayasLogin(
    id,
    "new-code",
    signIn.searchParams.get("state")!,
  );
  await saveHimalayasLink(id, connection, guid, href);
  expect(await himalayasAccessToken(id, connection)).toBeNull();
  expect(await cachedHimalayasLink(id, guid)).toBeNull();
  expect(await himalayasConnectionId(id)).not.toBe(connection);
  const latest = (await himalayasConnectionId(id))!;
  await saveHimalayasLink(id, latest, guid, href);
  fetch.mockRejectedValueOnce(new Error("Himalayas is offline"));
  await disconnectHimalayas(id);
  const [revocation, init] = fetch.mock.calls.at(-1)!;
  expect(revocation).toBe("https://mcp.himalayas.app/oauth/token");
  expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
    token: "new-refresh",
    token_type_hint: "refresh_token",
    client_id: "public-roleloop",
  });
  await saveHimalayasLink(id, latest, guid, href);
  expect(await cachedHimalayasLink(id, guid)).toBeNull();
  expect(await himalayasAccessToken(id)).toBeNull();
});
