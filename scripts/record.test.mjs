import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parse } from "./record.mjs";

const execute = promisify(execFile);
const RECORD = fileURLToPath(new URL("record.mjs", import.meta.url));

test("record rejects option values it cannot use", () => {
  assert.throws(() => parse(["page.html", "--out", "a.mp4", "--fps", "0"]), /--fps/);
  assert.throws(() => parse(["page.html", "--out", "a.mp4", "--seconds", "x"]), /--seconds/);
  assert.throws(() => parse(["page.html", "--out", "a.mp4", "--lead", "-1"]), /--lead/);
  assert.throws(() => parse(["page.html", "--out", "a.mp4", "--region", "0,0,10"]), /--region/);
  assert.throws(() => parse(["page.html", "--out", "a.mov"]), /--out/);
  assert.throws(() => parse(["page.html", "--out"]), /needs a value/);
  assert.throws(() => parse(["page.html", "--out", "a.mp4", "--fast"]), /unknown option/);
  assert.equal(parse(["page.html", "--out", "frames"]).out, "frames");
});

test("record steps the page clock by exactly one frame per capture", async () => {
  const directory = await mkdtemp(join(tmpdir(), "anatomy-record-test-"));
  try {
    const page = join(directory, "figure.html");
    await writeFile(
      page,
      '<!doctype html><div class="iso-plate" style="width:200px;height:100px"><span data-readout></span></div><script>let fired="no";setTimeout(()=>fired="yes",450);const el=document.querySelector("[data-readout]");const tick=(now)=>{el.textContent=Math.round(now)+"|"+Math.round(performance.now())+"|"+fired;requestAnimationFrame(tick)};requestAnimationFrame(tick)</script>',
    );
    const frames = join(directory, "frames");
    const { stdout } = await execute(process.execPath, [RECORD, page, "--out", frames, "--seconds", "1", "--fps", "10", "--lead", "0", "--scale", "1"], { timeout: 60000 });
    assert.equal((await readdir(frames)).filter((name) => /^f\d{5}\.png$/.test(name)).length, 10);
    assert.match(stdout, /last "900\|900\|yes"/);
    assert.match(stdout, /console: clean/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
