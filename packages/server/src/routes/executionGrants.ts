import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { isPersonsOwnSession } from "./integrations";
import { isOwnerDispatch } from "../services/ownerDispatchMark";
import { approveExecutionGrant, createExecutionRequest, enqueueExecutionJob, executionActions,
  ExecutionGrantError, getExecutionJob, listExecutionGrants, registeredProject, validExecutionVersion,
  revokeExecutionGrant, type ExecutionAction } from "../services/executionGrantService";
import { executionRegistry, type ExecutionRegistry } from "../services/executionGrantWorker";

const id=z.uuid();
const action=z.enum(executionActions);
const scope=z.strictObject({project:z.literal(registeredProject),environment:z.literal("test"),
  actions:z.array(action).min(1).max(executionActions.length).refine(values=>new Set(values).size===values.length)});
const approveBody=z.strictObject({version:z.string().regex(/^[a-f0-9]{64}$/)});
const revokeBody=z.strictObject({});
const jobBody=z.strictObject({grantId:id,project:z.literal(registeredProject),environment:z.literal("test"),
  action,release:z.string().max(40)}).refine(value=>validExecutionVersion(value.action,value.release));

function handle(fn:(req:Request,res:Response)=>Promise<unknown>) {
  return (req:Request,res:Response,next:NextFunction)=>{
    res.set("Cache-Control","no-store");
    void fn(req,res).catch(error=>{
      if(error instanceof ExecutionGrantError){res.status(error.status).json({code:error.code});return;}
      if(error instanceof z.ZodError){res.status(400).json({code:"BAD_REQUEST"});return;}
      next(error);
    });
  };
}
function enabledActions(registry:ExecutionRegistry|null) {
  return Object.keys(registry?.scripts ?? {}) as ExecutionAction[];
}
function ownerPrincipal(req:Request,registry:ExecutionRegistry|null) {
  const serverId=id.parse(req.params.serverId);
  if(!registry || registry.serverId!==serverId)throw new ExecutionGrantError("NOT_CONFIGURED",404);
  if(!req.userId || !req.sessionFamilyId || !isPersonsOwnSession(req) || isOwnerDispatch(req)) {
    throw new ExecutionGrantError("OWNER_REQUIRED");
  }
  return {serverId,userId:req.userId};
}
function agentPrincipal(req:Request,registry:ExecutionRegistry|null) {
  const {serverId,actingAgentId}=req;
  if(!serverId || !registry || registry.serverId!==serverId)throw new ExecutionGrantError("NOT_CONFIGURED",404);
  if(!actingAgentId || req.principalKind!=="agent_credential" || !req.agentCredentialScopes?.includes("tasks")) {
    throw new ExecutionGrantError("AGENT_REQUIRED");
  }
  return {serverId,agentId:actingAgentId};
}

export function createExecutionGrantOwnerRouter(registry=executionRegistry) {
  const router=Router({mergeParams:true});
  router.get("/",handle(async(req,res)=>{
    const grants=await listExecutionGrants(ownerPrincipal(req,registry));
    return res.json({grants,actions:enabledActions(registry)});
  }));
  router.post("/:grantId/approve",handle(async(req,res)=>{
    const owner=ownerPrincipal(req,registry);
    const {version}=approveBody.parse(req.body);
    return res.json(await approveExecutionGrant(owner,id.parse(req.params.grantId),version,enabledActions(registry)));
  }));
  router.post("/:grantId/revoke",handle(async(req,res)=>{
    const owner=ownerPrincipal(req,registry);
    revokeBody.parse(req.body);
    return res.json(await revokeExecutionGrant(owner,id.parse(req.params.grantId)));
  }));
  return router;
}

// Mounted inside the native sk_agent_* router and registered in routeAuthPolicy.
export function createExecutionGrantAgentRouter(registry=executionRegistry) {
  const router=Router();
  router.post("/requests",handle(async(req,res)=>{
    const principal=agentPrincipal(req,registry);
    const {actions}=scope.parse(req.body);
    if(!actions.every(value=>enabledActions(registry).includes(value)))throw new ExecutionGrantError("ACTION_DISABLED",409);
    return res.status(201).json(await createExecutionRequest(principal,actions));
  }));
  router.post("/jobs",handle(async(req,res)=>{
    const principal=agentPrincipal(req,registry);
    const input=jobBody.parse(req.body);
    if(!enabledActions(registry).includes(input.action))throw new ExecutionGrantError("ACTION_DISABLED",409);
    return res.status(202).json(await enqueueExecutionJob(principal,input.grantId,input.action,input.release));
  }));
  router.get("/jobs/:jobId",handle(async(req,res)=>res.json(await getExecutionJob(agentPrincipal(req,registry),id.parse(req.params.jobId)))));
  return router;
}
