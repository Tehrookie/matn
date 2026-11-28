import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { createHash } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js";
import type { HermesAdapter } from "./adapter.js";
import { hermesMcpInputSchema, hermesMcpTool, maximumMcpDownloadBytes } from "./mcp-contract.js";
import type { HermesTask, HermesTaskBase } from "./types.js";
import type { ArtifactReadModel } from "../artifacts/service.js";
import { createUuidV7 } from "../shared/identity.js";

type TaskInput<T> = T extends HermesTask ? Omit<T, keyof HermesTaskBase> : never;
interface McpTaskInput { task: TaskInput<HermesTask>; task_id: string; owner_request_id?: string }
const validate = new AjvJsonSchemaValidator().getValidator<McpTaskInput>(hermesMcpInputSchema);

function failure(code: string, task?: HermesTask): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ status: "failed", error: { code },
    ...(task ? { taskId: task.taskId, ownerRequestId: task.ownerRequestId, correlationId: task.ownerRequestId,
      causationId: task.ownerRequestId, causeChain: [task.ownerRequestId], completedAt: new Date().toISOString() } : {}),
  }) }], isError: true };
}

interface DownloadData {
  contentBase64: string; byteSize: number; mediaType: string;
  grantReceipt: { id: string; artifactId: string; expiresAt: string; maximumBytes: number };
}

async function saveDownload(options: HermesMcpOptions, task: HermesTask & { kind: "download_artifact" }, raw: unknown): Promise<object> {
  const data = raw as DownloadData;
  if (typeof data.contentBase64 !== "string" || data.contentBase64.length > Math.ceil(maximumMcpDownloadBytes / 3) * 4) throw new Error("invalid_download");
  const bytes = Buffer.from(data.contentBase64, "base64");
  if (bytes.toString("base64") !== data.contentBase64 || bytes.length !== data.byteSize || bytes.length > task.maximumBytes!) throw new Error("download_size_mismatch");
  const view = await options.adapter.processTask({ kind: "get_artifact", artifactId: task.artifactId,
    taskId: createUuidV7(), ownerRequestId: task.ownerRequestId });
  if (view.status !== "succeeded") throw new Error("download_descriptor_unavailable");
  const descriptor = (view.data as ArtifactReadModel).contentDescriptor;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (!descriptor || descriptor.sha256 !== sha256 || descriptor.sizeBytes !== bytes.length || descriptor.mediaType !== data.mediaType) throw new Error("download_descriptor_mismatch");
  const mime = data.mediaType.split(";")[0]!;
  const extension = mime === "application/pdf" ? ".pdf" : mime === "application/json" || mime.endsWith("+json") ? ".json"
    : mime === "text/plain" ? ".txt" : mime === "text/markdown" ? ".md" : ".bin";
  const filename = `${task.artifactId}-${sha256.slice(0, 12)}${extension}`;
  await mkdir(options.downloadRoot, { recursive: true, mode: 0o700 });
  await chmod(options.downloadRoot, 0o700);
  const temporary = join(options.downloadRoot, `.${createUuidV7()}.tmp`);
  try {
    await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
    await rename(temporary, join(options.downloadRoot, filename));
  } finally { await rm(temporary, { force: true }); }
  const grant = data.grantReceipt;
  return { byteSize: bytes.length, mediaType: data.mediaType, sha256,
    grantReceipt: { id: grant.id, artifactId: grant.artifactId, expiresAt: grant.expiresAt, maximumBytes: grant.maximumBytes },
    localPath: options.publicDownloadRoot ? posix.join(options.publicDownloadRoot, filename) : join(options.downloadRoot, filename) };
}

export interface HermesMcpOptions {
  adapter: Pick<HermesAdapter, "processTask" | "stop">;
  downloadRoot: string;
  publicDownloadRoot?: string;
}

export function createHermesMcpServer(options: HermesMcpOptions): Server {
  const server = new Server({ name: "personal-platform", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.onclose = () => { void options.adapter.stop(); };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [hermesMcpTool] }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    if (request.params.name !== hermesMcpTool.name) return failure("unknown_tool");
    const checked = validate(request.params.arguments);
    if (!checked.valid) return failure("invalid_platform_task");
    const { task: input, task_id, owner_request_id } = checked.data;
    const task: HermesTask = { ...input, taskId: task_id, ownerRequestId: owner_request_id ?? createUuidV7() };
    if (task.kind === "download_artifact") {
      task.maximumBytes ??= maximumMcpDownloadBytes;
      // A Download Grant is single-use: each transfer attempt needs a fresh grant.
      // Preserve the logical task and Owner IDs, without replaying a consumed token.
      task.idempotencyKey = `hermes-mcp-download-${createUuidV7()}`;
    }
    if (Buffer.byteLength(JSON.stringify(task)) > 64 * 1024) return failure("platform_task_too_large", task);
    try {
      const outcome = await options.adapter.processTask(task);
      if (task.kind === "download_artifact" && outcome.status === "succeeded") outcome.data = await saveDownload(options, task, outcome.data);
      return { content: [{ type: "text", text: JSON.stringify(outcome) }], isError: outcome.status === "failed" || outcome.status === "rejected" };
    } catch {
      return failure("platform_bridge_failed", task);
    }
  });
  return server;
}
