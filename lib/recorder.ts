/**
 * Microphone → 16 kHz mono 16-bit WAV, encoded in the browser.
 *
 * MediaRecorder gives webm/opus, which Saaras may or may not accept. Encoding
 * WAV ourselves removes the format question entirely — and 16 kHz mono is what
 * the speech endpoint wants anyway.
 */

const TARGET_RATE = 16000;

export class WavRecorder {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private chunks: Float32Array[] = [];
  private sourceRate = 48000;
  private timer: ReturnType<typeof setInterval> | null = null;
  private pending: Float32Array[] = [];

  /**
   * Emit a WAV segment every `everySeconds` while recording, so the transcript
   * can build up live instead of the user staring at a spinner for two minutes.
   * Segments are cut on silence-agnostic boundaries, which occasionally clips a
   * word — acceptable, since the reconciliation reads the whole transcript.
   */
  async startStreaming(onSegment: (wav: Blob, index: number) => void, everySeconds = 12) {
    await this.start();
    let index = 0;
    this.timer = setInterval(() => {
      if (!this.pending.length) return;
      const segment = flatten(this.pending);
      this.pending = [];
      const resampled = resample(segment, this.sourceRate, TARGET_RATE);
      if (resampled.length < TARGET_RATE) return; // ignore sub-second slivers
      onSegment(encodeWav(resampled, TARGET_RATE), index++);
    }, everySeconds * 1000);
  }

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    this.ctx = new AudioContext();
    this.sourceRate = this.ctx.sampleRate;
    this.chunks = [];

    const source = this.ctx.createMediaStreamSource(this.stream);
    // ScriptProcessor is deprecated but universally available, which matters
    // more than elegance when the demo is in a few hours.
    this.processor = this.ctx.createScriptProcessor(4096, 1, 1);
    this.processor.onaudioprocess = (e) => {
      const frame = new Float32Array(e.inputBuffer.getChannelData(0));
      this.chunks.push(frame); // full recording
      this.pending.push(frame); // since the last emitted segment
    };
    source.connect(this.processor);
    this.processor.connect(this.ctx.destination);
  }

  /** Stop capture and return a WAV blob of the whole recording. */
  stop(): Blob {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.processor?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close();

    const merged = flatten(this.chunks);
    const resampled = resample(merged, this.sourceRate, TARGET_RATE);
    const wav = encodeWav(resampled, TARGET_RATE);

    this.chunks = [];
    this.ctx = null;
    this.stream = null;
    this.processor = null;
    return wav;
  }

  get seconds(): number {
    return this.chunks.reduce((n, c) => n + c.length, 0) / this.sourceRate;
  }
}

function flatten(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function resample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return input;
  const ratio = from / to;
  const length = Math.round(input.length / ratio);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const pos = i * ratio;
    const lo = Math.floor(pos);
    const hi = Math.min(lo + 1, input.length - 1);
    const frac = pos - lo;
    out[i] = input[lo] * (1 - frac) + input[hi] * frac; // linear interpolation
  }
  return out;
}

function encodeWav(samples: Float32Array, rate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  const writeText = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeText(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // format = PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeText(36, "data");
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}
