// tests/verify-audio-worklet.mjs - Whitebox check of the AudioWorklet DSP path (real catetin.wasm).
// Usage: node tests/verify-audio-worklet.mjs [--parity <git-ref>]
//   --parity: also replay the same audio through the pre-worklet main-thread AudioEngine at <git-ref>
//             and require an identical event sequence.
// Only the browser audio graph is simulated (registerProcessor, sampleRate, AudioWorkletNode);
// the worklet file, AudioEngine and catetin.wasm are the real ones.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SR = 48000;
const wasmBytes = fs.readFileSync(path.join(root, 'web/catetin.wasm'));

// --- input: sample wav (16 kHz) upsampled to 48 kHz, then 2 s of silence to close the turn ---
function readWav16k(file) {
  const b = fs.readFileSync(file);
  let off = 12;
  while (off < b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'data') {
      const n = size / 2;
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = b.readInt16LE(off + 8 + i * 2) / 32768;
      return out;
    }
    off += 8 + size;
  }
  throw new Error('wav tanpa chunk data');
}
const pcm16 = readWav16k(path.join(root, 'web/sample-indonesia-16k.wav'));
const input = new Float32Array(pcm16.length * 3 + SR * 2);
for (let i = 0; i < pcm16.length * 3; i++) {
  const p = i / 3, j = Math.floor(p), f = p - j;
  input[i] = pcm16[j] * (1 - f) + (pcm16[Math.min(j + 1, pcm16.length - 1)] * f);
}

const hash = (a) => crypto.createHash('sha256').update(Buffer.from(a.buffer, a.byteOffset, a.byteLength)).digest('hex').slice(0, 12);

function recorder(engine) {
  const events = [];
  engine.onVadSpeaking = (s) => events.push(`vad:${s}`);
  engine.onTransducerChunk = (pcm, spk, d) => events.push(`chunk:${spk}:${pcm.length}:${d.toFixed(4)}:${hash(pcm)}`);
  engine.onSpeechProgress = (p) => { if (!p.closed) events.push(`progress:${p.speaker}:${p.durationS.toFixed(4)}`); };
  engine.onTurnFinished = (spk) => events.push(`turnEnd:${spk}`);
  engine.onUtteranceReady = (u, spk) => events.push(`utt:${spk}:${u.length}:${hash(u)}`);
  engine.onVolume = () => {};
  engine.onLog = () => {};
  return events;
}

// --- fake AudioWorklet runtime around the real worklet file ---
let ProcessorClass = null;
globalThis.sampleRate = SR;
globalThis.registerProcessor = (_name, cls) => { ProcessorClass = cls; };
globalThis.AudioWorkletProcessor = class {
  constructor() { this.port = globalThis.__nextWorkletPort; }
};
await import(pathToFileURL(path.join(root, 'web/src/workers/audio-capture.worklet.js')).href);
assert.ok(ProcessorClass, 'worklet tidak memanggil registerProcessor');

const processors = [];
globalThis.AudioWorkletNode = class {
  constructor(_ctx, _name, opts) {
    const ch = new MessageChannel();
    globalThis.__nextWorkletPort = ch.port1;
    this.processor = new ProcessorClass({ processorOptions: opts.processorOptions });
    this.port = ch.port2;
    processors.push(this.processor);
  }
  connect() {}
  disconnect() {}
};
const fakeAudioCtx = {
  sampleRate: SR,
  state: 'running',
  createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
  suspend: async () => {}
};
const fakeStream = { getTracks: () => [] };
const drain = () => new Promise((r) => setTimeout(r, 20));

globalThis.fetch = async () => new Response(wasmBytes, { headers: { 'Content-Type': 'application/wasm' } });
const { AudioEngine } = await import(pathToFileURL(path.join(root, 'web/src/audio-engine.js')).href);

async function runNew({ pauseAtBlock = -1 } = {}) {
  const engine = new AudioEngine();
  const events = recorder(engine);
  await engine.initWasm();
  engine.audioCtx = fakeAudioCtx;
  engine.workletReady = true;
  engine.silentGainNode = {};
  engine.isRunning = true;
  const ctx = engine._createStreamDspContext(fakeStream, 'Anda');
  engine.micCtx = ctx;
  await drain();
  const proc = processors.at(-1);
  for (let i = 0, block = 0; i < input.length; i += 128) {
    proc.process([[input.subarray(i, i + 128)]]);
    if ((i + 128) % 4096 === 0) {
      block++;
      if (block === pauseAtBlock) {
        await engine.pause();
        events.push('--paused--');
      }
      await drain();
    }
  }
  await engine.stopSession();
  await drain(); // 'close' reaches the worklet asynchronously
  return { events, proc };
}

const results = [];
const check = (name, fn) => { fn(); results.push(`PASS ${name}`); };

// 1. Functional run
const { events, proc } = await runNew();
check('utterance dihasilkan dari audio sampel', () => assert.ok(events.some((e) => e.startsWith('utt:Anda:'))));
check('chunk Pass 1 dikirim selama bicara', () => assert.ok(events.some((e) => e.startsWith('chunk:Anda:'))));
check('VAD naik lalu turun', () => {
  assert.ok(events.indexOf('vad:true') >= 0);
  assert.ok(events.lastIndexOf('vad:false') > events.indexOf('vad:true'));
});
check('worklet ditutup & berhenti setelah stopSession', () => {
  assert.equal(proc.closed, true);
  assert.equal(proc.process([[new Float32Array(128)]]), false);
});

// 2. Pause: frames after pause are dropped, flush delivers pending speech
const paused = await runNew({ pauseAtBlock: 20 });
const idx = paused.events.indexOf('--paused--');
check('pause: tidak ada chunk/progress setelah jeda', () => {
  assert.ok(idx > 0);
  assert.ok(!paused.events.slice(idx + 1).some((e) => e.startsWith('chunk:') || e.startsWith('progress:')));
});

// 3. No ScriptProcessor fallback: missing AudioWorklet must throw
check('tanpa AudioWorklet → error eksplisit (bukan ScriptProcessor)', () => {
  const src = fs.readFileSync(path.join(root, 'web/src/audio-engine.js'), 'utf8');
  assert.ok(!/createScriptProcessor|onaudioprocess/.test(src));
});
{
  const engine = new AudioEngine();
  engine.audioCtx = { state: 'running', audioWorklet: undefined };
  await assert.rejects(() => engine._ensureAudioContext(), /tidak mendukung AudioWorklet/);
  results.push('PASS _ensureAudioContext melempar tanpa audioWorklet');
}

// 4. Parity with the pre-worklet main-thread engine
const refIdx = process.argv.indexOf('--parity');
if (refIdx > 0) {
  const ref = process.argv[refIdx + 1];
  const oldSrc = execFileSync('git', ['show', `${ref}:web/src/audio-engine.js`], { cwd: root, encoding: 'utf8' });
  const oldFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'catetin-old-')), 'audio-engine.mjs');
  fs.writeFileSync(oldFile, oldSrc);
  const { AudioEngine: OldEngine } = await import(pathToFileURL(oldFile).href);
  const old = new OldEngine();
  const oldEvents = recorder(old);
  await old.initWasm();
  old.audioCtx = fakeAudioCtx;
  old._setupStreamPipeline = () => {};
  old.isRunning = true;
  const octx = old._createStreamDspContext(fakeStream, 'Anda');
  old.micCtx = octx;
  for (let i = 0; i + 4096 <= input.length; i += 4096) old._processInputSamples(octx, input.subarray(i, i + 4096));
  old.stopSession();
  check(`paritas urutan event dengan ${ref} (${oldEvents.length} event)`, () => assert.deepEqual(events, oldEvents));
}

console.log(results.join('\n'));
console.log(`\n${results.length} cek lulus.`);
// Worklet MessagePorts stay open by design (see _destroyStreamDspContext); end the process explicitly.
process.exit(0);
