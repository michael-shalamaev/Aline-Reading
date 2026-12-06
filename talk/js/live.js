// live.js — the live conversation with the teacher (Gemini Live), straight from the browser with
// the short-lived token from our server (spec 10.2). The whole setup is locked in the token; the
// page sends only the model name. Messages: our audio and notes out; the teacher's audio,
// both transcriptions and tool calls in.

export class LiveSession {
  /** live: { url, token, setup } from the server. handlers: see the on* names below. */
  constructor(live, handlers = {}) {
    this.live = live;
    this.h = handlers;
    this.ws = null;
    this.ready = false;
    this.resumeHandle = '';
    this.closedByUs = false;
  }

  connect(token = this.live.token) {
    return new Promise((resolve, reject) => {
      this.ready = false;
      this.closedByUs = false;
      const ws = new WebSocket(`${this.live.url}?access_token=${encodeURIComponent(token)}`);
      this.ws = ws;
      let settled = false;
      const done = (err) => { if (settled) return; settled = true; err ? reject(err) : resolve(); };
      const timer = setTimeout(() => done(new Error('setup timeout')), 15000);
      ws.onopen = () => {
        const setup = { ...this.live.setup };
        if (this.resumeHandle) setup.sessionResumption = { handle: this.resumeHandle };
        ws.send(JSON.stringify({ setup }));
      };
      ws.onmessage = async (e) => {
        const text = typeof e.data === 'string' ? e.data : await (e.data instanceof Blob ? e.data.text() : new Response(e.data).text());
        let msg;
        try { msg = JSON.parse(text); } catch { return; }
        if (msg.setupComplete) { this.ready = true; clearTimeout(timer); done(); return; }
        this.handle(msg);
      };
      ws.onerror = () => { clearTimeout(timer); done(new Error('connection error')); };
      ws.onclose = (e) => {
        clearTimeout(timer);
        this.ready = false;
        done(new Error(`closed ${e.code} ${e.reason || ''}`.trim()));
        if (!this.closedByUs && this.h.onLost) this.h.onLost(e.code, e.reason);
      };
    });
  }

  handle(msg) {
    const sc = msg.serverContent;
    if (sc) {
      for (const p of (sc.modelTurn && sc.modelTurn.parts) || []) {
        if (p.inlineData && p.inlineData.data && this.h.onAudio) this.h.onAudio(p.inlineData.data, p.inlineData.mimeType || '');
      }
      if (sc.inputTranscription && sc.inputTranscription.text && this.h.onUserText) this.h.onUserText(sc.inputTranscription.text);
      if (sc.outputTranscription && sc.outputTranscription.text && this.h.onTeacherText) this.h.onTeacherText(sc.outputTranscription.text);
      if (sc.interrupted && this.h.onInterrupted) this.h.onInterrupted();
      if (sc.turnComplete && this.h.onTurnComplete) this.h.onTurnComplete();
    }
    if (msg.toolCall && this.h.onTool) {
      for (const fc of msg.toolCall.functionCalls || []) this.h.onTool(fc);
    }
    if (msg.sessionResumptionUpdate && msg.sessionResumptionUpdate.resumable && msg.sessionResumptionUpdate.newHandle) {
      this.resumeHandle = msg.sessionResumptionUpdate.newHandle;
    }
    if (msg.goAway && this.h.onGoAway) this.h.onGoAway(msg.goAway.timeLeft);
  }

  send(obj) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }

  sendAudio(b64) {
    if (this.ready) this.send({ realtimeInput: { audio: { data: b64, mimeType: 'audio/pcm;rate=16000' } } });
  }

  /** A note to the teacher, e.g. "[MIN_TIME_REACHED]" (spec ch. 8). */
  note(text) {
    this.send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true } });
  }

  /** A note added to the conversation without asking for an answer (turnComplete: false). */
  quietNote(text) {
    this.send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: false } });
  }

  toolResponse(fc, result) {
    this.send({ toolResponse: { functionResponses: [{ id: fc.id, name: fc.name, response: { result } }] } });
  }

  close() {
    this.closedByUs = true;
    if (this.ws) try { this.ws.close(1000, 'done'); } catch { /* closed */ }
    this.ready = false;
  }
}
