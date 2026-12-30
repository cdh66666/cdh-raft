/**
 * The content Worker for Raft's workspace Artifacts (S2): an entry of its
 * own (wrangler.jsonc), sharing nothing with Raft at runtime. See
 * src/services/raftContentService.ts.
 */
import { handleRaftContent, type RaftContentEnv } from "./services/raftContentService";

import { deviceShell } from "./deviceShell";

export default {
  fetch: (request: Request, env: RaftContentEnv) => deviceShell(request, env) ?? handleRaftContent(new Request(request.url.replace(/^http:/, "https:"), request), env).then((r) => { if (r.status === 101 || r.webSocket) return r; const h = new Headers(r.headers); const c = h.get("cache-control"); if (c === null || !/no-transform/i.test(c)) h.set("cache-control", c ? c + ", no-transform" : "no-transform"); return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h }); }),
} satisfies ExportedHandler<RaftContentEnv>;
