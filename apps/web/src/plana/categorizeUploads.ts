const maxPreviewLength = 700_000;

async function preview(file: File) {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return;
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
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
    if (
      !/^(image\/(png|jpeg|webp|gif|avif|bmp))$/.test(file.type) &&
      !/\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(file.name)
    )
      return;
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
    const output = document.createElement("canvas");
    const width = Math.ceil(canvas.width * scale);
    const height = Math.ceil(canvas.height * scale);
    output.width = Math.max(280, width);
    output.height = Math.max(280, height);
    const ctx = output.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, output.width, output.height);
    ctx.drawImage(canvas, 0, 0, width, height);
    const png = output.toDataURL("image/png").split(",")[1];
    if (png && png.length <= maxPreviewLength) return png;
  }
}

export async function categorizeUploads(
  orgId: string,
  uploads: ReadonlyArray<{ path: string; file: File }>,
  send: (items: Array<{ key: string; preview: string }>) => Promise<ReadonlySet<string> | null>,
) {
  let failed = 0;
  let items: Array<{ key: string; preview: string }> = [];
  let length = 0;

  async function flush() {
    // Executor skips saved keys, so a lost response can safely be retried once.
    for (let attempt = 0; attempt < 2 && items.length; attempt++) {
      const saved = await send(items).catch(() => null);
      if (saved) items = items.filter(({ key }) => !saved.has(key));
    }
    failed += items.length;
    items = [];
    length = 0;
  }

  // Render sequentially and bound the RPC even for an entire folder of scans.
  for (const { path, file } of uploads) {
    const png = await preview(file).catch(() => undefined);
    if (!png) continue;
    if (length + png.length > 900_000 || items.length === 32) {
      await flush();
    }
    items.push({ key: "orgs/" + orgId + "/files/" + path, preview: png });
    length += png.length;
  }
  if (items.length) await flush();
  return failed;
}
