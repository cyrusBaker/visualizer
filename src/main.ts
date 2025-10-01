// src/main.ts
import { FFmpeg } from "@ffmpeg/ffmpeg";
import { fetchFile } from "@ffmpeg/util";

const canvas = document.querySelector("canvas")!;
const ctx = canvas.getContext("2d")!;
canvas.width = 1920;
canvas.height = 1080;

const audioEl = document.querySelector("audio")!;
const imgInput = document.getElementById("imgInput") as HTMLInputElement;
const audioInput = document.getElementById("audioInput") as HTMLInputElement;
const recordBtn = document.getElementById("recordBtn")!;

// ---------- state ----------
let img: HTMLImageElement | null = null;
let audioCtx: AudioContext | null = null;
let analyser: AnalyserNode;
let buffer: Uint8Array;
let dest: MediaStreamAudioDestinationNode | null = null; // ✅ correct type

const cell = document.createElement("canvas");
const cellCtx = cell.getContext("2d")!;

let startTime = performance.now();

// smoothing helpers
function smooth(prev: number, next: number, factor = 0.12) {
  return prev + (next - prev) * factor;
}
function clamp(n: number, a: number, b: number) {
  return Math.max(a, Math.min(b, n));
}

// smoothed band envelopes
let sBass = 0,
  sMids = 0,
  sTreble = 0,
  sEnergy = 0;
let lastBass = 0,
  lastMids = 0;

// ---------- inputs ----------
function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const newImg = new Image();
    newImg.onload = () => resolve(newImg);
    newImg.onerror = reject;
    newImg.src = URL.createObjectURL(file);
  });
}

imgInput.onchange = async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  img = await loadImage(file);

  // smaller tiles = denser pattern
  const cols = 12; // tweak density (14–16 = smaller tiles)
  const rows = Math.round(cols * (canvas.height / canvas.width));
  cell.width = Math.ceil(canvas.width / cols);
  cell.height = Math.ceil(canvas.height / rows);

  console.log(
    "✅ Image ready",
    img.width,
    img.height,
    "cell:",
    cell.width,
    "x",
    cell.height
  );
};

audioInput.onchange = (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  audioEl.src = URL.createObjectURL(file);
};

// ---------- audio ----------
function getBands() {
  // keep your cast to avoid ArrayBufferLike vs ArrayBuffer mismatch
  analyser.getByteFrequencyData(buffer as unknown as Uint8Array<ArrayBuffer>);

  const bassRange = buffer.slice(0, 40);
  const midsRange = buffer.slice(40, 120);
  const trebleRange = buffer.slice(120, 256);

  const avg = (arr: Uint8Array) =>
    arr.reduce((a, b) => a + b, 0) / (arr.length || 1);

  const bass = avg(bassRange);
  const mids = avg(midsRange);
  const treble = avg(trebleRange);
  const energy = avg(buffer);

  sBass = smooth(sBass, bass);
  sMids = smooth(sMids, mids);
  sTreble = smooth(sTreble, treble);
  sEnergy = smooth(sEnergy, energy);

  return { bass: sBass, mids: sMids, treble: sTreble, energy: sEnergy };
}

function transient(current: number, last: number, threshold = 1.25) {
  const hit = current > last * threshold;
  const follow = current * 0.88 + last * 0.12;
  return { hit, follow };
}

// ---------- source mutation (tiny cell) ----------
function buildCell(bands: {
  bass: number;
  mids: number;
  treble: number;
  energy: number;
}) {
  if (!img) return;

  const t = performance.now() - startTime;
  const cw = cell.width,
    ch = cell.height;

  cellCtx.clearRect(0, 0, cw, ch);

  // cover-fit into tiny cell with strong squash/warp
  const cover = Math.max(cw / img.width, ch / img.height);
  const quiet = clamp(1 - bands.energy / 200, 0, 1);

  const squashX = 0.6 + 0.15 * Math.sin(t * 0.001) - 0.3 * quiet;
  const squashY = 0.6 + 0.1 * Math.cos(t * 0.0012) - 0.2 * quiet;
  const scaleX = cover * 1.5 * squashX * (1 + bands.bass / 1000);
  const scaleY = cover * 1.5 * squashY * (1 + bands.mids / 1400);

  cellCtx.save();
  cellCtx.translate(cw / 2, ch / 2);
  const drift = Math.sin(t * 0.001) * (bands.mids / 800);
  cellCtx.rotate(drift);
  cellCtx.scale(scaleX, scaleY);
  cellCtx.drawImage(
    img,
    -img.width / 2,
    -img.height / 2,
    img.width,
    img.height
  );
  cellCtx.restore();

  // strong color mutation
  cellCtx.save();
  cellCtx.filter = `contrast(220%) saturate(220%) hue-rotate(${
    (t / 25 + bands.treble * 2) % 360
  }deg) blur(0.4px)`;
  cellCtx.globalCompositeOperation = "overlay";
  cellCtx.drawImage(cell, 0, 0);
  cellCtx.restore();

  // stripe/warp (bass)
  const temp = document.createElement("canvas");
  temp.width = cw;
  temp.height = ch;
  const tmp = temp.getContext("2d")!;
  tmp.drawImage(cell, 0, 0);

  const amp = 1 + bands.bass / 28;
  const freq = 0.18;
  const time = t * 0.004;

  cellCtx.clearRect(0, 0, cw, ch);
  for (let y = 0; y < ch; y++) {
    const offset = Math.sin(y * freq + time) * amp;
    cellCtx.drawImage(temp, 0, y, cw, 1, offset, y, cw, 1);
  }

  // tone crush
  cellCtx.globalCompositeOperation = "multiply";
  cellCtx.globalAlpha = 0.35;
  cellCtx.drawImage(temp, 0, 0);
  cellCtx.globalAlpha = 1;
  cellCtx.globalCompositeOperation = "source-over";
}

// ---------- tiling (overlap + bleed = no seams) ----------
function drawTiled(bands: {
  bass: number;
  mids: number;
  treble: number;
  energy: number;
}) {
  const w = canvas.width,
    h = canvas.height;
  const cw = cell.width,
    ch = cell.height;

  ctx.clearRect(0, 0, w, h);

  // overlap tiles slightly to remove gaps
  const overlap = 0.9; // < 1.0 = overlap
  const cols = Math.ceil(w / (cw * overlap));
  const rows = Math.ceil(h / (ch * overlap));

  const t = performance.now() - startTime;
  const pulse = 1 + Math.sin(t * 0.002) * (bands.energy / 1000);
  const bleed = 1.15; // overscale each tile to cover seams even with rotation

  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      ctx.save();

      const x = i * cw * overlap + cw / 2;
      const y = j * ch * overlap + ch / 2;
      ctx.translate(x, y);

      const flipX = i % 2 === 0 ? 1 : -1;
      const flipY = j % 2 === 0 ? 1 : -1;
      ctx.scale(flipX, flipY);

      const spin = Math.sin(t * 0.001 + i * 0.4 + j * 0.6) * (bands.mids / 900);
      ctx.rotate(spin);

      const jitter = 1 + (Math.sin(i + j + t * 0.0007) * bands.treble) / 2000;
      const kickOpen = 1 + bands.bass / 1300;

      ctx.scale(pulse * jitter * kickOpen, pulse * jitter * kickOpen);

      // draw with bleed so adjacent tiles overlap
      ctx.drawImage(cell, -cw / 2, -ch / 2, cw * bleed, ch * bleed);

      ctx.restore();
    }
  }

  // subtle global hue drift over the mosaic
  ctx.save();
  ctx.filter = `hue-rotate(${(t / 40 + bands.treble) % 360}deg)`;
  ctx.globalAlpha = 0.35;
  ctx.drawImage(canvas, 0, 0);
  ctx.restore();
}

// ---------- visualizer loop ----------
let visualizerStarted = false;
function startVisualizer() {
  if (!audioCtx) {
    audioCtx = new AudioContext();
    const src = audioCtx.createMediaElementSource(audioEl);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    buffer = new Uint8Array(analyser.frequencyBinCount);

    // set up audio graph
    src.connect(analyser);
    analyser.connect(audioCtx.destination);

    // also feed a MediaStream destination so we can record audio
    dest = audioCtx.createMediaStreamDestination();
    src.connect(dest);
  }

  if (visualizerStarted) return;
  visualizerStarted = true;

  function draw() {
    requestAnimationFrame(draw);

    if (!img) {
      ctx.fillStyle = "black";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "white";
      ctx.font = "32px sans-serif";
      ctx.fillText("Upload an image...", 50, 100);
      return;
    }

    const bands = getBands();
    const k = transient(bands.bass, lastBass, 1.22);
    const s = transient(bands.mids, lastMids, 1.2);
    lastBass = k.follow;
    lastMids = s.follow;

    if (k.hit) (sBass += 8), (sEnergy += 5);
    if (s.hit) sMids += 6;

    buildCell(bands);
    drawTiled(bands);
  }

  draw();
}

// ---------- recording (video + audio + MP4 via ffmpeg.wasm) ----------
let ffmpeg: FFmpeg | null = null;
async function ensureFFmpeg() {
  if (ffmpeg) return ffmpeg;
  ffmpeg = new FFmpeg();
  await ffmpeg.load();
  return ffmpeg;
}

async function convertWebMtoMP4(blob: Blob): Promise<Blob> {
  const ff = await ensureFFmpeg();
  await ff.writeFile("in.webm", await fetchFile(blob));
  await ff.exec([
    "-i",
    "in.webm",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "22",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    "out.mp4",
  ]);

  const data = await ff.readFile("out.mp4"); // Uint8Array | string

  if (data instanceof Uint8Array) {
    // ✅ Normalize to a true ArrayBuffer (avoids ArrayBufferLike typing issues)
    const ab = new ArrayBuffer(data.byteLength);
    new Uint8Array(ab).set(data);
    return new Blob([ab], { type: "video/mp4" });
  } else {
    // (Unlikely) string path — encode to bytes
    const bytes = new TextEncoder().encode(data);
    const ab = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(ab).set(bytes);
    return new Blob([ab], { type: "video/mp4" });
  }
}

function pickBestMime() {
  const candidates = [
    "video/mp4;codecs=avc1.42E01E,mp4a.40.2", // usually unsupported by MediaRecorder
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];
  for (const m of candidates) {
    if ((window as any).MediaRecorder?.isTypeSupported?.(m)) return m;
  }
  return "";
}

let recorder: MediaRecorder | null = null;
let chunks: Blob[] = [];

async function startRecordingWithAudio() {
  if (!dest) throw new Error("Audio destination not ready");
  chunks = [];

  // 1) capture canvas video
  const videoStream = canvas.captureStream(30);

  // 2) add WebAudio track
  const audioTracks = dest.stream.getAudioTracks();
  audioTracks.forEach((t) => videoStream.addTrack(t));

  // 3) choose mime
  const mimeType = pickBestMime();
  recorder = new MediaRecorder(
    videoStream,
    mimeType ? { mimeType } : undefined
  );

  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) chunks.push(e.data);
  };
  recorder.onstop = async () => {
    const blob = new Blob(chunks, { type: recorder?.mimeType || "video/webm" });

    if ((recorder?.mimeType || "").includes("mp4")) {
      const url = URL.createObjectURL(blob);
      download(url, "output.mp4");
    } else {
      try {
        const mp4Blob = await convertWebMtoMP4(blob);
        const url = URL.createObjectURL(mp4Blob);
        download(url, "output.mp4");
      } catch (err) {
        console.error(
          "FFmpeg conversion failed, providing WebM fallback.",
          err
        );
        const url = URL.createObjectURL(blob);
        download(url, "output.webm");
      }
    }
  };

  recorder.start();
}

function download(url: string, filename: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
}

// ---------- button ----------
recordBtn.addEventListener("click", async () => {
  if (!audioEl.src) {
    alert("Please upload audio first.");
    return;
  }

  if (!audioCtx) startVisualizer(); // sets up graph + dest
  if (audioCtx && audioCtx.state === "suspended") await audioCtx.resume();

  // start combined recording (video+audio)
  await startRecordingWithAudio();

  // play and stop when done
  audioEl.play();
  audioEl.onended = () => recorder?.stop();
});
