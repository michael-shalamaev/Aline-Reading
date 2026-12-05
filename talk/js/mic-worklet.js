// mic-worklet.js — runs in the browser's audio thread: turns the microphone into 16 kHz, 16-bit
// mono pieces of 40 ms (what the live conversation expects), with their loudness for the page.

class TalkMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000; // input samples per output sample
    this.pos = 0;
    this.out = new Int16Array(640);  // 40 ms at 16 kHz
    this.n = 0;
    this.sum = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (; this.pos < ch.length; this.pos += this.step) {
      const v = Math.max(-1, Math.min(1, ch[Math.floor(this.pos)]));
      this.out[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      this.sum += v * v;
      if (this.n === this.out.length) {
        const rms = Math.sqrt(this.sum / this.n);
        this.port.postMessage({ pcm: this.out.buffer, rms }, [this.out.buffer]);
        this.out = new Int16Array(640);
        this.n = 0;
        this.sum = 0;
      }
    }
    this.pos -= ch.length;
    return true;
  }
}

registerProcessor('talk-mic', TalkMic);
