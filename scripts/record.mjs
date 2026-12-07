import { chromePort } from "./chrome-port.mjs";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function usage() {
  console.log(`Record a figure to video, frame by frame on a virtual clock, so every frame is exact and none drops.

  node record.mjs <file.html | url> --out figure.mp4 [--seconds 8] [--fps 30] [--lead 0.5] [--scale 2]
                  [--select css] [--region x,y,w,h] [--events events.json] [--width 1440] [--height 1100]
                  [--theme dark|light] [--no-webgl] [--preload file.js] [--frames dir] [--crf n]

  --out f       .mp4 (H.264), .webm (VP9), .gif, or a folder for PNG frames only
  --seconds s   length of the clip (default 8)        --fps n     frames per second (default 30)
  --lead s      virtual seconds to run before frame 0 so the figure settles (default 0.5)
  --scale n     device pixel ratio of the frames (default 2)
  --select css  element to film (default the first .iso-plate)   --region x,y,w,h  a part of it, in CSS px
  --events f    JSON list of [seconds, action, ...args] fired on the virtual clock, with drive.mjs's arguments:
                  [1.5, "click", sel?, fx?, fy?]   [3, "move", sel, fx, fy]   [4, "key", "i", sel?, code?]
                  [5, "eval", "js"]
  --frames dir  keep the PNG frames in dir (a video run writes them to a temp folder and deletes it)
  --crf n       quality for mp4 and webm, lower is better (default 18 for mp4, 28 for webm)

The page's requestAnimationFrame, performance.now, Date.now, setTimeout and setInterval run on a clock that moves
only between frames, by exactly 1000/fps ms, so time-based motion records at its true speed however slow each capture
is. CSS transitions and keyframes are not on that clock. Video output needs ffmpeg on PATH or FFMPEG_PATH.`);
}

const CLOCK = `(()=>{
  const realRaf = window.requestAnimationFrame.bind(window);
  const start = Date.now();
  let now = 0, serial = 0, frames = [], timers = [];
  window.requestAnimationFrame = (fn) => { const id = ++serial; frames.push([id, fn]); return id; };
  window.cancelAnimationFrame = (id) => { frames = frames.filter((f) => f[0] !== id); };
  performance.now = () => now;
  Date.now = () => start + now;
  const add = (fn, ms, args, every) => { const id = ++serial; timers.push({ id, at: now + Math.max(0, +ms || 0), fn, args, every }); return id; };
  window.setTimeout = (fn, ms, ...args) => add(fn, ms, args, 0);
  window.setInterval = (fn, ms, ...args) => add(fn, ms, args, Math.max(1, +ms || 0));
  window.clearTimeout = window.clearInterval = (id) => { timers = timers.filter((t) => t.id !== id); };
  const run = (fn, args) => { try { typeof fn === "function" ? fn(...args) : (0, eval)(String(fn)); } catch (error) { console.error(error); } };
  window.__record = {
    get now() { return now; },
    step(ms) {
      const end = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const next = timers[0];
        if (!next || next.at > end) break;
        now = Math.max(now, next.at);
        if (next.every) next.at += next.every; else timers.shift();
        run(next.fn, next.args || []);
      }
      now = end;
      const due = frames; frames = [];
      for (const [, fn] of due) run(fn, [now]);
    },
    paint: () => new Promise((done) => realRaf(() => realRaf(done))),
  };
})();`;

const NO_GL = `(()=>{const get=HTMLCanvasElement.prototype.getContext;HTMLCanvasElement.prototype.getContext=function(kind,...rest){if(/webgl/.test(String(kind)))return null;return get.call(this,kind,...rest)}})();`;

function chromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "Google\\Chrome\\Application\\chrome.exe")] : []),
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter(Boolean);
  const playwright = join(homedir(), "Library/Caches/ms-playwright");
  if (existsSync(playwright)) for (const dir of readdirSync(playwright).sort().reverse()) for (const sub of ["chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "chrome-mac/Chromium.app/Contents/MacOS/Chromium", "chrome-linux/chrome"]) candidates.push(join(playwright, dir, sub));
  const linux = join(homedir(), ".cache/ms-playwright");
  if (existsSync(linux)) for (const dir of readdirSync(linux).sort().reverse()) for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) candidates.push(join(linux, dir, sub));
  const win = join(homedir(), "AppData/Local/ms-playwright");
  if (existsSync(win)) for (const dir of readdirSync(win).sort().reverse()) for (const sub of ["chrome-win/chrome.exe", "chromium-win64/chrome.exe"]) candidates.push(join(win, dir, sub));
  return candidates.find((path) => existsSync(path));
}

export function parse(argv) {
  const options = { seconds: 8, fps: 30, lead: 0.5, scale: 2, width: 1440, height: 1100, select: null, region: null, events: [], theme: null, noWebgl: false, preload: null, out: null, frames: null, crf: null, help: false };
  const rest = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++index];
    };
    const number = () => Number(next());
    if (arg === "--out") options.out = next();
    else if (arg === "--seconds") options.seconds = number();
    else if (arg === "--fps") options.fps = number();
    else if (arg === "--lead") options.lead = number();
    else if (arg === "--scale") options.scale = number();
    else if (arg === "--width") options.width = number();
    else if (arg === "--height") options.height = number();
    else if (arg === "--select") options.select = next();
    else if (arg === "--region") options.region = next().split(",").map(Number);
    else if (arg === "--events") options.events = JSON.parse(readFileSync(next(), "utf8"));
    else if (arg === "--theme") options.theme = next();
    else if (arg === "--no-webgl") options.noWebgl = true;
    else if (arg === "--preload") options.preload = readFileSync(next(), "utf8");
    else if (arg === "--frames") options.frames = next();
    else if (arg === "--crf") options.crf = number();
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else rest.push(arg);
  }
  options.target = rest[0];
  if (options.help) return options;
  const positive = (name, value) => {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} needs a positive number, got ${value}`);
  };
  positive("seconds", options.seconds);
  positive("fps", options.fps);
  positive("scale", options.scale);
  positive("width", options.width);
  positive("height", options.height);
  if (!Number.isFinite(options.lead) || options.lead < 0) throw new Error(`--lead needs a number of at least 0, got ${options.lead}`);
  if (options.crf !== null && !Number.isFinite(options.crf)) throw new Error(`--crf needs a number, got ${options.crf}`);
  if (options.region && (options.region.length !== 4 || options.region.some((value) => !Number.isFinite(value)) || options.region[2] <= 0 || options.region[3] <= 0)) throw new Error("--region needs x,y,w,h with a positive width and height");
  if (options.theme && !["dark", "light"].includes(options.theme)) throw new Error(`--theme needs dark or light, got ${options.theme}`);
  if (!Array.isArray(options.events) || options.events.some((event) => !Array.isArray(event) || !Number.isFinite(event[0]) || !["click", "move", "key", "eval"].includes(event[1]))) throw new Error("--events needs a list of [seconds, click | move | key | eval, ...args]");
  if (options.out && !/\.(mp4|webm|gif)$/i.test(options.out) && extname(options.out)) throw new Error(`--out needs .mp4, .webm, .gif or a folder, got ${options.out}`);
  return options;
}

function encode(framesDir, out, fps, crf) {
  const input = ["-y", "-loglevel", "error", "-framerate", String(fps), "-i", join(framesDir, "f%05d.png")];
  const even = "pad=ceil(iw/2)*2:ceil(ih/2)*2";
  const kind = extname(out).toLowerCase();
  const args =
    kind === ".mp4" ? [...input, "-vf", even, "-c:v", "libx264", "-preset", "slow", "-crf", String(crf ?? 18), "-pix_fmt", "yuv420p", "-movflags", "+faststart", out]
    : kind === ".webm" ? [...input, "-vf", even, "-c:v", "libvpx-vp9", "-crf", String(crf ?? 28), "-b:v", "0", "-pix_fmt", "yuv420p", out]
    : [...input, "-vf", "split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4", out];
  const result = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", args, { stdio: "inherit" });
  if (result.error) throw new Error(`ffmpeg not found (${result.error.code}). Install it or set FFMPEG_PATH, or record to a folder with --out dir and encode later.`);
  if (result.status !== 0) throw new Error(`ffmpeg exited ${result.status}`);
}

async function main() {
  let options;
  try {
    options = parse(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  if (options.help || !options.target || !options.out) {
    usage();
    process.exit(options.help ? 0 : 1);
  }
  const url = /^https?:|^file:/.test(options.target) ? options.target : pathToFileURL(resolve(options.target)).href;
  const out = resolve(options.out);
  const video = /\.(mp4|webm|gif)$/i.test(out);
  const binary = chromePath();
  if (!binary) {
    console.error("No Chrome found. Set CHROME_PATH to a Chrome or Chromium binary.");
    process.exit(1);
  }
  const framesDir = resolve(options.frames ?? (video ? mkdtempSync(join(tmpdir(), "iso-frames-")) : out));
  mkdirSync(framesDir, { recursive: true });
  for (const file of readdirSync(framesDir)) if (/^f\d{5}\.png$/.test(file)) rmSync(join(framesDir, file));
  const profile = mkdtempSync(join(tmpdir(), "iso-record-"));
  const chrome = spawn(binary, ["--headless=new", ...(process.platform === "linux" ? ["--no-sandbox"] : []), ...(process.platform === "win32" ? ["--do-not-de-elevate"] : []), "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "--allow-file-access-from-files", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "about:blank"]);
  const port = await chromePort(chrome, profile);
  const finish = (code) => {
    chrome.kill("SIGKILL");
    try {
      rmSync(profile, { recursive: true, force: true });
      if (video && !options.frames) rmSync(framesDir, { recursive: true, force: true });
    } catch {}
    process.exit(code);
  };
  try {
    const page = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    const problems = [];
    let loaded = () => {};
    socket.onmessage = (message) => {
      const data = JSON.parse(message.data);
      if (data.method === "Page.loadEventFired") loaded();
      if (data.id && pending.has(data.id)) {
        pending.get(data.id)(data);
        pending.delete(data.id);
      } else if (data.method === "Runtime.consoleAPICalled" && (data.params.type === "error" || data.params.type === "warning")) {
        problems.push(`console.${data.params.type}: ${data.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" ").slice(0, 600)}`);
      } else if (data.method === "Runtime.exceptionThrown") {
        const detail = data.params.exceptionDetails;
        problems.push(`exception: ${detail.exception?.description ?? detail.text}`.slice(0, 600));
      }
    };
    await new Promise((done) => (socket.onopen = done));
    const send = (method, params = {}, patience = 60000) =>
      new Promise((done, fail) => {
        const call = ++id;
        const timer = setTimeout(() => {
          pending.delete(call);
          fail(new Error(`Chrome did not answer ${method} within ${Math.round(patience / 1000)} s`));
        }, patience);
        pending.set(call, (data) => {
          clearTimeout(timer);
          done(data);
        });
        socket.send(JSON.stringify({ id: call, method, params }));
      });
    const evaluate = async (expression) => {
      const reply = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (reply.error) throw new Error(reply.error.message);
      const exception = reply.result?.exceptionDetails;
      if (exception) throw new Error(exception.exception?.description ?? exception.text);
      return reply.result?.result?.value;
    };
    const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
    await send("Runtime.enable");
    await send("Page.enable");
    if (options.theme) await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: options.theme }] });
    await send("Page.addScriptToEvaluateOnNewDocument", { source: [CLOCK, options.noWebgl ? NO_GL : "", options.preload ?? ""].filter(Boolean).join("\n") });
    await send("Emulation.setDeviceMetricsOverride", { width: options.width, height: options.height, deviceScaleFactor: options.scale, mobile: options.width < 600 });
    const load = new Promise((done) => {
      loaded = done;
      setTimeout(done, 10000);
    });
    const navigation = await send("Page.navigate", { url });
    if (navigation.error) throw new Error(`Navigation failed: ${navigation.error.message}`);
    if (navigation.result?.errorText) throw new Error(`Navigation failed: ${navigation.result.errorText}`);
    await load;
    await sleep(300);
    if (!(await evaluate("Boolean(window.__record)"))) throw new Error("The virtual clock did not install. Is the target an HTML page?");

    const targetOf = (selector) => `(()=>{const select=${JSON.stringify(selector ?? null)};const el=document.querySelector(select??".iso-plate");if(select!==null&&!el)throw new Error("Record target not found: "+select);return el||document.body})()`;
    await evaluate(`${targetOf(options.select)}.scrollIntoView({block:"center"})`);
    const box = await evaluate(`(()=>{const r=${targetOf(options.select)}.getBoundingClientRect();return {x:r.left+scrollX,y:r.top+scrollY,w:r.width,h:r.height}})()`);
    const r = options.region;
    const clip = r ? { x: box.x + r[0], y: box.y + r[1], width: r[2], height: r[3], scale: 1 } : { x: box.x, y: box.y, width: box.w, height: box.h, scale: 1 };
    const dt = 1000 / options.fps;
    const step = () => evaluate(`(async()=>{window.__record.step(${dt});await window.__record.paint();})()`);
    const readout = () => evaluate(`(document.querySelector("[data-readout]")||{}).textContent||""`);
    const point = async (selector, fx = 0.5, fy = 0.5) => {
      const b = await evaluate(`(()=>{const r=${targetOf(selector)}.getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height}})()`);
      return [b.x + b.w * fx, b.y + b.h * fy];
    };
    const fire = async ([, kind, ...args]) => {
      if (kind === "click") {
        const [x, y] = await point(args[0], args[1], args[2]);
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
      } else if (kind === "move") {
        const [x, y] = await point(args[0], args[1], args[2]);
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      } else if (kind === "key") {
        await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(args[1] ?? '[tabindex="0"]')});if(el)el.focus()})()`);
        const key = args[0];
        const named = { " ": "Space", "-": "Minus", "=": "Equal", ",": "Comma", ".": "Period", "/": "Slash" };
        const code = args[2] ?? named[key] ?? (/^[0-9]$/.test(key) ? `Digit${key}` : key.length === 1 ? `Key${key.toUpperCase()}` : key);
        await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, text: key.length === 1 ? key : undefined, windowsVirtualKeyCode: key === " " ? 32 : key === "Enter" ? 13 : 0 });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key, code });
      } else await evaluate(args[0]);
    };

    for (let t = 0; t < options.lead * 1000; t += dt) await step();
    const events = [...options.events].sort((a, b) => a[0] - b[0]);
    const count = Math.max(1, Math.round(options.seconds * options.fps));
    const first = await readout();
    for (let frame = 0; frame < count; frame++) {
      while (events.length && events[0][0] <= frame / options.fps + 1e-9) await fire(events.shift());
      if (frame) await step();
      const shot = await send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true });
      writeFileSync(join(framesDir, `f${String(frame).padStart(5, "0")}.png`), Buffer.from(shot.result.data, "base64"));
      if (process.stdout.isTTY && frame % options.fps === 0) process.stdout.write(`\r${frame}/${count} frames`);
    }
    if (process.stdout.isTTY) process.stdout.write("\r");
    const last = await readout();
    socket.close();
    if (video) {
      mkdirSync(dirname(out), { recursive: true });
      encode(framesDir, out, options.fps, options.crf);
      console.log(`wrote ${out} · ${count} frames at ${options.fps} fps, ${Math.round(clip.width * options.scale)}×${Math.round(clip.height * options.scale)}`);
      if (options.frames) console.log(`frames kept in ${framesDir}`);
    } else console.log(`wrote ${count} frames to ${framesDir}`);
    console.log(`readout first "${first}" · last "${last}"`);
    console.log(problems.length ? problems.join("\n") : "console: clean");
    finish(0);
  } catch (error) {
    console.error(error.message ?? error);
    finish(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (typeof WebSocket === "undefined" && !process.execArgv.includes("--experimental-websocket")) {
    const child = spawn(process.execPath, ["--experimental-websocket", ...process.argv.slice(1)], { stdio: "inherit" });
    child.on("exit", (code) => process.exit(code ?? 1));
  } else {
    await main();
  }
}
