import assert from "node:assert/strict";
import test from "node:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp,readFile,writeFile,rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";

test("real sandbox enforces cancellation grace when processor and descendant ignore SIGTERM",async()=> {
  const root = await mkdtemp(join(tmpdir(),"t124-grace-"));
  const script = join(root,"ignore.py"), launcher = join(root,"sandbox"), ready = join(root,"ready");
  await writeFile(script,`import os,signal,sys,time\nsignal.signal(signal.SIGTERM,signal.SIG_IGN)\npid=os.fork()\nif pid: open(sys.argv[4],'w').write(str(pid))\nwhile True: time.sleep(1)\n`);
  await promisify(execFile)("cc",["-O2","-Wall","-Wextra",`-DPYTHON_EXECUTABLE="/usr/bin/python3"`,`-DSURYA_OCR_SCRIPT=${JSON.stringify(script)}`,"-o",launcher,"src/execution/sandbox-launcher.c"]);
  const child = spawn(launcher,["surya-ocr","Quality",join(root,"input"),ready,join(root,"output"),join(root,"usage")],{stdio:"ignore"});
  let descendant: number | undefined;
  let passed = false;
  try {
    for (let i=0;i<100;i++) {
      const value = await readFile(ready,"utf8").catch(()=>"");
      if (value) { descendant = Number(value); break; }
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert(descendant,"processor starts before cancellation");
    const exit = once(child,"exit"), start = Date.now(); child.kill("SIGTERM");
    const repeated = setTimeout(()=>child.kill("SIGTERM"),4000);
    const [code] = await exit;
    clearTimeout(repeated);
    assert.notEqual(code,0);
    assert(Date.now()-start >= 4500,"SIGKILL follows its own grace period");
    assert(Date.now()-start < 8000,"repeated cancellation cannot renew grace");
    const state = await readFile(`/proc/${descendant}/stat`,"utf8").catch(()=>"");
    assert(!state || state.split(" ")[2] === "Z","inference descendant has exited");
    passed = true;
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    if (passed) await rm(root,{recursive:true,force:true});
    else console.error(`Cancellation grace failure retained: ${root}`);
  }
});
