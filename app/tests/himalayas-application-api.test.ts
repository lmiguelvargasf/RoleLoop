import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appDir } from "../src/server/config.js";
import { buildServer } from "../src/server/index.js";
import { demoOpportunities } from "./fixtures.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/server/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/auth.js")>()),
  authenticate: vi.fn(async (request) => {
    if (!request.headers.authorization)
      throw Object.assign(new Error("Sign in."), { statusCode: 401 });
    return { user: { id: request.headers.authorization.slice(7) } };
  }),
  workspaceAccess: vi.fn(async () => ({ store: { get } })),
}));
const guid = "https://himalayas.app/companies/acme/jobs/senior-engineer";
const destination = "https://jobs.acme.com/positions/123/apply?ref=himalayas";
const opportunity = {
  ...demoOpportunities()[0],
  url: guid + "?utm_source=api",
  source: "himalayas",
  sourceKey: "himalayas:" + guid,
};
const provider = vi.fn<typeof fetch>();
let userId: string, app: Awaited<ReturnType<typeof buildServer>>;
const path = "/api/opportunities/" + opportunity.id + "/employer-application";
const request = (method: "GET" | "POST", url = path, body?: object) =>
  app.inject({
    method,
    url,
    ...(method === "POST" && { payload: body ?? {} }),
    headers: {
      host: "localhost:4310",
      origin: "http://localhost:4310",
      authorization: "Bearer " + userId,
      "x-workspace-id": "current",
    },
  });

beforeEach(async () => {
  userId = randomUUID();
  provider.mockReset();
  vi.stubGlobal("fetch", provider);
  get.mockReset().mockResolvedValue(opportunity);
  app = await buildServer();
});
afterEach(async () => {
  await app.close();
  vi.unstubAllGlobals();
  await rm(resolve(appDir, ".local/himalayas", userId + ".json"), {
    force: true,
  });
});

it("connects on demand, looks up the selected job once, and reopens its link from the signed-in user's cache", async () => {
  expect((await request("GET")).json()).toEqual({ url: null });
  expect(provider).not.toHaveBeenCalled();
  provider.mockResolvedValueOnce(
    Response.json({ client_id: "registered-client" }),
  );
  const connect = (await request("POST")).json();
  expect(connect.kind).toBe("connect");
  const authorize = new URL(connect.authorizationUrl);
  expect(authorize.searchParams.get("redirect_uri")).toBe(
    "http://localhost:4310/himalayas/callback",
  );
  provider.mockResolvedValueOnce(
    Response.json({
      token_type: "Bearer",
      access_token: "account-token",
      expires_in: 3600,
    }),
  );
  const completed = await request("POST", "/api/account/himalayas/complete", {
    state: authorize.searchParams.get("state"),
    code: "one-use-code",
  });
  expect(completed.statusCode, completed.body).toBe(200);
  expect((await request("GET")).json()).toEqual({ url: null });
  expect(provider).toHaveBeenCalledTimes(2);

  provider.mockResolvedValueOnce(
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: destination }] },
    }),
  );
  const results = await Promise.all([request("POST"), request("POST")]);
  for (const result of results)
    expect(result.json()).toEqual({ kind: "link", url: destination });
  expect((await request("GET")).json()).toEqual({ url: destination });
  expect((await request("POST")).json()).toEqual({
    kind: "link",
    url: destination,
  });
  expect(provider).toHaveBeenCalledTimes(3);
  expect(get).toHaveBeenCalledWith("opportunities", opportunity.id);

  expect(
    (await request("POST", "/api/account/himalayas/disconnect")).json(),
  ).toEqual({ connected: false });
  expect((await request("GET")).json()).toEqual({ url: null });
  expect(
    provider.mock.calls.filter(([url]) => String(url).endsWith("/mcp")),
  ).toHaveLength(1);
});

it("uses external feed URLs as supplied, skips expired jobs and rejects unrelated records", async () => {
  get.mockResolvedValueOnce({ ...opportunity, url: destination });
  expect((await request("POST")).json()).toEqual({
    kind: "link",
    url: destination,
  });
  get.mockResolvedValueOnce({
    ...opportunity,
    sourceExpiresAt: "2000-01-01T00:00:00Z",
  });
  expect((await request("POST")).json().kind).toBe("unavailable");
  get.mockResolvedValueOnce(demoOpportunities()[0]);
  expect((await request("POST")).statusCode).toBe(400);
  expect(provider).not.toHaveBeenCalled();
});

it("requires a signed-in workspace and rejects cross-site actions", async () => {
  expect(
    (
      await app.inject({
        method: "GET",
        url: path,
        headers: { host: "localhost:4310" },
      })
    ).statusCode,
  ).toBe(401);
  const blocked = await app.inject({
    method: "POST",
    url: path,
    headers: {
      host: "localhost:4310",
      "sec-fetch-site": "cross-site",
      origin: "https://himalayas.app",
    },
    payload: {},
  });
  expect(blocked.statusCode).toBe(403);
  expect(get).not.toHaveBeenCalled();
  expect(provider).not.toHaveBeenCalled();
});
