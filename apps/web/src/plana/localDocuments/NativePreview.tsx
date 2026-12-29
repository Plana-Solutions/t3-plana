import { useEffect, useRef, useState } from "react";
import {
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_MIN_HEIGHT,
  injectHtmlRenderBootstrap,
} from "@t3tools/shared/htmlRender";
import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { HtmlRenderDocument } from "~/components/files/BrowserDocumentFrame";
import ChatMarkdown from "~/components/ChatMarkdown";
import { partKey, type Part } from "./files";

// An opaque frame cannot expose its DOM. Only persist ordinary form controls, never credentials.
const bridge = `<script>
addEventListener('load',()=>{
 const fields=Array.from(document.querySelectorAll('input[type=range],input[type=number],input[type=checkbox],input[type=radio],select'));
 const state=JSON.parse(document.getElementById('plana-state').textContent);
 const value=e=>['checkbox','radio'].includes(e.type)?e.checked:e.value;
 for(const [i,e] of fields.entries()){
  if(!Object.hasOwn(state,i))continue;
  if(typeof value(e)==='boolean')e.checked=state[i]===true;else e.value=state[i];
  e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));
 }
 const send=()=>parent!==window && parent.postMessage({method:'plana/local-controls',values:fields.map(value)},'*');
 for(const e of fields){e.addEventListener('input',send);e.addEventListener('change',send)}
});
</script>`;
export function htmlSource(body: string, state: string) {
  const html = body.includes('id="t3-theme"') ? body : injectHtmlRenderBootstrap(body);
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'">`;
  const prefix = "<!doctype html>" + policy;
  if ((body.startsWith(policy) || body.startsWith(prefix)) && body.endsWith(bridge)) {
    const normalized = body.startsWith(policy)
      ? prefix + body.slice(policy.length).replace(/^\s*<!doctype[^>]*>/i, "")
      : body;
    if (state === "[]") return normalized;
    const marker = normalized.lastIndexOf('<script type="application/json" id="plana-state">');
    if (marker >= 0)
      return (
        normalized.slice(0, marker) +
        '<script type="application/json" id="plana-state">' +
        state.replaceAll("<", "\\u003c") +
        "</script>" +
        bridge
      );
  }
  return (
    prefix +
    html.replace(/^\s*<!doctype[^>]*>/i, "") +
    '<script type="application/json" id="plana-state">' +
    state.replaceAll("<", "\\u003c") +
    "</script>" +
    bridge
  );
}

export function exportBody(part: Part) {
  return part.type === "html" && part.controls ? htmlSource(part.body, part.controls) : part.body;
}

function Visual({ part, change }: { part: Part; change: (state: string) => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(HTML_RENDER_MIN_HEIGHT);
  const [src] = useState(
    () =>
      "data:text/html;charset=utf-8," +
      encodeURIComponent(htmlSource(part.body, part.controls ?? "[]")),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- receives form edits from this sandboxed document
  useEffect(() => {
    function receive(event: MessageEvent) {
      if (
        !frame.current?.contentWindow ||
        event.source !== frame.current.contentWindow ||
        event.data?.method !== "plana/local-controls"
      )
        return;
      const values: unknown = event.data.values;
      if (
        Array.isArray(values) &&
        values.length <= 500 &&
        values.every((x) => typeof x === "boolean" || (typeof x === "string" && x.length < 1000))
      )
        change(JSON.stringify(values));
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [change]);
  return (
    <div className="relative overflow-hidden rounded-xl border border-border" style={{ height }}>
      <HtmlRenderDocument
        src={src}
        title={part.title}
        frameRef={frame}
        className="block size-full"
        containScroll
        onContentHeight={(next) =>
          setHeight(
            Math.min(HTML_RENDER_MAX_FIT_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, Math.ceil(next))),
          )
        }
      />
    </div>
  );
}

export function NativePreview({
  parts,
  update,
}: {
  parts: Part[];
  update: (parts: Part[]) => void;
}) {
  return (
    <div className="space-y-5">
      {parts.map((p, index) => {
        if (p.type === "md")
          return (
            <ChatMarkdown
              key={partKey(parts, p)}
              text={p.body}
              cwd={undefined}
              renderInsights
              previewMarkdownFences
              lineBreaks={shouldPreserveAssistantLineBreaks(p.body)}
              onTaskListChange={({ markerOffset, checked }) =>
                update(
                  parts.map((part, i) =>
                    i === index
                      ? { ...part, body: setMarkdownTaskChecked(p.body, markerOffset, checked) }
                      : part,
                  ),
                )
              }
            />
          );
        return (
          <Visual
            key={partKey(parts, p)}
            part={p}
            change={(controls) =>
              update(parts.map((part, i) => (i === index ? { ...part, controls } : part)))
            }
          />
        );
      })}
    </div>
  );
}
