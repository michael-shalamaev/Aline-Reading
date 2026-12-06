// audio.js — the microphone (to the teacher) and the teacher's voice (to the speaker).

export function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(b64) {
  const s = atob(b64);
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes.buffer;
}

const SPEECH_RMS = 0.02;  // louder than this is speech
const HANGOVER_MS = 500;  // short gaps between words are still speaking

/**
 * Opens the microphone. onChunk(base64Pcm16k) is called every 40 ms.
 * speaker: loudspeaker mode. With the browser's echo cancellation on, Android phones switch to
 * "call mode" and play through the earpiece. In loudspeaker mode it is off, and the page avoids
 * echo itself by not sending the microphone while the teacher speaks (talk.js).
 * Returns { speaking(), level(), mute(on), stop() }.
 */
export async function openMic(onChunk, { speaker = false } = {}) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: !speaker, noiseSuppression: true, autoGainControl: true } });
  const ctx = new AudioContext();
  await ctx.audioWorklet.addModule(new URL('./mic-worklet.js', import.meta.url));
  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'talk-mic');
  let lastLoud = 0;
  let level = 0;
  let muted = false;
  node.port.onmessage = (e) => {
    level = e.data.rms;
    if (level > SPEECH_RMS) lastLoud = performance.now();
    if (!muted) onChunk(toBase64(e.data.pcm));
  };
  src.connect(node);
  return {
    speaking: () => performance.now() - lastLoud < HANGOVER_MS,
    level: () => level,
    mute: (on) => { muted = on; },
    stop: () => {
      try { src.disconnect(); node.disconnect(); } catch { /* already */ }
      stream.getTracks().forEach((t) => t.stop());
      ctx.close().catch(() => {});
    }
  };
}

/** Plays the teacher's voice: 24 kHz 16-bit pieces, one after the other. */
export class Player {
  constructor() {
    this.ctx = new AudioContext();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 256;
    this.analyser.connect(this.ctx.destination);
    this.next = 0;
    this.sources = new Set();
    this.buf = new Uint8Array(this.analyser.fftSize);
  }

  async unlock() {
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  play(b64, rate = 24000) {
    const pcm = new Int16Array(fromBase64(b64));
    if (!pcm.length) return;
    const buffer = this.ctx.createBuffer(1, pcm.length, rate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) data[i] = pcm[i] / 0x8000;
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.analyser);
    const at = Math.max(this.ctx.currentTime + 0.05, this.next);
    src.start(at);
    this.next = at + buffer.duration;
    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
  }

  /** The teacher was interrupted: stop what is still queued. */
  clear() {
    for (const s of this.sources) { try { s.stop(); } catch { /* ended */ } }
    this.sources.clear();
    this.next = 0;
  }

  speaking() {
    return this.ctx.currentTime < this.next;
  }

  /** 0..1 loudness now (for the character in milestone 5). */
  level() {
    this.analyser.getByteTimeDomainData(this.buf);
    let sum = 0;
    for (const v of this.buf) sum += ((v - 128) / 128) ** 2;
    return Math.sqrt(sum / this.buf.length);
  }

  close() {
    this.clear();
    this.ctx.close().catch(() => {});
  }
}
