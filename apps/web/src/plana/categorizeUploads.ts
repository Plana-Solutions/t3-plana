import { McpAppRequestError, type EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";
import { createCanvas, encodeCanvasOnThisThread } from "../lib/imageCanvas";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { mcpAppEnvironment } from "../state/mcpApps";

const isPdf = (file: File) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);
const supported = (file: File) =>
  isPdf(file) ||
  /^image\/(png|jpeg|webp|gif|avif|bmp)$/.test(file.type) ||
  /\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(file.name);

const maxPreviewLength = 700_000;
const isEmptyBatch = Schema.is(
  Schema.Struct({ items: Schema.Tuple([]), configured: Schema.optionalKey(Schema.Boolean) }),
);
const isRequestError = Schema.is(McpAppRequestError);
const isCategories = Schema.is(
  Schema.Struct({
    items: Schema.Array(Schema.Struct({ key: Schema.String, category: Schema.NonEmptyString })),
  }),
);
type Preview = { key: string; preview: string };

async function preview(file: File) {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return;
  if (isPdf(file)) {
    const { openPdf } = await import("../components/files/pdfDocument");
    const pdf = openPdf(await file.arrayBuffer());
    try {
      const page = await (await pdf.promise).getPage(1);
      const { width, height } = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 1200 / Math.max(width, height) });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, viewport }).promise;
    } finally {
      await pdf.destroy();
    }
  } else {
    const image = await createImageBitmap(file);
    try {
      const scale = Math.min(1, 1200 / Math.max(image.width, image.height));
      canvas.width = Math.ceil(image.width * scale);
      canvas.height = Math.ceil(image.height * scale);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
    } finally {
      image.close();
    }
  }
  // Decision requires both dimensions to be at least 280 pixels.
  for (let scale = 1; scale > 0.1; scale *= 0.7) {
    const width = Math.ceil(canvas.width * scale);
    const height = Math.ceil(canvas.height * scale);
    const output = createCanvas(Math.max(280, width), Math.max(280, height), "srgb");
    if (!output) return;
    output.context.fillStyle = "white";
    output.context.fillRect(0, 0, output.canvas.width, output.canvas.height);
    output.context.drawImage(canvas, 0, 0, width, height);
    const png = await encodeCanvasOnThisThread(output.canvas, "srgb", 1, "image/png");
    if (png && png.size <= (maxPreviewLength / 4) * 3)
      return Base64.encode(new Uint8Array(await png.arrayBuffer()));
  }
}

export async function categorizeUploads({
  environmentId,
  app,
  uploads,
}: {
  environmentId: EnvironmentId;
  app: string;
  uploads: ReadonlyArray<{ key: string; file: File }>;
}) {
  const candidates = uploads.filter(({ file }) => supported(file));
  if (!candidates.length) return 0;
  const pageTool = app + ".show_files";
  const name = app + ".files.categorize";
  const job = Effect.gen(function* () {
    const send = (items: ReadonlyArray<Preview>) =>
      mcpAppEnvironment.callTool
        .run(appAtomRegistry, {
          environmentId,
          input: { pageTool, name, arguments: { items }, structuredOnly: true },
        })
        .pipe(Effect.map((result) => (result.isError ? null : result.structuredContent)));
    // Executor's gateway marks every app path callable. An empty batch checks support
    // without disclosing a file or asking the classifier to process anything.
    const probe = yield* send([]).pipe(
      Effect.catchIf(
        (error) =>
          isRequestError(error) &&
          (error.reason === "not-a-page" || error.reason === "tool-not-callable"),
        () => Effect.succeed({ items: [], configured: false }),
      ),
    );
    if (!isEmptyBatch(probe)) return candidates.length;
    if (probe.configured === false) return 0;
    let failed = 0;
    let items: Preview[] = [];
    let length = 0;
    const flush = Effect.fnUntraced(function* () {
      const response = yield* send(items).pipe(Effect.orElseSucceed(() => null));
      const saved = new Set(isCategories(response) ? response.items.map((row) => row.key) : []);
      failed += items.filter(({ key }) => !saved.has(key)).length;
      items = [];
      length = 0;
    });
    // Bound each Decision batch by both the image count and the gateway's payload limit.
    for (const { key, file } of candidates) {
      const png = yield* Effect.promise(() => preview(file).catch(() => undefined));
      if (!png) {
        failed++;
        continue;
      }
      if (items.length === 8 || length + png.length > 900_000) yield* flush();
      items.push({ key, preview: png });
      length += png.length;
    }
    if (items.length) yield* flush();
    return failed;
  });
  const result = await Effect.runPromiseExit(job);
  return Exit.isSuccess(result) ? result.value : candidates.length;
}
