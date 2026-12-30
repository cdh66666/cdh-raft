import { Button, ListRow, ListRowBody, ListRowDescription, ListRowGroup } from "@botiverse/raft-ui";
import { KeyRound } from "lucide-react";
import { useEffect, useState } from "react";
import { useIntl } from "react-intl";
import api from "../../../api/client";
import SectionHeader from "../../../components/ui/SectionHeader";
import { useServerPermissions } from "../../../hooks/useServerPermissions";
import { useServerStore } from "../../../store/serverStore";

type Action = "release.check" | "isolation.smoke";
type Grant = {id:string; agentLabel:string; project:string; actions:Action[]; version:string;
  approveBefore:string; approvedAt:string|null; revokedAt:string|null};
type List = {grants:Grant[]; actions:Action[]};

export function ExecutionGrantsSection() {
  const {isOwner}=useServerPermissions();
  const server=useServerStore(store=>store.current?.id);
  if(!isOwner || !server)return null;
  return <ExecutionGrantPanel key={server} server={server} />;
}

function ExecutionGrantPanel({server}:{server:string}) {
  const {locale}=useIntl();
  const chinese=locale.startsWith("zh");
  const say=(zh:string,en:string)=>chinese?zh:en;
  const [list,setList]=useState<List>();
  const [busy,setBusy]=useState(false);
  const [failure,setFailure]=useState(false);
  const base=`/servers/${server}/execution-grants`;
  useEffect(()=>{
    const controller=new AbortController();
    void api.get<List>(base,{signal:controller.signal}).then(({data})=>{if(!controller.signal.aborted)setList(data);}).catch(()=>{});
    return ()=>controller.abort();
  },[base]);
  if(!list || (!list.actions.length && !list.grants.length))return null;

  async function decide(grant:Grant,verb:"approve"|"revoke") {
    if(busy)return;
    setBusy(true);
    setFailure(false);
    try {
      const {data}=await api.post<Grant>(`${base}/${grant.id}/${verb}`,verb==="approve"?{version:grant.version}:{});
      setList(current=>current&&({...current,grants:current.grants.map(row=>row.id===grant.id?data:row)}));
    } catch {
      setFailure(true);
      try {setList((await api.get<List>(base)).data);}catch{/* Preserve the last observed preview. */}
    } finally {setBusy(false);}
  }

  return <section id="execution-grants" className="mb-6" data-testid="execution-grants-section">
    <SectionHeader className="mb-3" icon={<KeyRound size={16} />} label={say("执行授权","Execution grants")} />
    <ListRowGroup className="@container">
      <ListRow variant="plain" interactive={false}>
        <ListRowBody>
          <ListRowDescription wrap>{say("批准一次，直到撤销。只允许登记的检查和隔离冒烟。", "Approve once, until revoked. Only registered checks and isolated smoke tests are available.")}</ListRowDescription>
          {list.grants.length===0 && <ListRowDescription wrap>{say("还没有申请。","No requests yet.")}</ListRowDescription>}
          {failure && <p role="alert">{say("操作未确认。请核对当前状态再试。","The change was not confirmed. Check the current state before trying again.")}</p>}
        </ListRowBody>
      </ListRow>
      {list.grants.map(grant=>{
        const expired=!grant.approvedAt && Date.parse(grant.approveBefore)<=Date.now();
        const current=grant.revokedAt?say("已撤销","Revoked"):grant.approvedAt?say("已授权","Approved"):
          expired?say("申请已过期","Request expired"):say("待授权","Pending");
        const label=grant.actions.map(value=>value==="release.check"?say("现网只读检查","Read-only live status check"):
          say("隔离启动冒烟","Isolated startup smoke test")).join(chinese?"、":", ");
        return <ListRow key={grant.id} variant="plain" interactive={false} className="@max-lg:flex-wrap">
          <ListRowBody>
            <div>{grant.agentLabel} · {grant.project}</div>
            <ListRowDescription wrap>{label}</ListRowDescription>
            <ListRowDescription wrap>{current}{!grant.revokedAt && !expired && (grant.approvedAt
              ? ` · ${say("直到撤销","Until revoked")}`
              : ` · ${say("确认截止","Confirm by")} ${new Date(grant.approveBefore).toLocaleString(locale)}`)}</ListRowDescription>
          </ListRowBody>
          {!grant.revokedAt && !expired && <Button size="md" variant={grant.approvedAt?"default":"accent"} type="button"
            disabled={busy || (!grant.approvedAt && !grant.actions.every(value=>list.actions.includes(value)))}
            onClick={()=>void decide(grant,grant.approvedAt?"revoke":"approve")}>
            {grant.approvedAt?say("撤销","Revoke"):say("授权","Approve")}
          </Button>}
        </ListRow>;
      })}
    </ListRowGroup>
  </section>;
}
