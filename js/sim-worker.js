/* FBSimCity — dedicated Web Worker simulation runner (?worker=1, Item 29).
 *
 * Runs the pure simulation model (js/sim.js) off the main thread so 60 Hz
 * particle stepping and multi-second decision fast-forwards (answerChallenge)
 * never block input handling or canvas rendering.
 */
/* global importScripts, Sim */
importScripts("data.js", "sim.js");

var sim = null;
var KNOB_KEYS = [
  "queryRate", "updateRatio", "sweepEnabled", "sweepInterval",
  "tempCacheLimit", "speed", "paused"
];

function applyKnobs(knobs) {
  if (!sim || !knobs) return;
  for (var i = 0; i < KNOB_KEYS.length; i++) {
    var k = KNOB_KEYS[i];
    if (knobs[k] !== undefined) sim[k] = knobs[k];
  }
}

self.onmessage = function (ev) {
  var msg = ev.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "init") {
    sim = msg.json ? Sim.deserialize(msg.json) : (msg.state || Sim.create(msg.opts));
    self.postMessage({ type: "ready", state: sim });
    return;
  }
  if (!sim) sim = Sim.create();
  if (msg.knobs) applyKnobs(msg.knobs);
  if (msg.type === "tick") {
    if (!sim.paused) Sim.tick(sim, msg.dt * sim.speed);
    self.postMessage({ type: "state", state: sim, seq: msg.seq || 0 });
  } else if (msg.type === "call" && typeof Sim[msg.fn] === "function") {
    var args = [sim].concat(msg.args || []);
    var res = Sim[msg.fn].apply(Sim, args);
    self.postMessage({
      type: "callResult", id: msg.id || 0, fn: msg.fn, result: res, state: sim
    });
  }
};
