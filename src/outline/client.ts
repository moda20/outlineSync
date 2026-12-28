import { z } from "zod";
import { Transport, type TransportConnection, type TransportOptions } from "./transport";
import {
  CollectionSchema,
  DocumentSchema,
  NavigationNodeSchema,
  WebhookSubscriptionSchema,
  pageOf,
  type Collection,
  type Document,
  type NavigationNode,
  type Page,
  type WebhookSubscription,
} from "./types";

const MAX_PAGE_LIMIT = 100;
const DEFAULT_PAGE_LIMIT = 100;

export type ClientOptions = TransportOptions;
export type OutlineConnection = TransportConnection;

export type DocumentSort = "createdAt" | "updatedAt" | "publishedAt" | "title";
export type SortDirection = "ASC" | "DESC";

export interface ListParams {
  readonly collectionId?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  readonly sort?: DocumentSort | undefined;
  readonly direction?: SortDirection | undefined;
}

export interface PageParams {
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

export interface WebhookSubscriptionInput {
  readonly name: string;
  readonly url: string;
  readonly events: readonly string[];
  readonly secret: string;
}

export interface WebhookSubscriptionUpdate extends Omit<WebhookSubscriptionInput, "secret"> {
  readonly id: string;
  readonly secret?: string | undefined;
}

const envelope = <T extends z.ZodType>(item: T) => z.object({ data: item });
const Success = z.object({ success: z.literal(true) });

export class OutlineClient {
  private readonly transport: Transport;

  constructor(connection: OutlineConnection, options: ClientOptions = {}) {
    this.transport = new Transport(connection, options);
  }

  async documentsInfo(id: string): Promise<Document> {
    const body = await this.transport.call("documents.info", { id: requireId(id) }, envelope(DocumentSchema));
    return body.data;
  }

  async documentsList(params: ListParams = {}): Promise<Page<Document>> {
    return this.transport.call("documents.list", listBody(params), pageOf(DocumentSchema));
  }

  async collectionsInfo(id: string): Promise<Collection> {
    const body = await this.transport.call("collections.info", { id: requireId(id) }, envelope(CollectionSchema));
    return body.data;
  }

  async collectionsList(params: PageParams = {}): Promise<Page<Collection>> {
    return this.transport.call("collections.list", listBody(params), pageOf(CollectionSchema));
  }

  async collectionsDocumentsTree(id: string): Promise<NavigationNode[]> {
    const body = await this.transport.call("collections.documents", { id: requireId(id) }, envelope(z.array(NavigationNodeSchema)));
    return body.data;
  }

  async webhookSubscriptionsList(params: PageParams = {}): Promise<Page<WebhookSubscription>> {
    return this.transport.call("webhookSubscriptions.list", listBody(params), pageOf(WebhookSubscriptionSchema));
  }

  async webhookSubscriptionsCreate(input: WebhookSubscriptionInput): Promise<WebhookSubscription> {
    const body = await this.transport.call(
      "webhookSubscriptions.create",
      { name: input.name, url: input.url, events: [...input.events], secret: input.secret },
      envelope(WebhookSubscriptionSchema),
    );
    return body.data;
  }

  async webhookSubscriptionsUpdate(input: WebhookSubscriptionUpdate): Promise<WebhookSubscription> {
    const body = await this.transport.call(
      "webhookSubscriptions.update",
      { id: requireId(input.id), name: input.name, url: input.url, events: [...input.events], ...(input.secret === undefined ? {} : { secret: input.secret }) },
      envelope(WebhookSubscriptionSchema),
    );
    return body.data;
  }

  async webhookSubscriptionsDelete(id: string): Promise<void> {
    await this.transport.call("webhookSubscriptions.delete", { id: requireId(id) }, Success);
  }
}

function requireId(value: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError("id is required");
  return value;
}

function listBody(params: PageParams & Pick<ListParams, "collectionId" | "sort" | "direction">): Record<string, number | string> {
  const limit = params.limit ?? DEFAULT_PAGE_LIMIT;
  const offset = params.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) throw new RangeError(`limit must be a whole number from 1 to ${MAX_PAGE_LIMIT}`);
  if (!Number.isInteger(offset) || offset < 0) throw new RangeError("offset must be a whole number of 0 or more");
  return {
    limit,
    offset,
    ...(params.collectionId === undefined ? {} : { collectionId: requireId(params.collectionId) }),
    ...(params.sort === undefined ? {} : { sort: params.sort }),
    ...(params.direction === undefined ? {} : { direction: params.direction }),
  };
}
