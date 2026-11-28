import { ExecutionError, type AzureDisclosurePlan as DisclosurePlan } from "./service.js";

export type AzureEnvironment = Record<string, string | undefined>;

export type AzureDestination = { endpoint: string; region: string; costPerPage: number; costModelRevision: string };

/** The Document Intelligence REST API version this build speaks. */
export const azureApiVersion = "2024-11-30";

export const azureAdapterId = "azure-document-intelligence";

/**
 * The Adapter revision a Worker must advertise to be allowed to run an Azure
 * Operation Run. It is derived from the API version the Adapter actually speaks so
 * the advertisement can never drift from the implementation or from the catalog's
 * `providers.adapters` row.
 */
export function azureAdapterRevision(): string {
  return `${azureAdapterId}-${azureApiVersion}-v1`;
}

export const azureMaximumPages = 2000;

export function estimatedMaximumCost(costPerPage: number): number {
  return Math.ceil(azureMaximumPages * costPerPage * 10000) / 10000;
}

export function azureDestination(environment: AzureEnvironment): AzureDestination {
  const endpoint = environment.AZURE_DI_ENDPOINT;
  const region = environment.AZURE_DI_REGION;
  const costModelRevision = environment.AZURE_DI_COST_MODEL_REVISION;
  const costPerPageInput = environment.AZURE_DI_COST_PER_PAGE_USD;
  const costPerPage = Number(costPerPageInput);
  if (!endpoint || !region || !/^[a-z][a-z0-9-]{1,63}$/.test(region)
    || !costModelRevision || !costPerPageInput
    || !Number.isFinite(costPerPage) || costPerPage < 0) {
    throw new ExecutionError("azure_configuration_unavailable");
  }
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new ExecutionError("azure_configuration_unavailable"); }
  if (url.protocol !== "https:" || !/^[a-z0-9-]+\.cognitiveservices\.azure\.com$/i.test(url.hostname)
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.port) {
    throw new ExecutionError("azure_configuration_unavailable");
  }
  return { endpoint: url.origin, region, costPerPage, costModelRevision };
}

export function createAzureDisclosurePlan(input: {
  operationRunId: string;
  nonce: string;
  providerRevision: string;
  modelId: "prebuilt-read" | "prebuilt-layout";
  sha256: string;
  sizeBytes: number;
  destination: AzureDestination;
}): DisclosurePlan {
  const config = input.destination;
  return {
    schemaVersion: "disclosure-plan-v1",
    operationRunId: input.operationRunId,
    nonce: input.nonce,
    purpose: "Document extraction",
    providerRevision: input.providerRevision,
    destination: config.endpoint,
    region: config.region,
    payload: { mediaType: "application/pdf", sha256: input.sha256, sizeBytes: input.sizeBytes },
    metadata: { modelId: input.modelId, apiVersion: azureApiVersion,
      contentType: "application/pdf", additionalFields: [] },
    estimatedMaximumCost: {
      currency: "USD", amount: estimatedMaximumCost(config.costPerPage),
      costModelRevision: config.costModelRevision, maximumPages: azureMaximumPages,
    },
  };
}
