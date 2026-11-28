import { rm } from "node:fs/promises";

// dist contains generated build output only. Start clean to exclude retired modules.
await rm(new URL("../dist/", import.meta.url), { recursive: true, force: true });
