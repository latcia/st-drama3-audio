import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { AudioCacheStore } from '../cache.js';
import { removeUnspoken } from '../lib.js';
import { parseCast, resolveCastVoice, toPlainText, voiceGroups } from '../parser.js';
import { CastPlayer, encodePcm16Wav } from '../player.js';
import { messageText, nativeText } from '../readable.js';
import { SubmissionQueue } from '../submission.js';

const source = await readFile(new URL('../provider.js', import.meta.url), 'utf8');
const isolated = source
    .replace('../../tts/index.js', 'data:text/javascript,export const initVoiceMap=()=>{},saveTtsProviderSettings=()=>{}')
    .replace('./readable.js', 'data:text/javascript,export const nativeText=text=>text')
    .replace(/from '\.\/([^']+)'/g, (_, file) => "from '" + new URL('../' + file, import.meta.url).href + "'");
const { Drama3TtsProvider } = await import('data:text/javascript;base64,' + Buffer.from(isolated).toString('base64'));

const surfaceSource = await readFile(new URL('../surface.js', import.meta.url), 'utf8');
const isolatedSurface = surfaceSource
    .replace('./panel.js', 'data:text/javascript,export const activeMessageIndex=()=>null,activeProvider=()=>null,mountPanel=()=>{},playMessage=()=>{},playPoint=()=>{}')
    .replace('./readable.js', 'data:text/javascript,export const messageText=()=>"",visibleNode=()=>true,displayed=()=>true,bindMessageContent=()=>()=>{},visibleText=()=>""');
const { matchDisplayNodes } = await import('data:text/javascript;base64,' + Buffer.from(isolatedSurface).toString('base64'));

const catalog = [{ id: 'jok', aliases: ['乔克', 'xxx', 'YYY'] }, { id: 'cantarella', aliases: ['坎特蕾拉'] }];

test('all capture combinations gate dialogue in every playback scope, never falling through labels', () => {
    const keys = ['cn', 'en', 'jp', 'jpDouble'];
    const values = ['中文台词', 'English dialogue', '日本語の台詞', '別の日本語'];
    const input = '甲：“中文台词”\n乙："English dialogue"\n丙：「日本語の台詞」\n丁：『別の日本語』';
    for (let mask = 0; mask < 16; mask++) {
        const capture = Object.fromEntries(keys.map((key, index) => [key, !!(mask & (1 << index))]));
        const expected = values.filter((_, index) => capture[keys[index]]);
        for (const mode of ['quotes', 'all', 'labels']) {
            const segments = parseCast(input, { mode, capture });
            assert.deepEqual(segments.map(part => part.text), expected, `${mode}, mask ${mask}`);
            assert(segments.every(part => part.clickable));
        }
    }
});

test('bilingual translations are excluded in all scopes, including split labels and quoted translation bodies', () => {
    const input = '坎特蕾拉：「波の音……♡\n聞こえる？」\n译文：能听见海浪吗？\n乔克：『はい。』\n译文：\n「这是译文内部的引号，不配音。」\n旁白：海浪涌来。';
    const capture = { jp: true, jpDouble: true, cn: false, en: false };
    for (const mode of ['quotes', 'all', 'labels']) {
        const parts = parseCast(input, { mode, capture });
        assert.deepEqual(parts.filter(part => part.clickable).map(part => part.text), ['波の音……♡ 聞こえる？', 'はい。']);
        assert(!parts.some(part => part.text.includes('译文') || part.text.includes('能听见海浪吗')));
        assert.equal(parts.some(part => part.text === '海浪涌来。'), mode === 'all');
    }
    assert(parseCast('乔克：无引号标签文本', { mode: 'all', capture }).every(part => !part.clickable));
    assert(parseCast('乔克：前缀「はい。」后缀', { mode: 'all', capture }).filter(part => part.clickable).every(part => part.text === 'はい。'));
});

test('Japanese quoted dialogue survives internal paragraph breaks without reading the translation', () => {
    const settings = { mode: 'quotes', capture: { jp: true } };
    const text = '坎特蕾拉：「波の音……♡\nねぇ、聞こえる？\n海からの声よ……♡」\n译文：你听见从海上传来的声音了吗？';
    const parts = parseCast(text, settings);
    assert.equal(parts.length, 1);
    assert.equal(parts[0].speaker, '坎特蕾拉');
    assert.equal(parts[0].text, '波の音……♡ ねぇ、聞こえる？ 海からの声よ……♡');
    assert.equal(parseCast(text, { mode: 'quotes', capture: { cn: true } }).length, 0);
    const broken = '坎特蕾拉：「まだ終わらない\n译文：这句没有结束。\n乔克：「はい。」';
    assert.deepEqual(parseCast(broken, settings).map(p => p.text), ['はい。']);
});

test('line directions stay with their dialogue instead of becoming narration or being dropped', () => {
    const input = [
        '乔克: [压低声音，带着笑意]「你听见了吗？」',
        '坎特蕾拉：「[sighs] 是海。」',
        '乔克: 他顿了顿，[苦笑]「别动<emphasis>那里</emphasis>。」',
    ].join('\n');
    const settings = { capture: { cn: true, en: true, jp: true, jpDouble: true } };
    for (const mode of ['all', 'quotes', 'labels']) {
        const parts = parseCast(input, { ...settings, mode });
        const lines = parts.filter(part => part.clickable);
        assert.deepEqual(lines.map(part => part.text),
            ['你听见了吗？', '[sighs] 是海。', '别动<emphasis>那里</emphasis>。'], mode);
        assert.deepEqual(lines.map(part => part.directive ?? ''),
            ['[压低声音，带着笑意]', '', '[苦笑]'], mode);
        assert(!parts.some(part => part.narration && part.text.includes('[压低声音')), mode);
    }
    const all = parseCast(input, { ...settings, mode: 'all' });
    assert(all.some(part => part.narration && part.text === '他顿了顿，'));
    assert(!parseCast(input, { ...settings, mode: 'quotes' }).some(part => part.narration));
});

test('a direction is sent in the same request as its line and is not applied twice', () => {
    globalThis.SillyTavern = { getContext: () => ({ chatId: 'test' }) };
    const provider = new Drama3TtsProvider();
    provider.settings = { cues: true, bindings: {}, defaultVoice: 'jok' };
    provider.catalog = catalog;
    const parsed = parseCast('乔克：[低声]「你听见了吗？」', { mode: 'quotes', capture: { jp: true } });
    const [turn] = provider.turns(parsed);
    assert.equal(turn.voice, 'jok');
    assert.equal(turn.text, '[低声] 你听见了吗？');
    assert.equal(turn.directive, '');
    assert.equal(provider.turns([turn])[0].text, '[低声] 你听见了吗？');
    provider.settings.cues = false;
    const [off] = provider.turns(parseCast('乔克：[whispering]「你听见了吗？」', { mode: 'quotes', capture: { jp: true } }));
    assert.equal(off.text, '你听见了吗？');
    delete globalThis.SillyTavern;
});

test('credentials persist by normalized endpoint, stay out of host settings, and can be cleared', () => {
    const saved = new Map();
    globalThis.localStorage = {
        setItem: (key, value) => saved.set(key, value),
        getItem: key => saved.get(key) ?? null,
        removeItem: key => saved.delete(key),
    };
    const provider = new Drama3TtsProvider();
    provider.settings = { endpoint: 'https://tts.example.test/tts' };
    provider.configure('https://TTS.example.test/tts/', ' synthesis-example ', ' admin-example ');
    assert.deepEqual(provider.credentials(), { key: 'synthesis-example', admin: 'admin-example' });
    const reloaded = new Drama3TtsProvider();
    reloaded.settings = { endpoint: provider.settings.endpoint };
    assert.deepEqual(reloaded.credentials(), provider.credentials());
    assert.deepEqual(reloaded.credentials('https://different.example/tts'), { key: '', admin: '' });
    assert.deepEqual(reloaded.credentials('https://tts.example.test/other'), { key: '', admin: '' });
    assert(!JSON.stringify(provider.settings).includes('synthesis-example'));
    saved.clear(); // Removal from another page must not fall back to an old in-memory key.
    assert.deepEqual(provider.credentials(), { key: '', admin: '' });
    provider.configure(provider.settings.endpoint, 'synthesis-example', 'admin-example');
    provider.clearCredentials();
    assert.equal(saved.size, 0);
    assert.deepEqual(reloaded.credentials(), { key: '', admin: '' });
    delete globalThis.localStorage;
});

test('storage failures are reported instead of claiming keys were saved', () => {
    globalThis.localStorage = { setItem() { throw new Error('blocked'); } };
    const provider = new Drama3TtsProvider();
    provider.settings = { endpoint: 'https://tts.example.test/tts' };
    assert.throws(() => provider.configure(provider.settings.endpoint, 'example', ''), /本地存储/);
    delete globalThis.localStorage;
});

test('quote controls and exact speaker matching with default and manual precedence', () => {
    const input = '旁白：潮声响了。\n**坎特蕾拉**：[sighs] 是海。\nxxx：「我听见了。」\nzzz：“谁？”\nxxx2："真的吗？"';
    const parts = parseCast(input);
    assert.deepEqual(parts.map(p => resolveCastVoice(p, { defaultVoice: 'jok' }, catalog).voice),
        ['jok', 'cantarella', 'jok', 'jok', 'jok']);
    assert.equal(resolveCastVoice(parts[4], { defaultVoice: 'cantarella' }, catalog).reason, '默认音色');
    assert.equal(resolveCastVoice(parts[2], { bindings: { XXX: 'cantarella' } }, catalog).voice, 'cantarella');
    assert.equal(resolveCastVoice(parts[2], { bindings: { xxx: '__muted__' } }, catalog).voice, null);
    assert.deepEqual(parseCast(input, { mode: 'quotes', capture: { en: true } }).map(p => p.text), ['真的吗？']);
});

test('native TTS preparation retains per-line dialogue through the host flattening step', async () => {
    globalThis.SillyTavern = { getContext: () => ({ chatId: 'test' }) };
    const provider = new Drama3TtsProvider();
    provider.settings = { endpoint: 'https://tts.example.test', cues: true, bindings: { test: { '路人': '__muted__' } }, defaultVoice: 'jok' };
    provider.catalog = catalog;
    const text = await provider.processText('潮声响了。\n**坎特蕾拉**：「[sighs] 是海。」\n路人：这句不播。\n乔克: 我也听见了。');
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push([url, JSON.parse(init.body)]);
        return new Response('test', { headers: { 'Content-Type': 'audio/wav' } });
    };
    await provider.generateTts(text.replace(/\s+/g, ' '), 'jok');
    assert.deepEqual(calls, [['https://tts.example.test/v1/cast/speech', { stream: false, turns: [
        { voice: 'jok', text: '潮声响了。' },
        { voice: 'cantarella', text: '[sighs] 是海。' },
        { voice: 'jok', text: '我也听见了。' },
    ] }]]);
});

test('SFX tags from the raw message ride with their line only when enabled, never in streams', async () => {
    const raw = '旁白：节奏越来越快。\n坎特蕾拉：<sfx id="slap_fast"/>「[moaning] 啊……」';
    const shown = '旁白：节奏越来越快。\n坎特蕾拉：「[moaning] 啊……」';
    globalThis.SillyTavern = { getContext: () => ({ chatId: 'test', chat: [{ mes: raw, extra: { display_text: shown } }] }) };
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push(JSON.parse(init.body));
        return new Response('test', { headers: { 'Content-Type': 'audio/wav' } });
    };
    const provider = new Drama3TtsProvider();
    provider.settings = { endpoint: 'https://tts.example.test', cues: true, bindings: {}, defaultVoice: 'cantarella',
        mode: 'quotes', sfx: { enabled: false, gainDb: -3, fallback: false } };
    provider.catalog = catalog;
    await provider.generateTts(await provider.processText(shown), 'cantarella');
    assert.deepEqual(calls.pop(), { stream: false, turns: [{ voice: 'cantarella', text: '[moaning] 啊……' }] });
    provider.settings.sfx.enabled = true;
    await provider.generateTts(await provider.processText(shown), 'cantarella');
    assert.deepEqual(calls.pop(), { stream: false, sfx_gain_db: -3, sfx_mode: 'fixed',
        turns: [{ voice: 'cantarella', text: '[moaning] 啊……', sfx: [{ id: 'slap_fast', at: 0 }] }] });
    provider.catalog = catalog.map(item => ({ ...item, revision: 'r1' }));
    provider.settings.sfx.mode = 'random';
    const random = provider.turns(provider.parse(shown, raw));
    await provider.speech(random);
    await provider.speech(random);
    assert.equal(calls.length, 2, 'random mixes are not served from the audio cache');
    assert.equal(calls.pop().sfx_mode, 'random');
    calls.length = 0;
    const turns = provider.turns(provider.parse(shown, raw));
    await provider.speech(turns, { stream: true });
    assert.deepEqual(calls.pop(), { stream: true, turns: [{ voice: 'cantarella', text: '[moaning] 啊……' }] });
    delete globalThis.SillyTavern;
    delete globalThis.fetch;
});

test('MVU system blocks and unclosed tags are stripped before parsing cast dialogue', () => {
    const raw = [
        '<THINK>internal chain</THINK>',
        '<UpdateVariable>hp = 90</UpdateVariable>',
        '<update>{"mood": "happy"}</update>',
        '<options>1. Leave\n2. Stay</options>',
        '<selection>Stay</selection>',
        '<status_current_variable>gold=10</status_current_variable>',
        '<Infobox>Location: Dock</Infobox>',
        '<status>OK</status>',
        '<stats>STR 10</stats>',
        '坎特蕾拉: 「[whispering] 别动<emphasis>这里</emphasis>。」[sighs]',
        '译文：不要动这里。',
        '<Update>unclosed truncated block at end',
    ].join('\n');
    const cleaned = removeUnspoken(raw);
    assert(!/internal chain|hp = 90|mood|Leave|Stay|gold=10|Dock|STR 10|不要动|truncated/i.test(cleaned));
    const parts = parseCast(raw, { mode: 'all', capture: { jp: true } });
    assert.equal(parts.length, 1);
    assert.equal(parts[0].speaker, '坎特蕾拉');
    assert.equal(parts[0].text, '[whispering] 别动<emphasis>这里</emphasis>。');
    assert.equal(parts[0].plainText, '别动这里。');
    assert.equal(parts[0].trailingDirective, '[sighs]');
    assert.equal(toPlainText('<sfx id="slap_fast"/>[soft] <whisper>靠近一点</whisper>'), '靠近一点');
});

test('trailing bracket cues after quotes are sent with their line and never doubled', () => {
    globalThis.SillyTavern = { getContext: () => ({ chatId: 'test', name2: '坎特蕾拉' }) };
    const provider = new Drama3TtsProvider();
    provider.settings = { cues: true, bindings: {}, defaultVoice: 'jok' };
    provider.catalog = catalog;
    const parsed = parseCast('「[soft] 过来一点。」[sighs]', { mode: 'all', capture: { jp: true } });
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].trailingDirective, '[sighs]');
    const [turn] = provider.turns(parsed);
    assert.equal(turn.voice, 'cantarella', 'unlabeled quote matches SillyTavern context name2');
    assert.equal(turn.text, '[soft] 过来一点。 [sighs]');
    assert.equal(provider.turns([turn])[0].text, '[soft] 过来一点。 [sighs]');
    delete globalThis.SillyTavern;
});

test('readable messageText reads raw message.mes and nativeText accepts free /speak text', () => {
    const raw = '坎特蕾拉: 「[whispering] 过来一点。」';
    const shown = '坎特蕾拉: 「过来一点。」';
    globalThis.SillyTavern = { getContext: () => ({ chat: [{ mes: raw, extra: { display_text: shown } }] }) };
    assert.equal(messageText(0), raw);
    assert.equal(nativeText(shown), raw);
    assert.equal(nativeText(raw), raw);
    assert.equal(nativeText('自由测试台词'), '自由测试台词');
    delete globalThis.SillyTavern;
});

test('surface projection falls back to plainText when display regex hides tags while preserving full part', () => {
    const raw = '坎特蕾拉: 「[whispering] 别动<emphasis>那里</emphasis>。」\n乔克: 「好。」';
    const ranges = parseCast(raw, { mode: 'quotes', capture: { jp: true } }).filter(p => p.clickable);
    const hiddenNodes = [{ data: '坎特蕾拉: 「别动那里。」' }, { data: '乔克: 「好。」' }];
    const matched = matchDisplayNodes(hiddenNodes, ranges);
    assert.equal(matched.get(hiddenNodes[0]).length, 1);
    assert.equal(matched.get(hiddenNodes[0])[0].needle, '别动那里。');
    assert.equal(matched.get(hiddenNodes[0])[0].part.text, '[whispering] 别动<emphasis>那里</emphasis>。');
    assert.equal(matched.get(hiddenNodes[1])[0].needle, '好。');

    // Ambiguous duplicate occurrence in prose must refuse attachment.
    const ambiguousNodes = [{ data: '别动那里。 坎特蕾拉: 「别动那里。」' }];
    const skipped = matchDisplayNodes(ambiguousNodes, [ranges[0]]);
    assert.equal(skipped.size, 0);
});

test('sampling parameters pass through, reroll bypasses and overwrites cache, and cache keys isolate params', async () => {
    globalThis.SillyTavern = { getContext: () => ({ chatId: 'test' }) };
    const provider = new Drama3TtsProvider();
    provider.settings = {
        endpoint: 'https://tts.example.test',
        cues: true,
        bindings: {},
        defaultVoice: 'jok',
        temperature: 0.82,
        topP: 0.88,
        topK: 4097,
    };
    provider.catalog = [{ id: 'jok', revision: 'rev1', aliases: ['乔克'] }];
    let counter = 0;
    const requests = [];
    globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        requests.push(body);
        return new Response(`audio-${++counter}`, { headers: { 'Content-Type': 'audio/wav' } });
    };

    const turns = [{ voice: 'jok', text: '测试台词' }];
    const first = await (await provider.speech(turns)).text();
    assert.equal(first, 'audio-1');
    assert.equal(requests[0].temperature, 0.82);
    assert.equal(requests[0].top_p, 0.88);
    assert.equal(requests[0].top_k, 4097);
    assert.equal(requests[0].seed, undefined);

    // Cache hit without network call
    const second = await (await provider.speech(turns)).text();
    assert.equal(second, 'audio-1');
    assert.equal(requests.length, 1);

    // Reroll sends a random seed, bypasses cache, and overwrites the default slot
    const rerolled = await (await provider.speech(turns, { reroll: true })).text();
    assert.equal(rerolled, 'audio-2');
    assert.equal(requests.length, 2);
    assert(Number.isInteger(requests[1].seed) && requests[1].seed > 0);
    const afterReroll = await (await provider.speech(turns)).text();
    assert.equal(afterReroll, 'audio-2');
    assert.equal(requests.length, 2);

    // Changing temperature isolates cache slot
    provider.settings.temperature = 0.88;
    const warmer = await (await provider.speech(turns)).text();
    assert.equal(warmer, 'audio-3');
    assert.equal(requests.length, 3);

    await provider.clearAudioCache();
    const afterClear = await (await provider.speech(turns)).text();
    assert.equal(afterClear, 'audio-4');
    delete globalThis.SillyTavern;
    delete globalThis.fetch;
});

test('AudioCacheStore enforces memory LRU and IndexedDB persistent eviction', async () => {
    const records = new Map();
    const fakeIdb = {
        open() {
            const req = {};
            queueMicrotask(() => {
                const db = {
                    objectStoreNames: { contains: () => true },
                    transaction() {
                        const store = {
                            get(key) {
                                const r = {};
                                queueMicrotask(() => { r.result = records.get(key); r.onsuccess?.(); });
                                return r;
                            },
                            put(val) {
                                const r = {};
                                queueMicrotask(() => { records.set(val.key, val); r.result = val.key; r.onsuccess?.(); });
                                return r;
                            },
                            count() {
                                const r = {};
                                queueMicrotask(() => { r.result = records.size; r.onsuccess?.(); });
                                return r;
                            },
                            clear() {
                                const r = {};
                                queueMicrotask(() => { records.clear(); r.onsuccess?.(); });
                                return r;
                            },
                            index() {
                                return {
                                    openCursor() {
                                        const r = {};
                                        const sorted = [...records.values()].sort((a, b) => a.touchedAt - b.touchedAt);
                                        let i = 0;
                                        const emit = () => queueMicrotask(() => {
                                            if (i >= sorted.length) { r.result = null; r.onsuccess?.(); return; }
                                            const item = sorted[i++];
                                            r.result = {
                                                delete: () => records.delete(item.key),
                                                continue: emit,
                                            };
                                            r.onsuccess?.();
                                        });
                                        emit();
                                        return r;
                                    },
                                };
                            },
                        };
                        return { objectStore: () => store };
                    },
                };
                req.result = db;
                req.onsuccess?.();
            });
            return req;
        },
    };

    const cache = new AudioCacheStore({ memoryLimit: 2, persistentLimit: 3, indexedDB: fakeIdb });
    const wav = tag => new Blob([tag], { type: 'audio/wav' });
    await cache.set('k1', wav('1'));
    await new Promise(r => setTimeout(r, 2));
    await cache.set('k2', wav('2'));
    await new Promise(r => setTimeout(r, 2));
    await cache.set('k3', wav('3'));
    assert.equal(cache.memory.size, 2);
    assert.equal(cache.memory.has('k1'), false);
    // k1 is evicted from memory but still in persistent IDB
    assert.equal(await (await cache.get('k1')).text(), '1');
    await new Promise(r => setTimeout(r, 2));
    await cache.set('k4', wav('4'));
    assert.equal(records.size, 3);
    await cache.clear();
    assert.equal(cache.memory.size, 0);
    assert.equal(records.size, 0);
});

test('SubmissionQueue.invalidateMessage removes only the target floor history and dedupe record', () => {
    const removed = [];
    const queue = new SubmissionQueue(null, () => {}, () => {}, () => true);
    const msg0 = { mes: '楼0' };
    const msg1 = { mes: '楼1' };
    const makeJob = (index, message) => ({
        index,
        message,
        record: { text: message.mes, finished: true },
        clips: [],
        result: { remove: () => removed.push(index) },
    });
    const job0 = makeJob(0, msg0);
    const job1 = makeJob(1, msg1);
    queue.history.push(job0, job1);
    queue.seen.set(msg0, job0.record);
    queue.seen.set(msg1, job1.record);

    queue.invalidateMessage(0, msg0);
    assert.deepEqual(removed, [0]);
    assert.equal(queue.history.length, 1);
    assert.equal(queue.history[0].index, 1);
    assert.equal(queue.seen.has(msg0), false);
    assert.equal(queue.seen.has(msg1), true);
});

function makeSseResponse(pcmBuffers, { includeDone = true, includeDoneEvent = true } = {}) {
    const encoder = new TextEncoder();
    const events = pcmBuffers.map(buf => `data: ${JSON.stringify({ type: 'speech.audio.delta', audio: Buffer.from(buf).toString('base64') })}\n\n`);
    if (includeDoneEvent) events.push(`data: ${JSON.stringify({ type: 'speech.audio.done' })}\n\n`);
    if (includeDone) events.push('data: [DONE]\n\n');
    const stream = new ReadableStream({
        start(controller) {
            for (const ev of events) controller.enqueue(encoder.encode(ev));
            controller.close();
        },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

function makeFakeAudioContext() {
    return class FakeAudioContext {
        currentTime = 0;
        destination = {};
        async resume() {}
        async suspend() {}
        async close() {}
        createBuffer(channels, length, sampleRate) {
            const data = new Float32Array(length);
            return {
                numberOfChannels: channels,
                length,
                sampleRate,
                duration: length / sampleRate,
                getChannelData: () => data,
            };
        }
        async decodeAudioData(arrayBuffer) {
            const byteLen = Math.max(2, arrayBuffer.byteLength - 44);
            return this.createBuffer(1, byteLen >>> 1, 44100);
        }
        createBufferSource() {
            const src = {
                buffer: null,
                onended: null,
                connect() {},
                stop() {},
                start() { queueMicrotask(() => src.onended?.()); },
            };
            return src;
        }
    };
}

test('encodePcm16Wav wraps raw PCM16 chunks in a valid 44-byte RIFF/WAVE header', async () => {
    const a = new Uint8Array([0x00, 0x00, 0xff, 0x7f]);
    const b = new Uint8Array([0x00, 0x80, 0x01, 0x00]);
    const blob = encodePcm16Wav([a, b], 44100, 1);
    assert.equal(blob.type, 'audio/wav');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    assert.equal(bytes.byteLength, 44 + 8);
    const view = new DataView(bytes.buffer);
    assert.equal(Buffer.from(bytes.slice(0, 4)).toString('ascii'), 'RIFF');
    assert.equal(view.getUint32(4, true), 36 + 8);
    assert.equal(Buffer.from(bytes.slice(8, 12)).toString('ascii'), 'WAVE');
    assert.equal(Buffer.from(bytes.slice(12, 16)).toString('ascii'), 'fmt ');
    assert.equal(view.getUint16(20, true), 1);
    assert.equal(view.getUint16(22, true), 1);
    assert.equal(view.getUint32(24, true), 44100);
    assert.equal(view.getUint32(28, true), 88200);
    assert.equal(view.getUint16(32, true), 2);
    assert.equal(view.getUint16(34, true), 16);
    assert.equal(Buffer.from(bytes.slice(36, 40)).toString('ascii'), 'data');
    assert.equal(view.getUint32(40, true), 8);
    assert.deepEqual([...bytes.slice(44)], [0x00, 0x00, 0xff, 0x7f, 0x00, 0x80, 0x01, 0x00]);
    assert.equal(encodePcm16Wav([], 44100, 1), null);
});

test('single-turn playback streams on cache miss, persists WAV on clean completion, hits cache next, and respects SFX/reroll', async () => {
    const origAudioCtx = globalThis.AudioContext;
    globalThis.AudioContext = makeFakeAudioContext();
    globalThis.SillyTavern = { getContext: () => ({ chatId: 'test' }) };
    const provider = new Drama3TtsProvider();
    provider.settings = {
        endpoint: 'https://tts.example.test',
        cues: true,
        bindings: {},
        defaultVoice: 'jok',
        sfx: { enabled: true, gainDb: 0, mode: 'fixed', fallback: false },
        temperature: 0.8,
        topP: 0.88,
        topK: 4097,
    };
    provider.catalog = [{ id: 'jok', revision: 'rev1', aliases: ['乔克'] }];

    const calls = [];
    const pcmA = new Uint8Array(16384);
    pcmA[0] = 0x12; pcmA[1] = 0x34;
    const pcmB = new Uint8Array(8192);
    pcmB[0] = 0x56; pcmB[1] = 0x78;
    const wavSfx = encodePcm16Wav([pcmA], 44100, 1);

    globalThis.fetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        calls.push(body);
        if (body.stream) {
            return makeSseResponse(body.seed ? [pcmB] : [pcmA]);
        }
        return new Response(wavSfx, { headers: { 'Content-Type': 'audio/wav' } });
    };

    const player = new CastPlayer(() => {});
    const turn = { voice: 'jok', text: '流式秒开口测试' };

    // 1. Cache miss -> streams SSE and persists WAV to cache on completion
    const first = await provider.speechPlayable([turn]);
    assert.equal(first.stream, true);
    assert.equal(first.fromCache, false);
    assert(first.cacheKey);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].stream, true);

    await player.play(async function* () {
        yield {
            response: first.response,
            stream: first.stream,
            onStreamComplete: blob => provider.storeCachedAudio(first.cacheKey, blob),
        };
    }, 'wav');

    // 2. Second play hits cache -> non-stream WAV with zero network requests
    const second = await provider.speechPlayable([turn]);
    assert.equal(second.stream, false);
    assert.equal(second.fromCache, true);
    assert.equal(calls.length, 1);
    const cachedBytes = new Uint8Array(await second.response.arrayBuffer());
    assert.equal(Buffer.from(cachedBytes.slice(0, 4)).toString('ascii'), 'RIFF');
    assert.equal(cachedBytes[44], 0x12);
    assert.equal(cachedBytes[45], 0x34);

    // 3. Reroll bypasses cache, streams with random seed, and overwrites default cache slot
    const rerolled = await provider.speechPlayable([turn], { reroll: true });
    assert.equal(rerolled.stream, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].stream, true);
    assert(Number.isInteger(calls[1].seed) && calls[1].seed > 0);
    await player.play(async function* () {
        yield {
            response: rerolled.response,
            stream: rerolled.stream,
            onStreamComplete: blob => provider.storeCachedAudio(rerolled.cacheKey, blob),
        };
    }, 'wav');
    const afterReroll = await provider.speechPlayable([turn]);
    assert.equal(afterReroll.fromCache, true);
    const rerolledBytes = new Uint8Array(await afterReroll.response.arrayBuffer());
    assert.equal(rerolledBytes[44], 0x56);
    assert.equal(rerolledBytes[45], 0x78);

    // 4. Turn with SFX tags falls back to non-streaming WAV server mix
    const sfxTurn = { voice: 'jok', text: '带音效测试', sfx: [{ id: 'slap_fast', at: 0 }] };
    const mixed = await provider.speechPlayable([sfxTurn]);
    assert.equal(mixed.stream, false);
    assert.equal(calls[calls.length - 1].stream, false);
    assert.deepEqual(calls[calls.length - 1].turns[0].sfx, [{ id: 'slap_fast', at: 0 }]);

    globalThis.AudioContext = origAudioCtx;
    delete globalThis.SillyTavern;
    delete globalThis.fetch;
});

test('aborted stream does not write truncated audio into cache', async () => {
    const origAudioCtx = globalThis.AudioContext;
    globalThis.AudioContext = makeFakeAudioContext();
    const player = new CastPlayer(() => {});
    const encoder = new TextEncoder();
    const pcm = new Uint8Array(16384);
    let stored = 0;

    const stream = new ReadableStream({
        async start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'speech.audio.delta', audio: Buffer.from(pcm).toString('base64') })}\n\n`));
            await new Promise(r => setTimeout(r, 30));
            player.stop();
            try { controller.close(); } catch {}
        },
    });
    const response = new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });

    await player.play(async function* () {
        yield {
            response,
            stream: true,
            onStreamComplete: () => { stored++; },
        };
    }, 'wav');
    assert.equal(stored, 0);
    globalThis.AudioContext = origAudioCtx;
});

test('lookahead prefetch caches next turn on receive, reuses inflight prefetch, and aborts on stop', async () => {
    const origAudioCtx = globalThis.AudioContext;
    globalThis.AudioContext = makeFakeAudioContext();
    globalThis.SillyTavern = { getContext: () => ({ chatId: 'test' }) };
    const provider = new Drama3TtsProvider();
    provider.settings = {
        endpoint: 'https://tts.example.test',
        cues: true,
        bindings: {},
        defaultVoice: 'jok',
        temperature: 0.8,
        topP: 0.88,
        topK: 4097,
    };
    provider.catalog = [{ id: 'jok', revision: 'rev1', aliases: ['乔克'] }];

    const calls = [];
    const abortedTexts = [];
    const pcm = new Uint8Array(8192);
    const wav = encodePcm16Wav([pcm], 44100, 1);

    globalThis.fetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        calls.push(body);
        const text = body.turns[0].text;
        if (text === 'slow-abort') {
            return new Promise((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => {
                    abortedTexts.push(text);
                    const err = new Error('Aborted');
                    err.name = 'AbortError';
                    reject(err);
                }, { once: true });
            });
        }
        if (body.stream) return makeSseResponse([pcm]);
        await new Promise(r => setTimeout(r, 10));
        return new Response(wav, { headers: { 'Content-Type': 'audio/wav' } });
    };

    const turns = [
        { voice: 'jok', text: '第一句' },
        { voice: 'jok', text: '第二句' },
    ];
    const player = new CastPlayer(() => {});
    const events = [];

    await player.play(async function* (signal) {
        for (let i = 0; i < turns.length; i++) {
            const item = await provider.speechPlayable([turns[i]], { signal, preferStream: true });
            events.push({ i, stream: item.stream, fromCache: item.fromCache });
            yield {
                response: item.response,
                stream: item.stream,
                onReceived: () => {
                    if (i + 1 < turns.length) provider.prefetch([turns[i + 1]], { signal }).catch(() => {});
                },
                onStreamComplete: item.cacheKey ? blob => provider.storeCachedAudio(item.cacheKey, blob) : null,
            };
        }
    }, 'wav');

    assert.equal(events.length, 2);
    assert.equal(events[0].stream, true);
    // Second turn reused the inflight/completed prefetch without issuing a duplicate fetch
    assert.equal(events[1].fromCache, true);
    assert.equal(events[1].stream, false);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].stream, true);
    assert.equal(calls[1].stream, false);

    // Abort cancels background prefetch immediately
    const ctrl = new AbortController();
    const p = provider.prefetch([{ voice: 'jok', text: 'slow-abort' }], { signal: ctrl.signal });
    await new Promise(r => setTimeout(r, 5));
    ctrl.abort();
    assert.equal(await p, null);
    assert.deepEqual(abortedTexts, ['slow-abort']);
    assert.equal(provider.inflightPrefetches.size, 0);

    globalThis.AudioContext = origAudioCtx;
    delete globalThis.SillyTavern;
    delete globalThis.fetch;
});

test('inline speaker tags inside woven prose paragraphs resolve voices and strip speaker prefixes cleanly', () => {
    const raw = [
        '<think_nya>这里是猫神思考：「[坎特蕾拉 | whisper] 不该被读出来」</think_nya>',
        '<game>',
        '长段描写不断行，她凑近耳畔轻笑「[坎特蕾拉 | breathy, teasing close-mic] 怎么不动了？<whisper>过来呀……</whisper>❤️」紧接着对面低声回应「[@乔克] 别闹。」随后她又补了一句「[speaker:坎特蕾拉 | chuckling] 胆小鬼~」全程都在同一自然段里。',
        '</game>',
        '<summary>场记：「[@乔克] 总结里的引号也不该读」</summary>',
        '<comment>悄悄话：「[@坎特蕾拉] 留言也不该读」</comment>',
    ].join('\n');
    globalThis.SillyTavern = { getContext: () => ({ chatId: 'test' }) };
    const provider = new Drama3TtsProvider();
    provider.settings = { cues: true, bindings: {}, defaultVoice: 'jok', mode: 'quotes', capture: { jp: true, cn: true, en: true, jpDouble: true } };
    provider.catalog = catalog;
    const segments = provider.parse(raw, raw).filter(part => part.clickable);
    assert.equal(segments.length, 3);
    assert.deepEqual(segments.map(s => s.speaker), ['坎特蕾拉', '乔克', '坎特蕾拉']);
    const turns = provider.turns(segments);
    assert.deepEqual(turns.map(t => t.voice), ['cantarella', 'jok', 'cantarella']);
    assert.deepEqual(turns.map(t => t.text), [
        '[breathy, teasing close-mic] 怎么不动了？<whisper>过来呀……</whisper>❤️',
        '别闹。',
        '[chuckling] 胆小鬼~',
    ]);
    delete globalThis.SillyTavern;
});

test('matchDisplayNodes spans multiple DOM text nodes when angle tags split a dialogue quote', () => {
    const raw = '一段描写「[坎特蕾拉 | breathy, close-mic] 怎么不动了？<whisper>过来呀。</whisper>❤️」继续描写。';
    const ranges = parseCast(raw, { mode: 'quotes', capture: { jp: true } }).filter(p => p.clickable);
    assert.equal(ranges.length, 1);

    // Case 1: No display regex — <whisper> became an element, splitting text across 3 TextNodes while [...] stays visible
    const domSplitNodes = [
        { data: '一段描写「[坎特蕾拉 | breathy, close-mic] 怎么不动了？' },
        { data: '过来呀。' },
        { data: '❤️」继续描写。' },
    ];
    const domMatched = matchDisplayNodes(domSplitNodes, ranges);
    assert.equal(domMatched.size, 3);
    assert.equal(domMatched.get(domSplitNodes[0])[0].needle, '[坎特蕾拉 | breathy, close-mic] 怎么不动了？');
    assert.equal(domMatched.get(domSplitNodes[1])[0].needle, '过来呀。');
    assert.equal(domMatched.get(domSplitNodes[2])[0].needle, '❤️');
    assert.equal(domMatched.get(domSplitNodes[1])[0].part, ranges[0]);

    // Case 2: Display regex hid [...] while <whisper> still split DOM nodes
    const regexSplitNodes = [
        { data: '一段描写「怎么不动了？' },
        { data: '过来呀。' },
        { data: '❤️」继续描写。' },
    ];
    const plainMatched = matchDisplayNodes(regexSplitNodes, ranges);
    assert.equal(plainMatched.size, 3);
    assert.equal(plainMatched.get(regexSplitNodes[0])[0].needle, '怎么不动了？');
    assert.equal(plainMatched.get(regexSplitNodes[1])[0].needle, '过来呀。');
    assert.equal(plainMatched.get(regexSplitNodes[2])[0].needle, '❤️');
});

test('multi-skin voice groups resolve per-chat lock, card context auto-match, global pin, and explicit skin names', () => {
    const skinCatalog = [
        {
            id: 'ahri',
            label: '阿狸',
            group: '阿狸',
            variant: '原皮',
            aliases: ['阿狸', '九尾妖狐', 'ahri'],
        },
        {
            id: 'ahri_spirit_blossom',
            label: '灵魂莲华阿狸',
            group: '阿狸',
            variant: '灵魂莲华',
            theme_keywords: ['灵魂莲华', 'spirit blossom'],
            aliases: ['灵魂莲华阿狸', 'spirit_blossom_ahri'],
        },
        {
            id: 'ahri_star_guardian',
            label: '星之守护者阿狸',
            group: '阿狸',
            variant: '星之守护者',
            theme_keywords: ['星之守护者', '星守', 'star guardian'],
            aliases: ['星之守护者阿狸', '星守阿狸'],
        },
        { id: 'evelynn', label: '伊芙琳', aliases: ['伊芙琳'] },
    ];

    const groups = voiceGroups(skinCatalog);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].group, '阿狸');
    assert.deepEqual(groups[0].variants.map(v => v.variant), ['原皮', '灵魂莲华', '星之守护者']);

    const [genericSeg] = parseCast('「[阿狸 | playful] 你好呀。」', { mode: 'quotes', capture: { jp: true } });
    const [aliasSeg] = parseCast('「[九尾妖狐 | soft] 过来。」', { mode: 'quotes', capture: { jp: true } });
    const [explicitSkinSeg] = parseCast('「[星守阿狸 | teasing] 哼。」', { mode: 'quotes', capture: { jp: true } });

    // 1. Default falls back to primary skin
    assert.equal(resolveCastVoice(genericSeg, {}, skinCatalog).voice, 'ahri');

    // 2. Global pinned skin applies to all generic aliases of the character
    const pinnedSettings = { variantDefaults: { '阿狸': 'ahri_spirit_blossom' } };
    assert.equal(resolveCastVoice(genericSeg, pinnedSettings, skinCatalog).voice, 'ahri_spirit_blossom');
    assert.equal(resolveCastVoice(aliasSeg, pinnedSettings, skinCatalog).voice, 'ahri_spirit_blossom');

    // 3. Card context theme keywords override global default when no per-chat lock is set
    const sgCardSettings = {
        variantDefaults: { '阿狸': 'ahri_spirit_blossom' },
        contextText: '角色设定：星之守护者学园队长阿狸',
    };
    const autoRes = resolveCastVoice(genericSeg, sgCardSettings, skinCatalog);
    assert.equal(autoRes.voice, 'ahri_star_guardian');
    assert.equal(autoRes.reason, '卡面皮肤匹配');

    // 4. Per-chat capsule lock wins over card context and applies across generic aliases
    const chatLocked = {
        ...sgCardSettings,
        bindings: { '阿狸': 'ahri' },
    };
    assert.equal(resolveCastVoice(genericSeg, chatLocked, skinCatalog).voice, 'ahri');
    assert.equal(resolveCastVoice(aliasSeg, chatLocked, skinCatalog).voice, 'ahri');

    // 5. Explicit skin alias still targets that exact skin directly unless per-chat capsule lock overrides it
    assert.equal(resolveCastVoice(explicitSkinSeg, pinnedSettings, skinCatalog).voice, 'ahri_star_guardian');
    assert.equal(resolveCastVoice(explicitSkinSeg, chatLocked, skinCatalog).voice, 'ahri');

    // 6. SillyTavern initVoiceMap auto-populated primary entry ("阿狸": "ahri") MUST NOT clobber global pin or card context
    const stHostPopulated = {
        voiceMap: { '阿狸': 'ahri' },
        variantDefaults: { '阿狸': 'ahri_star_guardian' },
    };
    assert.equal(resolveCastVoice(genericSeg, stHostPopulated, skinCatalog).voice, 'ahri_star_guardian');

    // 7. Decorated card names ("九尾妖狐·阿狸（现代篇）") and anonymous defaultVoice fallback follow capsule switches
    const [anonSeg] = parseCast('「过来坐下吧。」', { mode: 'quotes', capture: { jp: true } });
    assert.equal(
        resolveCastVoice(anonSeg, { characterName: '九尾妖狐·阿狸（现代篇）', bindings: { '阿狸': 'ahri_spirit_blossom' } }, skinCatalog).voice,
        'ahri_spirit_blossom',
    );
    assert.equal(
        resolveCastVoice(anonSeg, { characterName: '深夜剧场', defaultVoice: 'ahri', bindings: { '阿狸': 'ahri_star_guardian' } }, skinCatalog).voice,
        'ahri_star_guardian',
    );
});
