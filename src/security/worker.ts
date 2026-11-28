export const workerActions = ["WorkerRegister", "WorkerClaim", "WorkerHeartbeat", "WorkerObserveControl",
  "WorkerCheckpoint", "WorkerStageInput", "WorkerStageOutput", "WorkerPublishCandidate", "WorkerReportFailure"] as const;
export type WorkerAction = typeof workerActions[number] | "WorkerCheckpoint";
export interface WorkerAuthorization {
  clientIdentityId: string;
  authorizationGrantId: string;
  credentialDigest: string;
  workerInstanceId: string;
}
export interface WorkerCredential { workerInstanceId: string; credential: string }

