import { z } from "zod";
import type { RegisterFn } from "../types.js";
import { jsonResponse, jsonError, paginatedResponse } from "../../util/json_response.js";
import { requireAdminAccess } from "../../util/access.js";

// Discourse's review queue uses a fixed page size (ReviewablesController::PER_PAGE)
const REVIEW_PAGE_SIZE = 10;
const EXCERPT_LIMIT = 500;

const STATUS_NAMES: Record<number, string> = {
  0: "pending",
  1: "approved",
  2: "rejected",
  3: "ignored",
  4: "deleted",
};

function truncate(text: string | null | undefined, limit: number): string | null {
  if (!text) return null;
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

/**
 * Discourse side-loads created_by/target_created_by users and topics at the top level of
 * /review.json (keyed by id) instead of nesting them in each reviewable.
 */
function transformReviewable(raw: any, usersById: Map<number, any>, topicsById: Map<number, any>) {
  const createdBy = usersById.get(raw.created_by_id);
  const targetCreatedBy = usersById.get(raw.target_created_by_id);
  const topic = raw.topic_id ? topicsById.get(raw.topic_id) : undefined;

  const payload = raw.payload || {};
  const title = payload.title || topic?.title || raw.fancy_title || null;
  const excerpt = truncate(payload.raw || raw.raw || null, EXCERPT_LIMIT);

  // bundled_actions groups the valid perform() action ids for this specific reviewable/site/version.
  const actions: string[] = Array.isArray(raw.bundled_actions)
    ? raw.bundled_actions.flatMap((bundle: any) =>
        Array.isArray(bundle?.actions)
          ? bundle.actions.map((a: any) => a?.id).filter((id: unknown): id is string => typeof id === "string")
          : []
      )
    : [];

  return {
    id: raw.id,
    type: raw.type,
    status: STATUS_NAMES[raw.status] ?? String(raw.status),
    score: raw.score ?? 0,
    created_at: raw.created_at ?? null,
    topic_id: raw.topic_id ?? null,
    category_id: raw.category_id ?? null,
    post_id: raw.post_id ?? null,
    target_user_id: raw.user_id ?? null,
    created_by: createdBy?.username ?? null,
    target_created_by: targetCreatedBy?.username ?? null,
    title,
    excerpt,
    version: raw.version ?? 0,
    actions,
  };
}

export const registerListReviewables: RegisterFn = (server, ctx) => {
  const schema = z.object({
    status: z
      .enum(["pending", "approved", "rejected", "ignored", "deleted", "reviewed", "all"])
      .optional()
      .describe("Filter by status (default: pending)"),
    type: z
      .string()
      .optional()
      .describe("Filter by reviewable type, e.g. ReviewableQueuedPost, ReviewableFlaggedPost, ReviewableUser"),
    priority: z.enum(["low", "medium", "high"]).optional().describe("Minimum priority filter"),
    sort_order: z
      .enum(["score", "score_asc", "created_at", "created_at_asc"])
      .optional()
      .describe("Sort order (default: score, matching /review?sort_order=score)"),
    category_id: z.number().int().positive().optional(),
    topic_id: z.number().int().positive().optional(),
    page: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(`Page number (0-based, ${REVIEW_PAGE_SIZE} items per page - Discourse's fixed page size)`),
  });

  server.registerTool(
    "discourse_list_reviewables",
    {
      title: "List Reviewables",
      description:
        "List items in the review queue (as seen at /review), e.g. queued/pending posts and flagged posts. " +
        "Returns JSON with reviewables array (id, type, status, score, created_at, topic_id, category_id, post_id, " +
        "created_by, target_created_by, title, excerpt, version, actions) and meta (page, limit, has_more, total). " +
        "The `actions` array lists valid action ids for discourse_perform_reviewable_action (e.g. approve_post, reject_post, agree_and_hide, disagree, delete).",
      inputSchema: schema.shape,
    },
    async (args, _extra) => {
      try {
        const accessError = requireAdminAccess(ctx.siteState);
        if (accessError) return accessError;

        const { client } = ctx.siteState.ensureSelectedSite();

        const page = args.page ?? 0;
        const offset = page * REVIEW_PAGE_SIZE;

        const params = new URLSearchParams();
        params.set("status", args.status || "pending");
        params.set("offset", String(offset));
        if (args.type) params.set("type", args.type);
        if (args.priority) params.set("priority", args.priority);
        if (args.sort_order) params.set("sort_order", args.sort_order);
        if (args.category_id) params.set("category_id", String(args.category_id));
        if (args.topic_id) params.set("topic_id", String(args.topic_id));

        const data = (await client.get(`/review.json?${params.toString()}`)) as any;

        const usersById = new Map<number, any>((data?.users || []).map((u: any) => [u.id, u]));
        const topicsById = new Map<number, any>((data?.topics || []).map((t: any) => [t.id, t]));

        const reviewables = ((data?.reviewables || []) as any[]).map((r) =>
          transformReviewable(r, usersById, topicsById)
        );

        const totalRows: number | undefined = data?.meta?.total_rows_reviewables;

        return jsonResponse(
          paginatedResponse("reviewables", reviewables, {
            page,
            limit: REVIEW_PAGE_SIZE,
            total: totalRows,
            has_more:
              totalRows !== undefined
                ? offset + REVIEW_PAGE_SIZE < totalRows
                : reviewables.length >= REVIEW_PAGE_SIZE,
          })
        );
      } catch (e: any) {
        return jsonError(`Failed to list reviewables: ${e?.message || String(e)}`);
      }
    }
  );
};
