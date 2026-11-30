import {
  externalHimalayasApplicationUrl,
  himalayasJobGuid,
  type HimalayasApplicationResult,
} from "../shared/himalayas-application.js";
import { isExpiredFeedListing } from "../shared/opportunity-views.js";
import type { Opportunity } from "../shared/types.js";
import {
  getHimalayasApplyLink,
  HimalayasApplyAuthorizationError,
} from "./himalayas-apply.js";
import {
  cachedHimalayasLink,
  disconnectHimalayas,
  himalayasAccessToken,
  himalayasConnectionId,
  saveHimalayasLink,
  startHimalayasLogin,
} from "./himalayas-oauth.js";

const pending = new Map<string, Promise<HimalayasApplicationResult>>();

function listingGuid(opportunity: Opportunity) {
  const guid = himalayasJobGuid(opportunity);
  if (!guid)
    throw Object.assign(new Error("Choose a Himalayas job."), {
      statusCode: 400,
    });
  return guid;
}

/** Reading a saved link must never call the provider or update its application tracker. */
export async function savedEmployerLink(
  userId: string,
  opportunity: Opportunity,
) {
  const guid = listingGuid(opportunity);
  if (isExpiredFeedListing(opportunity)) return null;
  return (
    externalHimalayasApplicationUrl(opportunity.url) ??
    (await cachedHimalayasLink(userId, guid))
  );
}

export async function requestEmployerLink(
  userId: string,
  opportunity: Opportunity,
  appOrigin: string,
): Promise<HimalayasApplicationResult> {
  const guid = listingGuid(opportunity);
  if (isExpiredFeedListing(opportunity))
    return {
      kind: "unavailable",
      message: "This Himalayas listing has expired.",
    };
  const external = externalHimalayasApplicationUrl(opportunity.url);
  if (external) return { kind: "link", url: external };
  const connect = async () => ({
    kind: "connect" as const,
    ...(await startHimalayasLogin(userId, appOrigin)),
  });
  const connectionId = await himalayasConnectionId(userId);
  if (!connectionId) return connect();
  const key = JSON.stringify([userId, connectionId, guid]);
  const previous = pending.get(key);
  if (previous) return previous;
  const lookup = (async (): Promise<HimalayasApplicationResult> => {
    const cached = await cachedHimalayasLink(userId, guid, connectionId);
    if (cached) return { kind: "link", url: cached };
    const token = await himalayasAccessToken(userId, connectionId);
    if (!token) return connect();
    try {
      const result = await getHimalayasApplyLink(guid, token);
      if ((await himalayasConnectionId(userId)) !== connectionId)
        return {
          kind: "unavailable",
          message: "Your Himalayas connection changed. Request the link again.",
        };
      if (result.kind === "link")
        await saveHimalayasLink(userId, connectionId, guid, result.url);
      return result;
    } catch (error) {
      if (!(error instanceof HimalayasApplyAuthorizationError)) throw error;
      await disconnectHimalayas(userId, token);
      return connect();
    }
  })();
  pending.set(key, lookup);
  try {
    return await lookup;
  } finally {
    pending.delete(key);
  }
}
