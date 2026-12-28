import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { StoreReader } from "../../src/store/reader";
import { Store, StoreError } from "../../src/store/store";
import { useTempDirs } from "../helpers";

const T0 = "2026-12-24T10:00:00.000Z";

describe("StoreReader", () => {
  const tmp = useTempDirs();

  test("reads a store the app holds open, and one it has closed, and leaves no write-ahead file behind", () => {
    const file = path.join(tmp("reader"), "data", "state.sqlite");
    const store = new Store(file);
    store.upsertDocument({
      id: "doc-1",
      collectionId: "col-1",
      urlId: null,
      title: "Onboarding guide",
      localPath: "Personal/Onboarding guide.md",
      contentHash: "hash",
      revision: 1,
      updatedAt: T0,
      deletedAt: null,
      lastSyncedAt: T0,
    });
    store.recordEvent({ id: "delivery-1", event: "documents.update", documentId: "doc-1", collectionId: "col-1", receivedAt: T0, outcome: "written", error: null });
    store.bindTarget({ key: "collection\u0000Personal\u0000", kind: "collection", collectionRef: "Personal", documentRef: null, collectionId: "col-1", documentId: null });

    const whileOpen = new StoreReader(file);
    expect(whileOpen.schemaVersion()).toBe(2);
    expect(whileOpen.documentsByCollection()).toEqual([{ collectionId: "col-1", active: 1, deleted: 0 }]);
    expect(whileOpen.recentEvents(10)).toEqual([{ receivedAt: T0, event: "documents.update", outcome: "written" }]);
    expect(whileOpen.collectionRefs()).toEqual(new Map([["col-1", "Personal"]]));
    whileOpen.close();
    expect(() => whileOpen.documentsByCollection()).toThrow(StoreError);
    store.close();

    const after = new StoreReader(file);
    expect(after.documentsByCollection()).toEqual([{ collectionId: "col-1", active: 1, deleted: 0 }]);
    after.close();
    expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(["state.sqlite"]);
  });

  test("refuses to create a database, and tells an empty file from a store", () => {
    const dir = tmp("reader-missing");
    expect(() => new StoreReader(path.join(dir, "none.sqlite"))).toThrow(`there is no database at ${path.join(dir, "none.sqlite")}`);
    expect(fs.readdirSync(dir)).toEqual([]);

    fs.writeFileSync(path.join(dir, "empty.sqlite"), "");
    const empty = new StoreReader(path.join(dir, "empty.sqlite"));
    expect(empty.schemaVersion()).toBeUndefined();
    expect(() => empty.documentsByCollection()).toThrow("no such table");
    empty.close();
  });
});
