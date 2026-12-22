// Photo reader running in a BACKGROUND WORKER, so the app (and its loading
// spinner) keeps moving while a photo is read. Everything stays in this
// browser: the photo is opened, resized and read here, never uploaded.
//
// PaddleOCR's browser build draws with page canvases; workers have none, so
// it is given OffscreenCanvas instead (same drawing API).
self.document = { createElement: () => new OffscreenCanvas(1, 1) };

const base = new URL('./', self.location.href).href;
let ocrPromise = null;

function ready() {
  if (!ocrPromise) {
    ocrPromise = (async () => {
      let lastErr;
      // Mobile connections sometimes drop a large download: retry.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const mod = await import(base + 'paddle-ocr.mjs' + (attempt ? '?retry=' + Date.now() : ''));
          return await mod.createOcr(base);
        } catch (e) {
          lastErr = e;
          await new Promise((r) => setTimeout(r, 1000 + attempt * 2000));
        }
      }
      throw lastErr;
    })();
    ocrPromise.catch(() => { ocrPromise = null; });
  }
  return ocrPromise;
}

// Opens the photo (blob: / data: URL) and scales it to at most maxSide px.
async function imageData(src, maxSide) {
  const blob = await (await fetch(src)).blob();
  const full = await createImageBitmap(blob); // honours the photo's EXIF rotation
  const s = Math.min(1, maxSide / Math.max(full.width, full.height));
  const w = Math.max(1, Math.round(full.width * s)), h = Math.max(1, Math.round(full.height * s));
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(full, 0, 0, w, h);
  full.close();
  const d = g.getImageData(0, 0, w, h);
  return { data: d.data, width: w, height: h };
}

self.onmessage = async (e) => {
  const { id, type, src, maxSide } = e.data || {};
  try {
    if (type === 'warm') {
      await ready();
      self.postMessage({ id, ok: true });
      return;
    }
    const [ocr, img] = await Promise.all([ready(), imageData(src, maxSide || 1600)]);
    const res = await ocr.detect(img);
    const texts = (res.texts || []).map((t) => ({ text: t.text, mean: t.mean, score: t.score, box: t.box, frame: t.frame }));
    self.postMessage({ id, ok: true, texts, w: img.width, h: img.height });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String((err && (err.stack || err.message)) || err) });
  }
};
