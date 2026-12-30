import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { getDb } from "../db/index";
import { agents, executionGrants, executionGrantJobs, serverMembers, servers } from "../db/schema";

export const executionActions = ["release.check", "isolation.smoke"] as const;
export type ExecutionAction = typeof executionActions[number];
export const registeredProject = "raft";
const releaseIdPattern = /^raft-\d{8}-\d{6}$/;
const isolationVersionPattern = /^(?:[a-f0-9]{8}|[a-f0-9]{40})$/;
const confirmationWindowMs = 5 * 60 * 1000;
export const checkTimeoutMs = 120_000;
export const smokeTimeoutMs = 660_000;

export function validExecutionVersion(action: ExecutionAction, version: string) {
  return (action === "release.check" ? releaseIdPattern : isolationVersionPattern).test(version);
}

type Agent = { serverId: string; agentId: string };
type Owner = { serverId: string; userId: string };
type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
export class ExecutionGrantError extends Error {
  constructor(readonly code: string, readonly status = 403) { super(code); }
}

async function requireOwner(tx: Tx, owner: Owner) {
  const [member] = await tx.select({role:serverMembers.role}).from(serverMembers).where(and(
    eq(serverMembers.serverId,owner.serverId),eq(serverMembers.userId,owner.userId),
  )).for("update");
  if(member?.role!=="owner")throw new ExecutionGrantError("OWNER_REQUIRED");
}

async function lockGrant(tx: Tx, serverId: string, id: string) {
  const [grant] = await tx.select().from(executionGrants).where(and(
    eq(executionGrants.serverId,serverId),eq(executionGrants.id,id),
  )).for("update");
  if (!grant) throw new ExecutionGrantError("GRANT_MISSING",404);
  return grant;
}

async function getAgent(tx:Tx, principal:Agent) {
  const [agent]=await tx.select({name:agents.name}).from(agents).where(and(
    eq(agents.id,principal.agentId),eq(agents.serverId,principal.serverId),isNull(agents.deletedAt),
  )).for("share");
  if(!agent)throw new ExecutionGrantError("AGENT_REQUIRED");
  return agent;
}

export async function createExecutionRequest(principal: Agent, actions: ExecutionAction[]) {
  return getDb().transaction(async tx=>{
    const agent=await getAgent(tx,principal);
    const id=randomUUID(), approveBefore=new Date(Date.now()+confirmationWindowMs);
    const scope=[...actions].sort();
    const version=createHash("sha256").update(JSON.stringify([id,principal.serverId,principal.agentId,
      agent.name,registeredProject,"test",scope,approveBefore.toISOString(),"until_revoked"])).digest("hex");
    const [grant]=await tx.insert(executionGrants).values({id,...principal,agentLabel:agent.name,
      project:registeredProject,actions:scope,approveBefore,version}).returning();
    return grant!;
  });
}

export async function listExecutionGrants(owner: Owner) {
  return getDb().transaction(async tx=>{
    await requireOwner(tx,owner);
    // Keep every still-revocable grant visible, even after many newer requests.
    return tx.select().from(executionGrants).where(and(eq(executionGrants.serverId,owner.serverId),
      isNull(executionGrants.revokedAt),or(isNotNull(executionGrants.approvedAt),gt(executionGrants.approveBefore,new Date())),
    )).orderBy(desc(executionGrants.createdAt));
  });
}

export async function approveExecutionGrant(owner:Owner,id:string,version:string,enabled:ExecutionAction[]) {
  return getDb().transaction(async tx=>{
    await requireOwner(tx,owner);
    const grant=await lockGrant(tx,owner.serverId,id);
    if(grant.approvedAt || grant.revokedAt || grant.version!==version || grant.approveBefore<=new Date()) {
      throw new ExecutionGrantError("STALE_PREVIEW",409);
    }
    if(!grant.actions.every(action=>enabled.includes(action)))throw new ExecutionGrantError("ACTION_DISABLED",409);
    await getAgent(tx,{serverId:owner.serverId,agentId:grant.agentId});
    const [updated]=await tx.update(executionGrants).set({approvedAt:new Date(),approvedBy:owner.userId})
      .where(eq(executionGrants.id,id)).returning();
    return updated!;
  });
}

export async function revokeExecutionGrant(owner:Owner,id:string) {
  return getDb().transaction(async tx=>{
    await requireOwner(tx,owner);
    const grant=await lockGrant(tx,owner.serverId,id);
    if (grant.revokedAt) return grant;
    const now=new Date();
    const [updated]=await tx.update(executionGrants).set({revokedAt:now,revokedBy:owner.userId})
      .where(eq(executionGrants.id,id)).returning();
    await tx.update(executionGrantJobs).set({state:"stopped",finishedAt:now}).where(and(
      eq(executionGrantJobs.grantId,id),eq(executionGrantJobs.state,"queued"),
    ));
    return updated!;
  });
}

export async function enqueueExecutionJob(agent:Agent,id:string,action:ExecutionAction,release:string) {
  return getDb().transaction(async tx=>{
    const grant=await lockGrant(tx,agent.serverId,id);
    if(grant.agentId!==agent.agentId || !grant.actions.includes(action))throw new ExecutionGrantError("SCOPE_MISMATCH");
    if(grant.revokedAt)throw new ExecutionGrantError("GRANT_REVOKED");
    if(!grant.approvedAt)throw new ExecutionGrantError("GRANT_REQUIRED");
    await getAgent(tx,agent);
    const key=and(eq(executionGrantJobs.grantId,id),eq(executionGrantJobs.action,action),eq(executionGrantJobs.release,release));
    const [old]=await tx.select().from(executionGrantJobs).where(key);
    if(old)return old;
    const [job]=await tx.insert(executionGrantJobs).values({grantId:id,action,release}).returning();
    return job!;
  });
}

export async function getExecutionJob(agent:Agent,id:string) {
  const [row]=await getDb().select({job:executionGrantJobs}).from(executionGrantJobs).innerJoin(executionGrants,
    eq(executionGrantJobs.grantId,executionGrants.id)).where(and(eq(executionGrantJobs.id,id),
    eq(executionGrants.serverId,agent.serverId),eq(executionGrants.agentId,agent.agentId)));
  if(!row)throw new ExecutionGrantError("JOB_MISSING",404);
  return row.job;
}

export async function startNextExecutionJob(serverId:string,enabled: ExecutionAction[]) {
  if (!enabled.length) return null;
  return getDb().transaction(async tx=>{
    // One execution per server across workers prevents two jobs from sharing the isolation stack.
    const [server]=await tx.select({id:servers.id}).from(servers).where(eq(servers.id,serverId)).for("update");
    if(!server)return null;
    const [running]=await tx.select({id:executionGrantJobs.id}).from(executionGrantJobs)
      .innerJoin(executionGrants,eq(executionGrantJobs.grantId,executionGrants.id)).where(and(
        eq(executionGrants.serverId,serverId),eq(executionGrantJobs.state,"running"),
      )).limit(1);
    if(running)return null;
    // Do not lock the job before its grant. Revoke locks the same grant first.
    const [candidate]=await tx.select({id:executionGrantJobs.id,grantId:executionGrantJobs.grantId})
      .from(executionGrantJobs).innerJoin(executionGrants,eq(executionGrantJobs.grantId,executionGrants.id))
      .where(and(eq(executionGrantJobs.state,"queued"),eq(executionGrants.serverId,serverId),
        inArray(executionGrantJobs.action,enabled))).orderBy(asc(executionGrantJobs.createdAt)).limit(1);
    if(!candidate) return null;
    const grant=await lockGrant(tx,serverId,candidate.grantId);
    if(!grant.approvedAt || grant.revokedAt)return null;
    const [agent]=await tx.select({id:agents.id}).from(agents).where(and(
      eq(agents.id,grant.agentId),eq(agents.serverId,serverId),isNull(agents.deletedAt),
    )).for("share");
    if(!agent) {
      await tx.update(executionGrantJobs).set({state:"stopped",finishedAt:new Date()})
        .where(and(eq(executionGrantJobs.id,candidate.id),eq(executionGrantJobs.state,"queued")));
      return null;
    }
    const [job]=await tx.update(executionGrantJobs).set({state:"running",startedAt:new Date()})
      .where(and(eq(executionGrantJobs.id,candidate.id),eq(executionGrantJobs.state,"queued"))).returning();
    return job ?? null;
  });
}

export async function finishExecutionJob(id:string,resultCode:number,state:"succeeded"|"failed"|"uncertain") {
  await getDb().update(executionGrantJobs).set({state,resultCode,finishedAt:new Date()})
    .where(and(eq(executionGrantJobs.id,id),eq(executionGrantJobs.state,"running")));
}

// A lost worker may have begun an operation. Record uncertainty without a second dispatch.
export async function markInterruptedExecutionJobs(serverId:string) {
  const stale=new Date(Date.now()-smokeTimeoutMs-60_000);
  const ids=getDb().select({id:executionGrants.id}).from(executionGrants).where(eq(executionGrants.serverId,serverId));
  await getDb().update(executionGrantJobs).set({state:"uncertain",finishedAt:new Date()}).where(and(
    inArray(executionGrantJobs.grantId,ids),eq(executionGrantJobs.state,"running"),lt(executionGrantJobs.startedAt,stale),
  ));
}
