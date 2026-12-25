import type { Call } from '../shared/types.ts';

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let audio: AudioContext | undefined;

/** Browsers allow sound only after a click or a launch flag; resolves to whether it is on. */
export async function enableSound() {
  audio ??= new AudioContext();
  await Promise.race([audio.resume(), wait(500)]);
  return audio.state === 'running';
}
function chime(ctx: AudioContext) {
  for (const [frequency, delay] of [[660, 0], [523, 0.35]] as const) {
    const o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime + delay;
    o.frequency.value = frequency;
    o.connect(g).connect(ctx.destination);
    g.gain.setValueAtTime(0.4, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.6);
    o.start(t);
    o.stop(t + 0.6);
  }
}
/** Speaks the number when the device has an Arabic voice. */
function speak(c: Call) {
  const voice = window.speechSynthesis?.getVoices().find((v) => v.lang.startsWith('ar'));
  if (!voice) return wait(1500);
  const u = new SpeechSynthesisUtterance(`الرقم ${c.code[0]} ${Number(c.code.slice(1))}، شباك ${c.counter}`);
  u.voice = voice;
  u.lang = voice.lang;
  u.rate = 0.9;
  speechSynthesis.speak(u);
  return Promise.race([new Promise<void>((r) => { u.onend = u.onerror = () => r(); }), wait(9000)]);
}
/** Shows and announces calls one at a time, in the order they were made. */
export function announcer(show: (c: Call) => void) {
  const queue: Call[] = [];
  let playing = false;
  return async (c: Call) => {
    queue.push(c);
    if (playing) return;
    playing = true;
    for (let next = queue.shift(); next; next = queue.shift()) {
      show(next);
      if (audio?.state === 'running') { chime(audio); await wait(1000); await speak(next); await wait(400); } else await wait(3000);
    }
    playing = false;
  };
}
