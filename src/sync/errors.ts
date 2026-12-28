export class UnsafePathError extends Error {
  readonly relative: string;

  constructor(relative: string) {
    super(`"${relative}" is not a path inside the sync root`);
    this.name = "UnsafePathError";
    this.relative = relative;
  }
}

// The path is spelled inside the sync root, but a folder on the way there is a link to elsewhere.
export class LinkedDirectoryError extends Error {
  readonly relative: string;
  readonly link: string;

  constructor(relative: string, link: string) {
    super(`"${relative}" is reached through ${link}, which is a symbolic link to a folder; a linked folder inside the sync root is not written through`);
    this.name = "LinkedDirectoryError";
    this.relative = relative;
    this.link = link;
  }
}

export class SyncError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SyncError";
  }
}
