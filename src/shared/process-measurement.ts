import { readdir, lstat } from "node:fs/promises";
import { join } from "node:path";

/** Logical file bytes only; do not follow symlinks outside the declared scratch scope. */
export async function directoryBytes(path: string): Promise<number> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return 0;
    if (!info.isDirectory()) return info.size;
    const sizes = await Promise.all((await readdir(path)).map(name => directoryBytes(join(path, name))));
    return sizes.reduce((sum, size) => sum + size, 0);
  } catch (error) {
    // A sampled file may disappear between readdir and lstat; other errors are not zero-byte evidence.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}
