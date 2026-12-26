import { createBloodyWebHost } from "bloody/webhost";
import { BloodyWebAudio } from "bloody/webaudio";

const canvas = document.getElementById("game");
const statusEl = document.getElementById("status");
const params = new URLSearchParams(window.location.search);
const wasmUrl = params.get("wasm") || "./starter.wasm";

const telemetry = {
  ready: false,
  frames: 0,
  width: 0,
  height: 0,
  errors: [],
};
window.__bloodyStarter = telemetry;

const audio = new BloodyWebAudio();

try {
  // BloodyWebHost owns WebGPU execution, canvas auto-sizing, input syncing,
  // and WebAudio event and ended-voice draining with zero export patching.
  const host = await createBloodyWebHost({
    canvas,
    wasm: wasmUrl,
    audio,
    onFrame(activeHost) {
      telemetry.frames += 1;
      telemetry.width = activeHost.canvas.width;
      telemetry.height = activeHost.canvas.height;
      if (telemetry.frames === 1 || telemetry.frames % 30 === 0) {
        const tick = activeHost.exports.tick_count ? activeHost.exports.tick_count() >>> 0 : telemetry.frames;
        const pulses = activeHost.exports.pulse_count ? activeHost.exports.pulse_count() >>> 0 : 0;
        statusEl.textContent = `Running: frame=${telemetry.frames} tick=${tick} pulses=${pulses} canvas=${telemetry.width}x${telemetry.height} (WASD/Arrows, Space, Click)`;
      }
    },
    onError(err, phase) {
      const msg = `${phase}: ${err?.message || String(err)}`;
      telemetry.errors.push(msg);
      statusEl.textContent = `Error (${msg})`;
      console.error("Bloody starter host error:", err);
    },
  });
  telemetry.ready = true;
  telemetry.width = host.canvas.width;
  telemetry.height = host.canvas.height;
} catch (err) {
  const msg = err?.message || String(err);
  telemetry.errors.push(msg);
  statusEl.textContent = `Failed to start: ${msg}`;
  console.error("Bloody starter boot failed:", err);
}
