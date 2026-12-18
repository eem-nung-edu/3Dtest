/**
 * NovaBench 3D — game-like CPU load (one worker = one busy game thread, ~70% duty).
 * Laptops share power and cooling between CPU and GPU (NVIDIA Dynamic Boost moves up to
 * ~15 W from an idle CPU to the GPU). A browser benchmark leaves the CPU idle, so without
 * this load the GPU gets more watts than in a real game.
 * Busy CPU_LOAD_BUSY_MS, then yield via setTimeout(0) (browsers clamp nested timers to
 * ~4 ms -> ~70% duty). Work is L1/L2-resident float math, like game logic/physics.
 */

let running = false;
let busyMs = 10;
const data = new Float64Array(8192);
for (let i = 0; i < data.length; i++) data[i] = Math.sin(i) * 0.5 + 1.0;
let sink = 0;

function spin() {
  if (!running) return;
  const end = performance.now() + busyMs;
  let acc = sink;
  let i = 0;
  while (performance.now() < end) {
    for (let k = 0; k < 2048; k++) {
      const j = (i + k * 7) & 8191;
      const v = data[j];
      acc = acc * 0.999 + Math.sqrt(v * v + 1.0) * 0.001;
      data[j] = v + (acc - v) * 1e-6;
    }
    i = (i + 2048) & 8191;
  }
  sink = acc;
  setTimeout(spin, 0);
}

self.onmessage = (ev) => {
  const msg = ev.data || {};
  if (msg.cmd === 'start') {
    busyMs = Math.max(1, Math.min(50, Number(msg.busyMs) || 10));
    if (!running) {
      running = true;
      spin();
    }
  } else if (msg.cmd === 'stop') {
    running = false;
  }
};
