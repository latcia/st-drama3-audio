/** Encode 16-bit little-endian PCM chunks into a standard 44-byte RIFF/WAVE Blob. */
export function encodePcm16Wav(chunks, sampleRate = 44100, numChannels = 1) {
    const frameBytes = numChannels * 2;
    let rawBytes = 0;
    for (const chunk of chunks) rawBytes += chunk.byteLength;
    const dataBytes = rawBytes - (rawBytes % frameBytes);
    if (dataBytes <= 0) return null;

    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const writeAscii = (offset, text) => {
        for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };

    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * frameBytes, true);
    view.setUint16(32, frameBytes, true);
    view.setUint16(34, 16, true);
    writeAscii(36, 'data');
    view.setUint32(40, dataBytes, true);

    let offset = 44;
    let remaining = dataBytes;
    for (const chunk of chunks) {
        if (remaining <= 0) break;
        const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
        bytes.set(slice, offset);
        offset += slice.byteLength;
        remaining -= slice.byteLength;
    }
    return new Blob([buffer], { type: 'audio/wav' });
}

/** A single playback owner for point reads, queues and live PCM. */
export class CastPlayer {
    job = null;

    constructor(onState) {
        this.onState = onState;
    }

    stop() {
        const job = this.job;
        if (!job) return;
        this.job = null;
        clearInterval(job.cueTimer);
        job.controller.abort();
        for (const source of job.sources) { try { source.stop(); } catch {} }
        job.context.close().catch(() => {});
        this.onState('stopped', '已停止');
    }

    async togglePause() {
        const job = this.job;
        if (!job || job.phase === 'waiting' || job.changingPause) return;
        job.changingPause = true;
        try {
            if (job.phase === 'paused') {
                await job.context.resume();
                job.update(job.sources.size ? 'playing' : 'waiting');
            } else {
                await job.context.suspend();
                job.update('paused');
            }
        } catch {} finally { job.changingPause = false; }
    }

    async play(load, mode, { detail = '', waiting = '正在生成…', trigger = null } = {}) {
        this.stop();
        let context;
        try { context = new AudioContext(); }
        catch (error) { this.onState('error', error.message || '无法启动音频'); return; }
        const job = { context, controller: new AbortController(), sources: new Set(), next: 0,
            last: Promise.resolve(), phase: 'waiting', trigger, cues: [], cueTimer: null };
        this.job = job;
        const signal = job.controller.signal;
        // Start cues follow the audio clock, so a paused context also pauses them.
        const runCues = () => {
            if (signal.aborted || !job.cues.length) return;
            const now = context.currentTime;
            const due = job.cues.filter(cue => now >= cue.at);
            if (!due.length) return;
            job.cues = job.cues.filter(cue => now < cue.at);
            for (const cue of due) { try { cue.run(); } catch { /* A cue never breaks playback. */ } }
        };
        job.update = (phase, text) => {
            if (this.job !== job || signal.aborted) return;
            const message = text ?? { waiting, playing: '播放中', paused: '已暂停' }[phase];
            if (job.phase === phase && job.message === message && job.detail === detail) return;
            job.phase = phase;
            job.message = message;
            job.detail = detail;
            this.onState(phase, message, detail, trigger);
        };
        job.update('waiting');
        const enqueue = (buffer, onComplete, onStart) => {
            if (signal.aborted) return;
            const source = context.createBufferSource();
            source.buffer = buffer;
            source.connect(context.destination);
            const start = Math.max(job.next, context.currentTime + (job.next ? .035 : .1));
            job.next = start + buffer.duration;
            if (onStart) {
                job.cues.push({ at: start, run: onStart });
                job.cueTimer ??= setInterval(runCues, 60);
            }
            job.sources.add(source);
            const donePromise = new Promise(resolve => {
                const abort = () => resolve();
                source.onended = () => {
                    signal.removeEventListener('abort', abort);
                    job.sources.delete(source);
                    if (!signal.aborted) {
                        onComplete?.();
                        if (!job.sources.size && !job.loaded && job.phase !== 'paused') job.update('waiting');
                    }
                    resolve();
                };
                signal.addEventListener('abort', abort, { once: true });
            });
            job.last = donePromise;
            source.start(start);
            if (job.phase !== 'paused') job.update('playing');
            return donePromise;
        };
        try {
            await context.resume();
            for await (const item of load(signal, label => {
                detail = label;
                job.update(job.phase);
            })) {
                if (signal.aborted) break;
                const response = item.response ?? item;
                const useStream = typeof item.stream === 'boolean' ? item.stream : mode === 'stream';
                let firstChunk = true;
                const itemEnqueue = (buffer, onComplete) => {
                    const onStart = firstChunk ? item.onStart : undefined;
                    firstChunk = false;
                    return enqueue(buffer, onComplete, onStart);
                };
                if (useStream) {
                    const lastSegmentPromise = await this.stream(response, context, itemEnqueue, signal, {
                        onStreamComplete: item.onStreamComplete,
                    });
                    if (!signal.aborted) {
                        if (item.complete) {
                            (lastSegmentPromise ?? job.last).then(() => {
                                if (!signal.aborted) item.complete?.();
                            });
                        }
                        item.onReceived?.();
                    }
                } else {
                    const data = await response.arrayBuffer();
                    if (signal.aborted) break;
                    item.onReceived?.();
                    enqueue(await context.decodeAudioData(data), item.complete, item.onStart);
                }
                if (job.next > context.currentTime + 10) await job.last;
            }
            job.loaded = true;
            await job.last;
            job.update('complete', '播放完成');
        } catch (error) {
            job.update('error', error.message || '播放失败');
        } finally {
            clearInterval(job.cueTimer);
            if (this.job === job) {
                this.job = null;
                job.controller.abort();
                await context.close().catch(() => {});
            }
        }
    }

    async stream(response, context, enqueue, signal, { onStreamComplete = null } = {}) {
        if (!response.body || !response.headers.get('Content-Type')?.includes('text/event-stream')) {
            throw new Error('服务没有返回实时音频流，可切换分段模式。');
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        let frames = [];
        let pcmChunks = [];
        let count = 0;
        let done = false;
        let sawDoneEvent = false;
        let flushedAny = false;
        let lastEnqueued = null;
        const flush = () => {
            if (!count) return;
            const audio = context.createBuffer(1, count, 44100);
            const channel = audio.getChannelData(0);
            let offset = 0;
            for (const frame of frames) { channel.set(frame, offset); offset += frame.length; }
            frames = [];
            count = 0;
            flushedAny = true;
            lastEnqueued = enqueue(audio);
        };
        const handle = line => {
            if (!line.startsWith('data:')) return;
            const value = line.slice(5).trim();
            if (value === '[DONE]') { done = true; return; }
            const item = JSON.parse(value);
            if (item.type === 'error') throw new Error(item.error?.message ?? '流式合成失败');
            if (item.type === 'speech.audio.done') { sawDoneEvent = true; return; }
            if (item.type !== 'speech.audio.delta' || !item.audio) return;
            const bytes = atob(item.audio);
            const rawLen = bytes.length & ~1;
            if (!rawLen) return;
            const rawBytes = new Uint8Array(rawLen);
            const frame = new Float32Array(rawLen >>> 1);
            for (let i = 0; i < frame.length; i++) {
                const lo = bytes.charCodeAt(i * 2);
                const hi = bytes.charCodeAt(i * 2 + 1);
                rawBytes[i * 2] = lo;
                rawBytes[i * 2 + 1] = hi;
                const raw = lo | (hi << 8);
                frame[i] = (raw >= 32768 ? raw - 65536 : raw) / 32768;
            }
            if (onStreamComplete) pcmChunks.push(rawBytes);
            count += frame.length;
            frames.push(frame);
            // Flush the first 4-frame chunk (~186ms) immediately to minimize TTFT;
            // batch subsequent chunks at 250ms for smooth WebAudio scheduling.
            if (count >= (flushedAny ? 11025 : 8192)) flush();
        };
        try {
            while (!done && !signal.aborted) {
                const chunk = await reader.read();
                if (chunk.done) break;
                pending += decoder.decode(chunk.value, { stream: true });
                let lineEnd;
                while ((lineEnd = pending.indexOf('\n')) >= 0) {
                    handle(pending.slice(0, lineEnd));
                    pending = pending.slice(lineEnd + 1);
                }
            }
            if (pending && !signal.aborted) handle(pending);
            if (!signal.aborted) flush();
            const completed = done || sawDoneEvent;
            if (!completed && !signal.aborted) throw new Error('音频流中途断开，请改用分段续播。');
            if (completed && !signal.aborted && onStreamComplete && pcmChunks.length) {
                const wavBlob = encodePcm16Wav(pcmChunks, 44100, 1);
                if (wavBlob) {
                    try { await onStreamComplete(wavBlob); } catch {}
                }
            }
            return lastEnqueued;
        } finally {
            pcmChunks = [];
            await reader.cancel().catch(() => {});
            reader.releaseLock();
        }
    }
}
