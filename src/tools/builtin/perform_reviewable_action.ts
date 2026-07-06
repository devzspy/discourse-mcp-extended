import { z } from "zod";
import type { RegisterFn } from "../types.js";
import { jsonResponse, jsonError, rateLimit, isZodError, zodError } from "../../util/json_response.js";
import { requireWriteAccess } from "../../util/access.js";

export const registerPerformReviewableAction: RegisterFn = (server, ctx, opts) => {
  if (!opts.allowWrites) return;

  const schema = z.object({
    reviewable_id: z.number().int().positive().describe("Reviewable ID, from discourse_list_reviewables"),
    action_id: z
      .string()
      .min(1)
      .describe(
        "Action id to perform, e.g. approve_post, reject_post, agree_and_hide, agree_and_keep, disagree, ignore, delete. " +
          "Use the `actions` array returned by discourse_list_reviewables for the specific reviewable."
      ),
    version: z
      .number()
      .int()
      .min(0)
      .describe("Reviewable version, from discourse_list_reviewables (prevents acting on stale data)"),
    reject_reason: z.string().max(2000).optional().describe("Reason sent to the user, used by revise_and_reject_post"),
    revise_feedback: z.string().max(2000).optional().describe("Feedback message sent to the user, used by revise_and_reject_post"),
  });

  server.registerTool(
    "discourse_perform_reviewable_action",
    {
      title: "Perform Reviewable Action",
      description:
        "Approve, reject, or otherwise act on an item in the review queue (as seen at /review). " +
        "Call discourse_list_reviewables first to find the reviewable_id, version, and valid action ids for the item. " +
        "Returns JSON with success, updated statuses, and created_post_id/created_post_topic_id when a queued post is approved.",
      inputSchema: schema.shape,
    },
    async (args, _extra) => {
      try {
        const { reviewable_id, action_id, version, reject_reason, revise_feedback } = schema.parse(args);

        const accessError = requireWriteAccess(ctx.siteState, opts.allowWrites);
        if (accessError) return accessError;

        await rateLimit("reviewable_action");

        const { client } = ctx.siteState.ensureSelectedSite();

        const payload: Record<string, unknown> = { version };
        if (reject_reason !== undefined) {
          payload.revise_reason = reject_reason;
          payload.revise_custom_reason = reject_reason;
        }
        if (revise_feedback !== undefined) payload.revise_feedback = revise_feedback;

        const data = (await client.put(
          `/review/${encodeURIComponent(String(reviewable_id))}/perform/${encodeURIComponent(action_id)}.json`,
          payload
        )) as any;

        return jsonResponse({
          success: data?.success ?? true,
          reviewable_id,
          action_id,
          version: data?.version ?? null,
          created_post_id: data?.created_post_id ?? null,
          created_post_topic_id: data?.created_post_topic_id ?? null,
          reviewable_updates: data?.reviewable_updates ?? null,
        });
      } catch (e: unknown) {
        if (isZodError(e)) return zodError(e);
        const err = e as any;
        const status = err?.status || err?.response?.status;
        const body = err?.body || err?.response?.body;

        if (status === 403) {
          return jsonError("Permission denied: admin/moderator access required to perform review actions", { status });
        }
        if (status === 409) {
          return jsonError(
            "Conflict: this reviewable was already updated (version mismatch). Re-fetch it with discourse_list_reviewables to get the latest version.",
            { status }
          );
        }
        if (status === 422) {
          const errors = body?.errors || err?.message;
          return jsonError(`Validation failed: ${Array.isArray(errors) ? errors.join(", ") : errors}`, {
            status,
            body,
          });
        }

        const details: Record<string, unknown> = {};
        if (status) details.status = status;
        if (body) details.body = body;
        return jsonError(`Failed to perform reviewable action: ${err?.message || String(e)}`, Object.keys(details).length > 0 ? details : undefined);
      }
    }
  );
};
