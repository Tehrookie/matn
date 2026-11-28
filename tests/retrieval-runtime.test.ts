import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PythonE5EmbeddingProvider } from "../src/retrieval/embedding-provider.js";
import { DEFAULT_E5_EMBEDDING_SPACE } from "../src/retrieval/embedding-space.js";

test("sequential queries reuse one loaded E5 process instead of starting another", async () => {
  const dir = await mkdtemp(join(tmpdir(), "retrieval-runtime-test-"));
  const log = join(dir, "starts"); const script = join(dir, "worker.cjs");
  await writeFile(script, `
    const fs = require('node:fs'); fs.writeFileSync(require('node:path').join(process.env.TMPDIR,'load-scratch'),Buffer.alloc(4096)); fs.appendFileSync(${JSON.stringify(log)}, process.pid+'\\n');
    function respond(payload) {
      const response = { vectors: payload.texts.map(() => [1,0]), resourceUsage: { cpuMilliseconds: 1, peakRssBytes: 12345, method: 'fixture' } };
      console.log(JSON.stringify(process.argv.includes('--serve') ? { id: payload.id, ...response } : response));
    }
    if (process.argv.includes('--serve')) {
      require('node:readline').createInterface({ input:process.stdin }).on('line', line => respond(JSON.parse(line)));
    } else { let raw='';process.stdin.on('data', b=>raw+=b);process.stdin.on('end',()=>respond(JSON.parse(raw))); }
  `);
  const provider = new PythonE5EmbeddingProvider(process.execPath, script, dir);
  try {
    const {measureApiSearch}=await import('../src/retrieval/process-measurement.js');
    const observed=await measureApiSearch(()=>provider.embedQuery("one", DEFAULT_E5_EMBEDDING_SPACE));
    assert.equal(observed.resourceMeasurement.processes.find(p=>p.role==='e5')?.temporaryStorageBytes,4096,
      'cold model startup scratch must belong to the measured request');
    await provider.embedQuery("two", DEFAULT_E5_EMBEDDING_SPACE);
    const starts = (await readFile(log, "utf8")).trim().split("\n");
    assert.equal(starts.length, 1, "a warm query must not reload the model in a new process");
  } finally {
    await (provider as unknown as { close?: () => Promise<void> }).close?.();
    await rm(dir, { recursive:true, force:true });
  }
});

import { LocalModelRuntime } from "../src/retrieval/local-model-runtime.js";
import { setTimeout as delay } from "node:timers/promises";

async function runtimeFixture(options: { timeoutMs:number; idleMs?:number; queueLimit?:number }) {
  const dir = await mkdtemp(join(tmpdir(), "model-protocol-test-"));
  const script = join(dir, "worker.cjs");
  await writeFile(script, `
    const rl=require('node:readline').createInterface({input:process.stdin});
    rl.on('line', async line => {
      const p=JSON.parse(line);
      if(p.crash) process.exit(7);
      if(p.malformed){console.log('invalid response');return;}
      await new Promise(r=>setTimeout(r,p.delay??0));
      console.log(JSON.stringify({id:p.id,label:p.label,pid:process.pid,resourceUsage:{cpuMilliseconds:1,peakRssBytes:100}}));
    });
  `);
  const runtime = new LocalModelRuntime(process.execPath, script, dir, options);
  return { runtime, async close() { await runtime.close(); await rm(dir,{recursive:true,force:true}); } };
}

test("concurrent callers are serialized and each receives its own response", async () => {
  const f=await runtimeFixture({timeoutMs:1000});
  try {
    const rows=await Promise.all([f.runtime.invoke({label:'first',delay:30}),f.runtime.invoke({label:'second'}),f.runtime.invoke({label:'third'})]);
    assert.deepEqual(rows.map(x=>x.label),['first','second','third']);
    assert.equal(new Set(rows.map(x=>x.pid)).size,1);
  } finally { await f.close(); }
});

test("bounded admission rejects excess work; queued cancellation does not kill another request", async () => {
  const f=await runtimeFixture({timeoutMs:1000,queueLimit:2});
  try {
    const first=f.runtime.invoke({label:'first',delay:100});
    const abort=new AbortController();const second=f.runtime.invoke({label:'cancelled'},abort.signal);
    await assert.rejects(f.runtime.invoke({label:'excess'}),/queue is full/);
    const rejection=assert.rejects(second,/cancelled/);abort.abort();await rejection;
    assert.equal((await first).label,'first');
    assert.equal((await f.runtime.invoke({label:'next'})).label,'next');
  } finally { await f.close(); }
});

test("timeout kills the active child and the next call recovers without automatic replay", async () => {
  const f=await runtimeFixture({timeoutMs:500});
  try {
    await assert.rejects(f.runtime.invoke({label:'slow',delay:2000}),/timed out/);
    assert.equal((await f.runtime.invoke({label:'recovered'})).label,'recovered');
  } finally { await f.close(); }
});

test("crash and malformed response fail closed and later calls start a fresh child", async () => {
  const f=await runtimeFixture({timeoutMs:1000});
  try {
    await assert.rejects(f.runtime.invoke({crash:true}),/process exited/);
    await assert.rejects(f.runtime.invoke({malformed:true}),/protocol failed/);
    assert.equal((await f.runtime.invoke({label:'recovered'})).label,'recovered');
  } finally { await f.close(); }
});

test("idle eviction releases the process and explicit close prevents new work", async () => {
  const f=await runtimeFixture({timeoutMs:1000,idleMs:30});
  try {
    const first=await f.runtime.invoke({label:'first'});await delay(90);
    const second=await f.runtime.invoke({label:'second'});assert.notEqual(first.pid,second.pid);
    await f.runtime.close();await assert.rejects(f.runtime.invoke({label:'closed'}),/closed/);
  } finally { await f.close(); }
});

test("closing with active and queued requests terminates both without hanging", async () => {
  const f=await runtimeFixture({timeoutMs:1000});
  try {
    const first=assert.rejects(f.runtime.invoke({delay:500}),/closed/);
    const second=assert.rejects(f.runtime.invoke({}),/closed/);
    await delay(50);await f.runtime.close();await Promise.all([first,second]);
  } finally { await f.close(); }
});

test("active cancellation kills only that worker and the next request recovers", async () => {
  const f=await runtimeFixture({timeoutMs:1000});
  try {
    const initial=await f.runtime.invoke({label:'initial'});
    const abort=new AbortController();
    const cancelled=assert.rejects(f.runtime.invoke({delay:500},abort.signal),/cancelled/);
    await delay(30);abort.abort();await cancelled;
    const next=await f.runtime.invoke({label:'next'});assert.notEqual(initial.pid,next.pid);
  } finally { await f.close(); }
});

test("resident memory observation includes idle workers and drops after close", async () => {
  const {residentModelMemory}=await import('../src/retrieval/local-model-runtime.js');
  const f=await runtimeFixture({timeoutMs:1000});
  try {
    await f.runtime.invoke({label:'loaded'});
    assert((await residentModelMemory())!>0);
    await f.runtime.close();assert.equal(await residentModelMemory(),0);
  } finally { await f.close(); }
});

test("resident capacity evicts the older idle model, preserving the just-used embedding worker", async () => {
  const first=await runtimeFixture({timeoutMs:1000}),second=await runtimeFixture({timeoutMs:1000}),third=await runtimeFixture({timeoutMs:1000});
  try {
    const embedding=await first.runtime.invoke({label:'embedding'});
    await second.runtime.invoke({label:'older-reranker'});await delay(10);
    await first.runtime.invoke({label:'recent-embedding'});
    await third.runtime.invoke({label:'new-reranker'});
    assert.equal(first.runtime.processId,embedding.pid);
    assert.equal(second.runtime.processId,undefined);
  } finally { await Promise.all([first.close(),second.close(),third.close()]); }
});
