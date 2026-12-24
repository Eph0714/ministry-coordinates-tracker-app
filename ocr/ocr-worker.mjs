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

// The rotation (clockwise, degrees) that made the text upright last time: a page held sideways usually stays sideways
// for the next live frame and for the picture taken after it.
let lastRot = 0;
const ROTATIONS = [0, 90, 270, 180];
// A live frame tries only one other rotation (the next in this cycle) while nothing readable is found.
let liveNext = 0;

// Opens the photo (blob: / data: URL) and scales it to at most maxSide px.
async function openPhoto(src, maxSide) {
  const blob = await (await fetch(src)).blob();
  const full = await createImageBitmap(blob); // honours the photo's EXIF rotation
  const s = Math.min(1, maxSide / Math.max(full.width, full.height));
  const w = Math.max(1, Math.round(full.width * s)), h = Math.max(1, Math.round(full.height * s));
  const c = new OffscreenCanvas(w, h);
  c.getContext('2d').drawImage(full, 0, 0, w, h);
  full.close();
  return c;
}

// `src` turned by `rot` degrees clockwise, as pixels for the reader. A dim or flat picture (low light, a grey page, a
// faded print) is given its full contrast first.
function pixels(src, rot) {
  const w = src.width, h = src.height;
  const side = rot === 90 || rot === 270;
  const c = new OffscreenCanvas(side ? h : w, side ? w : h);
  const g = c.getContext('2d', { willReadFrequently: true });
  if (rot === 90) { g.translate(h, 0); g.rotate(Math.PI / 2); }
  else if (rot === 180) { g.translate(w, h); g.rotate(Math.PI); }
  else if (rot === 270) { g.translate(0, w); g.rotate(-Math.PI / 2); }
  g.drawImage(src, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height);
  stretchContrast(d.data);
  return { data: d.data, width: c.width, height: c.height };
}

// Linear contrast stretch between the 1st and 99th brightness percentiles, only when the picture uses less than ~60%
// of the range: the darkest ink becomes black and the paper white. A well-lit photo is left as it is.
function stretchContrast(px) {
  const hist = new Uint32Array(256);
  let n = 0;
  for (let i = 0; i < px.length; i += 16) { // every 4th pixel is enough to judge
    hist[(px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8]++;
    n++;
  }
  let lo = 0, hi = 255, acc = 0;
  for (; lo < 255; lo++) { acc += hist[lo]; if (acc > n * 0.01) break; }
  acc = 0;
  for (; hi > 0; hi--) { acc += hist[hi]; if (acc > n * 0.01) break; }
  if (hi - lo >= 150 || hi - lo < 8) return;
  const k = 255 / (hi - lo);
  for (let i = 0; i < px.length; i += 4) {
    px[i] = Math.max(0, Math.min(255, (px[i] - lo) * k));
    px[i + 1] = Math.max(0, Math.min(255, (px[i + 1] - lo) * k));
    px[i + 2] = Math.max(0, Math.min(255, (px[i + 2] - lo) * k));
  }
}

// How much was read with confidence: the letters and digits of the lines the reader is at least 50% sure of.
function score(res) {
  let s = 0;
  for (const t of res.texts || []) {
    const conf = typeof t.mean === 'number' ? t.mean : (typeof t.score === 'number' ? t.score : 1);
    if (conf < 0.5) continue;
    s += conf * String(t.text || '').replace(/[^0-9A-Za-z]/g, '').length;
  }
  return s;
}

// The share of the text (by characters) in lines that do not run across the picture: the page is held sideways. A line
// read across is several times wider than tall; the reader can still read a sideways page, but its lines then stand
// upright, or several of them are joined into one block about as tall as it is wide.
function sideways(res) {
  let n = 0, v = 0;
  for (const t of res.texts || []) {
    const chars = String(t.text || '').replace(/[^0-9A-Za-z]/g, '').length;
    if (chars < 8 || !Array.isArray(t.box) || !t.box.length) continue;
    const xs = t.box.map((p) => p[0]), ys = t.box.map((p) => p[1]);
    const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
    n += chars;
    if (w < h * 1.5) v += chars;
  }
  return n ? v / n : 0;
}

// Another rotation is tried only when the page looks sideways, or almost nothing could be read (upside down text is
// read with too little confidence to count). A normal picture is read once, as before.
const needsTurn = (res) => sideways(res) >= 0.5 || score(res) < 8;

// `got` reads the page better than `res`. The reader can read a sideways page's text, but it then joins lines that sit
// side by side into one tall box ("Coordinates: … Name: …"), so the app could not tell which value is beside which
// label: lines running across win over sideways ones whenever about as much is read.
function better(got, res) {
  const gs = score(got), rs = score(res);
  const gSide = sideways(got) >= 0.5, rSide = sideways(res) >= 0.5;
  if (gSide !== rSide) return !gSide && gs >= rs * 0.7;
  return gs > rs * 1.25 + 2;
}

self.onmessage = async (e) => {
  const { id, type, src, maxSide } = e.data || {};
  try {
    if (type === 'warm') {
      await ready();
      self.postMessage({ id, ok: true });
      return;
    }
    const side = maxSide || 1600;
    const live = side < 1200; // the live camera's small stills: at most two readings each
    const [ocr, photo] = await Promise.all([ready(), openPhoto(src, side)]);
    let rot = lastRot;
    let img = pixels(photo, rot);
    let res = await ocr.detect(img);
    // What each reading gave (rotation, amount read, share of sideways lines): for checking in the browser's console.
    const tried = [[rot, Math.round(score(res)), sideways(res)]];
    if (needsTurn(res)) {
      const others = ROTATIONS.filter((r) => r !== rot);
      const tries = live ? [others[liveNext++ % others.length]] : others;
      for (const r of tries) {
        const im = pixels(photo, r);
        const got = await ocr.detect(im);
        tried.push([r, Math.round(score(got)), sideways(got)]);
        if (better(got, res)) { res = got; img = im; rot = r; }
        if (!needsTurn(res)) break;
      }
    }
    if (!needsTurn(res)) {
      lastRot = rot;
      liveNext = 0; // the next time a live frame cannot be read, upright (0°) is tried first
    }
    const texts = (res.texts || []).map((t) => ({ text: t.text, mean: t.mean, score: t.score, box: t.box, frame: t.frame }));
    // The boxes are in the turned (upright) picture, w × h; `rot` says how it was turned.
    self.postMessage({ id, ok: true, texts, w: img.width, h: img.height, rot, tried });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String((err && (err.stack || err.message)) || err) });
  }
};
