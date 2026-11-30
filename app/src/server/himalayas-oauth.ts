import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { appDir, settings } from "./config.js";
import { allowedOrigin } from "./guards.js";

const issuer = "https://mcp.himalayas.app";
const resource = `${issuer}/mcp`;
const scope = "read_jobs write_jobs";
const directory = resolve(appDir, ".local/himalayas");
const pendingLifetime = 10 * 60 * 1000;
const linkLifetime = 24 * 60 * 60 * 1000;
const random = () => randomBytes(32).toString("base64url");

type Client = { clientId: string; redirectUri: string };
type Login = Client & { state: string; verifier: string; expiresAt: number };
type Connection = {
  id: string;
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  links?: { guid: string; url: string; savedAt: number }[];
};
type Account = { client?: Client; pending?: Login; connection?: Connection };
const writes = new Map<string, Promise<unknown>>();

function fileFor(userId: string) {
  return resolve(directory, `${z.uuid().parse(userId)}.json`);
}

async function read(userId: string): Promise<Account> {
  try {
    return JSON.parse(await readFile(fileFor(userId), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

async function save(userId: string, account: Account) {
  const path = fileFor(userId);
  const temp = `${path}.${randomUUID()}.tmp`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(temp, JSON.stringify(account), { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

// The local API owns this integration. Serialize sign-ins, refresh-token
// rotations and disconnects for each user while allowing other users through.
async function exclusive<T>(
  userId: string,
  action: (account: Account) => Promise<T>,
) {
  const run = (writes.get(userId) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => action(await read(userId)));
  writes.set(userId, run);
  try {
    return await run;
  } finally {
    if (writes.get(userId) === run) writes.delete(userId);
  }
}

function failure(message: string, statusCode = 502) {
  return Object.assign(new Error(message), { statusCode });
}

async function post(
  path: "/oauth/register" | "/oauth/token",
  body: URLSearchParams | string,
) {
  return fetch(issuer + path, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type":
        typeof body === "string"
          ? "application/json"
          : "application/x-www-form-urlencoded",
    },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
}

async function register(redirectUri: string): Promise<Client> {
  const response = await post(
    "/oauth/register",
    JSON.stringify({
      client_name: "RoleLoop",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope,
    }),
  );
  const result = z
    .object({ client_id: z.string().min(1) })
    .safeParse(await response.json().catch(() => null));
  if (!response.ok || !result.success)
    throw failure(
      "Himalayas could not register RoleLoop for sign-in. Try again later.",
    );
  return { clientId: result.data.client_id, redirectUri };
}

export async function startHimalayasLogin(
  userId: string,
  appOrigin = settings.appUrl,
) {
  let origin: URL;
  try {
    origin = new URL(appOrigin);
  } catch {
    throw failure("Open RoleLoop locally to connect to Himalayas.", 400);
  }
  if (
    origin.origin !== appOrigin ||
    !allowedOrigin(appOrigin, origin.host, settings.appUrl, settings.apiPort)
  )
    throw failure("Open RoleLoop locally to connect to Himalayas.", 400);
  const redirectUri = `${origin.origin}/himalayas/callback`;
  return exclusive(userId, async (account) => {
    const client =
      account.client?.redirectUri === redirectUri
        ? account.client
        : await register(redirectUri);
    // Two job tabs can request a link before sign-in finishes. Both should
    // lead to the same valid consent flow.
    let pending = account.pending;
    if (
      !pending ||
      pending.redirectUri !== redirectUri ||
      pending.expiresAt <= Date.now()
    ) {
      pending = {
        ...client,
        state: random(),
        verifier: random(),
        expiresAt: Date.now() + pendingLifetime,
      };
      await save(userId, { ...account, client, pending });
    }
    const auth = new URL("/authorize", issuer);
    auth.search = new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: redirectUri,
      scope,
      resource,
      state: pending.state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256")
        .update(pending.verifier)
        .digest("base64url"),
    }).toString();
    return { authorizationUrl: auth.href };
  });
}

const Tokens = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  token_type: z.string().regex(/^bearer$/i),
});

async function exchange(params: URLSearchParams) {
  params.set("resource", resource);
  const response = await post("/oauth/token", params);
  const data = await response.json().catch(() => null);
  if (response.status === 400 && data?.error === "invalid_grant") return null;
  const result = Tokens.safeParse(data);
  if (!response.ok || !result.success)
    throw failure(
      "Himalayas could not complete the token exchange. Try again later.",
    );
  return result.data;
}

export async function completeHimalayasLogin(
  userId: string,
  code: string,
  state: string,
) {
  return exclusive(userId, async (account) => {
    const pending = account.pending;
    if (
      !code ||
      !pending ||
      pending.state !== state ||
      pending.expiresAt <= Date.now()
    )
      throw failure("Start a new Himalayas sign-in from RoleLoop.", 400);
    delete account.pending;
    await save(userId, account);
    const tokens = await exchange(
      new URLSearchParams({
        grant_type: "authorization_code",
        client_id: pending.clientId,
        redirect_uri: pending.redirectUri,
        code,
        code_verifier: pending.verifier,
      }),
    );
    if (!tokens)
      throw failure("The Himalayas sign-in expired. Connect again.", 400);
    account.connection = {
      id: randomUUID(),
      clientId: pending.clientId,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: Date.now() + tokens.expires_in * 1000,
    };
    await save(userId, account);
  });
}

export async function himalayasConnectionId(
  userId: string,
): Promise<string | null> {
  return (await read(userId)).connection?.id ?? null;
}

export async function hasHimalayasConnection(userId: string): Promise<boolean> {
  return (await himalayasConnectionId(userId)) !== null;
}

export async function himalayasAccessToken(
  userId: string,
  expectedConnectionId?: string,
): Promise<string | null> {
  return exclusive(userId, async (account) => {
    const connection = account.connection;
    if (
      !connection ||
      (expectedConnectionId && expectedConnectionId !== connection.id)
    )
      return null;
    if (connection.expiresAt > Date.now() + 30_000)
      return connection.accessToken;
    const tokens =
      connection.refreshToken &&
      (await exchange(
        new URLSearchParams({
          grant_type: "refresh_token",
          client_id: connection.clientId,
          refresh_token: connection.refreshToken,
        }),
      ));
    if (!tokens) {
      if (!connection.refreshToken && connection.expiresAt > Date.now())
        return connection.accessToken;
      delete account.connection;
      await save(userId, account);
      return null;
    }
    account.connection = {
      ...connection,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? connection.refreshToken,
      expiresAt: Date.now() + tokens.expires_in * 1000,
    };
    await save(userId, account);
    return tokens.access_token;
  });
}

export async function disconnectHimalayas(
  userId: string,
  rejectedAccessToken?: string,
) {
  await exclusive(userId, async (account) => {
    if (
      rejectedAccessToken &&
      account.connection?.accessToken !== rejectedAccessToken
    )
      return;
    const connection = account.connection;
    delete account.connection;
    if (!rejectedAccessToken) delete account.pending;
    await save(userId, account);
    if (!rejectedAccessToken && connection) {
      // The issuer advertises the token endpoint for RFC 7009 revocation.
      // Local disconnect succeeds even when the provider is unreachable.
      await post(
        "/oauth/token",
        new URLSearchParams({
          client_id: connection.clientId,
          token: connection.refreshToken ?? connection.accessToken,
          token_type_hint: connection.refreshToken
            ? "refresh_token"
            : "access_token",
        }),
      )
        .then((response) => response.body?.cancel())
        .catch(() => {});
    }
  });
}

export async function cachedHimalayasLink(
  userId: string,
  guid: string,
  expectedConnectionId?: string,
): Promise<string | null> {
  const { connection } = await read(userId);
  if (
    !connection ||
    (expectedConnectionId && connection.id !== expectedConnectionId)
  )
    return null;
  const link = connection.links?.find((link) => link.guid === guid);
  return link && link.savedAt + linkLifetime > Date.now() ? link.url : null;
}

export async function saveHimalayasLink(
  userId: string,
  connectionId: string,
  guid: string,
  url: string,
): Promise<void> {
  await exclusive(userId, async (account) => {
    const connection = account.connection;
    if (!connection || connection.id !== connectionId) return;
    const now = Date.now();
    const remaining = (connection.links ?? []).filter(
      (link) => link.guid !== guid && link.savedAt + linkLifetime > now,
    );
    connection.links = [{ guid, url, savedAt: now }, ...remaining].slice(
      0,
      100,
    );
    await save(userId, account);
  });
}
