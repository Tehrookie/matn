import { createHash } from "node:crypto";

/** An Adapter revision's explicit promise of real resumable state, never progress. */
export interface CheckpointProtocol {
  schemaId: string;
  version: number;
  maximumBytes: number;
  adapterRevision: string;
  payloadSchema: CheckpointStateSchema;
}
export interface CheckpointInput { schemaId: string; version: number; payload: Uint8Array }
export function checkpointProtocol(value: unknown, adapterRevision: string): CheckpointProtocol | null {
  const p = value as Partial<CheckpointProtocol> | null;
  return p && typeof p.schemaId === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(p.schemaId)
    && Number.isSafeInteger(p.version) && p.version! > 0
    && Number.isSafeInteger(p.maximumBytes) && p.maximumBytes! > 0 && p.maximumBytes! <= 16 * 1024 ** 2
    && p.adapterRevision === adapterRevision && validStateSchema(p.payloadSchema) ? p as CheckpointProtocol : null;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
export const checkpointDigest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
export const payloadDigest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Deliberately bounded JSON Schema subset: a closed object with required scalar fields.
 * Unsupported keywords/types fail closed; nested/binary protocols need a future explicit contract. */
export interface CheckpointStateSchema {
  type: "object";
  additionalProperties: false;
  required: string[];
  properties: Record<string, { type: "integer" | "string" | "boolean"; minimum?: number; maximum?: number; maxLength?: number }>;
}
function validStateSchema(value: unknown): value is CheckpointStateSchema {
  const s = value as CheckpointStateSchema | null;
  if (!s || s.type !== "object" || s.additionalProperties !== false || !Array.isArray(s.required)
    || !s.properties || typeof s.properties !== "object" || Array.isArray(s.properties)
    || Object.keys(s).some(k=>!["type","additionalProperties","required","properties"].includes(k))) return false;
  const fields = Object.entries(s.properties);
  if (!fields.length || fields.length > 64 || new Set(s.required).size !== fields.length
    || s.required.length !== fields.length || s.required.some(k=>!Object.hasOwn(s.properties,k))) return false;
  return fields.every(([name,p]) => /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name) && p && typeof p === "object"
    && ["integer","string","boolean"].includes(p.type)
    && Object.keys(p).every(k=>["type","minimum","maximum","maxLength"].includes(k))
    && (p.minimum === undefined || p.type === "integer" && Number.isSafeInteger(p.minimum))
    && (p.maximum === undefined || p.type === "integer" && Number.isSafeInteger(p.maximum))
    && (p.minimum === undefined || p.maximum === undefined || p.minimum <= p.maximum)
    && (p.maxLength === undefined || p.type === "string" && Number.isSafeInteger(p.maxLength) && p.maxLength >= 0));
}
export function validCheckpointState(bytes: Uint8Array, schema: CheckpointStateSchema): boolean {
  try {
    const state = JSON.parse(Buffer.from(bytes).toString("utf8"));
    return state && typeof state === "object" && !Array.isArray(state)
      && Object.keys(state).length === schema.required.length
      && schema.required.every(name => {
        if (!Object.hasOwn(state,name)) return false;
        const v = state[name], p = schema.properties[name]!;
        if (p.type === "integer") return Number.isSafeInteger(v) && (p.minimum === undefined || v >= p.minimum) && (p.maximum === undefined || v <= p.maximum);
        if (p.type === "boolean") return typeof v === "boolean";
        return typeof v === "string" && (p.maxLength === undefined || v.length <= p.maxLength);
      });
  } catch { return false; }
}
