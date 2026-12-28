import { z } from "zod";

const Id = z.string().min(1);
const NullableDate = z.string().nullable();

// Only the fields the app reads. Unknown fields are stripped, so a later Outline
// version cannot smuggle data past these checks.
export const DocumentSchema = z.object({
  id: Id,
  urlId: Id,
  title: z.string(),
  text: z.string(),
  collectionId: Id.nullable(),
  parentDocumentId: Id.nullable(),
  revision: z.number().int().nonnegative(),
  updatedAt: z.string(),
  // Absent on an older Outline: the app then takes the document for published.
  publishedAt: NullableDate.optional(),
  deletedAt: NullableDate,
  archivedAt: NullableDate,
});

export const CollectionSchema = z.object({
  id: Id,
  urlId: Id,
  name: z.string(),
  deletedAt: NullableDate,
  archivedAt: NullableDate,
});

export interface NavigationNode {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly children: readonly NavigationNode[];
}

export const NavigationNodeSchema: z.ZodType<NavigationNode> = z.lazy(() =>
  z.object({ id: Id, title: z.string(), url: z.string(), children: z.array(NavigationNodeSchema) }),
);

// The secret is present only when the API key may manage webhooks.
export const WebhookSubscriptionSchema = z.object({
  id: Id,
  name: z.string(),
  url: z.string(),
  events: z.array(z.string()),
  enabled: z.boolean(),
  secret: z.string().optional(),
});

const PaginationSchema = z.object({
  limit: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().optional(),
});

export type Document = z.output<typeof DocumentSchema>;
export type Collection = z.output<typeof CollectionSchema>;
export type WebhookSubscription = z.output<typeof WebhookSubscriptionSchema>;
export type Pagination = z.output<typeof PaginationSchema>;

export interface Page<T> {
  readonly data: readonly T[];
  readonly pagination: Pagination;
}

export function pageOf<T extends z.ZodType>(item: T) {
  return z.object({ data: z.array(item), pagination: PaginationSchema });
}
