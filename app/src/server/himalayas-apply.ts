import { z } from "zod";
import {
  externalHimalayasApplicationUrl,
  himalayasJobSlugs,
  type HimalayasApplicationResult,
} from "../shared/himalayas-application.js";

const endpoint = "https://mcp.himalayas.app/mcp";
const responseLimit = 256 * 1024;
const fallback =
  "Himalayas did not return an employer application link. Open the Himalayas listing to continue.";
const quota =
  "Himalayas’ application-link limit has been reached. Open the Himalayas listing to continue.";
const unavailable = (message = fallback) => ({
  kind: "unavailable" as const,
  message,
});

export class HimalayasApplyAuthorizationError extends Error {
  constructor() {
    super(
      "Reconnect your Himalayas account to get the employer application link.",
    );
  }
}

const Envelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.literal(1),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
  result: z
    .object({
      isError: z.boolean().optional(),
      structuredContent: z.record(z.string(), z.unknown()).optional(),
      content: z.array(
        z.object({ type: z.string(), text: z.string().optional() }),
      ),
    })
    .optional(),
});

async function readReply(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > responseLimit) return;
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  // The stateless MCP endpoint serves JSON-RPC envelopes as JSON or SSE.
  const payloads = raw.startsWith("{")
    ? [raw]
    : raw
        .split(/\r?\n\r?\n/)
        .map((event) =>
          event
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n"),
        )
        .filter(Boolean);
  const replies = payloads
    .map((data) => Envelope.safeParse(JSON.parse(data)))
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []));
  return replies.length === 1 ? replies[0] : undefined;
}

function applicationLabel(label: string) {
  const words = label.replace(/^\P{L}+|\P{L}+$/gu, "").trim();
  return /^(?:(?:your |the )?(?:employer['’]s )?application (?:url|link|form)(?: for .+)?|(?:to )?apply(?: (?:here|now|url|link|for .+|to .+|on .+))?)$/i.test(
    words,
  );
}

function markdownLinks(text: string, links: Set<string>) {
  // Himalayas also returns Markdown. Accept a link only when it stands alone
  // as the reply or has an application label. Keep the URL itself untouched.
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let previous = "";
  for (const line of lines) {
    const markdown = /\[([^\]]+)\]\((https:\/\/\S+)\)$/i.exec(line);
    if (markdown) {
      if (applicationLabel(markdown[1])) links.add(markdown[2]);
      previous = "";
      continue;
    }
    const target = /^(.*?)<?(https:\/\/[^\s<>]+)>?$/i.exec(line);
    if (target) {
      const label = target[1].trim();
      if (
        (label && applicationLabel(label)) ||
        (!label && (lines.length === 1 || applicationLabel(previous)))
      )
        links.add(target[2]);
    }
    previous = line;
  }
}

function providerFallback(text: string) {
  // Remove URLs before interpreting human-readable status. An employer can
  // legitimately host their application at a path such as /screening/questions.
  text = text.replace(/https?:\/\/\S+/gi, "");
  if (
    /screening[_ ]required|screen(?:ed)?[-_ ]out|screening questions\s*:|(?:answer|complete|requires?)\b[^.\n]{0,50}\bscreening questions|screening_answers/i.test(
      text,
    )
  )
    return unavailable(
      "Continue on Himalayas to review the employer’s screening requirements.",
    );
  if (
    /limit (?:has been )?(?:reached|exceeded)|(?:reached|exceeded) .{0,45}limit|too many requests|rate_limited|quota_exhausted/i.test(
      text,
    )
  )
    return unavailable(quota);
  if (
    /job (?:is |has )?(?:closed|expired)|no longer (?:open|available)|job_not_found|^\s*(?:closed|expired|not_found)\s*$/i.test(
      text,
    )
  )
    return unavailable(
      "This listing may have closed. Check its status on Himalayas.",
    );
}

type LinkResult = Exclude<HimalayasApplicationResult, { kind: "connect" }>;

function toolResult(
  result: NonNullable<z.infer<typeof Envelope>["result"]>,
): LinkResult {
  const records = result.structuredContent ? [result.structuredContent] : [];
  const prose: string[] = [];
  for (const item of result.content) {
    if (item.type !== "text" || !item.text) continue;
    const text = item.text.trim();
    if (text.startsWith("{")) {
      // MCP tools may put their structured response in a serialized text block.
      records.push(z.record(z.string(), z.unknown()).parse(JSON.parse(text)));
    } else {
      prose.push(text);
    }
  }

  const body = prose.join("\n");
  const reason = providerFallback(body);
  if (reason) return reason;
  const links = new Set<string>();
  for (const record of records) {
    const status = [record.status, record.error, record.message]
      .filter((field) => typeof field === "string")
      .join(" ");
    const block = providerFallback(status);
    if (block) return block;
    if (
      record.error ||
      record.success === false ||
      record.ok === false ||
      record.screening_required === true ||
      (Array.isArray(record.screening_questions) &&
        record.screening_questions.length)
    )
      return unavailable();
    for (const [key, value] of Object.entries(record)) {
      if (
        /^(?:app|apply|application)_?(?:url|link)$/i.test(key) &&
        typeof value === "string"
      )
        links.add(value);
    }
  }
  if (result.isError) return unavailable();
  markdownLinks(body, links);
  const [link] = links;
  const url = links.size === 1 ? externalHimalayasApplicationUrl(link) : null;
  return url ? { kind: "link", url } : unavailable();
}

/** Call only after the user chooses to apply. Himalayas records successful link requests in their tracker. */
export async function getHimalayasApplyLink(
  guid: string,
  accessToken: string,
): Promise<LinkResult> {
  const slugs = himalayasJobSlugs(guid);
  if (!slugs)
    return unavailable("This opportunity has no valid Himalayas listing.");
  if (!accessToken || /[^\x21-\x7e]/.test(accessToken))
    throw new HimalayasApplyAuthorizationError();
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "get_apply_link",
          arguments: slugs,
        },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw new HimalayasApplyAuthorizationError();
      return unavailable(response.status === 429 ? quota : fallback);
    }
    const reply = await readReply(response);
    if (reply?.error?.code === -32001)
      throw new HimalayasApplyAuthorizationError();
    if (reply?.error)
      return providerFallback(reply.error.message) ?? unavailable();
    return reply?.result ? toolResult(reply.result) : unavailable();
  } catch (error) {
    if (error instanceof HimalayasApplyAuthorizationError) throw error;
    return unavailable();
  }
}
