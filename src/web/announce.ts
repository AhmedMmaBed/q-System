import type { Call } from '../shared/types.ts';
import clips from './voice/ar.json';
import recording from './voice/ar.mp3';
import { sentence } from './voice/words.ts';

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let audio: AudioContext | undefined;
let voice: Promise<AudioBuffer | undefined> | undefined;

/** Browsers allow sound only after a click or a launch flag; resolves to whether it is on. */
export async function enableSound() {
  audio ??= new AudioContext();
  void loadVoice(audio);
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
/** One file holds every clip. A failed download is tried again at the next call. */
function loadVoice(ctx: AudioContext) {
  voice ??= fetch(recording).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject())).then((d) => ctx.decodeAudioData(d))
    .catch(() => { voice = undefined; return undefined; });
  return voice;
}
/** Joins the recorded clips into a sentence, so it sounds the same on every device. */
async function speak(ctx: AudioContext, c: Call) {
  const buffer = await Promise.race([loadVoice(ctx), wait(3000)]);
  if (!buffer) return wait(1500);
  let at = ctx.currentTime + 0.05;
  for (const half of sentence(c)) {
    for (const name of half) {
      const [offset, length] = (clips as unknown as Record<string, [number, number]>)[name]!;
      const s = ctx.createBufferSource();
      s.buffer = buffer;
      s.connect(ctx.destination);
      s.start(at, offset, length);
      at += length;
    }
    at += 0.35;
  }
  await wait((at - ctx.currentTime) * 1000);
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
      if (audio?.state === 'running') { chime(audio); await wait(1000); await speak(audio, next); await wait(400); } else await wait(3000);
    }
    playing = false;
  };
}
