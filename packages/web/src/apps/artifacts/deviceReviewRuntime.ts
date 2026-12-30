// Use the same pinned Porthole selection and find engines as the ordinary viewer.
// Only the DOM adapters execute in the isolated device origin. No auth or host state is embedded.
import { ANNOTATE_RUNTIME } from "../../../node_modules/@botiverse/porthole/src/shell/annotate.ts";
import { FIND_RUNTIME } from "../../../node_modules/@botiverse/porthole/src/shell/find.ts";

export function reviewDocument(html: string, host: string) {
  const runtime = `(()=>{
  const plan={origins:[${JSON.stringify(host)}]},hostless=false,nonce='',declared=k=>k==='find'||k==='annotate';
  const hostWindow=window.parent,fromHostWindow=w=>w===hostWindow;
  const callOf=Reflect.apply,bare=Object.create,hasOwn=Object.prototype.hasOwnProperty;
  const getterOf=(proto,k)=>proto?Object.getOwnPropertyDescriptor(proto,k)?.get??null:null;
  const preventNavigation=Event.prototype.preventDefault;
  const listOf=()=>[],pushTo=(list,item)=>list.push(item),NativeString=String,sliceOf=String.prototype.slice;
  const recordProto=MutationRecord.prototype,recordTargetOf=getterOf(recordProto,'target'),addedNodesOf=getterOf(recordProto,'addedNodes');
  const connected=node=>node?.isConnected===true,typeOf=node=>node?.nodeType??-1,countOf=list=>list.length,observeIn=MutationObserver.prototype.observe;
  const contentIsIn=()=>document.readyState!=='loading';
  const whenContentIsIn=fn=>contentIsIn()?fn():document.addEventListener('DOMContentLoaded',fn,{once:true});
  ${ANNOTATE_RUNTIME}
  ${FIND_RUNTIME}
  whenContentIsIn(()=>hostWindow.postMessage('device-review-ready',plan.origins[0]));
 })();`;
  const tag =
    "<script>" + runtime.replace(/<\/script/gi, "<\\/script") + "</script>";
  // Preserve the standards-mode doctype and run before any member script.
  const start = html.match(/^\s*<!doctype\s+html[^>]*>/i)?.[0] ?? "";
  return (start || "<!doctype html>") + tag + html.slice(start.length);
}
