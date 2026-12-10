/** Soft two-tone chime for sync / notification alerts (Web Audio, no asset). */

let sharedCtx: AudioContext | null = null;
let unlocked = false;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedCtx || sharedCtx.state === "closed") {
    sharedCtx = new AudioCtx();
  }
  return sharedCtx;
}

/** Call from a click/keydown once so Chrome allows later programmatic chimes. */
export function unlockNotificationAudio(): void {
  if (typeof window === "undefined" || unlocked) return;
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    void ctx.resume().then(() => {
      unlocked = true;
    });
    // Play a near-silent blip so the context is fully primed.
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    g.gain.value = 0.0001;
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.01);
    unlocked = true;
  } catch {
    // ignore
  }
}

export function playNotificationChime(): void {
  if (typeof window === "undefined") return;
  try {
    unlockNotificationAudio();
    const ctx = getAudioContext();
    if (!ctx) return;
    const start = () => {
      const now = ctx.currentTime;
      const tone = (freq: number, at: number, dur: number, gain = 0.12) => {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        g.gain.setValueAtTime(0.0001, at);
        g.gain.exponentialRampToValueAtTime(gain, at + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
        osc.connect(g);
        g.connect(ctx.destination);
        osc.start(at);
        osc.stop(at + dur + 0.02);
      };
      tone(784, now, 0.16, 0.11);
      tone(1046.5, now + 0.14, 0.28, 0.14);
    };
    if (ctx.state === "suspended") {
      void ctx.resume().then(start).catch(() => {});
    } else {
      start();
    }
  } catch {
    // Autoplay / AudioContext blocked — silent fallback.
  }
}
