import "@fontsource-variable/instrument-sans";
import "~/index.css";
import { createRoot } from "react-dom/client";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { GTProvider } from "gt-react";
import { initializeI18n } from "~/i18n/initializeI18n";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";
import { ToastProvider, AnchoredToastProvider } from "~/components/ui/toast";
import { LocalLibrary } from "./Workspace";
import { emptyDraft } from "./files";
import { SidebarProvider } from "~/components/ui/sidebar";
import { localDocumentsEnabled } from "./LocalDocumentsButton";

const example = emptyDraft("Entréstudie · Gustavsberg", [
  {
    type: "md",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- authored sample data
    title: "Entréstudie",
    body: `## Vilken entré är mest lönsam?

**Torget** har lägst grundkostnad. Om öppningen måste breddas kan hörnentrén bli det billigare alternativet. Justera merkostnaden i kalkylen för att se var det vänder.

- [ ] Mät befintlig öppning
- [ ] Begär jämförbara offerter för båda alternativen`,
  },
  {
    type: "html",
    // oxlint-disable-next-line t3code/no-untranslated-copy -- authored sample data
    title: "Investeringskalkyl",
    body: `<!doctype html><html lang="sv"><head><meta charset="utf-8">
 <style>body{font:15px/1.5 system-ui;margin:0;padding:24px;color:var(--foreground);background:var(--background)}h2{font-size:19px;margin:0 0 20px}label,section{display:flex;justify-content:space-between;align-items:center;gap:12px}input{width:100%;margin:12px 0 24px;accent-color:#33816e}.track{background:#82899122;border-radius:4px;margin:7px 0 18px;overflow:hidden}.track div{height:20px;background:#398573;border-radius:4px}.track+section+.track div{background:#bd8251}output{display:block;font-weight:600;padding:14px;background:#44897818;border-radius:10px}small{display:block;margin-top:18px;opacity:.72}b{font-variant-numeric:tabular-nums}</style></head>
 <body><h2>Investeringskalkyl</h2><label for="cost">Breddning av entré A <b id="extra"></b></label><input id="cost" type="range" min="0" max="200" step="10" value="60">
 <section>A · Torget <b id="a"></b></section><div class="track"><div id="barA"></div></div>
 <section>B · Hörnet <b>480 tkr</b></section><div class="track"><div id="barB"></div></div>
 <output id="result"></output><small>Fiktivt kostnadsunderlag · Grundkostnad A 360 tkr, B 480 tkr. Exklusive moms.</small>
 <script>
 const cost=document.querySelector('#cost');
 function update(){const n=Number(cost.value),a=360+n;
 document.querySelector('#extra').textContent=n+' tkr';
 document.querySelector('#a').textContent=a+' tkr';
 document.querySelector('#barA').style.width=a/560*100+'%';
 document.querySelector('#barB').style.width=480/560*100+'%';
 document.querySelector('#result').textContent=a===480?'Samma kostnad för båda alternativen.':(a<480?'Torget':'Hörnet')+' är '+Math.abs(480-a)+' tkr billigare.'}
 cost.addEventListener('input',update);update()
 </script></body></html>`,
  },
]);
if (localDocumentsEnabled) {
  initializeI18n();
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: createRootRoute({ component: Trial }),
  });
  createRoot(document.getElementById("root")!).render(
    <GTProvider locale="sv">
      <AppAtomRegistryProvider>
        <RouterProvider router={router} />
      </AppAtomRegistryProvider>
    </GTProvider>,
  );
}
function Trial() {
  return (
    <ToastProvider>
      <AnchoredToastProvider>
        <SharedTooltipProvider>
          <SidebarProvider>
            <main
              style={{ fontFamily: '"Instrument Sans Variable", system-ui' }}
              className="mx-auto h-dvh w-full max-w-6xl bg-background text-foreground"
            >
              <LocalLibrary
                example={example}
                choices={[
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- fictional record in the Swedish example
                  { id: "p:example", title: "Gustavsberg 1:24" },
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- fictional record in the Swedish example
                  { id: "c:example", title: "Entréprojektet" },
                ]}
              />
            </main>
          </SidebarProvider>
        </SharedTooltipProvider>
      </AnchoredToastProvider>
    </ToastProvider>
  );
}
