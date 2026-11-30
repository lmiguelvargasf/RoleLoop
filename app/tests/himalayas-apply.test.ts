import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getHimalayasApplyLink,
  HimalayasApplyAuthorizationError,
} from "../src/server/himalayas-apply.js";

const guid = "https://himalayas.app/companies/acme/jobs/data-engineer";
const token = "example-test-access-token";
const application = "https://careers.acme.com/jobs/abc/apply?source=Himalayas";
const call = () => getHimalayasApplyLink(guid, token);
const message = (text: string) => ({ type: "text", text });
const rpc = (result: unknown) => ({ jsonrpc: "2.0", id: 1, result });
afterEach(() => vi.unstubAllGlobals());

describe("Himalayas account application links", () => {
  it("requests only the chosen role from the fixed MCP endpoint and preserves its employer link", async () => {
    const packet = rpc({
      content: [message(`🔗 **Apply here:** ${application}`)],
    });
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(
          `event: message\r\ndata: ${JSON.stringify(packet)}\r\n\r\n`,
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(call()).resolves.toEqual({ kind: "link", url: application });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://mcp.himalayas.app/mcp");
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(JSON.parse(init.body)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "get_apply_link",
        arguments: { company_slug: "acme", job_slug: "data-engineer" },
      },
    });
  });

  it("decodes Unicode and escaped slug segments from the feed GUID", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json(rpc({ content: [message(application)] })),
      );
    vi.stubGlobal("fetch", fetch);
    await getHimalayasApplyLink(
      "https://himalayas.app/companies/ejemplo.ai/jobs/dise%C3%B1ador?utm_source=api",
      token,
    );
    expect(JSON.parse(fetch.mock.calls[0][1].body).params.arguments).toEqual({
      company_slug: "ejemplo.ai",
      job_slug: "diseñador",
    });
  });

  it("preserves URLs with screening in their path or a signed query string", async () => {
    const url = application + "&next=/screening/questions&token=abc**def";
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json(
            rpc({
              content: [message(`Screening completed.\nApply here: ${url}`)],
            }),
          ),
        ),
    );
    await expect(call()).resolves.toEqual({ kind: "link", url });
  });

  it.each([
    { structuredContent: { application_url: application }, content: [] },
    { content: [message(JSON.stringify({ app_link: application }))] },
    {
      structuredContent: { applyUrl: application },
      content: [message(JSON.stringify({ app_link: application }))],
    },
    { content: [message(application)] },
    { content: [message(`[Apply now](${application})`)] },
    {
      content: [
        message(
          `Apply for Data Engineer at Acme:\n\n${application}\n\nMarked as applied.`,
        ),
      ],
    },
  ])(
    "accepts an unambiguous employer link returned by the tool",
    async (result) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(Response.json(rpc(result))),
      );
      await expect(call()).resolves.toEqual({ kind: "link", url: application });
    },
  );

  it.each([
    { content: [message(`Read the company policy at ${application}`)] },
    { content: [message(`**Apply here:** ${guid}`)] },
    { content: [message("[Company page](https://acme.com)")] },
    {
      content: [
        message(
          `Apply link: ${application}\nApply link: https://other.acme.com/apply`,
        ),
      ],
    },
    {
      content: [
        message(
          `Screening questions: review this page.\nApply here: ${application}`,
        ),
      ],
    },
    {
      content: [message(`Daily limit reached.\nApply here: ${application}`)],
      isError: true,
    },
    { content: [message("Job is closed.")] },
    { content: [message("Apply link: https://user:password@acme.com")] },
    { content: [message("Apply link: javascript:alert(1)")] },
    {
      content: [
        message(
          JSON.stringify({ app_link: "https:careers.acme.com/jobs/abc" }),
        ),
      ],
    },
    {
      content: [
        message(
          JSON.stringify({
            error: "screening_required",
            app_link: application,
          }),
        ),
      ],
    },
    {
      structuredContent: { applyUrl: application },
      content: [
        message(JSON.stringify({ app_link: "https://other.acme.com/apply" })),
      ],
    },
    {
      structuredContent: {
        status: "screening_required",
        application_url: application,
      },
      content: [],
    },
  ])(
    "keeps screening, errors, unsafe or ambiguous links on Himalayas",
    async (result) => {
      const fetch = vi.fn().mockResolvedValue(Response.json(rpc(result)));
      vi.stubGlobal("fetch", fetch);
      await expect(call()).resolves.toMatchObject({ kind: "unavailable" });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("lets the caller reconnect a rejected account token", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32001, message: "Authentication required." },
        }),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(call()).rejects.toBeInstanceOf(
      HimalayasApplyAuthorizationError,
    );
    await expect(call()).rejects.toBeInstanceOf(
      HimalayasApplyAuthorizationError,
    );
  });

  it("never sends the token for an invalid listing or to a redirection target", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const url of [
      guid.replace("himalayas.app", "untrusted.example"),
      guid + "/apply",
      guid + "%2Fother",
      guid + "%3Fother",
      guid + "%00",
      guid + "%",
      guid.replace("https://", "https:"),
      guid.replace("//", "//user@"),
    ])
      await expect(getHimalayasApplyLink(url, token)).resolves.toMatchObject({
        kind: "unavailable",
      });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("offers the listing when requests fail or the provider returns a malformed or unrelated reply", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response("unexpected"))
      .mockResolvedValueOnce(new Response("x".repeat(256 * 1024 + 1)))
      .mockResolvedValueOnce(
        Response.json({ ...rpc({ content: [message(application)] }), id: 2 }),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(call()).resolves.toMatchObject({ kind: "unavailable" });
    await expect(call()).resolves.toMatchObject({
      kind: "unavailable",
      message: expect.stringContaining("limit"),
    });
    for (let i = 0; i < 3; i++)
      await expect(call()).resolves.toMatchObject({ kind: "unavailable" });
  });
});
