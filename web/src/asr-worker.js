// asr-worker.js - Dedicated Web Worker for In-Browser Speech Recognition (Pass 2)
// Offloads heavy neural inference off the main UI and audio threads.
// Coordinates pluggable Pass 2 engines via Pass2Hub with strict serial execution.

import { Pass2Hub } from './engines/hub.js';
import { SpeakerDiarizer } from './engines/speaker-diarizer.js';

const hub = new Pass2Hub();
const diarizer = new SpeakerDiarizer();
let diarizationEnabled = true;
let isBusyTranscribing = false;
let isProcessingQueue = false;
const pendingQueue = [];
const MAX_COALESCE_DURATION_S = 9.0;

let currentEngine = 'webgpu';
let currentModel = 'Xenova/whisper-tiny';
let currentLanguage = 'id';
let opQueue = Promise.resolve();

async function processTranscribeQueue() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  try {
    while (pendingQueue.length > 0) {
      const task = pendingQueue.shift();
      isBusyTranscribing = true;

      if (!hub.activeEngine || !hub.activeEngine.isReady) {
        self.postMessage({
          type: 'result',
          data: {
            id: task.id,
            text: '',
            speaker: task.resolvedSpeaker,
            timeStr: task.timeStr,
            error: `Engine Pass 2 (${currentEngine}) belum siap.`,
            latencyMs: 0,
            diarizationMs: task.diarizationMs,
            coalescedCount: task.coalescedCount,
            audioDurationS: task.durationS,
            rtf: '0.00'
          }
        });
        continue;
      }

      const startTime = performance.now();

      try {
        const res = await hub.transcribe(task.pcm16k, {
          speaker: task.resolvedSpeaker,
          timeStr: task.timeStr,
          language: task.language,
          contextPrompt: task.contextPrompt,
          maxNewTokens: 64
        });

        const latencyMs = res.latencyMs || Math.round(performance.now() - startTime);
        const rtf = task.durationS > 0 ? (latencyMs / (task.durationS * 1000)).toFixed(2) : '0.00';

        self.postMessage({
          type: 'result',
          data: {
            id: task.id,
            text: res.text || '',
            speaker: task.resolvedSpeaker,
            timeStr: task.timeStr,
            latencyMs,
            diarizationMs: task.diarizationMs,
            coalescedCount: task.coalescedCount,
            audioDurationS: task.durationS,
            rtf
          }
        });
      } catch (err) {
        const latencyMs = Math.round(performance.now() - startTime);
        console.error('[ASR Worker] Finalize inference error:', err);
        self.postMessage({
          type: 'result',
          data: {
            id: task.id,
            text: '',
            speaker: task.resolvedSpeaker,
            timeStr: task.timeStr,
            error: err.message,
            latencyMs,
            diarizationMs: task.diarizationMs,
            coalescedCount: task.coalescedCount,
            audioDurationS: task.durationS,
            rtf: '0.00'
          }
        });
      }
    }
  } finally {
    isBusyTranscribing = false;
    isProcessingQueue = false;
  }
}

async function handleMessage(type, data) {
  if (type === 'config') {
    const { engine, model, language, diarization } = data;
    if (engine) currentEngine = engine;
    if (model) currentModel = model;
    if (language) currentLanguage = language;
    if (diarization !== undefined) diarizationEnabled = Boolean(diarization);

    if (currentModel === 'none') {
      if (hub.activeEngine) {
        await hub.activeEngine.dispose();
        hub.activeEngine = null;
      }
      self.postMessage({
        type: 'status',
        data: { status: 'ready', model: 'none', engine: currentEngine, device: 'NONE' }
      });
      return;
    }

    self.postMessage({
      type: 'status',
      data: { status: 'loading', model: currentModel, engine: currentEngine }
    });

    try {
      await hub.setEngine(currentEngine, { model: currentModel, language: currentLanguage }, (info) => {
        self.postMessage({
          type: 'progress',
          data: {
            progress: Math.round(info.progress || 0),
            file: info.file
          }
        });
      });

      const info = hub.getActiveEngineInfo();
      self.postMessage({
        type: 'status',
        data: {
          status: 'ready',
          model: currentModel,
          engine: currentEngine,
          device: info.deviceType,
          engineName: info.name
        }
      });
    } catch (err) {
      console.error('[ASR Worker] Engine initialization error:', err);
      self.postMessage({
        type: 'status',
        data: { status: 'error', error: err.message, model: currentModel, engine: currentEngine }
      });
      return;
    }

    if (currentModel !== 'none' && diarizationEnabled && !diarizer.isReady) {
      try {
        await diarizer.init();
        self.postMessage({
          type: 'diarization_status',
          data: { status: 'ready' }
        });
      } catch (err) {
        console.warn('[ASR Worker] Speaker diarizer unavailable:', err);
        diarizer.isReady = false;
        self.postMessage({
          type: 'diarization_status',
          data: { status: 'unavailable', error: err.message }
        });
      }
    }
  } else if (type === 'reset_speakers') {
    if (diarizer && typeof diarizer.resetAll === 'function') {
      diarizer.resetAll();
    }
    pendingQueue.length = 0;
  } else if (type === 'transcribe') {
    const { id, pcm16k, speaker, timeStr, language, durationS, contextPrompt } = data;
    const lang = language || currentLanguage;
    const audioDur = typeof durationS === 'number' ? durationS : (pcm16k ? pcm16k.length / 16000 : 0);

    if (currentModel === 'none') {
      self.postMessage({
        type: 'result',
        data: { id, text: '', speaker, timeStr, latencyMs: 0, audioDurationS: audioDur, rtf: '0.00' }
      });
      return;
    }

    let resolvedSpeaker = speaker;
    let diarizationMs = 0;

    if (diarizationEnabled && diarizer.isReady && pcm16k && pcm16k.length >= 5600) {
      try {
        const dRes = await diarizer.identifySpeaker(speaker, pcm16k);
        if (dRes && dRes.speakerLabel) {
          resolvedSpeaker = dRes.speakerLabel;
          diarizationMs = dRes.latencyMs || 0;
        }
      } catch (err) {
        console.warn('[ASR Worker] Diarizer identification error:', err);
      }
    }

    if (isBusyTranscribing && pendingQueue.length > 0) {
      const tail = pendingQueue[pendingQueue.length - 1];
      if (tail.resolvedSpeaker === resolvedSpeaker && (tail.durationS + audioDur) <= MAX_COALESCE_DURATION_S) {
        const merged = new Float32Array(tail.pcm16k.length + pcm16k.length);
        merged.set(tail.pcm16k, 0);
        merged.set(pcm16k, tail.pcm16k.length);

        tail.pcm16k = merged;
        tail.durationS += audioDur;
        tail.diarizationMs += diarizationMs;
        tail.coalescedCount = (tail.coalescedCount || 1) + 1;

        self.postMessage({
          type: 'result',
          data: {
            id,
            text: '',
            speaker: resolvedSpeaker,
            timeStr,
            latencyMs: diarizationMs,
            diarizationMs,
            audioDurationS: audioDur,
            rtf: '0.00',
            coalesced: true,
            coalescedInto: tail.id
          }
        });
        return;
      }
    }

    pendingQueue.push({
      id,
      pcm16k,
      speaker,
      resolvedSpeaker,
      timeStr,
      language: lang,
      durationS: audioDur,
      contextPrompt,
      diarizationMs,
      coalescedCount: 1
    });

    processTranscribeQueue();
  }
}

self.onmessage = (e) => {
  const { type, data } = e.data;
  opQueue = opQueue.then(() => handleMessage(type, data)).catch((err) => {
    console.error('[ASR Worker] Queue error:', err);
  });
};
