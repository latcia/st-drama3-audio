import assert from 'node:assert/strict';
import test from 'node:test';
import { CastPlayer } from '../player.js';

/** AudioContext stand-in that follows the wall clock and ends sources on time. */
class ClockAudioContext {
    origin = performance.now();
    destination = {};
    get currentTime() { return (performance.now() - this.origin) / 1000; }
    async resume() {}
    async suspend() {}
    async close() {}
    createBuffer(channels, length, sampleRate) {
        return { numberOfChannels: channels, length, sampleRate, duration: length / sampleRate, getChannelData: () => new Float32Array(length) };
    }
    async decodeAudioData(buffer) { return this.createBuffer(1, Math.round(44100 * 0.15), 44100); }
    createBufferSource() {
        const context = this;
        const source = {
            buffer: null,
            onended: null,
            connect() {},
            stop() {},
            start(when) {
                const wait = Math.max(0, (when - context.currentTime + source.buffer.duration) * 1000);
                setTimeout(() => source.onended?.(), wait);
            },
        };
        return source;
    }
}

test('onStart fires when each item actually begins playing, in order', async () => {
    const original = globalThis.AudioContext;
    globalThis.AudioContext = ClockAudioContext;
    const started = [];
    const player = new CastPlayer(() => {});
    const wav = () => new Response(new Uint8Array(64), { headers: { 'Content-Type': 'audio/wav' } });
    const begin = performance.now();
    await player.play(async function* () {
        for (const id of ['a', 'b', 'c']) {
            yield { response: wav(), stream: false, onStart: () => started.push([id, performance.now() - begin]) };
        }
    }, 'wav');
    globalThis.AudioContext = original;
    assert.deepEqual(started.map(([id]) => id), ['a', 'b', 'c']);
    // Items are scheduled back to back (~150 ms each), so cues must be spaced apart, not fired at enqueue time.
    assert(started[1][1] - started[0][1] > 90, JSON.stringify(started));
    assert(started[2][1] - started[1][1] > 90, JSON.stringify(started));
});

test('stopping playback drops pending start cues', async () => {
    const original = globalThis.AudioContext;
    globalThis.AudioContext = ClockAudioContext;
    const started = [];
    const player = new CastPlayer(() => {});
    const wav = () => new Response(new Uint8Array(64), { headers: { 'Content-Type': 'audio/wav' } });
    const playing = player.play(async function* () {
        for (const id of ['a', 'b', 'c']) yield { response: wav(), stream: false, onStart: () => started.push(id) };
    }, 'wav');
    // a starts at ~100 ms, b at ~250 ms: stop in between.
    await new Promise(resolve => setTimeout(resolve, 200));
    player.stop();
    await playing;
    await new Promise(resolve => setTimeout(resolve, 400));
    globalThis.AudioContext = original;
    assert.deepEqual(started, ['a']);
});
