import type { ListWindow, ListWindowResult } from "../shared/list-pagination.js";
export interface EasyModeGrant {
  id: string;
  providerRevision: string;
  capability: "ExtractDigitalPdf";
  dataCategory: "application/pdf";
  destination?: string;
  region?: string;
  expiresAt: string | null;
  createdAt: string;
  revokedAt: string | null;
}

export class EasyModeError extends Error {
  constructor(readonly code: "easy_mode_provider_ineligible" | "easy_mode_grant_not_found") {
    super(code);
  }
}

export interface EasyModeRepository {
  create(input: { id: string; providerRevisionId: string; capability: "ExtractDigitalPdf";
    dataCategory: "application/pdf"; destination?: string; region?: string;
    expiresAt: Date | null; clientIdentityId: string; now: Date }): Promise<EasyModeGrant>;
  listPage?(window: ListWindow): Promise<ListWindowResult<EasyModeGrant>>;
  list(): Promise<EasyModeGrant[]>;
  get(id: string): Promise<EasyModeGrant | null>;
  revoke(id: string, now: Date): Promise<EasyModeGrant | null>;
}
