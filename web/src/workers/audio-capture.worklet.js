// workers/audio-capture.worklet.js - High-Priority AudioWorklet Capture Node
// Replaces deprecated main-thread ScriptProcessorNode to prevent audio glitches
// during Pass 1 Zipformer active decode chunks (p95=120ms, max=227ms).

class CatetinCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufferSize = 4096;
    this.pool = [
      new Float32Array(this.bufferSize),
      new Float32Array(this.bufferSize)
    ];
    this.activeIdx = 0;
    this.writeOffset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channelData = input[0];
    if (!channelData || channelData.length === 0) return true;

    let srcOffset = 0;
    const srcLen = channelData.length;

    while (srcOffset < srcLen) {
      const activeBuf = this.pool[this.activeIdx];
      const remaining = this.bufferSize - this.writeOffset;
      const toCopy = Math.min(remaining, srcLen - srcOffset);

      activeBuf.set(channelData.subarray(srcOffset, srcOffset + toCopy), this.writeOffset);
      this.writeOffset += toCopy;
      srcOffset += toCopy;

      if (this.writeOffset >= this.bufferSize) {
        this.port.postMessage(activeBuf);
        this.activeIdx = (this.activeIdx + 1) & 1;
        this.writeOffset = 0;
      }
    }

    return true;
  }
}

registerProcessor('catetin-capture-processor', CatetinCaptureProcessor);
