import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";

// Exercise an existing installation, not only a fresh catalog. No OCR inference.
export async function verifyApprovedOcrUpgrade() {
  const url = new URL(process.env.DATABASE_URL!);
  const admin = new Pool({ connectionString: url.toString() });
  const name = `ocr_upgrade_${randomUUID().replaceAll("-", "")}`;
  url.pathname = `/${name}`;
  const upgraded = new Pool({ connectionString: url.toString() });
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    const directory = new URL("../../src/infrastructure/migrations/", import.meta.url);
    for (const file of (await readdir(directory)).filter(file => file.endsWith(".sql") && file < "0059").sort())
      await upgraded.query(await readFile(new URL(file, directory), "utf8"));
    const migration = await readFile(new URL("0059_retire_ocr_comparison_candidates.sql", directory), "utf8");
    const client = await upgraded.connect();
    try {
      await client.query("BEGIN");
      const workflowId = randomUUID(), revisionId = randomUUID();
      const definition = { name: "saved-ocr-choice", inputs: {}, steps: [
        { id: "ocr", capability: "OcrScannedPdf", profile: "019c0000-0000-7000-8000-000000000575",
          runOverride: { providerRevisionId: "019c0000-0000-7000-8000-000000000571", settings: { profile: "Quality" } }, inputs: {} },
        { id: "inspect", capability: "InspectPdf", inputs: {} },
      ], outputs: {} };
      await client.query("INSERT INTO workflows.workflow_definitions VALUES ($1,'Saved OCR',NULL,now())", [workflowId]);
      await client.query(`INSERT INTO workflows.workflow_definition_revisions
        (id,workflow_definition_id,command_id,revision,state,definition,created_at)
        VALUES ($1,$2,$3,1,'Active',$4,now()),($5,$2,$6,2,'Retired',$4,now())`,
        [revisionId, workflowId, randomUUID(), definition, randomUUID(), randomUUID()]);
      const ownerId = randomUUID();
      await client.query(`INSERT INTO providers.owner_default_revisions
        (id,capability_id,revision,provider_revision_id,reason,catalog_snapshot_id,created_at)
        VALUES ($1,'OcrScannedPdf',1,'019c0000-0000-7000-8000-000000000571','Old explicit choice',
        '019c0000-0000-7000-8000-000000000602',now())`, [ownerId]);
      await client.query("INSERT INTO providers.owner_defaults VALUES ('OcrScannedPdf',$1)", [ownerId]);
      await client.query("UPDATE providers.provider_revisions SET state='Revoked' WHERE id='019c0000-0000-7000-8000-000000000561'");
      const before = (await client.query("SELECT id,configuration FROM providers.provider_revisions ORDER BY id")).rows;
      const snapshots = (await client.query("SELECT * FROM providers.catalog_snapshots ORDER BY id")).rows;
      // An in-flight saved workflow blocks code removal; it is never rewritten to force a drain.
      const identity = randomUUID(), run = randomUUID();
      await client.query(`INSERT INTO security.client_identities
        (id,display_name,channel_kind,instance_id,channel_actions,created_at)
        VALUES ($1::uuid,'Upgrade fixture','web',$1::text,ARRAY['StartOperationRun'],now())`, [identity]);
      await client.query(`INSERT INTO workflows.workflow_runs
        (id,workflow_definition_revision_id,client_identity_id,status,inputs,origin_context,created_at,updated_at)
        VALUES ($1,$2,$3,'Held','{}','{}',now(),now())`, [run,revisionId,identity]);
      await client.query("SAVEPOINT held");
      await assert.rejects(client.query(migration), (error: any) => error.code === "55000");
      await client.query("ROLLBACK TO SAVEPOINT held");
      await client.query("UPDATE workflows.workflow_runs SET status='Cancelled' WHERE id=$1", [run]);
      await client.query(migration);
      const active = (await client.query(`SELECT DISTINCT binding.adapter_id FROM providers.provider_revisions revision
        JOIN providers.capability_bindings binding ON binding.provider_revision_id=revision.id
        WHERE revision.state='Active' AND binding.capability_id='OcrScannedPdf' ORDER BY binding.adapter_id`)).rows;
      assert.deepEqual(active.map(row => row.adapter_id), ["paddleocr-local-fast", "surya-2-gguf"]);
      assert.deepEqual((await client.query("SELECT id,configuration FROM providers.provider_revisions ORDER BY id")).rows, before);
      assert.deepEqual((await client.query("SELECT * FROM providers.catalog_snapshots WHERE id <> '019e0000-0000-7000-8000-000000000702' ORDER BY id")).rows, snapshots);
      assert.equal((await client.query("SELECT state FROM providers.provider_revisions WHERE id='019c0000-0000-7000-8000-000000000561'")).rows[0].state, "Revoked");
      assert.equal((await client.query("SELECT provider_revision_id FROM providers.platform_defaults WHERE capability_id='OcrScannedPdf'")).rows[0].provider_revision_id, "019c0000-0000-7000-8000-000000000521");
      assert.equal((await client.query(`SELECT revision.provider_revision_id FROM providers.owner_defaults current
        JOIN providers.owner_default_revisions revision ON revision.id=current.owner_default_revision_id
        WHERE current.capability_id='OcrScannedPdf'`)).rows[0].provider_revision_id, "019c0000-0000-7000-8000-000000000521");
      const history = (await client.query("SELECT revision,definition FROM workflows.workflow_definition_revisions WHERE workflow_definition_id=$1 ORDER BY revision", [workflowId])).rows;
      assert.deepEqual(history.slice(0,2).map(row => row.definition), [definition,definition]);
      assert.equal(history[2].revision,3);
      assert.deepEqual(history[2].definition.steps[0], { ...definition.steps[0],
        profile: "019c0000-0000-7000-8000-000000000525",
        runOverride: { providerRevisionId: "019c0000-0000-7000-8000-000000000521", settings: {} } });
      assert.deepEqual(history[2].definition.steps[1], definition.steps[1]);
      assert((await client.query("SELECT state FROM providers.profile_revisions WHERE id IN ('019c0000-0000-7000-8000-000000000575','019c0000-0000-7000-8000-000000000565')")).rows.every(row => row.state === "Retired"));
      await client.query("ROLLBACK");
    } finally { client.release(); }
  } finally { await upgraded.end(); await admin.end(); }
}
