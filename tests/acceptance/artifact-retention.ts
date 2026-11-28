import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, writeFile, mkdir, symlink, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Pool } from "pg";
import { createPostgresArtifactRepository } from "../../src/infrastructure/artifacts.js";
import { createPostgresBackupRepository } from "../../src/infrastructure/backup.js";
import { createPostgresAccessRepository } from "../../src/infrastructure/security.js";
import { createFilePayloadStore } from "../../src/infrastructure/payload-storage.js";
import { createArtifactService } from "../../src/artifacts/service.js";
import { createTemporaryRetention } from "../../src/infrastructure/temporary-retention.js";
import { hermesActions, type PlatformAction } from "../../src/security/access.js";
import { retentionLock } from "../../src/infrastructure/retention.js";

const day=24*60*60*1000;

/** No inference: real PostgreSQL, explicit migration and filesystem, injected age clock. */
export async function verifyArtifactRetention(databaseUrl: string) {
  const admin=new Pool({connectionString:databaseUrl});
  const url=new URL(databaseUrl); url.pathname=`/retention_${randomUUID().replaceAll("-","")}`;
  await admin.query(`CREATE DATABASE "${url.pathname.slice(1)}"`);
  const pool=new Pool({connectionString:url.toString()});
  const root=await mkdtemp(join(tmpdir(),"t126-retention-"));
  const store=createFilePayloadStore(root);
  const repo=createPostgresArtifactRepository(pool);
  const directory=new URL("../../src/infrastructure/migrations/",import.meta.url);
  const base=new Date(); let now=new Date(base);
  const service=createArtifactService({repository:repo,payloadStore:store,clock:()=>now,createId:randomUUID,createToken:()=>randomUUID()});
  let bytes=0;
  async function artifact(shared?: {sha256:string;storageKey:string}) {
    const id=randomUUID(); const payload=Buffer.from(`t126 fixture ${++bytes}`);
    const sha256=shared?.sha256 ?? createHash("sha256").update(payload).digest("hex");
    const storageKey=shared?.storageKey ?? `fixtures/${id}`;
    if (!shared) await store.write(storageKey,[payload]);
    const descriptor=randomUUID();
    await pool.query("INSERT INTO artifacts.payload_objects(sha256,storage_key,size_bytes,created_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",[sha256,storageKey,payload.length,base]);
    await pool.query("INSERT INTO artifacts.content_descriptors(id,media_type,size_bytes,sha256,created_at) VALUES($1,'application/pdf',$2,$3,$4)",[descriptor,payload.length,sha256,base]);
    await pool.query("INSERT INTO artifacts.artifacts(id,content_descriptor_id,disposition,created_at) VALUES($1,$2,'Available',$3)",[id,descriptor,base]);
    return {id,sha256,storageKey};
  }
  try {
    await pool.query("CREATE TABLE public.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())");
    const migrations=(await readdir(directory)).filter(f=>f.endsWith(".sql")).sort();
    for (const file of migrations.filter(f=>f<"0063")) {
      await pool.query(await readFile(new URL(file,directory),"utf8"));
      await pool.query("INSERT INTO public.schema_migrations(name) VALUES($1)",[file.replace(/\.sql$/," ").trim()]);
    }
    const legacy=await artifact();
    const migration=await readFile(new URL("0063_artifact_retention.sql",directory),"utf8");
    const actions=/VALUES\(ARRAY\[(.*?)\]::text\[\]/s.exec(migration)![1]!.match(/'([^']+)'/g)!.map(s=>s.slice(1,-1)) as PlatformAction[];
    const upgradeIds:string[]=[];
    for (const [kind,allowed,expiry] of [["web",actions,false],["web",["GetArtifact"],false],["hermes",hermesActions,false],["web",actions,true]] as const) {
      const instance=randomUUID();
      await createPostgresAccessRepository(pool).bootstrapClientIdentity({displayName:"T126 upgrade",channelKind:kind,instanceId:instance,
        clientCredential:randomUUID(),channelActions:allowed,grantedActions:allowed,policyActions:allowed,now:base,createId:randomUUID});
      const id=(await pool.query<{id:string}>("SELECT id FROM security.client_identities WHERE instance_id=$1",[instance])).rows[0]!.id;
      upgradeIds.push(id);
      if (expiry) await pool.query("UPDATE security.authorization_grants SET expires_at=now()+interval '1 day' WHERE client_identity_id=$1",[id]);
    }
    await pool.query(migration);
    await pool.query("INSERT INTO public.schema_migrations(name) VALUES('0063_artifact_retention')");
    for (let i=0;i<upgradeIds.length;i++) {
      const row=(await pool.query(`SELECT i.channel_actions,g.granted_actions,p.allowed_actions FROM security.client_identities i
        JOIN security.authorization_grants g ON g.client_identity_id=i.id JOIN security.authorization_policies p ON p.client_identity_id=i.id WHERE i.id=$1`,[upgradeIds[i]])).rows[0]!;
      for (const values of Object.values(row) as string[][]) for (const action of ["PinArtifact","UnpinArtifact"]) assert.equal(values.includes(action),i===0);
    }
    assert.deepEqual(await repo.findRetention!(legacy.id),{policyRevision:"retention-v1",classification:"Unclassified",since:null,pinned:false});
    // Preserve the historical0063 upgrade assertions above, then use the current
    // schema on both sides of the exact whole-row snapshot replay below.
    for (const file of migrations.filter(f=>f>"0063_artifact_retention.sql")) {
      await pool.query(await readFile(new URL(file,directory),"utf8"));
      await pool.query("INSERT INTO public.schema_migrations(name) VALUES($1)",[file.replace(/\.sql$/," ").trim()]);
    }
    const instanceId=randomUUID();
    await createPostgresAccessRepository(pool).bootstrapClientIdentity({displayName:"T126 isolated Owner",channelKind:"web",instanceId,
      clientCredential:randomUUID(),channelActions:["PinArtifact","UnpinArtifact"],grantedActions:["PinArtifact","UnpinArtifact"],
      policyActions:["PinArtifact","UnpinArtifact"],now:base,createId:randomUUID});
    const identity=(await pool.query<{id:string}>("SELECT id FROM security.client_identities WHERE instance_id=$1",[instanceId])).rows[0]!.id;
    const source=await artifact();
    await pool.query("UPDATE artifacts.artifacts SET retention_class='Original',retention_since=$2 WHERE id=$1",[source.id,base]);
    async function operation(inputId=source.id,status="Succeeded") {
      const id=randomUUID(),job=randomUUID();
      await pool.query(`INSERT INTO execution.operation_runs(id,client_identity_id,capability_id,input_artifact_id,catalog_snapshot_id,
        capability_binding_id,provider_revision_id,status,phase,created_at,correlation_id,causation_id)
        VALUES($1,$2,'InspectPdf',$3,'01990000-0000-7000-8000-000000000004','01990000-0000-7000-8000-000000000003',
        '01990000-0000-7000-8000-000000000002',$4,'Completed',$5,$1,$1)`,[id,identity,inputId,status,base]);
      await pool.query(`INSERT INTO execution.jobs(id,operation_run_id,status,created_at,deadline_at,resource_requirement)
        VALUES($1,$2,$3,$4,$5,'{}')`,[job,id,status,base,new Date(base.getTime()+365*day)]);
      return {id,job};
    }
    const producer=await operation();
    async function output(shared?: {sha256:string;storageKey:string}) {
      const a=await artifact(shared);
      // Exercise the production Artifacts provenance classification trigger.
      await pool.query(`INSERT INTO artifacts.operation_provenance(artifact_id,operation_run_id,input_artifact_id,output_port,created_at)
        VALUES($1,$2,$3,'fixture',$4)`,[a.id,producer.id,source.id,base]);
      assert.equal((await repo.findRetention!(a.id))!.classification,"UnselectedResult");
      return a;
    }
    const candidate=await output(),shared=await artifact(candidate);
    await repo.updateArtifactDisplay({artifactId:candidate.id,clientIdentityId:identity,idempotencyKey:randomUUID(),expectedVersion:1,
      display:{displayName:"",tags:["pinned"],classifications:["Original"],notes:""},updatedAt:base});
    now=new Date(base.getTime()+30*day-1);
    assert.equal((await service.previewRetention()).length,0);
    assert.deepEqual(await service.reconcileRetention(),[]);
    now=new Date(base.getTime()+30*day);
    const preview=await service.previewRetention();
    assert.equal(preview.find(a=>a.id===candidate.id)!.eligible,true,"free-form labels grant no protection");
    assert.equal((await repo.findArtifactDisposition(candidate.id))!.disposition,"Available");
    assert.deepEqual(await service.reconcileRetention(1),[{id:candidate.id,transition:"Requested"}]);
    assert.deepEqual(await service.reconcileRetention(1),[]);
    assert.equal((await repo.findArtifactDisposition(candidate.id))!.purgeEligibleAt!.getTime(),now.getTime()+7*day);
    const pin={artifactId:candidate.id,clientIdentityId:identity,idempotencyKey:randomUUID(),expectedVersion:3,pinned:true};
    const pinned=await service.setPin(pin);
    assert.equal(pinned.pinned,true);
    assert.deepEqual(await service.setPin(pin),pinned);
    await assert.rejects(service.setPin({...pin,pinned:false}),{code:"idempotency_key_conflict"});
    await assert.rejects(service.setPin({...pin,idempotencyKey:randomUUID()}),{code:"version_conflict"});
    assert.equal((await repo.findArtifactDisposition(candidate.id))!.disposition,"Available");
    now=new Date(base.getTime()+70*day);
    assert.deepEqual(await service.reconcileRetention(),[]);
    const unpinned=await service.setPin({...pin,idempotencyKey:randomUUID(),expectedVersion:pinned.resourceVersion,pinned:false});
    await service.reconcileRetention();
    // Explicit Owner request supersedes a policy request and is never silently restored by pinning.
    await service.requestDeletion({artifactId:candidate.id,clientIdentityId:identity,idempotencyKey:randomUUID(),expectedVersion:unpinned.resourceVersion+1,reason:"Explicit Owner request"});
    const ownerVersion=(await repo.findArtifactDisposition(candidate.id))!.resourceVersion;
    await service.setPin({...pin,idempotencyKey:randomUUID(),expectedVersion:ownerVersion});
    assert.equal((await repo.findArtifactDisposition(candidate.id))!.disposition,"Deletion Requested");
    now=new Date(now.getTime()+7*day-1);
    assert.deepEqual(await service.purgeDue(),[]);
    now=new Date(now.getTime()+1);
    await service.purgeDue();
    assert.equal((await repo.findArtifactDisposition(candidate.id))!.disposition,"Deleted");
    assert.equal(await store.exists(candidate.storageKey),true,"shared logical identity protects payload");
    assert.equal((await repo.findArtifactDisposition(shared.id))!.disposition,"Available");
    assert.equal((await repo.findArtifactDisposition(legacy.id))!.disposition,"Available");
    assert.equal((await repo.findArtifactDisposition(source.id))!.disposition,"Available");

    // Policy purge with an active Backup pin is cancelled; explicit Owner purge
    // instead keeps its tombstone while the existing physical pin protocol defers bytes.
    const backupOutput=await output();
    await service.reconcileRetention();
    const backupId=randomUUID();
    await pool.query("INSERT INTO control_plane.backups(id,client_identity_id,status,backup_directory,created_at) VALUES($1,$2,'InProgress','t126-isolated-fixture',$3)",[backupId,identity,now]);
    await pool.query("INSERT INTO artifacts.backup_payload_pins(backup_id,sha256,pinned_at,expires_at) VALUES($1,$2,$3,$4)",[backupId,backupOutput.sha256,now,new Date(now.getTime()+20*day)]);
    now=new Date(now.getTime()+7*day);
    await service.purgeDue();
    assert.equal((await repo.findArtifactDisposition(backupOutput.id))!.disposition,"Available");
    assert(await store.exists(backupOutput.storageKey));
    await pool.query("DELETE FROM artifacts.backup_payload_pins WHERE backup_id=$1",[backupId]);
    await service.reconcileRetention();
    now=new Date(now.getTime()+7*day);
    await service.purgeDue();
    assert.equal((await repo.findArtifactDisposition(backupOutput.id))!.disposition,"Deleted");
    assert.equal(await store.exists(backupOutput.storageKey),false);

    // A real selection transaction wins the policy lock and restores only its policy request.
    const selected=await output(),experiment=randomUUID();
    await pool.query("INSERT INTO experiments.experiments(id,name,status,manifest,manifest_fingerprint,created_at) VALUES($1,'T126','Completed','{}','fixture',$2)",[experiment,base]);
    await service.reconcileRetention();
    now=new Date(now.getTime()+7*day);
    const selector=await pool.connect();
    await selector.query("BEGIN"); await selector.query(retentionLock);
    let purgeSettled=false;
    const purge=service.purgeDue().finally(()=>{purgeSettled=true;});
    await selector.query(`INSERT INTO experiments.result_selections(id,experiment_id,variant_id,artifact_id,target_purpose,selected_by,authority,reason,created_at)
      VALUES($1,$2,'fixture',$3,'fixture',$4,'{}','Explicit selection',$5)`,[randomUUID(),experiment,selected.id,identity,now]);
    assert.equal(purgeSettled,false);
    await selector.query("COMMIT");selector.release();await purge;
    assert.equal((await repo.findArtifactDisposition(selected.id))!.disposition,"Available");
    assert.deepEqual(await service.reconcileRetention(),[]);
    const active=await output();
    const consumer=await operation(active.id,"Queued");
    assert.equal((await service.previewRetention()).find(a=>a.id===active.id)!.reason,"Active operation");
    await service.reconcileRetention();
    assert.equal((await repo.findArtifactDisposition(active.id))!.disposition,"Available");
    await pool.query("UPDATE execution.operation_runs SET status='Succeeded' WHERE id=$1",[consumer.id]);
    await pool.query("UPDATE execution.jobs SET status='Succeeded' WHERE id=$1",[consumer.job]);
    await service.reconcileRetention();
    // A start inserted during grace atomically cancels the policy request.
    await operation(active.id,"Queued");
    assert.equal((await repo.findArtifactDisposition(active.id))!.disposition,"Available");

    const raced=await output();await service.reconcileRetention();
    now=new Date(now.getTime()+7*day);
    const pinner=await pool.connect();await pinner.query("BEGIN");await pinner.query(retentionLock);
    const pending=service.purgeDue();
    await pinner.query("UPDATE artifacts.artifacts SET owner_pinned=true WHERE id=$1",[raced.id]);
    await pinner.query("COMMIT");pinner.release();await pending;
    assert.equal((await repo.findArtifactDisposition(raced.id))!.disposition,"Available");
    assert(await store.exists(raced.storageKey));

    // Real terminal Attempt + persisted Raw Evidence; live creator is retained.
    const attempt=randomUUID();
    await pool.query(`INSERT INTO execution.job_attempts(id,job_id,worker_instance_id,lease_generation,status,sandbox_network,argv,started_at)
      VALUES($1,$2,'T126',1,'Succeeded','Denied','[]',$3)`,[attempt,producer.job,base]);
    await pool.query("INSERT INTO execution.raw_evidence(id,operation_run_id,job_attempt_id,media_type,evidence,created_at) VALUES($1,$2,$3,'application/json','{}',$4)",[randomUUID(),producer.id,attempt,base]);
    const temporary=createTemporaryRetention(pool,{root,clock:()=>now,payloadStore:store});
    const scratch=await temporary.register(attempt);
    const candidateKey=`candidate/${attempt}/${randomUUID()}`;
    await temporary.registerStaging(scratch,candidateKey);
    await store.writeQuarantine(candidateKey,(async function*(){yield Buffer.from("abandoned candidate");})(),1024);
    await writeFile(join(scratch,"scratch"),"owned scratch");
    now=new Date(now.getTime()+day-1);assert.deepEqual(await temporary.reconcile({preview:true}),[]);
    now=new Date(now.getTime()+1);assert.deepEqual(await temporary.reconcile(),[],"live Worker retains its scratch");
    await pool.query("UPDATE execution.temporary_directories SET owner_pid=2147483647 WHERE path=$1",[scratch]);
    // Keep even a terminal directory while an orphan process still has its cwd there.
    const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{cwd:scratch,stdio:"ignore"});await once(child,"spawn");
    assert.deepEqual(await temporary.reconcile(),[]);
    child.kill("SIGTERM");await once(child,"exit");
    assert.deepEqual(await temporary.reconcile({preview:true}),[scratch]);
    await access(scratch);
    assert.deepEqual(await temporary.reconcile(),[scratch]);
    assert.deepEqual(await temporary.reconcile(),[]);
    await assert.rejects(access(scratch));
    assert.equal(await store.exists(candidateKey),false);
    const unsafe=await temporary.register(attempt),outside=join(root,"owner-data");await mkdir(outside);await writeFile(join(outside,"keep"),"Owner fixture");
    // A registered path replaced by a symlink is never traversed or removed.
    const {rm}=await import("node:fs/promises");await rm(unsafe,{recursive:true});await symlink(outside,unsafe);
    now=new Date(now.getTime()+day);
    await pool.query("UPDATE execution.temporary_directories SET owner_pid=2147483647 WHERE path=$1",[unsafe]);
    assert.deepEqual(await temporary.reconcile(),[]);await access(join(outside,"keep"));
    const transitions=(await pool.query("SELECT transition,reason FROM artifacts.retention_events")).rows;
    for (const stage of ["Classified","Pinned","Unpinned","Requested","Cancelled","Purged"]) assert(transitions.some(t=>t.transition===stage));
    // Exact real snapshot replay must not re-run classification or reference
    // admission triggers, and normal trigger enforcement must resume afterwards.
    const backup=createPostgresBackupRepository(pool),snapshotId=randomUUID(),snapshotRoot=join(root,"snapshot");
    await backup.createBackupRecord({id:snapshotId,clientIdentityId:identity,backupDirectory:snapshotRoot,status:"InProgress",createdAt:now});
    await backup.takeConsistentSnapshot({backupId:snapshotId,outputDirectory:snapshotRoot,pinExpiryMs:60_000});
    const restoreUrl=new URL(databaseUrl);restoreUrl.pathname=`/retention_restore_${randomUUID().replaceAll("-","")}`;
    await admin.query(`CREATE DATABASE "${restoreUrl.pathname.slice(1)}"`);
    const restored=new Pool({connectionString:restoreUrl.toString()});
    try {
      await restored.query("CREATE TABLE public.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())");
      for (const file of migrations) await restored.query(await readFile(new URL(file,directory),"utf8"));
      await restored.query(await readFile(join(snapshotRoot,"database/snapshot.sql"),"utf8"));
      const tables=JSON.parse(await readFile(join(snapshotRoot,"database/tables.json"),"utf8")) as Record<string,unknown[]>;
      for (const [table,rows] of Object.entries(tables)) {
        assert(/^[a-z_]+\.[a-z_]+$/.test(table));
        const result=await restored.query(`SELECT NOT EXISTS (
          (SELECT to_jsonb(t) FROM ${table} t EXCEPT ALL SELECT value FROM jsonb_array_elements($1::jsonb))
          UNION ALL (SELECT value FROM jsonb_array_elements($1::jsonb) EXCEPT ALL SELECT to_jsonb(t) FROM ${table} t)
        ) AS exact`,[JSON.stringify(rows)]);
        assert.equal(result.rows[0].exact,true,`Exact snapshot replay: ${table}`);
      }
      assert.equal((await restored.query("SELECT tgenabled FROM pg_trigger WHERE tgname='retention_selection'")).rows[0].tgenabled,"O");
      await assert.rejects(restored.query(`INSERT INTO execution.operation_runs(id,client_identity_id,capability_id,input_artifact_id,catalog_snapshot_id,
        capability_binding_id,provider_revision_id,status,phase,created_at,correlation_id,causation_id)
        SELECT $1,client_identity_id,capability_id,$2,catalog_snapshot_id,capability_binding_id,provider_revision_id,status,phase,created_at,$1,$1
        FROM execution.operation_runs WHERE id=$3`,[randomUUID(),candidate.id,producer.id]),/artifact_not_available/);
    } finally {await restored.end();}
    await backup.releasePins(snapshotId);
    return {database:url.pathname.slice(1),root,transitions:transitions.length,checks:"30d/7d/24h, legacy/original, display labels, Owner pin/replay/version, selection/start/pin races, Backup pin, shared bytes, real orphan process, symlink"};
  } finally {await pool.end();await admin.end();}
}

export async function verifyArtifactRetentionHttp(input:{pool:Pool;baseUrl:string;cookie:string;artifactId:string}) {
  const request=async(path:string,body?:unknown,key=randomUUID(),cookie=input.cookie)=>{
    const response=await fetch(`${input.baseUrl}/api${path}`,{method:body===undefined?"GET":"POST",headers:{cookie,"content-type":"application/json","idempotency-key":key},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,value:await response.json()};
  };
  const path=`/artifacts/${input.artifactId}`;
  const initial=await request(path);assert.equal(initial.value.retention.classification,"Original");
  const key=randomUUID(),body={expectedVersion:initial.value.resourceVersion};
  const first=await request(`${path}/pin`,body,key);assert.equal(first.status,200,JSON.stringify(first));assert.equal(first.value.pinned,true);
  assert.deepEqual(await request(`${path}/pin`,body,key),first);
  assert.equal((await request(`${path}/pin`,body)).status,409);
  assert.equal((await request(`${path}/unpin`,{expectedVersion:first.value.resourceVersion})).status,200);
  assert.equal((await request(`${path}/pin`,body,randomUUID(),"")).status,401);
  assert.equal((await request("/artifacts/retention-preview")).status,200);
  const credential=randomUUID();
  await createPostgresAccessRepository(input.pool).bootstrapClientIdentity({displayName:"T126 Hermes denial",channelKind:"hermes",instanceId:randomUUID(),clientCredential:credential,
    channelActions:hermesActions,grantedActions:hermesActions,policyActions:hermesActions,now:new Date(),createId:randomUUID});
  const api=process.env.API_INTERNAL_URL!;
  const session=await fetch(`${api}/owner/sessions`,{method:"POST",headers:{authorization:`ClientCredential ${credential}`,"idempotency-key":randomUUID()}});
  assert.equal(session.status,201);const {sessionToken}=await session.json();
  for (const action of ["pin","unpin"]) {
    const denied=await fetch(`${api}${path}/${action}`,{method:"POST",headers:{authorization:`Bearer ${sessionToken}`,"idempotency-key":randomUUID(),"content-type":"application/json"},body:JSON.stringify({expectedVersion:first.value.resourceVersion+1})});
    assert.equal(denied.status,403);
  }
}
