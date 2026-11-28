import { randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { access, copyFile, mkdir, rename, rm } from "node:fs/promises";
import { once } from "node:events";
import { dirname, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { AcceptedPayloadStore } from "../artifacts/service.js";
import type { PayloadStore } from "../ingestion/service.js";

function storagePath(root: string, key: string): string {
  const rootPath = resolve(root);
  const path = resolve(rootPath, key);
  if (!path.startsWith(`${rootPath}${sep}`)) throw new Error("invalid_storage_key");
  return path;
}

export function createFilePayloadStore(root: string): PayloadStore & AcceptedPayloadStore & {
  exists(key: string): Promise<boolean>;
} {
  return {
    async writeQuarantine(key, content, maximumBytes) {
      const path = storagePath(root, key);
      await mkdir(dirname(path), { recursive: true });
      let size = 0;
      const bounded = async function* () {
        for await (const chunk of content) {
          size += chunk.byteLength;
          if (size > maximumBytes) throw new Error("payload_too_large");
          yield chunk;
        }
      };
      await pipeline(Readable.from(bounded()), createWriteStream(path, { flags: "wx" }));
    },

    async acceptQuarantine(key, digest) {
      const destinationKey = `objects/sha256/${digest.slice(0, 2)}/${digest}`;
      const source = storagePath(root, key);
      const destination = storagePath(root, destinationKey);
      await mkdir(dirname(destination), { recursive: true });
      try {
        await access(destination);
        return destinationKey;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      try {
        await copyFile(source, destination, constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      return destinationKey;
    },

    async discardQuarantine(key) {
      await rm(storagePath(root, key), { force: true });
    },

    async read(key, start, endInclusive) {
      const options: { start?: number; end?: number } = {};
      if (start !== undefined) options.start = start;
      if (endInclusive !== undefined) options.end = endInclusive;
      const stream = createReadStream(storagePath(root, key), options);
      await once(stream, "open");
      return stream;
    },

    async write(key, content) {
      const path = storagePath(root, key);
      await mkdir(dirname(path), { recursive: true });
      const temporaryPath = `${path}.write-${randomUUID()}`;
      try {
        await pipeline(Readable.from(content), createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }));
        await rename(temporaryPath, path);
      } finally {
        await rm(temporaryPath, { force: true });
      }
    },

    async exists(key) {
      try {
        await access(storagePath(root, key));
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    },

    async delete(key) {
      await rm(storagePath(root, key), { force: true });
    },
  };
}
