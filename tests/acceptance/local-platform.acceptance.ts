import "./list-pagination.acceptance.js";
import { verifyOperationDiagnostics } from "./operation-diagnostics.js";
import { verifyManualReview, verifyManualReviewUpgrade } from "./manual-review.js";
import { prepareWorkflowExperiment } from "./workflow-experiments.js";
import { createExecutionArtifactAccess } from "../../src/infrastructure/artifacts.js";
import { verifyArtifactRetention, verifyArtifactRetentionHttp } from "./artifact-retention.js";
import { verifyArtifactDisplay, verifyArtifactDisplayUpgrade, displayFixture } from "./artifact-display.js";
import { verifyApprovedOcrUpgrade } from "./ocr-upgrade.js";
import { verifySmallOcrCorpusContracts } from "./ocr-corpus-contracts.js";
import { verifyCloudTranscriptionIntegration } from "./cloud-transcribe-integration.js";
import { verifyRagIntegration } from "./rag-integration.js";
import { suryaNormalizerAsset } from "../../src/execution/ocr-normalizer.js";
import { isSuryaInferenceProcess, suryaInferenceSocket } from "./surya-process-observer.js";
import { documentMeasurement, retrievalMeasurements } from "./readiness-measurements.js";
import type { HermesTask, HermesTaskOutcome } from "../../src/hermes/types.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport as McpStdioTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { OperationRunView } from "../../src/execution/service.js";
import type { OwnerActionRequestRecord } from "../../src/control-plane/platform-interface.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { cpus, totalmem, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type TestContext } from "node:test";
import { suiteTests } from "./suite.js";

import { Client, Pool } from "pg";
import { createBackupService } from "../../src/backup/service.js";
import { createPostgresBackupRepository, createFilePayloadCopier } from "../../src/infrastructure/backup.js";
import { createRestoreService, RestoreError } from "../../src/backup/restore-service.js";
import { createPostgresSecretResolver } from "../../src/infrastructure/secret-broker.js";
import { createRestoreRuntime } from "../../src/backup/restore-runtime.js";
import { createPostgresRestoreRepository } from "../../src/infrastructure/restore.js";
import { decryptSecretEnvelope } from "../../src/backup/secrets.js";
import { QdrantClient } from "../../src/retrieval/qdrant-client.js";
import { createRetrievalService } from "../../src/retrieval/service.js";
import { createEmbeddingProvider } from "../../src/retrieval/embedding-provider.js";
import { createRerankProvider } from "../../src/retrieval/rerank-provider.js";
import { createPostgresRetrievalRepository } from "../../src/infrastructure/retrieval.js";
import { createArtifactService } from "../../src/artifacts/service.js";
import { createPostgresArtifactRepository } from "../../src/infrastructure/artifacts.js";
import { createRedisExecutionDispatcher } from "../../src/infrastructure/execution-dispatcher.js";
import { createFilePayloadStore } from "../../src/infrastructure/payload-storage.js";
import { createPostgresExecutionRepository } from "../../src/infrastructure/execution.js";
import { crashIsolationAsset } from "./crash-isolation.js";
import {
  localExecutionRuntimeRevision,
  type ResourceClass,
} from "../../src/execution/admission-control.js";
import { createRedisClient } from "../../src/infrastructure/redis.js";
import { DEFAULT_LEXICAL_SPACE, LEGACY_LEXICAL_SPACE } from "../../src/retrieval/lexical-space.js";
import { retrievalRuntimeSettings } from "../../src/retrieval/runtime-settings.js";
import { RETRIEVAL_ANSWER_SUPPORT } from "../../src/retrieval/types.js";
import type { CollectionView } from "../../src/retrieval/types.js";
import { RETRIEVAL_ACCEPTANCE_CORPUS, bindRetrievalAcceptanceCorpus,
  buildRetrievalAcceptanceManifest, buildSelectedRetrievalManifest, buildSelectedSupportCorpus, runRetrievalAcceptanceBenchmark,
  type RetrievalAcceptanceRunnerDependencies } from "../support/retrieval-corpus.js";
import { EXTRACT_CORPUS_REVISION, EXTRACT_CORPUS_V2_REVISION, OCR_CORPUS_REVISION } from "../../src/experiments/corpus-catalog.js";
import { classifyClientEvent, followOperationEvents } from "../../src/web/public/operation-events.js";
import { TelegramAdapter } from "../../src/telegram/adapter.js";
import { HttpPlatformClient, PlatformError, OCR_PDF_WORKFLOW_DEFINITION_ID, OCR_LAYOUT_PROVIDER_REVISION_ID } from "../../src/telegram/platform-client.js";
import { decodeDisclosureCallback } from "../../src/telegram/disclosure.js";
import { createPostgresWorkflowRepository } from "../../src/infrastructure/workflows.js";
import { createPostgresAccessRepository } from "../../src/infrastructure/security.js";
import { RedisTelegramStateStore } from "../../src/telegram/state-store.js";
import type { TelegramApiClient } from "../../src/telegram/api-client.js";
import type {
  TelegramFileResult,
  TelegramMessage,
  TelegramUpdate,
} from "../../src/telegram/types.js";
import { HttpHermesPlatformClient } from "../../src/hermes/platform-client.js";
import { HermesAdapter } from "../../src/hermes/adapter.js";
import { TestHermesTransport } from "../../src/hermes/transport.js";
import { hermesActions } from "../../src/security/access.js";
import type { ExperimentView } from "../../src/experiments/types.js";
import { compareDocumentIrToGoldenReference, readingOrderRegions } from "../../src/documents/golden-reference.js";
import { validateDocumentIr, documentIrToMarkdown, documentTableTextRows, type DocumentIr } from "../../src/documents/document-ir.js";
import { characterErrorRate } from "../../src/shared/text-distance.js";
import type { ProviderCatalogView } from "../../src/providers/service.js";

const test = suiteTests("integration");
const qualityTest = suiteTests("quality");

// The installed schema must match this image's migration set. Derive the current
// version from packaged sources; keep historical upgrade assertions pinned below.
const expectedDatabaseSchemaVersion = (await readdir(new URL("../../src/infrastructure/migrations/", import.meta.url)))
  .filter(name => name.endsWith(".sql")).sort().at(-1)?.replace(/\.sql$/, "");
assert(expectedDatabaseSchemaVersion, "packaged migrations must be available");

test("PostgreSQL permits revision retirement while rejecting immutable catalog tampering", async () => {
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE providers.provider_revisions SET state='Retired' WHERE id='019c0000-0000-7000-8000-000000000561'");
    await client.query("UPDATE providers.profile_revisions SET state='Retired' WHERE id='019c0000-0000-7000-8000-000000000565'");
    for (const [sql, message] of [
      ["UPDATE providers.provider_revisions SET configuration=configuration || '{\"tampered\":true}' WHERE id='019c0000-0000-7000-8000-000000000561'", /Provider Revision content is immutable/],
      ["UPDATE providers.profile_revisions SET settings=settings || '{\"tampered\":true}' WHERE id='019c0000-0000-7000-8000-000000000565'", /Profile Revision content is immutable/],
      ["DELETE FROM providers.provider_revisions WHERE id='019c0000-0000-7000-8000-000000000561'", /catalog records are immutable/],
    ] as const) {
      await client.query("SAVEPOINT immutable_probe");
      await assert.rejects(client.query(sql), message);
      await client.query("ROLLBACK TO SAVEPOINT immutable_probe");
    }
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await pool.end();
  }
});

function readinessEvidence(t: TestContext, input: {
  id: string; gateId: string; status: "Passed" | "Failed" | "Missing"; details: unknown;
}): void {
  t.diagnostic("readiness-evidence:" + JSON.stringify({ ...input, journey: t.name }));
}

function acceptanceEnvironment() {
  return { platform: process.platform, runtime: process.version,
    cpuModel: cpus()[0]?.model ?? "Unknown", memoryBytes: totalmem(),
    postgresQueryTimeoutMilliseconds: Number(process.env.PG_QUERY_TIMEOUT_MS ?? 10_000) };
}

// Corpus start is synchronous and can exceed fetch's five-minute header deadline,
// including Web's fetch proxy. Keep the Web-issued Owner Session and invoke the
// same public Platform HTTP command directly with a finite response deadline.
// A paired V2 corpus needs its declared three-hour serial execution budget plus
// response margin; other journeys retain the existing one-hour deadline.
async function startCorpusExperiment(baseUrl: string, sessionCookie: string, experimentId: string,
  responseTimeoutMilliseconds = 3_600_000): Promise<ExperimentView> {
  const apiUrl = process.env.API_INTERNAL_URL;
  assert(sessionCookie.startsWith("platform_session="));
  const target = apiUrl ? `${apiUrl}/experiments/${experimentId}/start` : `${baseUrl}/api/experiments/${experimentId}/start`;
  const authentication = apiUrl ? { authorization: `Bearer ${sessionCookie.slice("platform_session=".length)}` } : { cookie: sessionCookie };
  return new Promise((resolve, reject) => {
    const request = httpRequest(target, {
      method: "POST", headers: { ...authentication, "idempotency-key": randomUUID() },
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.once("error", reject);
      response.once("end", () => {
        try {
          const body = Buffer.concat(chunks).toString("utf8");
          assert.equal(response.statusCode, 200, `Corpus Experiment start must succeed: ${body}`);
          resolve(JSON.parse(body) as ExperimentView);
        } catch (error) { reject(error); }
      });
    });
    request.setTimeout(responseTimeoutMilliseconds, () => request.destroy(new Error("corpus_experiment_timeout")));
    request.once("error", reject);
    request.end();
  });
}

async function renewCorpusSession(baseUrl: string, clientIdentityId: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(response.status, 201);
  const session = await response.json();
  assert.equal(session.clientIdentity.id, clientIdentityId);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  assert(cookie);
  return cookie;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createAcceptanceExecutionRepository(pool: Pool) {
  const payloadRoot = process.env.PAYLOAD_STORAGE_ROOT;
  assert(payloadRoot, "PAYLOAD_STORAGE_ROOT is required for execution acceptance tests");
  const payloadStore = createFilePayloadStore(payloadRoot);
  const repository = createPostgresExecutionRepository(pool, { payloadExists: payloadStore.exists });
  return {
    ...repository,
    createOperationRun(input: Omit<Parameters<typeof repository.createOperationRun>[0], "resultCache">
      & { resultCache?: Parameters<typeof repository.createOperationRun>[0]["resultCache"] }) {
      return repository.createOperationRun({ resultCache: { mode: "Bypass" }, ...input });
    },
  };
}

async function dropIsolatedDatabase(controlPool: Pool, databaseName: string): Promise<void> {
  assert.match(databaseName, /^[a-z0-9_]+$/);
  const deadline = Date.now() + 5_000;
  for (;;) {
    const clients = await controlPool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = $1 AND backend_type = 'client backend'`, [databaseName]);
    if (clients.rows[0]!.count === 0) break;
    assert(Date.now() < deadline, `Connections to ${databaseName} did not close after ending its pool`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await controlPool.query(`DROP DATABASE "${databaseName}"`);
}

async function runIsolatedWorker(input: {
  queueName: string;
  workerInstanceId: string;
  faultPoint?: "before-processor" | "after-processor";
  leaseDurationMilliseconds?: number;
  verifyFaultPoint?: (message: { jobId: string; attemptId: string; leaseGeneration: number }) => Promise<void>;
}): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./crash-worker.js", import.meta.url))], {
    env: {
      ...process.env,
      EXECUTION_QUEUE_NAME: input.queueName,
      WORKER_INSTANCE_ID: input.workerInstanceId,
      EXECUTION_LEASE_DURATION_MS: String(input.leaseDurationMilliseconds ?? 120_000),
      ...(input.faultPoint ? { EXECUTION_FAULT_POINT: input.faultPoint } : {}),
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stderr = "";
  assert(child.stderr);
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    let faultVerified = false;
    const deadline = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("isolated_worker_fault_setup_timed_out"));
    }, 90_000);
    child.on("message", async (value: unknown) => {
      if (!input.faultPoint) return;
      try {
        assert(value && typeof value === "object");
        const message = value as { type: string; faultPoint: string; jobId: string; attemptId: string; leaseGeneration: number };
        assert.equal(message.type, "fault-ready");
        assert.equal(message.faultPoint, input.faultPoint);
        assert(input.verifyFaultPoint, "crash verification must inspect the claimed Job");
        await input.verifyFaultPoint(message);
        assert.equal(child.exitCode, null, "Worker must remain alive at its fault point");
        assert.equal(child.signalCode, null);
        assert.equal(child.connected, true);
        faultVerified = true;
        child.send({ type: "trigger-fault" });
      } catch (error) {
        clearTimeout(deadline);
        child.kill("SIGKILL");
        reject(error);
      }
    });
    child.once("error", (error) => { clearTimeout(deadline); reject(error); });
    child.once("exit", (code, signal) => {
      clearTimeout(deadline);
      if (input.faultPoint && !faultVerified) {
        reject(new Error(`isolated_worker_fault_not_reached:${code}:${signal}:${stderr}`));
      } else if (code) reject(new Error(`isolated_worker_failed:${code}:${stderr}`));
      else resolve({ code, signal });
    });
  });
}

async function ingestPdf(input: {
  baseUrl: string;
  sessionCookie: string;
  journeyId: string;
  name: string;
  pdf: Buffer;
}) {
  const sha256 = createHash("sha256").update(input.pdf).digest("hex");
  const ingestionResponse = await fetch(`${input.baseUrl}/api/ingestion-sessions`, {
    method: "POST",
    headers: {
      cookie: input.sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-ingestion-${input.journeyId}-${input.name}`,
    },
    body: JSON.stringify({
      originalName: input.name,
      declaredMediaType: "application/pdf",
      expectedSizeBytes: input.pdf.byteLength,
      expectedSha256: sha256,
    }),
  });
  assert.equal(ingestionResponse.status, 201);
  const ingestion = await ingestionResponse.json();
  assert.equal(ingestion.schemaVersion, "ingestion-request-v1");
  assert.equal(ingestion.resourceVersion, 1);
  assert.deepEqual(ingestion.allowedActions, ["UploadIngestionPayload"]);
  const uploadResponse = await fetch(`${input.baseUrl}/api/ingestion-requests/${ingestion.id}/content`, {
    method: "PUT",
    headers: {
      cookie: input.sessionCookie,
      "content-type": "application/pdf",
      "idempotency-key": `acceptance-upload-${input.journeyId}-${input.name}`,
    },
    body: new Uint8Array(input.pdf),
  });
  assert.equal(uploadResponse.status, 200);
  const finalizedResponse = await fetch(
    `${input.baseUrl}/api/ingestion-requests/${ingestion.id}/finalize`,
    {
      method: "POST",
      headers: {
        cookie: input.sessionCookie,
        "idempotency-key": `acceptance-finalize-${input.journeyId}-${input.name}`,
      },
    },
  );
  assert.equal(finalizedResponse.status, 200);
  return finalizedResponse.json();
}

async function uploadCorruptedPdf(input: {
  baseUrl: string;
  sessionCookie: string;
  journeyId: string;
  name: string;
  pdf: Buffer;
}) {
  const sha256 = createHash("sha256").update(input.pdf).digest("hex");
  const ingestionResponse = await fetch(`${input.baseUrl}/api/ingestion-sessions`, {
    method: "POST",
    headers: {
      cookie: input.sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-corrupt-ingestion-${input.journeyId}-${input.name}`,
    },
    body: JSON.stringify({
      originalName: input.name,
      declaredMediaType: "application/pdf",
      expectedSizeBytes: input.pdf.byteLength,
      expectedSha256: sha256,
    }),
  });
  assert.equal(ingestionResponse.status, 201);
  const ingestion = await ingestionResponse.json();
  const uploadResponse = await fetch(`${input.baseUrl}/api/ingestion-requests/${ingestion.id}/content`, {
    method: "PUT",
    headers: {
      cookie: input.sessionCookie,
      "content-type": "application/pdf",
      "idempotency-key": `acceptance-corrupt-upload-${input.journeyId}-${input.name}`,
    },
    body: new Uint8Array(input.pdf),
  });
  assert.equal(uploadResponse.status, 200);
  return { ingestionId: ingestion.id, uploadBody: await uploadResponse.json() };
}

function buildPdf(pageCount: 0 | 1 | 3 | 21 | 2001, caseRevision = "default"): Buffer {
  const objects = pageCount === 1
    ? [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
    ]
    : pageCount === 3 || pageCount === 21 || pageCount === 2001 ? [
      "<< /Type /Catalog /Pages 2 0 R >>",
      `<< /Type /Pages /Kids [${Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(" ")}] /Count ${pageCount} >>`,
      ...Array.from({ length: pageCount }, () => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>"),
    ] : [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [] /Count 0 >>",
    ];
  let body = `%PDF-1.7\n% acceptance-case ${caseRevision}\n`;
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  body += offsets.slice(1).map((offset) => `${offset.toString().padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, "utf8");
}

async function buildDocumentPdf(): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), "document-pdf-fixture-"));
  const output = join(directory, "document.pdf");
  try {
    const script = fileURLToPath(new URL("./generate_document_pdf.py", import.meta.url));
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/opt/pypdf/bin/python", [script, output], { env: {}, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`fixture_generation_failed:${stderr}`)));
    });
    return await readFile(output);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function buildDoclingDocumentPdf(): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), "docling-document-pdf-fixture-"));
  const output = join(directory, "docling-document.pdf");
  try {
    const script = fileURLToPath(new URL("./generate_docling_pdf.py", import.meta.url));
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/opt/pypdf/bin/python", [script, output], {
        env: {}, stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", reject);
      child.once("exit", (code) => code === 0
        ? resolve()
        : reject(new Error(`docling_fixture_generation_failed:${stderr}`)));
    });
    return await readFile(output);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function buildScannedPdf(): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), "scanned-pdf-fixture-"));
  const output = join(directory, "scanned.pdf");
  try {
    const script = fileURLToPath(new URL("./generate_scanned_pdf.py", import.meta.url));
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/opt/pypdf/bin/python", [script, "scanned", output], {
        env: {}, stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`fixture_generation_failed:${stderr}`)));
    });
    return await readFile(output);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function buildCorruptPdf(mode: "repairable" | "partial" | "failed" | "unsafe"): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), "corrupt-pdf-fixture-"));
  const output = join(directory, "corrupted.pdf");
  try {
    const script = fileURLToPath(new URL("./generate_corrupt_pdf.py", import.meta.url));
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/opt/pypdf/bin/python", [script, mode, output], {
        env: {}, stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`corrupt_fixture_generation_failed:${stderr}`)));
    });
    return await readFile(output);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function buildEncryptedPdf(): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), "encrypted-pdf-fixture-"));
  const output = join(directory, "encrypted.pdf");
  try {
    const script = fileURLToPath(new URL("./generate_encrypted_pdf.py", import.meta.url));
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/opt/pypdf/bin/python", [script, output], {
        env: {}, stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`encrypted_fixture_generation_failed:${stderr}`)));
    });
    return await readFile(output);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function buildCorpusPdf(caseKey: string, corrected = false): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), "corpus-pdf-fixture-"));
  const output = join(directory, `${caseKey}.pdf`);
  try {
    const script = fileURLToPath(new URL(corrected ? "./generate_digital_corpus_v2.py" : "./generate_corpus_pdfs.py", import.meta.url));
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/opt/pypdf/bin/python", [script, caseKey, output], {
        env: {}, stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`corpus_fixture_generation_failed:${stderr}`)));
    });
    return await readFile(output);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function downloadArtifact(input: {
  baseUrl: string;
  sessionCookie: string;
  artifactId: string;
  key: string;
}): Promise<{ contentType: string | null; body: string }> {
  const grantResponse = await fetch(`${input.baseUrl}/api/artifacts/${input.artifactId}/download-grants`, {
    method: "POST",
    headers: {
      cookie: input.sessionCookie,
      "content-type": "application/json",
      "idempotency-key": input.key,
    },
    body: JSON.stringify({ representation: "original", maximumBytes: 2_000_000 }),
  });
  assert.equal(grantResponse.status, 201);
  const grant = await grantResponse.json();
  const response = await fetch(`${input.baseUrl}/api/downloads/${grant.id}`, {
    headers: { cookie: input.sessionCookie, "x-download-token": grant.token },
  });
  assert.equal(response.status, 200);
  return { contentType: response.headers.get("content-type"), body: await response.text() };
}

function acceptanceWorkerCapabilities(workerInstanceId: string, observedAt: Date) {
  return {
    workerCapabilitySnapshotId: randomUUID(),
    workerCapabilitySnapshot: {
      schemaVersion: "worker-capability-snapshot-v1" as const,
      workerInstanceId,
      executionEnvironment: "Local" as const,
      runtimeRevision: localExecutionRuntimeRevision,
      adapters: [{ id: "pypdf", revision: "pypdf-adapter-v1" }],
      runtimeAssets: [{ id: "pypdf", revision: "5.9.0" }],
      resourceClasses: ["io", "light.cpu", "standard.cpu", "heavy.cpu"] satisfies ResourceClass[],
      capacity: {
        cpuCores: 4,
        memoryBytes: 12 * 1024 ** 3,
        temporaryStorageBytes: 8 * 1024 ** 3,
      },
      available: {
        cpuCores: 4,
        memoryBytes: 12 * 1024 ** 3,
        temporaryStorageBytes: 8 * 1024 ** 3,
      },
      observedAt: observedAt.toISOString(),
    },
  };
}

async function waitForOperationRun(input: {
  baseUrl: string;
  sessionCookie: string;
  operationRunId: string;
  timeoutMilliseconds?: number;
  renewSession?: () => Promise<string>;
}) {
  const deadline = Date.now() + (input.timeoutMilliseconds ?? 60_000);
  while (Date.now() < deadline) {
    const response = await fetch(`${input.baseUrl}/api/operation-runs/${input.operationRunId}`, {
      headers: { cookie: input.sessionCookie },
    });
    if (response.status === 401) {
      assert(input.renewSession, `Owner Session expired while observing Operation Run ${input.operationRunId}`);
      // Retry only the rejected GET with a new session, never the start command.
      input.sessionCookie = await input.renewSession();
      continue;
    }
    if (response.status === 200) {
      const operationRun = await response.json();
      if (["Succeeded", "Failed", "Cancelled"].includes(operationRun.status)) return operationRun;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.fail(`Operation Run ${input.operationRunId} did not finish`);
}

async function waitForOperationProgress(input: {
  baseUrl: string;
  sessionCookie: string;
  operationRunId: string;
  timeoutMilliseconds?: number;
}) {
  const deadline = Date.now() + (input.timeoutMilliseconds ?? 10_000);
  let lastRun: unknown;
  while (Date.now() < deadline) {
    const response = await fetch(`${input.baseUrl}/api/operation-runs/${input.operationRunId}`, {
      headers: { cookie: input.sessionCookie },
    });
    assert.equal(response.status, 200);
    const operationRun = await response.json();
    lastRun = operationRun;
    if (
      operationRun.status === "Running"
      && operationRun.progress?.phase === "Inspection"
      && operationRun.progress?.unit === "media"
      && operationRun.progress?.completed === 0
    ) return operationRun;
    if (["Succeeded", "Failed", "Cancelled"].includes(operationRun.status)) {
      assert.fail(`Operation Run ${input.operationRunId} finished before in-flight progress was observed`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`Operation Run ${input.operationRunId} did not report in-flight media progress: ${JSON.stringify(lastRun)}`);
}

async function operationEvents(input: {
  baseUrl: string;
  sessionCookie: string;
  operationRunId: string;
  afterSequence?: number;
}) {
  const response = await fetch(input.baseUrl + "/api/operation-runs/" + input.operationRunId + "/events", {
    headers: {
      cookie: input.sessionCookie,
      accept: "text/event-stream",
      ...(input.afterSequence === undefined ? {} : { "last-event-id": String(input.afterSequence) }),
    },
  });
  const body = await response.text();
  return {
    response,
    body,
    events: body.split("\n\n").flatMap((message) => {
      const data = message.split("\n").find((line) => line.startsWith("data: "));
      return data ? [JSON.parse(data.slice("data: ".length))] : [];
    }),
  };
}

test("Worker runtime observation recovers after a failed launcher probe", async () => {
  // Separate module instance so this fault cannot poison other acceptance Workers.
  const moduleUrl = new URL("../../src/execution/worker-resources.js", import.meta.url);
  moduleUrl.searchParams.set("runtime-recovery", randomUUID());
  const { observeLocalWorkerCapabilitySnapshot } = await import(moduleUrl.href) as
    typeof import("../../src/execution/worker-resources.js");
  const previousLauncher = process.env.PDF_SANDBOX_LAUNCHER;
  const observe = () => observeLocalWorkerCapabilitySnapshot({
    workerInstanceId: "acceptance-runtime-recovery", observedAt: new Date(),
    clock: () => new Date(),
  });
  try {
    process.env.PDF_SANDBOX_LAUNCHER = "/missing-runtime-probe-launcher";
    const unavailable = await observe();
    assert.match(unavailable.runtimeRevision, /python-unavailable$/);
    assert.deepEqual(unavailable.adapters, []);
    assert(Date.now() - Date.parse(unavailable.observedAt) < 5_000);
    delete process.env.PDF_SANDBOX_LAUNCHER;
    const recovered = await observe();
    assert.equal(recovered.runtimeRevision, "node-22.19.0-python-3.13");
    assert(recovered.adapters.some((adapter) => adapter.id === "pypdf"));
    assert(Date.now() - Date.parse(recovered.observedAt) < 5_000);
  } finally {
    if (previousLauncher === undefined) delete process.env.PDF_SANDBOX_LAUNCHER;
    else process.env.PDF_SANDBOX_LAUNCHER = previousLauncher;
  }
});

const factoryWebActions: readonly import("../../src/security/access.js").PlatformAction[] = [
  "OpenOwnerSession",
  "GetPlatformStatus",
  "GetClientCapabilities",
  "GetSelectionRecommendation",
  "GetOwnerActionRequest",
  "CreateIngestionSession",
  "FetchIngestionSource",
  "UploadIngestionPayload",
  "FinalizeIngestion",
  "GetIngestionRequest",
  "CreateDownloadGrant",
  "DownloadArtifact",
  "GetArtifact",
  "GetArtifactDisplay",
  "UpdateArtifactDisplay",
  "PinArtifact",
  "UnpinArtifact",
  "RequestArtifactDeletion",
  "RestoreArtifact",
  "RepairArtifact",
  "StartOperationRun",
  "GetOperationRun",
  "SubscribeOperationRunEvents",
  "RequestOperationCancellation",
  "HoldOperation",
  "ResumeOperation",
  "ApproveDisclosurePlan",
  "CreateEasyModeGrant",
  "ListEasyModeGrants",
  "RevokeEasyModeGrant",
  "GetProviderCatalog",
  "SetOwnerDefault",
  "AttemptPdfRecovery",
  "GetRecoveryAttempt",
  "GetPartialRecoveryReport",
  "PublishWorkflowDefinition",
  "GetWorkflowDefinition",
  "StartWorkflowRun",
  "GetWorkflowRun",
  "CancelWorkflowRun",
  "HoldWorkflowRun",
  "ResumeWorkflowRun",
  "RerunWorkflowStep",
  "RestoreWorkflowStepResult",
  "ApplyResultSelection",
  "CreateCollection",
  "GetCollection",
  "AddDocumentToCollection",
  "RemoveDocumentFromCollection",
  "RebuildCollectionIndex",
  "ReconcileCollectionIndex",
  "SearchCollection",
  "CreateExperiment",
  "GetExperiment",
  "StartExperiment",
  "CancelExperiment",
  "CreateManualReview",
  "GetManualReview",
  "RecordManualJudgment",
  "CreateResultSelection",
  "GetResultSelections",
  "CreatePromotionProposal",
  "GetPromotionProposal",
  "ApplyOwnerPromotion",
  "RegisterCorpusCase",
  "GetCorpusRevision",
  "CreateCorpusReport",
  "GetCorpusReport",
  "PublishCorpusReport",
  "RecordCaseAdjudication",
  "CreateBackup",
  "GetBackup",
  "ListBackups",
  "RestoreBackup",
  "GetRestore",
  "ListRestores",
];

test("local HTTP journey reaches the migrated PostgreSQL-backed platform", async t => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });

  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const session = await sessionResponse.json();
  assert.equal(session.clientIdentity.displayName, "Local Web (local-web-1)");
  assert.equal("sessionToken" in session, false);
  assert.equal(session.commandReceipt.status, "Accepted");
  assert.equal(session.commandReceipt.resource.type, "OwnerSession");

  const capabilitiesResponse = await fetch(`${baseUrl}/api/client/capabilities`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(capabilitiesResponse.status, 200);
  assert.deepEqual(await capabilitiesResponse.json(), {
    clientIdentityId: session.clientIdentity.id,
    capabilities: [...factoryWebActions],
  });

  const response = await fetch(`${baseUrl}/api/platform/status`, {
    headers: { cookie: sessionCookie },
  });

  assert.equal(response.status, 200);
  const platformStatus = await response.json();
  assert.deepEqual(platformStatus, {
    status: "ready",
    services: {
      api: "available",
      database: "available",
      cache: "available",
    },
    databaseMigration: expectedDatabaseSchemaVersion,
  });
  const catalogs = [];
  for (const capability of ["ExtractDigitalPdf", "OcrScannedPdf", "Transcribe"]) {
    const observed: Response = await fetch(`${baseUrl}/api/provider-catalog?capability=${capability}`, { headers: { cookie: sessionCookie } });
    assert.equal(observed.status, 200);
    const catalog: ProviderCatalogView = await observed.json();
    catalogs.push({ capability, contractRevision: catalog.capability.contractRevision,
      catalogSnapshot: catalog.catalogSnapshot,
      providerRevisions: catalog.providers.flatMap(provider => provider.revisions.map(revision => ({
        providerId: provider.id, revisionId: revision.id, revision: revision.revision,
        bindings: revision.bindings.map(binding => ({ bindingId: binding.id, adapter: binding.adapter })),
      }))) });
  }
  readinessEvidence(t, { id: journeyId, gateId: "environment-contracts", status: "Passed",
    details: { executionEnvironment: acceptanceEnvironment(), databaseMigration: platformStatus.databaseMigration, catalogs } });

  const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF", "utf8");
  const ingestionResponse = await fetch(`${baseUrl}/api/ingestion-sessions`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-ingestion-${journeyId}`,
    },
    body: JSON.stringify({
      originalName: "acceptance.pdf",
      declaredMediaType: "application/pdf",
      expectedSizeBytes: pdf.byteLength,
      expectedSha256: "45a0c9cb285de42be92202ecf987556bbed9edd6095dae9e4152cb1f477977ce",
    }),
  });
  assert.equal(ingestionResponse.status, 201);
  const ingestion = await ingestionResponse.json();
  assert.equal(ingestion.commandReceipt.status, "Accepted");
  assert.equal(ingestion.commandReceipt.resource.type, "IngestionRequest");
  const ingestionReplayResponse = await fetch(`${baseUrl}/api/ingestion-sessions`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-ingestion-${journeyId}`,
    },
    body: JSON.stringify({
      originalName: "acceptance.pdf",
      declaredMediaType: "application/pdf",
      expectedSizeBytes: pdf.byteLength,
      expectedSha256: "45a0c9cb285de42be92202ecf987556bbed9edd6095dae9e4152cb1f477977ce",
    }),
  });
  assert.equal(ingestionReplayResponse.status, 201);
  assert.equal((await ingestionReplayResponse.json()).id, ingestion.id);

  const ingestionConflictResponse = await fetch(baseUrl + "/api/ingestion-sessions", {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": "acceptance-ingestion-" + journeyId,
    },
    body: JSON.stringify({
      originalName: "different.pdf",
      declaredMediaType: "application/pdf",
      expectedSizeBytes: pdf.byteLength,
      expectedSha256: "45a0c9cb285de42be92202ecf987556bbed9edd6095dae9e4152cb1f477977ce",
    }),
  });
  assert.equal(ingestionConflictResponse.status, 409);
  assert.equal((await ingestionConflictResponse.json()).error.code, "idempotency_key_conflict");

  const uploadResponse = await fetch(`${baseUrl}/api/ingestion-requests/${ingestion.id}/content`, {
    method: "PUT",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/pdf",
      "idempotency-key": `acceptance-upload-${journeyId}`,
    },
    body: pdf,
  });
  assert.equal(uploadResponse.status, 200);
  const uploaded = await uploadResponse.json();
  assert.equal(uploaded.status, "Uploaded");
  assert.equal(uploaded.resourceVersion, 2);
  assert.deepEqual(uploaded.allowedActions, ["FinalizeIngestion", "AttemptPdfRecovery"]);
  assert.equal(uploaded.commandReceipt.status, "Accepted");

  const finalizeUrl = `${baseUrl}/api/ingestion-requests/${ingestion.id}/finalize`;
  const finalizeHeaders = {
    cookie: sessionCookie,
    "idempotency-key": `acceptance-finalize-${journeyId}`,
  };
  const finalizedResponse = await fetch(finalizeUrl, { method: "POST", headers: finalizeHeaders });
  assert.equal(finalizedResponse.status, 200);
  const finalized = await finalizedResponse.json();
  assert.equal(finalized.status, "Accepted");
  assert.equal(finalized.resourceVersion, 3);
  assert.deepEqual(finalized.allowedActions, []);
  assert.equal(finalized.commandReceipt.status, "Accepted");
  assert.equal(finalized.artifact.schemaVersion, "artifact-v1");
  assert.equal(finalized.artifact.resourceVersion, 1);
  assert.equal(finalized.artifact.contentDescriptor.sha256, "45a0c9cb285de42be92202ecf987556bbed9edd6095dae9e4152cb1f477977ce");

  const retryResponse = await fetch(finalizeUrl, { method: "POST", headers: finalizeHeaders });
  assert.equal(retryResponse.status, 200);
  assert.equal((await retryResponse.json()).artifact.id, finalized.artifact.id);

  const grantResponse = await fetch(`${baseUrl}/api/artifacts/${finalized.artifact.id}/download-grants`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-download-${journeyId}`,
    },
    body: JSON.stringify({ representation: "original", maximumBytes: 8 }),
  });
  assert.equal(grantResponse.status, 201);
  const grant = await grantResponse.json();
  assert.equal("storageKey" in grant, false);
  assert.equal(grant.commandReceipt.status, "Accepted");
  const grantReplayResponse = await fetch(
    `${baseUrl}/api/artifacts/${finalized.artifact.id}/download-grants`,
    {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-download-${journeyId}`,
      },
      body: JSON.stringify({ representation: "original", maximumBytes: 8 }),
    },
  );
  assert.equal(grantReplayResponse.status, 201);
  const grantReplay = await grantReplayResponse.json();
  assert.equal(grantReplay.token, grant.token);
  assert.equal(grantReplay.commandReceipt.commandId, grant.commandReceipt.commandId);
  const receiptPool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const persistedGrant = await receiptPool.query<{ result: unknown }>(
      `SELECT result FROM control_plane.command_receipts
        WHERE command_type = 'CreateDownloadGrant' AND resource_id = $1`,
      [grant.id],
    );
    assert.equal(JSON.stringify(persistedGrant.rows[0]?.result).includes(grant.token), false);
    assert.equal("token" in (persistedGrant.rows[0]?.result as object), false);
  } finally {
    await receiptPool.end();
  }

  const downloadResponse = await fetch(`${baseUrl}/api/downloads/${grant.id}`, {
    headers: {
      cookie: sessionCookie,
      "x-download-token": grant.token,
      range: "bytes=0-7",
    },
  });
  assert.equal(downloadResponse.status, 206);
  assert.equal(downloadResponse.headers.get("content-range"), `bytes 0-7/${pdf.byteLength}`);
  assert.deepEqual(Buffer.from(await downloadResponse.arrayBuffer()), pdf.subarray(0, 8));

  const reusedGrantResponse = await fetch(`${baseUrl}/api/downloads/${grant.id}`, {
    headers: {
      cookie: sessionCookie,
      "x-download-token": grant.token,
      range: "bytes=0-7",
    },
  });
  assert.equal(reusedGrantResponse.status, 401);
  assert.equal((await reusedGrantResponse.json()).error.code, "invalid_download_grant");

  const rejectedSessionResponse = await fetch(`${baseUrl}/api/ingestion-sessions`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-rejected-ingestion-${journeyId}`,
    },
    body: JSON.stringify({
      originalName: "misleading.png",
      declaredMediaType: "image/png",
      expectedSizeBytes: pdf.byteLength,
      expectedSha256: "45a0c9cb285de42be92202ecf987556bbed9edd6095dae9e4152cb1f477977ce",
    }),
  });
  assert.equal(rejectedSessionResponse.status, 201);
  const rejectedSession = await rejectedSessionResponse.json();
  const rejectedUploadResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${rejectedSession.id}/content`,
    {
      method: "PUT",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/pdf",
        "idempotency-key": `acceptance-rejected-upload-${journeyId}`,
      },
      body: pdf,
    },
  );
  assert.equal(rejectedUploadResponse.status, 200);
  const rejectedFinalizeResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${rejectedSession.id}/finalize`,
    {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "idempotency-key": `acceptance-rejected-finalize-${journeyId}`,
      },
    },
  );
  assert.equal(rejectedFinalizeResponse.status, 200);
  const rejectedFinalize = await rejectedFinalizeResponse.json();
  assert.deepEqual({
    ...rejectedFinalize,
    commandReceipt: undefined,
  }, {
    schemaVersion: "ingestion-request-v1",
    id: rejectedSession.id,
    resourceVersion: 3,
    allowedActions: [],
    status: "Rejected",
    originalName: "misleading.png",
    declaredMediaType: "image/png",
    expectedSizeBytes: pdf.byteLength,
    expectedSha256: "45a0c9cb285de42be92202ecf987556bbed9edd6095dae9e4152cb1f477977ce",
    actualSizeBytes: pdf.byteLength,
    actualSha256: "45a0c9cb285de42be92202ecf987556bbed9edd6095dae9e4152cb1f477977ce",
    detectedMediaType: "application/pdf",
    rejectionCode: "media_type_mismatch",
    commandReceipt: undefined,
  });
  assert.equal(rejectedFinalize.commandReceipt.schemaVersion, "command-receipt-v1");
  assert.equal(rejectedFinalize.commandReceipt.status, "Accepted");
  assert.equal(rejectedFinalize.commandReceipt.resource.id, rejectedSession.id);
  assert.equal(rejectedFinalize.commandReceipt.resource.type, "IngestionRequest");
  assert.equal(
    rejectedFinalize.commandReceipt.resource.queryHref,
    `/ingestion-requests/${rejectedSession.id}`,
  );

  const blockedFetchResponse = await fetch(`${baseUrl}/api/ingestion-fetches`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-blocked-fetch-${journeyId}`,
    },
    body: JSON.stringify({
      sourceUrl: "http://169.254.169.254/latest/meta-data",
      originalName: "metadata",
      declaredMediaType: "application/octet-stream",
    }),
  });
  assert.equal(blockedFetchResponse.status, 422);
  const blockedFetch = await blockedFetchResponse.json();
  assert.equal(blockedFetch.error.code, "fetch_address_blocked");
  assert.equal("sourceUrl" in blockedFetch.error, false);
  assert.equal(blockedFetch.commandReceipt.status, "Rejected");
  const blockedFetchReplayResponse = await fetch(`${baseUrl}/api/ingestion-fetches`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-blocked-fetch-${journeyId}`,
    },
    body: JSON.stringify({
      sourceUrl: "http://169.254.169.254/latest/meta-data",
      originalName: "metadata",
      declaredMediaType: "application/octet-stream",
    }),
  });
  assert.equal(blockedFetchReplayResponse.status, 422);
  const blockedFetchReplay = await blockedFetchReplayResponse.json();
  assert.equal(blockedFetchReplay.commandReceipt.commandId, blockedFetch.commandReceipt.commandId);

  const blockedRequestResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${blockedFetch.error.ingestionRequestId}`,
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(blockedRequestResponse.status, 200);
  assert.deepEqual(await blockedRequestResponse.json(), {
    schemaVersion: "ingestion-request-v1",
    id: blockedFetch.error.ingestionRequestId,
    resourceVersion: 3,
    allowedActions: [],
    status: "Rejected",
    originalName: "metadata",
    declaredMediaType: "application/octet-stream",
    rejectionCode: "fetch_address_blocked",
  });

  const publicFetchResponse = await fetch(`${baseUrl}/api/ingestion-fetches`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-public-fetch-${journeyId}`,
    },
    body: JSON.stringify({
      sourceUrl: "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf",
      originalName: "w3c-dummy.pdf",
      declaredMediaType: "application/pdf",
    }),
  });
  assert.equal(publicFetchResponse.status, 201, await publicFetchResponse.clone().text());
  const publicFetch = await publicFetchResponse.json();
  assert.equal(publicFetch.status, "Accepted");
  assert.equal(publicFetch.detectedMediaType, "application/pdf");
  assert.equal(publicFetch.actualSizeBytes, 13_264);
  assert.equal(publicFetch.artifact.contentDescriptor.sizeBytes, 13_264);
  assert.equal(publicFetch.artifact.provenance.ingestionRequestId, publicFetch.id);
});

test("digital PDF extraction publishes legal Document IR and a rebuildable Markdown projection", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for operational execution verification");
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const accepted = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "bilingual-columns-table.pdf",
    pdf: await buildDocumentPdf(),
  });

  const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-extract-digital-pdf-${journeyId}`,
    },
    body: JSON.stringify({ capability: "ExtractDigitalPdf", artifactId: accepted.artifact.id }),
  });
  assert.equal(startResponse.status, 202);
  const started = await startResponse.json();
  assert.equal(started.capability, "ExtractDigitalPdf");
  assert.equal(started.selectionDecision.adapter, "Digital PDF Adapter");

  const succeeded = await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: started.id,
    // Include cold runtime discovery / queue admission; sandbox limits stay unchanged.
    timeoutMilliseconds: 240_000,
  });
  assert.equal(succeeded.status, "Succeeded");
  assert.equal(succeeded.result.schemaVersion, "document-ir-v3");
  assert.equal(succeeded.result.pages.length, 3);
  assert.equal(succeeded.outputManifest.outputs.documentIr?.length, 1);
  assert.equal(succeeded.outputManifest.outputs.markdown?.length, 1);

  const documentIrDownload = await downloadArtifact({
    baseUrl,
    sessionCookie,
    artifactId: succeeded.outputManifest.outputs.documentIr![0],
    key: `acceptance-download-document-ir-${journeyId}`,
  });
  const documentIr = JSON.parse(documentIrDownload.body);
  assert.equal(documentIr.schemaVersion, "document-ir-v3");
  assert.deepEqual(documentIr.pages.map((page: { index: number }) => page.index), [1, 2, 3]);
  assert(documentIr.pages.every((page: { label?: string }) => typeof page.label === "string"));
  assert(documentIr.pages.every((page: { readingOrder: string[] }) => page.readingOrder.length > 0));
  const elementsById = new Map(documentIr.elements.map((element: { id: string }) => [element.id, element]));
  const regionsById = new Map(documentIr.regions.map((region: { id: string }) => [region.id, region]));
  const firstPageTexts = documentIr.pages[0].readingOrder.slice(0, 4).map((regionId: string) => {
    const region = regionsById.get(regionId) as { elementId: string };
    const element = elementsById.get(region.elementId) as { textRuns: Array<{ text: string }> };
    return element.textRuns.map((run) => run.text).join("");
  });
  assert.deepEqual(firstPageTexts, [
    "Left column first",
    "Left column second",
    "مرحبا بالعالم",
    "النص العربي",
  ]);
  assert(documentIr.elements.some((element: { textRuns: Array<{ language?: string; direction: string }> }) =>
    element.textRuns.some((run) => run.language === "ar" && run.direction === "RTL")));
  const spanningTable = documentIr.elements.find((element: { kind: string; regionIds: string[] }) =>
    element.kind === "Table" && element.regionIds.length === 2);
  assert(spanningTable, "a semantic Table Element must span page-local Regions");
  const spanningPages = spanningTable.regionIds.map((regionId: string) =>
    documentIr.regions.find((region: { id: string; pageIndex: number }) => region.id === regionId).pageIndex);
  assert.deepEqual(spanningPages, [1, 2]);
  const renderedPage = documentIr.elements.find((element: { kind: string; image?: { source: string } }) =>
    element.kind === "Image" && element.image?.source === "RenderedPage");
  assert(renderedPage, "a page without embedded text or tables must retain its rendered appearance evidence");

  const markdownDownload = await downloadArtifact({
    baseUrl,
    sessionCookie,
    artifactId: succeeded.outputManifest.outputs.markdown![0],
    key: `acceptance-download-markdown-${journeyId}`,
  });
  assert.match(markdownDownload.body, /<!-- page:index=1 label=1 -->/);
  assert.match(markdownDownload.body, /مرحبا بالعالم/);
  assert.match(markdownDownload.body, /\| Name \| Value \|/);
  assert.match(
    markdownDownload.body,
    /<!-- page:index=2 label=2 -->\n<!-- continued:element-table-1-1 -->\n\| Name \| Value \|[\s\S]*\| Beta \| 2 \|/,
  );
  assert.match(markdownDownload.body, /<!-- page:index=3 label=3 -->\n<!-- image:/);

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const evidence = await pool.query<{
      raw_media_type: string;
      ir_media_type: string;
      markdown_media_type: string;
      distinct_artifacts: string;
    }>(
      `SELECT raw.media_type AS raw_media_type,
              ir_descriptor.media_type AS ir_media_type,
              markdown_descriptor.media_type AS markdown_media_type,
              COUNT(DISTINCT provenance.artifact_id)::text AS distinct_artifacts
         FROM execution.raw_evidence raw
         JOIN artifacts.operation_provenance provenance ON provenance.operation_run_id = raw.operation_run_id
         JOIN artifacts.artifacts ir_artifact
           ON ir_artifact.id = (SELECT (manifest.outputs->'documentIr'->>0)::uuid
                                  FROM execution.output_manifests manifest
                                 WHERE manifest.operation_run_id = raw.operation_run_id)
         JOIN artifacts.content_descriptors ir_descriptor ON ir_descriptor.id = ir_artifact.content_descriptor_id
         JOIN artifacts.artifacts markdown_artifact
           ON markdown_artifact.id = (SELECT (manifest.outputs->'markdown'->>0)::uuid
                                        FROM execution.output_manifests manifest
                                       WHERE manifest.operation_run_id = raw.operation_run_id)
         JOIN artifacts.content_descriptors markdown_descriptor
           ON markdown_descriptor.id = markdown_artifact.content_descriptor_id
        WHERE raw.operation_run_id = $1
        GROUP BY raw.media_type, ir_descriptor.media_type, markdown_descriptor.media_type`,
      [started.id],
    );
    assert.deepEqual(evidence.rows[0], {
      raw_media_type: "application/vnd.personal-platform.digital-pdf-evidence+json",
      ir_media_type: "application/vnd.personal-platform.document-ir+json",
      markdown_media_type: "text/markdown; charset=utf-8",
      distinct_artifacts: "3",
    });

    const corrJourneyId = randomUUID();
    const targetElem = documentIr.elements.find(
      (element: { kind: string; textRuns?: Array<{ text: string }> }) =>
        element.kind === "Paragraph" && (element.textRuns?.length ?? 0) > 0,
    ) ?? documentIr.elements[0];
    assert(targetElem, "target element must exist in document IR");
    const originalReadingOrder = [...documentIr.pages[0].readingOrder];
    const reorderedPage1 = [...originalReadingOrder].reverse();

    const corrStartResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-correct-doc-ir-${corrJourneyId}`,
      },
      body: JSON.stringify({
        capability: "CorrectDocumentIr",
        artifactId: succeeded.outputManifest.outputs.documentIr![0],
        corrections: [
          {
            type: "UpdateText",
            elementId: targetElem.id,
            regionId: targetElem.regionIds[0],
            text: "Corrected Acceptance Text",
            direction: "LTR",
          },
          {
            type: "SetReadingOrder",
            pageIndex: 1,
            readingOrder: reorderedPage1,
          },
        ],
      }),
    });
    assert.equal(corrStartResponse.status, 202);
    const corrStarted = await corrStartResponse.json();
    assert.equal(corrStarted.capability, "CorrectDocumentIr");

    const corrSucceeded = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: corrStarted.id,
    });
    assert.equal(corrSucceeded.status, "Succeeded");
    assert.equal(corrSucceeded.result.schemaVersion, "document-ir-v3");
    assert.equal(corrSucceeded.outputManifest.outputs.documentIr?.length, 1);
    assert.equal(corrSucceeded.outputManifest.outputs.markdown?.length, 1);
    assert.equal(corrSucceeded.outputManifest.outputs.ragProjection?.length, 1);

    // Download derived Document IR
    const derivedIrDownload = await downloadArtifact({
      baseUrl,
      sessionCookie,
      artifactId: corrSucceeded.outputManifest.outputs.documentIr![0],
      key: `acceptance-download-derived-ir-${corrJourneyId}`,
    });
    const derivedIr = JSON.parse(derivedIrDownload.body);
    assert.equal(derivedIr.schemaVersion, "document-ir-v3");
    assert.deepEqual(derivedIr.pages[0].readingOrder, reorderedPage1);
    const derivedTargetElem = derivedIr.elements.find((e: { id: string }) => e.id === targetElem.id);
    assert.equal(derivedTargetElem.textRuns[0].text, "Corrected Acceptance Text");
    assert.equal(derivedTargetElem.textRuns[0].source, "OwnerCorrection");
    // Assert geometries are preserved
    assert.deepEqual(derivedIr.regions, documentIr.regions);

    // Download Markdown
    const corrMarkdownDownload = await downloadArtifact({
      baseUrl,
      sessionCookie,
      artifactId: corrSucceeded.outputManifest.outputs.markdown![0],
      key: `acceptance-download-corr-md-${corrJourneyId}`,
    });
    assert.match(corrMarkdownDownload.body, /Corrected Acceptance Text/);

    // Download RAG projection
    const corrRagDownload = await downloadArtifact({
      baseUrl,
      sessionCookie,
      artifactId: corrSucceeded.outputManifest.outputs.ragProjection![0],
      key: `acceptance-download-corr-rag-${corrJourneyId}`,
    });
    const corrRag = JSON.parse(corrRagDownload.body);
    assert.equal(corrRag.schemaVersion, "rag-projection-v2");
    assert.equal(corrRag.chunks.length, 3);
    assert.deepEqual(corrRag.chunks[0].regionIds, reorderedPage1);
    assert.match(corrRag.chunks[0].text, /Corrected Acceptance Text/);

    // Test Result Cache reuse for identical corrections
    const cacheReuseResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-correct-cache-${corrJourneyId}`,
      },
      body: JSON.stringify({
        capability: "CorrectDocumentIr",
        artifactId: succeeded.outputManifest.outputs.documentIr![0],
        corrections: [
          {
            type: "UpdateText",
            elementId: targetElem.id,
            regionId: targetElem.regionIds[0],
            text: "Corrected Acceptance Text",
            direction: "LTR",
          },
          {
            type: "SetReadingOrder",
            pageIndex: 1,
            readingOrder: reorderedPage1,
          },
        ],
      }),
    });
    assert.equal(cacheReuseResponse.status, 202);
    const cacheReused = await cacheReuseResponse.json();
    assert.equal(cacheReused.status, "Succeeded");
    assert.equal(cacheReused.resultSource.kind, "ResultCache");
    assert.equal(cacheReused.resultSource.operationRunId, corrStarted.id);
  } finally {
    await pool.end();
  }
});

test("Document IR v3 adopts real PDF merged cells/images atomically and rejects broken image lineage", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const journeyId = randomUUID();
  const session = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(session.status, 201);
  const sessionCookie = session.headers.get("set-cookie")!.split(";", 1)[0]!;
  const directory = await mkdtemp(join(tmpdir(), "t127-ir-"));
  const start = async (artifactId: string, capability: string, corrections?: unknown[]) => {
    const response = await fetch(`${baseUrl}/api/operation-runs`, { method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ artifactId, capability, forceExecution: true, ...(corrections ? { corrections } : {}) }) });
    assert.equal(response.status, 202, await response.clone().text());
    return waitForOperationRun({ baseUrl, sessionCookie, operationRunId: (await response.json()).id, timeoutMilliseconds: 240_000 });
  };
  try {
    const path = join(directory, "merged.pdf");
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/opt/pypdf/bin/python", [fileURLToPath(new URL("./generate_ir_v3_pdf.py", import.meta.url)), path], { env: {}, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = ""; child.stderr.on("data", chunk => { stderr += chunk; });
      child.once("error", reject); child.once("exit", code => code === 0 ? resolve() : reject(new Error(stderr)));
    });
    const accepted = await ingestPdf({ baseUrl, sessionCookie, journeyId, name: "merged.pdf", pdf: await readFile(path) });
    const succeeded = await start(accepted.artifact.id, "ExtractDigitalPdf");
    assert.equal(succeeded.status, "Succeeded");
    const ir = validateDocumentIr(succeeded.result);
    assert.equal(ir.schemaVersion, "document-ir-v3");
    const table = ir.elements.find(e => e.kind === "Table")!;
    assert.equal((table.table!.rows[0]![0] as { columnSpan: number }).columnSpan, 2);
    assert.equal(table.table!.rows[0]!.length, 1);
    const figure = ir.elements.find(e => e.kind === "Image")!;
    const image = figure.image!;
    assert.deepEqual(succeeded.outputManifest.outputs.images, [image.artifactId]);
    const downloaded = await downloadArtifactBinary({ baseUrl, sessionCookie, artifactId: image.artifactId!, key: randomUUID() });
    assert.equal(createHash("sha256").update(downloaded.buffer).digest("hex"), image.contentDescriptor!.sha256);
    const rows = await pool.query(`SELECT p.input_artifact_id,d.id,d.sha256 FROM artifacts.operation_provenance p
      JOIN artifacts.artifacts a ON a.id=p.artifact_id JOIN artifacts.content_descriptors d ON d.id=a.content_descriptor_id
      WHERE p.operation_run_id=$1 AND p.output_port='images'`, [succeeded.id]);
    assert.equal(rows.rowCount, 1); assert.equal(rows.rows[0].input_artifact_id, accepted.artifact.id);
    assert.equal(rows.rows[0].id, image.contentDescriptor!.id);
    const upgrade = await readFile(new URL("../../src/infrastructure/migrations/0064_document_ir_v3.sql", import.meta.url), "utf8");
    const drainGuard = upgrade.split("-- JSON IR history")[0]!;
    const upgradeClient = await pool.connect();
    try {
      await upgradeClient.query("BEGIN");
      await upgradeClient.query("UPDATE execution.operation_runs SET status='Running' WHERE id=$1", [succeeded.id]);
      await upgradeClient.query("SAVEPOINT upgrade_drain");
      await assert.rejects(upgradeClient.query(drainGuard), (error: unknown) => (error as { code?: string }).code === "55000");
      await upgradeClient.query("ROLLBACK TO SAVEPOINT upgrade_drain");
      await upgradeClient.query("ROLLBACK");
    } finally { upgradeClient.release(); }
    // The PDF contains no tagged caption relation. A supplied explicit relationship stays canonical.
    const caption = ir.elements.find(e => e.textRuns.some(r => r.text === "Figure caption"))!;
    assert(caption);
    ir.relations = [{ id: "explicit-caption", type: "CaptionOf", fromElementId: caption.id, toElementId: figure.id }];
    // Owning-interface fixture: materialize a typed prior IR, including deliberately malformed
    // historical sources below. The real API/Worker must refuse deriving official outputs from them.
    const seedIr = async (document: DocumentIr) => {
      const bytes = Buffer.from(JSON.stringify(document)), id = randomUUID();
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const payloads = createFilePayloadStore(process.env.PAYLOAD_STORAGE_ROOT!);
      const key = `t127-fixtures/${journeyId}/${id}.json`;
      await payloads.write(key, [bytes]);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await createExecutionArtifactAccess(client).adoptOperationOutputs({ operationRunId: succeeded.id,
          inputArtifactId: accepted.artifact.id, createdAt: new Date(), outputs: [{ artifactId: id,
            contentDescriptorId: randomUUID(), mediaType: "application/vnd.personal-platform.document-ir+json",
            storageKey: key, sha256, sizeBytes: bytes.length, outputPort: "testFixture" }] });
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
      return { artifact: { id } };
    };
    const supplied = await seedIr(ir);
    const corrected = await start(supplied.artifact.id, "CorrectDocumentIr", [
      { type: "UpdateTableCell", elementId: table.id, row: 0, column: 0, text: "عنوان مصحح" },
      { type: "UpdateText", elementId: caption.id, text: "تعليق موثق", direction: "RTL" },
    ]);
    assert.equal(corrected.status, "Succeeded");
    assert.deepEqual(corrected.result.regions, ir.regions);
    assert.deepEqual(corrected.result.relations, ir.relations);
    assert.deepEqual(corrected.result.elements.find((e: any) => e.id === figure.id).image, image);
    assert.equal(corrected.outputManifest.outputs.images, undefined, "correction reuses image identity");
    const refs = await pool.query(`SELECT image_artifact_id FROM artifacts.document_image_references WHERE document_artifact_id=$1`, [corrected.outputManifest.outputs.documentIr[0]]);
    assert.deepEqual(refs.rows, [{ image_artifact_id: image.artifactId }]);
    const rejectedOperationIds: string[] = [];
    for (const mutate of [
      (document: DocumentIr) => { document.elements.find(e => e.kind === "Image")!.image!.artifactId = randomUUID(); },
      (document: DocumentIr) => { document.elements.find(e => e.kind === "Image")!.image!.contentDescriptor!.id = randomUUID(); },
      (document: DocumentIr) => { document.elements.find(e => e.kind === "Image")!.image!.width = 9; },
      (document: DocumentIr) => { document.elements.find(e => e.kind === "Image")!.image!.provenance!.pageIndex = 2; },
      (document: DocumentIr) => { document.relations![0]!.toElementId = "absent"; },
    ]) {
      const broken = structuredClone(ir); mutate(broken);
      const input = await seedIr(broken);
      const failed = await start(input.artifact.id, "CorrectDocumentIr", []);
      assert.equal(failed.status, "Failed");
      rejectedOperationIds.push(failed.id);
      assert.equal(failed.outputManifest, undefined);
      const count = await pool.query(`SELECT count(*)::int AS count FROM artifacts.operation_provenance WHERE operation_run_id=$1`, [failed.id]);
      assert.equal(count.rows[0].count, 0, "no partially adopted IR/Markdown/image on any failed reference");
    }
    await mkdir("/readiness/t127-ir-v3", { recursive: true });
    await writeFile("/readiness/t127-ir-v3/source.pdf", await readFile(path));
    await writeFile("/readiness/t127-ir-v3/image.png", downloaded.buffer);
    await writeFile("/readiness/t127-ir-v3/source-ir.json", JSON.stringify(succeeded.result, null, 2));
    await writeFile("/readiness/t127-ir-v3/corrected-ir.json", JSON.stringify(corrected.result, null, 2));
    await writeFile("/readiness/t127-ir-v3/receipt.json", JSON.stringify({
      scope: "Synthetic real PDF through HTTP/Worker/PostgreSQL/storage; no model-quality comparison",
      sourceArtifactId: accepted.artifact.id, sourceSha256: accepted.artifact.contentDescriptor.sha256,
      extractionOperationRunId: succeeded.id, correctionOperationRunId: corrected.id,
      image, rejectedOperationIds, noPartialArtifacts: true, upgradeDrainGuard: "Passed",
    }, null, 2));
  } finally { await pool.end(); await rm(directory, { recursive: true, force: true }); }
});

test("Azure Challenger waits for an Owner disclosure approval before creating a Job", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl);
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const catalogResponse = await fetch(`${baseUrl}/api/provider-catalog?capability=ExtractDigitalPdf`,
    { headers: { cookie: sessionCookie } });
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json();
  const defaultAttempt = await fetch(`${baseUrl}/api/owner-defaults/ExtractDigitalPdf`, {
    method: "PUT",
    headers: { cookie: sessionCookie, "content-type": "application/json",
      "idempotency-key": `azure-default-${journeyId}` },
    body: JSON.stringify({ providerRevisionId: "01990000-0000-7000-8000-0000000000c1",
      expectedRevision: catalog.defaults.owner?.revision ?? 0,
      reason: "Azure must remain an explicit external choice." }),
  });
  assert.equal(defaultAttempt.status, 400);
  const accepted = await ingestPdf({ baseUrl, sessionCookie, journeyId,
    name: "azure-approval.pdf", pdf: buildPdf(1) });
  const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json",
      "idempotency-key": `azure-start-${journeyId}` },
    body: JSON.stringify({ capability: "ExtractDigitalPdf", artifactId: accepted.artifact.id,
      runOverride: { providerRevisionId: "01990000-0000-7000-8000-0000000000c1" } }),
  });
  assert.equal(startResponse.status, 202, await startResponse.clone().text());
  const started = await startResponse.json();
  assert.equal(started.status, "AwaitingApproval");
  assert.equal(started.disclosurePlan.metadata.modelId, "prebuilt-read");
  assert.equal(started.disclosurePlan.destination, "https://acceptance.cognitiveservices.azure.com");
  assert.equal(started.disclosurePlan.payload.sha256, accepted.artifact.contentDescriptor.sha256);
  assert(started.allowedActions.includes("ApproveDisclosurePlan"));
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const before = await pool.query("SELECT id FROM execution.jobs WHERE operation_run_id = $1", [started.id]);
    assert.equal(before.rowCount, 0);
    const approvalUrl = `${baseUrl}/api/operation-runs/${started.id}/disclosure-approval`;
    const wrong = await fetch(approvalUrl, { method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `azure-wrong-${journeyId}` },
      body: JSON.stringify({ confirmed: true, nonce: randomUUID(), expectedVersion: started.resourceVersion }) });
    assert.equal(wrong.status, 409);
    const stillBefore = await pool.query("SELECT id FROM execution.jobs WHERE operation_run_id = $1", [started.id]);
    assert.equal(stillBefore.rowCount, 0);
    // A destination change invalidates even the correct nonce and must leave no Job.
    await pool.query(
      `UPDATE execution.disclosure_plans SET plan = jsonb_set(plan, '{destination}', to_jsonb($2::text))
        WHERE operation_run_id = $1`,
      [started.id, "https://changed.cognitiveservices.azure.com"],
    );
    const changedPlan = await fetch(approvalUrl, { method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `azure-changed-plan-${journeyId}` },
      body: JSON.stringify({ confirmed: true, nonce: started.disclosurePlan.nonce,
        expectedVersion: started.resourceVersion }) });
    assert.equal(changedPlan.status, 409);
    assert.equal((await changedPlan.json()).error.code, "disclosure_approval_conflict");
    const changedState = await pool.query(
      `SELECT approved_at FROM execution.disclosure_plans WHERE operation_run_id = $1`, [started.id]);
    assert.equal(changedState.rows[0]?.approved_at, null);
    assert.equal((await pool.query("SELECT id FROM execution.jobs WHERE operation_run_id = $1", [started.id])).rowCount, 0);

    // Regenerated plans carry a fresh nonce; the previous plan's approval cannot authorize them.
    const oldNonce = started.disclosurePlan.nonce;
    const freshNonce = randomUUID();
    await pool.query(
      `UPDATE execution.disclosure_plans SET nonce = $2, plan = $3::jsonb WHERE operation_run_id = $1`,
      [started.id, freshNonce, JSON.stringify({ ...started.disclosurePlan, nonce: freshNonce })],
    );
    const stalePlan = await fetch(approvalUrl, { method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `azure-old-plan-${journeyId}` },
      body: JSON.stringify({ confirmed: true, nonce: oldNonce, expectedVersion: started.resourceVersion }) });
    assert.equal(stalePlan.status, 409);
    assert.equal((await pool.query("SELECT id FROM execution.jobs WHERE operation_run_id = $1", [started.id])).rowCount, 0);
    started.disclosurePlan.nonce = freshNonce;
    const approval = await fetch(approvalUrl, { method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `azure-approve-${journeyId}` },
      body: JSON.stringify({ confirmed: true, nonce: started.disclosurePlan.nonce,
        expectedVersion: started.resourceVersion }) });
    assert.equal(approval.status, 200, await approval.clone().text());
    const replay = await fetch(approvalUrl, { method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `azure-approve-${journeyId}` },
      body: JSON.stringify({ confirmed: true, nonce: started.disclosurePlan.nonce,
        expectedVersion: started.resourceVersion }) });
    assert.equal(replay.status, 200);
    const after = await pool.query("SELECT replay_safety FROM execution.jobs WHERE operation_run_id = $1", [started.id]);
    assert.equal(after.rowCount, 1);
    assert.equal(after.rows[0]?.replay_safety, "Unsafe");
  } finally { await pool.end(); }
});

test("Azure rejects an approved PDF over the paid service page limit before secret resolution or any submission", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  assert(process.env.DATABASE_URL);
  const session = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(session.status, 201);
  const sessionCookie = session.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const journeyId = randomUUID();
  const accepted = await ingestPdf({ baseUrl, sessionCookie, journeyId, name: "over-service-page-limit.pdf", pdf: buildPdf(2001) });
  const start: Response = await fetch(`${baseUrl}/api/operation-runs`, { method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ capability: "ExtractDigitalPdf", artifactId: accepted.artifact.id,
      runOverride: { providerRevisionId: "01990000-0000-7000-8000-0000000000c2" } }),
  });
  assert.equal(start.status, 202);
  const started = await start.json();
  assert.equal(started.status, "AwaitingApproval");
  assert.equal(started.disclosurePlan.estimatedMaximumCost.maximumPages, 2000);
  const approve = await fetch(`${baseUrl}/api/operation-runs/${started.id}/disclosure-approval`, { method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ confirmed: true, nonce: started.disclosurePlan.nonce, expectedVersion: started.resourceVersion }),
  });
  assert.equal(approve.status, 200);
  const failed = await waitForOperationRun({ baseUrl, sessionCookie, operationRunId: started.id });
  assert.equal(failed.status, "Failed");
  assert.equal(failed.error.code, "pdf_extraction_failed");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    assert.equal((await pool.query("SELECT id FROM execution.external_audit WHERE operation_run_id=$1 AND event_type='SubmitAttempt'", [started.id])).rowCount, 0);
  } finally { await pool.end(); }
});

test("Owner Easy Mode grant queues only matching Azure plans and revocation restores Strict Mode", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl);
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const cookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(cookie);
  const clientOnly = await fetch(`${baseUrl}/api/easy-mode-grants`, { method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": `client-only-${journeyId}` },
    body: JSON.stringify({ confirmed: true }) });
  assert.equal(clientOnly.status, 401);
  const unconfirmed = await fetch(`${baseUrl}/api/easy-mode-grants`, { method: "POST",
    headers: { cookie, "content-type": "application/json",
      "idempotency-key": `unconfirmed-${journeyId}` },
    body: JSON.stringify({ confirmed: false,
      providerRevisionId: "01990000-0000-7000-8000-0000000000c1",
      capability: "ExtractDigitalPdf", dataCategory: "application/pdf",
      region: "acceptance-region", expiresAt: null }) });
  assert.equal(unconfirmed.status, 400);
  const accepted = await ingestPdf({ baseUrl, sessionCookie: cookie, journeyId,
    name: "easy-mode.pdf", pdf: buildPdf(1) });
  const postGrant = async (scope: { destination?: string; region?: string }, key: string) => {
    const response = await fetch(`${baseUrl}/api/easy-mode-grants`, { method: "POST",
      headers: { cookie, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ confirmed: true,
        providerRevisionId: "01990000-0000-7000-8000-0000000000c1",
        capability: "ExtractDigitalPdf", dataCategory: "application/pdf",
        expiresAt: null, ...scope }) });
    assert.equal(response.status, 201, await response.clone().text());
    return response.json();
  };
  const start = async (providerRevisionId: string, key: string) => {
    const response = await fetch(`${baseUrl}/api/operation-runs`, { method: "POST",
      headers: { cookie, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ capability: "ExtractDigitalPdf", artifactId: accepted.artifact.id,
        runOverride: { providerRevisionId } }) });
    assert.equal(response.status, 202, await response.clone().text());
    return response.json();
  };
  const wrongRegion = await postGrant({ region: "other-region" }, `easy-wrong-${journeyId}`);
  assert.equal((await start("01990000-0000-7000-8000-0000000000c1", `easy-partial-${journeyId}`)).status,
    "AwaitingApproval");
  const revoke = async (id: string, key: string) => {
    const response = await fetch(`${baseUrl}/api/easy-mode-grants/${id}/revocation`, {
      method: "POST", headers: { cookie, "idempotency-key": key } });
    assert.equal(response.status, 200, await response.clone().text());
  };
  await revoke(wrongRegion.id, `easy-revoke-wrong-${journeyId}`);
  const grant = await postGrant({ region: "acceptance-region" }, `easy-grant-${journeyId}`);
  const listed = await fetch(`${baseUrl}/api/easy-mode-grants`, { headers: { cookie } });
  assert.equal(listed.status, 200);
  assert((await listed.json() as { grants: Array<{ id: string }> }).grants.some((item) => item.id === grant.id));
  const detail = await fetch(`${baseUrl}/api/easy-mode-grants/${grant.id}`, { headers: { cookie } });
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).id, grant.id);
  assert.equal((await start("01990000-0000-7000-8000-0000000000c2", `easy-revision-${journeyId}`)).status,
    "AwaitingApproval");
  const queued = await start("01990000-0000-7000-8000-0000000000c1", `easy-match-${journeyId}`);
  assert.equal(queued.status, "Queued");
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const job = await pool.query("SELECT id FROM execution.jobs WHERE operation_run_id = $1", [queued.id]);
    assert.equal(job.rowCount, 1);
    const audit = await pool.query("SELECT event_type, details FROM execution.external_audit WHERE operation_run_id = $1", [queued.id]);
    assert(audit.rows.some((row) => row.event_type === "EasyModeMatched" && row.details.grantId === grant.id));
    await pool.query(`UPDATE security.easy_mode_grants
      SET expires_at = created_at + interval '1 millisecond' WHERE id = $1`, [grant.id]);
    assert.equal((await start("01990000-0000-7000-8000-0000000000c1", `easy-expired-${journeyId}`)).status,
      "AwaitingApproval");
    await pool.query("UPDATE security.easy_mode_grants SET expires_at = NULL WHERE id = $1", [grant.id]);
    await revoke(grant.id, `easy-revoke-${journeyId}`);
    assert.equal((await start("01990000-0000-7000-8000-0000000000c1", `easy-revoked-${journeyId}`)).status,
      "AwaitingApproval");
  } finally { await pool.end(); }
});

test("Docling is an explicit layout Challenger with contract-identical Web outputs", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for operational execution verification");
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  const catalogResponse = await fetch(
    baseUrl + "/api/provider-catalog?capability=ExtractDigitalPdf",
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json();
  const challenger = catalog.providers.find(
    (provider: { displayName: string }) => provider.displayName === "Docling Layout and Tables Challenger",
  );
  assert(challenger, "the Docling Provider must be visible as a Challenger");
  const revision = challenger.revisions.find(
    (candidate: { revision: string }) => candidate.revision === "local-docling-2.126.0-layout-v1",
  );
  assert(revision, "the Docling Provider revision must be pinned");
  assert.equal(revision.selectionRole, "Challenger");
  assert.deepEqual(revision.bindings, [{
    id: "01990000-0000-7000-8000-000000000052",
    adapter: { id: "docling-layout", revision: "docling-layout-adapter-v1" },
    constraints: {
      mediaTypes: ["application/pdf"],
      resourceClass: "standard.cpu",
    },
  }]);
  assert.notEqual(catalog.defaults.platform.providerRevisionId, revision.id);

  const ownerDefaultResponse = await fetch(baseUrl + "/api/owner-defaults/ExtractDigitalPdf", {
    method: "PUT",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-docling-owner-default-${journeyId}`,
    },
    body: JSON.stringify({
      providerRevisionId: revision.id,
      expectedRevision: catalog.defaults.owner?.revision ?? 0,
      reason: "Docling remains an explicit layout comparison choice.",
    }),
  });
  assert.equal(ownerDefaultResponse.status, 400);
  assert.equal((await ownerDefaultResponse.json()).error.code, "provider_revision_not_eligible");

  const accepted = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "docling-layout-table-image.pdf",
    pdf: await buildDoclingDocumentPdf(),
  });
  const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-docling-layout-${journeyId}`,
    },
    body: JSON.stringify({
      capability: "ExtractDigitalPdf",
      artifactId: accepted.artifact.id,
      runOverride: { providerRevisionId: revision.id, settings: {} },
    }),
  });
  assert.equal(startResponse.status, 202, await startResponse.clone().text());
  const started = await startResponse.json();
  assert.equal(started.selectionDecision.reason, "Run Override");
  assert.equal(started.selectionDecision.providerRevision, "local-docling-2.126.0-layout-v1");
  assert.equal(started.selectionDecision.adapterRevision, "docling-layout-adapter-v1");

  const succeeded = await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: started.id,
    timeoutMilliseconds: 300_000,
  });
  assert.equal(succeeded.status, "Succeeded");
  assert.equal(succeeded.result.schemaVersion, "document-ir-v1");
  assert.equal(succeeded.outputManifest.outputs.documentIr?.length, 1);
  assert.equal(succeeded.outputManifest.outputs.markdown?.length, 1);
  for (const kind of ["Heading", "Paragraph", "Table", "Image", "Unknown"] as const) {
    assert(succeeded.result.elements.some((element: { kind: string }) => element.kind === kind), `${kind} was normalized`);
  }
  assert(succeeded.warnings.includes("docling_unknown_element"));
  assert(succeeded.result.pages.every((page: { readingOrder: string[] }) => page.readingOrder.length > 0));
  assert(succeeded.result.elements.every((element: { textRuns: Array<{ confidence?: unknown }> }) =>
    element.textRuns.every((run) => run.confidence === undefined)));

  const markdownDownload = await downloadArtifact({
    baseUrl,
    sessionCookie,
    artifactId: succeeded.outputManifest.outputs.markdown![0],
    key: `acceptance-download-docling-markdown-${journeyId}`,
  });
  assert.match(markdownDownload.body, /Complex Layout Report/);
  assert.match(markdownDownload.body, /\| Item \| Amount \|/);

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const evidence = await pool.query<{
      provider_revision: string;
      adapter_revision: string;
      raw_media_type: string;
      package_version: string;
      torch_version: string;
      torchvision_version: string;
      layout_model: string;
      table_model: string;
      model_tree_sha256: string;
      normalizer_revision: string;
      confidence_kind: string;
      provider_document_kind: string;
      output_ports: string[];
    }>(
      `SELECT provider_revision.revision AS provider_revision,
              binding.adapter_revision,
              raw.media_type AS raw_media_type,
              raw.evidence->'adapter'->>'packageVersion' AS package_version,
              raw.evidence->'adapter'->'runtimePackages'->>'torch' AS torch_version,
              raw.evidence->'adapter'->'runtimePackages'->>'torchvision' AS torchvision_version,
              raw.evidence->'models'->>'layout' AS layout_model,
              raw.evidence->'models'->>'tableStructure' AS table_model,
              raw.evidence->'models'->>'artifactTreeSha256' AS model_tree_sha256,
              raw.evidence->'normalizer'->>'revision' AS normalizer_revision,
              jsonb_typeof(raw.evidence->'confidence') AS confidence_kind,
              jsonb_typeof(raw.evidence->'providerDocument') AS provider_document_kind,
              ARRAY_AGG(provenance.output_port ORDER BY provenance.output_port) AS output_ports
         FROM execution.operation_runs operation_run
         JOIN execution.selection_decisions decision ON decision.operation_run_id = operation_run.id
         JOIN providers.provider_revisions provider_revision ON provider_revision.id = decision.provider_revision_id
         JOIN providers.capability_bindings binding ON binding.id = decision.capability_binding_id
         JOIN execution.raw_evidence raw ON raw.operation_run_id = operation_run.id
         JOIN artifacts.operation_provenance provenance ON provenance.operation_run_id = operation_run.id
        WHERE operation_run.id = $1
        GROUP BY provider_revision.revision, binding.adapter_revision, raw.media_type, raw.evidence`,
      [started.id],
    );
    assert.deepEqual(evidence.rows[0], {
      provider_revision: "local-docling-2.126.0-layout-v1",
      adapter_revision: "docling-layout-adapter-v1",
      raw_media_type: "application/vnd.personal-platform.digital-pdf-evidence+json",
      package_version: "2.126.0",
      torch_version: "2.9.1+cpu",
      torchvision_version: process.arch === "arm64" ? "0.24.1" : "0.24.1+cpu",
      layout_model: "docling-layout-heron-v1",
      table_model: "tableformer-accurate-v1",
      model_tree_sha256: "594924aeedaee087edbe3a0971fc0d968049240391cddcad81f755bc156ce4d2",
      normalizer_revision: "docling-layout-normalizer-v1",
      confidence_kind: "object",
      provider_document_kind: "object",
      output_ports: ["documentIr", "markdown"],
    });
  } finally {
    await pool.end();
  }
});

test("Surya table context survives actual HTML normalization and Markdown without OCR", async () => {
  const script = fileURLToPath(new URL("./surya-table-context-regression.py", import.meta.url));
  const proof = await new Promise<any>((resolve, reject) => {
    const child = spawn("/opt/pypdf/bin/python", [script], { env: { PYTHONDONTWRITEBYTECODE: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", code => {
      if (code !== 0) reject(new Error(`table_context_regression:${stderr}`));
      else { try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); } }
    });
  });
  assert.equal(proof.pdfEmissionInputUnchanged, true);
  assert.deepEqual(proof.rendererActiveContent, [{ kind: "javascript", outputActive: false }, { kind: "uri-action", outputActive: true }]);
  for (const row of proof.cases) {
    const document = validateDocumentIr(row.ir);
    const markdown = documentIrToMarkdown(document);
    const tablePosition = markdown.indexOf("| Item | Qty |");
    assert(tablePosition >= 0, row.case);
    if (row.before) assert(markdown.indexOf(row.before) >= 0 && markdown.indexOf(row.before) < tablePosition, row.case);
    if (row.after) assert(markdown.indexOf(row.after) > tablePosition, row.case);
    const table = document.elements.find(element => element.kind === "Table")!;
    assert.deepEqual(documentTableTextRows(table.table!), [["Item", "Qty"], ["MX-552", ""]]);
    assert.equal(document.elements.flatMap(element => element.textRuns).some(run => run.confidence !== undefined), false);
  }
});

test("Tesseract retirement upgrades persisted defaults without rewriting immutable history", async () => {
  const connectionString = process.env.DATABASE_URL;
  assert(connectionString);
  const admin = new Pool({ connectionString });
  const name = `t99_retirement_${randomUUID().replaceAll("-", "")}`;
  const upgradedUrl = new URL(connectionString);
  upgradedUrl.pathname = `/${name}`;
  const upgraded = new Pool({ connectionString: upgradedUrl.toString() });
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    const directory = new URL("../../src/infrastructure/migrations/", import.meta.url);
    const files = (await readdir(directory)).filter(file => file.endsWith(".sql")).sort();
    for (const file of files.filter(file => file < "0056")) {
      await upgraded.query(await readFile(new URL(file, directory), "utf8"));
    }
    const migration = await readFile(new URL("0056_retire_tesseract_runtime.sql", directory), "utf8");
    for (const ownerProvider of ["01990000-0000-7000-8000-000000000031", "019c0000-0000-7000-8000-000000000521"]) {
      const client = await upgraded.connect();
      try {
        await client.query("BEGIN");
        const ownerId = randomUUID();
        await client.query(`INSERT INTO providers.owner_default_revisions
          (id,capability_id,revision,provider_revision_id,reason,catalog_snapshot_id,created_at)
          VALUES ($1,'OcrScannedPdf',1,$2,'Pre-upgrade Owner choice','019c0000-0000-7000-8000-000000000563',now())`, [ownerId, ownerProvider]);
        await client.query("INSERT INTO providers.owner_defaults VALUES ('OcrScannedPdf',$1)", [ownerId]);
        const workflowId = randomUUID();
        const revisionId = randomUUID();
        const savedDefinition = { name: "persisted-legacy-ocr", inputs: { inputPdf: { mediaType: "application/pdf" } },
          steps: [{ id: "extract", capability: "OcrScannedPdf", profile: "01990000-0000-7000-8000-000000000035",
            runOverride: { providerRevisionId: "019a0000-0000-7000-8000-000000000073", settings: { rotatePages: true } },
            inputs: { inputArtifact: { from: "workflow_input", name: "inputPdf" } } },
            { id: "metadata", capability: "InspectPdf", inputs: { inputArtifact: { from: "workflow_input", name: "inputPdf" } } }],
          outputs: { documentIr: { fromStepId: "extract", fromOutputName: "documentIr", mediaType: "application/vnd.ppp.document-ir+json" } } };
        await client.query("INSERT INTO workflows.workflow_definitions VALUES ($1,'Persisted OCR fixture',NULL,now())", [workflowId]);
        await client.query(`INSERT INTO workflows.workflow_definition_revisions
          (id,workflow_definition_id,command_id,revision,state,definition,created_at)
          VALUES ($1,$2,$3,1,'Active',$4,now())`, [revisionId,workflowId,randomUUID(),savedDefinition]);
        // Additional valid revisions and higher Retired workflow history must not
        // be omitted or overwritten by a seed-ID-only migration.
        const customProvider = randomUUID(), customBinding = randomUUID(), customProfile = randomUUID();
        await client.query(`INSERT INTO providers.provider_revisions
          SELECT $1,provider_id,'audit-custom-v1','Active',configuration FROM providers.provider_revisions
          WHERE id='01990000-0000-7000-8000-000000000031'`, [customProvider]);
        await client.query(`INSERT INTO providers.capability_bindings
          SELECT $1,$2,capability_id,adapter_id,adapter_revision,constraints FROM providers.capability_bindings
          WHERE id='01990000-0000-7000-8000-000000000032'`, [customBinding,customProvider]);
        await client.query(`INSERT INTO providers.provider_operational_availability
          SELECT $1,capacity_available,resources_available,observed_at FROM providers.provider_operational_availability
          WHERE provider_revision_id='01990000-0000-7000-8000-000000000031'`, [customProvider]);
        await client.query(`INSERT INTO providers.profile_revisions
          SELECT $1,profile_id,'audit-custom-v1','Active',$2,settings,catalog_snapshot_id,created_at
          FROM providers.profile_revisions WHERE id='01990000-0000-7000-8000-000000000035'`, [customProfile,customProvider]);
        const customDefinition = structuredClone(savedDefinition);
        customDefinition.steps[0]!.profile = customProfile;
        customDefinition.steps[0]!.runOverride!.providerRevisionId = customProvider;
        await client.query(`INSERT INTO workflows.workflow_definition_revisions
          (id,workflow_definition_id,command_id,revision,state,definition,created_at)
          VALUES ($1,$2,$3,2,'Active',$4,now()),($5,$2,$6,3,'Retired',$7,now())`,
          [randomUUID(),workflowId,randomUUID(),customDefinition,randomUUID(),randomUUID(),savedDefinition]);
        await client.query("UPDATE providers.provider_revisions SET state='Revoked' WHERE id='019a0000-0000-7000-8000-000000000073'");
        const before = await client.query(`SELECT id,configuration FROM providers.provider_revisions ORDER BY id`);
        const profilesBefore = await client.query(`SELECT id,default_provider_revision_id,settings,catalog_snapshot_id,created_at FROM providers.profile_revisions ORDER BY id`);
        const snapshotsBefore = await client.query("SELECT * FROM providers.catalog_snapshots ORDER BY id");
        const ownerBefore = await client.query("SELECT * FROM providers.owner_default_revisions WHERE id=$1", [ownerId]);
        await client.query(migration);
        const workflowRevisions = (await client.query("SELECT revision,definition FROM workflows.workflow_definition_revisions WHERE workflow_definition_id=$1 ORDER BY revision", [workflowId])).rows;
        assert.equal(workflowRevisions.length, 4);
        assert.deepEqual(workflowRevisions[0].definition, savedDefinition);
        const expectedDefinition = structuredClone(savedDefinition);
        expectedDefinition.steps[0]!.profile = "019c0000-0000-7000-8000-000000000525";
        expectedDefinition.steps[0]!.runOverride = { providerRevisionId: "019c0000-0000-7000-8000-000000000521",
          settings: {} } as any;
        assert.deepEqual(workflowRevisions[1].definition, customDefinition);
        assert.deepEqual(workflowRevisions[2].definition, savedDefinition);
        assert.equal(workflowRevisions[3].revision, 4);
        assert.deepEqual(workflowRevisions[3].definition, expectedDefinition);
        assert.deepEqual((await client.query("SELECT id,configuration FROM providers.provider_revisions ORDER BY id")).rows, before.rows);
        assert.deepEqual((await client.query("SELECT id,default_provider_revision_id,settings,catalog_snapshot_id,created_at FROM providers.profile_revisions ORDER BY id")).rows, profilesBefore.rows);
        assert.deepEqual((await client.query("SELECT * FROM providers.catalog_snapshots WHERE id <> '019c0000-0000-7000-8000-000000000602' ORDER BY id")).rows, snapshotsBefore.rows);
        assert.deepEqual((await client.query("SELECT * FROM providers.owner_default_revisions WHERE id=$1", [ownerId])).rows, ownerBefore.rows);
        const current = (await client.query(`SELECT current.owner_default_revision_id, revision.provider_revision_id
          FROM providers.owner_defaults current JOIN providers.owner_default_revisions revision
          ON revision.id=current.owner_default_revision_id WHERE current.capability_id='OcrScannedPdf'`)).rows[0];
        assert.equal(current.provider_revision_id, "019c0000-0000-7000-8000-000000000521");
        if (ownerProvider.endsWith("521")) assert.equal(current.owner_default_revision_id, ownerId);
        else assert.notEqual(current.owner_default_revision_id, ownerId);
        assert.equal((await client.query("SELECT provider_revision_id FROM providers.platform_defaults WHERE capability_id='OcrScannedPdf'")).rows[0].provider_revision_id, "019c0000-0000-7000-8000-000000000521");
        const legacy = (await client.query(`SELECT revision.state, availability.resources_available
          FROM providers.provider_revisions revision JOIN providers.capability_bindings binding ON binding.provider_revision_id=revision.id
          JOIN providers.provider_operational_availability availability ON availability.provider_revision_id=revision.id
          WHERE binding.adapter_id LIKE 'tesseract-%'`)).rows;
        assert.equal(legacy.length, 4);
        assert(legacy.every(row => ["Retired", "Revoked"].includes(row.state) && row.resources_available === false));
        assert.equal((await client.query("SELECT state FROM providers.provider_revisions WHERE id='019a0000-0000-7000-8000-000000000073'")).rows[0].state, "Revoked");
        assert.equal((await client.query("SELECT state FROM providers.profile_revisions WHERE id=$1", [customProfile])).rows[0].state, "Retired");
        await client.query("ROLLBACK");
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    }
    // Actual persisted metadata, no OCR. Every blocked upgrade must leave the
    // catalog and immutable selections untouched; terminal counterparts upgrade.
    for (const kind of ["operation", "held-workflow", "experiment", "nested-experiment"] as const) {
      for (const terminal of [false, true]) {
        const client = await upgraded.connect();
        try {
          await client.query("BEGIN");
          const identity = randomUUID(), workflow = randomUUID(), revision = randomUUID();
          await client.query(`INSERT INTO security.client_identities
            (id,display_name,channel_kind,instance_id,channel_actions,created_at)
            VALUES ($1::uuid,'Upgrade guard fixture','web',$1::text,ARRAY['StartOperationRun'],now())`, [identity]);
          if (kind === "operation") {
            const artifact = randomUUID(), descriptor = randomUUID(), operation = randomUUID();
            await client.query("INSERT INTO artifacts.payload_objects VALUES (repeat('a',64),'audit/metadata-fixture',1,now())");
            await client.query("INSERT INTO artifacts.content_descriptors VALUES ($1,'application/pdf',1,repeat('a',64),now())", [descriptor]);
            await client.query("INSERT INTO artifacts.artifacts VALUES ($1,$2,'Available',now())", [artifact,descriptor]);
            await client.query(`INSERT INTO execution.operation_runs
              (id,client_identity_id,capability_id,input_artifact_id,catalog_snapshot_id,capability_binding_id,provider_revision_id,status,phase,created_at,correlation_id,causation_id)
              VALUES ($1,$2,'OcrScannedPdf',$3,'019c0000-0000-7000-8000-000000000563',
                '01990000-0000-7000-8000-000000000032','01990000-0000-7000-8000-000000000031',$4,'Queued',now(),$5,$6)`,
              [operation,identity,artifact,terminal ? "Cancelled" : "Queued",randomUUID(),randomUUID()]);
            await client.query(`INSERT INTO execution.jobs(id,operation_run_id,status,created_at,deadline_at,resource_requirement)
              VALUES ($1,$2,$3,now(),now()+interval '1 hour','{}')`, [randomUUID(),operation,terminal ? "Cancelled" : "Queued"]);
          } else if (kind === "experiment") {
            await client.query(`INSERT INTO experiments.experiments(id,name,status,manifest,manifest_fingerprint,created_at)
              VALUES ($1,'Pending OCR fixture',$2,'{"evaluationTarget":"OcrScannedPdf"}','audit',now())`,
              [randomUUID(),terminal ? "Cancelled" : "Planned"]);
          } else {
            await client.query("INSERT INTO workflows.workflow_definitions VALUES ($1,'Held OCR fixture',NULL,now())", [workflow]);
            const definition = { steps: kind === "nested-experiment" ?
              [{ id: "compare", kind: "Experiment", experiment: { manifest: { evaluationTarget: "OcrScannedPdf" } } }] :
              [{ id: "extract", capability: "OcrScannedPdf" }] };
            await client.query(`INSERT INTO workflows.workflow_definition_revisions
              (id,workflow_definition_id,command_id,revision,state,definition,created_at)
              VALUES ($1,$2,$3,1,'Active',$4,now())`, [revision,workflow,randomUUID(),definition]);
            await client.query(`INSERT INTO workflows.workflow_runs
              (id,workflow_definition_revision_id,client_identity_id,status,inputs,origin_context,created_at,updated_at)
              VALUES ($1,$2,$3,$4,'{}','{}',now(),now())`, [randomUUID(),revision,identity,terminal ? "Cancelled" : "Held"]);
          }
          if (terminal) await client.query(migration);
          else {
            await client.query("SAVEPOINT before_upgrade");
            await assert.rejects(client.query(migration), (error: any) => error.code === "55000"
              && error.message.startsWith("ocr_upgrade_requires_drain:"), `${kind} must block upgrade`);
            await client.query("ROLLBACK TO SAVEPOINT before_upgrade");
            assert.equal((await client.query("SELECT state FROM providers.provider_revisions WHERE id='01990000-0000-7000-8000-000000000031'")).rows[0].state, "Active");
            assert.equal((await client.query("SELECT catalog_snapshot_id FROM providers.current_catalog_snapshots WHERE capability_id='OcrScannedPdf'")).rows[0].catalog_snapshot_id,
              "019c0000-0000-7000-8000-000000000563");
          }
          await client.query("ROLLBACK");
        } catch (error) { await client.query("ROLLBACK"); throw error; }
        finally { client.release(); }
      }
    }
    console.log(`Retirement migration verified on actual isolated database ${name}; historical rows preserved`);
  } finally { await upgraded.end(); await admin.end(); }
});

test("Approved OCR upgrade preserves history and updates saved choices only after drain", verifyApprovedOcrUpgrade);

test("Arabic scanned PDF OCR publishes a validated searchable PDF and OCR Document IR", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for operational execution verification");
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  let sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const renewSession = async () => {
    const renewed = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
    assert.equal(renewed.status, 201);
    const cookie = renewed.headers.get("set-cookie")?.split(";", 1)[0];
    assert(cookie);
    sessionCookie = cookie;
    return cookie;
  };

  const catalogResponse = await fetch(
    baseUrl + "/api/provider-catalog?capability=OcrScannedPdf",
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json();
  assert.equal(catalog.capability.contractRevision, "ocr-scanned-pdf-v1");
  assert.equal(catalog.defaults.platform.providerRevisionId, "019c0000-0000-7000-8000-000000000521");
  const accepted = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "arabic-mixed-scan.pdf",
    pdf: await buildScannedPdf(),
  });
  let started: { id: string } | undefined;
  let succeeded: any;
  for (const profileName of ["Local Fast — Paddle", "Local Quality — Surya"] as const) {
    const profile = catalog.profiles.find(
      (candidate: { displayName: string }) => candidate.displayName === profileName,
    );
    assert(profile);
    const profileRevision = profile.revisions[0];
    assert(profileRevision);
    const startResponse: Response = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-ocr-scanned-pdf-${profileRevision.id}-${journeyId}`,
      },
      body: JSON.stringify({
        capability: "OcrScannedPdf",
        artifactId: accepted.artifact.id,
        profileRevisionId: profileRevision.id,
        forceExecution: true,
      }),
    });
    assert.equal(startResponse.status, 202);
    const profileStarted = await startResponse.json();
    assert.equal(
      profileStarted.selectionDecision.profileRevision,
      profileName === "Local Fast — Paddle" ? "local-fast-paddle-v1" : "local-quality-surya-v1",
    );
    assert.equal(profileStarted.selectionDecision.effectiveSettings.jobs, 1);

    const profileSucceeded = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: profileStarted.id,
      // Observe the accepted runtime rather than the old60s default. The
      // original Telegram run actually took346873ms without a resubmission.
      timeoutMilliseconds: profileName === "Local Quality — Surya" ? 1_200_000 : 240_000,
      renewSession,
    });
    assert.equal(profileSucceeded.status, "Succeeded");
    assert.equal(profileSucceeded.result.schemaVersion, "document-ir-v3");
    assert.equal(profileSucceeded.result.pages.length, 2);
    assert.equal(profileSucceeded.outputManifest.outputs.documentIr.length, 1);
    assert.equal(profileSucceeded.outputManifest.outputs.searchablePdf.length, 1);
    assert(profileSucceeded.warnings.includes(profileName === "Local Fast — Paddle"
      ? "ocr_fast_known_important_number_and_prose_loss" : "ocr_review_important_numbers_and_meaning"));
    const text = profileSucceeded.result.elements.flatMap((element: any) => element.textRuns.map((run: any) => run.text)).join(" ");
    assert.match(text, /2026/);
    assert.match(text, /مرحبا|منصة|وثيقة/);
    const searchable = await downloadArtifactBinary({ baseUrl, sessionCookie,
      artifactId: profileSucceeded.outputManifest.outputs.searchablePdf[0], key: randomUUID() });
    assert.equal(searchable.contentType, "application/pdf");
    assert.match(searchable.buffer.subarray(0, 8).toString(), /^%PDF-/);
    // Exercise reader search and extraction on the actual downloaded PDF.
    const extraction = spawnSync("/opt/pypdf/bin/python", ["-c", `
import io, json, sys
import pdfplumber
import pypdfium2 as pdfium
from pypdf import PdfReader
sys.path.insert(0, "/app/dist/src/execution/adapters")
from ocr_text_layout import searchable_words
data = sys.stdin.buffer.read()
reader = PdfReader(io.BytesIO(data), strict=True)
with pdfplumber.open(io.BytesIO(data)) as source:
    logical_pages = [" ".join(word["text"] for word in searchable_words(page, raw))
                     for page, raw in zip(source.pages, reader.pages)]
doc = pdfium.PdfDocument(data)
first = doc[0].get_textpage()
phrases = ["مرحبا بالعالم", "منصة المستندات الشخصية"]
print(json.dumps({
    "pages": [page.extract_text() for page in reader.pages],
    "logicalPages": logical_pages,
    "matches": [bool(first.search(phrase).get_next()) for phrase in phrases],
    "reversedMatches": [bool(first.search(phrase[::-1]).get_next()) for phrase in phrases],
    "year": bool(doc[1].get_textpage().search("2026").get_next())
}))
`], { input: searchable.buffer, encoding: "utf8" });
    assert.ifError(extraction.error);
    assert.equal(extraction.status, 0, extraction.stderr);
    const readback = JSON.parse(extraction.stdout);
    assert.equal(readback.pages.length, 2);
    assert.match(readback.pages[0], /مرحبا بالعالم|منصة المستندات الشخصية/u, profileName);
    assert.match(readback.pages[1], /2026/u, profileName);
    assert.match(readback.logicalPages[0], /مرحبا بالعالم|منصة المستندات الشخصية/u, profileName);
    assert.match(readback.logicalPages[1], /2026/u, profileName);
    assert(readback.matches.includes(true), profileName);
    assert(!readback.reversedMatches.includes(true), profileName);
    assert.equal(readback.year, true, profileName);
    if (profileName === "Local Quality — Surya") {
      assert(profileSucceeded.result.regions.every((region: any) => region.geometry === "Approximate"));
    }

    for (const element of profileSucceeded.result.elements) {
      for (const run of element.textRuns) {
        if (profileName === "Local Quality — Surya") assert.equal(run.confidence, undefined, "Surya must not fabricate Provider confidence");
        else assert(run.confidence?.kind === "Provider-reported" && run.confidence.value >= 0 && run.confidence.value <= 1);
      }
    }
    if (profileName === "Local Quality — Surya") {
      started = profileStarted;
      succeeded = profileSucceeded;
    }
  }
  assert(started);
  assert(succeeded);
  assert.equal(succeeded.status, "Succeeded");
  assert.equal(succeeded.result.schemaVersion, "document-ir-v3");
  assert.equal(succeeded.outputManifest.outputs.documentIr?.length, 1);
  assert.equal(succeeded.outputManifest.outputs.searchablePdf?.length, 1);
  assert(succeeded.result.elements.some((element: { textRuns: Array<{ source: string }> }) =>
    element.textRuns.some((run) => run.source === "OCR")));
  assert(succeeded.result.elements.some((element: { textRuns: Array<{ language?: string }> }) =>
    element.textRuns.some((run) => run.language === "ar")));
  assert(succeeded.result.elements.some((element: { textRuns: Array<{ language?: string }> }) =>
    element.textRuns.some((run) => run.language === "en")));


  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const evidence = await pool.query<{
      raw_media_type: string;
      searchable_media_type: string;
      output_ports: string[];
      jobs: number;
    }>(
      `SELECT raw.media_type AS raw_media_type,
              descriptor.media_type AS searchable_media_type,
              ARRAY_AGG(provenance.output_port ORDER BY provenance.output_port) AS output_ports,
              (decision.effective_settings->>'jobs')::integer AS jobs
         FROM execution.raw_evidence raw
         JOIN execution.selection_decisions decision ON decision.operation_run_id = raw.operation_run_id
         JOIN artifacts.operation_provenance provenance ON provenance.operation_run_id = raw.operation_run_id
         JOIN artifacts.artifacts artifact
           ON artifact.id = (SELECT (manifest.outputs->'searchablePdf'->>0)::uuid
                               FROM execution.output_manifests manifest
                              WHERE manifest.operation_run_id = raw.operation_run_id)
         JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
        WHERE raw.operation_run_id = $1
        GROUP BY raw.media_type, descriptor.media_type, decision.effective_settings`,
      [started.id],
    );
    assert.deepEqual(evidence.rows[0], {
      raw_media_type: "application/vnd.personal-platform.ocr-evidence+json",
      searchable_media_type: "application/pdf",
      output_ports: ["documentIr", "searchablePdf"],
      jobs: 1,
    });
    const actual = await pool.query(`SELECT raw.evidence->'normalizer' AS normalizer,
      job.resource_requirement->'runtimeAssets' AS assets
      FROM execution.raw_evidence raw JOIN execution.jobs job ON job.operation_run_id=raw.operation_run_id
      WHERE raw.operation_run_id=$1`, [started.id]);
    assert.equal(actual.rowCount, 1, "actual Worker evidence required, not cached output");
    assert.deepEqual(actual.rows[0].normalizer, { revision: suryaNormalizerAsset.revision });
    assert(actual.rows[0].assets.some((asset: {id:string;revision:string}) =>
      asset.id === suryaNormalizerAsset.id && asset.revision === suryaNormalizerAsset.revision));

  } finally {
    await pool.end();
  }
});

test("Paddle layout preserves actual PDF glyph bounds and pixel reading order", async () => {
  await new Promise<void>((resolve, reject) => {
    const script = fileURLToPath(new URL("./paddle-layout-regression.py", import.meta.url));
    const child = spawn("/opt/pypdf/bin/python", [script], { stdio: ["ignore", "ignore", "pipe"] });
    let error = ""; child.stderr.on("data", chunk => { error += chunk; });
    child.once("error", reject); child.once("close", code => code === 0 ? resolve() : reject(new Error(error)));
  });
});

test("Integration observer renews an expired Owner Session without reexecuting the Operation Run", async t => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  let cookie = "";
  async function renew() {
    const response = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
    assert.equal(response.status, 201);
    cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    assert(cookie);
    return cookie;
  }
  await renew();
  const accepted = await ingestPdf({ baseUrl, sessionCookie: cookie, journeyId: randomUUID(),
    name: "session-renewal-development.pdf", pdf: buildPdf(1) });
  const startedResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST", headers: { cookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ capability: "ExtractDigitalPdf", artifactId: accepted.artifact.id }),
  });
  assert.equal(startedResponse.status, 202);
  const started = await startedResponse.json();
  const original = await waitForOperationRun({ baseUrl, sessionCookie: cookie, operationRunId: started.id });
  assert.equal(original.status, "Succeeded");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const countBefore = (await pool.query("SELECT count(*)::int AS count FROM execution.operation_runs")).rows[0].count;
    // Expire ONLY this test's token to drive the real HTTP authentication path
    // immediately; the platform's fifteen-minute session lifetime stays intact.
    const token = cookie.slice("platform_session=".length);
    const expired = await pool.query(`UPDATE security.owner_sessions SET expires_at=clock_timestamp()-interval '1 second'
      WHERE token_digest=$1`, [createHash("sha256").update(token).digest("hex")]);
    assert.equal(expired.rowCount, 1);
    assert.equal((await fetch(`${baseUrl}/api/operation-runs/${started.id}`, { headers: { cookie } })).status, 401);
    let renewals = 0;
    const observed = await waitForOperationRun({ baseUrl, sessionCookie: cookie, operationRunId: started.id,
      timeoutMilliseconds: 2_000, renewSession: async () => { renewals += 1; return renew(); } });
    assert.equal(observed.id, original.id);
    assert.equal(observed.status, "Succeeded");
    assert.equal(renewals, 1);
    const finalResponse = await fetch(`${baseUrl}/api/operation-runs/${started.id}`, { headers: { cookie } });
    assert.equal(finalResponse.status, 200);
    assert.equal((await finalResponse.json()).outputManifest.outputs.documentIr[0], original.outputManifest.outputs.documentIr[0]);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM execution.operation_runs")).rows[0].count, countBefore);
    t.diagnostic(JSON.stringify({ sessionRenewal: "actual401→renew→sameRun200", operationRunId: started.id,
      renewals, operationResubmitted: false, platformSessionLifetimeChanged: false }));
  } finally { await pool.end(); }
});

// Canonical acceptance shares only the Worker's PID namespace, so this observes
// the real backend rather than treating a Running database row as inference.
async function activeSuryaProcesses() {
  const observed: { pid: string; argv: string[]; state: string }[] = [];
  for (const pid of (await readdir("/proc")).filter(name => /^\d+$/.test(name))) {
    try {
      const argv = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
      if (!isSuryaInferenceProcess(argv)) continue;
      const status = await readFile(`/proc/${pid}/stat`, "utf8");
      observed.push({ pid, argv, state: status.slice(status.lastIndexOf(")") + 2).split(" ")[0]! });
    } catch { /* A process may exit between the two reads. */ }
  }
  return observed.filter(item => item.state !== "Z");
}

test("Surya failure diagnostics survive Worker cleanup without publishing a result", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const session = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(session.status, 201);
  const sessionCookie = session.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const accepted = await ingestPdf({ baseUrl, sessionCookie, journeyId: randomUUID(),
    name: "surya-over-page-limit-development.pdf", pdf: buildPdf(21) });
  const response = await fetch(`${baseUrl}/api/operation-runs`, { method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ capability: "OcrScannedPdf", artifactId: accepted.artifact.id,
      profileRevisionId: "019c0000-0000-7000-8000-000000000525", forceExecution: true }),
  });
  assert.equal(response.status, 202);
  const started = await response.json();
  const completed = await waitForOperationRun({ baseUrl, sessionCookie, operationRunId: started.id });
  assert.equal(completed.status, "Failed");
  assert.equal(completed.error.code, "ocr_failed");
  assert.equal(completed.outputManifest, undefined);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const raw = await pool.query(`SELECT evidence FROM execution.raw_evidence WHERE operation_run_id=$1`, [started.id]);
    assert.equal(raw.rowCount, 1);
    assert.equal(raw.rows[0].evidence.schemaVersion, "surya-failure-evidence-v1");
    assert.equal(raw.rows[0].evidence.message, "surya_page_limit_exceeded");
    assert.equal(raw.rows[0].evidence.phase, "Initialization");
    const adopted = await pool.query(`SELECT
      (SELECT count(*)::integer FROM execution.candidate_results WHERE operation_run_id=$1) AS candidates,
      (SELECT count(*)::integer FROM artifacts.operation_provenance WHERE operation_run_id=$1) AS provenance`, [started.id]);
    assert.deepEqual(adopted.rows[0], { candidates: 0, provenance: 0 });
    assert.deepEqual(await activeSuryaProcesses(), []);
  } finally { await pool.end(); }
});

test("Surya HTTP cancellation stops active inference and publishes no result", async t => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const session = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(session.status, 201);
  const sessionCookie = session.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  assert.deepEqual(await activeSuryaProcesses(), [], "serial measurement requires an idle Worker");
  const accepted = await ingestPdf({ baseUrl, sessionCookie, journeyId: randomUUID(),
    name: "surya-cancellation-development.pdf", pdf: await buildScannedPdf() });
  const response = await fetch(`${baseUrl}/api/operation-runs`, { method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ capability: "OcrScannedPdf", artifactId: accepted.artifact.id,
      profileRevisionId: "019c0000-0000-7000-8000-000000000525", forceExecution: true }),
  });
  assert.equal(response.status, 202);
  const started = await response.json();
  assert.deepEqual(started.resultSource, { kind: "Execution" });
  let cancellationVerified = false;
  t.after(async () => {
    if (cancellationVerified) return;
    // A failed observer must not strand inference and block subsequent journeys.
    const currentResponse = await fetch(`${baseUrl}/api/operation-runs/${started.id}`, {
      headers: { cookie: sessionCookie },
    });
    assert.equal(currentResponse.status, 200);
    const current = await currentResponse.json();
    if (!["Succeeded", "Failed", "Cancelled"].includes(current.status)) {
      const cleanup = await fetch(`${baseUrl}/api/operation-runs/${started.id}/cancellation-requests`, {
        method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
        body: JSON.stringify({ reason: "Clean up a failed acceptance cancellation observer" }),
      });
      assert.equal(cleanup.status, 200);
      const terminal = await waitForOperationRun({ baseUrl, sessionCookie, operationRunId: started.id });
      assert.equal(terminal.status, "Cancelled");
    }
    const cleanupDeadline = Date.now() + 10_000;
    while (Date.now() < cleanupDeadline && (await activeSuryaProcesses()).length) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual(await activeSuryaProcesses(), [], "failed observer cleanup must leave no inference descendants");
  });
  let backend: Awaited<ReturnType<typeof activeSuryaProcesses>>[number] | undefined;
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    for (const process of await activeSuryaProcesses()) {
      const socket = suryaInferenceSocket(process.argv);
      if (!socket) continue;
      const log = await readFile(`/proc/${process.pid}/root${socket.replace("inference.sock", "server.log")}`, "utf8");
      if (log.includes("processing task, is_child = 0")) backend = process;
    }
    if (backend) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert(backend, "must observe a submitted inference task before cancellation");
  const before = await activeSuryaProcesses();
  assert(before.length >= 2, "Python adapter and backend must both be active");
  const cancellationStartedAt = Date.now();
  const cancelled = await fetch(`${baseUrl}/api/operation-runs/${started.id}/cancellation-requests`, {
    method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ reason: "Verify actual Surya inference cancellation" }),
  });
  assert.equal(cancelled.status, 200);
  const completed = await waitForOperationRun({ baseUrl, sessionCookie, operationRunId: started.id });
  assert.equal(completed.status, "Cancelled");
  while (Date.now() - cancellationStartedAt < 10_000 && (await activeSuryaProcesses()).length) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.deepEqual(await activeSuryaProcesses(), [], "cancel must leave no live adapter or backend");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    for (const table of ["execution.candidate_results", "execution.output_manifests", "artifacts.operation_provenance"]) {
      const rows = await pool.query(`SELECT count(*)::int AS count FROM ${table} WHERE operation_run_id = $1`, [started.id]);
      assert.equal(rows.rows[0].count, 0, `${table} must remain empty for the cancelled run`);
    }
  } finally { await pool.end(); }
  readinessEvidence(t, { id: started.id, gateId: "surya-active-cancellation", status: "Passed",
    details: { providerRevisionId: "019c0000-0000-7000-8000-000000000521", adapterRevision: "surya-2-gguf-adapter-v1",
      observedActiveTask: true, observedProcesses: before.map(item => ({ pid: item.pid, state: item.state })),
      cancellationMilliseconds: Date.now() - cancellationStartedAt, finalStatus: completed.status,
      liveDescendantsAfterCancellation: 0, adoptedResults: 0 } });
  cancellationVerified = true;
});

test("PaddleOCR rejects invalid Provider output and fails without falling back", async () => {
  const invalidResultProbe = [
    "import sys",
    "sys.path.insert(0, '/app/dist/src/execution/adapters')",
    "from ocr_pdf_layout import recognize_page",
    "class InvalidOcr:",
    "    def predict(self, _):",
    "        return [{'dt_polys': [[[0, 0], [10, 0], [10, 10], [0, 10]]], 'rec_texts': [], 'rec_scores': [0.9]}]",
    "try:",
    "    recognize_page(InvalidOcr(), None, 100, 100)",
    "except ValueError as error:",
    "    if str(error) == 'paddleocr_result_invalid':",
    "        raise SystemExit(0)",
    "raise SystemExit(1)",
  ].join("\n");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/opt/pypdf/bin/python", ["-c", invalidResultProbe], {
      env: {},
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => code === 0
      ? resolve()
      : reject(new Error(`paddle_invalid_output_probe_failed:${stderr}`)));
  });

  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const catalogResponse = await fetch(
    baseUrl + "/api/provider-catalog?capability=OcrScannedPdf",
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json();
  const challenger = catalog.providers.find(
    (provider: { displayName: string }) => provider.displayName === "Paddle — local fast (review important content)",
  );
  const challengerRevision = challenger?.revisions.find(
    (revision: { revision: string }) => revision.revision === "local-paddle-fast-reviewed-v1",
  );
  const profile = catalog.profiles.find((candidate: { displayName: string }) => candidate.displayName === "Local Fast — Paddle");
  assert(challengerRevision && profile?.revisions[0]);

  const accepted = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "blank-paddle-scan.pdf",
    pdf: buildPdf(1, `blank-paddle-${journeyId}`),
  });
  const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-paddle-failure-${journeyId}`,
    },
    body: JSON.stringify({
      capability: "OcrScannedPdf",
      artifactId: accepted.artifact.id,
      profileRevisionId: profile.revisions[0].id,
      runOverride: { providerRevisionId: challengerRevision.id, settings: {} },
    }),
  });
  assert.equal(startResponse.status, 202, await startResponse.clone().text());
  const started = await startResponse.json();
  assert.equal(started.selectionDecision.providerRevision, "local-paddle-fast-reviewed-v1");
  const failed = await waitForOperationRun({ baseUrl, sessionCookie, operationRunId: started.id });
  assert.equal(failed.status, "Failed");
  assert.equal(failed.selectionDecision.providerRevision, "local-paddle-fast-reviewed-v1");
  assert.equal("result" in failed, false);
  assert.equal("outputManifest" in failed, false);
});

test("PP-StructureV3 is an explicit Layout Challenger for ExtractDigitalPdf with Document IR normalization", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for operational execution verification");
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  const catalogResponse = await fetch(
    baseUrl + "/api/provider-catalog?capability=ExtractDigitalPdf",
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json();
  const challenger = catalog.providers.find(
    (provider: { displayName: string }) => provider.displayName === "PP-StructureV3 Layout Challenger",
  );
  assert(challenger, "the PP-StructureV3 Layout Challenger Provider must be visible");
  const revision = challenger.revisions.find(
    (candidate: { revision: string }) => candidate.revision === "local-pp-structurev3-layout-v1",
  );
  assert(revision, "the PP-StructureV3 Provider revision must be pinned");
  assert.equal(revision.selectionRole, "Challenger");
  assert.deepEqual(revision.bindings, [{
    id: "01990000-0000-7000-8000-000000000062",
    adapter: { id: "pp-structurev3", revision: "pp-structurev3-adapter-v1" },
    constraints: {
      mediaTypes: ["application/pdf"],
      resourceClass: "standard.cpu",
    },
  }]);
  assert.notEqual(catalog.defaults.platform.providerRevisionId, revision.id);

  const ownerDefaultResponse = await fetch(baseUrl + "/api/owner-defaults/ExtractDigitalPdf", {
    method: "PUT",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-ppstructure-owner-default-${journeyId}`,
    },
    body: JSON.stringify({
      providerRevisionId: revision.id,
      expectedRevision: catalog.defaults.owner?.revision ?? 0,
      reason: "A Challenger must remain an explicit comparison choice.",
    }),
  });
  assert.equal(ownerDefaultResponse.status, 400);
  assert.equal((await ownerDefaultResponse.json()).error.code, "provider_revision_not_eligible");

  const accepted = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "pp-structure-document.pdf",
    pdf: await buildDocumentPdf(),
  });

  const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-ppstructure-extract-${journeyId}`,
    },
    body: JSON.stringify({
      capability: "ExtractDigitalPdf",
      artifactId: accepted.artifact.id,
      runOverride: { providerRevisionId: revision.id, settings: {} },
    }),
  });
  assert.equal(startResponse.status, 202, await startResponse.clone().text());
  const started = await startResponse.json();
  assert.equal(started.selectionDecision.reason, "Run Override");
  assert.equal(started.selectionDecision.provider, "PP-StructureV3 Layout Challenger");
  assert.equal(started.selectionDecision.providerRevision, "local-pp-structurev3-layout-v1");
  assert.equal(started.selectionDecision.adapterRevision, "pp-structurev3-adapter-v1");

  const succeeded = await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: started.id,
    timeoutMilliseconds: 90_000,
  });
  assert.equal(succeeded.status, "Succeeded");
  assert.equal(succeeded.result.schemaVersion, "document-ir-v1");
  assert.equal(succeeded.outputManifest.outputs.documentIr?.length, 1);
  assert.equal(succeeded.outputManifest.outputs.markdown?.length, 1);

  const documentIr = succeeded.result;
  assert(documentIr.pages.length >= 1);
  assert(documentIr.pages.every((page: { readingOrder: string[] }) => page.readingOrder.length > 0));
  assert(documentIr.elements.length > 0);
  assert(documentIr.regions.length > 0);
  const table = documentIr.elements.find((element: { kind: string }) => element.kind === "Table");
  assert(table, "the real PP-StructureV3 result must normalize the fixture table");
  assert(table.table.rows.length > 0);
  assert(table.table.rows.every((row: string[]) => row.length === table.table.columns));
  const regionsById = new Map<string, { bounds: { width: number; height: number } }>(
    documentIr.regions.map((region: { id: string; bounds: { width: number; height: number } }) => [region.id, region]),
  );
  assert(table.table.rowRegionIds.every((regionId: string) => {
    const bounds = regionsById.get(regionId)?.bounds;
    return bounds && bounds.width > 0 && bounds.height > 0;
  }), "table row Regions must be derived from non-empty cell polygon bounds");

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const evidence = await pool.query<{
      provider_revision: string;
      adapter_revision: string;
      raw_media_type: string;
      output_ports: string[];
      layout_model: string;
      layout_sha256: string;
      table_model: string;
      table_sha256: string;
      normalizer_revision: string;
      provider_page_count: number;
      provider_prediction_recorded: boolean;
      table_predictions_recorded: boolean;
    }>(
      `SELECT provider_revision.revision AS provider_revision,
              binding.adapter_revision,
              raw.media_type AS raw_media_type,
              ARRAY_AGG(provenance.output_port ORDER BY provenance.output_port) AS output_ports,
              raw.evidence->'adapter'->>'layoutModel' AS layout_model,
              raw.evidence->'adapter'->>'layoutModelSha256' AS layout_sha256,
              raw.evidence->'adapter'->>'tableModel' AS table_model,
              raw.evidence->'adapter'->>'tableModelSha256' AS table_sha256,
              raw.evidence->'normalizer'->>'revision' AS normalizer_revision,
              jsonb_array_length(raw.evidence->'providerDocument'->'pages') AS provider_page_count,
              raw.evidence->'providerDocument'->'pages'->0 ? 'ppStructure' AS provider_prediction_recorded,
              jsonb_array_length(raw.evidence->'providerDocument'->'pages'->0->'tableStructure') > 0
                AS table_predictions_recorded
         FROM execution.operation_runs operation_run
         JOIN execution.selection_decisions decision ON decision.operation_run_id = operation_run.id
         JOIN providers.provider_revisions provider_revision ON provider_revision.id = decision.provider_revision_id
         JOIN providers.capability_bindings binding ON binding.id = decision.capability_binding_id
         JOIN execution.raw_evidence raw ON raw.operation_run_id = operation_run.id
         JOIN artifacts.operation_provenance provenance ON provenance.operation_run_id = operation_run.id
        WHERE operation_run.id = $1
        GROUP BY provider_revision.revision, binding.adapter_revision, raw.media_type, raw.evidence`,
      [started.id],
    );
    assert.deepEqual(evidence.rows[0], {
      provider_revision: "local-pp-structurev3-layout-v1",
      adapter_revision: "pp-structurev3-adapter-v1",
      raw_media_type: "application/vnd.personal-platform.digital-pdf-evidence+json",
      output_ports: ["documentIr", "markdown"],
      layout_model: "PicoDet-S_layout_17cls",
      layout_sha256: "6c18f8ed53770f2913d9558f1237f95a7103ab8d819e70f3d6f447937c9d2e50",
      table_model: "SLANet_plus",
      table_sha256: "68526c5c6573a8a17cdc14805e026f11c2545e42d89a1317bb58d3e1e4b58318",
      normalizer_revision: "pp-structurev3-normalizer-v1",
      provider_page_count: documentIr.pages.length,
      provider_prediction_recorded: true,
      table_predictions_recorded: true,
    });
  } finally {
    await pool.end();
  }
});

test("PP-StructureV3 rejects invalid normalization and a failed run does not fall back", async () => {
  const invalidResultProbe = [
    "import sys",
    "sys.path.insert(0, '/app/dist/src/execution/adapters')",
    "from pp_structure_pdf import parse_table_structure, polygon_bounds, scale_polygon, validated_table_structure",
    "tokens = ['<tr>', '<td rowspan=\"2\"></td>', '<td></td>', '</tr>', '<tr>', '<td></td>', '</tr>']",
    "parsed = parse_table_structure(tokens)",
    "expected = (2, 2, [",
    "    {'cellIndex': 0, 'row': 0, 'col': 0, 'colspan': 1, 'rowspan': 2},",
    "    {'cellIndex': 1, 'row': 0, 'col': 1, 'colspan': 1, 'rowspan': 1},",
    "    {'cellIndex': 2, 'row': 1, 'col': 1, 'colspan': 1, 'rowspan': 1},",
    "])",
    "covered_row_tokens = ['<tr>', '<td rowspan=\"2\"></td>', '</tr>', '<tr>', '</tr>']",
    "covered_row_expected = (1, 2, [",
    "    {'cellIndex': 0, 'row': 0, 'col': 0, 'colspan': 1, 'rowspan': 2},",
    "])",
    "boxes = [[0, 0, 10, 10], [10, 0, 20, 10], [10, 10, 20, 20]]",
    "if (",
    "    parsed != expected",
    "    or parse_table_structure(covered_row_tokens) != covered_row_expected",
    "    or parse_table_structure(['<tr>', '<td></td>', '</tr>', '<tr>', '</tr>']) is not None",
    "    or parse_table_structure([]) is not None",
    "    or parse_table_structure(['<td></td>', '<tr>', '<td></td>', '</tr>']) is not None",
    "    or parse_table_structure(['<tr>', '<tr>', '<td></td>', '</tr>']) is not None",
    "    or parse_table_structure(['<tr>', '<td></td>', '</tr>', '</tr>']) is not None",
    "    or parse_table_structure(['<tr>', '<td rowspan=\"0\"></td>', '</tr>']) is not None",
    "    or parse_table_structure(['<tr>', '<td colspan=\"invalid\"></td>', '</tr>']) is not None",
    "    or parse_table_structure(['<tr>', '<td rowspan=-1></td>', '</tr>']) is not None",
    "    or validated_table_structure(tokens, boxes) != expected",
    "    or validated_table_structure(tokens, boxes + [[20, 10, 30, 20]]) is not None",
    "):",
    "    raise SystemExit(1)",
    "try:",
    "    scale_polygon([[0, 0], ['invalid'], [10, 10]], 0, 0, 1, 1)",
    "except ValueError as error:",
    "    if str(error) != 'pp_structure_result_invalid':",
    "        raise",
    "else:",
    "    raise SystemExit(1)",
    "try:",
    "    polygon_bounds([0, 0, 'invalid', 10], 100, 100)",
    "except ValueError as error:",
    "    if str(error) == 'pp_structure_result_invalid':",
    "        raise SystemExit(0)",
    "raise SystemExit(1)",
  ].join("\n");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/opt/pypdf/bin/python", ["-c", invalidResultProbe], {
      env: {},
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => code === 0
      ? resolve()
      : reject(new Error(`pp_structure_invalid_output_probe_failed:${stderr}`)));
  });

  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl);
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const catalogResponse = await fetch(
    baseUrl + "/api/provider-catalog?capability=ExtractDigitalPdf",
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json();
  const challenger = catalog.providers.find(
    (provider: { displayName: string }) => provider.displayName === "PP-StructureV3 Layout Challenger",
  );
  const revision = challenger?.revisions.find(
    (candidate: { revision: string }) => candidate.revision === "local-pp-structurev3-layout-v1",
  );
  assert(revision);

  const accepted = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "invalid-pp-structure.pdf",
    pdf: Buffer.from("%PDF-1.7\n%%EOF", "utf8"),
  });
  const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-ppstructure-failure-${journeyId}`,
    },
    body: JSON.stringify({
      capability: "ExtractDigitalPdf",
      artifactId: accepted.artifact.id,
      runOverride: { providerRevisionId: revision.id, settings: {} },
    }),
  });
  assert.equal(startResponse.status, 202, await startResponse.clone().text());
  const started = await startResponse.json();
  const failed = await waitForOperationRun({ baseUrl, sessionCookie, operationRunId: started.id });
  assert.equal(failed.status, "Failed");
  assert.equal(failed.selectionDecision.providerRevision, "local-pp-structurev3-layout-v1");
  assert.equal("result" in failed, false);
  assert.equal("outputManifest" in failed, false);
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const published = await pool.query(
      "SELECT COUNT(*)::integer AS count FROM artifacts.operation_provenance WHERE operation_run_id = $1",
      [started.id],
    );
    assert.equal(published.rows[0]?.count, 0);
  } finally {
    await pool.end();
  }
});

test("OCR output safety validation rejects active PDF content", async () => {
  const directory = await mkdtemp(join(tmpdir(), "unsafe-ocr-output-"));
  const inputPath = join(directory, "input.pdf");
  try {
    const scanned = await buildScannedPdf();
    await import("node:fs/promises").then(({ writeFile }) => writeFile(inputPath, scanned));
    const script = fileURLToPath(new URL("./generate_scanned_pdf.py", import.meta.url));
    for (const unsafeKind of ["javascript", "uri-action"] as const) {
      const unsafePath = join(directory, `${unsafeKind}.pdf`);
      const evidencePath = join(directory, `${unsafeKind}-evidence.json`);
      const usagePath = join(directory, `${unsafeKind}-usage.json`);
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          "/opt/pypdf/bin/python",
          [script, "unsafe", inputPath, unsafePath, unsafeKind],
          { env: {}, stdio: ["ignore", "ignore", "pipe"] },
        );
        child.once("error", reject);
        child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("unsafe_fixture_generation_failed")));
      });
      const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn("/usr/local/bin/pdf-inspection-sandbox", [
          "validate-ocr", inputPath, unsafePath, evidencePath, usagePath,
        ], { env: {}, stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => { stderr += chunk; });
        child.once("error", reject);
        child.once("exit", (code) => resolve({ code, stderr }));
      });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /unsafe_active_content/);
      await assert.rejects(access(evidencePath));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("unsafe OCR output fails the real Worker pipeline without publishing an Artifact", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for operational execution verification");
  const journeyId = randomUUID();
  const directory = await mkdtemp(join(tmpdir(), "unsafe-ocr-pipeline-"));
  const inputPath = join(directory, "input.pdf");
  const unsafePath = join(directory, "unsafe.pdf");
  try {
    const scanned = await buildScannedPdf();
    await import("node:fs/promises").then(({ writeFile }) => writeFile(inputPath, scanned));
    const script = fileURLToPath(new URL("./generate_scanned_pdf.py", import.meta.url));
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        "/opt/pypdf/bin/python",
        [script, "unsafe", inputPath, unsafePath, "uri-action"],
        { env: {}, stdio: ["ignore", "ignore", "pipe"] },
      );
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("unsafe_fixture_generation_failed")));
    });

    const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
    assert.equal(sessionResponse.status, 201);
    const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
    assert(sessionCookie);
    const catalogResponse = await fetch(
      baseUrl + "/api/provider-catalog?capability=OcrScannedPdf",
      { headers: { cookie: sessionCookie } },
    );
    assert.equal(catalogResponse.status, 200);
    const catalog = await catalogResponse.json();
    const fast = catalog.profiles.find((profile: { displayName: string }) => profile.displayName === "Local Fast — Paddle");
    assert(fast?.revisions[0]);
    const accepted = await ingestPdf({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "unsafe-scanned.pdf",
      pdf: await readFile(unsafePath),
    });
    const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-unsafe-ocr-${journeyId}`,
      },
      body: JSON.stringify({
        capability: "OcrScannedPdf",
        artifactId: accepted.artifact.id,
        profileRevisionId: fast.revisions[0].id,
      }),
    });
    assert.equal(startResponse.status, 202);
    const started = await startResponse.json();
    const failed = await waitForOperationRun({ baseUrl, sessionCookie, operationRunId: started.id });
    assert.equal(failed.status, "Failed");
    assert.equal(failed.error.code, "ocr_output_validation_failed");
    assert.equal("result" in failed, false);
    assert.equal("outputManifest" in failed, false);

    const pool = new Pool({ connectionString: databaseUrl });
    try {
      const publication = await pool.query<{
        evidence: string;
        candidates: string;
        manifests: string;
        artifacts: string;
      }>(
        `SELECT count(DISTINCT evidence.id)::text AS evidence,
                count(DISTINCT candidate.id)::text AS candidates,
                count(DISTINCT manifest.id)::text AS manifests,
                count(DISTINCT provenance.artifact_id)::text AS artifacts
           FROM execution.operation_runs operation_run
           LEFT JOIN execution.raw_evidence evidence ON evidence.operation_run_id = operation_run.id
           LEFT JOIN execution.candidate_results candidate ON candidate.operation_run_id = operation_run.id
           LEFT JOIN execution.output_manifests manifest ON manifest.operation_run_id = operation_run.id
           LEFT JOIN artifacts.operation_provenance provenance ON provenance.operation_run_id = operation_run.id
          WHERE operation_run.id = $1
          GROUP BY operation_run.id`,
        [started.id],
      );
      assert.deepEqual(publication.rows[0], {
        evidence: "0",
        candidates: "0",
        manifests: "0",
        artifacts: "0",
      });
    } finally {
      await pool.end();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("encrypted PDF inspection fails closed without publishing a Candidate Result", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for encrypted PDF publication verification");
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const accepted = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "encrypted.pdf",
    pdf: await buildEncryptedPdf(),
  });
  const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-encrypted-inspect-${journeyId}`,
    },
    body: JSON.stringify({ capability: "InspectPdf", artifactId: accepted.artifact.id }),
  });
  assert.equal(startResponse.status, 202);
  const started = await startResponse.json();
  const failed = await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: started.id,
  });
  assert.equal(failed.status, "Failed");
  assert.equal(failed.error.code, "encrypted_input_detected");
  assert.equal("result" in failed, false);
  assert.equal("outputManifest" in failed, false);

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const publication = await pool.query<{
      evidence: string;
      candidates: string;
      manifests: string;
      artifacts: string;
    }>(
      `SELECT count(DISTINCT evidence.id)::text AS evidence,
              count(DISTINCT candidate.id)::text AS candidates,
              count(DISTINCT manifest.id)::text AS manifests,
              count(DISTINCT provenance.artifact_id)::text AS artifacts
         FROM execution.operation_runs operation_run
         LEFT JOIN execution.raw_evidence evidence ON evidence.operation_run_id = operation_run.id
         LEFT JOIN execution.candidate_results candidate ON candidate.operation_run_id = operation_run.id
         LEFT JOIN execution.output_manifests manifest ON manifest.operation_run_id = operation_run.id
         LEFT JOIN artifacts.operation_provenance provenance ON provenance.operation_run_id = operation_run.id
        WHERE operation_run.id = $1
        GROUP BY operation_run.id`,
      [started.id],
    );
    assert.deepEqual(publication.rows[0], {
      evidence: "1",
      candidates: "0",
      manifests: "0",
      artifacts: "0",
    });
  } finally {
    await pool.end();
  }
});

test("corrupted PDF inspection fails closed without publishing a Candidate Result", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for corrupted PDF publication verification");
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const accepted = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "corrupted.pdf",
    pdf: await buildCorruptPdf("failed"),
  });
  const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-corrupted-inspect-${journeyId}`,
    },
    body: JSON.stringify({ capability: "InspectPdf", artifactId: accepted.artifact.id }),
  });
  assert.equal(startResponse.status, 202);
  const started = await startResponse.json();
  const failed = await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: started.id,
  });
  assert.equal(failed.status, "Failed");
  assert.equal(failed.error.code, "pdf_inspection_failed");
  assert.equal("result" in failed, false);
  assert.equal("outputManifest" in failed, false);

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const publication = await pool.query<{
      evidence: string;
      candidates: string;
      manifests: string;
      artifacts: string;
    }>(
      `SELECT count(DISTINCT evidence.id)::text AS evidence,
              count(DISTINCT candidate.id)::text AS candidates,
              count(DISTINCT manifest.id)::text AS manifests,
              count(DISTINCT provenance.artifact_id)::text AS artifacts
         FROM execution.operation_runs operation_run
         LEFT JOIN execution.raw_evidence evidence ON evidence.operation_run_id = operation_run.id
         LEFT JOIN execution.candidate_results candidate ON candidate.operation_run_id = operation_run.id
         LEFT JOIN execution.output_manifests manifest ON manifest.operation_run_id = operation_run.id
         LEFT JOIN artifacts.operation_provenance provenance ON provenance.operation_run_id = operation_run.id
        WHERE operation_run.id = $1
        GROUP BY operation_run.id`,
      [started.id],
    );
    assert.deepEqual(publication.rows[0], {
      evidence: "0",
      candidates: "0",
      manifests: "0",
      artifacts: "0",
    });
  } finally {
    await pool.end();
  }
});

test("PDF inspection runs through the real worker and rejects an invalid Candidate Result", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for operational execution verification");
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const session = await sessionResponse.json();
  const catalogResponse = await fetch(
    baseUrl + "/api/provider-catalog?capability=InspectPdf",
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json();

  const accepted = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "inspect-one-page.pdf",
    pdf: buildPdf(1, journeyId),
  });
  const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-inspect-${journeyId}`,
    },
    body: JSON.stringify({ capability: "InspectPdf", artifactId: accepted.artifact.id }),
  });
  assert.equal(startResponse.status, 202);
  const started = await startResponse.json();
  assert.equal(started.schemaVersion, "operation-run-v1");
  assert.equal(started.resourceVersion, 1);
  assert.deepEqual(started.allowedActions, ["RequestOperationCancellation"]);
  assert.equal(started.commandReceipt.schemaVersion, "command-receipt-v1");
  assert.equal(started.commandReceipt.status, "Accepted");
  assert.equal(started.commandReceipt.resource.type, "OperationRun");
  assert.equal(started.commandReceipt.resource.id, started.id);
  assert.equal(started.commandReceipt.resource.queryHref, "/operation-runs/" + started.id);
  assert.equal(started.status, "Queued");
  assert.equal(started.capability, "InspectPdf");
  assert.equal(
    started.selectionDecision.reason,
    catalog.defaults.owner ? "Owner Default" : "Platform Default",
  );
  assert.equal(started.selectionDecision.provider, "Local pypdf");
  assert.equal(started.catalogSnapshot.revision, catalog.catalogSnapshot.revision);

  const succeeded = await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: started.id,
  });
  assert.equal(succeeded.status, "Succeeded");
  assert.equal(succeeded.phase, "Completed");
  assert.deepEqual(succeeded.warnings, []);
  assert.equal(succeeded.result.pageCount, 1);
  assert.equal(succeeded.result.encrypted, false);
  assert.equal(succeeded.outputManifest.outputs.inspection?.length, 1);

  const cacheHitResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-inspect-cache-hit-${journeyId}`,
    },
    body: JSON.stringify({ capability: "InspectPdf", artifactId: accepted.artifact.id }),
  });
  assert.equal(cacheHitResponse.status, 202);
  const cacheHit = await cacheHitResponse.json();
  assert.notEqual(cacheHit.id, started.id);
  assert.equal(cacheHit.status, "Succeeded");
  assert.deepEqual(cacheHit.resultSource, {
    kind: "ResultCache",
    operationRunId: started.id,
  });
  assert.equal(cacheHit.executionFingerprint, started.executionFingerprint);
  assert.deepEqual(cacheHit.outputManifest, succeeded.outputManifest);

  const disclosurePool = new Pool({ connectionString: databaseUrl });
  const externalProviderId = randomUUID();
  const externalProviderRevisionId = randomUUID();
  const externalBindingId = randomUUID();
  const externalSnapshotId = randomUUID();
  const externalProfileId = randomUUID();
  const externalProfileRevisionId = randomUUID();
  try {
    await disclosurePool.query(
      `INSERT INTO providers.providers (id, display_name, administrative_state, health)
       VALUES ($1, 'Acceptance external pypdf', 'Enabled', 'Healthy')`,
      [externalProviderId],
    );
    await disclosurePool.query(
      `INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
       SELECT $1, $2, revision, 'Active', jsonb_set(configuration, '{local}', 'false'::jsonb)
         FROM providers.provider_revisions WHERE id = $3`,
      [externalProviderRevisionId, externalProviderId, catalog.defaults.platform.providerRevisionId],
    );
    await disclosurePool.query(
      `INSERT INTO providers.capability_bindings
         (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
       SELECT $1, $2, capability_id, adapter_id, adapter_revision, constraints
         FROM providers.capability_bindings
        WHERE provider_revision_id = $3 AND capability_id = 'InspectPdf'`,
      [externalBindingId, externalProviderRevisionId, catalog.defaults.platform.providerRevisionId],
    );
    await disclosurePool.query(
      `INSERT INTO providers.provider_operational_availability
         (provider_revision_id, capacity_available, resources_available, observed_at)
       VALUES ($1, true, true, now())`,
      [externalProviderRevisionId],
    );
    await disclosurePool.query(
      `INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
       VALUES ($1, $2, $3::jsonb, now())`,
      [externalSnapshotId, `acceptance-external-${journeyId}`, JSON.stringify({
        capability: { id: "InspectPdf", contractRevision: "inspect-pdf-v1" },
        providerRevisionId: externalProviderRevisionId,
      })],
    );
    await disclosurePool.query(
      `INSERT INTO providers.profiles (id, capability_id, display_name)
       VALUES ($1, 'InspectPdf', $2)`,
      [externalProfileId, `ZZ Acceptance external ${journeyId}`],
    );
    await disclosurePool.query(
      `INSERT INTO providers.profile_revisions
         (id, profile_id, revision, state, default_provider_revision_id, settings,
          catalog_snapshot_id, created_at)
       VALUES ($1, $2, $3, 'Active', $4, '{}'::jsonb, $5, now())`,
      [externalProfileRevisionId, externalProfileId, `acceptance-external-${journeyId}`,
        externalProviderRevisionId, externalSnapshotId],
    );
    const externalCacheResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-inspect-external-cache-${journeyId}`,
      },
      body: JSON.stringify({
        capability: "InspectPdf",
        artifactId: accepted.artifact.id,
        profileRevisionId: externalProfileRevisionId,
      }),
    });
    assert.equal(externalCacheResponse.status, 202);
    const externalCacheHit = await externalCacheResponse.json();
    assert.equal(externalCacheHit.status, "Succeeded");
    assert.deepEqual(externalCacheHit.resultSource, { kind: "ResultCache", operationRunId: started.id });
  } finally {
    await disclosurePool.end();
  }

  const cancelCacheHitResponse = await fetch(
    `${baseUrl}/api/operation-runs/${cacheHit.id}/cancellation-requests`,
    {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-cancel-cache-hit-${journeyId}`,
      },
      body: JSON.stringify({ reason: "A completed Result Cache hit cannot be cancelled." }),
    },
  );
  assert.equal(cancelCacheHitResponse.status, 409);
  assert.equal((await cancelCacheHitResponse.json()).error.code, "operation_run_terminal");

  const forcedResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-inspect-force-${journeyId}`,
    },
    body: JSON.stringify({
      capability: "InspectPdf",
      artifactId: accepted.artifact.id,
      forceExecution: true,
    }),
  });
  assert.equal(forcedResponse.status, 202);
  const forced = await forcedResponse.json();
  assert.equal(forced.status, "Queued");
  assert.deepEqual(forced.resultSource, { kind: "Execution" });
  const forcedSucceeded = await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: forced.id,
  });
  assert.equal(forcedSucceeded.status, "Succeeded");

  const forcedOutputArtifactId = forcedSucceeded.outputManifest.outputs.inspection![0];
  const deleteCachedOutputResponse = await fetch(
    `${baseUrl}/api/artifacts/${forcedOutputArtifactId}/deletion-request`,
    {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-delete-cached-output-${journeyId}`,
      },
      body: JSON.stringify({
        expectedVersion: 1,
        reason: "Verify that an unavailable required output invalidates the Result Cache entry.",
      }),
    },
  );
  assert.equal(deleteCachedOutputResponse.status, 200);

  const invalidatedCacheResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-inspect-invalidated-cache-${journeyId}`,
    },
    body: JSON.stringify({ capability: "InspectPdf", artifactId: accepted.artifact.id }),
  });
  assert.equal(invalidatedCacheResponse.status, 202);
  const invalidatedCache = await invalidatedCacheResponse.json();
  assert.equal(invalidatedCache.status, "Queued");
  assert.deepEqual(invalidatedCache.resultSource, { kind: "Execution" });
  const replacement = await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: invalidatedCache.id,
  });
  assert.equal(replacement.status, "Succeeded");
  assert.notEqual(replacement.outputManifest.outputs.inspection![0], forcedOutputArtifactId);

  const payloadStorageRoot = process.env.PAYLOAD_STORAGE_ROOT;
  assert(payloadStorageRoot, "PAYLOAD_STORAGE_ROOT is required for missing-output verification");
  const missingOutputPool = new Pool({ connectionString: databaseUrl });
  try {
    const storedOutput = await missingOutputPool.query<{ storage_key: string }>(
      `SELECT payload.storage_key
         FROM artifacts.artifacts artifact
         JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
         JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
        WHERE artifact.id = $1`,
      [replacement.outputManifest.outputs.inspection![0]],
    );
    assert(storedOutput.rows[0]);
    await createFilePayloadStore(payloadStorageRoot).delete(storedOutput.rows[0].storage_key);
  } finally {
    await missingOutputPool.end();
  }

  const missingOutputResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-inspect-missing-output-${journeyId}`,
    },
    body: JSON.stringify({ capability: "InspectPdf", artifactId: accepted.artifact.id }),
  });
  assert.equal(missingOutputResponse.status, 202);
  const missingOutput = await missingOutputResponse.json();
  assert.equal(missingOutput.status, "Queued");
  assert.deepEqual(missingOutput.resultSource, { kind: "Execution" });
  assert.equal((await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: missingOutput.id,
  })).status, "Succeeded");

  const replayResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-inspect-${journeyId}`,
    },
    body: JSON.stringify({ capability: "InspectPdf", artifactId: accepted.artifact.id }),
  });
  assert.equal(replayResponse.status, 202);
  const replayed = await replayResponse.json();
  assert.equal(replayed.id, started.id);
  assert.equal(replayed.commandReceipt.commandId, started.commandReceipt.commandId);

  assert.equal(catalog.schemaVersion, "provider-catalog-v1");
  assert.equal(catalog.capability.contractRevision, "inspect-pdf-v1");
  assert.equal(catalog.providers[0].administrativeState, "Enabled");
  assert.equal(catalog.providers[0].health, "Healthy");
  assert.equal(catalog.providers[0].revisions[0].state, "Active");
  assert.equal(catalog.providers[0].revisions[0].availability.capacity, "Available");
  assert.equal(catalog.providers[0].revisions[0].availability.resources, "Available");
  assert.equal(typeof catalog.providers[0].revisions[0].availability.observedAt, "string");
  assert.equal(catalog.profiles[0].revisions[0].state, "Active");
  const providerRevisionId = catalog.defaults.platform.providerRevisionId;
  const profileRevisionId = catalog.profiles[0].revisions[0].id;
  const expectedDefaultRevision = catalog.defaults.owner?.revision ?? 0;
  const defaultResponse = await fetch(baseUrl + "/api/owner-defaults/InspectPdf", {
    method: "PUT",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": "acceptance-owner-default-" + journeyId,
    },
    body: JSON.stringify({
      providerRevisionId,
      expectedRevision: expectedDefaultRevision,
      reason: "Use the verified local Provider for routine PDF inspection.",
    }),
  });
  assert.equal(
    defaultResponse.status,
    200,
    `Owner Default update failed: ${await defaultResponse.clone().text()}`,
  );
  const ownerDefault = await defaultResponse.json();
  assert.equal(ownerDefault.schemaVersion, "owner-default-v1");
  assert.equal(ownerDefault.revision, expectedDefaultRevision + 1);
  assert.equal(ownerDefault.providerRevisionId, providerRevisionId);
  assert.equal(ownerDefault.commandReceipt.status, "Accepted");
  const defaultReplayResponse = await fetch(baseUrl + "/api/owner-defaults/InspectPdf", {
    method: "PUT",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": "acceptance-owner-default-" + journeyId,
    },
    body: JSON.stringify({
      providerRevisionId,
      expectedRevision: expectedDefaultRevision,
      reason: "Use the verified local Provider for routine PDF inspection.",
    }),
  });
  assert.equal(defaultReplayResponse.status, 200);
  assert.equal((await defaultReplayResponse.json()).id, ownerDefault.id);
  const staleDefaultResponse = await fetch(baseUrl + "/api/owner-defaults/InspectPdf", {
    method: "PUT",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": "acceptance-owner-default-stale-" + journeyId,
    },
    body: JSON.stringify({
      providerRevisionId,
      expectedRevision: expectedDefaultRevision,
      reason: "This stale update must not overwrite the current revision.",
    }),
  });
  assert.equal(staleDefaultResponse.status, 409);
  assert.equal((await staleDefaultResponse.json()).error.code, "provider_default_version_conflict");

  const ownerSelectedResponse = await fetch(baseUrl + "/api/operation-runs", {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": "acceptance-inspect-owner-default-" + journeyId,
    },
    body: JSON.stringify({ capability: "InspectPdf", artifactId: accepted.artifact.id }),
  });
  assert.equal(ownerSelectedResponse.status, 202);
  const ownerSelected = await ownerSelectedResponse.json();
  assert.equal(ownerSelected.selectionDecision.reason, "Owner Default");
  assert.equal((await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: ownerSelected.id,
  })).status, "Succeeded");

  const profileSelectedResponse = await fetch(baseUrl + "/api/operation-runs", {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": "acceptance-inspect-profile-default-" + journeyId,
    },
    body: JSON.stringify({
      capability: "InspectPdf",
      artifactId: accepted.artifact.id,
      profileRevisionId,
    }),
  });
  assert.equal(profileSelectedResponse.status, 202);
  const profileSelected = await profileSelectedResponse.json();
  assert.equal(profileSelected.selectionDecision.reason, "Profile Default");
  assert.equal((await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: profileSelected.id,
  })).status, "Succeeded");

  const missingOverrideId = randomUUID();
  const missingOverrideResponse = await fetch(baseUrl + "/api/operation-runs", {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": "acceptance-inspect-missing-override-" + journeyId,
    },
    body: JSON.stringify({
      capability: "InspectPdf",
      artifactId: accepted.artifact.id,
      runOverride: { providerRevisionId: missingOverrideId, settings: {} },
    }),
  });
  assert.equal(missingOverrideResponse.status, 422);
  const missingOverride = await missingOverrideResponse.json();
  assert.equal(missingOverride.error.code, "provider_selection_unavailable");
  assert.deepEqual(missingOverride.error.current.exclusions[0], {
    providerRevisionId: missingOverrideId,
    code: "provider_revision_not_found",
    message: "The explicitly selected Provider Revision is not present in the current Catalog Snapshot.",
  });

  const unsupportedOverrideResponse = await fetch(baseUrl + "/api/operation-runs", {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": "acceptance-inspect-unsupported-override-" + journeyId,
    },
    body: JSON.stringify({
      capability: "InspectPdf",
      artifactId: accepted.artifact.id,
      runOverride: {
        providerRevisionId,
        settings: { unimplementedOption: true },
      },
    }),
  });
  assert.equal(unsupportedOverrideResponse.status, 400);
  assert.equal((await unsupportedOverrideResponse.json()).error.code, "invalid_run_override");

  const overrideResponse = await fetch(baseUrl + "/api/operation-runs", {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": "acceptance-inspect-override-" + journeyId,
    },
    body: JSON.stringify({
      capability: "InspectPdf",
      artifactId: accepted.artifact.id,
      profileRevisionId,
      runOverride: {
        providerRevisionId,
        settings: {},
      },
    }),
  });
  assert.equal(overrideResponse.status, 202);
  const overridden = await overrideResponse.json();
  assert.equal(overridden.selectionDecision.reason, "Run Override");
  assert.equal(overridden.selectionDecision.providerRevision, "local-pypdf-5.9.0-v1");
  assert.equal(overridden.selectionDecision.profileRevision, "inspect-pdf-standard-v1");
  assert.deepEqual(overridden.selectionDecision.effectiveSettings, {});
  assert.deepEqual(overridden.selectionDecision.exclusions, [{
    providerRevisionId: externalProviderRevisionId,
    code: "lower_precedence",
    message: "A higher-precedence Run Override selected another Provider revision.",
  }]);
  assert.equal((await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: overridden.id,
  })).status, "Succeeded");

  const empty = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "inspect-zero-pages.pdf",
    pdf: buildPdf(0, journeyId),
  });
  const conflictingReplayResponse = await fetch(baseUrl + "/api/operation-runs", {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": "acceptance-inspect-" + journeyId,
    },
    body: JSON.stringify({ capability: "InspectPdf", artifactId: empty.artifact.id }),
  });
  assert.equal(conflictingReplayResponse.status, 409);
  assert.equal((await conflictingReplayResponse.json()).error.code, "idempotency_key_conflict");

  const delivered = await operationEvents({
    baseUrl,
    sessionCookie,
    operationRunId: started.id,
  });
  assert.equal(delivered.response.status, 200);
  assert.match(delivered.response.headers.get("content-type") ?? "", /^text\/event-stream/);
  assert.deepEqual(delivered.events.map((event) => event.sequence), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(delivered.events.map((event) => event.eventType), [
    "OperationQueued",
    "OperationStarted",
    "OperationProgressed",
    "OperationPhaseChanged",
    "OperationProgressed",
    "OperationSucceeded",
  ]);
  for (const event of delivered.events) {
    assert.equal(event.schemaVersion, "client-event-v1");
    assert.equal(event.eventVersion, 1);
    assert.equal(event.resource.type, "OperationRun");
    assert.equal(event.resource.id, started.id);
    assert.equal(event.resourceVersion, event.sequence);
    assert.match(event.eventId, /^[0-9a-f-]{36}$/);
    assert.equal(typeof event.correlationId, "string");
    assert.equal(typeof event.causationId, "string");
  }
  assert.doesNotMatch(delivered.body, /lease|heartbeat|storage|path|stack|raw|argv/i);
  const actualDeliveredIds = new Set<string>();
  assert.equal(classifyClientEvent(delivered.events[0], 0, actualDeliveredIds), "next");
  actualDeliveredIds.add(delivered.events[0].eventId);
  assert.equal(classifyClientEvent(delivered.events[0], 1, actualDeliveredIds), "duplicate");
  assert.equal(classifyClientEvent(delivered.events[2], 1, actualDeliveredIds), "gap");

  const injectedMessages = [delivered.events[0], delivered.events[0], delivered.events[2]]
    .map((clientEvent) => `id: ${clientEvent.sequence}\nevent: ${clientEvent.eventType}\ndata: ${JSON.stringify(clientEvent)}\n\n`)
    .join("");
  let injectedReadModelCount = 0;
  const injectedEvents: string[] = [];
  const injectedFollower = await followOperationEvents({
    operationRunId: started.id,
    readEvents: async () => new Response(injectedMessages, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
    readOperation: async (operationRunId) => {
      injectedReadModelCount += 1;
      if (injectedReadModelCount === 1) return started;
      const response = await fetch(baseUrl + "/api/operation-runs/" + operationRunId, {
        headers: { cookie: sessionCookie },
      });
      assert.equal(response.status, 200);
      return response.json();
    },
    onOperation: () => undefined,
    onEvent: (clientEvent) => injectedEvents.push(clientEvent.eventId),
  });
  assert.deepEqual(injectedEvents, [delivered.events[0].eventId]);
  assert.equal(injectedReadModelCount, 2);
  assert.equal(injectedFollower.cursor, 6);

  const resumed = await operationEvents({
    baseUrl,
    sessionCookie,
    operationRunId: started.id,
    afterSequence: 2,
  });
  assert.deepEqual(resumed.events.map((event) => event.sequence), [3, 4, 5, 6]);

  const expired = await operationEvents({
    baseUrl,
    sessionCookie,
    operationRunId: started.id,
    afterSequence: 999_999,
  });
  assert.equal(expired.response.status, 409);
  assert.equal(JSON.parse(expired.body).error.code, "cursor_expired");

  const recoveredResponse = await fetch(baseUrl + "/api/operation-runs/" + started.id, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(recoveredResponse.status, 200);
  const recovered = await recoveredResponse.json();
  assert.equal(recovered.resourceVersion, 6);
  assert.equal(recovered.status, "Succeeded");

  const followedEvents: Array<{ eventId: string; sequence: number }> = [];
  const followedOperations: Array<{ status: string; resourceVersion: number }> = [];
  const browserFollower = await followOperationEvents({
    operationRunId: started.id,
    initialCursor: 2,
    readOperation: async (operationRunId) => {
      const response = await fetch(baseUrl + "/api/operation-runs/" + operationRunId, {
        headers: { cookie: sessionCookie },
      });
      assert.equal(response.status, 200);
      return response.json();
    },
    readEvents: (operationRunId, cursor) => fetch(
      baseUrl + "/api/operation-runs/" + operationRunId + "/events",
      {
        headers: {
          cookie: sessionCookie,
          accept: "text/event-stream",
          "last-event-id": String(cursor),
        },
      },
    ),
    onOperation: (operationRun) => {
      followedOperations.push(operationRun as { status: string; resourceVersion: number });
    },
    onEvent: (clientEvent) => followedEvents.push(clientEvent),
  });
  assert.equal(browserFollower.cursor, 6);
  assert.equal(followedEvents[0]?.sequence, 3);
  assert.equal(followedOperations.at(-1)?.status, "Succeeded");

  const expiredBrowserFollower = await followOperationEvents({
    operationRunId: started.id,
    initialCursor: 999_999,
    readOperation: async (operationRunId) => {
      const response = await fetch(baseUrl + "/api/operation-runs/" + operationRunId, {
        headers: { cookie: sessionCookie },
      });
      assert.equal(response.status, 200);
      return response.json();
    },
    readEvents: (operationRunId, cursor) => fetch(
      baseUrl + "/api/operation-runs/" + operationRunId + "/events",
      {
        headers: {
          cookie: sessionCookie,
          accept: "text/event-stream",
          "last-event-id": String(cursor),
        },
      },
    ),
    onOperation: () => undefined,
  });
  assert.equal(expiredBrowserFollower.cursor, 6);
  assert.equal(expiredBrowserFollower.deliveredEventIds.size, 0);

  const rejectedStartResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-inspect-rejected-${journeyId}`,
    },
    body: JSON.stringify({ capability: "InspectPdf", artifactId: empty.artifact.id }),
  });
  assert.equal(rejectedStartResponse.status, 202);
  const rejectedStarted = await rejectedStartResponse.json();
  const rejected = await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: rejectedStarted.id,
  });
  assert.equal(rejected.status, "Failed");
  assert.equal(rejected.phase, "Validation");
  assert.deepEqual(rejected.error, {
    code: "candidate_validation_failed",
    message: "The PDF inspection result did not satisfy the Capability contract.",
  });
  assert.equal("result" in rejected, false);
  assert.equal("outputManifest" in rejected, false);

  await verifyOperationDiagnostics({ baseUrl, sessionCookie, operationRunId: rejected.id });

  const rejectedAgainResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-inspect-rejected-again-${journeyId}`,
    },
    body: JSON.stringify({ capability: "InspectPdf", artifactId: empty.artifact.id }),
  });
  assert.equal(rejectedAgainResponse.status, 202);
  const rejectedAgainStarted = await rejectedAgainResponse.json();
  assert.equal(rejectedAgainStarted.status, "Queued");
  assert.deepEqual(rejectedAgainStarted.resultSource, { kind: "Execution" });
  assert.equal((await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: rejectedAgainStarted.id,
  })).status, "Failed");

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    await assert.rejects(
      pool.query(
        "UPDATE execution.selection_decisions SET reason = 'tampered' WHERE operation_run_id = $1",
        [started.id],
      ),
      /Selection Decisions are immutable/,
    );
    const persistedDecision = await pool.query<{ reason: string }>(
      "SELECT reason FROM execution.selection_decisions WHERE operation_run_id = $1",
      [started.id],
    );
    assert.equal(
      persistedDecision.rows[0]?.reason,
      catalog.defaults.owner ? "Owner Default" : "Platform Default",
    );

    await pool.query(
      "UPDATE providers.providers SET health = 'Unavailable' WHERE id = $1",
      [catalog.providers[0].id],
    );
    try {
      const unavailableResponse = await fetch(baseUrl + "/api/operation-runs", {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/json",
          "idempotency-key": "acceptance-inspect-unavailable-provider-" + journeyId,
        },
        body: JSON.stringify({ capability: "InspectPdf", artifactId: accepted.artifact.id }),
      });
      assert.equal(unavailableResponse.status, 422);
      const unavailable = await unavailableResponse.json();
      assert.equal(unavailable.error.code, "provider_selection_unavailable");
      assert(
        unavailable.error.current.exclusions.some(
          (exclusion: { code: string }) => exclusion.code === "provider_health_unavailable",
        ),
      );
    } finally {
      await pool.query(
        "UPDATE providers.providers SET health = 'Healthy' WHERE id = $1",
        [catalog.providers[0].id],
      );
    }

    const executionRepository = createAcceptanceExecutionRepository(pool);
    const assertObservedAvailabilityExclusion = async (
      idempotencySuffix: string,
      expectedCode: "capacity_unavailable" | "resources_unavailable",
    ) => {
      const response = await fetch(baseUrl + "/api/operation-runs", {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/json",
          "idempotency-key": "acceptance-inspect-" + idempotencySuffix + "-" + journeyId,
        },
        body: JSON.stringify({ capability: "InspectPdf", artifactId: accepted.artifact.id }),
      });
      assert.equal(response.status, 422);
      const problem = await response.json();
      assert.equal(problem.error.code, "provider_selection_unavailable");
      assert(
        problem.error.current.exclusions.some(
          (exclusion: { code: string }) => exclusion.code === expectedCode,
        ),
      );
    };

    await pool.query(
      "UPDATE providers.provider_operational_availability "
      + "SET capacity_available = false, observed_at = now() WHERE provider_revision_id = $1",
      [providerRevisionId],
    );
    try {
      await assertObservedAvailabilityExclusion("capacity-unavailable", "capacity_unavailable");
    } finally {
      await pool.query(
        "UPDATE providers.provider_operational_availability "
        + "SET capacity_available = true, observed_at = now() WHERE provider_revision_id = $1",
        [providerRevisionId],
      );
    }

    await pool.query(
      "UPDATE providers.provider_operational_availability "
      + "SET resources_available = false, observed_at = now() WHERE provider_revision_id = $1",
      [providerRevisionId],
    );
    try {
      await assertObservedAvailabilityExclusion("resources-unavailable", "resources_unavailable");
    } finally {
      await pool.query(
        "UPDATE providers.provider_operational_availability "
        + "SET resources_available = true, observed_at = now() WHERE provider_revision_id = $1",
        [providerRevisionId],
      );
    }

    const leaseStartedAt = new Date();
    // A manual lease fixture must not be claimed by the live scheduled Worker.
    // Install its private capability requirement while admission is fenced.
    const expiredIsolationAsset = { id: `acceptance-expired-${journeyId}`, revision: "v1" };
    const expiredGuard = await pool.connect();
    let expiredOperationRun: Awaited<ReturnType<typeof executionRepository.createOperationRun>>;
    try {
      await expiredGuard.query("SELECT pg_advisory_lock(hashtext('execution-admission-local'))");
      expiredOperationRun = await executionRepository.createOperationRun({
        operationRunId: randomUUID(), jobId: randomUUID(), dispatchIntentId: randomUUID(),
        selectionDecisionId: randomUUID(), clientIdentityId: session.clientIdentity.id,
        capability: "InspectPdf", inputArtifactId: accepted.artifact.id,
        causality: { correlationId: randomUUID(), causationId: randomUUID() },
        queuedEventId: randomUUID(), now: leaseStartedAt,
      });
      await pool.query(`UPDATE execution.jobs SET max_attempts = 1, resource_requirement = jsonb_set(
        resource_requirement, '{runtimeAssets}', resource_requirement->'runtimeAssets' || $2::jsonb) WHERE id = $1`,
        [expiredOperationRun.message.jobId, JSON.stringify([expiredIsolationAsset])]);
      await pool.query("DELETE FROM execution.dispatch_intents WHERE job_id = $1", [expiredOperationRun.message.jobId]);
    } finally {
      await expiredGuard.query("SELECT pg_advisory_unlock(hashtext('execution-admission-local'))");
      expiredGuard.release();
    }
    const expiredCapabilities = acceptanceWorkerCapabilities("acceptance-expired-lease-worker", leaseStartedAt);
    expiredCapabilities.workerCapabilitySnapshot.runtimeAssets.push(expiredIsolationAsset);
    const expiredClaim = await executionRepository.claim({
      message: expiredOperationRun.message,
      attemptId: randomUUID(), leaseToken: randomUUID(),
      workerInstanceId: "acceptance-expired-lease-worker",
      ...expiredCapabilities, now: leaseStartedAt,
      leasedUntil: new Date(leaseStartedAt.getTime() + 30_000),
      argv: ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"],
    });
    assert(expiredClaim);
    await executionRepository.failAttempt({
      claim: expiredClaim,
      errorCode: "pdf_inspection_failed",
      // Report just after the granted lease in fixture time. The live reconciler
      // still sees an active lease and cannot race this failure report.
      completedAt: new Date(expiredClaim.leasedUntil.getTime() + 1),
    });
    const expiredOperationRunView = await executionRepository.getOperationRun({
      operationRunId: expiredOperationRun.view.id,
      clientIdentityId: session.clientIdentity.id,
    });
    assert.equal(expiredOperationRunView?.status, "Failed");
    assert.equal(expiredOperationRunView?.error?.code, "lease_expired");

    const successfulState = await pool.query<{
      jobs: string;
      attempts: string;
      evidence: string;
      manifests: string;
      sandbox_network: string;
      observed_network: string;
      job_id: string;
      lease_valid: boolean;
      message: Record<string, string>;
      priority: string;
      resource_class: string;
      requirement_preserved: boolean;
      capability_snapshot_preserved: boolean;
      owner_headroom_preserved: boolean;
      actual_usage_recorded: boolean;
    }>(
      `SELECT count(DISTINCT job.id)::text AS jobs,
              max(job.id::text) AS job_id,
              count(DISTINCT attempt.id)::text AS attempts,
              count(DISTINCT evidence.id)::text AS evidence,
              count(DISTINCT manifest.id)::text AS manifests,
              max(attempt.sandbox_network) AS sandbox_network,
              max(evidence.evidence->>'sandboxNetwork') AS observed_network,
              bool_and(job.lease_generation = 1 AND job.lease_token IS NOT NULL
                AND job.leased_until >= attempt.completed_at) AS lease_valid,
              max(job.priority) AS priority,
              max(attempt.resource_requirement->>'resourceClass') AS resource_class,
              bool_and(attempt.resource_requirement = job.resource_requirement)
                AS requirement_preserved,
              bool_and(snapshot.worker_instance_id = attempt.worker_instance_id
                AND snapshot.snapshot->>'runtimeRevision' = 'node-22.19.0-python-3.13'
                AND snapshot.snapshot->'runtimeAssets'
                  @> '[{"id":"pypdf","revision":"5.9.0"}]'::jsonb
                AND snapshot.snapshot->'adapters'
                  @> '[{"id":"pypdf","revision":"pypdf-adapter-v1"}]'::jsonb
                AND snapshot.snapshot->'resourceClasses'
                  @> '["io","light.cpu","standard.cpu","heavy.cpu"]'::jsonb)
                AS capability_snapshot_preserved,
              bool_and((attempt.resource_allocation->>'memoryBytes')::numeric
                + (attempt.resource_allocation->>'headroomMemoryBytes')::numeric
                <= (snapshot.snapshot->'capacity'->>'memoryBytes')::numeric)
                AS owner_headroom_preserved,
              bool_and((attempt.actual_resource_usage->>'peakMemoryBytes')::numeric > 0
                AND (attempt.actual_resource_usage->>'cpuMilliseconds')::numeric > 0
                AND (attempt.actual_resource_usage->>'temporaryStorageBytes')::numeric > 0
                AND (attempt.actual_resource_usage->>'wallMilliseconds')::numeric > 0)
                AS actual_usage_recorded,
              max(intent.message::text)::jsonb AS message
         FROM execution.operation_runs operation_run
         JOIN execution.jobs job ON job.operation_run_id = operation_run.id
         JOIN execution.job_attempts attempt ON attempt.job_id = job.id
         JOIN execution.worker_capability_snapshots snapshot
           ON snapshot.id = attempt.worker_capability_snapshot_id
         JOIN execution.raw_evidence evidence ON evidence.operation_run_id = operation_run.id
         JOIN execution.output_manifests manifest ON manifest.operation_run_id = operation_run.id
         JOIN execution.dispatch_intents intent ON intent.job_id = job.id
        WHERE operation_run.id = $1`,
      [started.id],
    );
    const { message, job_id: jobId, ...successfulCounts } = successfulState.rows[0]!;
    assert.equal(message.jobId, jobId);
    assert.deepEqual(message, { jobId, operationRunId: started.id });
    assert.deepEqual(successfulCounts, {
      jobs: "1",
      attempts: "1",
      evidence: "1",
      manifests: "1",
      sandbox_network: "Denied",
      observed_network: "Denied",
      lease_valid: true,
      priority: "Normal",
      resource_class: "light.cpu",
      requirement_preserved: true,
      capability_snapshot_preserved: true,
      owner_headroom_preserved: true,
      actual_usage_recorded: true,
    });
    assert.equal(await executionRepository.claim({
      message: { jobId, operationRunId: started.id },
      attemptId: randomUUID(),
      leaseToken: randomUUID(),
      workerInstanceId: "acceptance-duplicate-delivery-worker",
      ...acceptanceWorkerCapabilities("acceptance-duplicate-delivery-worker", new Date()),
      now: new Date(),
      leasedUntil: new Date(Date.now() + 60_000),
      argv: ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"],
    }), null);

    const schedulingNow = new Date();
    const admissionNow = new Date(schedulingNow.getTime() + 60_000);
    const schedulingGuard = await pool.connect();
    await schedulingGuard.query("SELECT pg_advisory_lock(hashtext('execution-admission-local'))");
    const backgroundRun = await executionRepository.createOperationRun({
      operationRunId: randomUUID(),
      jobId: randomUUID(),
      dispatchIntentId: randomUUID(),
      selectionDecisionId: randomUUID(),
      clientIdentityId: session.clientIdentity.id,
      capability: "InspectPdf",
      inputArtifactId: accepted.artifact.id,
      causality: { correlationId: randomUUID(), causationId: randomUUID() },
      queuedEventId: randomUUID(),
      now: new Date(schedulingNow.getTime() - 11 * 60_000),
      priority: "Background",
    });
    const interactiveRun = await executionRepository.createOperationRun({
      operationRunId: randomUUID(),
      jobId: randomUUID(),
      dispatchIntentId: randomUUID(),
      selectionDecisionId: randomUUID(),
      clientIdentityId: session.clientIdentity.id,
      capability: "InspectPdf",
      inputArtifactId: accepted.artifact.id,
      causality: { correlationId: randomUUID(), causationId: randomUUID() },
      queuedEventId: randomUUID(),
      now: schedulingNow,
      priority: "Interactive",
    });
    try {
      await pool.query(
        `UPDATE execution.jobs SET retry_available_at = $2
          WHERE id = ANY($1::uuid[])`,
        [[backgroundRun.message.jobId, interactiveRun.message.jobId], admissionNow],
      );
      await pool.query("DELETE FROM execution.dispatch_intents WHERE job_id = ANY($1::uuid[])", [[
        backgroundRun.message.jobId,
        interactiveRun.message.jobId,
      ]]);
    } finally {
      await schedulingGuard.query("SELECT pg_advisory_unlock(hashtext('execution-admission-local'))");
      schedulingGuard.release();
    }
    const scheduledAttemptId = randomUUID();
    const scheduledClaim = await executionRepository.claim({
      message: interactiveRun.message,
      attemptId: scheduledAttemptId,
      leaseToken: randomUUID(),
      workerInstanceId: "acceptance-fair-scheduler",
      now: admissionNow,
      leasedUntil: new Date(admissionNow.getTime() + 60_000),
      argv: ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"],
      workerCapabilitySnapshotId: randomUUID(),
      workerCapabilitySnapshot: {
        schemaVersion: "worker-capability-snapshot-v1",
        workerInstanceId: "acceptance-fair-scheduler",
        executionEnvironment: "Local",
        runtimeRevision: localExecutionRuntimeRevision,
        adapters: [{ id: "pypdf", revision: "pypdf-adapter-v1" }],
        runtimeAssets: [{ id: "pypdf", revision: "5.9.0" }],
        resourceClasses: ["io", "light.cpu", "standard.cpu", "heavy.cpu"],
        capacity: {
          cpuCores: 4,
          memoryBytes: 12 * 1024 ** 3,
          temporaryStorageBytes: 8 * 1024 ** 3,
        },
        available: {
          cpuCores: 4,
          memoryBytes: 12 * 1024 ** 3,
          temporaryStorageBytes: 8 * 1024 ** 3,
        },
        observedAt: admissionNow.toISOString(),
      },
      scheduleEligibleJobs: true,
    });
    assert.equal(scheduledClaim?.jobId, backgroundRun.message.jobId);
    assert.equal(scheduledClaim?.attemptId, scheduledAttemptId);
    assert(scheduledClaim);
    await executionRepository.failAttempt({
      claim: scheduledClaim,
      errorCode: "candidate_validation_failed",
      completedAt: admissionNow,
      resourceUsage: {
        cpuMilliseconds: 0,
        peakMemoryBytes: 0,
        temporaryStorageBytes: 0,
        wallMilliseconds: 0,
      },
    });
    await executionRepository.requestCancellation({
      operationRunId: interactiveRun.view.id,
      clientIdentityId: session.clientIdentity.id,
      controlRequestId: randomUUID(),
      reason: "Acceptance scheduling check completed.",
      requestedAt: admissionNow,
    });

    const redisUrl = process.env.REDIS_URL;
    assert(redisUrl, "REDIS_URL is required for operational Worker isolation");
    const isolationRedis = createRedisClient(redisUrl);
    isolationRedis.on("error", () => undefined);
    await isolationRedis.connect();
    const incompatibleGuard = await pool.connect();
    await incompatibleGuard.query("SELECT pg_advisory_lock(hashtext('execution-admission-local'))");
    const incompatibleWorkerRun = await executionRepository.createOperationRun({
      operationRunId: randomUUID(),
      jobId: randomUUID(),
      dispatchIntentId: randomUUID(),
      selectionDecisionId: randomUUID(),
      clientIdentityId: session.clientIdentity.id,
      capability: "InspectPdf",
      inputArtifactId: accepted.artifact.id,
      causality: { correlationId: randomUUID(), causationId: randomUUID() },
      queuedEventId: randomUUID(),
      now: new Date(),
      priority: "Interactive",
    });
    try {
      await pool.query(
        "UPDATE execution.jobs SET retry_available_at = now() + interval '1 minute' WHERE id = $1",
        [incompatibleWorkerRun.message.jobId],
      );
      await pool.query("DELETE FROM execution.dispatch_intents WHERE job_id = $1", [
        incompatibleWorkerRun.message.jobId,
      ]);
    } finally {
      await incompatibleGuard.query("SELECT pg_advisory_unlock(hashtext('execution-admission-local'))");
      incompatibleGuard.release();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    await isolationRedis.lRem("execution:jobs", 0, JSON.stringify(incompatibleWorkerRun.message));
    await pool.query("UPDATE execution.jobs SET retry_available_at = NULL WHERE id = $1", [
      incompatibleWorkerRun.message.jobId,
    ]);
    await isolationRedis.quit();
    const mismatchedSnapshotNow = new Date();
    const mismatchedSnapshot = acceptanceWorkerCapabilities(
      "a-different-worker",
      mismatchedSnapshotNow,
    );
    assert.equal(await executionRepository.claim({
      message: incompatibleWorkerRun.message,
      attemptId: randomUUID(),
      leaseToken: randomUUID(),
      workerInstanceId: "acceptance-mismatched-worker",
      now: mismatchedSnapshotNow,
      leasedUntil: new Date(mismatchedSnapshotNow.getTime() + 60_000),
      argv: ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"],
      ...mismatchedSnapshot,
    }), null);
    const mismatchedWaiting = await executionRepository.getOperationRun({
      operationRunId: incompatibleWorkerRun.view.id,
      clientIdentityId: session.clientIdentity.id,
    });
    assert.equal(mismatchedWaiting?.statusReason?.code, "worker_snapshot_invalid");
    const incompatibleNow = new Date();
    const refusedClaim = await executionRepository.claim({
      message: incompatibleWorkerRun.message,
      attemptId: randomUUID(),
      leaseToken: randomUUID(),
      workerInstanceId: "acceptance-incompatible-worker",
      now: incompatibleNow,
      leasedUntil: new Date(incompatibleNow.getTime() + 60_000),
      argv: ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"],
      workerCapabilitySnapshotId: randomUUID(),
      workerCapabilitySnapshot: {
        schemaVersion: "worker-capability-snapshot-v1",
        workerInstanceId: "acceptance-incompatible-worker",
        executionEnvironment: "Local",
        runtimeRevision: localExecutionRuntimeRevision,
        adapters: [{ id: "pypdf", revision: "pypdf-adapter-v1" }],
        runtimeAssets: [],
        resourceClasses: ["light.cpu"],
        capacity: {
          cpuCores: 4,
          memoryBytes: 12 * 1024 ** 3,
          temporaryStorageBytes: 8 * 1024 ** 3,
        },
        available: {
          cpuCores: 4,
          memoryBytes: 12 * 1024 ** 3,
          temporaryStorageBytes: 8 * 1024 ** 3,
        },
        observedAt: incompatibleNow.toISOString(),
      },
    });
    assert.equal(refusedClaim, null);
    const waiting = await executionRepository.getOperationRun({
      operationRunId: incompatibleWorkerRun.view.id,
      clientIdentityId: session.clientIdentity.id,
    });
    assert.equal(waiting?.status, "Queued");
    assert.deepEqual(waiting?.statusReason, {
      kind: "Admission",
      code: "runtime_asset_unavailable",
      message: "Waiting for a Worker with every required Runtime Asset.",
    });
    const refusedAttempts = await pool.query<{ attempts: string }>(
      "SELECT count(*)::text AS attempts FROM execution.job_attempts WHERE job_id = $1",
      [incompatibleWorkerRun.message.jobId],
    );
    assert.equal(refusedAttempts.rows[0]?.attempts, "0");
    const waitingEvents = await executionRepository.getClientEvents({
      operationRunId: incompatibleWorkerRun.view.id,
      clientIdentityId: session.clientIdentity.id,
      afterSequence: 1,
      limit: 10,
    });
    assert.equal(waitingEvents?.events[0]?.eventType, "OperationAdmissionDeferred");
    await executionRepository.requestCancellation({
      operationRunId: incompatibleWorkerRun.view.id,
      clientIdentityId: session.clientIdentity.id,
      controlRequestId: randomUUID(),
      reason: "Acceptance admission check completed.",
      requestedAt: new Date(),
    });

    const rejectedState = await pool.query<{ candidates: string; artifacts: string; manifests: string }>(
      `SELECT count(DISTINCT candidate.id)::text AS candidates,
              count(DISTINCT provenance.artifact_id)::text AS artifacts,
              count(DISTINCT manifest.id)::text AS manifests
         FROM execution.operation_runs operation_run
         JOIN execution.candidate_results candidate ON candidate.operation_run_id = operation_run.id
         LEFT JOIN artifacts.operation_provenance provenance ON provenance.operation_run_id = operation_run.id
         LEFT JOIN execution.output_manifests manifest ON manifest.operation_run_id = operation_run.id
        WHERE operation_run.id = $1
        GROUP BY operation_run.id`,
      [rejectedStarted.id],
    );
    assert.deepEqual(rejectedState.rows[0], { candidates: "1", artifacts: "0", manifests: "0" });
  } finally {
    await pool.end();
  }

  const homeResponse = await fetch(baseUrl);
  assert.equal(homeResponse.status, 200);
  const home = await homeResponse.text();
  assert.equal(new URL(homeResponse.url).pathname, "/workspace");
  assert.match(home, /id="pdf-task"/);
  for (const path of ["/?experiment=saved", "/experiment-review?experiment=saved", "/compare?experiment=saved"]) {
    const comparison = await fetch(baseUrl + path);
    assert.equal(new URL(comparison.url).pathname + new URL(comparison.url).search, "/compare?experiment=saved");
    const page = await comparison.text();
    assert.match(page, /id="create-experiment-form"/);
    assert.match(page, /id="manual-review-section"/);
  }

  const workspaceResponse = await fetch(`${baseUrl}/workspace`);
  assert.equal(workspaceResponse.status, 200);
  const workspace = await workspaceResponse.text();
  assert.match(workspace, /id="pdf-task"/);
  assert.match(workspace, /مراحل التنفيذ/);
  assert.match(workspace, /id="pdf-file"[^>]*type="file"/);
  assert.match(workspace, /id="transcribe-file"[^>]*type="file"/);
  assert.match(workspace, /id="pdf-mode"/);
  assert.match(workspace, /id="azure-model"/);
  assert.match(workspace, /id="link-processing-form"/);
});

test("cancellation and expired leases recover through PostgreSQL without adopting stale results", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for operational recovery verification");
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const session = await sessionResponse.json();
  const accepted = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "execution-recovery.pdf",
    pdf: buildPdf(1, journeyId),
  });

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const baseRepository = createAcceptanceExecutionRepository(pool);
    const manualIsolationAsset = { id: `acceptance-manual-${journeyId}`, revision: "v1" };
    const repository = {
      ...baseRepository,
      async createOperationRun(input: Parameters<typeof baseRepository.createOperationRun>[0]) {
        const guard = await pool.connect();
        try {
          await guard.query("SELECT pg_advisory_lock(hashtext('execution-admission-local'))");
          const created = await baseRepository.createOperationRun(input);
          await pool.query(
            `UPDATE execution.jobs SET resource_requirement = jsonb_set(
              resource_requirement, '{runtimeAssets}',
              resource_requirement->'runtimeAssets' || $2::jsonb) WHERE id = $1`,
            [created.message.jobId, JSON.stringify([manualIsolationAsset])],
          );
          await pool.query("DELETE FROM execution.dispatch_intents WHERE job_id = $1", [created.message.jobId]);
          return created;
        } finally {
          await guard.query("SELECT pg_advisory_unlock(hashtext('execution-admission-local'))");
          guard.release();
        }
      },
    };
    const manualWorkerCapabilities = (workerInstanceId: string, observedAt: Date) => {
      const capabilities = acceptanceWorkerCapabilities(workerInstanceId, observedAt);
      capabilities.workerCapabilitySnapshot.runtimeAssets.push(manualIsolationAsset);
      return capabilities;
    };
    const now = new Date();
    const reconcileFixture = async (operationRunId: string, status: "Failed" | "Queued") => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        await repository.reconcile({ now, limit: 100 });
        const view = await repository.getOperationRun({ operationRunId, clientIdentityId: session.clientIdentity.id });
        if (view?.status === status) return view;
        assert(Date.now() < deadline, `Fixture ${operationRunId} did not reconcile to ${status}`);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    };
    const cancelled = await repository.createOperationRun({
      operationRunId: randomUUID(),
      jobId: randomUUID(),
      dispatchIntentId: randomUUID(),
      selectionDecisionId: randomUUID(),
      clientIdentityId: session.clientIdentity.id,
      capability: "InspectPdf",
      inputArtifactId: accepted.artifact.id,
      causality: { correlationId: randomUUID(), causationId: randomUUID() },
      queuedEventId: randomUUID(),
      now,
    });

    const cancellationResponse = await fetch(
      `${baseUrl}/api/operation-runs/${cancelled.view.id}/cancellation-requests`,
      {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/json",
          "idempotency-key": `acceptance-cancel-${journeyId}`,
        },
        body: JSON.stringify({ reason: "Owner no longer needs this inspection." }),
      },
    );
    assert.equal(cancellationResponse.status, 200);
    const cancelledView = await cancellationResponse.json();
    assert.equal(cancelledView.status, "Cancelled");
    assert.equal(cancelledView.statusReason.kind, "Cancellation");
    assert.equal(cancelledView.statusReason.message, "Owner no longer needs this inspection.");
    assert.deepEqual(cancelledView.allowedActions, []);
    assert.equal(await repository.claim({
      message: cancelled.message,
      attemptId: randomUUID(),
      leaseToken: randomUUID(),
      workerInstanceId: "acceptance-cancelled-worker",
      ...manualWorkerCapabilities("acceptance-cancelled-worker", now),
      now,
      leasedUntil: new Date(now.getTime() + 60_000),
      argv: ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"],
    }), null);

    const deadlineExpired = await repository.createOperationRun({
      operationRunId: randomUUID(),
      jobId: randomUUID(),
      dispatchIntentId: randomUUID(),
      selectionDecisionId: randomUUID(),
      clientIdentityId: session.clientIdentity.id,
      capability: "InspectPdf",
      inputArtifactId: accepted.artifact.id,
      causality: { correlationId: randomUUID(), causationId: randomUUID() },
      queuedEventId: randomUUID(),
      now,
    });
    await pool.query(
      "UPDATE execution.jobs SET deadline_at = $2 WHERE id = $1",
      [deadlineExpired.message.jobId, new Date(now.getTime() - 1)],
    );
    const restartedRepository = createAcceptanceExecutionRepository(pool);
    const deadlineView = await reconcileFixture(deadlineExpired.view.id, "Failed");
    assert.equal(deadlineView?.status, "Failed");
    assert.equal(deadlineView?.error?.code, "job_deadline_exceeded");
    assert.equal(deadlineView?.statusReason?.kind, "Reconciliation");
    assert.equal(deadlineView?.statusReason?.code, "job_deadline_exceeded");
    assert.equal(await restartedRepository.claim({
      message: deadlineExpired.message,
      attemptId: randomUUID(),
      leaseToken: randomUUID(),
      workerInstanceId: "acceptance-too-late-worker",
      ...manualWorkerCapabilities("acceptance-too-late-worker", now),
      now,
      leasedUntil: new Date(now.getTime() + 60_000),
      argv: ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"],
    }), null);

    const recovering = await repository.createOperationRun({
      operationRunId: randomUUID(),
      jobId: randomUUID(),
      dispatchIntentId: randomUUID(),
      selectionDecisionId: randomUUID(),
      clientIdentityId: session.clientIdentity.id,
      capability: "InspectPdf",
      inputArtifactId: accepted.artifact.id,
      causality: { correlationId: randomUUID(), causationId: randomUUID() },
      queuedEventId: randomUUID(),
      now,
    });

    const staleClaim = await repository.claim({
      message: recovering.message,
      attemptId: randomUUID(),
      leaseToken: randomUUID(),
      workerInstanceId: "acceptance-lost-worker",
      ...manualWorkerCapabilities("acceptance-lost-worker", now),
      now,
      leasedUntil: new Date(now.getTime() + 60_000),
      argv: ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"],
    });
    assert(staleClaim);
    const expiryFixture = await pool.connect();
    try {
      await expiryFixture.query("BEGIN");
      await expiryFixture.query(
        `UPDATE execution.jobs
            SET leased_until = $2, resource_requirement = jsonb_set(
              resource_requirement, '{runtimeRevision}', '"node-22.19.0-python-3.12"'::jsonb
            )
          WHERE id = $1`,
        [staleClaim.jobId, new Date(now.getTime() - 1)],
      );
      await expiryFixture.query(
        `UPDATE execution.job_attempts
            SET resource_requirement = jsonb_set(
              resource_requirement, '{runtimeRevision}', '"node-22.19.0-python-3.12"'::jsonb
            )
          WHERE id = $1`,
        [staleClaim.attemptId],
      );
      await expiryFixture.query("COMMIT");
    } catch (error) {
      await expiryFixture.query("ROLLBACK");
      throw error;
    } finally {
      expiryFixture.release();
    }
    await assert.rejects(repository.heartbeat({
      claim: staleClaim,
      observedAt: now,
      leasedUntil: new Date(now.getTime() + 60_000),
    }), /stale_execution_result/);
    // The API reconciler may perform the same transition first. Verify this
    // fixture's durable transition rather than an aggregate caller-owned count.
    const queuedAgain = await reconcileFixture(recovering.view.id, "Queued");
    await pool.query("DELETE FROM execution.dispatch_intents WHERE job_id = $1", [recovering.message.jobId]);
    assert.equal(queuedAgain?.status, "Queued");
    const retryEvidence = await pool.query<{ status: string; retries: number }>(
      `SELECT attempt.status, (SELECT count(*)::int FROM execution.client_events
         WHERE operation_run_id = $1 AND event_type = 'OperationRetryScheduled'
             AND payload->'reason'->>'code' = 'worker_lease_expired') AS retries
         FROM execution.job_attempts attempt WHERE attempt.id = $2`,
      [recovering.view.id, staleClaim.attemptId],
    );
    assert.deepEqual(retryEvidence.rows, [{ status: "Abandoned", retries: 1 }]);
    const upgradedRetry = await pool.query<{
      job_runtime: string;
      attempt_runtime: string;
      execution_fingerprint: string | null;
    }>(
      `SELECT job.resource_requirement->>'runtimeRevision' AS job_runtime,
              attempt.resource_requirement->>'runtimeRevision' AS attempt_runtime,
              operation_run.execution_fingerprint
         FROM execution.jobs job
         JOIN execution.job_attempts attempt ON attempt.id = $2
         JOIN execution.operation_runs operation_run ON operation_run.id = job.operation_run_id
        WHERE job.id = $1`,
      [staleClaim.jobId, staleClaim.attemptId],
    );
    assert.deepEqual(upgradedRetry.rows[0], {
      job_runtime: "node-22.19.0-python-3.13",
      attempt_runtime: "node-22.19.0-python-3.12",
      execution_fingerprint: null,
    });

    await assert.rejects(repository.beginValidation({ claim: staleClaim, startedAt: now }), /stale_execution_result/);
    const retryNow = new Date();
    const retryClaim = await repository.claim({
      message: recovering.message,
      attemptId: randomUUID(),
      leaseToken: randomUUID(),
      workerInstanceId: "acceptance-retry-worker",
      ...manualWorkerCapabilities("acceptance-retry-worker", retryNow),
      now: retryNow,
      leasedUntil: new Date(retryNow.getTime() + 60_000),
      argv: ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"],
    });
    assert(retryClaim);
    assert.equal(retryClaim.leaseGeneration, 2);
    assert.equal(await repository.heartbeat({
      claim: retryClaim,
      observedAt: retryNow,
      leasedUntil: new Date(retryNow.getTime() + 120_000),
      progress: { phase: "Inspection", completed: 1, total: 2, unit: "pages" },
    }), "Continue");
    const progressing = await repository.getOperationRun({
      operationRunId: recovering.view.id,
      clientIdentityId: session.clientIdentity.id,
    });
    assert.deepEqual(progressing?.progress, {
      phase: "Inspection",
      completed: 1,
      total: 2,
      unit: "pages",
      updatedAt: retryNow.toISOString(),
    });

    const runningCancellationResponse = await fetch(
      `${baseUrl}/api/operation-runs/${recovering.view.id}/cancellation-requests`,
      {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/json",
          "idempotency-key": `acceptance-running-cancel-${journeyId}`,
        },
        body: JSON.stringify({ reason: "Stop the replacement attempt safely." }),
      },
    );
    assert.equal(runningCancellationResponse.status, 200);
    const cancellationPending = await runningCancellationResponse.json();
    assert.equal(cancellationPending.status, "Running");
    assert.equal(cancellationPending.statusReason.kind, "Cancellation");
    assert.equal(await repository.heartbeat({
      claim: retryClaim,
      observedAt: retryNow,
      leasedUntil: new Date(retryNow.getTime() + 120_000),
    }), "Cancel");
    await assert.rejects(repository.finalizeSuccess({
      claim: retryClaim,
      candidateId: randomUUID(),
      rawEvidenceId: randomUUID(),
      outputManifestId: randomUUID(),
      outputArtifactId: randomUUID(),
      contentDescriptorId: randomUUID(),
      normalizedResult: {
        schemaVersion: "pdf-inspection-v1",
        pageCount: 1,
        encrypted: false,
        pdfVersion: "1.7",
      },
      rawEvidence: { schemaVersion: "pdf-inspection-v1" },
      outputStorageKey: "accepted/stale-result",
      outputSha256: "0".repeat(64),
      outputSizeBytes: 1,
      warnings: [],
      completedAt: retryNow,
    }), /stale_execution_result/);
    const cancelledState = await pool.query<{ candidates: string; manifests: string; artifacts: string }>(
      `SELECT count(DISTINCT candidate.id)::text AS candidates,
              count(DISTINCT manifest.id)::text AS manifests,
              count(DISTINCT provenance.artifact_id)::text AS artifacts
         FROM execution.operation_runs operation_run
         LEFT JOIN execution.candidate_results candidate ON candidate.operation_run_id = operation_run.id
         LEFT JOIN execution.output_manifests manifest ON manifest.operation_run_id = operation_run.id
         LEFT JOIN artifacts.operation_provenance provenance ON provenance.operation_run_id = operation_run.id
        WHERE operation_run.id = $1
        GROUP BY operation_run.id`,
      [recovering.view.id],
    );
    assert.deepEqual(cancelledState.rows[0], { candidates: "0", manifests: "0", artifacts: "0" });

    const interrupted = await repository.createOperationRun({
      operationRunId: randomUUID(),
      jobId: randomUUID(),
      dispatchIntentId: randomUUID(),
      selectionDecisionId: randomUUID(),
      clientIdentityId: session.clientIdentity.id,
      capability: "InspectPdf",
      inputArtifactId: accepted.artifact.id,
      causality: { correlationId: randomUUID(), causationId: randomUUID() },
      queuedEventId: randomUUID(),
      now,
    });

    const interruptedClaim = await repository.claim({
      message: interrupted.message,
      attemptId: randomUUID(),
      leaseToken: randomUUID(),
      workerInstanceId: "acceptance-interrupted-worker",
      ...manualWorkerCapabilities("acceptance-interrupted-worker", now),
      now,
      leasedUntil: new Date(now.getTime() + 60_000),
      argv: ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"],
    });
    assert(interruptedClaim);
    await repository.beginValidation({ claim: interruptedClaim, startedAt: now });
    const descriptor = await pool.query<{ content_descriptor_id: string }>(
      "SELECT content_descriptor_id FROM artifacts.artifacts WHERE id = $1",
      [accepted.artifact.id],
    );
    assert(descriptor.rows[0]);
    const interruptedSha256 = createHash("sha256").update(interrupted.view.id).digest("hex");
    const additionalSha256 = createHash("sha256").update(interrupted.view.id + ":additional").digest("hex");
    await assert.rejects(repository.finalizeSuccess({
      claim: interruptedClaim,
      candidateId: randomUUID(),
      rawEvidenceId: randomUUID(),
      outputManifestId: randomUUID(),
      outputArtifactId: randomUUID(),
      contentDescriptorId: randomUUID(),
      normalizedResult: {
        schemaVersion: "pdf-inspection-v1",
        pageCount: 1,
        encrypted: false,
        pdfVersion: "1.7",
      },
      rawEvidence: { schemaVersion: "pdf-inspection-v1" },
      outputStorageKey: "accepted/interrupted-result",
      outputSha256: interruptedSha256,
      // Fail the second adoption after the primary Artifact and provenance were inserted.
      additionalOutputs: [{ artifactId: randomUUID(), contentDescriptorId: descriptor.rows[0].content_descriptor_id,
        mediaType: "text/plain; charset=utf-8", storageKey: "accepted/interrupted-additional",
        sizeBytes: 1, sha256: additionalSha256, outputPort: "markdown" }],
      outputSizeBytes: 1,
      warnings: [],
      completedAt: now,
    }), /duplicate key/);
    const rolledBack = await pool.query<{ evidence: string; candidates: string; manifests: string; artifacts: string }>(
      `SELECT count(DISTINCT evidence.id)::text AS evidence,
              count(DISTINCT candidate.id)::text AS candidates,
              count(DISTINCT manifest.id)::text AS manifests,
              count(DISTINCT provenance.artifact_id)::text AS artifacts
         FROM execution.operation_runs operation_run
         LEFT JOIN execution.raw_evidence evidence ON evidence.operation_run_id = operation_run.id
         LEFT JOIN execution.candidate_results candidate ON candidate.operation_run_id = operation_run.id
         LEFT JOIN execution.output_manifests manifest ON manifest.operation_run_id = operation_run.id
         LEFT JOIN artifacts.operation_provenance provenance ON provenance.operation_run_id = operation_run.id
        WHERE operation_run.id = $1
        GROUP BY operation_run.id`,
      [interrupted.view.id],
    );
    assert.deepEqual(rolledBack.rows[0], {
      evidence: "0",
      candidates: "0",
      manifests: "0",
      artifacts: "0",
    });

    const rolledBackPayloads = await pool.query(
      "SELECT sha256 FROM artifacts.payload_objects WHERE sha256 = ANY($1::text[])",
      [[interruptedSha256, additionalSha256]],
    );
    assert.equal(rolledBackPayloads.rows.length, 0, "neither primary nor additional payload may survive rollback");
    const rolledBackStates = await pool.query(
      `SELECT run.status AS operation, job.status AS job, attempt.status AS attempt
         FROM execution.operation_runs run JOIN execution.jobs job ON job.operation_run_id = run.id
         JOIN execution.job_attempts attempt ON attempt.job_id = job.id WHERE attempt.id = $1`,
      [interruptedClaim.attemptId]);
    assert.deepEqual(rolledBackStates.rows[0], { operation: "Running", job: "Running", attempt: "Running" });

    const redisUrl = process.env.REDIS_URL;
    assert(redisUrl, "REDIS_URL is required for operational Worker crash verification");
    const redis = createRedisClient(redisUrl);
    redis.on("error", () => undefined);
    await redis.connect();
    try {
      for (const faultPoint of ["before-processor", "after-processor"] as const) {
        const crashStartedAt = new Date();
        const crashGuard = await pool.connect();
        await crashGuard.query("SELECT pg_advisory_lock(hashtext('execution-admission-local'))");
        const crashed = await baseRepository.createOperationRun({
          operationRunId: randomUUID(),
          jobId: randomUUID(),
          dispatchIntentId: randomUUID(),
          selectionDecisionId: randomUUID(),
          clientIdentityId: session.clientIdentity.id,
          capability: "InspectPdf",
          inputArtifactId: accepted.artifact.id,
          causality: { correlationId: randomUUID(), causationId: randomUUID() },
          queuedEventId: randomUUID(),
          now: crashStartedAt,
        });
        try {
          await pool.query(
            `UPDATE execution.jobs SET resource_requirement = jsonb_set(
              resource_requirement, '{runtimeAssets}',
              resource_requirement->'runtimeAssets' || $2::jsonb)
             WHERE id = $1`,
            [crashed.message.jobId, JSON.stringify([crashIsolationAsset])],
          );
          await pool.query(
            `UPDATE execution.jobs SET retry_available_at = $2 WHERE id = $1`,
            [crashed.message.jobId, new Date(crashStartedAt.getTime() + 60_000)],
          );
          await pool.query("DELETE FROM execution.dispatch_intents WHERE job_id = $1", [crashed.message.jobId]);
          await new Promise((resolve) => setTimeout(resolve, 100));
          await redis.lRem("execution:jobs", 0, JSON.stringify(crashed.message));
        } finally {
          await crashGuard.query("SELECT pg_advisory_unlock(hashtext('execution-admission-local'))");
          crashGuard.release();
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
        await redis.lRem("execution:jobs", 0, JSON.stringify(crashed.message));
        await pool.query("UPDATE execution.jobs SET retry_available_at = NULL WHERE id = $1", [
          crashed.message.jobId,
        ]);
        const queueName = `acceptance:execution:${journeyId}:${faultPoint}`;
        const isolatedDispatcher = createRedisExecutionDispatcher(redis, queueName);
        await isolatedDispatcher.dispatch(crashed.message);
        const crashedProcess = await runIsolatedWorker({
          queueName,
          workerInstanceId: `acceptance-${faultPoint}`,
          faultPoint,
          leaseDurationMilliseconds: 1_000,
          verifyFaultPoint: async (message) => {
            assert.equal(message.jobId, crashed.message.jobId);
            assert.equal(message.leaseGeneration, 1);
            const running = await pool.query<{ job_status: string; attempt_status: string;
              worker_instance_id: string; lease_alive: boolean }>(
              `SELECT job.status AS job_status, attempt.status AS attempt_status,
                      attempt.worker_instance_id, job.leased_until > now() AS lease_alive
                 FROM execution.jobs job
                 JOIN execution.job_attempts attempt ON attempt.job_id = job.id
                WHERE job.id = $1 AND attempt.id = $2`,
              [crashed.message.jobId, message.attemptId],
            );
            assert(running.rows[0]!.worker_instance_id.startsWith(`acceptance-${faultPoint}/`));
            const { worker_instance_id, ...state } = running.rows[0]!;
            assert.deepEqual(state, { job_status: "Running", attempt_status: "Running", lease_alive: true });
            const boundIdentity = await pool.query(`SELECT 1 FROM execution.job_attempts attempt
              JOIN security.client_identities identity ON identity.id=attempt.worker_client_identity_id
              WHERE attempt.id=$1 AND identity.channel_kind='Worker' AND identity.instance_id=$2`, [message.attemptId, worker_instance_id]);
            assert.equal(boundIdentity.rowCount, 1);
          },
        });
        assert.equal(crashedProcess.signal, "SIGKILL");

        const reconciliationDeadline = Date.now() + 15_000;
        const recoveryState = async () => {
          const result = await pool.query<{ job_status: string; job_generation: number;
            operation_status: string; retry_recorded: boolean; attempt_status: string;
            attempt_error: string; attempt_completed: boolean; unleased: boolean; retry_due: boolean }>(
            `SELECT job.status AS job_status, job.lease_generation AS job_generation,
                    operation_run.status AS operation_status,
                    EXISTS(SELECT 1 FROM execution.client_events event WHERE event.operation_run_id = operation_run.id
                      AND event.event_type = 'OperationRetryScheduled'
                      AND event.payload->'reason'->>'code' = 'worker_lease_expired') AS retry_recorded,
                    attempt.status AS attempt_status, attempt.safe_error_code AS attempt_error,
                    attempt.completed_at IS NOT NULL AS attempt_completed,
                    job.lease_token IS NULL AND job.leased_until IS NULL AS unleased,
                    job.retry_available_at <= now() AS retry_due
               FROM execution.jobs job
               JOIN execution.operation_runs operation_run ON operation_run.id = job.operation_run_id
               JOIN execution.job_attempts attempt ON attempt.job_id = job.id AND attempt.lease_generation = 1
              WHERE job.id = $1 AND operation_run.id = $2`,
            [crashed.message.jobId, crashed.view.id],
          );
          return result.rows[0];
        };
        // The live reconciler may win the expiry race. Prove this exact Job's
        // durable recovery rather than attributing an aggregate retry count to it.
        await repository.reconcile({ now: new Date(), limit: 100 });
        let recoveredState = await recoveryState();
        while ((recoveredState?.attempt_status !== "Abandoned" || recoveredState?.job_status !== "Queued")
          && Date.now() < reconciliationDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          await repository.reconcile({ now: new Date(), limit: 100 });
          recoveredState = await recoveryState();
        }
        assert.deepEqual(recoveredState, {
          job_status: "Queued", job_generation: 1, operation_status: "Queued", retry_recorded: true,
          attempt_status: "Abandoned", attempt_error: "lease_expired",
          attempt_completed: true, unleased: true, retry_due: true,
        });
        await isolatedDispatcher.dispatch(crashed.message);
        assert.deepEqual(await runIsolatedWorker({
          queueName,
          workerInstanceId: `acceptance-restarted-${faultPoint}`,
        }), { code: 0, signal: null });
        const recoveredView = await repository.getOperationRun({
          operationRunId: crashed.view.id,
          clientIdentityId: session.clientIdentity.id,
        });
        assert.equal(recoveredView?.status, "Succeeded");
        const attempts = await pool.query<{ status: string; lease_generation: number }>(
          `SELECT status, lease_generation FROM execution.job_attempts
            WHERE job_id = $1 ORDER BY lease_generation`,
          [crashed.message.jobId],
        );
        assert.deepEqual(attempts.rows, [
          { status: "Abandoned", lease_generation: 1 },
          { status: "Succeeded", lease_generation: 2 },
        ]);
      }
    } finally {
      await redis.quit();
    }

    const payloadRoot = process.env.PAYLOAD_STORAGE_ROOT;
    assert(payloadRoot, "PAYLOAD_STORAGE_ROOT is required for a published race result");
    for (const schedule of ["Completion", "Cancellation", "Concurrent"] as const) {
      const now = new Date();
      const normalizedRaceResult = { schemaVersion: "pdf-inspection-v1" as const,
        pageCount: 1, encrypted: false, pdfVersion: "1.7" };
      const racePayload = Buffer.from(JSON.stringify(normalizedRaceResult));
      const raceStorageKey = `accepted/race-${journeyId}-${schedule}`;
      // Completion is allowed to win: provide the real bytes that adoption promises.
      await mkdir(join(payloadRoot, "accepted"), { recursive: true });
      await writeFile(join(payloadRoot, raceStorageKey), racePayload, { flag: "wx" });
      const racing = await repository.createOperationRun({
        operationRunId: randomUUID(),
        jobId: randomUUID(),
        dispatchIntentId: randomUUID(),
        selectionDecisionId: randomUUID(),
        clientIdentityId: session.clientIdentity.id,
        capability: "InspectPdf",
        inputArtifactId: accepted.artifact.id,
        causality: { correlationId: randomUUID(), causationId: randomUUID() },
        queuedEventId: randomUUID(),
        now,
      });

      const racingClaim = await repository.claim({
        message: racing.message,
        attemptId: randomUUID(),
        leaseToken: randomUUID(),
        workerInstanceId: "acceptance-racing-worker",
        ...manualWorkerCapabilities("acceptance-racing-worker", now),
        now,
        leasedUntil: new Date(now.getTime() + 60_000),
        argv: ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"],
      });
      assert(racingClaim);
      await repository.beginValidation({ claim: racingClaim, startedAt: now });
      const cancel = () => repository.requestCancellation({
        operationRunId: racing.view.id,
        clientIdentityId: session.clientIdentity.id,
        controlRequestId: randomUUID(),
        reason: "Exercise the cancellation/finalization race.",
        requestedAt: now,
      });
      const complete = () => repository.finalizeSuccess({
        claim: racingClaim,
        candidateId: randomUUID(),
        rawEvidenceId: randomUUID(),
        outputManifestId: randomUUID(),
        outputArtifactId: randomUUID(),
        contentDescriptorId: randomUUID(),
        normalizedResult: normalizedRaceResult,
        rawEvidence: { schemaVersion: "pdf-inspection-v1" },
        outputStorageKey: raceStorageKey,
        outputSha256: createHash("sha256").update(racePayload).digest("hex"),
        outputSizeBytes: racePayload.byteLength,
        warnings: [],
        completedAt: now,
      });
      let cancellation: ReturnType<typeof cancel>, completion: ReturnType<typeof complete>;
      if (schedule === "Completion") {
        completion = complete();
        cancellation = completion.then(() => cancel());
      } else if (schedule === "Cancellation") {
        cancellation = cancel();
        completion = cancellation.then(() => complete());
      } else {
        cancellation = cancel();
        completion = complete();
      }
      const raceResult = await Promise.allSettled([cancellation, completion]);
      assert.equal(raceResult.filter(({ status }) => status === "fulfilled").length, 1);
      if (raceResult[0].status === "fulfilled") {
        assert.equal(await repository.heartbeat({
          claim: racingClaim,
          observedAt: now,
          leasedUntil: new Date(now.getTime() + 60_000),
        }), "Cancel");
      }
      const raceView = await repository.getOperationRun({
        operationRunId: racing.view.id,
        clientIdentityId: session.clientIdentity.id,
      });
      assert(["Succeeded", "Cancelled"].includes(raceView?.status ?? ""));
      if (schedule !== "Concurrent") assert.equal(raceView?.status, schedule === "Completion" ? "Succeeded" : "Cancelled");
      if (raceView?.status === "Succeeded") {
        const publishedBytes: Buffer = await readFile(join(payloadRoot, raceStorageKey));
        assert.equal(publishedBytes.byteLength, racePayload.byteLength);
        assert.equal(createHash("sha256").update(publishedBytes).digest("hex"),
          createHash("sha256").update(racePayload).digest("hex"));
      } else {
        await rm(join(payloadRoot, raceStorageKey));
      }
      const racePublication = await pool.query<{ candidates: string; manifests: string; artifacts: string }>(
        `SELECT count(DISTINCT candidate.id)::text AS candidates,
                count(DISTINCT manifest.id)::text AS manifests,
                count(DISTINCT provenance.artifact_id)::text AS artifacts
           FROM execution.operation_runs operation_run
           LEFT JOIN execution.candidate_results candidate ON candidate.operation_run_id = operation_run.id
           LEFT JOIN execution.output_manifests manifest ON manifest.operation_run_id = operation_run.id
           LEFT JOIN artifacts.operation_provenance provenance ON provenance.operation_run_id = operation_run.id
          WHERE operation_run.id = $1
          GROUP BY operation_run.id`,
        [racing.view.id],
      );
      const expectedPublications = raceView?.status === "Succeeded" ? "1" : "0";
      assert.deepEqual(racePublication.rows[0], {
        candidates: expectedPublications,
        manifests: expectedPublications,
        artifacts: expectedPublications,
      });
    }
  } finally {
    await pool.end();
  }
});

test("Artifact display: authorized replay, version fencing, rollback, shared bytes, tombstones and upgrade", async (t) => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://web:8080";
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  t.after(() => pool.end());
  const session = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(session.status, 201);
  const cookie = session.headers.get("set-cookie")!.split(";", 1)[0]!;
  const journeyId = randomUUID(), pdf = buildPdf(1, journeyId);
  const a = await ingestPdf({ baseUrl, sessionCookie: cookie, journeyId, name: "display-a.pdf", pdf });
  const b = await ingestPdf({ baseUrl, sessionCookie: cookie, journeyId, name: "display-b.pdf", pdf });
  const inspected = await fetch(`${baseUrl}/api/operation-runs`, { method: "POST",
    headers: { cookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ capability: "InspectPdf", artifactId: a.artifact.id, forceExecution: true }),
  });
  assert.equal(inspected.status, 202);
  assert.equal((await waitForOperationRun({ baseUrl, sessionCookie: cookie, operationRunId: (await inspected.json()).id })).status, "Succeeded");
  await verifyArtifactDisplay({ pool, baseUrl, cookie, first: a.artifact.id, second: b.artifact.id });
  await verifyArtifactDisplayUpgrade();
  await verifyArtifactRetentionHttp({pool,baseUrl,cookie,artifactId:b.artifact.id});
});

test("Artifact retention ages, protected races and registered temporary cleanup use real PostgreSQL and filesystem", async () => {
  assert(process.env.DATABASE_URL);
  console.log("T126 retention evidence",await verifyArtifactRetention(process.env.DATABASE_URL));
});

test("Artifact storage deletion failure preserves logical blocking and reconciles on retry", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  const payloadRoot = process.env.PAYLOAD_STORAGE_ROOT;
  assert(databaseUrl && payloadRoot);
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const accepted = await ingestPdf({ baseUrl, sessionCookie, journeyId,
    name: "storage-failure.pdf", pdf: Buffer.from(`%PDF-1.7\n% ${journeyId}\n%%EOF`) });
  const deletion = await fetch(`${baseUrl}/api/artifacts/${accepted.artifact.id}/deletion-request`, {
    method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json",
      "idempotency-key": `storage-failure-delete-${journeyId}` },
    body: JSON.stringify({ reason: "Verify physical failure recovery", expectedVersion: 1 }),
  });
  assert.equal(deletion.status, 200);
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    await pool.query(`UPDATE artifacts.artifacts SET purge_eligible_at = now() - interval '1 second' WHERE id = $1`,
      [accepted.artifact.id]);
    const repository = createPostgresArtifactRepository(pool);
    const payloadStore = createFilePayloadStore(payloadRoot);
    let deleteAttempts = 0;
    const failing = createArtifactService({ repository,
      payloadStore: { ...payloadStore, async delete() { deleteAttempts++; throw new Error("storage_delete_unavailable"); } },
      clock: () => new Date(), createId: randomUUID, createToken: () => "unused" });
    await assert.rejects(failing.purgeDue(), /storage_delete_unavailable/);
    assert(deleteAttempts > 0);
    const pending = await pool.query<{ disposition: string; deleted_at: Date | null; storage_key: string }>(
      `SELECT artifact.disposition, payload.deleted_at, payload.storage_key
         FROM artifacts.artifacts artifact
         JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
         JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
        WHERE artifact.id = $1`, [accepted.artifact.id]);
    assert.equal(pending.rows[0]?.disposition, "Deleted");
    assert.equal(pending.rows[0]?.deleted_at, null);
    await access(`${payloadRoot}/${pending.rows[0]!.storage_key}`);
    assert.equal(await repository.findAvailableArtifact(accepted.artifact.id), null);
    const blocked = await fetch(`${baseUrl}/api/artifacts/${accepted.artifact.id}/download-grants`, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `storage-failure-grant-${journeyId}` },
      body: JSON.stringify({ representation: "original", maximumBytes: accepted.artifact.contentDescriptor.sizeBytes }),
    });
    assert.equal(blocked.status, 404);
    const reconciler = createArtifactService({ repository, payloadStore,
      clock: () => new Date(), createId: randomUUID, createToken: () => "unused" });
    const reconciled = await reconciler.purgeDue();
    assert(reconciled.some((artifact) => artifact.id === accepted.artifact.id));
    const purged = await pool.query<{ deleted_at: Date | null }>(
      `SELECT payload.deleted_at FROM artifacts.artifacts artifact
         JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
         JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
        WHERE artifact.id = $1`, [accepted.artifact.id]);
    assert(purged.rows[0]?.deleted_at instanceof Date);
    await assert.rejects(access(`${payloadRoot}/${pending.rows[0]!.storage_key}`), { code: "ENOENT" });
  } finally { await pool.end(); }
});

test("Artifact deletion blocks use, supports recovery, and safely purges shared payload bytes", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  const payloadRoot = process.env.PAYLOAD_STORAGE_ROOT;
  assert(databaseUrl, "DATABASE_URL is required for operational deletion verification");
  assert(payloadRoot, "PAYLOAD_STORAGE_ROOT is required for operational deletion verification");

  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const session = await sessionResponse.json();
  const pdf = Buffer.from(`%PDF-1.7\n% ${journeyId}\n1 0 obj\n<<>>\nendobj\n%%EOF`, "utf8");
  const first = await ingestPdf({ baseUrl, sessionCookie, journeyId, name: "shared-a.pdf", pdf });
  const second = await ingestPdf({ baseUrl, sessionCookie, journeyId, name: "shared-b.pdf", pdf });
  assert.notEqual(first.artifact.id, second.artifact.id);
  const issuedGrantResponse = await fetch(`${baseUrl}/api/artifacts/${first.artifact.id}/download-grants`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-issued-grant-${journeyId}`,
    },
    body: JSON.stringify({ representation: "original", maximumBytes: pdf.byteLength }),
  });
  assert.equal(issuedGrantResponse.status, 201);
  const issuedGrant = await issuedGrantResponse.json();

  const requestDeletion = async (artifactId: string, suffix: string, expectedVersion: number) => fetch(
    `${baseUrl}/api/artifacts/${artifactId}/deletion-request`,
    {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-delete-${journeyId}-${suffix}`,
      },
      body: JSON.stringify({ reason: "Owner cleanup acceptance check", expectedVersion }),
    },
  );
  const purgeNow = async (artifactId: string, suffix: string, expectedVersion: number) => fetch(
    `${baseUrl}/api/artifacts/${artifactId}/purge`,
    {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-purge-${journeyId}-${suffix}`,
      },
      body: JSON.stringify({ reason: "Purge shared reference now", expectedVersion }),
    },
  );
  const firstDeletion = await requestDeletion(first.artifact.id, "first", 1);
  assert.equal(firstDeletion.status, 200);
  const firstDeletionBody = await firstDeletion.json();
  assert.equal(firstDeletionBody.id, first.artifact.id);
  assert.equal(firstDeletionBody.disposition, "Deletion Requested");
  assert.equal(firstDeletionBody.resourceVersion, 2);
  assert.deepEqual(firstDeletionBody.allowedActions, ["RestoreArtifact", "PinArtifact", "UnpinArtifact"]);
  assert.equal(firstDeletionBody.commandReceipt.status, "Accepted");
  assert.match(firstDeletionBody.deletionRequestedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(
    Date.parse(firstDeletionBody.purgeEligibleAt) - Date.parse(firstDeletionBody.deletionRequestedAt),
    7 * 24 * 60 * 60 * 1_000,
  );
  const requestedView = await fetch(`${baseUrl}/api/ingestion-requests/${first.id}`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(requestedView.status, 200);
  assert.equal((await requestedView.json()).artifact.disposition, "Deletion Requested");

  const artifactViewResponse = await fetch(baseUrl + "/api/artifacts/" + first.artifact.id, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(artifactViewResponse.status, 200);
  const artifactView = await artifactViewResponse.json();
  assert.equal(artifactView.schemaVersion, "artifact-v1");
  assert.equal(artifactView.resourceVersion, 2);
  assert.deepEqual(artifactView.allowedActions, ["RestoreArtifact", "PinArtifact", "UnpinArtifact"]);

  const blockedIssuedGrant = await fetch(`${baseUrl}/api/downloads/${issuedGrant.id}`, {
    headers: { cookie: sessionCookie, "x-download-token": issuedGrant.token },
  });
  assert.equal(blockedIssuedGrant.status, 401);
  assert.equal((await blockedIssuedGrant.json()).error.code, "invalid_download_grant");

  const blockedGrant = await fetch(`${baseUrl}/api/artifacts/${first.artifact.id}/download-grants`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-blocked-grant-${journeyId}`,
    },
    body: JSON.stringify({ representation: "original", maximumBytes: pdf.byteLength }),
  });
  assert.equal(blockedGrant.status, 404);
  const blockedGrantBody = await blockedGrant.json();
  assert.equal(blockedGrantBody.error.code, "artifact_not_available");
  assert.equal(blockedGrantBody.commandReceipt.status, "Rejected");

  const staleRestore = await fetch(baseUrl + "/api/artifacts/" + first.artifact.id + "/restore", {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": "acceptance-stale-restore-" + journeyId,
    },
    body: JSON.stringify({ reason: "Stale view", expectedVersion: 1 }),
  });
  assert.equal(staleRestore.status, 409);
  const staleRestoreBody = await staleRestore.json();
  assert.equal(staleRestoreBody.error.code, "version_conflict");
  assert.equal(staleRestoreBody.commandReceipt.status, "Rejected");
  assert.equal(staleRestoreBody.error.current.resourceVersion, 2);
  assert.deepEqual(staleRestoreBody.error.current.allowedActions, ["RestoreArtifact", "PinArtifact", "UnpinArtifact"]);

  const restoreResponse = await fetch(`${baseUrl}/api/artifacts/${first.artifact.id}/restore`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-restore-${journeyId}`,
    },
    body: JSON.stringify({ reason: "Deletion requested in error", expectedVersion: 2 }),
  });
  assert.equal(restoreResponse.status, 200);
  const restored = await restoreResponse.json();
  assert.equal(restored.id, first.artifact.id);
  assert.equal(restored.disposition, "Available");
  assert.equal(restored.resourceVersion, 3);
  assert.equal(restored.commandReceipt.status, "Accepted");

  const replayedDeletion = await requestDeletion(first.artifact.id, "first", 1);
  assert.equal(replayedDeletion.status, 200);
  assert.deepEqual(await replayedDeletion.json(), firstDeletionBody);
  const replaySafetyGrant = await fetch(`${baseUrl}/api/artifacts/${first.artifact.id}/download-grants`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-replay-safety-grant-${journeyId}`,
    },
    body: JSON.stringify({ representation: "original", maximumBytes: pdf.byteLength }),
  });
  assert.equal(replaySafetyGrant.status, 201);

  assert.equal((await requestDeletion(first.artifact.id, "second", 3)).status, 200);
  const deniedPurge = await purgeNow(first.artifact.id, "first", 4);
  assert.equal(deniedPurge.status, 403);
  assert.equal((await deniedPurge.json()).error.code, "action_not_authorized");

  const authorizationPool = new Pool({ connectionString: databaseUrl });
  try {
    await Promise.all([
      authorizationPool.query(
        `UPDATE security.client_identities
            SET channel_actions = ARRAY(SELECT DISTINCT action FROM unnest(channel_actions || ARRAY['PurgeArtifactNow']) action)
          WHERE id = $1`,
        [session.clientIdentity.id],
      ),
      authorizationPool.query(
        `UPDATE security.authorization_grants
            SET granted_actions = ARRAY(SELECT DISTINCT action FROM unnest(granted_actions || ARRAY['PurgeArtifactNow']) action)
          WHERE client_identity_id = $1 AND revoked_at IS NULL`,
        [session.clientIdentity.id],
      ),
      authorizationPool.query(
        `UPDATE security.authorization_policies
            SET allowed_actions = ARRAY(SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY['PurgeArtifactNow']) action)
          WHERE client_identity_id = $1 AND revoked_at IS NULL`,
        [session.clientIdentity.id],
      ),
    ]);
  } finally {
    await authorizationPool.end();
  }

  const purgeFirst = await purgeNow(first.artifact.id, "first", 4);
  assert.equal(purgeFirst.status, 200);
  const purgeFirstBody = await purgeFirst.json();
  assert.equal(purgeFirstBody.id, first.artifact.id);
  assert.equal(purgeFirstBody.disposition, "Deleted");
  assert.equal(purgeFirstBody.payloadPurged, false);
  assert.match(purgeFirstBody.deletionRequestedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(purgeFirstBody.purgeEligibleAt, /^\d{4}-\d{2}-\d{2}T/);

  const sharedGrant = await fetch(`${baseUrl}/api/artifacts/${second.artifact.id}/download-grants`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-shared-grant-${journeyId}`,
    },
    body: JSON.stringify({ representation: "original", maximumBytes: pdf.byteLength }),
  });
  assert.equal(sharedGrant.status, 201);
  const sharedGrantBody = await sharedGrant.json();
  const sharedDownload = await fetch(`${baseUrl}/api/downloads/${sharedGrantBody.id}`, {
    headers: { cookie: sessionCookie, "x-download-token": sharedGrantBody.token },
  });
  assert.equal(sharedDownload.status, 200);
  assert.deepEqual(Buffer.from(await sharedDownload.arrayBuffer()), pdf);

  assert.equal((await requestDeletion(second.artifact.id, "third", 1)).status, 200);
  const purgeSecond = await purgeNow(second.artifact.id, "second", 2);
  assert.equal(purgeSecond.status, 200);
  const purgeSecondBody = await purgeSecond.json();
  assert.equal(purgeSecondBody.id, second.artifact.id);
  assert.equal(purgeSecondBody.disposition, "Deleted");
  assert.equal(purgeSecondBody.payloadPurged, true);

  const missingPdf = Buffer.from(`%PDF-1.7\n% missing ${journeyId}\n%%EOF`, "utf8");
  const missing = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "missing-copy.pdf",
    pdf: missingPdf,
  });
  const missingPool = new Pool({ connectionString: databaseUrl });
  try {
    const payload = await missingPool.query<{ storage_key: string }>(
      `SELECT payload.storage_key
         FROM artifacts.artifacts artifact
         JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
         JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
        WHERE artifact.id = $1`,
      [missing.artifact.id],
    );
    await rm(`${payloadRoot}/${payload.rows[0]!.storage_key}`);
    await assert.rejects(access(`${payloadRoot}/${payload.rows[0]!.storage_key}`), { code: "ENOENT" });
    assert.equal((await requestDeletion(missing.artifact.id, "missing", 1)).status, 200);
    const missingPurge = await purgeNow(missing.artifact.id, "missing", 2);
    assert.equal(missingPurge.status, 200);
    assert.equal((await missingPurge.json()).disposition, "Deleted");
    const missingState = await missingPool.query<{ disposition: string; stages: string[] }>(
      `SELECT artifact.disposition, array_agg(event.stage ORDER BY event.created_at) AS stages
         FROM artifacts.artifacts artifact
         JOIN artifacts.deletion_events event ON event.artifact_id = artifact.id
        WHERE artifact.id = $1
        GROUP BY artifact.disposition`,
      [missing.artifact.id],
    );
    assert.equal(missingState.rows[0]?.disposition, "Deleted");
    assert.deepEqual(missingState.rows[0]?.stages, ["Requested", "Purged"]);
  } finally {
    await missingPool.end();
  }

  const expiredPdf = Buffer.from(`%PDF-1.7\n% expired ${journeyId}\n%%EOF`, "utf8");
  const expired = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "expired-grace.pdf",
    pdf: expiredPdf,
  });
  assert.equal((await requestDeletion(expired.artifact.id, "expired", 1)).status, 200);

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const state = await pool.query<{
      disposition: string;
      storage_key: string;
      payload_deleted_at: Date | null;
      stages: string[];
    }>(
      `SELECT artifact.disposition, payload.storage_key, payload.deleted_at AS payload_deleted_at,
              array_agg(event.stage ORDER BY event.created_at) AS stages
         FROM artifacts.artifacts artifact
         JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
         JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
         JOIN artifacts.deletion_events event ON event.artifact_id = artifact.id
        WHERE artifact.id = $1
        GROUP BY artifact.disposition, payload.storage_key, payload.deleted_at`,
      [second.artifact.id],
    );
    assert.equal(state.rows[0]?.disposition, "Deleted");
    assert(state.rows[0]?.payload_deleted_at instanceof Date);
    assert.deepEqual(state.rows[0]?.stages, ["Requested", "Purged"]);
    await assert.rejects(access(`${payloadRoot}/${state.rows[0]!.storage_key}`), { code: "ENOENT" });

    await pool.query(
      `UPDATE artifacts.artifacts SET purge_eligible_at = now() - interval '1 second' WHERE id = $1`,
      [expired.artifact.id],
    );
    const expiredRestore = await fetch(`${baseUrl}/api/artifacts/${expired.artifact.id}/restore`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-expired-restore-${journeyId}`,
      },
      body: JSON.stringify({ reason: "Too late to restore", expectedVersion: 2 }),
    });
    assert.equal(expiredRestore.status, 409);
    assert.equal((await expiredRestore.json()).error.code, "restore_window_expired");

    const payloadStore = createFilePayloadStore(payloadRoot);
    const reconciler = createArtifactService({
      repository: createPostgresArtifactRepository(pool),
      payloadStore,
      clock: () => new Date(),
      createId: randomUUID,
      createToken: () => "unused",
    });
    const reconciled = await reconciler.purgeDue();
    assert.equal(reconciled.some((artifact) => artifact.id === expired.artifact.id), true);
    const expiredState = await pool.query<{ storage_key: string; deleted_at: Date | null }>(
      `SELECT payload.storage_key, payload.deleted_at
         FROM artifacts.artifacts artifact
         JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
         JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
        WHERE artifact.id = $1 AND artifact.disposition = 'Deleted'`,
      [expired.artifact.id],
    );
    assert(expiredState.rows[0]?.deleted_at instanceof Date);
    await assert.rejects(access(`${payloadRoot}/${expiredState.rows[0]!.storage_key}`), { code: "ENOENT" });
  } finally {
    await Promise.all([
      pool.query(
        `UPDATE security.client_identities SET channel_actions = array_remove(channel_actions, 'PurgeArtifactNow') WHERE id = $1`,
        [session.clientIdentity.id],
      ),
      pool.query(
        `UPDATE security.authorization_grants SET granted_actions = array_remove(granted_actions, 'PurgeArtifactNow') WHERE client_identity_id = $1 AND revoked_at IS NULL`,
        [session.clientIdentity.id],
      ),
      pool.query(
        `UPDATE security.authorization_policies SET allowed_actions = array_remove(allowed_actions, 'PurgeArtifactNow') WHERE client_identity_id = $1 AND revoked_at IS NULL`,
        [session.clientIdentity.id],
      ),
    ]);
    await pool.end();
  }
});

test("PDF recovery rejects repaired active pages without adopting output and preserves quarantine", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  const payloadRoot = process.env.PAYLOAD_STORAGE_ROOT;
  assert(databaseUrl && payloadRoot);
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const original = await buildCorruptPdf("unsafe");
  const uploaded = await uploadCorruptedPdf({ baseUrl, sessionCookie, journeyId,
    name: "unsafe-repaired-pages.pdf", pdf: original });
  const response = await fetch(`${baseUrl}/api/ingestion-requests/${uploaded.ingestionId}/recovery-attempts`, {
    method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json",
      "idempotency-key": `reinspection-failure-${journeyId}` },
    body: JSON.stringify({ tool: "pikepdf", budget: { maxPages: 10 } }),
  });
  assert.equal(response.status, 200);
  const attempt = await response.json();
  assert.equal(attempt.outcome, "RecoveryFailed");
  assert.equal(attempt.redactedEvidence.error, "no_pages_could_be_recovered");
  assert.equal("recoveredArtifactId" in attempt, false);
  assert.equal("recoveredBundleId" in attempt, false);
  assert.equal("partialRecoveryReportId" in attempt, false);
  assert.deepEqual(await readFile(`${payloadRoot}/quarantine/${uploaded.ingestionId}`), original);
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const state = await pool.query<{ status: string; artifact_id: string | null }>(
      `SELECT status, artifact_id FROM ingestion.requests WHERE id = $1`, [uploaded.ingestionId]);
    assert.equal(state.rows[0]?.status, "Quarantined");
    assert.equal(state.rows[0]?.artifact_id, null);
    const adopted = await pool.query(`SELECT artifact_id FROM artifacts.ingestion_provenance WHERE ingestion_request_id = $1`,
      [uploaded.ingestionId]);
    assert.equal(adopted.rowCount, 0);
  } finally { await pool.end(); }
});

test("PDF recovery repairs corrupted PDF, recovers partial pages, and enforces downstream gating", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  const payloadRoot = process.env.PAYLOAD_STORAGE_ROOT;
  assert(databaseUrl && payloadRoot);
  const journeyId = randomUUID();

  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  // 1. Repairable PDF: FullRecovery
  const repairablePdf = await buildCorruptPdf("repairable");
  const repairable = await uploadCorruptedPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "repairable.pdf",
    pdf: repairablePdf,
  });
  assert.equal(repairable.uploadBody.status, "Uploaded");
  assert.equal(repairable.uploadBody.allowedActions.includes("AttemptPdfRecovery"), true);

  const repairAttemptResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${repairable.ingestionId}/recovery-attempts`,
    {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-recovery-repairable-${journeyId}`,
      },
      body: JSON.stringify({
        tool: "qpdf",
        budget: { timeoutMilliseconds: 60_000, maxMemoryBytes: 1_073_741_824, maxPages: 10 },
      }),
    },
  );
  assert.equal(repairAttemptResponse.status, 200);
  const repairAttempt = await repairAttemptResponse.json();
  assert.equal(repairAttempt.schemaVersion, "recovery-attempt-v1");
  assert.equal(repairAttempt.outcome, "FullRecovery");
  assert.equal(repairAttempt.tool, "qpdf");
  assert(repairAttempt.recoveredArtifactId);
  assert.equal(repairAttempt.commandReceipt.status, "Accepted");

  // Idempotent retry returns 200 with identical record
  const retryRepairResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${repairable.ingestionId}/recovery-attempts`,
    {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-recovery-repairable-${journeyId}`,
      },
      body: JSON.stringify({
        tool: "qpdf",
        budget: { timeoutMilliseconds: 60_000, maxMemoryBytes: 1_073_741_824, maxPages: 10 },
      }),
    },
  );
  assert.equal(retryRepairResponse.status, 200);
  assert.deepEqual(await retryRepairResponse.json(), repairAttempt);

  // GET recovery attempts list & single attempt
  const getAttemptsResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${repairable.ingestionId}/recovery-attempts`,
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(getAttemptsResponse.status, 200);
  const { attempts: attemptsList } = await getAttemptsResponse.json();
  assert.equal(attemptsList.length, 1);
  assert.equal(attemptsList[0].id, repairAttempt.id);

  const getSingleAttemptResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${repairable.ingestionId}/recovery-attempts/${repairAttempt.id}`,
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(getSingleAttemptResponse.status, 200);
  const { commandReceipt: _receipt, ...expectedAttempt } = repairAttempt;
  assert.deepEqual(await getSingleAttemptResponse.json(), expectedAttempt);

  // Ingestion request state is Accepted with recovered artifact
  const acceptedRequestResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${repairable.ingestionId}`,
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(acceptedRequestResponse.status, 200);
  const acceptedRequest = await acceptedRequestResponse.json();
  assert.equal(acceptedRequest.status, "Accepted");
  assert.equal(acceptedRequest.artifactId, repairAttempt.recoveredArtifactId);

  // Check PostgreSQL & payload storage invariance
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const dbAttempt = await pool.query<{ outcome: string; recovered_artifact_id: string }>(
      `SELECT outcome, recovered_artifact_id FROM ingestion.recovery_attempts WHERE id = $1`,
      [repairAttempt.id],
    );
    assert.equal(dbAttempt.rows[0]?.outcome, "FullRecovery");
    assert.equal(dbAttempt.rows[0]?.recovered_artifact_id, repairAttempt.recoveredArtifactId);

    // Original quarantined payload is preserved
    await access(`${payloadRoot}/quarantine/${repairable.ingestionId}`);
  } finally {
    await pool.end();
  }

  // 2. Partial Recovery: PartialRecovery with Recovered Page Bundle & Downstream Gating
  const partialPdf = await buildCorruptPdf("partial");
  const partial = await uploadCorruptedPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "partial.pdf",
    pdf: partialPdf,
  });

  const partialAttemptResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${partial.ingestionId}/recovery-attempts`,
    {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-recovery-partial-${journeyId}`,
      },
      body: JSON.stringify({ tool: "pikepdf" }),
    },
  );
  assert.equal(partialAttemptResponse.status, 200);
  const partialAttempt = await partialAttemptResponse.json();
  assert.equal(partialAttempt.schemaVersion, "recovery-attempt-v1");
  assert.equal(partialAttempt.outcome, "PartialRecovery");
  assert(partialAttempt.recoveredBundleId);
  assert(partialAttempt.partialRecoveryReportId);

  const reportResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${partial.ingestionId}/partial-recovery-report`,
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(reportResponse.status, 200);
  const report = await reportResponse.json();
  assert.equal(report.schemaVersion, "partial-recovery-report-v1");
  assert.equal(report.recoveryAttemptId, partialAttempt.id);
  assert.equal(report.recoveredPages.length, 1);
  assert.equal(report.recoveredPages[0].pageIndex, 1);
  assert.equal(report.missingPages.length, 1);
  assert.equal(report.missingPages[0].pageIndex, 2);

  const pool2 = new Pool({ connectionString: databaseUrl });
  try {
    const dbBundle = await pool2.query<{ bundle_artifact_id: string; position: number }>(
      `SELECT bundle_artifact_id, position FROM artifacts.artifact_bundles WHERE bundle_artifact_id = $1 ORDER BY position`,
      [partialAttempt.recoveredBundleId],
    );
    assert.equal(dbBundle.rows.length, 1);
    assert.equal(dbBundle.rows[0]?.bundle_artifact_id, partialAttempt.recoveredBundleId);

    // Request is Quarantined
    const reqRow = await pool2.query<{ status: string }>(
      `SELECT status FROM ingestion.requests WHERE id = $1`,
      [partial.ingestionId],
    );
    assert.equal(reqRow.rows[0]?.status, "Quarantined");

    // Original quarantined payload is preserved
    await access(`${payloadRoot}/quarantine/${partial.ingestionId}`);
  } finally {
    await pool2.end();
  }

  // Downstream Gating: Attempt to start an operation on bundle without acceptPartial: true fails
  const rejectGateResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-gate-reject-${journeyId}`,
    },
    body: JSON.stringify({
      capability: "ExtractDigitalPdf",
      artifactId: partialAttempt.recoveredBundleId,
    }),
  });
  assert.equal(rejectGateResponse.status, 400);
  const rejectGateBody = await rejectGateResponse.json();
  assert.equal(rejectGateBody.error.code, "partial_output_not_accepted");

  // Downstream Gating: Passing acceptPartial: true admits the operation run
  const admitGateResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-gate-admit-${journeyId}`,
    },
    body: JSON.stringify({
      capability: "ExtractDigitalPdf",
      artifactId: partialAttempt.recoveredBundleId,
      acceptPartial: true,
    }),
  });
  assert.equal(admitGateResponse.status, 202);
  const admittedPartialRun = await admitGateResponse.json();
  const completedPartialRun = await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: admittedPartialRun.id,
  });
  assert.equal(completedPartialRun.status, "Succeeded");

  const unavailableMemberPool = new Pool({ connectionString: databaseUrl });
  try {
    await unavailableMemberPool.query(
      `UPDATE artifacts.artifacts SET disposition = 'Deleted'
        WHERE id = (SELECT member_artifact_id FROM artifacts.artifact_bundles
          WHERE bundle_artifact_id = $1 ORDER BY position LIMIT 1)`,
      [partialAttempt.recoveredBundleId],
    );
  } finally {
    await unavailableMemberPool.end();
  }
  const unavailableBundleResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-gate-missing-member-${journeyId}`,
    },
    body: JSON.stringify({
      capability: "ExtractDigitalPdf",
      artifactId: partialAttempt.recoveredBundleId,
      acceptPartial: true,
    }),
  });
  assert.equal(unavailableBundleResponse.status, 404);
  const unavailableBundleError = await unavailableBundleResponse.json();
  assert.equal(unavailableBundleError.error.code, "artifact_not_available");

  // qpdf repair uses the same deterministic page-isolation contract for unsafe pages.
  const qpdfPartialPdf = await buildCorruptPdf("partial");
  const qpdfPartial = await uploadCorruptedPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "qpdf-partial.pdf",
    pdf: qpdfPartialPdf,
  });
  const qpdfPartialResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${qpdfPartial.ingestionId}/recovery-attempts`,
    {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-recovery-qpdf-partial-${journeyId}`,
      },
      body: JSON.stringify({ tool: "qpdf" }),
    },
  );
  assert.equal(qpdfPartialResponse.status, 200);
  const qpdfPartialAttempt = await qpdfPartialResponse.json();
  assert.equal(qpdfPartialAttempt.tool, "qpdf");
  assert.equal(qpdfPartialAttempt.outcome, "PartialRecovery");
  assert.equal(qpdfPartialAttempt.redactedEvidence.pageIsolationTool.name, "pikepdf");
  const qpdfPartialReportResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${qpdfPartial.ingestionId}/partial-recovery-report`,
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(qpdfPartialReportResponse.status, 200);
  const qpdfPartialReport = await qpdfPartialReportResponse.json();
  assert.deepEqual(
    qpdfPartialReport.missingPages.map((page: { pageIndex: number }) => page.pageIndex),
    [2],
  );

  // 3. Unrecoverable PDF: RecoveryFailed
  const failedPdf = await buildCorruptPdf("failed");
  const failed = await uploadCorruptedPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "failed.pdf",
    pdf: failedPdf,
  });

  const failedAttemptResponse = await fetch(
    `${baseUrl}/api/ingestion-requests/${failed.ingestionId}/recovery-attempts`,
    {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-recovery-failed-${journeyId}`,
      },
      body: JSON.stringify({ tool: "pikepdf" }),
    },
  );
  assert.equal(failedAttemptResponse.status, 200);
  const failedAttempt = await failedAttemptResponse.json();
  assert.equal(failedAttempt.outcome, "RecoveryFailed");
  assert.equal("recoveredArtifactId" in failedAttempt, false);
  assert.equal("recoveredBundleId" in failedAttempt, false);

  const pool3 = new Pool({ connectionString: databaseUrl });
  try {
    const dbAttempt = await pool3.query<{ outcome: string }>(
      `SELECT outcome FROM ingestion.recovery_attempts WHERE id = $1`,
      [failedAttempt.id],
    );
    assert.equal(dbAttempt.rows[0]?.outcome, "RecoveryFailed");
    await access(`${payloadRoot}/quarantine/${failed.ingestionId}`);
  } finally {
    await pool3.end();
  }
});

async function waitForWorkflowRun(input: {
  baseUrl: string;
  sessionCookie: string;
  workflowRunId: string;
  timeoutMilliseconds?: number;
  targetStatuses?: string[];
}) {
  const targetStatuses = input.targetStatuses ?? ["Succeeded", "Failed", "Cancelled"];
  const deadline = Date.now() + (input.timeoutMilliseconds ?? 90_000);
  while (Date.now() < deadline) {
    const response = await fetch(`${input.baseUrl}/api/workflow-runs/${input.workflowRunId}`, {
      headers: { cookie: input.sessionCookie },
    });
    assert.equal(response.status, 200, await response.clone().text());
    const run = await response.json();
    if (targetStatuses.includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.fail(`Workflow Run ${input.workflowRunId} did not finish`);
}

async function waitForWorkflowStep(input: {
  baseUrl: string;
  sessionCookie: string;
  workflowRunId: string;
  stepId: string;
  targetStatuses: string[];
  timeoutMilliseconds?: number;
}) {
  const deadline = Date.now() + (input.timeoutMilliseconds ?? 120_000);
  let last: any;
  while (Date.now() < deadline) {
    const response = await fetch(`${input.baseUrl}/api/workflow-runs/${input.workflowRunId}`, {
      headers: { cookie: input.sessionCookie },
    });
    assert.equal(response.status, 200, await response.clone().text());
    const run = await response.json();
    const step = run.stepInstances.find((instance: any) => instance.stepId === input.stepId);
    if (step && input.targetStatuses.includes(step.status)) return { run, step };
    if (["Succeeded", "Failed", "Cancelled"].includes(run.status)) {
      assert.fail(`Workflow Run ${input.workflowRunId} finished while step '${input.stepId}' was '${step?.status}'`);
    }
    last = step;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.fail(
    `Step ${input.stepId} never reached ${input.targetStatuses.join("/")}; last status was '${last?.status}'`,
  );
}


test("module delivery survives lost notifications, duplicate consume and consumer SIGKILL before and after durable effects", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const response = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(response.status, 201);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  assert(cookie);
  const accepted = await ingestPdf({ baseUrl, sessionCookie: cookie, journeyId: randomUUID(), name: "delivery.pdf", pdf: await buildDocumentPdf() });
  const { verifyModuleDelivery } = await import("./module-delivery.js");
  await verifyModuleDelivery({ baseUrl, cookie, artifactId: accepted.artifact.id });
});

test("Owner executes a durable linear typed workflow pipeline from PDF to Markdown", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/personal_platform";
  const journeyId = randomUUID();
  const faultPool = new Pool({ connectionString: databaseUrl });

  // 1. Open Owner session
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, {
    method: "POST",
    headers: { "idempotency-key": `acceptance-wf-session-${journeyId}` },
  });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  // 2. Ingest digital PDF
  const pdfBytes = await buildDocumentPdf();
  const pdfArtifact = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "workflow-input.pdf",
    pdf: pdfBytes,
  });
  assert.equal(pdfArtifact.artifact.disposition, "Available");

  // 3. Publish linear typed Workflow Definition (ExtractDigitalPdf -> DeriveMarkdown)
  const workflowDefPayload = {
    name: "pdf-to-markdown-linear",
    description: "Acceptance test pipeline from PDF to Document IR to Markdown",
    inputs: {
      inputPdf: { mediaType: "application/pdf" },
    },
    steps: [
      {
        id: "step-extract",
        capability: "ExtractDigitalPdf",
        inputs: {
          inputArtifact: { from: "workflow_input", name: "inputPdf" },
        },
      },
      {
        id: "step-derive",
        capability: "DeriveMarkdown",
        inputs: {
          inputArtifact: { from: "step_output", stepId: "step-extract", outputName: "documentIr" },
        },
        dependsOn: ["step-extract"],
      },
    ],
    outputs: {
      documentIr: {
        fromStepId: "step-extract",
        fromOutputName: "documentIr",
        mediaType: "application/vnd.ppp.document-ir+json",
      },
      markdown: {
        fromStepId: "step-derive",
        fromOutputName: "markdown",
        mediaType: "text/markdown; charset=utf-8",
      },
    },
  };

  const publishResponse = await fetch(`${baseUrl}/api/workflow-definitions`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-wf-publish-${journeyId}`,
    },
    body: JSON.stringify({
      displayName: "PDF to Markdown Pipeline",
      description: "Linear pipeline for acceptance testing",
      definition: workflowDefPayload,
    }),
  });
  assert.equal(publishResponse.status, 201);
  const publishedDef = await publishResponse.json();
  assert.equal(publishedDef.workflowDefinition.revision, 1);
  assert.equal(publishedDef.commandReceipt.status, "Accepted");
  const definitionId = publishedDef.workflowDefinition.id;

  // Simulate process loss after the domain transaction committed but before
  // the Command Receipt result became durable. The replay must resolve the
  // already-published revision by its durable command_id.
  const clearedPublishReceipt = await faultPool.query(
    `UPDATE control_plane.command_receipts
        SET result = NULL
      WHERE command_type = 'PublishWorkflowDefinition' AND idempotency_key = $1`,
    [`acceptance-wf-publish-${journeyId}`],
  );
  assert.equal(clearedPublishReceipt.rowCount, 1);

  const replayedPublish = await fetch(`${baseUrl}/api/workflow-definitions`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-wf-publish-${journeyId}`,
    },
    body: JSON.stringify({
      displayName: "PDF to Markdown Pipeline",
      description: "Linear pipeline for acceptance testing",
      definition: workflowDefPayload,
    }),
  });
  assert.equal(replayedPublish.status, 201);
  const replayedDefinition = await replayedPublish.json();
  assert.equal(replayedDefinition.workflowDefinition.revisionId, publishedDef.workflowDefinition.revisionId);

  // 4. Start Workflow Run
  const startRunResponse = await fetch(`${baseUrl}/api/workflow-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-wf-start-${journeyId}`,
    },
    body: JSON.stringify({
      workflowDefinitionId: definitionId,
      inputs: { inputPdf: pdfArtifact.artifact.id },
      policies: { priority: "Interactive" },
    }),
  });
  assert.equal(startRunResponse.status, 202, await startRunResponse.clone().text());
  const startedRun = await startRunResponse.json();
  assert.equal(startedRun.schemaVersion, "workflow-run-v1");
  assert.equal(startedRun.status, "Running");
  assert.equal(startedRun.workflowDefinitionId, definitionId);
  assert.equal(startedRun.workflowDefinitionRevision, 1);
  assert.equal(startedRun.inputs.inputPdf, pdfArtifact.artifact.id);
  assert.equal(startedRun.policies.priority, "Interactive");
  assert.match(startedRun.policies.authorizationSnapshot.grantId, UUID_PATTERN);
  assert.match(startedRun.policies.authorizationSnapshot.policyId, UUID_PATTERN);
  assert(startedRun.policies.authorizationSnapshot.allowedActions.includes("StartWorkflowRun"));
  assert.deepEqual(startedRun.policies.profileRevisionIds, {});
  assert.equal(startedRun.stepInstances.length, 2);
  assert.equal(startedRun.stepInstances[0].stepId, "step-extract");
  assert.equal(startedRun.stepInstances[0].boundInputs.inputArtifact, pdfArtifact.artifact.id);
  assert.equal(startedRun.stepInstances[0].generation, 1);
  assert.equal(startedRun.outputManifest, undefined);

  // Exercise the equivalent durable crash window for StartWorkflowRun.
  const clearedStartReceipt = await faultPool.query(
    `UPDATE control_plane.command_receipts
        SET result = NULL
      WHERE command_type = 'StartWorkflowRun' AND idempotency_key = $1`,
    [`acceptance-wf-start-${journeyId}`],
  );
  assert.equal(clearedStartReceipt.rowCount, 1);

  const replayedStartResponse = await fetch(`${baseUrl}/api/workflow-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-wf-start-${journeyId}`,
    },
    body: JSON.stringify({
      workflowDefinitionId: definitionId,
      inputs: { inputPdf: pdfArtifact.artifact.id },
      policies: { priority: "Interactive" },
    }),
  });
  assert.equal(replayedStartResponse.status, 202);
  const replayedStart = await replayedStartResponse.json();
  assert.equal(replayedStart.id, startedRun.id);
  await faultPool.end();

  // 5. Test repeated reconciliation & non-duplication:
  // Trigger reconciliation multiple times while the step is progressing.
  // Query PostgreSQL directly to verify that operation runs are created exactly once (no duplicates).
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const definitionRevisions = await pool.query<{ count: string; commands: string }>(
      `SELECT count(*)::text AS count, count(command_id)::text AS commands
         FROM workflows.workflow_definition_revisions
        WHERE workflow_definition_id = $1`,
      [definitionId],
    );
    assert.deepEqual(definitionRevisions.rows[0], { count: "1", commands: "1" });

    for (let i = 0; i < 3; i++) {
      await fetch(`${baseUrl}/api/workflow-runs/${startedRun.id}`, {
        headers: { cookie: sessionCookie },
      });
      await new Promise((r) => setTimeout(r, 200));
    }

    // Verify operation runs count for step 1 is strictly 1 in database
    const step1OpRuns = await pool.query<{ count: string; deterministic: boolean }>(
      `SELECT count(*)::text AS count,
              bool_and(wsg.id = wsg.operation_run_id) AS deterministic
         FROM workflows.workflow_step_generations wsg
         JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
        WHERE wsi.workflow_run_id = $1 AND wsi.step_id = 'step-extract' AND wsg.operation_run_id IS NOT NULL`,
      [startedRun.id],
    );
    assert.equal(step1OpRuns.rows[0]?.count, "1");
    assert.equal(step1OpRuns.rows[0]?.deterministic, true);

    // 6. Wait for workflow to complete
    const completedRun = await waitForWorkflowRun({
      baseUrl,
      sessionCookie,
      workflowRunId: startedRun.id,
      timeoutMilliseconds: 90_000,
    });
    assert.equal(completedRun.status, "Succeeded");
    assert.ok(completedRun.outputManifest, "Workflow output manifest must be created upon completion");

    // 7. Verify step instances and explicit artifact bindings
    const stepExtract = completedRun.stepInstances.find((s: any) => s.stepId === "step-extract");
    assert(stepExtract);
    assert.equal(stepExtract.status, "Succeeded");
    assert.equal(stepExtract.boundInputs.inputArtifact, pdfArtifact.artifact.id);
    const documentIrArtifactId = stepExtract.outputs?.documentIr;
    assert(documentIrArtifactId);

    const stepDerive = completedRun.stepInstances.find((s: any) => s.stepId === "step-derive");
    assert(stepDerive);
    assert.equal(stepDerive.status, "Succeeded");
    assert.equal(stepDerive.boundInputs.inputArtifact, documentIrArtifactId);
    const markdownArtifactId = stepDerive.outputs?.markdown;
    assert(markdownArtifactId);

    // 8. Verify workflow output manifest binds exact completed artifact IDs
    assert.equal(completedRun.outputManifest.outputs.documentIr, documentIrArtifactId);
    assert.equal(completedRun.outputManifest.outputs.markdown, markdownArtifactId);

    // 9. Download and verify the final markdown artifact
    const downloaded = await downloadArtifact({
      baseUrl,
      sessionCookie,
      artifactId: markdownArtifactId,
      key: `acceptance-wf-dl-${journeyId}`,
    });
    assert(downloaded.body.length > 0, "Markdown body should not be empty");

    // 10. Database state verification
    const dbRun = await pool.query<{ status: string; output_manifest_id: string }>(
      `SELECT status, output_manifest_id FROM workflows.workflow_runs WHERE id = $1`,
      [startedRun.id],
    );
    assert.equal(dbRun.rows[0]?.status, "Succeeded");
    assert.ok(dbRun.rows[0]?.output_manifest_id);

    // Assert total operation runs across the workflow is exactly 2 (one per step)
    const allOpRuns = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM workflows.workflow_step_generations wsg
         JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
        WHERE wsi.workflow_run_id = $1 AND wsg.operation_run_id IS NOT NULL`,
      [startedRun.id],
    );
    assert.equal(allOpRuns.rows[0]?.count, "2");

    // 11. Restore the first step from its verified Result Cache entry. The
    // restored generation must not create an Operation Run, while the stale
    // downstream step must execute again as Generation 2.
    const restoreResponse = await fetch(
      `${baseUrl}/api/workflow-runs/${startedRun.id}/steps/step-extract/restore`,
      {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/json",
          "idempotency-key": `acceptance-wf-restore-${journeyId}`,
        },
        body: JSON.stringify({ targetGeneration: 1 }),
      },
    );
    assert.equal(restoreResponse.status, 200, await restoreResponse.clone().text());

    const restoredRun = await waitForWorkflowRun({
      baseUrl,
      sessionCookie,
      workflowRunId: startedRun.id,
      timeoutMilliseconds: 90_000,
    });
    assert.equal(restoredRun.status, "Succeeded");

    const restoredGenerations = await pool.query<{
      step_id: string;
      generation: number;
      status: string;
      operation_run_id: string | null;
    }>(
      `SELECT wsi.step_id, wsg.generation, wsg.status, wsg.operation_run_id
         FROM workflows.workflow_step_generations wsg
         JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
        WHERE wsi.workflow_run_id = $1 AND wsg.generation = 2
        ORDER BY wsi.step_index`,
      [startedRun.id],
    );
    assert.deepEqual(
      restoredGenerations.rows.map((row) => ({
        stepId: row.step_id,
        generation: row.generation,
        status: row.status,
        hasOperationRun: row.operation_run_id !== null,
      })),
      [
        { stepId: "step-extract", generation: 2, status: "Succeeded", hasOperationRun: false },
        { stepId: "step-derive", generation: 2, status: "Succeeded", hasOperationRun: true },
      ],
    );
  } finally {
    await pool.end();
  }
});

test("Workflow resumes after process loss with its adopted partial result intact", async t => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const accepted = await ingestPdf({ baseUrl, sessionCookie, journeyId,
    name: "workflow-fault.pdf", pdf: await buildDocumentPdf() });
  const publishedResponse = await fetch(`${baseUrl}/api/workflow-definitions`, {
    method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ displayName: "Partial result crash acceptance", definition: {
      name: "partial-result-crash", inputs: { pdf: { mediaType: "application/pdf" } },
      steps: [{ id: "extract", capability: "ExtractDigitalPdf", checkpoint: true,
        inputs: { inputArtifact: { from: "workflow_input", name: "pdf" } } },
      { id: "derive", capability: "DeriveMarkdown", dependsOn: ["extract"],
        inputs: { inputArtifact: { from: "step_output", stepId: "extract", outputName: "documentIr" } } }],
      outputs: { markdown: { fromStepId: "derive", fromOutputName: "markdown", mediaType: "text/markdown; charset=utf-8" } },
    } }),
  });
  assert.equal(publishedResponse.status, 201);
  const published = await publishedResponse.json();
  const startedResponse = await fetch(`${baseUrl}/api/workflow-runs`, {
    method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ workflowDefinitionId: published.workflowDefinition.id,
      inputs: { pdf: accepted.artifact.id }, policies: { priority: "Interactive" } }),
  });
  assert.equal(startedResponse.status, 202);
  const started = await startedResponse.json();
  const holdResponse = await fetch(`${baseUrl}/api/workflow-runs/${started.id}/hold`, {
    method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ atStepId: "extract", reason: "Stop after adopted IR before injecting API process loss" }),
  });
  assert.equal(holdResponse.status, 200);
  const partial = await waitForWorkflowRun({ baseUrl, sessionCookie, workflowRunId: started.id,
    targetStatuses: ["Held", "Failed"], timeoutMilliseconds: 180_000 });
  assert.equal(partial.status, "Held");
  assert.equal(partial.outputManifest, undefined);
  const extracted = partial.stepInstances.find((step: any) => step.stepId === "extract");
  assert.equal(extracted.status, "Succeeded");
  const documentIrId = extracted.outputs.documentIr;
  assert(documentIrId);
  const before = await downloadArtifactBinary({ baseUrl, sessionCookie, artifactId: documentIrId, key: randomUUID() });
  const digest = createHash("sha256").update(before.buffer).digest("hex");

  const pipeline = await prepareWorkflowExperiment({ baseUrl, sessionCookie, artifactId: accepted.artifact.id });
  t.after(() => pipeline.abort());
  // The host runner kills and restarts the actual API container at this durable boundary.
  await writeFile("/readiness/fault-request.json", JSON.stringify({ schemaVersion: "acceptance-api-crash-v1" }));
  const deadline = Date.now() + 180_000;
  let acknowledgment: { status: string } | undefined;
  while (!acknowledgment && Date.now() < deadline) {
    try { acknowledgment = JSON.parse(await readFile("/readiness/fault-completed.json", "utf8")); } catch { /* wait for host */ }
    if (!acknowledgment) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(acknowledgment?.status, "Passed", "the actual API container must be killed and restarted by the host runner");
  const pipelineEvidence = await pipeline.complete();
  const recoveredResponse = await fetch(`${baseUrl}/api/workflow-runs/${started.id}`, { headers: { cookie: sessionCookie } });
  assert.equal(recoveredResponse.status, 200);
  const recovered = await recoveredResponse.json();
  assert.equal(recovered.status, "Held");
  assert.equal(recovered.id, started.id);
  const recoveredExtract = recovered.stepInstances.find((step: any) => step.stepId === "extract");
  assert.equal(recoveredExtract.outputs.documentIr, documentIrId);
  assert.equal(recoveredExtract.generation, extracted.generation);
  const resumeResponse = await fetch(`${baseUrl}/api/workflow-runs/${started.id}/resume`, {
    method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: "{}",
  });
  assert.equal(resumeResponse.status, 200);
  const completed = await waitForWorkflowRun({ baseUrl, sessionCookie, workflowRunId: started.id, timeoutMilliseconds: 180_000 });
  assert.equal(completed.status, "Succeeded");
  const completedExtract = completed.stepInstances.find((step: any) => step.stepId === "extract");
  assert.equal(completedExtract.outputs.documentIr, documentIrId);
  assert.equal(completedExtract.generation, extracted.generation);
  assert.equal(completedExtract.operationRunId, extracted.operationRunId);
  const after = await downloadArtifactBinary({ baseUrl, sessionCookie, artifactId: documentIrId, key: randomUUID() });
  assert.equal(createHash("sha256").update(after.buffer).digest("hex"), digest);
  const markdown = await downloadArtifact({ baseUrl, sessionCookie,
    artifactId: completed.outputManifest.outputs.markdown, key: randomUUID() });
  assert(markdown.body.length > 0);
  readinessEvidence(t, { id: started.id, gateId: "workflow-recovery", status: "Passed",
    details: { pipelineExperiment: pipelineEvidence, workflowRunId: started.id, adoptedDocumentIrId: documentIrId, contentSha256: digest,
      generation: extracted.generation, fault: "API container SIGKILL and restart", resumedStatus: completed.status } });
});

test("Owner executes a branched workflow with fan-out, fan-in, hold/resume, and step rerun", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/personal_platform";
  const journeyId = randomUUID();
  const pool = new Pool({ connectionString: databaseUrl });

  try {
    // 1. Open Owner session
    const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, {
      method: "POST",
      headers: { "idempotency-key": `acceptance-b-session-${journeyId}` },
    });
    assert.equal(sessionResponse.status, 201);
    const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
    assert(sessionCookie);

    // 2. Ingest two digital PDF artifacts to serve as bundle members
    const pdf1Bytes = await buildDocumentPdf();
    const pdf1Artifact = await ingestPdf({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "doc-1.pdf",
      pdf: pdf1Bytes,
    });
    assert.equal(pdf1Artifact.artifact.disposition, "Available");

    const pdf2Bytes = await buildDocumentPdf();
    const pdf2Artifact = await ingestPdf({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "doc-2.pdf",
      pdf: pdf2Bytes,
    });
    assert.equal(pdf2Artifact.artifact.disposition, "Available");

    // 3. Create Artifact Bundle in PostgreSQL containing the 2 PDFs
    const bundleArtifactId = randomUUID();
    const bundleDescriptorId = randomUUID();
    const bundleManifest = JSON.stringify({
      schemaVersion: "artifact-bundle-v1",
      bundleArtifactId,
      members: [
        { memberArtifactId: pdf1Artifact.artifact.id, position: 1, kind: "Member" },
        { memberArtifactId: pdf2Artifact.artifact.id, position: 2, kind: "Member" },
      ],
      createdAt: new Date().toISOString(),
    });
    const bundleSha256 = createHash("sha256").update(bundleManifest).digest("hex");
    const bundleSizeBytes = Buffer.byteLength(bundleManifest, "utf8");
    const bundleStorageKey = `accepted/bundles/${bundleArtifactId}.json`;
    if (process.env.PAYLOAD_STORAGE_ROOT) {
      await createFilePayloadStore(process.env.PAYLOAD_STORAGE_ROOT).write(bundleStorageKey, [Buffer.from(bundleManifest, "utf8")]);
    }

    await pool.query(
      `INSERT INTO artifacts.payload_objects (sha256, storage_key, size_bytes, created_at)
       VALUES ($1, $2, $3, now()) ON CONFLICT (sha256) DO NOTHING`,
      [bundleSha256, bundleStorageKey, bundleSizeBytes],
    );
    await pool.query(
      `INSERT INTO artifacts.content_descriptors (id, media_type, size_bytes, sha256, created_at)
       VALUES ($1, 'application/vnd.personal-platform.artifact-bundle+json', $2, $3, now())`,
      [bundleDescriptorId, bundleSizeBytes, bundleSha256],
    );
    await pool.query(
      `INSERT INTO artifacts.artifacts (id, content_descriptor_id, disposition, created_at)
       VALUES ($1, $2, 'Available', now())`,
      [bundleArtifactId, bundleDescriptorId],
    );
    await pool.query(
      `INSERT INTO artifacts.artifact_bundles (bundle_artifact_id, member_artifact_id, position, kind, metadata)
       VALUES ($1, $2, 1, 'Member', '{}'::jsonb), ($1, $3, 2, 'Member', '{}'::jsonb)`,
      [bundleArtifactId, pdf1Artifact.artifact.id, pdf2Artifact.artifact.id],
    );

    // 4. Publish branched Workflow Definition:
    // step-extract: ExtractDigitalPdf with fanOut over inputBundle, fanIn AllRequired, checkpoint: true
    const workflowDefPayload = {
      name: "branched-pdf-extract",
      description: "Acceptance test branched workflow with fan-out, fan-in, and checkpoint",
      inputs: {
        inputBundle: { mediaType: "application/vnd.personal-platform.artifact-bundle+json" },
      },
      steps: [
        {
          id: "step-extract",
          capability: "ExtractDigitalPdf",
          inputs: {
            inputArtifact: { from: "workflow_input", name: "inputBundle" },
          },
          fanOut: { overInput: "inputArtifact" },
          fanIn: { policy: "AllRequired" },
          checkpoint: true,
        },
      ],
      outputs: {
        documentIrs: {
          fromStepId: "step-extract",
          fromOutputName: "documentIr",
          mediaType: "application/vnd.personal-platform.artifact-bundle+json",
        },
      },
    };

    const publishResponse = await fetch(`${baseUrl}/api/workflow-definitions`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-b-publish-${journeyId}`,
      },
      body: JSON.stringify({
      displayName: "Branched PDF Extraction Workflow Definition",
      description: "Branched Workflow Definition for acceptance testing",
        definition: workflowDefPayload,
      }),
    });
    assert.equal(publishResponse.status, 201);
    const publishedDef = await publishResponse.json();
    const definitionId = publishedDef.workflowDefinition.id;

    // 5. Start Workflow Run
    const startRunResponse = await fetch(`${baseUrl}/api/workflow-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-b-start-${journeyId}`,
      },
      body: JSON.stringify({
        workflowDefinitionId: definitionId,
        inputs: { inputBundle: bundleArtifactId },
        policies: { priority: "Interactive" },
      }),
    });
    assert.equal(startRunResponse.status, 202);
    const startedRun = await startRunResponse.json();
    assert.equal(startedRun.status, "Running");

    // 6. Request hold at declared checkpoint step 'step-extract'
    const holdResponse = await fetch(`${baseUrl}/api/workflow-runs/${startedRun.id}/hold`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-b-hold-${journeyId}`,
      },
      body: JSON.stringify({
        atStepId: "step-extract",
        reason: "Hold at checkpoint for acceptance testing",
      }),
    });
    assert.equal(holdResponse.status, 200);

    // Await run to transition to Held at checkpoint
    const heldRun = await waitForWorkflowRun({
      baseUrl,
      sessionCookie,
      workflowRunId: startedRun.id,
      timeoutMilliseconds: 90_000,
      targetStatuses: ["Held", "Succeeded", "Failed"],
    });
    assert.equal(heldRun.status, "Held");
    assert.equal(heldRun.statusReason?.code, "held_at_checkpoint");

    // A stale reconciler cannot publish a manifest or undo an accepted hold.
    const workflowRepository = createPostgresWorkflowRepository(pool);
    assert.equal(await workflowRepository.completeWorkflowRun({
      workflowRunId: startedRun.id, manifestId: randomUUID(), outputs: {}, now: new Date(),
    }), false);
    await workflowRepository.updateWorkflowRunStatus({
      workflowRunId: startedRun.id, status: "Running", now: new Date(),
    });
    assert.equal((await workflowRepository.getWorkflowRun(startedRun.id))?.status, "Held");

    // 7. Resume workflow run from checkpoint
    const resumeResponse = await fetch(`${baseUrl}/api/workflow-runs/${startedRun.id}/resume`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-b-resume-${journeyId}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(resumeResponse.status, 200);

    // Await run to complete to Succeeded
    const completedRun = await waitForWorkflowRun({
      baseUrl,
      sessionCookie,
      workflowRunId: startedRun.id,
      timeoutMilliseconds: 90_000,
    });
    assert.equal(completedRun.status, "Succeeded");
    assert.ok(completedRun.outputManifest);

    // Verify output manifest contains the aggregated bundle
    const outputBundleId = completedRun.outputManifest.outputs.documentIrs;
    assert(outputBundleId);

    // Verify bundle members in PostgreSQL
    const outputMembers = await pool.query<{ member_artifact_id: string; position: number }>(
      `SELECT member_artifact_id, position
         FROM artifacts.artifact_bundles
        WHERE bundle_artifact_id = $1
        ORDER BY position ASC`,
      [outputBundleId],
    );
    assert.equal(outputMembers.rows.length, 2);
    assert.equal(outputMembers.rows[0]?.position, 1);
    assert.equal(outputMembers.rows[1]?.position, 2);

    assert.equal(await workflowRepository.requestHold({
      workflowRunId: startedRun.id, atStepId: "step-extract", now: new Date(),
    }), false);

    // 8. Rerun individual member step 'step-extract:1'
    const rerunResponse = await fetch(`${baseUrl}/api/workflow-runs/${startedRun.id}/steps/step-extract:1/rerun`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-b-rerun-${journeyId}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(rerunResponse.status, 200);

    // Await workflow completion after rerun
    const postRerunRun = await waitForWorkflowRun({
      baseUrl,
      sessionCookie,
      workflowRunId: startedRun.id,
      timeoutMilliseconds: 90_000,
    });
    assert.equal(postRerunRun.status, "Succeeded");

    // 9. Verify database generations:
    // Member 1 must have generation 1 and generation 2.
    // Member 2 must still only have generation 1 (independent branch preserved!).
    // Parent step-extract must have generation 2.
    const member1Gens = await pool.query<{ generation: number; status: string }>(
      `SELECT wsg.generation, wsg.status
         FROM workflows.workflow_step_generations wsg
         JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
        WHERE wsi.workflow_run_id = $1 AND wsi.step_id = 'step-extract:1'
        ORDER BY wsg.generation ASC`,
      [startedRun.id],
    );
    assert.equal(member1Gens.rows.length, 2);
    assert.equal(member1Gens.rows[0]?.generation, 1);
    assert.equal(member1Gens.rows[0]?.status, "Succeeded");
    assert.equal(member1Gens.rows[1]?.generation, 2);
    assert.equal(member1Gens.rows[1]?.status, "Succeeded");

    const member2Gens = await pool.query<{ generation: number; status: string }>(
      `SELECT wsg.generation, wsg.status
         FROM workflows.workflow_step_generations wsg
         JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
        WHERE wsi.workflow_run_id = $1 AND wsi.step_id = 'step-extract:2'
        ORDER BY wsg.generation ASC`,
      [startedRun.id],
    );
    assert.equal(member2Gens.rows.length, 1, "Sibling member 2 must remain at generation 1");
    assert.equal(member2Gens.rows[0]?.generation, 1);
    assert.equal(member2Gens.rows[0]?.status, "Succeeded");

    const parentGens = await pool.query<{ generation: number; status: string }>(
      `SELECT wsg.generation, wsg.status
         FROM workflows.workflow_step_generations wsg
         JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
        WHERE wsi.workflow_run_id = $1 AND wsi.step_id = 'step-extract'
        ORDER BY wsg.generation ASC`,
      [startedRun.id],
    );
    assert.equal(parentGens.rows.length, 2, "Parent step must advance to generation 2 upon member rerun");
    assert.equal(parentGens.rows[0]?.generation, 1);
    assert.equal(parentGens.rows[1]?.generation, 2);
    assert.equal(parentGens.rows[1]?.status, "Succeeded");
  } finally {
    await pool.end();
  }
});

function buildAcceptanceWavBuffer(durationSeconds = 0.5, sampleRate = 44100, channels = 2): Buffer {
  const numFrames = Math.floor(durationSeconds * sampleRate);
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = numFrames * blockAlign;
  const headerSize = 44;
  const buffer = Buffer.alloc(headerSize + dataSize);

  // RIFF header
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(headerSize + dataSize - 8, 4);
  buffer.write("WAVE", 8);

  // fmt chunk
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(16, 34); // 16-bit

  // data chunk
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    const sample = Math.round(10000 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    for (let c = 0; c < channels; c++) {
      buffer.writeInt16LE(sample, offset);
      offset += 2;
    }
  }

  return buffer;
}

async function ingestMediaPayload(input: {
  baseUrl: string;
  sessionCookie: string;
  journeyId: string;
  name: string;
  mediaType: string;
  payload: Buffer;
}) {
  const sha256 = createHash("sha256").update(input.payload).digest("hex");
  const ingestionResponse = await fetch(`${input.baseUrl}/api/ingestion-sessions`, {
    method: "POST",
    headers: {
      cookie: input.sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-ingestion-${input.journeyId}-${input.name}`,
    },
    body: JSON.stringify({
      originalName: input.name,
      declaredMediaType: input.mediaType,
      expectedSizeBytes: input.payload.byteLength,
      expectedSha256: sha256,
    }),
  });
  assert.equal(ingestionResponse.status, 201);
  const ingestion = await ingestionResponse.json();
  const uploadResponse = await fetch(`${input.baseUrl}/api/ingestion-requests/${ingestion.id}/content`, {
    method: "PUT",
    headers: {
      cookie: input.sessionCookie,
      "content-type": input.mediaType,
      "idempotency-key": `acceptance-upload-${input.journeyId}-${input.name}`,
    },
    body: new Uint8Array(input.payload),
  });
  assert.equal(uploadResponse.status, 200);
  const finalizedResponse = await fetch(
    `${input.baseUrl}/api/ingestion-requests/${ingestion.id}/finalize`,
    {
      method: "POST",
      headers: {
        cookie: input.sessionCookie,
        "idempotency-key": `acceptance-finalize-${input.journeyId}-${input.name}`,
      },
    },
  );
  assert.equal(finalizedResponse.status, 200);
  return finalizedResponse.json();
}

async function downloadArtifactBinary(input: {
  baseUrl: string;
  sessionCookie: string;
  artifactId: string;
  key: string;
}): Promise<{ contentType: string | null; buffer: Buffer }> {
  const grantResponse = await fetch(`${input.baseUrl}/api/artifacts/${input.artifactId}/download-grants`, {
    method: "POST",
    headers: {
      cookie: input.sessionCookie,
      "content-type": "application/json",
      "idempotency-key": input.key,
    },
    body: JSON.stringify({ representation: "original", maximumBytes: 10_000_000 }),
  });
  assert.equal(grantResponse.status, 201);
  const grant = await grantResponse.json();
  const response = await fetch(`${input.baseUrl}/api/downloads/${grant.id}`, {
    headers: { cookie: input.sessionCookie, "x-download-token": grant.token },
  });
  assert.equal(response.status, 200);
  const arrayBuffer = await response.arrayBuffer();
  return { contentType: response.headers.get("content-type"), buffer: Buffer.from(arrayBuffer) };
}

test("MediaNormalize normalizes stereo audio to standard 16kHz mono WAV, verifies cache hit, invalidates cache on missing payload, and rejects corrupted audio", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for verification");
  const pool = new Pool({ connectionString: databaseUrl });
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  try {
    // 1. Ingest valid 44.1kHz stereo audio
    const stereoWav = buildAcceptanceWavBuffer(0.5, 44100, 2);
    const ingested = await ingestMediaPayload({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "input-stereo.wav",
      mediaType: "audio/wav",
      payload: stereoWav,
    });

    // 2. Execute MediaNormalize
    const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-normalize-${journeyId}`,
      },
      body: JSON.stringify({ capability: "MediaNormalize", artifactId: ingested.artifact.id, forceExecution: true }),
    });
    assert.equal(startResponse.status, 202);
    const started = await startResponse.json();
    assert.equal(started.capability, "MediaNormalize");
    assert.deepEqual(started.resultSource, { kind: "Execution" });

    // 3. Wait for operation run completion
    const succeeded = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: started.id,
    });
    assert.equal(succeeded.status, "Succeeded");
    assert.equal(succeeded.result.schemaVersion, "media-normalize-v1");
    assert.equal(succeeded.result.sampleRate, 16000);
    assert.equal(succeeded.result.channels, 1);
    assert.equal(succeeded.result.codec, "pcm_s16le");
    assert.equal(succeeded.result.format, "wav");
    assert(succeeded.result.durationSeconds > 0);
    assert.equal(succeeded.outputManifest.outputs.audio?.length, 1);

    // 4. Download and inspect normalized WAV
    const audioArtifactId = succeeded.outputManifest.outputs.audio[0]!;
    const downloaded = await downloadArtifactBinary({
      baseUrl,
      sessionCookie,
      artifactId: audioArtifactId,
      key: `acceptance-download-audio-${journeyId}`,
    });
    assert.equal(downloaded.contentType, "audio/wav");
    assert.equal(downloaded.buffer.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(downloaded.buffer.subarray(8, 12).toString("ascii"), "WAVE");
    assert.equal(downloaded.buffer.readUInt16LE(20), 1); // PCM
    assert.equal(downloaded.buffer.readUInt16LE(22), 1); // 1 channel
    assert.equal(downloaded.buffer.readUInt32LE(24), 16000); // 16000 Hz
    assert.equal(downloaded.buffer.readUInt16LE(34), 16); // 16 bits per sample

    // Assert directly on PostgreSQL for content descriptor, payload, and provenance
    const descRows = await pool.query<{
      media_type: string;
      size_bytes: number;
      sha256: string;
    }>(
      `SELECT cd.media_type, cd.size_bytes, cd.sha256
         FROM artifacts.artifacts a
         JOIN artifacts.content_descriptors cd ON cd.id = a.content_descriptor_id
        WHERE a.id = $1`,
      [audioArtifactId],
    );
    assert.equal(descRows.rows.length, 1);
    assert.equal(descRows.rows[0]?.media_type, "audio/wav");
    assert.equal(Number(descRows.rows[0]?.size_bytes), downloaded.buffer.length);

    const provRows = await pool.query<{ input_artifact_id: string }>(
      "SELECT input_artifact_id FROM artifacts.operation_provenance WHERE operation_run_id = $1",
      [started.id],
    );
    assert.equal(provRows.rows.length, 1);
    assert.equal(provRows.rows[0]?.input_artifact_id, ingested.artifact.id);

    // 5. Verify Result Cache hit
    const cacheResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-normalize-cached-${journeyId}`,
      },
      body: JSON.stringify({
        capability: "MediaNormalize",
        artifactId: ingested.artifact.id,
      }),
    });
    assert.equal(cacheResponse.status, 202);
    const cacheStarted = await cacheResponse.json();
    const cacheCompleted = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: cacheStarted.id,
    });
    assert.equal(cacheCompleted.status, "Succeeded");
    assert.equal(cacheCompleted.resultSource?.kind, "ResultCache");
    assert.equal(cacheCompleted.resultSource?.operationRunId, started.id);

    // 6. Verify Result Cache invalidation when payload is deleted
    const deleteResponse = await fetch(`${baseUrl}/api/artifacts/${audioArtifactId}/deletion-request`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-delete-norm-${journeyId}`,
      },
      body: JSON.stringify({
        expectedVersion: 1,
        reason: "Invalidate result cache by deleting normalized payload",
      }),
    });
    assert.equal(deleteResponse.status, 200);

    const invalidatedCacheResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-normalize-after-delete-${journeyId}`,
      },
      body: JSON.stringify({
        capability: "MediaNormalize",
        artifactId: ingested.artifact.id,
      }),
    });
    assert.equal(invalidatedCacheResponse.status, 202);
    const invalidatedStarted = await invalidatedCacheResponse.json();
    assert.deepEqual(invalidatedStarted.resultSource, { kind: "Execution" });
    const invalidatedCompleted = await waitForOperationRun({
      baseUrl, sessionCookie, operationRunId: invalidatedStarted.id,
    });
    assert.equal(invalidatedCompleted.status, "Succeeded");

    // 7. Test corrupt audio rejection
    const corruptWav = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.from([32, 0, 0, 0]),
      Buffer.from("WAVE"),
      Buffer.from("invalid_truncated_pcm_header_and_random_garbage_data"),
    ]);
    const corruptIngested = await ingestMediaPayload({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "corrupt.wav",
      mediaType: "audio/wav",
      payload: corruptWav,
    });
    const corruptRunResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-normalize-corrupt-${journeyId}`,
      },
      body: JSON.stringify({ capability: "MediaNormalize", artifactId: corruptIngested.artifact.id }),
    });
    assert.equal(corruptRunResponse.status, 202);
    const corruptStarted = await corruptRunResponse.json();
    const corruptCompleted = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: corruptStarted.id,
    });
    assert.equal(corruptCompleted.status, "Failed");
    assert.equal(corruptCompleted.error?.code, "media_validation_failed");
    assert.equal(corruptCompleted.outputManifest?.outputs?.audio, undefined);
  } finally {
    await pool.end();
  }
});

test("MediaFetch supports local media, public URLs, handles auth-required and unavailable sources with secret redaction", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for verification");
  const pool = new Pool({ connectionString: databaseUrl });
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  try {
    // 1. Direct local media artifact input
    const testWav = buildAcceptanceWavBuffer(0.2, 44100, 1);
    const mediaArtifact = await ingestMediaPayload({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "direct-media.wav",
      mediaType: "audio/wav",
      payload: testWav,
    });
    const directFetchResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-fetch-direct-${journeyId}`,
      },
      body: JSON.stringify({ capability: "MediaFetch", artifactId: mediaArtifact.artifact.id }),
    });
    assert.equal(directFetchResponse.status, 202);
    const directStarted = await directFetchResponse.json();
    const directCompleted = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: directStarted.id,
    });
    assert.equal(directCompleted.status, "Succeeded");
    assert.equal(directCompleted.result.schemaVersion, "media-fetch-v1");
    assert.equal(directCompleted.outputManifest.outputs.media?.length, 1);

    const localOutputArtifactId = directCompleted.outputManifest.outputs.media[0]!;
    const descRows = await pool.query<{ media_type: string; size_bytes: number }>(
      `SELECT cd.media_type, cd.size_bytes
         FROM artifacts.artifacts a
         JOIN artifacts.content_descriptors cd ON cd.id = a.content_descriptor_id
        WHERE a.id = $1`,
      [localOutputArtifactId],
    );
    assert.equal(descRows.rows.length, 1);
    assert.equal(descRows.rows[0]?.media_type, "audio/wav");

    // 2. SSRF Blocked Address
    const ssrfSource = Buffer.from(JSON.stringify({
      url: "http://127.0.0.1:8080/internal-admin",
    }), "utf8");
    const ssrfArtifact = await ingestMediaPayload({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "ssrf-source.json",
      mediaType: "application/vnd.personal-platform.media-source-url+json",
      payload: ssrfSource,
    });
    const ssrfFetchResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-fetch-ssrf-${journeyId}`,
      },
      body: JSON.stringify({ capability: "MediaFetch", artifactId: ssrfArtifact.artifact.id }),
    });
    assert.equal(ssrfFetchResponse.status, 202);
    const ssrfStarted = await ssrfFetchResponse.json();
    const ssrfCompleted = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: ssrfStarted.id,
    });
    assert.equal(ssrfCompleted.status, "Failed");
    assert.equal(ssrfCompleted.error?.code, "fetch_address_blocked");

    // 3. DNS Failure
    const dnsSource = Buffer.from(JSON.stringify({
      url: "https://unresolvable-host-acceptance-999.invalid/media.mp4",
    }), "utf8");
    const dnsArtifact = await ingestMediaPayload({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "dns-source.json",
      mediaType: "application/vnd.personal-platform.media-source-url+json",
      payload: dnsSource,
    });
    const dnsFetchResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-fetch-dns-${journeyId}`,
      },
      body: JSON.stringify({ capability: "MediaFetch", artifactId: dnsArtifact.artifact.id }),
    });
    assert.equal(dnsFetchResponse.status, 202);
    const dnsStarted = await dnsFetchResponse.json();
    const dnsCompleted = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: dnsStarted.id,
    });
    assert.equal(dnsCompleted.status, "Failed");
    assert.equal(dnsCompleted.error?.code, "fetch_dns_failed");

    // 4. Public URL media fetching via real yt-dlp
    const publicSource = Buffer.from(JSON.stringify({
      url: "https://actions.google.com/sounds/v1/alarms/beep_short.ogg",
    }), "utf8");
    const publicArtifact = await ingestMediaPayload({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "public-beep.json",
      mediaType: "application/vnd.personal-platform.media-source-url+json",
      payload: publicSource,
    });
    const publicFetchResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-fetch-public-${journeyId}`,
      },
      body: JSON.stringify({ capability: "MediaFetch", artifactId: publicArtifact.artifact.id }),
    });
    assert.equal(publicFetchResponse.status, 202);
    const publicStarted = await publicFetchResponse.json();
    const publicCompleted = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: publicStarted.id,
      timeoutMilliseconds: 60_000,
    });
    assert.equal(publicCompleted.status, "Succeeded");
    assert.equal(publicCompleted.result.schemaVersion, "media-fetch-v1");
    assert(publicCompleted.outputManifest?.outputs?.media?.length > 0);
    const publicAttempts = await pool.query<{ sandbox_network: string; argv: string[] }>(
      `SELECT attempt.sandbox_network, attempt.argv
         FROM execution.job_attempts attempt
         JOIN execution.jobs job ON job.id = attempt.job_id
        WHERE job.operation_run_id = $1`,
      [publicStarted.id],
    );
    assert.equal(publicAttempts.rows.length, 1);
    assert.equal(publicAttempts.rows[0]?.sandbox_network, "Brokered");
    assert.deepEqual(publicAttempts.rows[0]?.argv, [
      "sandbox-exec", "fetch", "yt-dlp", "--batch-file", "-",
    ]);

    // Optional audio range produces a canonical WAV excerpt. An invalid range
    // fails without publishing an Artifact or falling back to the full media.
    const range = { startSeconds: 1, endSeconds: 2 };
    for (const [label, audioRange] of [
      ["excerpt", range],
      ["reversed", { startSeconds: 1, endSeconds: 0 }],
      ["out-of-bounds", { startSeconds: 5, endSeconds: 10 }],
    ] as const) {
      const excerptSource = await ingestMediaPayload({
        baseUrl,
        sessionCookie,
        journeyId,
        name: `${label}-bugle.json`,
        mediaType: "application/vnd.personal-platform.media-source-url+json",
        payload: Buffer.from(JSON.stringify({
          url: "https://actions.google.com/sounds/v1/alarms/bugle_tune.ogg", audioRange,
        })),
      });
      const excerptResponse: Response = await fetch(`${baseUrl}/api/operation-runs`, {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/json",
          "idempotency-key": `acceptance-fetch-${label}-${journeyId}`,
        },
        body: JSON.stringify({ capability: "MediaFetch", artifactId: excerptSource.artifact.id }),
      });
      assert.equal(excerptResponse.status, 202);
      const excerptStarted = await excerptResponse.json();
      const excerpt = await waitForOperationRun({
        baseUrl, sessionCookie, operationRunId: excerptStarted.id, timeoutMilliseconds: 60_000,
      });
      if (label === "excerpt") {
        assert.equal(excerpt.status, "Succeeded", JSON.stringify(excerpt.error));
        assert.equal(excerpt.result.mediaType, "audio/wav");
        assert.equal(excerpt.result.durationSeconds, 1);
        assert.deepEqual(excerpt.result.audioRange, range);
        assert.equal(excerpt.outputManifest.outputs.media.length, 1);
      } else {
        assert.equal(excerpt.status, "Failed");
        assert.equal(excerpt.error?.code, "media_validation_failed");
        assert(!excerpt.outputManifest);
      }
    }

    // Source captions win over audio preparation. Otherwise the fallback yields
    // canonical audio even when the caller requests the entire source.
    for (const item of [
      { name: "captions", url: "https://raw.githubusercontent.com/mdn/learning-area/21973263ba859ff3477919087b488157f9d618a6/html/multimedia-and-embedding/tasks/audio-video/subtitles_en.vtt", audioRange: { startSeconds: 5, endSeconds: 6 } },
      { name: "no-captions", url: "https://actions.google.com/sounds/v1/alarms/bugle_tune.ogg", audioRange: undefined },
    ]) {
      const source = await ingestMediaPayload({
        baseUrl, sessionCookie, journeyId,
        name: `${item.name}.json`,
        mediaType: "application/vnd.personal-platform.media-source-url+json",
        payload: Buffer.from(JSON.stringify({ url: item.url, audioRange: item.audioRange, preferTranscript: true })),
      });
      const response: Response = await fetch(`${baseUrl}/api/operation-runs`, {
        method: "POST",
        headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": `acceptance-fetch-${item.name}-${journeyId}` },
        body: JSON.stringify({ capability: "MediaFetch", artifactId: source.artifact.id }),
      });
      assert.equal(response.status, 202);
      const started = await response.json();
      const outcome = await waitForOperationRun({ baseUrl, sessionCookie, operationRunId: started.id, timeoutMilliseconds: 60_000 });
      assert.equal(outcome.status, "Succeeded", JSON.stringify(outcome.error));
      if (item.name === "captions") {
        assert.equal(outcome.result.transcriptStatus, "found");
        assert.equal(outcome.result.sourceTranscript.kind, "provided");
        assert.equal(outcome.result.mediaType, "text/plain; charset=utf-8");
        const output = await downloadArtifact({
          baseUrl, sessionCookie, artifactId: outcome.outputManifest.outputs.media[0],
          key: `acceptance-captions-download-${journeyId}`,
        });
        assert.match(output.body, /second/);
        assert.doesNotMatch(output.body, /first|third/);
      } else {
        assert.equal(outcome.result.transcriptStatus, "not_found");
        assert.equal(outcome.result.mediaType, "audio/wav");
        assert.equal(outcome.result.sourceTranscript, undefined);
        assert(outcome.result.durationSeconds > 2);
      }
    }

    // 5. Public URL unavailable (404) via real yt-dlp
    const unavailSource = Buffer.from(JSON.stringify({
      url: "https://example.com/nonexistent-acceptance-media-test-404.mp3",
    }), "utf8");
    const unavailArtifact = await ingestMediaPayload({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "unavail-source.json",
      mediaType: "application/vnd.personal-platform.media-source-url+json",
      payload: unavailSource,
    });
    const unavailFetchResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-fetch-unavail-${journeyId}`,
      },
      body: JSON.stringify({ capability: "MediaFetch", artifactId: unavailArtifact.artifact.id }),
    });
    assert.equal(unavailFetchResponse.status, 202);
    const unavailStarted = await unavailFetchResponse.json();
    const unavailCompleted = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: unavailStarted.id,
      timeoutMilliseconds: 60_000,
    });
    assert.equal(unavailCompleted.status, "Failed");
    assert.equal(unavailCompleted.error?.code, "media_unavailable");

    // 6. Public URL auth-required (401) with secret token & cookie redaction verification
    const secretToken = "SECRET_BEARER_AUTH_TOKEN_acceptance_xyz123";
    const secretCookie = "SUPER_SECRET_COOKIE_SESSION_VAL_acceptance_456";
    const secretQuery = "SECRET_QUERY_TOKEN_acceptance_789";
    const secretSource = Buffer.from(JSON.stringify({
      url: `https://httpbin.org/status/401?token=${secretQuery}`,
      headers: { Authorization: `Bearer ${secretToken}` },
      cookies: `session=${secretCookie}`,
    }), "utf8");
    const secretArtifact = await ingestMediaPayload({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "secret-source.json",
      mediaType: "application/vnd.personal-platform.media-source-url+json",
      payload: secretSource,
    });
    const secretFetchResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-fetch-secret-${journeyId}`,
      },
      body: JSON.stringify({ capability: "MediaFetch", artifactId: secretArtifact.artifact.id }),
    });
    assert.equal(secretFetchResponse.status, 202);
    const secretStarted = await secretFetchResponse.json();
    const secretCompleted = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: secretStarted.id,
      timeoutMilliseconds: 60_000,
    });
    assert.equal(secretCompleted.status, "Failed");
    assert.equal(secretCompleted.error?.code, "media_auth_required");

    // Query database for operational records and verify secret never leaked
    const opRunRows = await pool.query(
      "SELECT * FROM execution.operation_runs WHERE id = $1",
      [secretStarted.id],
    );
    const jobAttemptRows = await pool.query(
      `SELECT ja.* FROM execution.job_attempts ja
         JOIN execution.jobs j ON j.id = ja.job_id
        WHERE j.operation_run_id = $1`,
      [secretStarted.id],
    );
    const eventRows = await pool.query(
      "SELECT * FROM execution.client_events WHERE operation_run_id = $1",
      [secretStarted.id],
    );

    const allDbStrings = [
      JSON.stringify(opRunRows.rows),
      JSON.stringify(jobAttemptRows.rows),
      JSON.stringify(eventRows.rows),
    ].join(" ");

    assert.equal(
      allDbStrings.includes(secretToken),
      false,
      "Secret token must never be written to database operational records",
    );
    assert.equal(
      allDbStrings.includes(secretCookie),
      false,
      "Secret cookie must never be written to database operational records",
    );
    assert.equal(
      allDbStrings.includes(secretQuery),
      false,
      "Sensitive URL query must never be written to database operational records",
    );
  } finally {
    await pool.end();
  }
});

test("MediaNormalize cooperative cancellation aborts in-flight execution and does not publish an artifact", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for verification");
  const pool = new Pool({ connectionString: databaseUrl });
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  try {
    const longAudio = buildAcceptanceWavBuffer(300, 44100, 2);
    const ingested = await ingestMediaPayload({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "long-audio-cancel.wav",
      mediaType: "audio/wav",
      payload: longAudio,
    });

    const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-cancel-norm-${journeyId}`,
      },
      body: JSON.stringify({ capability: "MediaNormalize", artifactId: ingested.artifact.id, forceExecution: true }),
    });
    assert.equal(startResponse.status, 202);
    const started = await startResponse.json();
    assert.equal(started.resultSource.kind, "Execution", "Cancellation must observe a fresh execution");

    await waitForOperationProgress({
      baseUrl,
      sessionCookie,
      operationRunId: started.id,
      // Include bounded queue/startup time, as in the ordinary completion observer.
      timeoutMilliseconds: 60_000,
    });

    const cancelResponse = await fetch(
      `${baseUrl}/api/operation-runs/${started.id}/cancellation-requests`,
      {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/json",
          "idempotency-key": `acceptance-cancel-req-${journeyId}`,
        },
        body: JSON.stringify({ reason: "Owner cancelled normalization in flight" }),
      },
    );
    assert.equal(cancelResponse.status, 200);
    const cancellationPending = await cancelResponse.json();
    assert.ok(
      cancellationPending.status === "Running" || cancellationPending.status === "Cancelled",
      `Expected Running or Cancelled, got ${cancellationPending.status}`,
    );
    if (cancellationPending.status === "Running") {
      assert.equal(cancellationPending.statusReason.kind, "Cancellation");
    }

    const completed = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: started.id,
    });
    assert.equal(completed.status, "Cancelled");

    // Assert that no output artifact or manifest was published
    const provRows = await pool.query(
      "SELECT * FROM artifacts.operation_provenance WHERE operation_run_id = $1",
      [started.id],
    );
    assert.equal(provRows.rows.length, 0, "Cancelled normalization must not record provenance");

    const manifestRows = await pool.query(
      "SELECT * FROM execution.output_manifests WHERE operation_run_id = $1",
      [started.id],
    );
    assert.equal(manifestRows.rows.length, 0, "Cancelled normalization must not record output manifest");
  } finally {
    await pool.end();
  }
});

test("Owner executes a chained workflow pipeline from MediaFetch to MediaNormalize", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, {
    method: "POST",
    headers: { "idempotency-key": `acceptance-wf-session-${journeyId}` },
  });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  // 1. Ingest initial stereo WAV
  const inputAudio = buildAcceptanceWavBuffer(0.5, 44100, 2);
  const audioArtifact = await ingestMediaPayload({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "workflow-media.wav",
    mediaType: "audio/wav",
    payload: inputAudio,
  });

  // 2. Publish chained Workflow Definition: MediaFetch -> MediaNormalize
  const workflowDefPayload = {
    name: "media-fetch-and-normalize-pipeline",
    description: "Acceptance pipeline chaining MediaFetch into MediaNormalize",
    inputs: {
      inputMedia: { mediaType: "audio/wav" },
    },
    steps: [
      {
        id: "step-fetch",
        capability: "MediaFetch",
        inputs: {
          inputArtifact: { from: "workflow_input", name: "inputMedia" },
        },
      },
      {
        id: "step-normalize",
        capability: "MediaNormalize",
        inputs: {
          inputArtifact: { from: "step_output", stepId: "step-fetch", outputName: "media" },
        },
        dependsOn: ["step-fetch"],
      },
    ],
    outputs: {
      audio: {
        fromStepId: "step-normalize",
        fromOutputName: "audio",
        mediaType: "audio/wav",
      },
    },
  };

  const publishResponse = await fetch(`${baseUrl}/api/workflow-definitions`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-publish-wf-${journeyId}`,
    },
    body: JSON.stringify({
      displayName: "Media Fetch and Normalize Pipeline",
      description: "Acceptance pipeline chaining MediaFetch into MediaNormalize",
      definition: workflowDefPayload,
    }),
  });
  assert.equal(publishResponse.status, 201);
  const published = await publishResponse.json();
  const definitionId = published.workflowDefinition.id;

  // 3. Start Workflow Run
  const startRunResponse = await fetch(`${baseUrl}/api/workflow-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-run-wf-${journeyId}`,
    },
    body: JSON.stringify({
      workflowDefinitionId: definitionId,
      inputs: {
        inputMedia: audioArtifact.artifact.id,
      },
      policies: { priority: "Interactive" },
    }),
  });
  assert.equal(startRunResponse.status, 202);
  const startedRun = await startRunResponse.json();

  // 4. Wait for Workflow Run completion
  const completedRun = await waitForWorkflowRun({
    baseUrl,
    sessionCookie,
    workflowRunId: startedRun.id,
    timeoutMilliseconds: 120_000,
  });
  assert.equal(completedRun.status, "Succeeded");

  const normalizedOutput = completedRun.outputManifest?.outputs?.audio;
  assert(normalizedOutput, "Workflow output 'audio' must be present");

  const downloadedAudio = await downloadArtifactBinary({
    baseUrl,
    sessionCookie,
    artifactId: normalizedOutput,
    key: `acceptance-download-wf-audio-${journeyId}`,
  });
  assert.equal(downloadedAudio.contentType, "audio/wav");
  assert.equal(downloadedAudio.buffer.readUInt16LE(22), 1); // 1 channel
  assert.equal(downloadedAudio.buffer.readUInt32LE(24), 16000); // 16000 Hz
});

test("Transcribe upgrade retires legacy choices and repins saved workflows without changing history", async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const retired = await pool.query(`SELECT revision.state FROM providers.provider_revisions revision
      JOIN providers.capability_bindings binding ON binding.provider_revision_id=revision.id
      WHERE binding.adapter_id IN ('faster-whisper','faster-whisper-bounded','whisper-cpp')`);
    assert(retired.rows.length > 0);
    assert(retired.rows.every(row => row.state === "Retired"));
    const current = await pool.query(`SELECT provider_revision_id FROM providers.platform_defaults WHERE capability_id='Transcribe'`);
    assert.equal(current.rows[0].provider_revision_id, "019d0000-0000-7000-8000-000000000201");

    const workflowId = randomUUID();
    const historical = await createPostgresWorkflowRepository(pool).publishDefinition({
      id: workflowId, revisionId: randomUUID(), commandId: randomUUID(), now: new Date(), displayName: "Legacy local transcription",
      definition: { name: "legacy-local-transcription", inputs: { audio: { mediaType: "audio/wav" } }, steps: [
        { id: "profile", capability: "Transcribe", profile: "01990000-0000-7000-8000-0000000000a7",
          inputs: { inputArtifact: { from: "workflow_input", name: "audio" } } },
        { id: "override", capability: "Transcribe", runOverride: { providerRevisionId: "01990000-0000-7000-8000-0000000000b1", settings: {} },
          inputs: { inputArtifact: { from: "workflow_input", name: "audio" } } },
      ], outputs: { transcript: { fromStepId: "profile", fromOutputName: "transcript", mediaType: "text/plain; charset=utf-8" } } },
    });
    const sql = await readFile(new URL("../../src/infrastructure/migrations/0058_approved_local_transcription.sql", import.meta.url), "utf8");
    const client = await pool.connect();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await client.query("BEGIN");
        await client.query(sql.slice(sql.indexOf("CREATE TEMP TABLE"), sql.indexOf("-- The approved local model")));
        await client.query(sql.slice(sql.indexOf("-- Append inside each saved workflow identity")));
        await client.query("COMMIT");
      }
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    const revisions = await pool.query(`SELECT id,definition FROM workflows.workflow_definition_revisions
      WHERE workflow_definition_id=$1 ORDER BY revision`, [workflowId]);
    assert.equal(revisions.rows.length, 2, "repeating the workflow upgrade must not append another revision");
    assert.equal(revisions.rows[0].id, historical.revisionId);
    assert.equal(revisions.rows[0].definition.steps[0].profile, "01990000-0000-7000-8000-0000000000a7");
    assert.equal(revisions.rows[1].definition.steps[0].profile, "019d0000-0000-7000-8000-000000000207");
    assert.equal(revisions.rows[1].definition.steps[1].runOverride.providerRevisionId, "019d0000-0000-7000-8000-000000000201");
  } finally { await pool.end(); }
});

test("Platform Default: Transcribe runs the approved local model by default when no profile is specified", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for verification");
  const pool = new Pool({ connectionString: databaseUrl });
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  try {
    const arabicWav = await readFile(new URL("./fixtures/arabic_speech.wav", import.meta.url));
    const ingested = await ingestMediaPayload({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "arabic-speech.wav",
      mediaType: "audio/wav",
      payload: arabicWav,
    });

    const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-transcribe-default-${journeyId}`,
      },
      body: JSON.stringify({ capability: "Transcribe", artifactId: ingested.artifact.id }),
    });
    assert.equal(startResponse.status, 202);
    const started = await startResponse.json();
    assert.equal(started.capability, "Transcribe");

    const succeeded = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: started.id,
      timeoutMilliseconds: 300_000,
    });
    assert.equal(succeeded.status, "Succeeded");
    assert.equal(succeeded.result.schemaVersion, "transcribe-v1");
    assert.equal(succeeded.result.profile, "Quality");
    assert.equal(succeeded.result.model, "large-v3");
    assert.equal(succeeded.result.computeType, "int8_float32");
    assert.equal(succeeded.result.vad, true);
    assert.equal(succeeded.result.beamSize, 10);
    assert.equal(succeeded.result.language, "ar");
    assert.equal(succeeded.result.transcript, "مرحبا بكم في المنصة");
    assert.equal(succeeded.result.normalizedScoringView, "مرحبا بكم في المنصه");
    assert(succeeded.result.segments.length > 0);
    for (const segment of succeeded.result.segments) {
      assert(typeof segment.id === "number");
      assert(typeof segment.start === "number");
      assert(typeof segment.end === "number");
      assert(typeof segment.text === "string");
      assert(segment.end >= segment.start);
    }
    assert(succeeded.result.segments[0].start <= 0.5);
    assert(succeeded.result.segments.at(-1).end >= 1.5);
    assert(succeeded.result.segments.at(-1).end <= 2.569);
    assert(succeeded.actualResourceUsage);
    assert(succeeded.actualResourceUsage.cpuMilliseconds > 0);
    assert(succeeded.actualResourceUsage.peakMemoryBytes > 0);
    assert.equal(succeeded.outputManifest.outputs.transcript?.length, 1);
    assert.equal(succeeded.outputManifest.outputs.scoringView?.length, 1);

    const transcriptArtifactId = succeeded.outputManifest.outputs.transcript[0]!;
    const scoringViewArtifactId = succeeded.outputManifest.outputs.scoringView[0]!;

    const downloadedTranscript = await downloadArtifactBinary({
      baseUrl,
      sessionCookie,
      artifactId: transcriptArtifactId,
      key: `acceptance-download-transcript-${journeyId}`,
    });
    assert.equal(downloadedTranscript.contentType, "text/plain; charset=utf-8");
    assert.equal(downloadedTranscript.buffer.toString("utf8"), succeeded.result.transcript);

    const downloadedScoring = await downloadArtifactBinary({
      baseUrl,
      sessionCookie,
      artifactId: scoringViewArtifactId,
      key: `acceptance-download-scoring-${journeyId}`,
    });
    assert.equal(downloadedScoring.contentType, "text/plain; charset=utf-8");
    assert.equal(downloadedScoring.buffer.toString("utf8"), succeeded.result.normalizedScoringView);

    // Database assertions
    const descRows = await pool.query<{ media_type: string; size_bytes: number }>(
      `SELECT cd.media_type, cd.size_bytes FROM artifacts.artifacts a
         JOIN artifacts.content_descriptors cd ON cd.id = a.content_descriptor_id
        WHERE a.id = $1`,
      [transcriptArtifactId],
    );
    assert.equal(descRows.rows.length, 1);
    assert.equal(descRows.rows[0]?.media_type, "text/plain; charset=utf-8");
    assert.equal(Number(descRows.rows[0]?.size_bytes), downloadedTranscript.buffer.length);

    const provRows = await pool.query<{ output_port: string; input_artifact_id: string }>(
      `SELECT output_port, input_artifact_id FROM artifacts.operation_provenance WHERE operation_run_id = $1 ORDER BY output_port`,
      [started.id],
    );
    assert.equal(provRows.rows.length, 2);
    assert.equal(provRows.rows.some((r) => r.output_port === "transcript"), true);
    assert.equal(provRows.rows.some((r) => r.output_port === "scoringView"), true);

    const evidenceRows = await pool.query<{ media_type: string; evidence: any }>(
      `SELECT media_type, evidence FROM execution.raw_evidence WHERE operation_run_id = $1`,
      [started.id],
    );
    assert.equal(evidenceRows.rows.length, 1);
    assert.equal(evidenceRows.rows[0]?.media_type, "application/vnd.personal-platform.transcribe-evidence+json");
    assert.equal(evidenceRows.rows[0]?.evidence.schemaVersion, "transcribe-evidence-v1");
    assert.equal(evidenceRows.rows[0]?.evidence.sandboxNetwork, "Denied");

    // Result cache hit
    const cacheResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-transcribe-cache-${journeyId}`,
      },
      body: JSON.stringify({
        capability: "Transcribe",
        artifactId: ingested.artifact.id,
      }),
    });
    assert.equal(cacheResponse.status, 202);
    const cacheStarted = await cacheResponse.json();
    const cacheCompleted = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: cacheStarted.id,
    });
    assert.equal(cacheCompleted.status, "Succeeded");
    assert.equal(cacheCompleted.resultSource?.kind, "ResultCache");
    assert.equal(cacheCompleted.resultSource?.operationRunId, started.id);

    // Publishing a transcript alone never indexes it. The Web action uses these
    // authenticated Collection endpoints to add the exact chosen Artifact.
    const beforeAdd = await pool.query(
      "SELECT 1 FROM collections.collection_memberships WHERE document_revision_id = ANY($1::uuid[])",
      [[transcriptArtifactId, scoringViewArtifactId]],
    );
    assert.equal(beforeAdd.rowCount, 0);
    const workspace = await fetch(`${baseUrl}/workspace`);
    assert.equal(workspace.status, 200);
    assert.match(await workspace.text(), /إضافة إلى قاعدة البحث/);
    const collectionsPath = `${baseUrl}/api/collections`;
    assert.equal((await fetch(collectionsPath)).status, 401);
    const command = (url: string, idempotencyKey: string, body: object) => fetch(url, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": idempotencyKey },
      body: JSON.stringify(body),
    });
    const createKey = `acceptance-transcript-collection-${journeyId}`;
    const createResponse = await command(collectionsPath, createKey, { name: "تفريغ قابل للبحث" });
    assert.equal(createResponse.status, 201);
    const collection = await createResponse.json();
    assert.equal(collection.id, collection.commandReceipt.resource.id);
    const replay = await command(collectionsPath, createKey, { name: collection.name });
    assert.equal(replay.status, 201);
    assert.equal((await replay.json()).id, collection.id);
    const list = await fetch(collectionsPath, { headers: { cookie: sessionCookie } });
    assert.equal(list.status, 200);
    assert.deepEqual((await list.json()).collections.filter((item: { id: string }) => item.id === collection.id),
      [{ id: collection.id, name: collection.name, currentRevision: 0 }]);

    const collectionPath = `${collectionsPath}/${collection.id}`;
    const add = await command(collectionPath + "/memberships", `acceptance-index-transcript-${journeyId}`, {
      documentRevisionId: transcriptArtifactId, expectedRevision: 0,
    });
    const indexed = await add.json();
    assert.equal(add.status, 201, JSON.stringify(indexed));
    assert.equal(indexed.collection.currentRevision, 1);
    assert.equal(indexed.collection.activeIndex.pointCount, 1);
    assert.equal(indexed.membership.documentRevisionId, transcriptArtifactId);
    const search = await command(collectionPath + "/search", `acceptance-search-transcript-${journeyId}`, {
      query: succeeded.result.transcript, mode: "hybrid", enableRerank: false,
    });
    assert.equal(search.status, 200);
    const [hit] = (await search.json()).hits;
    assert.equal(hit.documentRevisionId, transcriptArtifactId);
    assert.equal(hit.text, succeeded.result.transcript);
    assert.equal(hit.pageIndex, undefined);
    assert.deepEqual(hit.regionIds, []);
    assert(hit.stages.vector && hit.stages.lexical);
    await verifyRagIntegration({ baseUrl, sessionCookie, collectionId: collection.id,
      transcriptArtifactId, transcript: succeeded.result.transcript });
  } finally {
    await pool.end();
  }
});

test("Silence audio: handles silence without hallucination", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  const silenceWav = await readFile(new URL("./fixtures/silence.wav", import.meta.url));
  const ingested = await ingestMediaPayload({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "silence-test.wav",
    mediaType: "audio/wav",
    payload: silenceWav,
  });

  const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-transcribe-silence-${journeyId}`,
    },
    body: JSON.stringify({ capability: "Transcribe", artifactId: ingested.artifact.id }),
  });
  assert.equal(startResponse.status, 202);
  const started = await startResponse.json();

  const completed = await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: started.id,
    timeoutMilliseconds: 300_000,
  });
  assert.equal(completed.status, "Succeeded");
  assert.equal(completed.result.schemaVersion, "transcribe-v1");
  const wordCount = completed.result.transcript.trim() ? completed.result.transcript.trim().split(/\s+/).length : 0;
  assert.equal(wordCount, 0, "Silence must not produce hallucinated speech");
  assert.equal(completed.result.transcript, "");
  assert.equal(completed.result.normalizedScoringView, "");
  assert.equal(completed.result.segments.length, 0);
  assert(completed.warnings.includes("silence_detected"));
});

test("Mixed Arabic/English audio: transcribes bilingual speech successfully with segments and timestamps", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for verification");
  const pool = new Pool({ connectionString: databaseUrl });
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  try {
    const mixedWav = await readFile(new URL("./fixtures/mixed_speech.wav", import.meta.url));
    const ingested = await ingestMediaPayload({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "mixed-speech-test.wav",
      mediaType: "audio/wav",
      payload: mixedWav,
    });

    const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-transcribe-mixed-${journeyId}`,
      },
      body: JSON.stringify({
        capability: "Transcribe",
        artifactId: ingested.artifact.id,
      }),
    });
    assert.equal(startResponse.status, 202);
    const started = await startResponse.json();

    const completed = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: started.id,
      timeoutMilliseconds: 300_000,
    });
    assert.equal(completed.status, "Succeeded");
    assert.equal(completed.result.schemaVersion, "transcribe-v1");
    assert.equal(completed.result.transcript, "مرحبا بكم في برسنل بلاتفورم");
    assert.match(completed.result.normalizedScoringView, /مرحبا بكم/);
    assert.match(
      completed.result.normalizedScoringView,
      /(?:personal|برسنل)/i,
      "Mixed reference must retain the spoken English 'personal' portion or its Arabic phonetic rendering",
    );
    assert.match(
      completed.result.normalizedScoringView,
      /(?:platform|بلات?فورم|بلادفورم)/i,
      "Mixed reference must retain the spoken English 'platform' portion or its Arabic phonetic rendering",
    );
    assert(completed.result.segments.length > 0);
    for (const segment of completed.result.segments) {
      assert(typeof segment.id === "number");
      assert(typeof segment.start === "number");
      assert(typeof segment.end === "number");
      assert(typeof segment.text === "string");
      assert(segment.end >= segment.start);
    }
    assert(completed.result.segments[0].start <= 0.5);
    assert(completed.result.segments.at(-1).end >= 2);
    assert(completed.result.segments.at(-1).end <= 3.145);
    assert(completed.actualResourceUsage);
    assert(completed.actualResourceUsage.cpuMilliseconds > 0);
    assert(completed.actualResourceUsage.peakMemoryBytes > 0);
    assert.equal(completed.outputManifest.outputs.transcript?.length, 1);
    assert.equal(completed.outputManifest.outputs.scoringView?.length, 1);

    const transcriptArtifactId = completed.outputManifest.outputs.transcript[0]!;
    const scoringViewArtifactId = completed.outputManifest.outputs.scoringView[0]!;

    const downloadedTranscript = await downloadArtifactBinary({
      baseUrl,
      sessionCookie,
      artifactId: transcriptArtifactId,
      key: `acceptance-download-mixed-transcript-${journeyId}`,
    });
    assert.equal(downloadedTranscript.contentType, "text/plain; charset=utf-8");
    assert.equal(downloadedTranscript.buffer.toString("utf8"), completed.result.transcript);

    const downloadedScoring = await downloadArtifactBinary({
      baseUrl,
      sessionCookie,
      artifactId: scoringViewArtifactId,
      key: `acceptance-download-mixed-scoring-${journeyId}`,
    });
    assert.equal(downloadedScoring.contentType, "text/plain; charset=utf-8");
    assert.equal(downloadedScoring.buffer.toString("utf8"), completed.result.normalizedScoringView);
  } finally {
    await pool.end();
  }
});

test("Transcribe cooperative cancellation aborts in-flight execution and does not publish an artifact", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl, "DATABASE_URL is required for verification");
  const pool = new Pool({ connectionString: databaseUrl });
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  try {
    const cancelAudio = buildAcceptanceWavBuffer(20, 16000, 1);
    const ingested = await ingestMediaPayload({
      baseUrl,
      sessionCookie,
      journeyId,
      name: "cancel-audio.wav",
      mediaType: "audio/wav",
      payload: cancelAudio,
    });

    const startResponse = await fetch(`${baseUrl}/api/operation-runs`, {
      method: "POST",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-cancel-transcribe-${journeyId}`,
      },
      body: JSON.stringify({
        capability: "Transcribe",
        artifactId: ingested.artifact.id,
        profileRevisionId: "019d0000-0000-7000-8000-000000000207",
        forceExecution: true,
      }),
    });
    assert.equal(startResponse.status, 202);
    const started = await startResponse.json();
    assert.deepEqual(started.resultSource, { kind: "Execution" });

    await waitForOperationProgress({
      baseUrl,
      sessionCookie,
      operationRunId: started.id,
      timeoutMilliseconds: 300_000,
    });

    const cancelResponse = await fetch(
      `${baseUrl}/api/operation-runs/${started.id}/cancellation-requests`,
      {
        method: "POST",
        headers: {
          cookie: sessionCookie,
          "content-type": "application/json",
          "idempotency-key": `acceptance-cancel-req-transcribe-${journeyId}`,
        },
        body: JSON.stringify({ reason: "Owner cancelled transcription in flight" }),
      },
    );
    assert.equal(cancelResponse.status, 200);

    const completed = await waitForOperationRun({
      baseUrl,
      sessionCookie,
      operationRunId: started.id,
    });
    assert.equal(completed.status, "Cancelled");

    const provRows = await pool.query(
      "SELECT * FROM artifacts.operation_provenance WHERE operation_run_id = $1",
      [started.id],
    );
    assert.equal(provRows.rows.length, 0, "Cancelled transcription must not record provenance");

    const manifestRows = await pool.query(
      "SELECT * FROM execution.output_manifests WHERE operation_run_id = $1",
      [started.id],
    );
    assert.equal(manifestRows.rows.length, 0, "Cancelled transcription must not record output manifest");
  } finally {
    await pool.end();
  }
});

test("Owner executes a chained workflow pipeline from MediaNormalize to Transcribe", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, {
    method: "POST",
    headers: { "idempotency-key": `acceptance-wf-session-${journeyId}` },
  });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  // 1. Ingest initial WAV
  const inputAudio = await readFile(new URL("./fixtures/arabic_speech.wav", import.meta.url));
  const audioArtifact = await ingestMediaPayload({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "workflow-raw-audio.wav",
    mediaType: "audio/wav",
    payload: inputAudio,
  });

  // 2. Publish chained Workflow Definition: MediaNormalize -> Transcribe
  const workflowDefPayload = {
    name: "media-normalize-and-transcribe-workflow-definition",
    description: "Acceptance Workflow Definition chaining MediaNormalize into Transcribe",
    inputs: {
      rawAudio: { mediaType: "audio/wav" },
    },
    steps: [
      {
        id: "step-normalize",
        capability: "MediaNormalize",
        inputs: {
          inputArtifact: { from: "workflow_input", name: "rawAudio" },
        },
      },
      {
        id: "step-transcribe",
        capability: "Transcribe",
        inputs: {
          inputArtifact: { from: "step_output", stepId: "step-normalize", outputName: "audio" },
        },
        dependsOn: ["step-normalize"],
      },
    ],
    outputs: {
      transcript: {
        fromStepId: "step-transcribe",
        fromOutputName: "transcript",
        mediaType: "text/plain; charset=utf-8",
      },
      scoringView: {
        fromStepId: "step-transcribe",
        fromOutputName: "scoringView",
        mediaType: "text/plain; charset=utf-8",
      },
    },
  };

  const publishResponse = await fetch(`${baseUrl}/api/workflow-definitions`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-publish-wf-transcribe-${journeyId}`,
    },
    body: JSON.stringify({
      displayName: "Media Normalize and Transcribe Workflow Definition",
      description: "Acceptance Workflow Definition chaining MediaNormalize into Transcribe",
      definition: workflowDefPayload,
    }),
  });
  assert.equal(publishResponse.status, 201);
  const published = await publishResponse.json();
  const definitionId = published.workflowDefinition.id;

  // 3. Start Workflow Run
  const startRunResponse = await fetch(`${baseUrl}/api/workflow-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-run-wf-transcribe-${journeyId}`,
    },
    body: JSON.stringify({
      workflowDefinitionId: definitionId,
      inputs: {
        rawAudio: audioArtifact.artifact.id,
      },
      policies: { priority: "Interactive" },
    }),
  });
  assert.equal(startRunResponse.status, 202);
  const startedRun = await startRunResponse.json();

  // 4. Wait for Workflow Run completion
  const completedRun = await waitForWorkflowRun({
    baseUrl,
    sessionCookie,
    workflowRunId: startedRun.id,
    timeoutMilliseconds: 300_000,
  });
  assert.equal(completedRun.status, "Succeeded");

  const transcriptOutput = completedRun.outputManifest?.outputs?.transcript;
  assert(transcriptOutput, "Workflow output 'transcript' must be present");

  const downloadedTranscript = await downloadArtifactBinary({
    baseUrl,
    sessionCookie,
    artifactId: transcriptOutput,
    key: `acceptance-download-wf-transcribe-${journeyId}`,
  });
  assert.equal(downloadedTranscript.contentType, "text/plain; charset=utf-8");

  const scoringOutput = completedRun.outputManifest?.outputs?.scoringView;
  assert(scoringOutput, "Workflow output 'scoringView' must be present");

  const downloadedScoring = await downloadArtifactBinary({
    baseUrl,
    sessionCookie,
    artifactId: scoringOutput,
    key: `acceptance-download-wf-scoring-${journeyId}`,
  });
  assert.equal(downloadedScoring.contentType, "text/plain; charset=utf-8");
});

test("Collection vector retrieval journey with Arabic text, E5 embeddings, Qdrant index, CAS rebuild, and space mismatch rejection", async () => {
  await assert.rejects(access("/opt/mmarco-models"), { code: "ENOENT" });
  await assert.rejects(access("/app/dist/src/execution/adapters/mmarco_rerank.py"), { code: "ENOENT" });
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  // 1. Ingest document and extract Document IR
  const accepted = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "retrieval-doc.pdf",
    pdf: await buildDocumentPdf(),
  });

  const extractResponse = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-extract-ir-${journeyId}`,
    },
    body: JSON.stringify({ capability: "ExtractDigitalPdf", artifactId: accepted.artifact.id }),
  });
  assert.equal(extractResponse.status, 202);
  const extractStarted = await extractResponse.json();
  const extractCompleted = await waitForOperationRun({
    baseUrl,
    sessionCookie,
    operationRunId: extractStarted.id,
    timeoutMilliseconds: 180_000,
  });
  assert.equal(extractCompleted.status, "Succeeded");
  const docIrArtifactId = extractCompleted.outputManifest.outputs.documentIr?.[0];
  assert(docIrArtifactId, "Document IR artifact ID must be produced");

  // 2. Create Collection
  const colResponse = await fetch(`${baseUrl}/api/collections`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-create-col-${journeyId}`,
    },
    body: JSON.stringify({
      name: "Bilingual Knowledge Collection",
      description: "Collection of bilingual documents for vector search",
    }),
  });
  assert.equal(colResponse.status, 201);
  const colResult = await colResponse.json();
  assert.equal(colResult.commandReceipt.status, "Accepted");
  assert.equal(colResult.name, "Bilingual Knowledge Collection");
  assert.equal(colResult.currentRevision, 0);
  assert.deepEqual(colResult.memberships, []);
  assert.equal(colResult.activeIndex, undefined);
  const collectionId = colResult.id;

  // 3. Add Document to Collection
  const addMemResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/memberships`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-add-mem-${journeyId}`,
    },
    body: JSON.stringify({
      documentRevisionId: docIrArtifactId,
      expectedRevision: 0,
    }),
  });
  assert.equal(addMemResponse.status, 201);
  const memResult = await addMemResponse.json();
  assert.equal(memResult.commandReceipt.status, "Accepted");
  assert.equal(memResult.collection.currentRevision, 1);
  assert.equal(memResult.collection.memberships.length, 1);
  const mem = memResult.collection.memberships[0];
  assert.equal(mem.documentRevisionId, docIrArtifactId);
  assert(mem.chunkSetArtifactId);
  assert(mem.embeddingSetArtifactId);

  // Active index generation is bound
  assert(memResult.collection.activeIndex);
  assert.equal(memResult.collection.activeIndex.generationNumber, 1);
  assert.ok(memResult.collection.activeIndex.pointCount > 0);

  // 3b. Verify optimistic locking version conflict rejection
  const versionConflictResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/memberships`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-conflict-${journeyId}`,
    },
    body: JSON.stringify({
      documentRevisionId: docIrArtifactId,
      expectedRevision: 99,
    }),
  });
  assert.equal(versionConflictResponse.status, 409);
  const conflictJson = await versionConflictResponse.json();
  assert.equal(conflictJson.error.code, "version_conflict");

  // 3c. Verify duplicate document rejection (HTTP 409 document_already_in_collection)
  const duplicateResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/memberships`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-duplicate-${journeyId}`,
    },
    body: JSON.stringify({
      documentRevisionId: docIrArtifactId,
      expectedRevision: 1,
    }),
  });
  const duplicateStatus = duplicateResponse.status;
  const duplicateBody = await duplicateResponse.text();
  assert.equal(
    duplicateStatus,
    409,
    `Expected 409 duplicate rejection, got ${duplicateStatus}: ${duplicateBody}`,
  );
  const duplicateJson = JSON.parse(duplicateBody);
  assert.equal(duplicateJson.error.code, "document_already_in_collection");

  // 4. Search Collection with Arabic query
  const searchResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/search`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: "التطبيق العملي للذكاء الاصطناعي",
      limit: 5,
    }),
  });
  assert.equal(searchResponse.status, 200);
  const searchResult = await searchResponse.json();
  assert(searchResult.traceId);
  assert.deepEqual(searchResult.warnings ?? [], []);
  assert(searchResult.resourceMeasurement.processes.some((process: any) => process.role === "minilm"));
  assert(!searchResult.resourceMeasurement.processes.some((process: any) => ["bge", "mmarco"].includes(process.role)));
  assert(searchResult.hits.every((hit: any) => hit.stages?.rerank?.ordering?.revision === "minilm-independent-v6-native-with-retrieval-fallback"));
  for (const profile of ["QualityBGE", "QualityMiniLM"]) {
    const retired: Response = await fetch(`${baseUrl}/api/collections/${collectionId}/search`, {
      method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json" },
      body: JSON.stringify({ query: "التطبيق العملي", profile }),
    });
    assert.equal(retired.status, 400, "Retired profile names must not silently select a model");
  }
  assert(Array.isArray(searchResult.hits));
  assert.ok(searchResult.hits.length > 0);

  const hit = searchResult.hits[0];
  assert.equal(hit.collectionId, collectionId);
  assert.equal(hit.collectionRevision, 1);
  assert.equal(hit.membershipId, mem.id);
  assert.equal(hit.documentRevisionId, docIrArtifactId);
  assert(hit.chunkId);
  assert(hit.text);
  assert(typeof hit.pageIndex === "number");
  assert(Array.isArray(hit.regionIds));
  assert(typeof hit.score === "number");
  assert.equal(hit.rank, 1);
  assert(hit.stages);
  assert(hit.stages.vector);
  assert.equal(typeof hit.stages.vector.rank, "number");
  assert.equal(typeof hit.stages.vector.score, "number");
  assert(hit.stages.fusion);
  assert.equal(typeof hit.stages.fusion.rank, "number");
  assert.equal(typeof hit.stages.fusion.score, "number");

  // 4b. Quality uses the approved BGE reranker.
  const qualityResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/search`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: "التطبيق العملي للذكاء الاصطناعي",
      profile: "Quality",
      limit: 5,
    }),
  });
  assert.equal(qualityResponse.status, 200);
  const qualityResult = await qualityResponse.json();
  assert.ok(qualityResult.hits.length > 0);
  assert(qualityResult.hits[0].stages?.rerank);
  assert.equal(typeof qualityResult.hits[0].stages.rerank.score, "number");
  assert.equal(qualityResult.hits[0].stages.rerank.rank, 1);

  // One real request per selected reranker covers runtime/HTTP/trace integration.
  // Repetitions and quality claims belong to the optional Corpus comparison.
  const selectedPool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    for (const [profile, role, revision] of [
      ["Quality", "bge", "retrieval-quality-bge-fp32-v3"],
      ["Balanced", "minilm", "retrieval-balanced-minilm-l6-v6-v1"],
    ] as const) {
      const response: Response = await fetch(`${baseUrl}/api/collections/${collectionId}/search`, {
        method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json" },
        body: JSON.stringify({ query: "التطبيق العملي للذكاء الاصطناعي", profile, limit: 20, requireCurrent: true }),
      });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.deepEqual(result.warnings ?? [], [], "fallback cannot prove selected model integration");
      assert(result.resourceMeasurement.processes.some((process: any) => process.role === role));
      assert(!result.resourceMeasurement.processes.some((process: any) =>
        ["bge", "minilm", "mmarco"].includes(process.role) && process.role !== role));
      assert.equal(result.hits.length, memResult.collection.activeIndex.pointCount);
      assert(result.hits.every((hit: any) => hit.stages?.rerank));
      if (role === "minilm") assert(result.hits.every((hit: any) =>
        hit.stages.rerank.ordering?.revision === "minilm-independent-v6-native-with-retrieval-fallback"));
      const stored = await selectedPool.query(
        "SELECT profile_revision, hits, answer_support FROM collections.retrieval_traces WHERE id=$1", [result.traceId]);
      assert.equal(stored.rowCount, 1);
      assert.equal(stored.rows[0].profile_revision, revision);
      assert.deepEqual(stored.rows[0].hits, result.hits);
      assert.deepEqual(stored.rows[0].answer_support, RETRIEVAL_ANSWER_SUPPORT);
    }
  } finally { await selectedPool.end(); }

  // An explicit strict relevance gate can abstain through HTTP/Platform/Qdrant,
  // and records both the rejected candidates and the threshold in PostgreSQL.
  // 1 is a functional boundary probe, not a calibrated production threshold.
  const abstained = await fetch(`${baseUrl}/api/collections/${collectionId}/search`, {
    method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json" },
    body: JSON.stringify({ query: "What is the subscription price?", minimumVectorScore: 1 }),
  });
  assert.equal(abstained.status, 200);
  const abstention = await abstained.json();
  assert.deepEqual(abstention.answerSupport, RETRIEVAL_ANSWER_SUPPORT);
  const abstentionPool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const recorded = await abstentionPool.query("SELECT answer_support FROM collections.retrieval_traces WHERE id = $1", [abstention.traceId]);
    assert.deepEqual(recorded.rows[0].answer_support, abstention.answerSupport);
  } finally { await abstentionPool.end(); }
  assert.deepEqual(abstention.hits, []);
  const relevancePool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const trace = await relevancePool.query(
      "SELECT relevance_policy, hit_count, candidates FROM collections.retrieval_traces WHERE id = $1",
      [abstention.traceId]);
    assert.equal(trace.rowCount, 1);
    assert.equal(trace.rows[0].hit_count, 0);
    assert.equal(trace.rows[0].relevance_policy.revision, "vector-cosine-threshold-v1");
    assert.equal(trace.rows[0].relevance_policy.minimumVectorScore, 1);
    assert.equal(trace.rows[0].relevance_policy.acceptedCount, 0);
    assert(trace.rows[0].candidates.length > 0);
  } finally { await relevancePool.end(); }

  // 5. Test strict embedding space mismatch rejection
  const mismatchResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/search`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: "التطبيق العملي",
      embeddingSpace: {
        id: "mismatched-space",
        model: "different-model",
        modelRevision: "fake",
        passagePrefix: "passage: ",
        queryPrefix: "query: ",
        dimensions: 384,
        distanceMetric: "Cosine",
        maxTokens: 512,
        pooling: "mean",
        normalization: "l2",
      },
    }),
  });
  assert.equal(mismatchResponse.status, 422);
  const mismatchJson = await mismatchResponse.json();
  assert.equal(mismatchJson.error.code, "embedding_space_mismatch");

  // 5b. Test strict lexical space mismatch rejection
  const lexMismatchResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/search`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: "التطبيق العملي",
      lexicalSpace: {
        id: "mismatched-lexical-space",
        version: "v1",
        analyzer: "standard",
        tokenizer: "unicode-word",
        normalization: ["nfkc"],
        fields: [{ name: "text", weight: 1.0 }],
        scorer: "bm25",
        parameters: { k1: 1.2, b: 0.75 },
      },
    }),
  });
  assert.equal(lexMismatchResponse.status, 422);
  const lexMismatchJson = await lexMismatchResponse.json();
  assert.equal(lexMismatchJson.error.code, "lexical_space_mismatch");

  const lexIndexMismatchResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/rebuild-index`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-lexical-mismatch-${journeyId}`,
    },
    body: JSON.stringify({
      expectedRevision: 1,
      lexicalSpace: { ...DEFAULT_LEXICAL_SPACE, parameters: { k1: 2, b: 0.75 } },
    }),
  });
  assert.equal(lexIndexMismatchResponse.status, 422);
  assert.equal((await lexIndexMismatchResponse.json()).error.code, "lexical_space_mismatch");

  // 6. Rebuild Collection Index
  const rebuildResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/rebuild-index`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-rebuild-idx-${journeyId}`,
    },
    body: JSON.stringify({
      expectedRevision: 1,
    }),
  });
  assert.equal(rebuildResponse.status, 202);
  const rebuildResult = await rebuildResponse.json();
  assert.equal(rebuildResult.commandReceipt.status, "Accepted");
  assert.equal(rebuildResult.indexGeneration.generationNumber, 2);
  assert.equal(rebuildResult.indexGeneration.status, "Active");

  // Verify collection read model shows active index generation 2
  const colGet = await fetch(`${baseUrl}/api/collections/${collectionId}`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(colGet.status, 200);
  const colRefreshed = await colGet.json();
  assert.equal(colRefreshed.activeIndex.generationNumber, 2);

  // 7. Verify syncStatus is "Current", lag is 0, and search with requireCurrent: true succeeds
  assert.equal(colRefreshed.syncStatus, "Current");
  assert.equal(colRefreshed.lag, 0);

  const reqCurrentSuccess = await fetch(`${baseUrl}/api/collections/${collectionId}/search`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: "التطبيق العملي",
      requireCurrent: true,
    }),
  });
  assert.equal(reqCurrentSuccess.status, 200);

  // 8. Remove document membership from collection
  const removeMemResponse = await fetch(
    `${baseUrl}/api/collections/${collectionId}/memberships/${mem.id}`,
    {
      method: "DELETE",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/json",
        "idempotency-key": `acceptance-remove-mem-${journeyId}`,
      },
      body: JSON.stringify({
        expectedRevision: 1,
      }),
    },
  );
  assert.equal(removeMemResponse.status, 200);
  const removeMemResult = await removeMemResponse.json();
  assert.equal(removeMemResult.commandReceipt.status, "Accepted");
  assert.equal(removeMemResult.collection.currentRevision, 2);
  assert.equal(removeMemResult.collection.memberships.length, 0);
  assert.equal(removeMemResult.collection.syncStatus, "Lagging");
  assert.equal(removeMemResult.collection.lag, 1);

  // 9. Immediate blocking: search must NOT return the removed document
  const searchAfterRemoval = await fetch(`${baseUrl}/api/collections/${collectionId}/search`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: "التطبيق العملي",
      requireCurrent: false,
    }),
  });
  assert.equal(searchAfterRemoval.status, 200);
  const searchAfterRemovalJson = await searchAfterRemoval.json();
  assert.equal(searchAfterRemovalJson.hits.length, 0);

  // 10. Search with requireCurrent: true on lagging collection returns 409 index_not_current
  const reqCurrentLagging = await fetch(`${baseUrl}/api/collections/${collectionId}/search`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: "التطبيق العملي",
      requireCurrent: true,
    }),
  });
  assert.equal(reqCurrentLagging.status, 409);
  const reqCurrentLaggingJson = await reqCurrentLagging.json();
  assert.equal(reqCurrentLaggingJson.error.code, "index_not_current");

  // 11. Run reconciliation endpoint
  const reconcileResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/reconcile`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "idempotency-key": `acceptance-reconcile-${journeyId}`,
    },
  });
  assert.equal(reconcileResponse.status, 200);
  const reconcileResult = await reconcileResponse.json();
  assert.equal(reconcileResult.commandReceipt.status, "Accepted");
  assert.equal(typeof reconcileResult.reconciliation.reconciledCount, "number");
  assert.equal(reconcileResult.reconciliation.errorsCount, 0);

  // 12. Rebuild index on collection with revision 2 to bring index back to Current
  const rebuildFinalResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/rebuild-index`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-rebuild-final-${journeyId}`,
    },
    body: JSON.stringify({
      expectedRevision: 2,
    }),
  });
  assert.equal(rebuildFinalResponse.status, 202);
  const rebuildFinalResult = await rebuildFinalResponse.json();
  assert.equal(rebuildFinalResult.commandReceipt.status, "Accepted");

  const colFinalGet = await fetch(`${baseUrl}/api/collections/${collectionId}`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(colFinalGet.status, 200);
  const colFinal = await colFinalGet.json();
  assert.equal(colFinal.currentRevision, 2);
  assert.equal(colFinal.syncStatus, "Current");
  assert.equal(colFinal.lag, 0);
});

test("Arabic Latin boundaries survive actual ingestion, chunking and hybrid candidate retrieval", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const journeyId = `script-boundaries-${randomUUID()}`;
  const session = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(session.status, 201);
  const sessionCookie = session.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const frozen = JSON.parse(await readFile(new URL("./fixtures/t95-script-boundaries.json", import.meta.url), "utf8"));
  const group = frozen.groups.find((g: { groupId: string }) => g.groupId === "fresh-entity-contrastive-large");
  const fixtures = group.documents.filter((d: { chunkId: string }) => !d.chunkId.startsWith("long-"));
  const ir: DocumentIr = {
    schemaVersion: "document-ir-v1",
    pages: fixtures.map((_: unknown, i: number) => ({ index: i + 1, width: 612, height: 792, readingOrder: [`region-${i}`] })),
    elements: fixtures.map((d: { text: string }, i: number) => ({ id: `element-${i}`, kind: "Paragraph", textRuns: [{ text: d.text, source: "EmbeddedText", direction: "Neutral" }], regionIds: [`region-${i}`] })),
    regions: fixtures.map((_: unknown, i: number) => ({ id: `region-${i}`, elementId: `element-${i}`, pageIndex: i + 1, bounds: { x: 0, y: 0, width: 612, height: 792 }, geometry: "Trusted" })),
  };
  const accepted = await ingestMediaPayload({ baseUrl, sessionCookie, journeyId, name: "public-script-boundaries.json", mediaType: "application/json", payload: Buffer.from(JSON.stringify(ir)) });
  const created = await fetch(`${baseUrl}/api/collections`, { method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": `${journeyId}-create` }, body: JSON.stringify({ name: "Public script boundary regression" }) });
  assert.equal(created.status, 201);
  const collection: CollectionView = await created.json();
  const member = await fetch(`${baseUrl}/api/collections/${collection.id}/memberships`, { method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": `${journeyId}-member` }, body: JSON.stringify({ documentRevisionId: accepted.artifact.id, expectedRevision: 0 }) });
  assert.equal(member.status, 201, await member.clone().text());
  const indexed = await member.json();
  assert.equal(indexed.collection.activeIndex.pointCount, fixtures.length);
  const probes = [
    { query: "من يجب ان ياذن لـLumen-04 قبل خروج المعلومات من المنصة؟", gold: "gold-permission-en" },
    { query: "ما الذي يسمح لـLumen-11 باستخدام نتيجة خارجية؟", gold: "gold-selection-en" },
    { query: "بالنسبة لـLumen-03، ما شرط اعتماد الفهرس الجديد؟", gold: "gold-reindex-en" },
    { query: "بالنسبة لـLumen-07، اي صيغة صور يستطيع القارئ فتحها؟", gold: "gold-format-en" },
    { query: "For Sahab-04, who authorizes sending information outside?", gold: "gold-permission-ar" },
    { query: "For Sahab-11, what makes an external output usable?", gold: "gold-selection-ar" },
  ];
  const rows = [];
  for (const probe of probes) {
    const response: Response = await fetch(`${baseUrl}/api/collections/${collection.id}/search`, { method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json" }, body: JSON.stringify({ query: probe.query, profile: "Balanced", enableRerank: false, limit: 20, requireCurrent: true }) });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.warnings?.length ?? 0, 0);
    const target = fixtures.find((d: { chunkId: string }) => d.chunkId === probe.gold);
    const hit = result.hits.find((h: { text: string }) => h.text === target.text);
    assert(hit, `Gold missing from actual hybrid candidates: ${probe.query}`);
    assert.equal(hit.documentRevisionId, accepted.artifact.id);
    assert(!result.hits.some((h: { stages?: { rerank?: unknown } }) => h.stages?.rerank));
    rows.push({ query: probe.query, goldText: target.text, goldChunkId: hit.chunkId, traceId: result.traceId, hits: result.hits });
  }
  const stale = await fetch(`${baseUrl}/api/collections/${collection.id}/search`, { method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json" }, body: JSON.stringify({ query: probes[0]!.query, lexicalSpace: LEGACY_LEXICAL_SPACE }) });
  assert.equal(stale.status, 422);
  assert.equal((await stale.json()).error.code, "lexical_space_mismatch");
  await writeFile("/readiness/script-boundary-candidates.json", JSON.stringify({ scope: "Actual public fixture ingestion, 440 page chunks, E5/Qdrant/BM25/RRF via Web HTTP; six consumed/frozen-query regressions; not full112-query certification", lexicalSpace: DEFAULT_LEXICAL_SPACE, collectionId: collection.id, collectionRevision: 1, documentRevisionId: accepted.artifact.id, rows }, null, 2));
});

qualityTest("Retrieval corpus fixtures materialize through ingestion and Collection APIs with real chunk IDs", async t => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const journeyId = `retrieval-corpus-${randomUUID()}`;
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  let sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const session = await sessionResponse.json();
  let sessionExpiresAt = Date.parse(session.expiresAt);
  assert(Number.isFinite(sessionExpiresAt));
  let sessionRenewals = 0;
  const currentSessionCookie = async (): Promise<string> => {
    // Full model measurements can exceed the ordinary 15-minute Owner Session.
    // Reauthenticate through Web with the same authorized Client Identity.
    if (Date.now() >= sessionExpiresAt - 60_000) {
      const renewed = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
      assert.equal(renewed.status, 201);
      const body = await renewed.json();
      assert.equal(body.clientIdentity.id, session.clientIdentity.id);
      sessionCookie = renewed.headers.get("set-cookie")?.split(";", 1)[0];
      assert(sessionCookie);
      sessionExpiresAt = Date.parse(body.expiresAt);
      assert(Number.isFinite(sessionExpiresAt));
      sessionRenewals += 1;
    }
    assert(sessionCookie);
    return sessionCookie;
  };
  const collectionResponse = await fetch(`${baseUrl}/api/collections`, {
    method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": `${journeyId}-create` },
    body: JSON.stringify({ name: "Retrieval Acceptance Corpus" }),
  });
  assert.equal(collectionResponse.status, 201);
  let collection: CollectionView = await collectionResponse.json();
  const documents: Parameters<typeof bindRetrievalAcceptanceCorpus>[0]["documents"] = [];
  for (const [index, fixture] of RETRIEVAL_ACCEPTANCE_CORPUS.documents.entries()) {
    const accepted = await ingestMediaPayload({
      baseUrl, sessionCookie, journeyId, name: `retrieval-fixture-${index}.json`,
      mediaType: "application/json", payload: Buffer.from(fixture.content, "utf8"),
    });
    assert.equal(accepted.artifact.contentDescriptor.sha256, fixture.contentSha256);
    const addResponse: Response = await fetch(`${baseUrl}/api/collections/${collection.id}/memberships`, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `${journeyId}-member-${index}` },
      body: JSON.stringify({ documentRevisionId: accepted.artifact.id, expectedRevision: index }),
    });
    if (addResponse.status !== 201) assert.fail(`Corpus membership failed: ${addResponse.status} ${await addResponse.text()}`);
    collection = (await addResponse.json()).collection;
    documents.push({ fixtureDocumentRevisionId: fixture.documentRevisionId,
      documentRevisionId: accepted.artifact.id, contentSha256: fixture.contentSha256,
      mediaType: "application/json" });
  }
  assert.equal(collection.currentRevision, 6);
  assert(collection.activeIndex);
  assert.equal(collection.activeIndex.pointCount, 6);
  const materialized = bindRetrievalAcceptanceCorpus({ collection, documents });
  const manifest = buildRetrievalAcceptanceManifest({ corpus: materialized,
    environment: acceptanceEnvironment(),
    repetitionCount: 3 });
  assert.equal(manifest.collectionId, collection.id);
  const question = materialized.questions.find((item) => item.questionId === "ar-deletion")!;
  for (const profile of ["Balanced", "Quality"] as const) {
    const response: Response = await fetch(`${baseUrl}/api/collections/${collection.id}/search`, {
      method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json" },
      body: JSON.stringify({ query: question.text, profile, limit: 10, requireCurrent: true }),
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.warnings?.length ?? 0, 0);
    assert(result.hits.some((hit: { chunkId: string }) => hit.chunkId === question.relevanceJudgments[0]!.chunkId));
    if (profile === "Quality") assert(result.hits[0]?.stages?.rerank);
  }
  // Approved Quality FP32 integration probes retain the captured mixed-language regressions.
  const bgeObservations: unknown[] = [];
  const bgeQuestions = [question,
    materialized.questions.find(item => item.questionId === "cross-resources")!,
    materialized.questions.find(item => item.noAnswer && !item.holdout)!];
  const bgePool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    for (let repetition = 0; repetition <= 3; repetition++) {
      for (const item of repetition === 0 ? bgeQuestions.slice(0, 1) : bgeQuestions) {
        const response: Response = await fetch(`${baseUrl}/api/collections/${collection.id}/search`, {
          method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json" },
          body: JSON.stringify({ query: item.text, profile: "Quality", limit: 10, requireCurrent: true }),
        });
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.warnings?.length ?? 0, 0, "BGE fallback is not a successful BGE execution");
        assert(result.hits[0]?.stages?.rerank);
        assert(result.resourceMeasurement.processes.some((process: { role: string }) => process.role === "bge"));
        assert(!result.resourceMeasurement.processes.some((process: { role: string }) => process.role === "mmarco"));
        const trace = await bgePool.query(
          "SELECT profile_id, profile_revision, hit_count FROM collections.retrieval_traces WHERE id = $1",
          [result.traceId]);
        assert.equal(trace.rowCount, 1);
        assert.equal(trace.rows[0].profile_id, "01990000-0000-7000-8000-0000000000f7");
        assert.equal(trace.rows[0].profile_revision, "retrieval-quality-bge-fp32-v3");
        const relevant = new Set(item.relevanceJudgments.filter(j => j.relevance > 0).map(j => j.chunkId));
        const relevantRank = result.hits.findIndex((hit: { chunkId: string }) => relevant.has(hit.chunkId)) + 1;
        if (!item.noAnswer) assert.equal(relevantRank, 1, "FP32 BGE must fix the captured mixed-language rank failure");
        if (repetition > 0) bgeObservations.push({ questionId: item.questionId, query: item.text,
          holdout: item.holdout, noAnswer: item.noAnswer, repetition,
          relevantRank: relevantRank || null, traceId: result.traceId,
          hitCount: result.hits.length, hits: result.hits,
          resourceMeasurement: result.resourceMeasurement });
      }
    }
  } finally { await bgePool.end(); }
  // Approved Balanced MiniLM retains its independently frozen ordering rules.
  const minilmObservations: unknown[] = [];
  for (let repetition = 0; repetition <= manifest.repetitionCount; repetition++) {
    for (const item of repetition === 0 ? [question] : materialized.questions) {
      const fullRequestStarted = performance.now();
      const response = await fetch(`${baseUrl}/api/collections/${collection.id}/search`, {
        method: "POST", headers: { cookie: await currentSessionCookie(), "content-type": "application/json" },
        body: JSON.stringify({ query: item.text, profile: "Balanced", limit: 20, requireCurrent: true }),
      });
      assert.equal(response.status, 200);
      const result = await response.json();
      const fullRequestMilliseconds = performance.now() - fullRequestStarted;
      assert.equal(result.warnings?.length ?? 0, 0, "MiniLM fallback errors are not successful model execution");
      assert(result.resourceMeasurement.processes.some((p: any) => p.role === "minilm"));
      assert(!result.resourceMeasurement.processes.some((p: any) => p.role === "mmarco" || p.role === "bge"));
      assert.equal(result.hits.length, collection.activeIndex.pointCount, "rules must retain every retrieved passage");
      for (const hit of result.hits) {
        assert.equal(hit.stages.rerank.ordering.revision, "minilm-independent-v6-native-with-retrieval-fallback");
        assert(hit.stages.rerank.ordering.nativeRank > 0);
        assert(hit.stages.rerank.ordering.upstreamRank > 0);
      }
      if (repetition > 0) minilmObservations.push({questionId:item.questionId, holdout:item.holdout,
        noAnswer:item.noAnswer, repetition, fullRequestMilliseconds, ...result});
    }
  }
  const processMeasurements: unknown[] = [];
  const selectedObservations: unknown[] = [];
  const selectedTracePool = new Pool({ connectionString: process.env.DATABASE_URL });
  const measurementRoot = await mkdtemp(join(tmpdir(), "retrieval-client-measurement-"));
  try {
    const getJson = async (path: string) => {
      const response = await fetch(`${baseUrl}/api${path}`, { headers: { cookie: await currentSessionCookie() } });
      assert.equal(response.status, 200);
      return response.json();
    };
    const benchmarkDependencies: RetrievalAcceptanceRunnerDependencies = {
      getCollection: id => getJson(`/collections/${id}`),
      getDocumentState: async id => {
        const artifact = await getJson(`/artifacts/${id}`);
        return { available: artifact.disposition === "Available" && !artifact.quarantine,
          contentSha256: artifact.contentDescriptor.sha256, mediaType: artifact.contentDescriptor.mediaType };
      },
      search: async input => {
        const response = await fetch(`${baseUrl}/api/collections/${input.collectionId}/search`, {
          method: "POST", headers: { cookie: await currentSessionCookie(), "content-type": "application/json" },
          body: JSON.stringify(input),
        });
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.deepEqual(result.answerSupport, RETRIEVAL_ANSWER_SUPPORT);
        const trace = await selectedTracePool.query(
          "SELECT answer_support, hits, profile_revision FROM collections.retrieval_traces WHERE id = $1", [result.traceId]);
        assert.equal(trace.rowCount, 1);
        assert.deepEqual(trace.rows[0].answer_support, result.answerSupport);
        assert.deepEqual(trace.rows[0].hits, result.hits);
        if (input.enableRerank && (input.profile === "Quality" || input.profile === "Balanced")) {
          const bge = input.profile === "Quality";
          assert.equal(trace.rows[0].profile_revision, bge ? "retrieval-quality-bge-fp32-v3" : "retrieval-balanced-minilm-l6-v6-v1");
          assert.equal(result.warnings?.length ?? 0, 0);
          assert(result.resourceMeasurement.processes.some((p: any) => p.role === (bge ? "bge" : "minilm")));
          assert(!result.resourceMeasurement.processes.some((p: any) => p.role === "mmarco" || p.role === (bge ? "minilm" : "bge")));
          assert.equal(result.hits.length, collection.activeIndex!.pointCount, "Selected ranking must preserve all retrieved candidates");
          if (bge) assert(result.hits.every((hit: any) => hit.stages?.rerank && !hit.stages.rerank.ordering));
          else assert(result.hits.every((hit: any) => hit.stages?.rerank?.ordering?.revision === "minilm-independent-v6-native-with-retrieval-fallback"));
          selectedObservations.push({ input, ...result });
        }
        return result;
      },
      measure: async action => {
        const result = await action();
        const resources = (result as any).resourceMeasurement;
        assert.equal(resources?.revision, "api-model-processes-v3");
        assert.deepEqual(resources.runtimeConfiguration, retrievalRuntimeSettings({}), "Uniform but changed settings cannot qualify the frozen selected baseline");
        assert(resources.processes.some((item: any) => item.role === "api"));
        assert(resources.processes.some((item: any) => item.role === "e5" && item.cpuMilliseconds > 0 && item.peakRssBytes > 0));
        if ((result as any).hits?.[0]?.stages?.rerank && (result as any).answerSupport && selectedObservations.some((row: any) => row.traceId === (result as any).traceId)) {
          assert(resources.processes.filter((p: any) => p.role === "bge" || p.role === "minilm").every((p: any) => p.cold === false),
            "Selected measured requests must be warm after per-block warmup");
        }
        processMeasurements.push({ traceId: (result as any).traceId, ...resources });
        return { result, durationMilliseconds: resources.wallMilliseconds,
          resources: { cpuMilliseconds: resources.cpuMilliseconds, peakMemoryBytes: resources.peakMemoryBytes,
            temporaryStorageBytes: resources.temporaryStorageBytes } };
      },
    };
    const report = await runRetrievalAcceptanceBenchmark(manifest, benchmarkDependencies, materialized);
    const fixedMeasurements = retrievalMeasurements(report, manifest, materialized, processMeasurements);
    const supportCorpus = buildSelectedSupportCorpus(materialized);
    const supportReferenceManifest = buildRetrievalAcceptanceManifest({ corpus: supportCorpus, environment: acceptanceEnvironment(), repetitionCount: 3, k: 20 });
    const supportReferenceReport = await runRetrievalAcceptanceBenchmark(supportReferenceManifest, benchmarkDependencies, supportCorpus);
    const supportReferenceMeasurements = retrievalMeasurements(supportReferenceReport, supportReferenceManifest, supportCorpus, processMeasurements);
    const selectedManifest = buildSelectedRetrievalManifest({ corpus: supportCorpus, environment: acceptanceEnvironment(), repetitionCount: 3 });
    const selectedReport = await runRetrievalAcceptanceBenchmark(selectedManifest, benchmarkDependencies, supportCorpus);
    const selectedMeasurements = retrievalMeasurements(selectedReport, selectedManifest, supportCorpus, processMeasurements, supportReferenceMeasurements);
    assert.equal(selectedReport.measurements.length, 132);
    assert.equal(selectedReport.calibration.measuredHoldoutQuestionIds.length, 6);
    assert.equal(selectedReport.calibration.thresholdEligibleQuestionIds.length, 16);
    assert.equal(report.variants.length, 2);
    assert.equal(report.calibration.measuredHoldoutQuestionIds.length, 4);
    assert.equal(report.calibration.thresholdEligibleQuestionIds.length, 16);
    assert.equal(report.manifestFingerprint, manifest.fingerprint);
    readinessEvidence(t, { id: report.fingerprint, gateId: "retrieval-quality", status: "Missing", details: {
      reason: "Pending Owner quality/resource policy; answer generation is outside #26 scope",
      corpusId: materialized.corpusId, corpusRevision: materialized.revision, corpusFingerprint: materialized.fingerprint,
      manifestFingerprint: manifest.fingerprint, collectionId: manifest.collectionId,
      collectionRevision: manifest.collectionRevision, embeddingSpace: manifest.embeddingSpace,
      repetitions: manifest.repetitionCount, measuredQuestionCount: materialized.questions.length,
      sessionRenewals,
      resourceProtocol: manifest.resourceProtocol,
      resourceScope: "API CPU window plus exact model process rusage; individual RSS/scratch peaks; excludes PostgreSQL/Qdrant/Web",
      qualityScopes: { ...fixedMeasurements, ...selectedMeasurements },
      selectedIntegration: { manifest: selectedManifest, report: selectedReport, observations: selectedObservations,
        corpus: supportCorpus, defaultReference: { manifest: supportReferenceManifest, report: supportReferenceReport }, limitation: "Consumed Core plus frozen multi-support regression, not fresh validation; no Owner publication or policy approval" },
      processMeasurements, minilmIntegrationDiagnostic: { observations:minilmObservations, policyApproved:false, promotion:false, thresholdDerived:false }, fullReport: report,
      bgeIntegrationDiagnostic: { profile: "Quality", revision: "retrieval-quality-bge-fp32-v3",
        model: "BAAI/bge-reranker-v2-m3", modelRevision: "953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e",
        dtype: "float32", warmups: 1, repetitions: 3, observations: bgeObservations,
        policyApproved: false, promotion: false, thresholdDerived: false,
        scope: "Three non-holdout integration probes, not a complete calibration or T35 replacement" },
      answerApplicability: { applicable: false, reason: "No answer-generation Capability in #26" },
      variants: report.variants.map(variant => ({ ...variant, quality: {
        recallAtK: variant.quality.recallAtK, mrr: variant.quality.mrr, ndcgAtK: variant.quality.ndcgAtK,
        acceptableAnswerRate: null } })),
      calibration: { variants: report.calibration.variants, measuredHoldoutQuestionIds: report.calibration.measuredHoldoutQuestionIds,
        thresholdEligibleQuestionIds: report.calibration.thresholdEligibleQuestionIds },
    } });
  } finally {
    await selectedTracePool.end(); await rm(measurementRoot, { recursive: true, force: true }); }

});


async function measureDigitalCorpus(t: TestContext, revisions = [EXTRACT_CORPUS_REVISION, EXTRACT_CORPUS_V2_REVISION]) {
  await t.test("corrected digital fixture sources contain the declared text and stable bytes", async () => {
    await new Promise<void>((resolve, reject) => {
      const script = fileURLToPath(new URL("./corpus-fixture-regression.py", import.meta.url));
      const child = spawn("/opt/pypdf/bin/python", [script], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", chunk => { stderr += chunk; });
      child.once("error", reject);
      child.once("exit", code => code === 0 ? resolve() : reject(new Error(stderr)));
    });
  });
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  let historicalEvidence: unknown;
  let proposedAdjudications: unknown[] = [];
  const artifactsByCaseRevision = new Map<string, any>();
  for (const corpusRevision of revisions) {
    const corrected = corpusRevision.revision === "extract-v2";
    const coreCases = corpusRevision.cases.filter(item => item.requiredForCoverage && !item.goldenReferencePending);
    const inputs = new Map<string, string>();
    const inputDigests = new Map<string, string>();
    const preprocessingEvidence: { caseId: string; recoveryAttemptId: string; recoveredArtifactId: string; tool: string; outcome: string }[] = [];
    for (const item of coreCases) {
      const pdf = await buildCorpusPdf(item.caseId, corrected && item.caseRevision === 2);
      const caseKey = `${item.caseId}:${item.caseRevision}`;
      let artifact = artifactsByCaseRevision.get(caseKey);
      if (artifact) {
        // Unchanged cases retain their original materialization across Corpus Revisions.
        inputs.set(item.caseId, artifact.id);
        inputDigests.set(item.caseId, artifact.contentDescriptor.sha256);
        continue;
      } else if (item.preprocessing.includes("ingestion_pdf_recovery:pikepdf")) {
        const uploaded = await uploadCorruptedPdf({ baseUrl, sessionCookie, journeyId: `${journeyId}-${corpusRevision.revision}`, name: `${item.caseId}.pdf`, pdf });
        const recoveryResponse: Response = await fetch(`${baseUrl}/api/ingestion-requests/${uploaded.ingestionId}/recovery-attempts`, {
          method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
          body: JSON.stringify({ tool: "pikepdf",
            budget: { timeoutMilliseconds: 60_000, maxMemoryBytes: 1_073_741_824, maxPages: 10 } }),
        });
        assert.equal(recoveryResponse.status, 200);
        const recovered = await recoveryResponse.json();
        assert.equal(recovered.outcome, "FullRecovery");
        assert(recovered.recoveredArtifactId);
        const artifactResponse: Response = await fetch(`${baseUrl}/api/artifacts/${recovered.recoveredArtifactId}`, { headers: { cookie: sessionCookie } });
        assert.equal(artifactResponse.status, 200);
        artifact = await artifactResponse.json();
        preprocessingEvidence.push({ caseId: item.caseId, recoveryAttemptId: recovered.id,
          recoveredArtifactId: artifact.id, tool: recovered.tool, outcome: recovered.outcome });
      } else {
        artifact = (await ingestPdf({ baseUrl, sessionCookie, journeyId: `${journeyId}-${corpusRevision.revision}`, name: `${item.caseId}.pdf`, pdf })).artifact;
      }
      artifactsByCaseRevision.set(caseKey, artifact);
      const registeredResponse: Response = await fetch(`${baseUrl}/api/corpora/${corpusRevision.corpusId}`
        + `/revisions/${corpusRevision.revision}/cases/${item.caseId}`, {
        method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
        body: JSON.stringify({ inputArtifactId: artifact.id }),
      });
      assert.equal(registeredResponse.status, 201);
      const registered = await registeredResponse.json();
      assert.equal(registered.contentSha256, artifact.contentDescriptor.sha256);
      inputs.set(item.caseId, artifact.id);
      inputDigests.set(item.caseId, artifact.contentDescriptor.sha256);
    }
    const catalogResponse: Response = await fetch(`${baseUrl}/api/provider-catalog?capability=ExtractDigitalPdf`, { headers: { cookie: sessionCookie } });
    assert.equal(catalogResponse.status, 200);
    const catalog: ProviderCatalogView = await catalogResponse.json();
    const manifest = { schemaVersion: "experiment-manifest-v1", name: "Digital Corpus readiness baseline",
      evaluationTarget: "ExtractDigitalPdf", catalogSnapshotId: catalog.catalogSnapshot.id, seed: 4242, repetitionCount: 2,
      inputSet: { revision: corpusRevision.revision, cases: coreCases.map(item => ({
        caseId: item.caseId, name: item.name, inputArtifactId: inputs.get(item.caseId),
        slices: { ...item.slices, caseRevision: String(item.caseRevision) }, groundTruth: { text: item.goldenReference.text },
      })) },
      variants: [{ variantId: "platform-default", name: "Platform Default", capability: "ExtractDigitalPdf",
        providerRevisionId: catalog.defaults.platform.providerRevisionId, role: "Baseline" }],
      evaluationContract: { contractRevision: "corpus-eval-v1", evaluationMethod: "automated",
        eligibilityGates: [{ gateId: "execution", name: "Execution succeeded", predicate: "execution_succeeded" }],
        metrics: ["cer", "durationMilliseconds", "peakMemoryBytes"].map(metricId => ({ metricId, name: metricId,
          unit: metricId === "cer" ? "ratio" : metricId === "peakMemoryBytes" ? "bytes" : "ms",
          direction: "lower_is_better", aggregationMethod: "mean" })) },
      selectionPolicy: { policyRevision: "corpus-select-v1", rankedObjectives: [{ metricId: "cer", direction: "minimize" }],
        paretoFront: true, noImplicitOverallScore: true },
      resourceProtocol: { protocolRevision: "corpus-resource-v1", mode: "warm", concurrencyLimit: 1, environment: acceptanceEnvironment() },
      budget: { maxWallMilliseconds: 3_600_000 }, reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true },
    };
    const createdResponse: Response = await fetch(`${baseUrl}/api/experiments`, {
      method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify(manifest),
    });
    assert.equal(createdResponse.status, 201);
    const created = await createdResponse.json();
    const completed = await startCorpusExperiment(baseUrl, sessionCookie, created.id);
    assert.equal(completed.status, "Completed");
    assert.equal(completed.trials.length, 20);
    for (const trial of completed.trials) assert.equal(trial.executionOutcome?.status, "Succeeded", `Digital ${trial.caseId}/${trial.variantId} must execute`);
    const reportResponse: Response = await fetch(`${baseUrl}/api/corpus-reports`, {
      method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ corpusId: corpusRevision.corpusId, revision: corpusRevision.revision, experimentId: completed.id }),
    });
    assert.equal(reportResponse.status, 201);
    const report = await reportResponse.json();
    assert.equal(report.corpusFingerprint, corpusRevision.fingerprint);
    assert(report.axes.length > 0);
    assert(report.axes.some((axis: any) => axis.axis === "Resources"));
    const comparisons = [];
    for (const trial of completed.trials) {
      const response: Response = await fetch(`${baseUrl}/api/operation-runs/${trial.operationRunId}`, { headers: { cookie: sessionCookie } });
      assert.equal(response.status, 200);
      const run = await response.json();
      const artifactId = run.outputManifest.outputs.documentIr[0];
      const downloaded = await downloadArtifact({ baseUrl, sessionCookie, artifactId, key: randomUUID() });
      const documentIr = validateDocumentIr(JSON.parse(downloaded.body));
      assert.deepEqual(run.result, documentIr, "Downloaded adopted Artifact must match the Operation Run result");
      const artifactResponse: Response = await fetch(`${baseUrl}/api/artifacts/${artifactId}`, { headers: { cookie: sessionCookie } });
      assert.equal(artifactResponse.status, 200);
      const adoptedArtifact = await artifactResponse.json();
      assert.equal(adoptedArtifact.contentDescriptor.sha256, createHash("sha256").update(downloaded.body).digest("hex"));
      const declaration = coreCases.find(item => item.caseId === trial.caseId)!;
      const axes = compareDocumentIrToGoldenReference(documentIr, declaration.goldenReference);
      comparisons.push({ caseId: trial.caseId, caseRevision: declaration.caseRevision,
        trialId: trial.id, repetitionIndex: trial.repetitionIndex, operationRunId: trial.operationRunId,
        inputArtifactId: inputs.get(trial.caseId), inputSha256: inputDigests.get(trial.caseId),
        documentIrArtifactId: artifactId, documentIrSha256: createHash("sha256").update(downloaded.body).digest("hex"),
        executionFingerprint: run.executionFingerprint, selectionDecision: run.selectionDecision,
        expected: declaration.goldenReference, observed: documentIr, comparisons: axes });
    }
    if (!corrected) {
      assert.equal(report.verdict, "Invalid");
      assert.equal(report.anomalies.filter((item: any) => item.severity === "Blocking").length, 10);
      historicalEvidence = { report, comparisons, preprocessingEvidence };
      proposedAdjudications = report.anomalies.filter((item: any) => item.code === "golden_reference_mismatch")
        .map((item: any) => ({ method: "POST", path: `/corpus-reports/${report.id}/adjudications`,
          body: { anomalyId: item.anomalyId, decision: "CaseCorrectionProposed", resultingCorpusRevision: "extract-v2",
            rationale: "T94: source fixture rendered direction labels instead of declared text. Correct the digital fixture in Case Revision 2; preserve Golden References, historical reports and processing revisions." } }));
      continue;
    }
    readinessEvidence(t, { id: report.id, gateId: "document-quality", status: report.verdict === "Invalid" ? "Failed" : "Missing", details: {
      reason: "Pending current report review and quality/resource calibration; Owner Challenge is optional extended coverage",
      corpusRevision: report.corpusRevision, corpusFingerprint: report.corpusFingerprint,
      experimentId: completed.id, manifestFingerprint: completed.manifestFingerprint,
      environment: manifest.resourceProtocol.environment, providerRevisionId: catalog.defaults.platform.providerRevisionId,
      preprocessingEvidence, historicalEvidence, proposedAdjudications, comparisons, report,
      qualityScopes: { "document-quality:extraction": await documentMeasurement(report, manifest, completed.trials, async id => {
        const response = await fetch(`${baseUrl}/api/operation-runs/${id}`, { headers: { cookie: sessionCookie } });
        assert.equal(response.status, 200); return response.json();
      }) },
      correctionApproval: "T94 source correction approved; current report is Draft; no quality approval",
      reportVerdict: report.verdict, verdictReasons: report.verdictReasons, axes: report.axes,
      criticalRiskCoverage: report.criticalRiskCoverage, thresholdCalibration: report.thresholdCalibration,
      unmeasuredOwnerCaseIds: corpusRevision.cases.filter(item => item.goldenReferencePending).map(item => item.caseId),
    } });
    assert.equal(report.verdict, "Valid", JSON.stringify(report.verdictReasons));
    assert.equal(report.anomalies.filter((item: any) => item.severity === "Blocking").length, 0);
    assert.equal(report.status, "Draft", "Measurement must never self-approve the correction");
    for (const item of comparisons) assert.equal(item.comparisons.find(axis => axis.axis === "Structure")?.errorRate, 0);
  }
}

qualityTest("Owner measures the digital PDF Acceptance Corpus through the Platform Interface", async t => {
  await measureDigitalCorpus(t, process.env.ACCEPTANCE_DIGITAL_CORPUS_ONLY === "1"
    ? [EXTRACT_CORPUS_V2_REVISION] : [EXTRACT_CORPUS_REVISION, EXTRACT_CORPUS_V2_REVISION]);
});

test("Manual review fixture pins rubric, independent judgments and repeated-item consistency through real HTTP/PostgreSQL", async () => {
  await verifyManualReviewUpgrade();
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const session = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(session.status, 201);
  const sessionCookie = session.headers.get("set-cookie")?.split(";", 1)[0]; assert(sessionCookie);
  const source = await ingestPdf({ baseUrl, sessionCookie, journeyId: randomUUID(), name: "public-manual-review-source.pdf", pdf: await buildDocumentPdf() });
  const response = await fetch(`${baseUrl}/api/provider-catalog?capability=ExtractDigitalPdf`, { headers: { cookie: sessionCookie } });
  assert.equal(response.status, 200); const catalog = await response.json();
  const manifest = { schemaVersion: "experiment-manifest-v1", name: "Manual review public integration fixture", evaluationTarget: "ExtractDigitalPdf",
    catalogSnapshotId: catalog.catalogSnapshot.id, seed: 129, repetitionCount: 1,
    inputSet: { revision: "generated-public-pdf-v1", cases: [{ caseId: "public-pdf", name: "Generated public PDF", inputArtifactId: source.artifact.id, slices: {} }] },
    variants: ["a", "b"].map(variantId => ({ variantId, name: `Fixture ${variantId}`, capability: "ExtractDigitalPdf", providerRevisionId: catalog.defaults.platform.providerRevisionId })),
    evaluationContract: { contractRevision: "manual-fixture-execution-v1", evaluationMethod: "automated",
      eligibilityGates: [{ gateId: "success", name: "Succeeded", predicate: "execution_succeeded" }, { gateId: "output", name: "Output", predicate: "has_output" }],
      metrics: [{ metricId: "characterCount", name: "Text length", unit: "characters", direction: "higher_is_better", aggregationMethod: "mean" }] },
    selectionPolicy: { policyRevision: "explicit-v1", noImplicitOverallScore: true, rankedObjectives: [{ metricId: "characterCount", direction: "maximize" }] },
    resourceProtocol: { protocolRevision: "serial-local-v1", environment: {}, mode: "warm", concurrencyLimit: 1 },
    budget: { maxTrials: 2, maxWallMilliseconds: 300000 }, reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true } };
  const created = await fetch(`${baseUrl}/api/experiments`, { method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify(manifest) });
  assert.equal(created.status, 201); const experiment = await created.json();
  const completed = await startCorpusExperiment(baseUrl, sessionCookie, experiment.id, 360000);
  assert.equal(completed.status, "Completed");
  const receipt = await verifyManualReview({ baseUrl, sessionCookie, experiment: completed });
  await writeFile("/readiness/manual-review-fixture.json", JSON.stringify({ ...receipt, experimentId: experiment.id,
    sourceArtifactId: source.artifact.id, publicFixtureGenerator: "tests/acceptance/generate_document_pdf.py" }, null, 2));
});

test("Owner executes a reproducible local experiment comparing OCR variants with balanced scheduling, outcome separation, and result selection", async t => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  let sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const session = await sessionResponse.json();

  const corpusCase = OCR_CORPUS_REVISION.cases.find(item => item.caseId === "core-ocr-mixed-script");
  assert(corpusCase);
  // One frozen input, one repetition per provider: integration, not quality coverage.
  // 1. Ingest input document for OCR
  const accepted = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: `${corpusCase.caseId}.pdf`,
    pdf: await buildCorpusPdf(corpusCase.caseId),
  });

  const registered = await fetch(`${baseUrl}/api/corpora/${OCR_CORPUS_REVISION.corpusId}/revisions/${OCR_CORPUS_REVISION.revision}/cases/${corpusCase.caseId}`, {
    method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ inputArtifactId: accepted.artifact.id }),
  });
  assert.equal(registered.status, 201);
  assert.match((await registered.json()).contentSha256, /^[a-f0-9]{64}$/);

  // 2. Query provider catalog to get exact pinned revision IDs for Surya and PaddleOCR
  const catalogResponse = await fetch(
    `${baseUrl}/api/provider-catalog?capability=OcrScannedPdf`,
    { headers: { cookie: sessionCookie } },
  );
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json();
  const suryaProvider = catalog.providers.find(
    (p: any) => p.displayName === "Surya — local quality",
  );
  const paddleProvider = catalog.providers.find(
    (p: any) => p.displayName === "Paddle — local fast (review important content)",
  );
  assert(suryaProvider, "Surya provider must exist");
  assert(paddleProvider, "PaddleOCR provider must exist");
  const suryaRevisionId = suryaProvider.revisions[0].id;
  const paddleRevisionId = paddleProvider.revisions[0].id;

  // 3. Create Experiment Manifest
  const manifest = {
    schemaVersion: "experiment-manifest-v1",
    name: "acceptance-ocr-comparison",
    description: "Acceptance test comparing Surya and PaddleOCR on Arabic scan",
    evaluationTarget: "OcrScannedPdf",
    catalogSnapshotId: catalog.catalogSnapshot.id,
    seed: 2026,
    repetitionCount: 1,
    inputSet: {
      revision: OCR_CORPUS_REVISION.revision,
      cases: [
        {
          caseId: corpusCase.caseId,
          name: "Arabic Mixed Scan Case 1",
          inputArtifactId: accepted.artifact.id,
          slices: { ...corpusCase.slices, caseRevision: String(corpusCase.caseRevision) },
          groundTruth: { text: corpusCase.goldenReference.text },
        },
      ],
    },
    variants: [
      {
        variantId: "variant-surya",
        name: "Surya Baseline",
        capability: "OcrScannedPdf",
        providerRevisionId: suryaRevisionId,
        role: "Baseline",
      },
      {
        variantId: "variant-paddleocr",
        name: "PaddleOCR Challenger",
        capability: "OcrScannedPdf",
        providerRevisionId: paddleRevisionId,
        role: "Challenger",
      },
    ],
    evaluationContract: {
      contractRevision: "eval-rev-1",
      evaluationMethod: "automated",
      eligibilityGates: [
        {
          gateId: "gate-execution-succeeded",
          name: "Execution succeeded",
          predicate: "execution_succeeded",
        },
      ],
      metrics: [
        {
          metricId: "cer",
          name: "Character Error Rate",
          direction: "lower_is_better",
          unit: "ratio",
          aggregationMethod: "mean",
        },
        {
          metricId: "durationMilliseconds",
          name: "Latency",
          direction: "lower_is_better",
          unit: "ms",
          aggregationMethod: "median",
        },
      ],
    },
    selectionPolicy: {
      policyRevision: "policy-rev-1",
      noImplicitOverallScore: true,
      rankedObjectives: [
        { metricId: "cer", direction: "minimize" },
        { metricId: "durationMilliseconds", direction: "minimize" },
      ],
    },
    resourceProtocol: {
      protocolRevision: "proto-rev-1",
      concurrencyLimit: 1,
      mode: "warm",
      environment: {},
    },
    budget: {
      // The same scanned fixture already measured over six minutes with Surya.
      // This bounds the two real trials, without changing processor limits.
      maxWallMilliseconds: 900_000,
      maxTrials: 10,
    },
    reusePolicy: {
      allowResultCacheReuse: false,
      exactFingerprintOnly: true,
    },
  };

  // 4. POST /api/experiments
  const createRes = await fetch(`${baseUrl}/api/experiments`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-create-exp-${journeyId}`,
    },
    body: JSON.stringify(manifest),
  });
  assert.equal(createRes.status, 201);
  const createdExp = await createRes.json();
  assert.equal(createdExp.status, "Planned");
  assert.equal(createdExp.trials.length, 2);
  assert.equal(typeof createdExp.manifestFingerprint, "string");

  // 5. GET /api/experiments/:id
  const getRes = await fetch(`${baseUrl}/api/experiments/${createdExp.id}`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(getRes.status, 200);
  const getExp = await getRes.json();
  assert.equal(getExp.id, createdExp.id);
  assert.equal(getExp.status, "Planned");

  // 6. POST /api/experiments/:id/start
  const completedExp = await startCorpusExperiment(baseUrl, sessionCookie, createdExp.id,
    manifest.budget.maxWallMilliseconds + 60_000);
  assert.equal(completedExp.status, "Completed");
  sessionCookie = await renewCorpusSession(baseUrl, session.clientIdentity.id);
  assert.equal(completedExp.coverage.executedTrials, 2);
  assert.equal(completedExp.coverage.succeededTrials, 2);
  assert.equal(completedExp.coverage.failedTrials, 0);

  // Verify trial outcomes
  for (const trial of completedExp.trials) {
    assert.equal(trial.status, "Succeeded");
    assert(trial.executionOutcome);
    assert(trial.eligibilityOutcome);
    assert(trial.evaluationOutcome);
    assert.equal(trial.executionOutcome.status, "Succeeded");
    assert.equal(typeof trial.executionOutcome.durationMilliseconds, "number");
    assert(trial.executionOutcome.operationRunId);
    assert.equal(trial.eligibilityOutcome.status, "Eligible");
    assert.equal(trial.evaluationOutcome.status, "Completed");
    assert(typeof trial.evaluationOutcome.metrics.cer === "number");
  }

  // Verify slice summaries: raw values and slice metrics without implicit overall score
  assert(completedExp.sliceSummaries.length > 0);
  const overallSurya = completedExp.sliceSummaries.find(
    (s: any) => s.sliceDimension === "all" && s.variantId === "variant-surya",
  );
  assert(overallSurya);
  assert(overallSurya.metrics.cer);
  assert(typeof overallSurya.metrics.cer.mean === "number");

  // Verify Pareto front
  assert(completedExp.paretoFront.length > 0);

  // 7. Result selection with empty reason fails with 400
  const invalidSelRes = await fetch(`${baseUrl}/api/experiments/${createdExp.id}/selections`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-invalid-sel-${journeyId}`,
    },
    body: JSON.stringify({
      variantId: "variant-paddleocr",
      artifactId: accepted.artifact.id,
      targetPurpose: "production_default_ocr",
      reason: "",
    }),
  });
  assert.equal(invalidSelRes.status, 400);

  // 8. Result selection with valid reason succeeds
  const paddleTrial = completedExp.trials.find((trial: any) => trial.variantId === "variant-paddleocr");
  assert(paddleTrial);
  assert(paddleTrial.executionOutcome);
  const paddleOutputId = paddleTrial.executionOutcome.outputArtifacts?.[0]?.artifactId;
  assert(paddleOutputId, "PaddleOCR must produce a selectable output Artifact");
  const inputSelectionRes = await fetch(`${baseUrl}/api/experiments/${createdExp.id}/selections`, {
    method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": `acceptance-input-sel-${journeyId}` },
    body: JSON.stringify({ variantId: "variant-paddleocr", artifactId: accepted.artifact.id,
      targetPurpose: "production_default_ocr", reason: "Input is not an OCR result" }),
  });
  assert.equal(inputSelectionRes.status, 422);
  const validSelRes = await fetch(`${baseUrl}/api/experiments/${createdExp.id}/selections`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-valid-sel-${journeyId}`,
    },
    body: JSON.stringify({
      variantId: "variant-paddleocr",
      trialId: paddleTrial.id,
      caseId: paddleTrial.caseId,
      artifactId: paddleOutputId,
      targetPurpose: "production_default_ocr",
      reason: "Integration result selection exercises verified authority; no model quality decision.",
      selectedBy: "forged-client",
      authority: { clientIdentityId: "forged-client", authorizationGrantId: "forged-grant" },
    }),
  });
  assert.equal(validSelRes.status, 201);
  const selectionRecord = await validSelRes.json();
  assert.equal(selectionRecord.variantId, "variant-paddleocr");
  assert.equal(selectionRecord.targetPurpose, "production_default_ocr");
  assert.match(selectionRecord.reason, /Integration result selection/);
  assert(selectionRecord.authority, "ResultSelectionRecord must include verified authority");
  assert(selectionRecord.authority.clientIdentityId, "authority must record clientIdentityId");
  assert.notEqual(selectionRecord.selectedBy, "forged-client");
  assert.equal(selectionRecord.authority.clientIdentityId, selectionRecord.selectedBy);
  assert(selectionRecord.authority.clientDisplayName, "authority must include the authenticated Client Identity display name");
  assert(selectionRecord.authority.authorizationGrantId, "authority must include the active authorization grant");
  assert.notEqual(selectionRecord.authority.authorizationGrantId, "forged-grant");

  assert(paddleTrial.executionOutcome.operationRunId);
  const report = await verifySmallOcrCorpusContracts({ baseUrl, sessionCookie, experimentId: createdExp.id,
    selectionId: selectionRecord.id, corpusFingerprint: OCR_CORPUS_REVISION.fingerprint,
    nonBaselineRunId: paddleTrial.executionOutcome.operationRunId });
  readinessEvidence(t, { id: report.id, gateId: "document-quality", status: "Missing", details: {
    reason: "One case and two real provider executions verify report contracts, not OCR Corpus quality/calibration.",
    experimentId: createdExp.id, reportVerdict: report.verdict, thresholdEligible: false,
  } });

  // 9. GET /api/experiments/:id/selections lists recorded selections
  const getSelsRes = await fetch(`${baseUrl}/api/experiments/${createdExp.id}/selections`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(getSelsRes.status, 200);
  const getSels = await getSelsRes.json();
  assert.equal(getSels.selections.length, 1);
  assert.equal(getSels.selections[0].id, selectionRecord.id);
  assert(getSels.selections[0].authority, "Retrieved selection must include authority");
  assert.deepEqual(getSels.selections[0].authority, selectionRecord.authority);

  const promotionPolicy = {
    revision: "acceptance-promotion-policy-v1", minimumCoveragePercentage: 100,
    minimumPairedCases: 1, minimumRepetitions: 2,
    improvement: { metricId: "cer", minimumRelativeImprovement: 0.1 },
    criticalRegressions: [{ sliceDimension: "language", sliceValue: "arabic", metricId: "cer", maximumRelativeRegression: 0 }],
    resources: [{ metricId: "durationMilliseconds", maximum: 120_000 }],
  };
  const proposalResponse = await fetch(`${baseUrl}/api/promotion-proposals`, {
    method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": `promotion-${journeyId}` },
    body: JSON.stringify({ selectionId: selectionRecord.id, policy: promotionPolicy }),
  });
  assert.equal(proposalResponse.status, 201);
  const proposal = await proposalResponse.json();
  assert.equal(proposal.schemaVersion, "promotion-proposal-v1");
  assert.equal(proposal.eligible, false);
  assert.equal(proposal.gates.find((gate: any) => gate.gate === "confidence_repetitions")?.passed, false);
  assert.equal(proposal.providerRevisionId, paddleRevisionId);
  const proposalReadResponse = await fetch(`${baseUrl}/api/promotion-proposals/${proposal.id}`, { headers: { cookie: sessionCookie } });
  assert.equal(proposalReadResponse.status, 200);
  assert.deepEqual((await proposalReadResponse.json()).gates, proposal.gates);
  const catalogBeforeApplication = await (await fetch(`${baseUrl}/api/provider-catalog?capability=OcrScannedPdf`,
    { headers: { cookie: sessionCookie } })).json();
  assert.equal(catalogBeforeApplication.defaults.owner, undefined);

  const applyPath = `${baseUrl}/api/promotion-proposals/${proposal.id}/apply`;
  const unauthenticatedResponse = await fetch(applyPath, { method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": `unauthenticated-${journeyId}` },
    body: JSON.stringify({ scope: "Owner", expectedRevision: 0, reason: "No authority", confirmed: true }) });
  assert.equal(unauthenticatedResponse.status, 401);
  const unconfirmedResponse = await fetch(applyPath, { method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": `unconfirmed-${journeyId}` },
    body: JSON.stringify({ scope: "Owner", expectedRevision: 0, reason: "Explicit promotion", confirmed: false }) });
  assert.equal(unconfirmedResponse.status, 400);
  const blockedResponse = await fetch(applyPath, { method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": `blocked-${journeyId}` },
    body: JSON.stringify({ scope: "Owner", expectedRevision: 0, reason: "Explicit promotion", confirmed: true }) });
  assert.equal(blockedResponse.status, 422);
  const appliedResponse = await fetch(applyPath, { method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": `apply-owner-${journeyId}` },
    body: JSON.stringify({ scope: "Owner", expectedRevision: 0, reason: "Explicit promotion", confirmed: true,
      overrideReason: "Acceptance fixture has one repetition; Owner reviewed the evidence." }) });
  assert.equal(appliedResponse.status, 200);
  const applied = await appliedResponse.json();
  assert.equal(applied.revision, 1);
  assert.equal(applied.providerRevisionId, paddleRevisionId);
  assert.notEqual(applied.catalogSnapshot.id, catalogBeforeApplication.catalogSnapshot.id);
  const replayResponse = await fetch(applyPath, { method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": `apply-owner-${journeyId}` },
    body: JSON.stringify({ scope: "Owner", expectedRevision: 0, reason: "Explicit promotion", confirmed: true,
      overrideReason: "Acceptance fixture has one repetition; Owner reviewed the evidence." }) });
  assert.equal(replayResponse.status, 200);
  assert.equal((await replayResponse.json()).id, applied.id);
  const catalogAfterApplication = await (await fetch(`${baseUrl}/api/provider-catalog?capability=OcrScannedPdf`,
    { headers: { cookie: sessionCookie } })).json();
  assert.equal(catalogAfterApplication.defaults.owner.providerRevisionId, paddleRevisionId);
  assert.equal(catalogAfterApplication.catalogSnapshot.id, applied.catalogSnapshot.id);
  assert.equal(catalogAfterApplication.providers.find((provider: any) => provider.id === paddleProvider.id)
    .revisions[0].selectionRole, "Provider");
  const platformPayload = { scope: "Platform", expectedRevision: catalogAfterApplication.defaults.platform.revision, reason: "Platform default promotion", confirmed: true,
    overrideReason: "Acceptance fixture has one repetition; Owner reviewed the evidence." };
  const platformDenied = await fetch(applyPath, { method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": `denied-platform-${journeyId}` },
    body: JSON.stringify(platformPayload) });
  assert.equal(platformDenied.status, 403);
  const grantPool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await grantPool.query("UPDATE security.client_identities SET channel_actions = array_append(channel_actions, 'ApplyPlatformPromotion') WHERE id = $1", [selectionRecord.selectedBy]);
    await grantPool.query("UPDATE security.authorization_grants SET granted_actions = array_append(granted_actions, 'ApplyPlatformPromotion') WHERE client_identity_id = $1 AND revoked_at IS NULL", [selectionRecord.selectedBy]);
    await grantPool.query("UPDATE security.authorization_policies SET allowed_actions = array_append(allowed_actions, 'ApplyPlatformPromotion') WHERE client_identity_id = $1 AND revoked_at IS NULL", [selectionRecord.selectedBy]);
  } finally {
    await grantPool.end();
  }
  const platformResponse = await fetch(applyPath, { method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": `apply-platform-${journeyId}` },
    body: JSON.stringify(platformPayload) });
  assert.equal(platformResponse.status, 200);
  const platformRevision = await platformResponse.json();
  assert.equal(platformRevision.schemaVersion, "platform-default-revision-v1");
  assert.equal(platformRevision.revision, catalogAfterApplication.defaults.platform.revision + 1);
  const catalogAfterPlatform = await (await fetch(`${baseUrl}/api/provider-catalog?capability=OcrScannedPdf`,
    { headers: { cookie: sessionCookie } })).json();
  assert.equal(catalogAfterPlatform.defaults.platform.providerRevisionId, paddleRevisionId);
  assert.equal(catalogAfterPlatform.catalogSnapshot.id, platformRevision.catalogSnapshot.id);

  // Serve the review and both ES modules through the real Web adapter.
  for (const [path, contentType] of [
    ["/experiment-review", "text/html"],
    ["/experiment-review.js", "text/javascript"],
    ["/document-ir-preview.js", "text/javascript"],
  ] as const) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 200);
    assert(response.headers.get("content-type")?.startsWith(contentType));
    await response.text();
  }
});

test("Owner compares a local and an external Variant through a Workflow, approves the Disclosure, and passes a pinned Result Selection to the gate", async t => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl);
  const journeyId = randomUUID();
  const pool = new Pool({ connectionString: databaseUrl });
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  try {
    // 1. Ingest the digital PDF both Variants will compare on.
    const accepted = await ingestPdf({
      baseUrl, sessionCookie, journeyId,
      name: "azure-local-comparison.pdf", pdf: await buildDocumentPdf(),
    });

    // 2. Pin the local default revision and the external Azure challenger revision.
    const catalogResponse = await fetch(
      `${baseUrl}/api/provider-catalog?capability=ExtractDigitalPdf`,
      { headers: { cookie: sessionCookie } },
    );
    assert.equal(catalogResponse.status, 200);
    const catalog = await catalogResponse.json();
    const localProvider = catalog.providers.find((provider: any) => provider.displayName.includes("Local"));
    assert(localProvider, "the local digital PDF provider must exist");
    const localRevisionId = localProvider.revisions[0].id;
    const azureProvider = catalog.providers.find(
      (provider: any) => provider.displayName === "Azure Document Intelligence",
    );
    assert(azureProvider, "the Azure challenger must exist");
    const azureRevisionId = azureProvider.revisions
      .find((revision: any) => revision.revision === "azure-di-read-2024-11-30-v1").id;

    // 3. Publish a Workflow Definition whose comparison is delegated to an Experiment
    //    and whose released Artifact must pass an explicit Result Selection Gate.
    const definitionResponse = await fetch(`${baseUrl}/api/workflow-definitions`, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `t32-publish-${journeyId}` },
      body: JSON.stringify({
        displayName: "Azure vs local comparison",
        definition: {
          name: "azure-vs-local-comparison",
          inputs: { sourcePdf: { mediaType: "application/pdf" } },
          steps: [
            {
              id: "compare",
              kind: "Experiment",
              inputs: { inputArtifact: { from: "workflow_input", name: "sourcePdf" } },
              experiment: {
                manifest: {
                  schemaVersion: "experiment-manifest-v1",
                  name: "azure-vs-local-digital-pdf",
                  evaluationTarget: "ExtractDigitalPdf",
                  catalogSnapshotId: catalog.catalogSnapshot.id,
                  seed: 58,
                  repetitionCount: 1,
                  inputSet: {
                    revision: "input-rev-1",
                    cases: [{
                      caseId: "case-acceptance-document",
                      name: "Acceptance digital PDF",
                      inputArtifactId: "replaced-by-the-bound-input",
                      slices: { documentType: "document" },
                      groundTruth: { text: "Acceptance digital PDF document" },
                    }],
                  },
                  variants: [
                    {
                      variantId: "variant-local",
                      name: "Local digital PDF",
                      capability: "ExtractDigitalPdf",
                      providerRevisionId: localRevisionId,
                      role: "Baseline",
                    },
                    {
                      variantId: "variant-azure-read",
                      name: "Azure Document Intelligence Read",
                      capability: "ExtractDigitalPdf",
                      providerRevisionId: azureRevisionId,
                      role: "Challenger",
                    },
                  ],
                  evaluationContract: {
                    contractRevision: "eval-rev-1",
                    evaluationMethod: "automated",
                    eligibilityGates: [
                      { gateId: "gate-execution-ok", name: "Execution succeeded", predicate: "execution_succeeded" },
                    ],
                    metrics: [
                      {
                        metricId: "durationMilliseconds",
                        name: "Latency",
                        unit: "ms",
                        direction: "lower_is_better",
                        aggregationMethod: "median",
                      },
                    ],
                  },
                  selectionPolicy: {
                    policyRevision: "policy-rev-1",
                    noImplicitOverallScore: true,
                    rankedObjectives: [{ metricId: "durationMilliseconds", direction: "minimize" }],
                  },
                  resourceProtocol: {
                    protocolRevision: "proto-rev-1",
                    environment: {},
                    mode: "warm",
                    concurrencyLimit: 1,
                  },
                  budget: { maxWallMilliseconds: 120000, maxTrials: 4 },
                  reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true },
                },
              },
            },
            {
              id: "gate",
              kind: "ResultSelectionGate",
              inputs: { experiment: { from: "step_output", stepId: "compare", outputName: "experiment" } },
              resultSelectionGate: { mediaType: "application/vnd.ppp.document-ir+json" },
            },
            {
              id: "derive",
              capability: "DeriveMarkdown",
              inputs: { inputArtifact: { from: "step_output", stepId: "gate", outputName: "selectedArtifact" } },
            },
            // A second gate over the same comparison keeps the run non-terminal after
            // the first consumer succeeds, which is the state in which the Owner can
            // still apply a different selection to the first gate.
            {
              id: "publish-gate",
              kind: "ResultSelectionGate",
              inputs: { experiment: { from: "step_output", stepId: "compare", outputName: "experiment" } },
              resultSelectionGate: { mediaType: "application/vnd.ppp.document-ir+json" },
            },
          ],
          outputs: {
            markdown: {
              fromStepId: "derive",
              fromOutputName: "markdown",
              mediaType: "text/markdown; charset=utf-8",
            },
          },
        },
      }),
    });
    assert.equal(definitionResponse.status, 201, await definitionResponse.clone().text());
    const definitionId = (await definitionResponse.json()).workflowDefinition.id;

    // 4. Start the Workflow Run. The Experiment Step only delegates the comparison.
    const startResponse = await fetch(`${baseUrl}/api/workflow-runs`, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `t32-start-${journeyId}` },
      body: JSON.stringify({
        workflowDefinitionId: definitionId,
        inputs: { sourcePdf: accepted.artifact.id },
        policies: { priority: "Interactive" },
      }),
    });
    assert.equal(startResponse.status, 202, await startResponse.clone().text());
    const workflowRunId = (await startResponse.json()).id;

    // 5. The Experiment Step waits while the external Variant awaits a matching
    //    Disclosure Approval, and the local Variant completes meanwhile. The wait is
    //    observed on the Step, not the Run: the Run itself stays Running.
    const awaitingApproval = (await waitForWorkflowStep({
      baseUrl, sessionCookie, workflowRunId, stepId: "compare",
      targetStatuses: ["AwaitingApproval", "Failed"],
      timeoutMilliseconds: 90_000,
    })).run;

    const compareStep = awaitingApproval.stepInstances.find((instance: any) => instance.stepId === "compare");
    assert(compareStep?.experimentId, "the Experiment Step must reference a delegated Experiment");
    assert.equal(compareStep.status, "AwaitingApproval");
    assert.equal(compareStep.statusReason.code, "disclosure_approval_pending");
    assert.equal(compareStep.operationRunId, undefined, "an Experiment Step owns no Operation Run");

    const experiment = await (await fetch(`${baseUrl}/api/experiments/${compareStep.experimentId}`,
      { headers: { cookie: sessionCookie } })).json();
    assert.equal(experiment.status, "AwaitingApproval");
    assert.equal(experiment.trials.length, 2);

    const localTrial = experiment.trials.find((trial: any) => trial.variantId === "variant-local");
    const externalTrial = experiment.trials.find((trial: any) => trial.variantId === "variant-azure-read");
    assert.equal(localTrial.status, "Succeeded", "a local Variant completes while the external one waits");
    assert(localTrial.executionOutcome.outputArtifacts.length > 0);
    assert.equal(externalTrial.status, "AwaitingApproval");
    assert(externalTrial.operationRunId);

    // No Job or outbound request exists for the external Variant before approval.
    const jobsBeforeApproval = await pool.query(
      "SELECT id FROM execution.jobs WHERE operation_run_id = $1", [externalTrial.operationRunId],
    );
    assert.equal(jobsBeforeApproval.rowCount, 0, "an unapproved external Variant must have no Job");
    const submissionsBeforeApproval = await pool.query(
      "SELECT operation_run_id FROM execution.external_submissions WHERE operation_run_id = $1",
      [externalTrial.operationRunId],
    );
    assert.equal(submissionsBeforeApproval.rowCount, 0, "an unapproved external Variant must not be submitted");

    // The gate has not started and owns no Operation Run while its comparison waits.
    const gateWhileWaiting = awaitingApproval.stepInstances.find((instance: any) => instance.stepId === "gate");
    assert.equal(gateWhileWaiting.status, "Pending", "the gate waits for the delegated comparison");
    assert.equal(gateWhileWaiting.operationRunId, undefined);
    const gateGenerationsWhileWaiting = await pool.query(
      `SELECT wsg.status, wsg.operation_run_id
         FROM workflows.workflow_step_generations wsg
         JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
        WHERE wsi.workflow_run_id = $1 AND wsi.step_id = 'gate'`,
      [workflowRunId],
    );
    assert.equal(gateGenerationsWhileWaiting.rowCount, 0,
      "the gate owns no generation and no Operation Run before the comparison completes");

    // 6. Approve the exact Disclosure Plan of the parked Operation Run.
    const operationResponse = await fetch(`${baseUrl}/api/operation-runs/${externalTrial.operationRunId}`,
      { headers: { cookie: sessionCookie } });
    assert.equal(operationResponse.status, 200);
    const parkedOperation = await operationResponse.json();
    assert.equal(parkedOperation.status, "AwaitingApproval");
    const approvalResponse = await fetch(
      `${baseUrl}/api/operation-runs/${externalTrial.operationRunId}/disclosure-approval`,
      {
        method: "POST",
        headers: { cookie: sessionCookie, "content-type": "application/json",
          "idempotency-key": `t32-approve-${journeyId}` },
        body: JSON.stringify({
          confirmed: true,
          nonce: parkedOperation.disclosurePlan.nonce,
          expectedVersion: parkedOperation.resourceVersion,
        }),
      },
    );
    assert.equal(approvalResponse.status, 200, await approvalResponse.clone().text());

    // 7. The Experiment resumes on the same Operation Run and the gate starts waiting.
    const { step: gateStep } = await waitForWorkflowStep({
      baseUrl, sessionCookie, workflowRunId, stepId: "gate",
      targetStatuses: ["AwaitingSelection"],
    });
    assert.equal(gateStep.statusReason.code, "result_selection_required");
    assert.equal(gateStep.selectionId, undefined, "the gate pins no selection implicitly");
    assert.equal(gateStep.outputs, undefined);
    assert.equal(gateStep.operationRunId, undefined, "a Result Selection Gate never runs an Operation Run");
    assert.equal(gateStep.experimentId, compareStep.experimentId,
      "the gate records the Experiment it is bound to");

    // The durable wait reason is precise, not a generic blocked state.
    const gateWaitingGeneration = await pool.query(
      `SELECT wsg.status, wsg.operation_run_id, wsg.selection_id, wsg.status_reason
         FROM workflows.workflow_step_generations wsg
         JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
        WHERE wsi.workflow_run_id = $1 AND wsi.step_id = 'gate'`,
      [workflowRunId],
    );
    const waitingRow = gateWaitingGeneration.rows.find((row: any) => row.status === "AwaitingSelection");
    assert(waitingRow, "the gate must report a selection wait, not a generic blocked state");
    assert.equal(waitingRow.operation_run_id, null);
    assert.equal(waitingRow.selection_id, null);
    assert.equal(waitingRow.status_reason.code, "result_selection_required");

    const completedExperiment = await (await fetch(`${baseUrl}/api/experiments/${compareStep.experimentId}`,
      { headers: { cookie: sessionCookie } })).json();
    assert.equal(completedExperiment.status, "Completed");
    const resumedExternal = completedExperiment.trials.find(
      (trial: any) => trial.variantId === "variant-azure-read",
    );
    assert.equal(resumedExternal.operationRunId, externalTrial.operationRunId,
      "the parked Operation Run is resumed, never replaced");
    const stillUsableLocal = completedExperiment.trials.find(
      (trial: any) => trial.variantId === "variant-local",
    );
    assert.equal(stillUsableLocal.status, "Succeeded",
      "an external Variant that cannot reach Azure must not invalidate the local Variant");

    // 7b. The approved disclosure reached the real Worker and produced a recorded
    //     submission attempt. `SubmitAttempt` is written before the subscription key is
    //     resolved, and this environment holds no Azure credential, so `resolveSecret`
    //     throws and no HTTP request is ever issued to Azure. What this run proves is
    //     the platform side only: the Owner's approval authorized the submission, the
    //     Worker leased and ran the Job, and the attempt and its sanitized reason are
    //     recorded. It proves nothing about Azure accepting the document. Live Azure
    //     verification is UNVERIFIED and must never be reported as passing from here.
    const externalAudit = await pool.query(
      `SELECT event_type, details FROM execution.external_audit
         WHERE operation_run_id = $1 ORDER BY occurred_at`,
      [externalTrial.operationRunId],
    );
    const auditEvents = externalAudit.rows.map((row: any) => row.event_type);
    assert(auditEvents.includes("StrictModeApproved"),
      `the Owner approval must authorize the submit; got ${auditEvents.join(", ")}`);
    assert(auditEvents.includes("SubmitAttempt"),
      `the resumed Trial must attempt the submit; got ${auditEvents.join(", ")}`);
    const submitAudit = externalAudit.rows.find(
      (row: any) => row.event_type === "SubmitAmbiguous" || row.event_type === "SubmitAccepted",
    );
    assert(submitAudit, "the submit outcome must be recorded in the audit trail");
    const submitDetails = submitAudit.details ?? {};
    if (submitAudit.event_type === "SubmitAccepted") {
      assert.fail(
        "Live Azure accepted the document. Record the live verification result before changing this test.",
      );
    }
    assert(typeof submitDetails.reason === "string" && submitDetails.reason.length > 0,
      "a failed submit records a sanitized reason classification");
    // A status exists only when a response was actually received. Without a credential
    // no request is issued at all, so the status is null and the reason explains why.
    assert(submitDetails.httpStatus === null || typeof submitDetails.httpStatus === "number",
      "a submit either records the HTTP status it received or null when none arrived");
    assert(!JSON.stringify(submitDetails).toLowerCase().includes("ocp-apim"),
      "the audit trail must never carry the subscription key");
    assert(!JSON.stringify(submitDetails).toLowerCase().includes("%pdf"),
      "the audit trail must never carry the payload");
    assert(resumedExternal.status === "Failed" || resumedExternal.status === "Succeeded",
      `the external Trial must reach a terminal state, got '${resumedExternal.status}'`);
    assert.equal(resumedExternal.status, "Failed",
      "an external Variant that cannot be submitted must fail instead of hanging the comparison");
    const externalSubmission = await pool.query(
      `SELECT state, remote_result_id FROM execution.external_submissions WHERE operation_run_id = $1`,
      [externalTrial.operationRunId],
    );
    assert.equal(externalSubmission.rowCount, 1, "the outbound attempt is recorded once");
    assert.equal(externalSubmission.rows[0].remote_result_id, null,
      "a failed submit must not claim a remote result identity");

    // 8. Record a Result Selection on the eligible local Trial.
    const localDocumentIr = localTrial.executionOutcome.outputArtifacts
      .find((output: any) => output.port === "documentIr").artifactId;
    const selectionResponse = await fetch(`${baseUrl}/api/experiments/${compareStep.experimentId}/selections`, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `t32-selection-${journeyId}` },
      body: JSON.stringify({
        trialId: localTrial.id,
        caseId: localTrial.caseId,
        variantId: "variant-local",
        artifactId: localDocumentIr,
        targetPurpose: "default-digital-pdf-extraction",
        reason: "The local extractor reproduced the document structure without an external disclosure.",
      }),
    });
    assert.equal(selectionResponse.status, 201, await selectionResponse.clone().text());
    const selection = await selectionResponse.json();

    // 9. The gate does not follow the selection implicitly: an unauthenticated,
    //    unreasoned, or foreign application is rejected without a new generation.
    const applyPath = `${baseUrl}/api/workflow-runs/${workflowRunId}/steps/gate/selection`;
    const unauthenticated = await fetch(applyPath, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `t32-unauth-${journeyId}` },
      body: JSON.stringify({ selectionId: selection.id, reason: "No authority." }),
    });
    assert.equal(unauthenticated.status, 401);
    const unreasoned = await fetch(applyPath, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `t32-unreasoned-${journeyId}` },
      body: JSON.stringify({ selectionId: selection.id, reason: "  " }),
    });
    assert.equal(unreasoned.status, 400);
    const notAGate = await fetch(`${baseUrl}/api/workflow-runs/${workflowRunId}/steps/derive/selection`, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `t32-not-a-gate-${journeyId}` },
      body: JSON.stringify({ selectionId: selection.id, reason: "Not a gate step." }),
    });
    assert.equal(notAGate.status, 400);

    const generationsBefore = (await pool.query(
      `SELECT count(*)::int AS count FROM workflows.workflow_step_generations wsg
         JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
        WHERE wsi.workflow_run_id = $1 AND wsi.step_id = 'gate'`,
      [workflowRunId],
    )).rows[0].count;

    // 10. Apply the selection. A new gate generation releases exactly that Artifact.
    const applyResponse = await fetch(applyPath, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `t32-apply-${journeyId}` },
      body: JSON.stringify({
        selectionId: selection.id,
        reason: "The local extraction is sufficient and avoids an external disclosure for this document.",
      }),
    });
    assert.equal(applyResponse.status, 200, await applyResponse.clone().text());
    const applied = await applyResponse.json();
    assert.equal(applied.appliedSelection.selectionId, selection.id);
    assert.equal(applied.appliedSelection.artifactId, localDocumentIr);

    const appliedGate = applied.stepInstances.find((instance: any) => instance.stepId === "gate");
    assert.equal(appliedGate.status, "Succeeded");
    assert.equal(appliedGate.selectionId, selection.id);
    assert.equal(appliedGate.outputs.selectedArtifact, localDocumentIr);

    // 10b. The first consumer completed under generation 1, and the run is still active
    //      because the second gate is waiting. This is the state in which the Owner can
    //      apply a different decision to the first gate.
    const derivedUnderFirst = await waitForWorkflowStep({
      baseUrl, sessionCookie, workflowRunId, stepId: "derive", targetStatuses: ["Succeeded"],
    });
    assert.equal(derivedUnderFirst.step.generation, 1);
    assert.equal(derivedUnderFirst.step.boundInputs.inputArtifact, localDocumentIr);
    assert.equal(derivedUnderFirst.run.status, "Running");
    const consumerOperationRun = (await pool.query(
      `SELECT operation_run_id FROM workflows.workflow_step_generations wsg
         JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
        WHERE wsi.workflow_run_id = $1 AND wsi.step_id = 'derive'`,
      [workflowRunId],
    )).rows[0].operation_run_id;
    assert(consumerOperationRun, "the first consumer generation owns its Operation Run");

    const generationsAfter = (await pool.query(
      `SELECT count(*)::int AS count FROM workflows.workflow_step_generations wsg
         JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
        WHERE wsi.workflow_run_id = $1 AND wsi.step_id = 'gate'`,
      [workflowRunId],
    )).rows[0].count;
    assert.equal(generationsAfter, generationsBefore + 1, "Apply New Selection appends one gate generation");

    // 10c. Apply a second, differently purposed decision to the same gate. The previous
    //       consumer must be marked Stale and re-executed as a new generation.
    const secondSelectionResponse = await fetch(`${baseUrl}/api/experiments/${compareStep.experimentId}/selections`, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `t32-second-selection-${journeyId}` },
      body: JSON.stringify({
        trialId: localTrial.id,
        caseId: localTrial.caseId,
        variantId: "variant-local",
        artifactId: localDocumentIr,
        targetPurpose: "retention-comparison",
        reason: "A later decision for a different purpose that the first gate generation did not follow.",
      }),
    });
    assert.equal(secondSelectionResponse.status, 201, await secondSelectionResponse.clone().text());
    const secondSelection = await secondSelectionResponse.json();

    const reapplied = await fetch(applyPath, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `t32-reapply-${journeyId}` },
      body: JSON.stringify({ selectionId: secondSelection.id, reason: "Applying a different decision to the same gate." }),
    });
    assert.equal(reapplied.status, 200, await reapplied.clone().text());
    const reappliedBody = await reapplied.json();
    assert.equal(reappliedBody.appliedSelection.selectionId, secondSelection.id);
    assert.equal(reappliedBody.appliedSelection.generation, 3,
      "the second application appends gate generation 3 after the first");

    const consumerHistory = await pool.query(
      `SELECT generation, status, inputs, operation_run_id
         FROM workflows.workflow_step_generations wsg
         JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
        WHERE wsi.workflow_run_id = $1 AND wsi.step_id = 'derive'
        ORDER BY generation`,
      [workflowRunId],
    );
    assert.equal(consumerHistory.rows.length, 2, "the previous consumer gains a new generation rather than being rewritten");
    assert.equal(consumerHistory.rows[0].status, "Stale", "the previous consumer of the gate is marked Stale");
    assert.equal(consumerHistory.rows[0].operation_run_id, consumerOperationRun,
      "the Stale generation keeps the Operation Run it had consumed");
    assert.equal(consumerHistory.rows[0].inputs.inputArtifact, localDocumentIr);
    assert.equal(consumerHistory.rows[1].generation, 2);
    assert.notEqual(consumerHistory.rows[1].operation_run_id, consumerOperationRun,
      "the new generation runs a new Operation Run");

    // 11. A newer selection exists in the Experiment and the first gate generation was
    //     superseded only because the Owner applied it, never because it was newer.
    const newerSelections = await (await fetch(
      `${baseUrl}/api/experiments/${compareStep.experimentId}/selections`,
      { headers: { cookie: sessionCookie } },
    )).json();
    assert(newerSelections.selections.length >= 2, "the Experiment holds more than one selection");
    const reread = await (await fetch(`${baseUrl}/api/workflow-runs/${workflowRunId}`,
      { headers: { cookie: sessionCookie } })).json();
    const rereadGate = reread.stepInstances.find((instance: any) => instance.stepId === "gate");
    assert.equal(rereadGate.selectionId, secondSelection.id, "the gate keeps the selection it pinned");
    assert.equal(rereadGate.outputs.selectedArtifact, localDocumentIr);

    // 12. A newer selection in the same Experiment is not applied implicitly: the
    //     second gate still has to be told which selection to release.
    const publishGateWaiting = await waitForWorkflowStep({
      baseUrl, sessionCookie, workflowRunId, stepId: "publish-gate", targetStatuses: ["AwaitingSelection"],
    });
    assert.equal(publishGateWaiting.step.experimentId, compareStep.experimentId);

    // 13. The second gate releases the same selection and the run completes, publishing
    //     the projection derived from the Artifact the first gate released.
    const publishApply = await fetch(
      `${baseUrl}/api/workflow-runs/${workflowRunId}/steps/publish-gate/selection`,
      {
        method: "POST",
        headers: { cookie: sessionCookie, "content-type": "application/json",
          "idempotency-key": `t32-publish-apply-${journeyId}` },
        body: JSON.stringify({ selectionId: secondSelection.id, reason: "Publishing the reviewed document." }),
      },
    );
    assert.equal(publishApply.status, 200, await publishApply.clone().text());

    const completedRun = await waitForWorkflowRun({
      baseUrl, sessionCookie, workflowRunId, timeoutMilliseconds: 120_000,
    });
    assert.equal(completedRun.status, "Succeeded", JSON.stringify(completedRun.stepInstances));
    readinessEvidence(t, { id: workflowRunId, gateId: "live-external", status: "Missing", details: {
      reason: "Credential-free acceptance fixture proves approved submission failure and local selection, not a successful live Azure result",
      workflowRunId, experimentId: experiment.id, externalOperationRunId: externalTrial.operationRunId,
      externalTrialStatus: resumedExternal.status, externalAuditEvents: auditEvents,
      catalogSnapshotId: catalog.catalogSnapshot.id, capabilityContractRevision: catalog.capability.contractRevision,
      localProviderRevisionId: localRevisionId, externalProviderRevisionId: azureRevisionId,
      pinnedSelections: completedRun.stepInstances.filter((step: any) => step.selectionId)
        .map((step: any) => ({ stepId: step.stepId, selectionId: step.selectionId, generation: step.generation })),
    } });
    assert(completedRun.outputManifest.outputs.markdown);
    const derived = completedRun.stepInstances.find((instance: any) => instance.stepId === "derive");
    assert.equal(derived.boundInputs.inputArtifact, localDocumentIr,
      "the consumer runs on the Artifact the gate released");

    // 14. A completed Workflow Run is not reopened; continuing needs a derived run.
    const reopen = await fetch(applyPath, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json",
        "idempotency-key": `t32-reopen-${journeyId}` },
      body: JSON.stringify({ selectionId: selection.id, reason: "Trying to reopen a terminal run." }),
    });
    assert.equal(reopen.status, 409);
    assert.equal((await reopen.json()).error.code, "invalid_workflow_state");
  } finally {
    await pool.end();
  }
});

test("Owner runs a Transcribe Experiment through the Platform Interface with ASR metrics", async () => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  const audio = await readFile(new URL("./fixtures/arabic_speech.wav", import.meta.url));
  const accepted = await ingestMediaPayload({
    baseUrl, sessionCookie, journeyId, name: `asr-experiment-${journeyId}.wav`,
    mediaType: "audio/wav", payload: audio,
  });
  const catalogResponse = await fetch(`${baseUrl}/api/provider-catalog?capability=Transcribe`,
    { headers: { cookie: sessionCookie } });
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json();
  const manifest = {
    schemaVersion: "experiment-manifest-v1",
    name: "ASR Experiment acceptance", evaluationTarget: "Transcribe",
    catalogSnapshotId: catalog.catalogSnapshot.id, seed: "asr-http-acceptance", repetitionCount: 1,
    inputSet: { revision: "asr-http-acceptance-v1", cases: [{
      caseId: "arabic-speech", name: "Arabic speech", inputArtifactId: accepted.artifact.id,
      slices: { speechStyle: "MSA", languageMix: "Arabic", acousticCondition: "Clean" },
      groundTruth: { text: "مرحبا بكم في المنصة", metadata: {
        audioDurationSeconds: 2.568,
        segments: [{ start: 0, end: 2.568, text: "مرحبا بكم في المنصة" }],
      } },
    }] },
    variants: [{ variantId: "baseline", name: "faster-whisper", capability: "Transcribe",
      providerRevisionId: catalog.defaults.platform.providerRevisionId, role: "Baseline" }],
    evaluationContract: { contractRevision: "asr-http-v1", evaluationMethod: "automated",
      eligibilityGates: [{ gateId: "execution", name: "Execution succeeded", predicate: "execution_succeeded" },
        { gateId: "output", name: "Transcript exists", predicate: "has_output" }],
      metrics: ["cer", "wer", "missingSpeechRate", "hallucinatedSpeechRate",
        "segmentStartErrorP50Milliseconds", "segmentStartErrorP95Milliseconds",
        "segmentEndErrorP50Milliseconds", "segmentEndErrorP95Milliseconds",
        "timeCoverage", "realTimeFactor", "peakMemoryBytes"].map((metricId) => ({
        metricId, name: metricId, unit: metricId.includes("Milliseconds") ? "ms" : "ratio",
        direction: metricId === "timeCoverage" ? "higher_is_better" : "lower_is_better",
        aggregationMethod: "median",
      })) },
    selectionPolicy: { policyRevision: "asr-http-v1", noImplicitOverallScore: true,
      rankedObjectives: [{ metricId: "cer", direction: "minimize" }], paretoFront: true },
    resourceProtocol: { protocolRevision: "asr-http-v1", environment: {}, mode: "warm", concurrencyLimit: 1 },
    budget: { maxTrials: 1, maxWallMilliseconds: 300000 },
    reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true },
  };
  const oversized = await fetch(`${baseUrl}/api/experiments`, {
    method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ padding: "x".repeat(256 * 1_024) }),
  });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error.code, "payload_too_large");
  const createResponse = await fetch(`${baseUrl}/api/experiments`, {
    method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json",
      "idempotency-key": `asr-create-${journeyId}` }, body: JSON.stringify(manifest),
  });
  assert.equal(createResponse.status, 201);
  const created = await createResponse.json();
  assert.equal(created.manifest.evaluationTarget, "Transcribe");
  const startResponse = await fetch(`${baseUrl}/api/experiments/${created.id}/start`, {
    method: "POST", headers: { cookie: sessionCookie, "idempotency-key": `asr-start-${journeyId}` },
  });
  assert.equal(startResponse.status, 200);
  const completed = await startResponse.json();
  assert.equal(completed.status, "Completed");
  assert.equal(completed.trials.length, 1);
  const trial = completed.trials[0];
  assert.equal(trial.executionOutcome.status, "Succeeded");
  assert.equal(trial.eligibilityOutcome.status, "Eligible");
  assert.equal(trial.evaluationOutcome.metrics.cer, 0);
  assert.equal(trial.evaluationOutcome.metrics.wer, 0);
  assert.equal(trial.evaluationOutcome.metrics.missingSpeechRate, 0);
  assert.equal(trial.evaluationOutcome.metrics.hallucinatedSpeechRate, 0);
  assert.equal(typeof trial.evaluationOutcome.metrics.realTimeFactor, "number");
  assert(trial.evaluationOutcome.metrics.peakMemoryBytes > 0);
  assert.equal(completed.coverage.bySlice.speechStyle.MSA.succeeded, 1);
});

test("Owner operates workflow from Telegram adapter, tracks progress, and downloads result", async t => {
  const workflowPool = new Pool({ connectionString: process.env.DATABASE_URL });
  const workflows = createPostgresWorkflowRepository(workflowPool);
  const historicalDefinitionId = "019a0000-0000-7000-8000-000000000163";
  const historical = await workflows.publishDefinition({ id: historicalDefinitionId, revisionId: randomUUID(),
    commandId: randomUUID(), now: new Date(), displayName: "Historical Telegram OCR",
    definition: { name: "historical-telegram-ocr", inputs: { inputPdf: { mediaType: "application/pdf" } },
      steps: [{ id: "ocr", capability: "OcrScannedPdf", runOverride: { providerRevisionId: "019a0000-0000-7000-8000-000000000073", settings: {} },
        inputs: { inputArtifact: { from: "workflow_input", name: "inputPdf" } } },
        { id: "derive", capability: "DeriveMarkdown", checkpoint: true, dependsOn: ["ocr"],
          inputs: { inputArtifact: { from: "step_output", stepId: "ocr", outputName: "documentIr" } } }],
      outputs: { documentIr: { fromStepId: "ocr", fromOutputName: "documentIr", mediaType: "application/vnd.ppp.document-ir+json" },
        markdown: { fromStepId: "derive", fromOutputName: "markdown", mediaType: "text/markdown; charset=utf-8" } } } });
  const upgradeSql = await readFile(new URL("../../src/infrastructure/migrations/0056_retire_tesseract_runtime.sql", import.meta.url), "utf8");
  const upgradeClient = await workflowPool.connect();
  try {
    await upgradeClient.query("BEGIN");
    await upgradeClient.query(upgradeSql.slice(upgradeSql.indexOf("CREATE TEMP TABLE"), upgradeSql.indexOf("-- Revoked is final")));
    await upgradeClient.query(upgradeSql.slice(upgradeSql.indexOf("-- Append inside each saved workflow identity")));
    await upgradeClient.query("COMMIT");
  } catch (error) { await upgradeClient.query("ROLLBACK"); throw error; }
  finally { upgradeClient.release(); }
  const upgraded = await workflows.getDefinition(historicalDefinitionId);
  assert(upgraded);
  assert.deepEqual(upgraded.definition.steps[0]!.runOverride?.settings, {});
  t.after(() => workflowPool.end());

  const apiInternalUrl = process.env.API_INTERNAL_URL ?? (process.env.ACCEPTANCE_BASE_URL ? "http://api:3000" : "http://127.0.0.1:3000");
  const ownerUserId = 123456789;
  // Distinct deliveries across repeated tests against retained platform state;
  // duplicate processing inside this attempt still uses the same update ID.
  const updateBase = 100_000 + randomBytes(4).readUInt32BE(0) % 1_000_000_000;
  const deliveryUpdate = (sequence: number) => updateBase + sequence;

  class AcceptanceTelegramApiClient implements TelegramApiClient {
    public updates: TelegramUpdate[] = [];
    public sentMessages: { chatId: number; text: string; replyMarkup?: any }[] = [];
    public editedMessages: { chatId: number; messageId: number; text: string; replyMarkup?: any }[] = [];
    public sentDocuments: { chatId: number; document: Buffer; fileName: string; caption?: string | undefined }[] = [];
    public answeredCallbacks: { callbackQueryId: string; text?: string | undefined }[] = [];
    public files = new Map<string, { info: TelegramFileResult; buffer: Buffer }>();
    private nextMessageId = 1000;

    async getUpdates(): Promise<TelegramUpdate[]> {
      const list = [...this.updates];
      this.updates = [];
      return list;
    }

    async getFile(fileId: string): Promise<TelegramFileResult> {
      const file = this.files.get(fileId);
      if (!file) throw new Error("file_not_found");
      return file.info;
    }

    async downloadFile(filePath: string): Promise<Buffer> {
      for (const file of this.files.values()) {
        if (file.info.file_path === filePath) return file.buffer;
      }
      throw new Error("file_not_found");
    }

    async sendMessage(options: { chatId: number; text: string; replyMarkup?: any }): Promise<TelegramMessage> {
      this.sentMessages.push(options);
      return {
        message_id: ++this.nextMessageId,
        chat: { id: options.chatId, type: "private" },
        date: Math.floor(Date.now() / 1000),
        text: options.text,
      };
    }

    async editMessageText(options: { chatId: number; messageId: number; text: string; replyMarkup?: any }): Promise<TelegramMessage | boolean> {
      this.editedMessages.push(options);
      return true;
    }

    async sendDocument(options: { chatId: number; document: Buffer; fileName: string; caption?: string | undefined }): Promise<TelegramMessage> {
      this.sentDocuments.push(options);
      return {
        message_id: ++this.nextMessageId,
        chat: { id: options.chatId, type: "private" },
        date: Math.floor(Date.now() / 1000),
      };
    }

    async answerCallbackQuery(options: { callbackQueryId: string; text?: string | undefined }): Promise<boolean> {
      this.answeredCallbacks.push(options);
      return true;
    }
  }

  const telegramApi = new AcceptanceTelegramApiClient();
  const pdfBytes = await buildDocumentPdf();
  telegramApi.files.set("acceptance-tg-pdf-1", {
    info: {
      file_id: "acceptance-tg-pdf-1",
      file_unique_id: "u-tg-1",
      file_size: pdfBytes.length,
      file_path: "documents/acceptance-test.pdf",
    },
    buffer: pdfBytes,
  });

  const platform = new HttpPlatformClient({
    apiUrl: apiInternalUrl,
    clientCredential: process.env.TELEGRAM_CLIENT_CREDENTIAL ?? "local-telegram-development-credential",
  });

  const stateRedis = createRedisClient(process.env.REDIS_URL!);
  stateRedis.on("error", () => {});
  await stateRedis.connect();
  const prefix = `telegram:acceptance:${randomUUID()}:`;
  let stateStore = new RedisTelegramStateStore(stateRedis, prefix);
  let adapter = new TelegramAdapter({
    config: {
      ownerUserId,
      clientCredential: process.env.TELEGRAM_CLIENT_CREDENTIAL ?? "local-telegram-development-credential",
      clientInstanceId: process.env.TELEGRAM_CLIENT_INSTANCE_ID ?? "local-telegram-1",
      telegramApiBaseUrl: "https://api.telegram.org",
      apiInternalUrl,
      pollTimeoutSeconds: 1,
    },
    telegramApi,
    platform,
    stateStore,
    monitorIntervalMs: 500,
  });

  t.after(async () => {
    await adapter.stop();
    if (stateRedis.isOpen) {
      await stateRedis.del([`${prefix}last_update_id`, `${prefix}active_runs`]);
      await stateRedis.quit();
    }
  });
  await adapter.processUpdate({ update_id: deliveryUpdate(0), message: { message_id: deliveryUpdate(9), from: { id: ownerUserId + 1, is_bot: false, first_name: "Other" }, chat: { id: ownerUserId + 1, type: "private" }, date: 999, text: "/status" } });
  assert.match(telegramApi.sentMessages[0]!.text, /Access denied/);
  telegramApi.sentMessages.length = 0;

  // 1. Send /status command as authorized owner
  await adapter.processUpdate({
    update_id: deliveryUpdate(1),
    message: {
      message_id: deliveryUpdate(10),
      from: { id: ownerUserId, is_bot: false, first_name: "Owner" },
      chat: { id: ownerUserId, type: "private" },
      date: 1000,
      text: "/status",
    },
  });
  assert(telegramApi.sentMessages.length >= 1);
  assert.match(telegramApi.sentMessages[0]!.text, /Platform Status/);

  // 2. Send document to trigger PDF -> Markdown workflow
  await adapter.processUpdate({
    update_id: deliveryUpdate(2),
    message: {
      message_id: deliveryUpdate(11),
      from: { id: ownerUserId, is_bot: false, first_name: "Owner" },
      chat: { id: ownerUserId, type: "private" },
      date: 1001,
      document: {
        file_id: "acceptance-tg-pdf-1",
        file_unique_id: "u-tg-1",
        file_name: "acceptance-document.pdf",
        mime_type: "application/pdf",
        file_size: pdfBytes.length,
      },
    },
  });

  const tracked = (await stateStore.getActiveTrackings())[0];
  assert(tracked, "Upload must persist the run before advancing the cursor: " + JSON.stringify({ messages: telegramApi.sentMessages, edits: telegramApi.editedMessages }));
  assert.equal(await stateStore.getLastUpdateId(), deliveryUpdate(2));
  await adapter.processUpdate({ update_id: deliveryUpdate(2), message: { message_id: deliveryUpdate(11), from: { id: ownerUserId, is_bot: false, first_name: "Owner" }, chat: { id: ownerUserId, type: "private" }, date: 1001, document: { file_id: "acceptance-tg-pdf-1", file_unique_id: "u-tg-1", file_name: "acceptance-document.pdf", mime_type: "application/pdf", file_size: pdfBytes.length } } });
  assert.equal((await stateStore.getActiveTrackings()).length, 1);

  const callback = (updateId: number, action: string) => adapter.processUpdate({ update_id: updateId, callback_query: { id: `acceptance-${action}-${prefix}`, from: { id: ownerUserId, is_bot: false, first_name: "Owner" }, message: { message_id: tracked.messageId, chat: { id: ownerUserId, type: "private" }, date: 1002 }, data: `wf:${action}:${tracked.workflowRunId}` } });
  await callback(deliveryUpdate(3), "hold");
  assert.equal(telegramApi.answeredCallbacks.at(-1)!.text, "Command hold accepted");
  const holdDeadline = Date.now() + 30000;
  while ((await platform.getWorkflowRun(tracked.workflowRunId)).status !== "Held" && Date.now() < holdDeadline) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await platform.getWorkflowRun(tracked.workflowRunId)).status, "Held");
  await callback(deliveryUpdate(4), "resume");
  assert.equal(telegramApi.answeredCallbacks.at(-1)!.text, "Command resume accepted");

  // Reconnect Redis and rebuild a new adapter from durable presentation state and real Read Models.
  await adapter.stop();
  await stateRedis.quit();
  await stateRedis.connect();
  stateStore = new RedisTelegramStateStore(stateRedis, prefix);
  assert.equal(await stateStore.getLastUpdateId(), deliveryUpdate(4));
  adapter = new TelegramAdapter({ config: { ownerUserId, clientCredential: process.env.TELEGRAM_CLIENT_CREDENTIAL ?? "local-telegram-development-credential", clientInstanceId: process.env.TELEGRAM_CLIENT_INSTANCE_ID ?? "local-telegram-1", telegramApiBaseUrl: "https://api.telegram.org", apiInternalUrl, pollTimeoutSeconds: 1 }, telegramApi, platform: new HttpPlatformClient({ apiUrl: apiInternalUrl, clientCredential: process.env.TELEGRAM_CLIENT_CREDENTIAL ?? "local-telegram-development-credential" }), stateStore, monitorIntervalMs: 100 });
  await adapter.resumeStateOnStartup();

  // Wait for the workflow to complete and the result document to be sent
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && telegramApi.sentDocuments.length === 0) {
    await new Promise((r) => setTimeout(r, 500));
  }

  assert.equal(telegramApi.sentDocuments.length, 1, "Expected markdown result document to be delivered");
  assert.equal(telegramApi.sentDocuments[0]!.fileName, "workflow-result.md");
  readinessEvidence(t, { id: prefix, gateId: "live-channels", status: "Missing", details: {
    reason: "Telegram adapter uses the real Redis and Platform but a controlled Telegram transport",
    channel: "Telegram", transport: "Controlled", workflowRunId: tracked.workflowRunId,
    deliveredDocuments: telegramApi.sentDocuments.length,
  } });
  const markdownContent = telegramApi.sentDocuments[0]!.document.toString("utf8");
  assert.match(markdownContent, /Left column first/, "Digital PDF delivery must include fixture text, not only renderer comments");

  const completedRun = await platform.getWorkflowRun(tracked.workflowRunId);
  const outputId = completedRun.outputManifest!.outputs.markdown!;
  const artifact = await platform.getArtifact(outputId);
  const smallGrant = await platform.createDownloadGrant(outputId, `tg-acceptance-small-${prefix}`, 1);
  await assert.rejects(platform.downloadArtifact(smallGrant.id, smallGrant.token), error => error instanceof PlatformError && error.code === "invalid_download_grant");
  const grant = await platform.createDownloadGrant(outputId, `tg-acceptance-bound-${prefix}`, artifact.contentDescriptor!.sizeBytes);
  const webBaseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const webSession = await fetch(`${webBaseUrl}/api/owner/sessions`, { method: "POST", headers: { "idempotency-key": `tg-web-${prefix}` } });
  assert.equal(webSession.status, 201);
  const webCookie = webSession.headers.get("set-cookie")!.split(";", 1)[0]!;
  const wrongClient = await fetch(`${webBaseUrl}/api/downloads/${grant.id}`, { headers: { cookie: webCookie, "x-download-token": grant.token } });
  assert.equal(wrongClient.status, 401, "Download grants cannot cross Client Identities");
  const freshSession = new HttpPlatformClient({ apiUrl: apiInternalUrl, clientCredential: process.env.TELEGRAM_CLIENT_CREDENTIAL ?? "local-telegram-development-credential" });
  assert((await freshSession.downloadArtifact(grant.id, grant.token)).buffer.length > 0);
  await assert.rejects(freshSession.downloadArtifact(grant.id, grant.token), error => error instanceof PlatformError && error.code === "invalid_download_grant");

  // The same image-only PDF must warn in the digital path and contain actual text in OCR mode.
  const scannedPdf = await buildScannedPdf();
  telegramApi.files.set("acceptance-tg-scan", { info: { file_id: "acceptance-tg-scan", file_unique_id: "u-scan", file_path: "documents/scan.pdf" }, buffer: scannedPdf });
  const scannedUpdate = (updateId: number, caption?: string): TelegramUpdate => ({ update_id: updateId, message: { message_id: updateId + 10, from: { id: ownerUserId, is_bot: false, first_name: "Owner" }, chat: { id: ownerUserId, type: "private" }, date: 1003, ...(caption ? { caption } : {}), document: { file_id: "acceptance-tg-scan", file_unique_id: "u-scan", file_name: "scan.pdf", mime_type: "application/pdf", file_size: scannedPdf.length } } });
  const waitForDelivery = async (condition: () => boolean, timeoutMilliseconds = 120_000) => {
    const deadline = Date.now() + timeoutMilliseconds;
    while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 250));
    assert(condition(), "Expected a completed Telegram delivery within the OCR deadline");
  };
  await adapter.processUpdate(scannedUpdate(deliveryUpdate(5)));
  await waitForDelivery(() => telegramApi.sentMessages.some(message => message.text.includes("لم يُستخرج نص")));
  assert.equal(telegramApi.sentDocuments.length, 1, "Image-only digital extraction must not send a misleading text result");
  await adapter.processUpdate(scannedUpdate(deliveryUpdate(6), "/ocr"));
  await adapter.processUpdate(scannedUpdate(deliveryUpdate(6), "/ocr"));
  // Only OCR observation changes: the retained original workflow succeeded
  // after346873ms, beyond the digital-path120s observer. Processor budget stays unchanged.
  await waitForDelivery(() => telegramApi.sentDocuments.length === 2, 1_200_000);
  const ocrMarkdown = telegramApi.sentDocuments[1]!.document.toString("utf8");
  assert.match(ocrMarkdown, /PLATFORM OCR 2026/i, "OCR must preserve a complete fixture line, not one paragraph per word");
  assert.match(ocrMarkdown.normalize("NFKC"), /مرحبا|منصة|الشخصية/, "OCR must extract a recognizable Arabic word printed in the scanned fixture");
  assert.equal(await stateStore.getLastUpdateId(), deliveryUpdate(6));
  const unchanged = await workflows.getDefinition(historicalDefinitionId, historical.revision);
  assert.deepEqual(unchanged?.definition, historical.definition, "Old published workflow content must remain immutable");
  const currentOcrDefinition = await workflows.getDefinition(OCR_PDF_WORKFLOW_DEFINITION_ID);
  assert(currentOcrDefinition);
  assert.equal(currentOcrDefinition.id, historicalDefinitionId);
  assert.equal(currentOcrDefinition.revision, upgraded.revision);
  assert.equal(currentOcrDefinition.revision, historical.revision + 1);
  assert.equal(currentOcrDefinition.definition.steps[0]!.runOverride!.providerRevisionId, OCR_LAYOUT_PROVIDER_REVISION_ID);
  const executed = await workflowPool.query(`SELECT decision.provider_revision_id, binding.adapter_id
    FROM workflows.workflow_runs run JOIN workflows.workflow_step_instances step ON step.workflow_run_id=run.id
    JOIN workflows.workflow_step_generations generation ON generation.workflow_step_instance_id=step.id
    JOIN execution.selection_decisions decision ON decision.operation_run_id=generation.operation_run_id
    JOIN providers.capability_bindings binding ON binding.id=decision.capability_binding_id
    WHERE run.workflow_definition_revision_id=$1 AND binding.capability_id='OcrScannedPdf'`, [currentOcrDefinition.revisionId]);
  assert(executed.rows.length > 0);
  for (const row of executed.rows) {
    assert.equal(row.provider_revision_id, OCR_LAYOUT_PROVIDER_REVISION_ID);
    assert.equal(row.adapter_id, "surya-2-gguf");
  }


  await adapter.stop();
});


test("Telegram signed disclosure decisions use real Redis and Platform, survive interrupted dispatch, and appear in Web", async t => {
  const apiUrl = process.env.API_INTERNAL_URL ?? "http://api:3000";
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:8080";
  const ownerUserId = 123456789;
  const credential = process.env.TELEGRAM_CLIENT_CREDENTIAL ?? "local-telegram-development-credential";
  let platform = new HttpPlatformClient({ apiUrl, clientCredential: credential });
  const redis = createRedisClient(process.env.REDIS_URL!);
  redis.on("error", () => {});
  await redis.connect();
  const prefix = `telegram:disclosure-acceptance:${randomUUID()}:`;
  let stateStore = new RedisTelegramStateStore(redis, prefix);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const edits: { text: string; replyMarkup?: import("../../src/telegram/types.js").TelegramInlineKeyboardMarkup | undefined }[] = [];
  const answers: string[] = [];
  const telegram: TelegramApiClient = {
    getUpdates: async () => [], getFile: async () => { throw new Error("unused"); },
    downloadFile: async () => { throw new Error("unused"); },
    sendMessage: async options => ({ message_id: 501, chat: { id: options.chatId, type: "private" }, date: 1, text: options.text }),
    editMessageText: async options => {
      for (const row of options.replyMarkup?.inline_keyboard ?? []) for (const button of row) {
        if (button.callback_data) assert(Buffer.byteLength(button.callback_data) <= 64, "Telegram wire callback limit");
      }
      edits.push(options); return true;
    },
    sendDocument: async () => { throw new Error("unexpected delivery before approved execution"); },
    answerCallbackQuery: async options => { answers.push(options.text ?? ""); return true; },
  };
  const config = { ownerUserId, clientCredential: credential, clientInstanceId: "local-telegram-1",
    telegramApiBaseUrl: "https://api.telegram.org", apiInternalUrl: apiUrl, localWebUrl: baseUrl,
    pollTimeoutSeconds: 0 };
  let adapter = new TelegramAdapter({ config, telegramApi: telegram, platform, stateStore, monitorIntervalMs: 100 });
  t.after(async () => {
    await adapter.stop();
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length) await redis.del(keys);
    await redis.quit(); await pool.end();
  });
  const token = await platform.ensureSession();
  const request = async (path: string, body?: unknown) => {
    const response: Response = await fetch(`${apiUrl}${path}`, { method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": randomUUID() },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    assert(response.ok, await response.clone().text()); return response.json();
  };
  const pdf = buildPdf(1);
  const ingestion = await platform.createIngestionSession({ idempotencyKey: randomUUID(), mediaType: "application/pdf",
    byteSize: pdf.length, sha256: createHash("sha256").update(pdf).digest("hex"), filename: "telegram-disclosure.pdf" });
  await platform.uploadPayload(ingestion.id, pdf, randomUUID(), "application/pdf");
  await platform.finalizeIngestion(ingestion.id, randomUUID());
  const artifactId = await platform.waitForIngestion(ingestion.id, 60_000);
  const definitionId = randomUUID();
  await request("/workflow-definitions", { definitionId, displayName: "Telegram disclosure acceptance",
    definition: { name: "telegram-external-disclosure", inputs: { inputPdf: { mediaType: "application/pdf" } },
      steps: [{ id: "step-extract", capability: "ExtractDigitalPdf",
        runOverride: { providerRevisionId: "01990000-0000-7000-8000-0000000000c1", settings: {} },
        inputs: { inputArtifact: { from: "workflow_input", name: "inputPdf" } } }],
      outputs: { documentIr: { fromStepId: "step-extract", fromOutputName: "documentIr",
        mediaType: "application/vnd.ppp.document-ir+json" } } } });
  const createCard = async () => {
    const run = await platform.startWorkflowRun({ idempotencyKey: randomUUID(), workflowDefinitionId: definitionId,
      inputs: { inputPdf: artifactId } });
    let current = run;
    for (let i = 0; i < 50 && !current.stepInstances.some(s => s.operationRunId); i++) {
      await new Promise(resolve => setTimeout(resolve, 50)); current = await platform.getWorkflowRun(run.id);
    }
    const operationId = current.stepInstances.find(s => s.operationRunId)!.operationRunId!;
    await stateStore.saveActiveTracking({ workflowRunId: run.id, chatId: ownerUserId, messageId: 500,
      lastStatus: current.status, lastMessageUpdatedAt: Date.now() });
    const firstEdit = edits.length;
    await adapter.resumeStateOnStartup();
    await adapter.stop();
    const card = edits.slice(firstEdit).find(e => e.text.includes("طلب موافقة إفصاح خارجي"));
    assert(card, "Real AwaitingApproval operation must render its disclosure card");
    assert(card.text.includes(artifactId));
    assert(card.text.includes("operationRunId="));
    const buttons = card.replyMarkup!.inline_keyboard[0]!;
    return { operationId, workflowId: run.id, approve: buttons[0]!.callback_data!, reject: buttons[1]!.callback_data! };
  };
  const callback = (updateId: number, data: string): TelegramUpdate => ({ update_id: updateId,
    callback_query: { id: `acceptance-${updateId}`, from: { id: ownerUserId, is_bot: false, first_name: "Owner" },
      message: { message_id: 500, chat: { id: ownerUserId, type: "private" }, date: 1 }, data } });
  const jobs = async (id: string) => (await pool.query("SELECT id FROM execution.jobs WHERE operation_run_id = $1", [id])).rowCount;
  const webSession = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(webSession.status, 201);
  const cookie = webSession.headers.get("set-cookie")!.split(";", 1)[0]!;
  const webRead = async (id: string) => {
    const response: Response = await fetch(`${baseUrl}/api/operation-runs/${id}`, { headers: { cookie } });
    assert.equal(response.status, 200, await response.clone().text()); return response.json();
  };

  const rejected = await createCard();
  assert.equal(await jobs(rejected.operationId), 0);
  await adapter.processUpdate(callback(3000, rejected.reject)); await adapter.stop();
  assert.equal((await platform.getOperationRun(rejected.operationId)).status, "Cancelled");
  assert.equal((await webRead(rejected.operationId)).status, "Cancelled");
  assert.equal(await jobs(rejected.operationId), 0);
  await adapter.processUpdate(callback(3001, rejected.reject));
  assert.match(answers.at(-1)!, /تم استخدام/);

  const approved = await createCard();
  const parts = approved.approve.split(":"); parts[3] = "é".repeat(22);
  await adapter.processUpdate(callback(3002, parts.join(":")));
  assert.equal(await jobs(approved.operationId), 0);
  const claim = decodeDisclosureCallback(approved.approve)!;
  // Simulate termination after durable verification/claim but before HTTP dispatch.
  const pendingTicket = await stateStore.getDisclosureTicket(claim.ticketId);
  assert(pendingTicket);
  await stateStore.consumeDisclosureTicket(claim.ticketId, 3003);
  stateStore = new RedisTelegramStateStore(redis, prefix);
  platform = new HttpPlatformClient({ apiUrl, clientCredential: credential });
  assert.notEqual(await platform.ensureSession(), token, "Restart opens a fresh authenticated session");
  adapter = new TelegramAdapter({ config, telegramApi: telegram, platform, stateStore,
    clock: () => pendingTicket.expiresAt + 1 });
  await adapter.processUpdate(callback(3003, approved.approve)); await adapter.stop();
  assert.equal(await jobs(approved.operationId), 1);
  const visible = await webRead(approved.operationId);
  assert.notEqual(visible.status, "AwaitingApproval");
  assert.deepEqual(visible.allowedActions, [], "Web observes a Telegram run without acquiring mutation authority");
  // A separate click on the old reject button cannot cancel the approved run.
  adapter = new TelegramAdapter({ config, telegramApi: telegram, platform, stateStore });
  await adapter.processUpdate(callback(3004, approved.reject)); await adapter.stop();
  assert.match(answers.at(-1)!, /VersionConflict|جلسة/);
  assert.notEqual((await platform.getOperationRun(approved.operationId)).status, "Cancelled");
  await assert.rejects(platform.cancelOperationRun(approved.operationId, randomUUID(),
    "Owner rejected external disclosure plan via Telegram",
    { nonce: pendingTicket.nonce, expectedVersion: pendingTicket.expectedVersion }),
    error => error instanceof PlatformError && error.statusCode === 409);
  const webCancel = await fetch(`${baseUrl}/api/operation-runs/${approved.operationId}/cancellation-requests`, {
    method: "POST", headers: { cookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ reason: "Cannot mutate a foreign run" }) });
  assert.equal(webCancel.status, 404);
  const audit = await stateStore.getDisclosureAudits();
  for (const outcome of ["rejected", "replay_conflict", "tampered", "allowed"]) assert(audit.some(a => a.outcome === outcome));
  assert(!JSON.stringify(audit).includes(token));
  assert(!JSON.stringify(audit).includes(claim.sig));
  const bootstrap = createPostgresAccessRepository(pool);
  const instanceId = `t64-grant-${randomUUID()}`;
  const bootstrapInput = { displayName: "Restricted Web test", channelKind: "web", instanceId,
    clientCredential: `test-credential-${randomUUID()}`, grantedActions: ["OpenOwnerSession", "GetOperationRun", "ApproveDisclosurePlan"] as const,
    policyActions: ["OpenOwnerSession", "GetOperationRun", "ApproveDisclosurePlan"] as const,
    channelActions: ["OpenOwnerSession", "GetOperationRun", "ApproveDisclosurePlan"] as const, now: new Date(), createId: randomUUID };
  await bootstrap.bootstrapClientIdentity(bootstrapInput);
  await pool.query(`UPDATE security.authorization_grants SET granted_actions = ARRAY['OpenOwnerSession', 'GetOperationRun']::text[]
    WHERE client_identity_id IN (SELECT id FROM security.client_identities WHERE instance_id = $1)`, [instanceId]);
  await bootstrap.bootstrapClientIdentity(bootstrapInput);
  const restrictedClient = new HttpPlatformClient({ apiUrl, clientCredential: bootstrapInput.clientCredential });
  assert.equal((await restrictedClient.getOperationRun(rejected.operationId)).status, "Cancelled");
  await assert.rejects(restrictedClient.approveDisclosurePlan({ operationRunId: approved.operationId,
    nonce: pendingTicket.nonce, expectedVersion: pendingTicket.expectedVersion, idempotencyKey: randomUUID() }),
    error => error instanceof PlatformError && error.statusCode === 403);
  await pool.query(`UPDATE security.authorization_grants SET granted_actions = ARRAY['OpenOwnerSession']::text[]
    WHERE client_identity_id IN (SELECT id FROM security.client_identities WHERE instance_id = $1)`, [instanceId]);
  await assert.rejects(restrictedClient.getOperationRun(rejected.operationId),
    error => error instanceof PlatformError && error.statusCode === 403);
});

test("Telegram disclosure permission upgrade is scoped, audited once, and preserves later reductions", async t => {
  const apiUrl = process.env.API_INTERNAL_URL ?? "http://api:3000";
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  t.after(() => pool.end());
  const bootstrap = createPostgresAccessRepository(pool);
  const baseline = ["OpenOwnerSession", "GetClientCapabilities", "RequestOperationCancellation"] as const;
  const legacy = { displayName: "Legacy Telegram", channelKind: "telegram", instanceId: `legacy-${randomUUID()}`,
    clientCredential: `legacy-credential-${randomUUID()}`, grantedActions: baseline, policyActions: baseline,
    channelActions: baseline, now: new Date(), createId: randomUUID };
  const unrelatedWeb = { ...legacy, channelKind: "web", instanceId: `legacy-web-${randomUUID()}`,
    clientCredential: `legacy-web-credential-${randomUUID()}` };
  const narrowed = { ...legacy, instanceId: `narrowed-${randomUUID()}`,
    clientCredential: `narrowed-credential-${randomUUID()}`, grantedActions: ["OpenOwnerSession", "GetClientCapabilities"] as const };
  for (const input of [legacy, unrelatedWeb, narrowed]) await bootstrap.bootstrapClientIdentity(input);
  const client = new HttpPlatformClient({ apiUrl, clientCredential: legacy.clientCredential });
  assert(!(await client.getCapabilities()).includes("ApproveDisclosurePlan"));
  await pool.query(await readFile(new URL("../../src/infrastructure/migrations/0040_telegram_disclosure_approval.sql", import.meta.url), "utf8"));
  assert((await client.getCapabilities()).includes("ApproveDisclosurePlan"));
  for (const input of [unrelatedWeb, narrowed]) {
    const other = new HttpPlatformClient({ apiUrl, clientCredential: input.clientCredential });
    assert(!(await other.getCapabilities()).includes("ApproveDisclosurePlan"));
  }
  const audit = await pool.query(`SELECT event.id FROM control_plane.audit_events event
    JOIN security.client_identities identity ON identity.id = event.client_identity_id
    WHERE identity.instance_id = $1 AND event.cause_chain = ARRAY['migration:0040_telegram_disclosure_approval']::text[]`, [legacy.instanceId]);
  assert.equal(audit.rowCount, 1);
  await pool.query(`UPDATE security.authorization_grants SET granted_actions = array_remove(granted_actions, 'ApproveDisclosurePlan')
    WHERE client_identity_id IN (SELECT id FROM security.client_identities WHERE instance_id = $1)`, [legacy.instanceId]);
  await bootstrap.bootstrapClientIdentity({ ...legacy, grantedActions: [...baseline, "ApproveDisclosurePlan"] });
  assert(!(await client.getCapabilities()).includes("ApproveDisclosurePlan"));
});

test("Hermes operates within scoped authorization grant, executes operations, recommendations, and action requests, and fails forbidden actions closed", async (t) => {
  const apiUrl = process.env.API_INTERNAL_URL ?? "http://api:3000";
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });

  const credential = process.env.HERMES_CLIENT_CREDENTIAL ?? "local-hermes-development-credential";
  const instanceId = process.env.HERMES_CLIENT_INSTANCE_ID ?? "local-hermes-1";
  const client = new HttpHermesPlatformClient({ apiUrl, clientCredential: credential });

  // 1. Session and capabilities
  const sessionToken = await client.ensureSession();
  assert.ok(sessionToken, "Hermes opens an authenticated Owner session");

  const capabilities = await client.getCapabilities();
  assert.ok(capabilities.includes("StartOperationRun"));
  assert.ok(capabilities.includes("GetOperationRun"));
  assert.ok(capabilities.includes("StartWorkflowRun"));
  assert.ok(capabilities.includes("GetWorkflowRun"));
  assert.ok(capabilities.includes("CreateDownloadGrant"));
  assert.ok(capabilities.includes("DownloadArtifact"));
  assert.ok(capabilities.includes("CreateSelectionRecommendation"));
  assert.ok(capabilities.includes("CreateOwnerActionRequest"));

  // Strictly excluded from Hermes grant
  assert.ok(!capabilities.includes("ApproveDisclosurePlan"), "Hermes must not possess ApproveDisclosurePlan");
  assert.ok(!capabilities.includes("SetOwnerDefault"), "Hermes must not possess SetOwnerDefault");
  assert.ok(!capabilities.includes("ApplyOwnerPromotion"), "Hermes must not possess ApplyOwnerPromotion");

  // 2. Hermes adapter execution via transport
  const transport = new TestHermesTransport();
  const adapter = new HermesAdapter({
    config: {
      clientCredential: credential,
      clientInstanceId: instanceId,
      apiInternalUrl: apiUrl,
      pollIntervalMs: 50,
      requestTimeoutMs: 30000,
    },
    platform: client,
    transport,
  });

  // Execute an operation run
  const artifactResult = await pool.query<{ id: string }>(
    `SELECT artifact.id FROM artifacts.artifacts artifact JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id WHERE artifact.disposition = 'Available' AND descriptor.media_type = 'application/pdf' ORDER BY artifact.created_at DESC LIMIT 1`,
  );
  const artifactId = artifactResult.rows[0]?.id;
  assert.ok(artifactId, "Expected at least one available artifact in the platform");

  const opTaskOutcome = await adapter.processTask({
    kind: "run_operation",
    taskId: `acceptance-hermes-op-${randomUUID()}`,
    ownerRequestId: randomUUID(),
    capability: "ExtractDigitalPdf",
    artifactId,
    parameters: {},
  });
  assert.equal(opTaskOutcome.status, "succeeded");
  assert.ok((opTaskOutcome.data as { id?: string })?.id);
  const operationId = (opTaskOutcome.data as { id: string }).id;
  const rootId = randomUUID(), ownerRequestId = randomUUID(), triggerId = randomUUID();
  // Exercise the shipped executable through its actual local transport, using real HTTP/Postgres.
  const runtime = spawn(process.execPath, ["dist/src/hermes/main.js"], {
    env: { ...process.env, API_INTERNAL_URL: apiUrl, HERMES_CLIENT_CREDENTIAL: credential },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => { if (runtime.exitCode === null) runtime.kill(); });
  let runtimeOutput = "", runtimeError = "";
  runtime.stdout.on("data", chunk => { runtimeOutput += String(chunk); });
  runtime.stderr.on("data", chunk => { runtimeError += String(chunk); });
  const runtimeExit = new Promise<number | null>((resolve, reject) => {
    runtime.once("error", reject); runtime.once("exit", resolve);
  });
  runtime.stdin.end(JSON.stringify({ kind: "get_operation", taskId: randomUUID(), ownerRequestId,
    correlationId: rootId, causationId: triggerId, causeChain: [rootId], operationRunId: operationId }) + "\n");
  assert.equal(await runtimeExit, 0, runtimeError);
  const runtimeOutcome = JSON.parse(runtimeOutput);
  assert.equal(runtimeOutcome.status, "succeeded", runtimeOutput);
  assert.equal(runtimeOutcome.data.id, operationId);
  const causalAudit = await pool.query<{ cause_chain: string[] }>(
    `SELECT cause_chain FROM control_plane.audit_events WHERE cause_chain[1] = $1 AND action = 'GetOperationRun'`, [rootId]);
  assert.ok(causalAudit.rows.some(row => row.cause_chain[1] === ownerRequestId && row.cause_chain[2] === triggerId));
  const download = await adapter.processTask({ kind: "download_artifact", taskId: randomUUID(),
    ownerRequestId: randomUUID(), artifactId, maximumBytes: 50 * 1024 * 1024 });
  assert.equal(download.status, "succeeded", JSON.stringify(download));
  const downloaded = download.data as { contentBase64: string; byteSize: number; grantReceipt: Record<string, unknown> };
  assert.equal(Buffer.from(downloaded.contentBase64, "base64").length, downloaded.byteSize);
  assert.equal("token" in downloaded.grantReceipt, false);
  const artifactView = await client.getArtifact(artifactId);
  assert.equal(createHash("sha256").update(Buffer.from(downloaded.contentBase64, "base64")).digest("hex"), artifactView.contentDescriptor!.sha256);
  const eventOutcome = await adapter.processTask({ kind: "get_operation_events", taskId: randomUUID(),
    ownerRequestId: randomUUID(), operationRunId: operationId, afterSequence: 0 });
  assert.equal(eventOutcome.status, "succeeded", JSON.stringify(eventOutcome));
  const eventData = eventOutcome.data as { cursor: number; events: { sequence: number }[] };
  assert.ok(eventData.events.length > 0);
  const nextEvents = await client.getOperationEvents(operationId, eventData.cursor);
  assert.ok(nextEvents.events.every(event => event.sequence > eventData.cursor));


  // A real external-provider override must wait for the Owner; Hermes only proposes review.
  const disclosureOutcome = await adapter.processTask({ kind: "run_operation", taskId: randomUUID(),
    ownerRequestId: randomUUID(), capability: "ExtractDigitalPdf", artifactId,
    runOverride: { providerRevisionId: "01990000-0000-7000-8000-0000000000c1", settings: {} } });
  assert.equal(disclosureOutcome.status, "awaiting_approval", JSON.stringify(disclosureOutcome));
  const disclosureRun = disclosureOutcome.data as { id: string; status: string };
  assert.equal(disclosureRun.status, "AwaitingApproval");
  assert.ok((await client.listOwnerActionRequests()).some(request => request.actionType === "ApproveDisclosurePlan"
    && request.targetResource === `operation_runs/${disclosureRun.id}`));
  const cancelDisclosure = await adapter.processTask({ kind: "cancel_operation", taskId: randomUUID(),
    ownerRequestId: randomUUID(), operationRunId: disclosureRun.id, reason: "Owner cancelled pending disclosure" });
  assert.equal(cancelDisclosure.status, "succeeded", JSON.stringify(cancelDisclosure));
  assert.equal((await client.getOperationRun(disclosureRun.id)).status, "Cancelled");

  // 3. Selection Recommendation creation
  const expRow = await pool.query<{ id: string }>(
    `SELECT id FROM experiments.experiments WHERE status = 'Completed' ORDER BY completed_at DESC LIMIT 1`,
  );
  assert.ok(expRow.rows[0], "Completed experiment exists in platform");
  const expId = expRow.rows[0].id;

  const trialRow = await pool.query<{ id: string; variant_id: string; artifact_id: string; case_id: string }>(
    `SELECT id, variant_id, case_id, (execution_outcome->'outputArtifacts'->0->>'artifactId') as artifact_id
     FROM experiments.trials
     WHERE experiment_id = $1 AND status = 'Succeeded' AND execution_outcome->'outputArtifacts' IS NOT NULL
     LIMIT 1`,
    [expId],
  );
  assert.ok(trialRow.rows[0], "Succeeded trial exists in completed experiment");
  const { id: trialId, variant_id: variantId, artifact_id: recArtifactId, case_id: caseId } = trialRow.rows[0];

  t.after(async () => {
    try {
      await pool.query(`DELETE FROM experiments.selection_recommendations WHERE experiment_id = $1`, [expId]);
    } finally {
      await pool.end();
    }
  });

  const recommendationTask: HermesTask = {
    kind: "create_recommendation",
    taskId: `acceptance-rec-${randomUUID()}`,
    ownerRequestId: randomUUID(),
    experimentId: expId,
    candidateResultId: variantId,
    variantId,
    artifactId: recArtifactId,
    trialId,
    caseId,
    targetPurpose: "experiment_selection",
    reason: "Demonstrated lowest error rate in automated acceptance run",
    metrics: { accuracy: 0.99 },
    confidence: 0.99,
    notes: "Verified by Hermes agent",
  };
  const recOutcome = await adapter.processTask(recommendationTask);
  assert.equal(recOutcome.status, "succeeded");
  const mismatchedCase = await adapter.processTask({ ...recommendationTask, taskId: randomUUID(),
    caseId: "case-that-did-not-produce-this-artifact" });
  assert.equal(mismatchedCase.status, "failed");
  assert.equal(mismatchedCase.error?.code, "invalid_artifact");

  const recommendations = await client.getSelectionRecommendations(expId);
  assert.equal(recommendations.length, 1);
  assert.equal(recommendations[0]?.variantId, variantId);
  assert.equal(recommendations[0]?.reason, "Demonstrated lowest error rate in automated acceptance run");
  const recommendationResult = recOutcome.data as { id: string; caseId: string; commandReceipt: { resource: { id: string; queryHref: string } } };
  assert.equal(recommendationResult.commandReceipt.resource.id, recommendationResult.id);
  const receiptResponse = await fetch(`${apiUrl}${recommendationResult.commandReceipt.resource.queryHref}`, {
    headers: { authorization: `Bearer ${sessionToken}` },
  });
  assert.equal(receiptResponse.status, 200);
  assert.equal((await receiptResponse.json() as { id: string }).id, recommendationResult.id);
  assert.equal(recommendations[0]?.caseId, recommendationResult.caseId);
  // Simulate loss of receipt completion after successful durable insertion.
  await pool.query(`UPDATE control_plane.command_receipts SET result = NULL
    WHERE resource_id = $1 AND command_type = 'CreateSelectionRecommendation'`, [recommendationResult.id]);
  const replayedRecommendation = await adapter.processTask(recommendationTask);
  assert.equal(replayedRecommendation.status, "succeeded");
  assert.equal((replayedRecommendation.data as { id: string }).id, recommendationResult.id);
  assert.equal((await client.getSelectionRecommendations(expId)).length, 1);


  // 4. Owner Action Request creation
  const actionOutcome = await adapter.processTask({
    kind: "create_owner_action_request",
    taskId: `acceptance-oar-${randomUUID()}`,
    ownerRequestId: randomUUID(),
    title: "Promote Variant",
    description: "Recommend promoting variant-acceptance-1 to owner default",
    actionType: "SetOwnerDefault",
    targetResource: { type: "experiments", id: expId },
    proposedPayload: { defaultVariant: "variant-acceptance-1" },
    reason: "Performance threshold exceeded",
  });
  assert.equal(actionOutcome.status, "succeeded");
  const requests = await client.listOwnerActionRequests();
  const createdReq = requests.find((r) => r.targetResource === `experiments/${expId}`);
  assert.ok(createdReq);
  assert.equal(createdReq.actionType, "SetOwnerDefault");
  assert.equal(createdReq.status, "PendingOwnerReview");

  // 5. Forbidden actions fail closed with 403 Forbidden
  await assert.rejects(
    client.approveDisclosurePlan({
      operationRunId: randomUUID(),
      nonce: randomUUID(),
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    }),
    (err: any) => err.statusCode === 403 || err.code === "action_not_authorized",
  );

  // 6. In-flight grant narrowing immediately fails subsequent tasks
  const bootstrap = createPostgresAccessRepository(pool);
  const testInstanceId = `hermes-narrow-${randomUUID()}`;
  const testCredential = `cred-${randomUUID()}`;
  await bootstrap.bootstrapClientIdentity({
    displayName: "Hermes Narrow Test",
    channelKind: "hermes",
    instanceId: testInstanceId,
    clientCredential: testCredential,
    grantedActions: hermesActions,
    policyActions: hermesActions,
    channelActions: hermesActions,
    now: new Date(),
    createId: randomUUID,
  });

  const testClient = new HttpHermesPlatformClient({ apiUrl, clientCredential: testCredential });
  const testAdapter = new HermesAdapter({
    config: {
      clientCredential: testCredential,
      clientInstanceId: testInstanceId,
      apiInternalUrl: apiUrl,
      pollIntervalMs: 50,
      requestTimeoutMs: 30000,
    },
    platform: testClient,
    transport: new TestHermesTransport(),
  });

  await testClient.ensureSession();
  await assert.rejects(testClient.getOperationRun(operationId));
  // Narrow grant in database
  await pool.query(
    `UPDATE security.authorization_grants SET granted_actions = array_remove(granted_actions, 'CreateSelectionRecommendation')
     WHERE client_identity_id IN (SELECT id FROM security.client_identities WHERE instance_id = $1)`,
    [testInstanceId],
  );

  const narrowedOutcome = await testAdapter.processTask({
    kind: "create_recommendation",
    taskId: `acceptance-narrow-${randomUUID()}`,
    ownerRequestId: randomUUID(),
    experimentId: expId,
    candidateResultId: "variant-x",
    reason: "Should be rejected",
  });
  assert.equal(narrowedOutcome.status, "rejected");

  // The migration itself must never add back explicitly removed permissions.
  await pool.query(await readFile(new URL("../../src/infrastructure/migrations/0041_hermes_client_grant.sql", import.meta.url), "utf8"));
  assert.ok(!(await testClient.getCapabilities()).includes("CreateSelectionRecommendation"));

  // Restart does not restore narrowed action
  await bootstrap.bootstrapClientIdentity({
    displayName: "Hermes Narrow Test",
    channelKind: "hermes",
    instanceId: testInstanceId,
    clientCredential: testCredential,
    grantedActions: hermesActions,
    policyActions: hermesActions,
    channelActions: hermesActions,
    now: new Date(),
    createId: randomUUID,
  });
  // Upgrade a database that had already applied the original Gemini 0041 schema.
  const repairMigration = await readFile(new URL("../../src/infrastructure/migrations/0042_hermes_review_repairs.sql", import.meta.url), "utf8");
  const upgradeConnection = await pool.connect();
  try {
    await upgradeConnection.query("BEGIN");
    await upgradeConnection.query("ALTER TABLE experiments.selection_recommendations DROP COLUMN case_id");
    await upgradeConnection.query(repairMigration);
    const upgradedColumn = await upgradeConnection.query(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'experiments' AND table_name = 'selection_recommendations' AND column_name = 'case_id'`);
    assert.equal(upgradedColumn.rowCount, 1);
  } finally {
    await upgradeConnection.query("ROLLBACK"); upgradeConnection.release();
  }
  // Project the declared factory contract back to 0041: remove later actions,
  // including Manual Review. Live identities may also carry promotion overrides.
  const legacyOwnerActions = factoryWebActions.filter(action => !["PinArtifact", "UnpinArtifact", "GetArtifactDisplay", "UpdateArtifactDisplay", "HoldOperation", "ResumeOperation", "GetSelectionRecommendation", "GetOwnerActionRequest", "CreateBackup", "GetBackup", "ListBackups", "RestoreBackup", "GetRestore", "ListRestores", "RepairArtifact", "CreateManualReview", "GetManualReview", "RecordManualJudgment"].includes(action));
  const ownerReaders: HttpHermesPlatformClient[] = [];
  for (const narrowed of [false, true]) {
    const readerCredential = `owner-reader-${randomUUID()}`;
    const actions = narrowed ? legacyOwnerActions.filter(action => action !== "StartOperationRun") : legacyOwnerActions;
    await bootstrap.bootstrapClientIdentity({ displayName: "Legacy Owner reader", channelKind: "web",
      instanceId: `owner-reader-${randomUUID()}`, clientCredential: readerCredential,
      grantedActions: actions, policyActions: actions, channelActions: actions, now: new Date(), createId: randomUUID });
    ownerReaders.push(new HttpHermesPlatformClient({ apiUrl, clientCredential: readerCredential }));
  }
  await pool.query(repairMigration);
  assert.ok((await ownerReaders[0]!.getCapabilities()).includes("GetOwnerActionRequest"));
  assert.ok(!(await ownerReaders[1]!.getCapabilities()).includes("GetOwnerActionRequest"));
  assert.equal((await ownerReaders[0]!.getOwnerActionRequest(createdReq.id)).id, createdReq.id);
  const reCapabilities = await testClient.getCapabilities();
  assert.ok(!reCapabilities.includes("CreateSelectionRecommendation"), "Restart must not restore narrowed action");
  // Even a mistakenly broad database grant cannot turn Hermes into an Owner authority.
  for (const table of ["security.authorization_grants", "security.authorization_policies", "security.client_identities"]) {
    const field = table.endsWith("authorization_grants") ? "granted_actions" : table.endsWith("authorization_policies") ? "allowed_actions" : "channel_actions";
    const predicate = table.endsWith("client_identities") ? "instance_id = $1" : "client_identity_id IN (SELECT id FROM security.client_identities WHERE instance_id = $1)";
    await pool.query(`UPDATE ${table} SET ${field} = array_append(${field}, 'ApproveDisclosurePlan') WHERE ${predicate}`, [testInstanceId]);
  }
  assert.ok(!(await testClient.getCapabilities()).includes("ApproveDisclosurePlan"));
  await assert.rejects(testClient.approveDisclosurePlan({ operationRunId: operationId, nonce: randomUUID(),
    expectedVersion: 1, idempotencyKey: randomUUID() }), (error: unknown) => (error as { statusCode: number }).statusCode === 403);
  // Revocation affects already-open sessions and does not recover at bootstrap.
  await pool.query(`UPDATE security.authorization_grants SET revoked_at = now()
    WHERE client_identity_id IN (SELECT id FROM security.client_identities WHERE instance_id = $1)`, [testInstanceId]);
  await assert.rejects(testClient.getCapabilities(), (error: unknown) => (error as { statusCode: number }).statusCode === 401);

});


test("Hermes MCP executable exposes the scoped channel and verifies downloads against the real Platform", async t => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://web:8080";
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  t.after(() => pool.end());
  const ownerRequestId = randomUUID();
  const session = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(session.status, 201);
  const cookie = session.headers.get("set-cookie")?.split(";", 1)[0];
  assert(cookie);
  const pdf = buildPdf(1, `mcp-fresh-${ownerRequestId}`);
  const ingested = await ingestPdf({ baseUrl, sessionCookie: cookie, journeyId: ownerRequestId, name: "mcp.pdf", pdf });
  const downloadRoot = await mkdtemp(join(tmpdir(), "hermes-mcp-acceptance-"));
  t.after(() => rm(downloadRoot, { recursive: true, force: true }));
  // A dedicated identity lets us narrow/revoke a live MCP session without changing other clients.
  const instanceId = `mcp-acceptance-${ownerRequestId}`;
  const credential = `mcp-credential-${randomUUID()}`;
  await createPostgresAccessRepository(pool).bootstrapClientIdentity({ displayName: "Hermes MCP acceptance", channelKind: "hermes",
    instanceId, clientCredential: credential, grantedActions: hermesActions, policyActions: hermesActions,
    channelActions: hermesActions, now: new Date(), createId: randomUUID });
  const client = new McpClient({ name: "hermes-real-channel-acceptance", version: "1" });
  const transport = new McpStdioTransport({ command: process.execPath, args: ["dist/src/hermes/mcp-main.js"],
    env: Object.fromEntries(Object.entries({ ...process.env, HERMES_CLIENT_CREDENTIAL: credential,
      HERMES_MCP_DOWNLOAD_ROOT: downloadRoot, HERMES_MCP_PUBLIC_DOWNLOAD_ROOT: "/owner/downloads" }).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", chunk => { stderr += String(chunk); });
  t.after(() => client.close());
  await client.connect(transport);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(tool => tool.name), ["platform_task"]);
  assert.equal(JSON.stringify(listed).includes(credential), false);
  async function invoke(task: Record<string, unknown>, taskId = randomUUID(), rejected = false): Promise<HermesTaskOutcome> {
    const result = await client.callTool({ name: "platform_task", arguments: { task, task_id: taskId, owner_request_id: ownerRequestId } });
    assert.equal(result.isError, rejected, JSON.stringify(result));
    const text = (result.content as { type: string; text: string }[])[0]!;
    assert.equal(text.type, "text");
    assert.equal(text.text.includes(credential), false);
    return JSON.parse(text.text) as HermesTaskOutcome;
  }
  await invoke({ kind: "approve_disclosure_plan" }, randomUUID(), true);
  const startKey = randomUUID();
  let operation = (await invoke({ kind: "run_operation", capability: "InspectPdf", artifactId: ingested.artifact.id }, startKey)).data as OperationRunView;
  const replay = (await invoke({ kind: "run_operation", capability: "InspectPdf", artifactId: ingested.artifact.id }, startKey)).data as OperationRunView;
  assert.equal(replay.id, operation.id);
  const deadline = Date.now() + 60_000;
  while (["Queued", "Running"].includes(operation.status) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 200));
    operation = (await invoke({ kind: "get_operation", operationRunId: operation.id })).data as OperationRunView;
  }
  assert.equal(operation.status, "Succeeded", JSON.stringify(operation));
  assert.notEqual(operation.resultSource?.kind, "ResultCache", "A unique PDF exercises actual Worker execution");
  const events = (await invoke({ kind: "get_operation_events", operationRunId: operation.id, afterSequence: 0 })).data as { cursor: number; events: { sequence: number }[] };
  assert.ok(events.events.length > 0);
  const followed = (await invoke({ kind: "get_operation_events", operationRunId: operation.id, afterSequence: events.cursor })).data as typeof events;
  assert.ok(followed.events.every(event => event.sequence > events.cursor));
  const outputId = operation.outputManifest!.outputs.inspection![0]!;
  const downloadKey = randomUUID();
  const downloaded = await invoke({ kind: "download_artifact", artifactId: outputId }, downloadKey);
  const data = downloaded.data as { localPath: string; sha256: string; byteSize: number; grantReceipt: Record<string, unknown> };
  assert.equal("contentBase64" in (downloaded.data as object), false);
  assert.equal("token" in data.grantReceipt, false);
  assert.ok(data.localPath.startsWith("/owner/downloads/"));
  const saved = await readFile(join(downloadRoot, data.localPath.split("/").at(-1)!));
  assert.equal(createHash("sha256").update(saved).digest("hex"), data.sha256);
  assert.equal(saved.length, data.byteSize);
  const descriptor = await new HttpHermesPlatformClient({ apiUrl: process.env.API_INTERNAL_URL!, clientCredential: credential }).getArtifact(outputId);
  assert.equal(data.sha256, descriptor.contentDescriptor!.sha256);
  assert.equal(JSON.parse(saved.toString()).pageCount, 1);
  const retriedDownload = (await invoke({ kind: "download_artifact", artifactId: outputId }, downloadKey)).data as typeof data;
  assert.equal(retriedDownload.localPath, data.localPath);
  assert.equal(retriedDownload.sha256, data.sha256);
  // A fresh transfer rechecks DownloadArtifact, even when a verified file is already saved.
  await pool.query(`UPDATE security.authorization_grants SET granted_actions = array_remove(granted_actions, 'DownloadArtifact')
    WHERE client_identity_id IN (SELECT id FROM security.client_identities WHERE instance_id = $1)`, [instanceId]);
  await invoke({ kind: "download_artifact", artifactId: outputId }, downloadKey, true);
  const proposed = (await invoke({ kind: "create_owner_action_request", actionType: "ReviewInspectionResult",
    title: "Review inspection", description: "Owner reviews the inspected PDF", reason: "Explicit Owner request",
    targetResource: { type: "OperationRun", id: operation.id } })).data as OwnerActionRequestRecord;
  assert.equal(proposed.status, "PendingOwnerReview");
  const readBack = (await invoke({ kind: "get_owner_action_request", requestId: proposed.id })).data as OwnerActionRequestRecord;
  assert.equal(readBack.id, proposed.id);
  const ownerRead = await fetch(`${baseUrl}/api/owner-action-requests/${proposed.id}`, { headers: { cookie } });
  assert.equal(ownerRead.status, 200);
  assert.equal((await ownerRead.json()).id, proposed.id);
  const causal = await pool.query<{ channel_kind: string; action: string }>(`SELECT identity.channel_kind, audit.action
    FROM control_plane.audit_events audit JOIN security.client_identities identity ON identity.id = audit.client_identity_id
    WHERE identity.instance_id = $1 AND audit.cause_chain[1] = $2`, [instanceId, ownerRequestId]);
  assert.ok(causal.rows.some(row => row.action === "StartOperationRun" && row.channel_kind === "hermes"));
  assert.ok(causal.rows.some(row => row.action === "CreateOwnerActionRequest" && row.channel_kind === "hermes"));
  await pool.query(`UPDATE security.authorization_grants SET granted_actions = array_remove(granted_actions, 'StartOperationRun')
    WHERE client_identity_id IN (SELECT id FROM security.client_identities WHERE instance_id = $1)`, [instanceId]);
  const denied = await invoke({ kind: "run_operation", capability: "InspectPdf", artifactId: ingested.artifact.id }, randomUUID(), true);
  assert.equal(denied.status, "rejected");
  await pool.query(`UPDATE security.authorization_grants SET revoked_at = now()
    WHERE client_identity_id IN (SELECT id FROM security.client_identities WHERE instance_id = $1)`, [instanceId]);
  await invoke({ kind: "get_operation", operationRunId: operation.id }, randomUUID(), true);
  assert.equal(stderr.includes(credential), false);
});

test("Owner executes verified consistent backup with pinned payloads, manifest integrity, and secret security", async (t) => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://web:8080";
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  t.after(async () => {
    try {
      await pool.query("DELETE FROM security.encrypted_secrets WHERE name = 'azure-di-primary'");
      await pool.query("DELETE FROM artifacts.deletion_events WHERE id = $1", ["9007199254740993"]);
    } finally {
      await pool.end();
    }
  });

  const journeyId = randomUUID();
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);

  // Ingest a PDF to guarantee active payload
  const pdf = buildPdf(1, `backup-acceptance-${journeyId}`);
  const ingested = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId,
    name: "backup-test.pdf",
    pdf,
  });
  const expectedSha256 = createHash("sha256").update(pdf).digest("hex");

  // 1. Unauthenticated request fails with 401
  const unauth = await fetch(`${baseUrl}/api/backups`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(unauth.status, 401);

  // 2. Hermes caller cannot create or get backups (403)
  const hermesCredential = `hermes-acceptance-${randomUUID()}`;
  await createPostgresAccessRepository(pool).bootstrapClientIdentity({
    displayName: "Hermes Backup Boundary",
    channelKind: "hermes",
    instanceId: `hermes-backup-${randomUUID()}`,
    clientCredential: hermesCredential,
    grantedActions: hermesActions,
    policyActions: hermesActions,
    channelActions: hermesActions,
    now: new Date(),
    createId: randomUUID,
  });
  const hermesClient = new HttpHermesPlatformClient({
    apiUrl: process.env.API_INTERNAL_URL ?? "http://api:8081",
    clientCredential: hermesCredential,
  });
  const hermesCaps = await hermesClient.getCapabilities();
  assert.equal(hermesCaps.includes("CreateBackup"), false);
  assert.equal(hermesCaps.includes("GetBackup"), false);
  assert.equal(hermesCaps.includes("ListBackups"), false);

  const hermesSessionResponse = await fetch(`${process.env.API_INTERNAL_URL!}/owner/sessions`, { method: "POST",
    headers: { authorization: `ClientCredential ${hermesCredential}`, "idempotency-key": randomUUID() } });
  assert.equal(hermesSessionResponse.status, 201);
  const hermesSession = await hermesSessionResponse.json();
  for (const method of ["POST", "GET"]) {
    const denied = await fetch(`${process.env.API_INTERNAL_URL!}/backups`, { method,
      headers: { authorization: `Bearer ${hermesSession.sessionToken}`, "idempotency-key": randomUUID(), "content-type": "application/json" },
      ...(method === "POST" ? { body: "{}" } : {}) });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, "action_not_authorized");
  }

  const ownerIdentity = (await pool.query<{ client_identity_id: string }>("SELECT client_identity_id FROM ingestion.requests WHERE artifact_id = $1", [ingested.artifact.id])).rows[0]!.client_identity_id;
  const exactAuditId = "9007199254740993";
  await pool.query(`INSERT INTO artifacts.deletion_events (id, artifact_id, client_identity_id, stage, reason, created_at)
    OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, 'Restored', 'Backup precision fixture', '2026-10-02T00:00:00.123456Z')`, [exactAuditId, ingested.artifact.id, ownerIdentity]);

  // 3. Trigger verified backup via Owner session
  const backupKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const plaintextSecret = `backup-secret-${journeyId}`;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(backupKey, "hex"), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintextSecret, "utf8"), cipher.final()]);
  const envelope = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
  await pool.query(`INSERT INTO security.encrypted_secrets (name, ciphertext_envelope, created_at, updated_at)
    VALUES ('azure-di-primary', $1, '2026-10-02T00:00:00.123456Z', now()) ON CONFLICT (name) DO UPDATE SET ciphertext_envelope = EXCLUDED.ciphertext_envelope`, [envelope]);
  const createResponse = await fetch(`${baseUrl}/api/backups`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-backup-${journeyId}`,
    },
    body: JSON.stringify({ recoveryKey: backupKey }),
  });
  const createText = await createResponse.text();
  assert.equal(createResponse.status, 201, `Create backup failed: ${createText}`);
  const createBody = JSON.parse(createText);
  const backupRecord = createBody.backup;
  assert(backupRecord);
  assert.equal(backupRecord.status, "Completed");
  assert.equal(backupRecord.verificationStatus, "Passed");
  assert.equal(backupRecord.databaseSchemaVersion, expectedDatabaseSchemaVersion);
  assert.equal(backupRecord.applicationVersion, "0.1.0");
  assert(backupRecord.payloadsCount >= 1);
  assert(backupRecord.totalSizeBytes > 0);

  // 4. List backups via Owner session
  const listResponse = await fetch(`${baseUrl}/api/backups`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(listResponse.status, 200);
  const listBody = await listResponse.json();
  assert(Array.isArray(listBody.backups));
  assert.ok(listBody.backups.some((b: any) => b.id === backupRecord.id));

  // 5. Get backup by ID via Owner session
  const getResponse = await fetch(`${baseUrl}/api/backups/${backupRecord.id}`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(getResponse.status, 200);
  const getBody = await getResponse.json();
  assert.equal(getBody.id, backupRecord.id);
  assert.equal(getBody.status, "Completed");
  assert.equal(getBody.verificationStatus, "Passed");

  // 6. Verify filesystem layout and manifest on disk
  const backupDir = backupRecord.backupDirectory;
  const manifestRaw = await readFile(join(backupDir, "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.schemaVersion, "backup-manifest-v1");
  assert.equal(manifest.databaseSchemaVersion, expectedDatabaseSchemaVersion);
  assert.equal(manifest.status, "Completed");
  assert.equal(manifest.verification?.status, "Passed");
  assert.equal(manifest.secrets.plaintextKeyIncluded, false);
  assert.equal(manifest.secrets.recoveryPolicy, "owner_managed_key");

  // Recovery key and secrets must NEVER appear in manifest or disk files
  assert.equal(manifestRaw.includes(backupKey), false);

  // Relational database snapshot files exist
  assert.ok(await stat(join(backupDir, "database", "snapshot.sql")));
  assert.ok(await stat(join(backupDir, "database", "tables.json")));

  // Encrypted secrets exist
  assert.ok(await stat(join(backupDir, "secrets", "encrypted-secrets.json")));

  // Ingested payload exists in backup
  assert.ok(manifest.payloads.some((p: any) => p.sha256 === expectedSha256));

  // Excluded subsystems (redis, celery, qdrant, staging) are NOT present
  const filesOnDisk = await readdir(backupDir);
  for (const forbidden of ["redis", "celery", "qdrant", "staging", "quarantine", "worker-tmp"]) {
    assert.equal(filesOnDisk.includes(forbidden), false);
  }

  assert.equal(manifest.secrets.secretsCount, 1);
  const secretsData = JSON.parse(await readFile(join(backupDir, "secrets/encrypted-secrets.json"), "utf8"));
  assert.equal(secretsData.secrets[0].envelopeBase64, envelope);
  for (const file of manifest.files) {
    const bytes = await readFile(join(backupDir, file.path));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
    assert.equal(bytes.length, file.sizeBytes);
    assert.equal(bytes.includes(Buffer.from(backupKey)), false);
    assert.equal(bytes.includes(Buffer.from(plaintextSecret)), false);
  }

  // Replaying the archive into real empty PostgreSQL detects invalid SQL, array typing,
  // cyclic foreign keys and missing schema that physical checksums cannot expose.
  const restoreName = `backup_verify_${journeyId.replace(/-/g, "")}`;
  await pool.query(`CREATE DATABASE "${restoreName}"`);
  const restoreUrl = new URL(process.env.DATABASE_URL!);
  restoreUrl.pathname = `/${restoreName}`;
  // Client.end waits for the socket close; Pool.end can resolve while idle
  // clients are still disconnecting, making a forced DROP emit uncaught errors.
  const restored = new Client({ connectionString: restoreUrl.toString() });
  try {
    await restored.connect();
    await restored.query("CREATE TABLE public.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const entry of manifest.files.filter((file: { path: string }) => file.path.startsWith("database/migrations/")).sort((left: { path: string }, right: { path: string }) => left.path.localeCompare(right.path))) {
      await restored.query(await readFile(join(backupDir, entry.path), "utf8"));
    }
    await restored.query(await readFile(join(backupDir, "database/snapshot.sql"), "utf8"));
    const tables = JSON.parse(await readFile(join(backupDir, "database/tables.json"), "utf8"));
    const canonical = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(canonical);
      if (value instanceof Date) return value.toISOString();
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item)]));
      return value;
    };
    const ordered = (rows: unknown[]) => rows.map(row => JSON.stringify(canonical(row))).sort();
    for (const [table, rows] of Object.entries(tables)) {
      assert.match(table, /^[a-z_]+\.[a-z_]+$/);
      const actual = await restored.query(`SELECT row_to_json(snapshot_row) AS row_data FROM ${table} snapshot_row`);
      assert.deepEqual(ordered(actual.rows.map(row => row.row_data)), ordered(rows as unknown[]), `Restored table ${table}`);
    }
    const precision = await restored.query<{ id: string; timestamp: string }>(`SELECT id::text, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS timestamp
      FROM artifacts.deletion_events WHERE id = $1`, [exactAuditId]);
    assert.equal(precision.rows[0]?.id, exactAuditId);
    assert.equal(precision.rows[0]?.timestamp, "2026-10-02 00:00:00.123456");
  } finally {
    await restored.end();
    await pool.query(`DROP DATABASE "${restoreName}"`);
  }

  // Real GC during a slow copy preserves pinned bytes, allows logical deletion,
  // and releases physical deletion after completion. Short leases require renewal.
  const artifactRepository = createPostgresArtifactRepository(pool);
  const clientIdentityId = (await pool.query<{ client_identity_id: string }>("SELECT client_identity_id FROM control_plane.backups WHERE id = $1", [backupRecord.id])).rows[0]!.client_identity_id;
  const payloadCopier = createFilePayloadCopier(process.env.PAYLOAD_STORAGE_ROOT!);
  let reachedCopy!: () => void;
  const copyStarted = new Promise<void>(resolve => { reachedCopy = resolve; });
  let resumeCopy!: () => void;
  const gate = new Promise<void>(resolve => { resumeCopy = resolve; });
  t.after(() => resumeCopy());
  const slowBackupService = createBackupService({
    repository: createPostgresBackupRepository(pool), backupStorageRoot: process.env.BACKUP_STORAGE_ROOT!,
    clock: () => new Date(), createId: () => randomUUID(), defaultRecoveryKey: backupKey, pinExpiryMs: 600,
    copier: { async copyPayload(storageKey, destination) {
      reachedCopy();
      await gate;
      return payloadCopier.copyPayload(storageKey, destination);
    } },
  });
  const slowBackupId = randomUUID();
  const pendingBackup = slowBackupService.create({ id: slowBackupId, clientIdentityId });
  // Observe rejection immediately if creation fails before the copy gate.
  await Promise.race([copyStarted, pendingBackup.then(() => { throw new Error("Copy gate not reached"); })]);
  try {
    await new Promise(resolve => setTimeout(resolve, 1_200));
    const activePins = await pool.query("SELECT 1 FROM artifacts.backup_payload_pins WHERE backup_id = $1 AND expires_at > clock_timestamp()", [slowBackupId]);
    assert.ok(activePins.rowCount! > 0, "Pins must renew during a copy longer than the lease");
    const deletion = await artifactRepository.requestDeletion({ artifactId: ingested.artifact.id, clientIdentityId,
      idempotencyKey: randomUUID(), expectedVersion: 1, reason: "Backup GC race acceptance", requestedAt: new Date(), purgeEligibleAt: new Date() });
    assert.equal(deletion.outcome, "updated");
    const purged = await artifactRepository.purgeArtifact({ artifactId: ingested.artifact.id, clientIdentityId,
      expectedVersion: 2, reason: "Backup GC race acceptance", purgedAt: new Date(), allowBeforeEligibleAt: true,
      deletePayload: key => rm(join(process.env.PAYLOAD_STORAGE_ROOT!, key), { force: true }) });
    assert.equal(purged.outcome, "updated");
    assert.equal("payloadPurged" in purged && purged.payloadPurged, false);
    const disposition = await artifactRepository.findArtifactDisposition(ingested.artifact.id);
    assert.equal(disposition?.disposition, "Deleted");
  } finally {
    resumeCopy();
  }
  const slowRecord = await pendingBackup;
  assert.equal(slowRecord.status, "Completed");
  const afterRelease = await artifactRepository.purgeArtifact({ artifactId: ingested.artifact.id, clientIdentityId,
    reason: "Backup pin release acceptance", purgedAt: new Date(), allowBeforeEligibleAt: true,
    deletePayload: key => rm(join(process.env.PAYLOAD_STORAGE_ROOT!, key), { force: true }) });
  assert.equal("payloadPurged" in afterRelease && afterRelease.payloadPurged, true);

  // Rejected recovery keys expose only generic diagnostics and no retained archive.
  await assert.rejects(slowBackupService.create({ id: randomUUID(), clientIdentityId, recoveryKey: "00".repeat(32) }),
    (error: unknown) => (error as Error).message === "invalid_recovery_key");

  // 7. Verify pins were released from the database upon completion
  const pins = await pool.query(
    "SELECT * FROM artifacts.backup_payload_pins WHERE backup_id = $1",
    [backupRecord.id],
  );
  assert.equal(pins.rowCount, 0, "Payload pins must be deleted upon backup completion");
  readinessEvidence(t, { id: backupRecord.id, gateId: "backup", status: "Passed", details: {
    backupId: backupRecord.id, status: backupRecord.status, verificationStatus: backupRecord.verificationStatus,
    databaseSchemaVersion: backupRecord.databaseSchemaVersion, applicationVersion: backupRecord.applicationVersion,
    payloadsCount: backupRecord.payloadsCount, totalSizeBytes: backupRecord.totalSizeBytes,
    payloadPinsReleased: true, encryptedSecretsVerified: true,
  } });
});

test("Restore and Reconciliation: verified backup restore into clean isolated environment with reconciler, projections, quarantine and security boundaries", async (t) => {
  const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://web:8080";
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const redis = createRedisClient(process.env.REDIS_URL!);
  await redis.connect();
  const restoreRedis = createRedisClient(process.env.TARGET_REDIS_URL!);
  await restoreRedis.connect();
  const restoreQdrantUrl = process.env.TARGET_QDRANT_URL!;

  const journeyId = randomUUID();
  const exactAuditId = "9007199254740995";
  const secretName = `restore-secret-${journeyId}`;

  t.after(async () => {
    try {
      await pool.query("DELETE FROM security.encrypted_secrets WHERE name = $1", [secretName]);
      await pool.query("DELETE FROM security.secret_references WHERE name = $1", [secretName]);
      await pool.query("DELETE FROM artifacts.deletion_events WHERE id = $1", [exactAuditId]);
      await restoreRedis.del(`restore-acceptance:${journeyId}`);
      await restoreRedis.quit();
      await redis.quit();
    } finally {
      await pool.end();
    }
  });

  // 1. Pre-flight & Authority boundaries: Unauthenticated & Hermes calls rejected
  const unauthRestore = await fetch(`${baseUrl}/api/backups/${randomUUID()}/restore`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(unauthRestore.status, 401);

  const unauthList = await fetch(`${baseUrl}/api/restores`);
  assert.equal(unauthList.status, 401);

  const hermesCredential = `hermes-restore-${randomUUID()}`;
  await createPostgresAccessRepository(pool).bootstrapClientIdentity({
    displayName: "Hermes Restore Boundary",
    channelKind: "hermes",
    instanceId: `hermes-restore-${randomUUID()}`,
    clientCredential: hermesCredential,
    grantedActions: hermesActions,
    policyActions: hermesActions,
    channelActions: hermesActions,
    now: new Date(),
    createId: randomUUID,
  });
  const hermesSessionResponse = await fetch(`${process.env.API_INTERNAL_URL!}/owner/sessions`, {
    method: "POST",
    headers: {
      authorization: `ClientCredential ${hermesCredential}`,
      "idempotency-key": randomUUID(),
    },
  });
  assert.equal(hermesSessionResponse.status, 201);
  const hermesSession = await hermesSessionResponse.json();
  const hermesDenied = await fetch(`${process.env.API_INTERNAL_URL!}/restores`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${hermesSession.sessionToken}`,
      "idempotency-key": randomUUID(),
      "content-type": "application/json",
    },
    body: JSON.stringify({ backupId: randomUUID() }),
  });
  assert.equal(hermesDenied.status, 403);
  assert.equal((await hermesDenied.json()).error.code, "action_not_authorized");

  // 2. Open Owner session and seed production data
  const sessionResponse = await fetch(`${baseUrl}/api/owner/sessions`, { method: "POST" });
  assert.equal(sessionResponse.status, 201);
  const sessionCookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0];
  assert(sessionCookie);
  const emptyCollectionResponse = await fetch(`${baseUrl}/api/collections`, {
    method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ name: "مجموعة البحث الفارغة" }),
  });
  assert.equal(emptyCollectionResponse.status, 201);
  const emptyCollection = await emptyCollectionResponse.json();

  // Ingest PDF 1 (which will be kept intact)
  const pdf1 = await buildDocumentPdf();
  const ingested1 = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId: `${journeyId}-1`,
    name: "restore-intact.pdf",
    pdf: pdf1,
  });
  const sha256Intact = createHash("sha256").update(pdf1).digest("hex");

  // Ingest PDF 2 (whose payload will be deleted in the isolated backup to test quarantine)
  const pdf2 = buildPdf(1, `restore-corrupt-${journeyId}`);
  const ingested2 = await ingestPdf({
    baseUrl,
    sessionCookie,
    journeyId: `${journeyId}-2`,
    name: "restore-corrupt.pdf",
    pdf: pdf2,
  });
  const sha256Corrupt = createHash("sha256").update(pdf2).digest("hex");

  const ownerIdentity = (await pool.query<{ client_identity_id: string }>(
    "SELECT client_identity_id FROM ingestion.requests WHERE artifact_id = $1",
    [ingested1.artifact.id],
  )).rows[0]!.client_identity_id;

  // Seed deletion audit event with microsecond timestamp
  await pool.query(
    `INSERT INTO artifacts.deletion_events (id, artifact_id, client_identity_id, stage, reason, created_at)
     OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, 'Restored', 'Restore precision fixture', '2026-10-02T00:00:00.654321Z')`,
    [exactAuditId, ingested1.artifact.id, ownerIdentity],
  );

  // Seed real encrypted secret in security.encrypted_secrets
  const recoveryKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const plaintextSecret = `azure-secret-payload-${journeyId}`;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(recoveryKey, "hex"), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintextSecret, "utf8"), cipher.final()]);
  const envelope = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
  await pool.query(
    `INSERT INTO security.secret_references (name, revision, purpose)
     VALUES ($1, 'rev-1', 'acceptance_restore')
     ON CONFLICT (name) DO NOTHING`,
    [secretName],
  );
  await pool.query(
    `INSERT INTO security.encrypted_secrets (name, ciphertext_envelope, created_at, updated_at)
     VALUES ($1, $2, '2026-10-02T00:00:00.123456Z', now())
     ON CONFLICT (name) DO UPDATE SET ciphertext_envelope = EXCLUDED.ciphertext_envelope`,
    [secretName, envelope],
  );

  const displayBeforeBackup = await fetch(`${baseUrl}/api/artifacts/${ingested1.artifact.id}/display`, {
    method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ expectedVersion: 1, display: displayFixture }),
  });
  assert.equal(displayBeforeBackup.status, 200);

  // Seed collection and index binding
  const colRes = await fetch(`${baseUrl}/api/collections`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `restore-col-${journeyId}`,
    },
    body: JSON.stringify({
      name: `Restore Acceptance Collection ${journeyId}`,
      description: "Collection to verify Qdrant projection rebuilding on restore",
    }),
  });
  assert.equal(colRes.status, 201);
  const colData = await colRes.json();
  const collectionId = colData.id;

  // Build the fixture in this journey; an unrelated existing Artifact cannot prove restore.
  const extraction = await fetch(`${baseUrl}/api/operation-runs`, {
    method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json",
      "idempotency-key": `restore-extraction-${journeyId}` },
    body: JSON.stringify({ capability: "ExtractDigitalPdf", artifactId: ingested1.artifact.id,
      forceExecution: true, runOverride: { providerRevisionId: "01990000-0000-7000-8000-000000000021" } }),
  });
  assert.equal(extraction.status, 202);
  const extracted = await waitForOperationRun({ baseUrl, sessionCookie,
    operationRunId: (await extraction.json()).id });
  assert.equal(extracted.status, "Succeeded");
  const documentRevisionId = extracted.outputManifest.outputs.documentIr![0]!;
  const membershipResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/memberships`, {
    method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json",
      "idempotency-key": `restore-mem-${journeyId}` },
    body: JSON.stringify({ documentRevisionId, expectedRevision: 0 }),
  });
  assert.equal(membershipResponse.status, 201);
  const indexResponse = await fetch(`${baseUrl}/api/collections/${collectionId}/rebuild-index`, {
    method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json",
      "idempotency-key": `restore-reindex-${journeyId}` },
    body: JSON.stringify({ expectedRevision: 1 }),
  });
  assert.equal(indexResponse.status, 202);
  const sourceBinding = await pool.query<{ index_generation_id: string }>(
    "SELECT index_generation_id FROM collections.active_index_bindings WHERE collection_id = $1", [collectionId]);
  assert.equal(sourceBinding.rowCount, 1);
  await pool.query("UPDATE collections.index_generations SET status = 'Building' WHERE id = $1", [sourceBinding.rows[0]!.index_generation_id]);

  const fixtureExecution = createAcceptanceExecutionRepository(pool);
  const fixtureNow = new Date(Date.now() + 600_000);
  const fixtureJobIds: string[] = Array.from({ length: 4 }, () => randomUUID());
  const fixtureTrigger = `restore_fixture_${journeyId.replace(/-/g, "")}`;
  // Delay only these fixture Jobs in the INSERT transaction. A later UPDATE
  // leaves a window in which the source API can dispatch them to its live Worker.
  await pool.query(`CREATE FUNCTION execution.${fixtureTrigger}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.id = ANY(ARRAY[${fixtureJobIds.map(id => `'${id}'::uuid`).join(",")}]) THEN
        NEW.retry_available_at := '${fixtureNow.toISOString()}'::timestamptz;
      END IF;
      RETURN NEW;
    END $$`);
  await pool.query(`CREATE TRIGGER ${fixtureTrigger} BEFORE INSERT ON execution.jobs
    FOR EACH ROW EXECUTE FUNCTION execution.${fixtureTrigger}()`);
  let nextFixtureJob = 0;
  const createQueuedFixture = () => fixtureExecution.createOperationRun({
    operationRunId: randomUUID(), jobId: fixtureJobIds[nextFixtureJob++]!, dispatchIntentId: randomUUID(),
    selectionDecisionId: randomUUID(), clientIdentityId: ownerIdentity,
    capability: "InspectPdf", inputArtifactId: ingested1.artifact.id,
    causality: { correlationId: randomUUID(), causationId: randomUUID() },
    queuedEventId: randomUUID(), now: fixtureNow,
  });
  const fixtures: Awaited<ReturnType<typeof createQueuedFixture>>[] = [];
  try {
    for (let index = 0; index < 4; index++) fixtures.push(await createQueuedFixture());
    const pendingSource = await fixtureExecution.pendingDispatches(1_000_000);
    assert(!pendingSource.some(message => fixtureJobIds.includes(message.jobId)),
      "Source Workers must not receive fixture Jobs before their manual claims");
  } finally {
    await pool.query(`DROP TRIGGER ${fixtureTrigger} ON execution.jobs`);
    await pool.query(`DROP FUNCTION execution.${fixtureTrigger}()`);
  }
  const [expiredQueued, cancelledRunning, replayRunning, unstartedLease] = fixtures as [
    Awaited<ReturnType<typeof createQueuedFixture>>, Awaited<ReturnType<typeof createQueuedFixture>>,
    Awaited<ReturnType<typeof createQueuedFixture>>, Awaited<ReturnType<typeof createQueuedFixture>>,
  ];
  await pool.query("UPDATE execution.jobs SET deadline_at = $2, retry_available_at = $3 WHERE id = $1",
    [expiredQueued.message.jobId, new Date(fixtureNow.getTime() + 1_800_000), new Date(fixtureNow.getTime() + 86_400_000)]);
  await pool.query(`UPDATE execution.jobs SET status = 'Leased', lease_token = $2, leased_until = $3, deadline_at = $4 WHERE id = $1`,
    [unstartedLease.message.jobId, randomUUID(), new Date(fixtureNow.getTime() + 7_200_000), new Date(fixtureNow.getTime() + 86_400_000)]);
  await pool.query("UPDATE execution.jobs SET lease_ttl_ms=3600000 WHERE id=ANY($1::uuid[])",
    [[cancelledRunning.message.jobId,replayRunning.message.jobId]]);
  for (const queued of [cancelledRunning, replayRunning]) {
    const claim = await fixtureExecution.claim({ message: queued.message,
      attemptId: randomUUID(), leaseToken: randomUUID(), workerInstanceId: `restore-worker-${journeyId}`,
      ...acceptanceWorkerCapabilities(`restore-worker-${journeyId}`, fixtureNow),
      now: fixtureNow, leasedUntil: new Date(fixtureNow.getTime() + 3_600_000),
      argv: ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"],
    });
    assert(claim, JSON.stringify((await pool.query(`SELECT job.status, run.status_reason,
      (SELECT count(*) FROM experiments.experiments WHERE status = 'Running') AS active_experiments
      FROM execution.jobs job JOIN execution.operation_runs run ON run.id = job.operation_run_id
      WHERE job.id = $1`, [queued.message.jobId])).rows[0]));
  }
  // No processor is running in these restore-only fixtures. Their Attempt clocks
  // stay in the future on the source, independently of the restore's lease clock.
  await pool.query(`UPDATE execution.job_attempts SET execution_deadline_at=$2 WHERE job_id=ANY($1::uuid[])`,
    [[cancelledRunning.message.jobId,replayRunning.message.jobId],new Date(fixtureNow.getTime()+7200000)]);
  await pool.query("UPDATE execution.jobs SET status = 'Leased' WHERE id = $1", [replayRunning.message.jobId]);
  // The source API reconciles every five seconds. Keep source leases valid and
  // suppress source dispatch; advance only the isolated restore clock for expiry.
  await pool.query("UPDATE execution.jobs SET deadline_at = $2 WHERE id = ANY($1::uuid[])",
    [[cancelledRunning.message.jobId, replayRunning.message.jobId], new Date(fixtureNow.getTime() + 86_400_000)]);
  await pool.query("UPDATE execution.dispatch_intents SET dispatched_at = $2 WHERE job_id = ANY($1::uuid[])",
    [[expiredQueued.message.jobId, cancelledRunning.message.jobId, replayRunning.message.jobId], fixtureNow]);
  const restoreNow = new Date(fixtureNow.getTime() + 3_600_000);
  const pendingCancellationId = randomUUID();
  await pool.query(`INSERT INTO execution.control_requests
    (id, job_id, client_identity_id, request_type, reason, status, requested_at)
    VALUES ($1, $2, $3, 'Cancellation', 'Cancel on restore', 'Pending', $4)`,
    [pendingCancellationId, cancelledRunning.message.jobId, ownerIdentity, fixtureNow]);
  await pool.query("UPDATE execution.jobs SET cancellation_requested_at = $2 WHERE id = $1",
    [cancelledRunning.message.jobId, fixtureNow]);
  const isolatedQueueName = `restore-acceptance:${journeyId}`;

  // 3. Create production backup via Owner session
  const backupRes = await fetch(`${baseUrl}/api/backups`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-prod-backup-${journeyId}`,
    },
    body: JSON.stringify({ recoveryKey }),
  });
  assert.equal(backupRes.status, 201);
  const { backup: prodBackup } = await backupRes.json();
  assert.equal(prodBackup.status, "Completed");
  assert.equal(prodBackup.verificationStatus, "Passed");

  // 4. Negative scenario: restore with wrong recovery key rejected
  const wrongKey = "ff".repeat(32);
  const wrongKeyRes = await fetch(`${baseUrl}/api/backups/${prodBackup.id}/restore`, {
    method: "POST",
    headers: {
      cookie: sessionCookie,
      "content-type": "application/json",
      "idempotency-key": `acceptance-restore-wrong-key-${journeyId}`,
    },
    body: JSON.stringify({ recoveryKey: wrongKey }),
  });
  assert.equal(wrongKeyRes.status, 422);
  const wrongKeyBody = await wrongKeyRes.json();
  assert.equal(wrongKeyBody.error.code, "invalid_recovery_key");
  // Ensure recovery keys and secrets are NOT leaked in response
  assert.equal(JSON.stringify(wrongKeyBody).includes(recoveryKey), false);
  assert.equal(JSON.stringify(wrongKeyBody).includes(wrongKey), false);
  assert.equal(JSON.stringify(wrongKeyBody).includes(plaintextSecret), false);

  const liveRestoreResponse = await fetch(`${baseUrl}/api/backups/${prodBackup.id}/restore`, {
    method: "POST",
    headers: { cookie: sessionCookie, "content-type": "application/json",
      "idempotency-key": `restore-reject-live-${journeyId}` },
    body: JSON.stringify({ recoveryKey }),
  });
  assert.equal(liveRestoreResponse.status, 409);
  assert.equal((await liveRestoreResponse.json()).error.code, "invalid_restore_state");
  const sourceIntact = await pool.query("SELECT id FROM artifacts.artifacts WHERE id = $1", [ingested1.artifact.id]);
  assert.equal(sourceIntact.rowCount, 1, "Rejecting an active destination must preserve its data");

  // 5. Setup clean isolated target database and isolated payload directory
  const isolatedDbName = `restore_iso_${journeyId.replace(/-/g, "")}`;
  await pool.query(`CREATE DATABASE "${isolatedDbName}"`);
  const isolatedDbUrl = new URL(process.env.DATABASE_URL!);
  isolatedDbUrl.pathname = `/${isolatedDbName}`;
  const isolatedPool = new Pool({ connectionString: isolatedDbUrl.toString() });

  const isolatedPayloadRoot = await mkdtemp(join(tmpdir(), "acceptance-iso-payloads-"));
  const isolatedBackupDir = await mkdtemp(join(tmpdir(), "acceptance-iso-backup-"));

  t.after(async () => {
    const cleanupPool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      await isolatedPool.end();
      await dropIsolatedDatabase(cleanupPool, isolatedDbName);
    } finally {
      await cleanupPool.end();
      await rm(isolatedPayloadRoot, { recursive: true, force: true });
      await rm(isolatedBackupDir, { recursive: true, force: true });
    }
  });

  // Copy backup archive to isolatedBackupDir, and simulate missing payload for pdf2
  const sourceBackupDir = prodBackup.backupDirectory;
  const copyDirRecursive = async (src: string, dest: string) => {
    await mkdir(dest, { recursive: true });
    const entries = await readdir(src, { withFileTypes: true });
    for (const ent of entries) {
      const srcPath = join(src, ent.name);
      const destPath = join(dest, ent.name);
      if (ent.isDirectory()) {
        await copyDirRecursive(srcPath, destPath);
      } else if (ent.isFile()) {
        await copyFile(srcPath, destPath);
      }
    }
  };
  await copyDirRecursive(sourceBackupDir, isolatedBackupDir);

  // In the isolated backup clone, delete payload 2 file using its actual storage key to trigger quarantine
  const backupManifestRaw = await readFile(join(isolatedBackupDir, "manifest.json"), "utf8");
  const backupManifest = JSON.parse(backupManifestRaw) as {
    payloads: Array<{ sha256: string; storageKey: string; sizeBytes: number }>;
  };
  const corruptPayloadEntry = backupManifest.payloads.find((p) => p.sha256 === sha256Corrupt);
  assert(corruptPayloadEntry, "Payload 2 must exist in backup manifest");
  const corruptPayloadFile = join(isolatedBackupDir, "payloads", corruptPayloadEntry.storageKey);
  await rm(corruptPayloadFile, { force: true });

  // 6. Execute Restore using RestoreService into isolated target environment
  const qdrant = new QdrantClient(restoreQdrantUrl);
  const isoArtifactRepo = createPostgresArtifactRepository(isolatedPool);
  const isoPayloadStore = createFilePayloadStore(isolatedPayloadRoot);
  const isoArtifacts = createArtifactService({
    repository: isoArtifactRepo,
    payloadStore: isoPayloadStore,
    clock: () => new Date(),
    createId: randomUUID,
    createToken: () => "iso-token",
  });
  const isoRetrieval = createRetrievalService({
    repository: createPostgresRetrievalRepository(isolatedPool),
    artifacts: isoArtifacts,
    payloadStore: isoPayloadStore,
    qdrant,
    embeddingProvider: createEmbeddingProvider(),
    rerankProvider: createRerankProvider(),
    clock: () => new Date(),
    createId: randomUUID,
  });

  const restoreService = createRestoreRuntime({
    controlPool: pool, targetPool: isolatedPool, payloadStorageRoot: isolatedPayloadRoot,
    backupStorageRoot: process.env.BACKUP_STORAGE_ROOT!, redis: restoreRedis,
    qdrantUrl: restoreQdrantUrl, defaultRecoveryKey: recoveryKey,
    queueName: isolatedQueueName, clock: () => restoreNow,
  });

  const restoreResult = await restoreService.restore({
    clientIdentityId: ownerIdentity,
    backupDirectory: isolatedBackupDir,
    recoveryKey,
  });

  // Verify restore record completion
  assert.equal(restoreResult.status, "Completed");
  assert.equal(restoreResult.phase, "Completed");
  assert.equal(restoreResult.progressPercent, 100);
  assert.equal(restoreResult.quarantinedArtifactsCount, 1);
  readinessEvidence(t, { id: restoreResult.id, gateId: "restore", status: "Passed", details: {
    backupId: prodBackup.id, restoreId: restoreResult.id, status: restoreResult.status,
    phase: restoreResult.phase, quarantinedArtifactsCount: restoreResult.quarantinedArtifactsCount,
    progressPercent: restoreResult.progressPercent,
  } });
  assert.ok(restoreResult.completedAt !== null);

  // 7. Verify isolated environment state and fidelity
  const restoredEmptyCollection = await isoRetrieval.getCollection(emptyCollection.id);
  assert.equal(restoredEmptyCollection.currentRevision, 0);
  assert.deepEqual(restoredEmptyCollection.memberships, []);
  assert.equal(restoredEmptyCollection.activeIndex, undefined);
  // A. Database fidelity
  const precisionCheck = await isolatedPool.query<{ id: string; timestamp: string }>(
    `SELECT id::text, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS timestamp
       FROM artifacts.deletion_events WHERE id = $1`,
    [exactAuditId],
  );
  assert.equal(precisionCheck.rows[0]?.id, exactAuditId);
  assert.equal(precisionCheck.rows[0]?.timestamp, "2026-10-02 00:00:00.654321");

  // B. Payload intact vs quarantined
  // Intact payload exists on disk in isolated root
  const intactPayloadEntry = backupManifest.payloads.find((p) => p.sha256 === sha256Intact);
  assert(intactPayloadEntry, "Payload 1 must exist in backup manifest");
  const intactPayloadOnDisk = await readFile(join(isolatedPayloadRoot, intactPayloadEntry.storageKey));
  assert.deepEqual(intactPayloadOnDisk, pdf1);

  // Quarantined artifact record exists
  const quarantinedRow = await isolatedPool.query<{
    artifact_id: string;
    sha256: string;
    storage_key: string;
    reason: string;
    repair_path: string;
  }>("SELECT artifact_id, sha256, storage_key, reason, repair_path FROM artifacts.quarantined_artifacts WHERE sha256 = $1", [sha256Corrupt]);
  assert.equal(quarantinedRow.rowCount, 1);
  assert.equal(quarantinedRow.rows[0]?.artifact_id, ingested2.artifact.id);
  assert.equal(quarantinedRow.rows[0]?.reason, "missing_payload_file");
  assert.ok(quarantinedRow.rows[0]?.repair_path.startsWith("/"));
  assert.ok(quarantinedRow.rows[0]?.repair_path.includes("/ingestion-requests/") || quarantinedRow.rows[0]?.repair_path.includes("/artifacts/"));

  // Artifact disposition is NOT Deleted!
  const dispositionRow = await isolatedPool.query<{ disposition: string }>(
    "SELECT disposition FROM artifacts.artifacts WHERE id = $1",
    [ingested2.artifact.id],
  );
  assert.equal(dispositionRow.rows[0]?.disposition, "Available");

  // Download of quarantined artifact is blocked
  await assert.rejects(
    isoArtifacts.getAvailable(ingested2.artifact.id),
    (err: any) => err.code === "artifact_quarantined",
  );

  // C. Live secret decryption in isolated database
  const secretRow = await isolatedPool.query<{ ciphertext_envelope: string }>(
    "SELECT ciphertext_envelope FROM security.encrypted_secrets WHERE name = $1",
    [secretName],
  );
  assert.equal(secretRow.rowCount, 1);
  const decryptedSecret = decryptSecretEnvelope(recoveryKey, secretRow.rows[0]!.ciphertext_envelope);
  assert.equal(decryptedSecret, plaintextSecret);
  const resolveRestoredSecret = await createPostgresSecretResolver(isolatedPool, {
    secretReference: secretName, ownerKeyHex: recoveryKey, envelopeBase64: undefined,
  });
  assert.equal(resolveRestoredSecret(), plaintextSecret);

  // D. Execution reconciler fencing
  const runningJobs = await isolatedPool.query(
    "SELECT id, lease_token FROM execution.jobs WHERE status IN ('Running', 'Leased')",
  );
  assert.equal(runningJobs.rowCount, 0, "All stale running jobs must be reconciled");

  const restoredExecution = createPostgresExecutionRepository(isolatedPool,
    { payloadExists: isoPayloadStore.exists });
  const expiredView = await restoredExecution.getOperationRun({
    operationRunId: expiredQueued.view.id, clientIdentityId: ownerIdentity });
  assert.equal(expiredView?.status, "Failed");
  assert.equal(expiredView?.error?.code, "job_deadline_exceeded");
  const cancelledView = await restoredExecution.getOperationRun({
    operationRunId: cancelledRunning.view.id, clientIdentityId: ownerIdentity });
  assert.equal(cancelledView?.status, "Cancelled");
  const pendingCancellation = await isolatedPool.query<{ status: string }>(
    "SELECT status FROM execution.control_requests WHERE id = $1", [pendingCancellationId]);
  assert.equal(pendingCancellation.rows[0]!.status, "Applied");
  const replayView = await restoredExecution.getOperationRun({
    operationRunId: replayRunning.view.id, clientIdentityId: ownerIdentity });
  assert.equal(replayView?.status, "Queued");
  assert.equal(replayView?.phase, "Queued");
  assert.equal(replayView?.statusReason?.code, "worker_lease_expired");
  const retryEvents = await isolatedPool.query<{ event_type: string; resource_version: string }>(
    `SELECT event_type, resource_version::text FROM execution.client_events
      WHERE operation_run_id = $1 ORDER BY resource_version DESC LIMIT 1`, [replayRunning.view.id]);
  assert.equal(retryEvents.rows[0]!.event_type, "OperationRetryScheduled");
  assert.equal(Number(retryEvents.rows[0]!.resource_version), replayView!.resourceVersion);
  const restoredLease = await isolatedPool.query<{ lease_generation: number; lease_token: string | null }>(
    "SELECT lease_generation, lease_token FROM execution.jobs WHERE id = $1", [replayRunning.message.jobId]);
  assert.equal(restoredLease.rows[0]!.lease_generation, 1);
  assert.equal(restoredLease.rows[0]!.lease_token, null);
  const unstartedView = await restoredExecution.getOperationRun({ operationRunId: unstartedLease.view.id, clientIdentityId: ownerIdentity });
  assert.equal(unstartedView?.status, "Queued");
  assert.equal(unstartedView?.statusReason?.code, "unstarted_lease_expired");
  const redisMessages = (await restoreRedis.lRange(isolatedQueueName, 0, -1))
    .map(value => JSON.parse(value) as { jobId: string });
  assert(redisMessages.some(message => message.jobId === replayRunning.message.jobId));
  assert(redisMessages.some(message => message.jobId === unstartedLease.message.jobId));
  assert(!redisMessages.some(message => message.jobId === expiredQueued.message.jobId));
  assert(!redisMessages.some(message => message.jobId === cancelledRunning.message.jobId));

  // E. Consume restored payload bytes through the actual grant boundary.
  const downloadGrant = await isoArtifacts.createDownloadGrant({
    id: randomUUID(), artifactId: ingested1.artifact.id, clientIdentityId: ownerIdentity,
    representation: "original", maximumBytes: pdf1.byteLength,
  });
  const download = await isoArtifacts.download({ id: downloadGrant.id,
    token: downloadGrant.token, clientIdentityId: ownerIdentity });
  const downloadedChunks: Buffer[] = [];
  for await (const chunk of download.content) downloadedChunks.push(Buffer.from(chunk));
  assert.deepEqual(Buffer.concat(downloadedChunks), pdf1);
  await assert.rejects(isoArtifacts.createDownloadGrant({
    id: randomUUID(), artifactId: ingested2.artifact.id, clientIdentityId: ownerIdentity,
    representation: "original", maximumBytes: pdf2.byteLength,
  }), (error: unknown) => error instanceof Error && "code" in error && error.code === "artifact_quarantined");

  // A fresh binding and successful queries prove Qdrant was rebuilt, not merely copied.
  const activeBinding = await isolatedPool.query<{ index_generation_id: string }>(
    "SELECT index_generation_id FROM collections.active_index_bindings WHERE collection_id = $1", [collectionId]);
  assert.equal(activeBinding.rowCount, 1);
  assert.notEqual(activeBinding.rows[0]!.index_generation_id, sourceBinding.rows[0]!.index_generation_id);
  const abandonedBuilders = await isolatedPool.query("SELECT 1 FROM collections.index_generations WHERE status = 'Building'");
  assert.equal(abandonedBuilders.rowCount, 0);
  for (const mode of ["vector", "lexical"] as const) {
    const search = await isoRetrieval.search({ collectionId,
      query: "Left column first", mode, requireCurrent: true });
    assert(search.hits.some(hit => hit.documentRevisionId === documentRevisionId),
      `${mode} retrieval must find the restored fixture`);
  }
  const restoredArtifactView = await isoArtifacts.get(ingested1.artifact.id);
  assert.equal(restoredArtifactView.disposition, "Available");
  assert.deepEqual((await isoArtifacts.getDisplay(ingested1.artifact.id)).display, displayFixture);
  assert.equal((await isoArtifacts.getDisplay(ingested1.artifact.id)).resourceVersion, 2);
  const displayReceipt = await isolatedPool.query("SELECT result FROM artifacts.display_command_results WHERE artifact_id=$1", [ingested1.artifact.id]);
  assert.deepEqual(displayReceipt.rows[0].result.display, displayFixture);
  const quarantinedArtifactView = await isoArtifacts.get(ingested2.artifact.id);
  assert("quarantined" in quarantinedArtifactView);
  assert.equal(quarantinedArtifactView.quarantined, true);

  await assert.rejects(isoArtifacts.repairQuarantined({ artifactId: ingested2.artifact.id,
    payload: Buffer.from("wrong replacement"), expectedVersion: quarantinedArtifactView.resourceVersion }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "payload_integrity_mismatch");
  const repairedView = await isoArtifacts.repairQuarantined({ artifactId: ingested2.artifact.id,
    payload: pdf2, expectedVersion: quarantinedArtifactView.resourceVersion });
  assert.equal(repairedView.id, ingested2.artifact.id);
  assert.equal(repairedView.disposition, "Available");
  assert(!("quarantined" in repairedView) || !repairedView.quarantined);
  const repairedGrant = await isoArtifacts.createDownloadGrant({ id: randomUUID(),
    artifactId: ingested2.artifact.id, clientIdentityId: ownerIdentity,
    representation: "original", maximumBytes: pdf2.byteLength });
  const repairedDownload = await isoArtifacts.download({ id: repairedGrant.id,
    token: repairedGrant.token, clientIdentityId: ownerIdentity });
  const repairedChunks: Buffer[] = [];
  for await (const chunk of repairedDownload.content) repairedChunks.push(Buffer.from(chunk));
  assert.deepEqual(Buffer.concat(repairedChunks), pdf2);

  // Real unavailable adapters must produce a durable Failed result, never readiness.
  for (const failure of ["dispatch", "projection", "occupied-payload-root"] as const) {
    const failureDbName = `restore_failure_${randomUUID().replace(/-/g, "")}`;
    await pool.query(`CREATE DATABASE "${failureDbName}"`);
    const failureUrl = new URL(process.env.DATABASE_URL!);
    failureUrl.pathname = `/${failureDbName}`;
    const failurePool = new Pool({ connectionString: failureUrl.toString() });
    const failureRoot = await mkdtemp(join(tmpdir(), "acceptance-failed-restore-"));
    const disconnectedRedis = createRedisClient(process.env.TARGET_REDIS_URL!);
    const failurePayloadStore = createFilePayloadStore(failureRoot);
    const failureArtifactRepo = createPostgresArtifactRepository(failurePool);
    const failureArtifacts = createArtifactService({ repository: failureArtifactRepo,
      payloadStore: failurePayloadStore, clock: () => new Date(), createId: randomUUID,
      createToken: () => "failure-token" });
    const failureRetrieval = createRetrievalService({
      repository: createPostgresRetrievalRepository(failurePool), artifacts: failureArtifacts,
      payloadStore: failurePayloadStore,
      qdrant: new QdrantClient(failure === "projection" ? "http://127.0.0.1:1" : restoreQdrantUrl),
      embeddingProvider: createEmbeddingProvider(), rerankProvider: createRerankProvider(),
      clock: () => new Date(), createId: randomUUID,
    });
    const failureRepository = createPostgresRestoreRepository(pool);
    const failureService = createRestoreService({ repository: failureRepository,
      artifactRepository: failureArtifactRepo, pool: failurePool, payloadStorageRoot: failureRoot,
      backupStorageRoot: process.env.BACKUP_STORAGE_ROOT!, clock: () => new Date(), createId: randomUUID,
      defaultRecoveryKey: recoveryKey, retrieval: failureRetrieval,
      dispatcher: createRedisExecutionDispatcher(failure === "dispatch" ? disconnectedRedis : restoreRedis, isolatedQueueName),
    });
    const failureRestoreId = randomUUID();
    try {
      if (failure === "occupied-payload-root") {
        await copyFile(join(isolatedPayloadRoot, intactPayloadEntry.storageKey), join(failureRoot, "existing.bin"));
      }
      const expectedCode = failure === "dispatch" ? "reconciliation_failed"
        : failure === "projection" ? "projection_rebuild_failed" : "invalid_restore_state";
      await assert.rejects(failureService.restore({ id: failureRestoreId,
        clientIdentityId: ownerIdentity, backupDirectory: isolatedBackupDir, recoveryKey }),
        (error: unknown) => error instanceof RestoreError && error.code === expectedCode);
      const failedRecord = await failureRepository.getRestoreRecord(failureRestoreId);
      assert.equal(failedRecord?.status, "Failed");
      assert.equal(failedRecord?.errorCode, expectedCode);
      assert.notEqual(failedRecord?.progressPercent, 100);
      if (failure === "occupied-payload-root") {
        assert.deepEqual(await readFile(join(failureRoot, "existing.bin")), pdf1);
        const tables = await failurePool.query(`SELECT 1 FROM information_schema.tables
          WHERE table_schema NOT IN ('pg_catalog', 'information_schema')`);
        assert.equal(tables.rowCount, 0);
      }
    } finally {
      await failurePool.end();
      await dropIsolatedDatabase(pool, failureDbName);
      await rm(failureRoot, { recursive: true, force: true });
    }
  }

  // Exercise the Owner repair command through the running Web/HTTP adapter as well.
  const sourceArtifactRepository = createPostgresArtifactRepository(pool);
  await sourceArtifactRepository.quarantineArtifact!({ artifactId: ingested2.artifact.id,
    sha256: sha256Corrupt, storageKey: corruptPayloadEntry.storageKey, reason: "missing_payload_file",
    repairPath: `/artifacts/${ingested2.artifact.id}/repair`, quarantinedAt: new Date() });
  const repairHeaders = { cookie: sessionCookie, "idempotency-key": `repair-http-${journeyId}`,
    "content-type": "application/octet-stream", "if-match": "1" };
  const deniedRepair = await fetch(`${process.env.API_INTERNAL_URL!}/artifacts/${ingested2.artifact.id}/repair`, {
    method: "POST", headers: { authorization: `Bearer ${hermesSession.sessionToken}`,
      "idempotency-key": randomUUID(), "content-type": "application/octet-stream", "if-match": "1" }, body: new Uint8Array(pdf2),
  });
  assert.equal(deniedRepair.status, 403);
  const wrongRepair = await fetch(`${baseUrl}/api/artifacts/${ingested2.artifact.id}/repair`, {
    method: "POST", headers: { ...repairHeaders, "idempotency-key": `wrong-${journeyId}` }, body: Buffer.from("wrong bytes"),
  });
  assert.equal(wrongRepair.status, 409);
  assert.equal((await wrongRepair.json()).error.code, "payload_integrity_mismatch");
  for (let replay = 0; replay < 2; replay++) {
    const repaired = await fetch(`${baseUrl}/api/artifacts/${ingested2.artifact.id}/repair`, {
      method: "POST", headers: repairHeaders, body: new Uint8Array(pdf2),
    });
    assert.equal(repaired.status, 200, await repaired.clone().text());
    const repairedView = await repaired.json();
    assert.equal(repairedView.id, ingested2.artifact.id);
    assert.equal(repairedView.resourceVersion, 2);
  }
  const repairedHttpDownload = await downloadArtifactBinary({ baseUrl, sessionCookie,
    artifactId: ingested2.artifact.id, key: `repair-download-${journeyId}` });
  assert.deepEqual(repairedHttpDownload.buffer, pdf2);

  // F. Idempotency / safe re-execution
  const rerun = await restoreService.restore({
    id: restoreResult.id,
    clientIdentityId: ownerIdentity,
    backupDirectory: isolatedBackupDir,
    recoveryKey,
  });
  assert.equal(rerun.id, restoreResult.id);
  assert.equal(rerun.status, "Completed");
});

// These exercise real isolated DB/Redis/storage/Worker boundaries. HTTP replies are local contract fixtures, not paid quality trials.
test("Cloud transcription preserves six explicit choices, approval, actual costs and remote cleanup across real boundaries", async () => {
  assert(process.env.DATABASE_URL); assert(process.env.REDIS_URL);
  await verifyCloudTranscriptionIntegration(process.env.DATABASE_URL, process.env.REDIS_URL);
});

test("Worker Control binds independent identities, immutable capabilities and opaque Attempt resources across restart and revocation", async () => {
  const { verifyWorkerControl } = await import("./worker-control.js");
  await verifyWorkerControl(process.env.DATABASE_URL!, process.env.REDIS_URL!);
});
