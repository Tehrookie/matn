import assert from "node:assert/strict";
import test from "node:test";
import { availableCgroupMemory } from "../src/execution/cgroup-memory.js";
import { decideAdmission, type WorkerCapabilitySnapshot } from "../src/execution/admission-control.js";
const gib = 1024 ** 3;
const stats = "file 3837923328\nfile_mapped 901120\nfile_dirty 0\nfile_writeback 0\ninactive_file 550604800\nactive_file 3287322624\nunevictable 0\nshmem 0";

test("captured clean unmapped file cache no longer strands a6GiB task while preserving25%headroom", () => {
  const worker: WorkerCapabilitySnapshot = {
    schemaVersion:"worker-capability-snapshot-v1",workerInstanceId:"memory-regression",executionEnvironment:"Local",
    runtimeRevision:"node-22-python-3.13",adapters:[{id:"pypdf",revision:"pypdf-adapter-v1"}],runtimeAssets:[],
    resourceClasses:["heavy.cpu"],capacity:{cpuCores:5,memoryBytes:9*gib,temporaryStorageBytes:6*gib},
    available:{cpuCores:5,memoryBytes:availableCgroupMemory(9*gib,3968626688,stats),temporaryStorageBytes:6*gib},
    observedAt:"2026-10-14T10:45:00.000Z",
  };
  const requirement={resourceClass:"heavy.cpu" as const,cpuCores:4,memoryBytes:6*gib,temporaryStorageBytes:4*gib,
    adapter:{id:"pypdf",revision:"pypdf-adapter-v1"},runtimeRevision:worker.runtimeRevision,runtimeAssets:[]};
  const context={worker,activeAllocations:[],workerInstanceId:worker.workerInstanceId,now:new Date(worker.observedAt)};
  const allowed=decideAdmission({...context,requirement});assert.equal(allowed.admitted,true);
  if(allowed.admitted)assert.equal(allowed.allocation.headroomMemoryBytes,2.25*gib);
  assert.equal(decideAdmission({...context,requirement:{...requirement,memoryBytes:6.75*gib+1}}).admitted,false);
});
test("mapped dirty writeback and unevictable cache stay charged", () => {
  assert.equal(availableCgroupMemory(1000,900,"file 800\nactive_file 800\ninactive_file 0\nfile_mapped 200\nfile_dirty 100\nfile_writeback 100\nunevictable 100\nshmem 0"),400);
  assert.equal(availableCgroupMemory(1000,900,"file 800\nactive_file 800\ninactive_file 0\nfile_mapped 800\nshmem 0"),100);
});
test("missing or inconsistent counters cannot invent more capacity", () => {
  assert.equal(availableCgroupMemory(1000,900,undefined),100);
  assert.equal(availableCgroupMemory(1000,900,"active_file 999999"),100);
  assert.equal(availableCgroupMemory(1000,900,"file 800\ninactive_file 500\nactive_file 999999\nfile_mapped 800"),100);
});
