import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { checkTimeoutMs, finishExecutionJob, markInterruptedExecutionJobs, registeredProject, smokeTimeoutMs, startNextExecutionJob,
  type ExecutionAction } from "./executionGrantService";

export interface ExecutionRegistry {
  serverId: string;
  python: string;
  scripts: Partial<Record<ExecutionAction,string>>;
}

function readRegistry(): ExecutionRegistry | null {
  const server=z.uuid().safeParse(process.env.RAFT_EXECUTION_GRANTS_SERVER_ID);
  if(!server.success)return null;
  const scripts:ExecutionRegistry["scripts"]={};
  for (const [action, configured] of [
    ["release.check",process.env.RAFT_EXECUTION_RELEASE_CHECK_ENTRY],
    ["isolation.smoke",process.env.RAFT_EXECUTION_ISOLATION_SMOKE_ENTRY],
  ] as const) {
    if(configured && isAbsolute(configured) && existsSync(configured))scripts[action]=configured;
  }
  const python=process.env.RAFT_EXECUTION_PYTHON || "python";
  return {serverId:server.data,python,scripts};
}

// The runtime operator registers the local entries. HTTP callers never set a URL,
// command, arguments beyond a release id, or anything from the child environment.
export const executionRegistry=readRegistry();
const childEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>new Set([
  "path","pathext","systemroot","windir","temp","tmp","home","userprofile","localappdata",
  "release_check_config","release_iso_config",
]).has(key.toLowerCase())));
const checkReceipt=z.object({
  check:z.literal("release"),project:z.literal(registeredProject),version:z.string(),status:z.literal("pass"),
  idempotencyKey:z.string(),readOnly:z.literal(true),release:z.object({observed:z.string(),matches:z.literal(true)}),
  probes:z.array(z.object({name:z.string(),ok:z.literal(true)})),
});
const smokeReceipt=z.object({
  check:z.literal("iso_smoke"),project:z.literal(registeredProject),version:z.string(),status:z.literal("pass"),
  idempotencyKey:z.string(),checks:z.object({up:z.literal("done"),probe:z.literal("done"),cleanup:z.literal("ok")}),
  probe:z.object({health:z.literal(200),auth:z.literal(401),probeExitCode:z.literal(0),probeOk:z.literal(true)}),
});
const expectedProbes=["api_auth","api_health","page","same_origin_api","version"];
const pythonEntry="import pathlib,runpy,sys; p=pathlib.Path(sys.argv.pop(1));sys.path.insert(0,str(p.parent));sys.argv[0]=str(p);runpy.run_path(str(p),run_name='__main__')";

function receiptMatches(action:ExecutionAction,release:string,stdout:string) {
  try {
    const result:unknown=JSON.parse(stdout);
    const digest=createHash("sha256").update(`${registeredProject}\n${release}`).digest("hex").slice(0,24);
    if(action==="isolation.smoke") {
      const candidate=smokeReceipt.safeParse(result);
      return candidate.success && candidate.data.version===release && candidate.data.idempotencyKey===`iso-smoke:${digest}`;
    }
    const candidate=checkReceipt.safeParse(result);
    return candidate.success && candidate.data.version===release && candidate.data.release.observed===release &&
      candidate.data.idempotencyKey===`release-check:${digest}` &&
      candidate.data.probes.map(probe=>probe.name).sort().join(",")===expectedProbes.join(",");
  } catch { return false; }
}

function invoke(registry:ExecutionRegistry,action:ExecutionAction,release:string) {
  return new Promise<{state:"succeeded"|"failed"|"uncertain",code:number}>(resolve=>{
    const script=registry.scripts[action];
    if(!script){resolve({state:"failed",code:5});return;}
    const smoke=action==="isolation.smoke";
    const args=["-I","-c",pythonEntry,script,"--project",registeredProject,"--version",release,"--timeout",smoke?"600":"60"];
    execFile(registry.python,args,{env:childEnv,windowsHide:true,encoding:"utf8",
      timeout:smoke?smokeTimeoutMs:checkTimeoutMs,maxBuffer:64*1024},(error,stdout)=>{
      if(error){
        const code=error.code;
        if(typeof code==="number" && !error.killed && !error.signal){resolve({state:"failed",code});return;}
        resolve({state:"uncertain",code:4});return;
      }
      if(!receiptMatches(action,release,stdout)){resolve({state:"failed",code:5});return;}
      resolve({state:"succeeded",code:0});
    });
  });
}

export async function runExecutionGrantOnce(registry:ExecutionRegistry) {
  const enabled=Object.keys(registry.scripts) as ExecutionAction[];
  const job=await startNextExecutionJob(registry.serverId,enabled);
  if(!job)return false;
  const result=await invoke(registry,job.action,job.release);
  await finishExecutionJob(job.id,result.code,result.state);
  return true;
}

export function startExecutionGrantWorker(registry=executionRegistry) {
  if(!registry || !Object.keys(registry.scripts).length)return {stop:async()=>{}};
  let running:Promise<void>|undefined;
  const tick=()=>{
    if(running)return;
    running=(async()=>{
      await markInterruptedExecutionJobs(registry.serverId);
      await runExecutionGrantOnce(registry);
    })().catch(()=>{console.error("[execution-grants] worker query failed");}).finally(()=>{running=undefined;});
  };
  const timer=setInterval(tick,3000);
  timer.unref();
  return {async stop(){clearInterval(timer);await running;}};
}
