/*
  AudioWorklet processor that captures mono audio frames and posts them
  to the main thread for STT ingestion. Aggregates into ~4096-sample chunks
  to reduce postMessage overhead.
*/

class SttCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Float32Array(0);
    this._chunkSize = 4096;
  }

  /** @param {Float32Array} input */
  _append(input) {
    const oldLen = this._buffer.length;
    const newBuf = new Float32Array(oldLen + input.length);
    newBuf.set(this._buffer, 0);
    newBuf.set(input, oldLen);
    this._buffer = newBuf;
  }

  _flushChunks() {
    while (this._buffer.length >= this._chunkSize) {
      const chunk = this._buffer.slice(0, this._chunkSize);
      // Post as transferable to avoid copying; Float32Array isn't transferable
      // so we post the underlying buffer. Consumers reconstruct Float32Array.
      this.port.postMessage({
        samples: chunk,
        sampleRate: sampleRate,
      });
      this._buffer = this._buffer.slice(this._chunkSize);
    }
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0) return true;
    // Use channel 0 as mono source
    const inChan = input[0];
    const outChan = output && output[0] ? output[0] : null;
    if (!inChan) return true;

    // Pass-through: copy input to output to keep audio audible
    if (outChan) {
      outChan.set(inChan);
    }

    // Append incoming block and flush full chunks
    this._append(inChan);
    this._flushChunks();

    // Keep processor alive
    return true;
  }
}

registerProcessor('stt-capture-processor', SttCaptureProcessor);
