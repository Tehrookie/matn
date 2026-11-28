import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface PageRequest { limit?: number | undefined; cursor?: string | undefined }
export interface Page<T> { items: T[]; nextCursor: string | null }
/** Internal repository positions never cross the Platform Interface. */
export interface ListWindow { limit: number; boundary?: string; after?: string }
export interface ListWindowResult<T> { items: T[]; boundary: string; positions: string[] }
export class PaginationError extends Error {
  readonly code = "invalid_page_request";
  constructor() { super("Invalid list limit or continuation cursor; restart the list."); }
}

export function createListPagination(key = randomBytes(32), clock = () => new Date()) {
  return async function page<T>(request: PageRequest, scope: {
    resource: string; identity: string; filter?: string;
  }, load: (window: ListWindow) => Promise<ListWindowResult<T>>): Promise<Page<T>> {
    const limit = request.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new PaginationError();
    const context = JSON.stringify({ ...scope, limit, order: "admission-desc-v1" });
    let window: ListWindow = { limit: limit + 1 };
    let expires = clock().getTime() + 86_400_000;
    if (request.cursor !== undefined) {
      try {
        if (!/^[A-Za-z0-9_-]{40,4096}$/.test(request.cursor)) throw new Error();
        const bytes = Buffer.from(request.cursor, "base64url");
        if (bytes.toString("base64url") !== request.cursor) throw new Error();
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAAD(Buffer.from(context));
        decipher.setAuthTag(bytes.subarray(12, 28));
        const state = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString()) as {
          boundary: string; after: string; expires: number;
        };
        if (!/^[1-9][0-9]*$/.test(state.boundary) || !/^[1-9][0-9]*$/.test(state.after)
          || BigInt(state.after) > BigInt(state.boundary)
          || !Number.isSafeInteger(state.expires) || state.expires <= clock().getTime()) throw new Error();
        window = { ...window, boundary: state.boundary, after: state.after };
        expires = state.expires;
      } catch { throw new PaginationError(); }
    }
    const result = await load(window);
    let nextCursor: string | null = null;
    if (result.items.length > limit) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(context));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify({
        boundary: result.boundary, after: result.positions[limit - 1], expires,
      })), cipher.final()]);
      nextCursor = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
    }
    return { items: result.items.slice(0, limit), nextCursor };
  };
}

export function mapListWindow<T, U>(page: ListWindowResult<T>, map: (item: T) => U): ListWindowResult<U> {
  return { ...page, items: page.items.map(map) };
}
