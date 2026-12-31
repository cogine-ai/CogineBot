import * as z from "zod";
import { Id, IsoDate } from "./ids.js";

export {
  isPageShareApiPath,
  isPageShareDocumentPath,
  isSensitivePageShareDocumentPath,
  PAGE_RUNTIME_PATH,
  SHARED_PAGE_PATH_PREFIX,
} from "./page-paths.js";

export const PAGE_TITLE_MAX_LENGTH = 200;
export const PAGE_LIST_MAX_LIMIT = 60;
export const PAGE_LIST_QUERY_MAX_LENGTH = 200;
/** The most UTF-8 a page's source may be, wherever it comes from: a save or an import. */
export const PAGE_SOURCE_MAX_BYTES = 256 * 1024;

export function pageSourceBytes(source: string): number {
  return new TextEncoder().encode(source).byteLength;
}

export const PageVisibilitySchema = z.literal("private");
export type PageVisibility = z.infer<typeof PageVisibilitySchema>;

/** Page queries send these identifiers directly to PostgreSQL text filters. */
export const PageInputIdSchema = Id.refine((id) => !id.includes("\0"));

/** 32 random bytes as base64url. */
const PAGE_SHARE_TOKEN_LENGTH = 43;
const PAGE_SHARE_TITLE_SLUG_MAX_LENGTH = 60;

/** The readable title prefix is decorative. Only the last 43 characters are the token. */
export function pageShareUrl(webOrigin: string, title: string, token: string): string {
  const slug = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, PAGE_SHARE_TITLE_SLUG_MAX_LENGTH)
    .replace(/-+$/, "");
  return new URL(`/p/${slug ? `${slug}-` : ""}${token}`, webOrigin).href;
}

export function pageShareTokenFromSlug(segment: string): string | null {
  const token = segment.slice(-PAGE_SHARE_TOKEN_LENGTH);
  return token.length === PAGE_SHARE_TOKEN_LENGTH && /^[A-Za-z0-9_-]+$/.test(token) ? token : null;
}

/** Validate the generated owner link before exposing it to the clipboard or an external browser. */
export function parsePageShareUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.href !== url.origin + url.pathname ||
      !url.pathname.startsWith("/p/")
    )
      return null;

    const slug = url.pathname.slice("/p/".length);
    if (!pageShareTokenFromSlug(slug)) return null;
    const prefix = slug.slice(0, -PAGE_SHARE_TOKEN_LENGTH);
    if (
      prefix &&
      (prefix.length > PAGE_SHARE_TITLE_SLUG_MAX_LENGTH + 1 ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*-$/.test(prefix))
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * A page title is one line: control characters and line breaks fold into single spaces, since
 * the title sits in pills, chips and `[title](page:id)` links that a break would cut.
 */
export function normalizePageTitle(title: string): string {
  return title.replace(/[\p{Cc}\u2028\u2029\s]+/gu, " ").trim();
}

export const PageTitleSchema = z
  .string()
  .transform(normalizePageTitle)
  .pipe(z.string().min(1).max(PAGE_TITLE_MAX_LENGTH));

/** The reader may identify a fallback Page; its title is resolved by the server. */
export const PageReplyContextSchema = z.strictObject({ pageId: PageInputIdSchema });
export type PageReplyContext = z.infer<typeof PageReplyContextSchema>;

/** Server-generated provenance for exactly one automatic Page reference in a text block. */
export const PageTextContextSchema = z.strictObject({
  pageId: Id,
  title: z
    .string()
    .min(1)
    .max(PAGE_TITLE_MAX_LENGTH)
    .refine((title) => {
      const parsed = PageTitleSchema.safeParse(title);
      return parsed.success && parsed.data === title;
    }),
});
export type PageTextContext = z.infer<typeof PageTextContextSchema>;

export const PageVersionSchema = z.number().int().min(1).max(2_147_483_647);

export const PageCommentTargetSchema = z.strictObject({
  pageId: PageInputIdSchema,
  version: PageVersionSchema,
});
export type PageCommentTarget = z.infer<typeof PageCommentTargetSchema>;

const noteText = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[^\0\uD800-\uDFFF]*$/u)
    .trim();
const passage = {
  text: noteText(1200).min(1),
  section: noteText(100),
  comment: noteText(800).min(1),
};
const reviewState = { id: Id, resolved: z.boolean() };
export const PageCommentInputSchema = PageCommentTargetSchema.extend(passage);
export type PageCommentInput = z.infer<typeof PageCommentInputSchema>;
export const PageCommentStateSchema = PageCommentTargetSchema.extend(reviewState);
export type PageCommentState = z.infer<typeof PageCommentStateSchema>;
export const PAGE_COMMENT_LIMIT = 100;
export const PageCommentsSchema = z
  .array(z.strictObject({ ...passage, ...reviewState }))
  .max(PAGE_COMMENT_LIMIT);
export type PageComment = z.infer<typeof PageCommentsSchema>[number];

const PageHistoryHeadSchema = z.strictObject({
  currentVersion: PageVersionSchema,
  title: z.string().max(PAGE_TITLE_MAX_LENGTH),
  sharedByLink: z.boolean(),
  shareRevision: z.number().int().nonnegative(),
});

export const PageHistorySchema = z.strictObject({
  head: PageHistoryHeadSchema,
  items: z.array(
    z.strictObject({
      version: PageVersionSchema,
      title: z.string().max(PAGE_TITLE_MAX_LENGTH),
      createdAt: IsoDate,
    }),
  ),
  nextCursor: PageVersionSchema.nullable(),
});
export type PageHistory = z.infer<typeof PageHistorySchema>;

export const PageRestoreInputSchema = z.strictObject({
  pageId: PageInputIdSchema,
  version: PageVersionSchema,
  expected: PageHistoryHeadSchema,
});
export type PageRestoreInput = z.infer<typeof PageRestoreInputSchema>;

/** The host supplies the Page and version. Authored code can name only a saved routine. */
export const PageRoutineRefSchema = z.strictObject({
  pageId: PageInputIdSchema.max(128),
  version: PageVersionSchema,
  routineId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
});
export type PageRoutineRef = z.infer<typeof PageRoutineRefSchema>;

export const PageRoutinePreviewSchema = z.strictObject({
  botName: z.string(),
  name: z.string(),
  prompt: z.string(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
});
export type PageRoutinePreview = z.infer<typeof PageRoutinePreviewSchema>;

export const PageRoutineRunSchema = PageRoutineRefSchema.extend({
  revision: PageRoutinePreviewSchema.shape.revision,
});
export type PageRoutineRun = z.infer<typeof PageRoutineRunSchema>;

export const PageShareInputSchema = z.discriminatedUnion("visibility", [
  z.strictObject({ pageId: PageInputIdSchema, visibility: z.literal("private") }),
  z.strictObject({
    pageId: PageInputIdSchema,
    visibility: z.literal("link"),
    expectedVersion: PageVersionSchema,
    expectedTitle: PageTitleSchema,
  }),
]);
export type PageShareInput = z.infer<typeof PageShareInputSchema>;

/** The owner can revoke a dormant link without retrieving its token. */
export const PageShareStateSchema = z.union([
  z.strictObject({
    visibility: z.literal("private"),
    publishingEnabled: z.boolean(),
    shareUrl: z.null(),
    generation: z.null(),
  }),
  z.strictObject({
    visibility: z.literal("link"),
    publishingEnabled: z.literal(false),
    shareUrl: z.null(),
    generation: z.null(),
  }),
  z.strictObject({
    visibility: z.literal("link"),
    publishingEnabled: z.literal(true),
    shareUrl: z.url(),
    generation: Id,
  }),
]);
export type PageShareState = z.infer<typeof PageShareStateSchema>;

export const SharedPageSchema = z.strictObject({
  title: z.string().max(PAGE_TITLE_MAX_LENGTH),
  code: z.string(),
  version: PageVersionSchema,
  updatedAt: IsoDate,
});
export type SharedPage = z.infer<typeof SharedPageSchema>;

export const SHARED_PAGE_UPDATE_REQUEST_KIND = "shared_page_update";
export const MAX_SHARED_PAGE_APPROVAL_DETAIL_LENGTH = 4_000;
const pageApprovalDigest = z.string().regex(/^[a-f0-9]{64}$/);

export const SharedPageUpdateRequestSchema = z
  .strictObject({
    requestKind: z.literal(SHARED_PAGE_UPDATE_REQUEST_KIND),
    args: z.record(z.string(), z.unknown()),
    page: z.strictObject({
      id: PageInputIdSchema,
      version: PageVersionSchema,
      generation: pageApprovalDigest,
      candidateDigest: pageApprovalDigest,
      title: z.string().min(1).max(PAGE_TITLE_MAX_LENGTH),
      baseTitleDigest: pageApprovalDigest.optional(),
    }),
    detail: z.string().min(1).max(MAX_SHARED_PAGE_APPROVAL_DETAIL_LENGTH),
  })
  .refine((request) => request.args.pageId === request.page.id);
export type SharedPageUpdateRequest = z.infer<typeof SharedPageUpdateRequestSchema>;

export function sharedPageUpdateApprovalTitle(title: string): string {
  return `Update shared page “${title}”?`;
}

export const PageSummarySchema = z.strictObject({
  id: Id,
  title: z.string().max(PAGE_TITLE_MAX_LENGTH),
  botId: Id.nullable(),
  groupId: Id.nullable(),
  visibility: PageVisibilitySchema,
  /** Owner-scoped status only. The link is fetched separately. */
  sharedByLink: z.boolean().optional(),
  currentVersion: PageVersionSchema,
  pinned: z.boolean(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
export type PageSummary = z.infer<typeof PageSummarySchema>;

export const PageDetailSchema = z.strictObject({
  ...PageSummarySchema.shape,
  /** The version shown; `currentVersion` is the newest. */
  version: PageVersionSchema,
  /** The version's source compiled for the viewer, which carries no compiler. */
  code: z.string(),
  owner: z.strictObject({ name: z.string(), image: z.string().nullable() }),
});
export type PageDetail = z.infer<typeof PageDetailSchema>;

/** Called only in an owner's authenticated reader, after resolving its chat. */
export function canOfferPageRoutine(page: PageDetail): boolean {
  return !!page.botId && !page.groupId && page.currentVersion === page.version;
}
