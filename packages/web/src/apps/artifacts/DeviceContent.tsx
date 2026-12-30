import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { parseReport, parseFindResult } from "@botiverse/porthole";
import type { PortholeFrameHandle } from "@botiverse/porthole/react";
import type { ArtifactViewerData } from "@botiverse/raft-shared";
import { useMergedRef } from "../../components/layout/appPanelHead";
import { useArtifactReview } from "./ArtifactReviewContext";
import { useArtifactComments } from "./ArtifactCommentsContext";
import { sameMarkAgain } from "./useArtifactDismiss";
import {
  useArtifactFindFrame,
  type ArtifactFindAnswer,
  type ArtifactFindTarget,
} from "./artifactFind";
import {
  artifactsContentDomain,
  allowLoopbackContent,
} from "./artifactContentDomain";
import { readDeviceEntry } from "./deviceAgentPages";
import { reviewDocument } from "./deviceReviewRuntime";

type Props = { data: ArtifactViewerData };
type Entry = { html: string; origin: string };
export default function DeviceContent({ data }: Props) {
  const [entry, setEntry] = useState<Entry | null>(null);
  const [failed, fail] = useState(false);
  const [attempt, retry] = useState(0);
  const comments = useArtifactComments();
  const reportFailed = comments?.frameFailed;
  const { id, version } = data.card;
  const current = useRef(data);
  current.current = data;
  useEffect(() => {
    let stopped = false;
    async function load() {
      const domain = artifactsContentDomain();
      if (!domain) throw Error();
      const { instance, html } = await readDeviceEntry(current.current);
      const dev =
        allowLoopbackContent() && domain.split(":")[0]?.endsWith(".localhost");
      const origin = `${dev ? "http" : "https"}://d-${instance}.${domain}`;
      if (new URL(origin).origin !== origin || origin === location.origin)
        throw Error();
      if (!stopped) setEntry({ origin, html });
    }
    void load().catch(() => {
      if (!stopped) fail(true);
    });
    return () => {
      stopped = true;
    };
  }, [id, version, attempt]);
  useEffect(() => {
    if (failed && reportFailed) {
      reportFailed(true);
      return () => reportFailed(false);
    }
  }, [failed, reportFailed]);
  if (failed)
    return (
      <div role="alert" className="p-4">
        这个版本的调试网页暂时无法加载。{" "}
        <button
          onClick={() => {
            setEntry(null);
            fail(false);
            retry((n) => n + 1);
          }}
        >
          重试
        </button>
      </div>
    );
  if (!entry)
    return (
      <div role="status" className="p-4">
        正在打开调试网页…
      </div>
    );
  return <ReviewFrame entry={entry} title={data.card.title} fail={fail} />;
}
function ReviewFrame({
  entry,
  title,
  fail,
}: {
  entry: Entry;
  title: string;
  fail: (v: boolean) => void;
}) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const comments = useArtifactComments();
  const review = useArtifactReview();
  const layer = review?.frame ?? comments?.frame;
  const layerRef = useRef(layer);
  layerRef.current = layer;
  const hostRef = useMergedRef(box, comments?.frame.box);
  const handles = useMergedRef(layer?.handle, comments?.frame.handle);
  const mode = layer?.annotating("html");
  const pending = useRef<{
    id: number;
    finish: (answer: ArtifactFindAnswer) => void;
  } | null>(null);
  const seq = useRef(0);
  const send = useCallback(
    (method: string, params: unknown = {}, id?: number) => {
      iframe.current?.contentWindow?.postMessage(
        { jsonrpc: "2.0", method: "porthole/" + method, params, id },
        entry.origin,
      );
    },
    [entry.origin],
  );
  const find = useMemo<ArtifactFindTarget>(
    () => ({
      key: entry.origin,
      state: ready ? "ready" : "waiting",
      find: (query, direction) =>
        new Promise<ArtifactFindAnswer>((resolve) => {
          pending.current?.finish("unsupported");
          const id = ++seq.current;
          const timer = setTimeout(() => {
            if (pending.current?.id === id)
              pending.current.finish("unsupported");
          }, 3000);
          pending.current = {
            id,
            finish: (answer) => {
              clearTimeout(timer);
              pending.current = null;
              resolve(answer);
            },
          };
          send("find.query", { query, direction }, id);
        }),
      clear: () => {
        pending.current?.finish("unsupported");
        send("find.clear");
      },
    }),
    [entry.origin, send, ready],
  );
  const findBar = useArtifactFindFrame(find);
  const bar = useRef(findBar);
  bar.current = findBar;
  useImperativeHandle<PortholeFrameHandle, PortholeFrameHandle>(
    handles,
    () => ({
      clearSelection: () => send("annotate.clearSelection"),
      focusMark: (id) => send("annotate.focusMark", { id, at: Date.now() }),
      find: (query, options) => find.find(query, options?.direction ?? "next"),
      clearFind: find.clear,
    }),
    [find, send],
  );
  const reportLoaded = comments?.pageLoaded;
  useEffect(() => {
    if (ready && reportLoaded) {
      reportLoaded(true);
      return () => reportLoaded(false);
    }
  }, [ready, reportLoaded]);
  useEffect(() => {
    const frame = iframe.current;
    if (!frame) return;
    const host = frame.ownerDocument.defaultView!;
    let sent = false,
      loaded = false;
    const timeout = host.setTimeout(() => fail(true), 15000);
    function receive(event: MessageEvent) {
      if (
        !frame ||
        event.origin !== entry.origin ||
        event.source !== frame.contentWindow
      )
        return;
      const m = event.data;
      if (m === "device-ready" && !sent) {
        sent = true;
        frame.contentWindow?.postMessage(
          {
            kind: "device-html",
            html: reviewDocument(entry.html, host.location.origin),
          },
          entry.origin,
        );
        return;
      }
      if (m === "device-review-ready" && sent) {
        loaded = true;
        host.clearTimeout(timeout);
        setReady(true);
        return;
      }
      if (!loaded || m?.jsonrpc !== "2.0") return;
      const request = pending.current;
      if (request && typeof m.id === "number" && request.id === m.id) {
        request.finish(parseFindResult(m.result) ?? "unsupported");
        return;
      }
      if (m.method === "porthole/find.requested") {
        bar.current?.requested();
        return;
      }
      if (m.method === "porthole/find.updated") {
        const value = parseFindResult(m.params);
        if (value) bar.current?.updated(value);
        return;
      }
      if (
        typeof m.method !== "string" ||
        !m.method.startsWith("porthole/annotate.")
      )
        return;
      const current = layerRef.current;
      if (!current || !box.current) return;
      const report = parseReport({
        ...m.params,
        type: m.method.slice("porthole/annotate.".length),
      });
      if (!report) return;
      if (report.type === "selected") {
        const ask = current.annotating("html");
        if (report.anchor.kind === "element" ? !ask?.elements : !ask?.text)
          return;
      }
      if (
        report.type === "activated" &&
        (sameMarkAgain(report.id) ||
          !current.marks.some((mark) => mark.id === report.id))
      )
        return;
      const { left, top, width, height } = box.current.getBoundingClientRect();
      current.onAnnotation(report, {
        left,
        top,
        width,
        height,
        focused: frame.ownerDocument.activeElement === frame ? frame : null,
      });
    }
    host.addEventListener("message", receive);
    frame.src = entry.origin + "/_raft/device";
    return () => {
      host.removeEventListener("message", receive);
      host.clearTimeout(timeout);
      pending.current?.finish("unsupported");
    };
  }, [entry, fail]);
  const marks = layer?.marks,
    focus = layer?.focusedMark,
    tracking = layer?.trackedMark,
    selection = layer?.trackedSelection;
  const elements = mode?.elements,
    text = mode?.text,
    modeActive = !!mode;
  useEffect(() => {
    if (ready) send("find.handled", { handled: !!bar.current });
  }, [ready, send, !!findBar]);
  useEffect(() => {
    if (ready)
      send(modeActive ? "annotate.start" : "annotate.stop", {
        elements,
        text,
        keepSelection: true,
      });
  }, [ready, modeActive, elements, text, send]);
  useEffect(() => {
    if (ready)
      send("annotate.show", {
        marks: marks ?? [],
        active: typeof focus === "string" ? focus : focus?.id,
      });
  }, [ready, marks, focus, send]);
  useEffect(() => {
    if (ready && focus)
      send("annotate.focus", {
        id: typeof focus === "string" ? focus : focus.id,
      });
  }, [ready, focus, send]);
  useEffect(() => {
    if (ready)
      send(
        "annotate.track",
        selection ? { selection: true } : { id: tracking ?? null },
      );
  }, [ready, selection, tracking, send]);
  return (
    <div
      ref={hostRef}
      className="flex min-h-0 flex-1 flex-col"
      data-testid="artifact-frame-annotated"
      aria-busy={!ready}
    >
      <iframe
        ref={iframe}
        title={title}
        allow={`serial ${entry.origin}`}
        referrerPolicy="no-referrer"
        className="min-h-0 w-full flex-1 border-0"
        data-testid="device-review-frame"
      />
    </div>
  );
}
