import { initVoiceMap, saveTtsProviderSettings } from '../../tts/index.js';
import { AudioCacheStore } from './cache.js';
import { clampSampling, DEFAULT_SAMPLING, rewriteCues, SAMPLING_PRESETS, sanitizeLabel, SILENCE_URL } from './lib.js';
import { DEFAULT_CAPTURE, matchVoiceGroup, nameKey, parseCast, resolveCastVoice } from './parser.js';
import { connectPanel, openPanel } from './panel.js';
import { nativeText } from './readable.js';
import { attachSfx, sfxSettings } from './sfx.js';

export { clampSampling, DEFAULT_SAMPLING, SAMPLING_PRESETS };

const ENDPOINT = 'http://127.0.0.1:8036';
const credentials = new Map();
const credentialPrefix = 'drama3-cast-credentials:';
export const PROVIDER = 'Drama 3 Cast (Local)';

function randomSeed() {
    if (typeof globalThis.crypto?.getRandomValues === 'function') {
        const buf = new Uint32Array(1);
        globalThis.crypto.getRandomValues(buf);
        return (buf[0] & 0x7fffffff) || 1;
    }
    return Math.floor(Math.random() * 0x7ffffffe) + 1;
}

function endpointUrl(value) {
    const url = new URL(value.trim());
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
        url.username || url.password || url.search || url.hash) {
        throw new Error('远程地址必须用 HTTPS，本机允许 HTTP。地址中只填服务 URL。');
    }
    return url.href.replace(/\/$/, '');
}

export class Drama3TtsProvider {
    settings = {};
    catalog = [];
    separator = ' ';
    controller = new AbortController();
    audioCacheStore = new AudioCacheStore();
    audioCache = this.audioCacheStore.memory;
    inflightPrefetches = new Map();
    catalogVersion = '';
    presetVersioning = false;
    refreshGeneration = 0;
    sfxLibrary = null;

    get settingsHtml() {
        return '<button type="button" class="menu_button" id="d3_open_panel">打开 Drama 3 配音台</button>';
    }

    async loadSettings(stored = {}) {
        const legacySampling = !stored.samplingVersion &&
            ((stored.temperature === 0.82 && stored.topP === 0.88) ||
             (stored.temperature === 0.8 && stored.topP === 0.88));
        const topK = !legacySampling && Number.isInteger(stored.topK) && stored.topK >= 0 && stored.topK <= 32768
            ? stored.topK : DEFAULT_SAMPLING.topK;
        this.settings = {
            endpoint: stored.endpoint ?? ENDPOINT, voiceMap: stored.voiceMap ?? {},
            bindings: stored.bindings ?? {},
            variantDefaults: (stored.variantDefaults && typeof stored.variantDefaults === 'object' && !Array.isArray(stored.variantDefaults))
                ? { ...stored.variantDefaults } : {},
            defaultVoice: stored.defaultVoice ?? 'jok', narrator: stored.narrator ?? '',
            mode: stored.mode ?? (stored.narration === false ? 'labels' : 'all'),
            capture: { ...DEFAULT_CAPTURE, ...stored.capture },
            playback: stored.playback ?? 'segments', cues: stored.cues !== false,
            autoStreamPlay: stored.autoStreamPlay === true,
            autoSubmit: stored.autoSubmit === true,
            submitScope: stored.submitScope === 'full' ? 'full' : 'dialogue',
            submitAutoplay: stored.submitAutoplay === true,
            sfx: sfxSettings(stored.sfx),
            samplingVersion: 2,
            temperature: legacySampling ? DEFAULT_SAMPLING.temperature : clampSampling(stored.temperature, 0.1, 2.0, DEFAULT_SAMPLING.temperature),
            topP: legacySampling ? DEFAULT_SAMPLING.topP : clampSampling(stored.topP, 0.05, 1.0, DEFAULT_SAMPLING.topP),
            topK,
        };
        if (Array.isArray(stored.speakers) && !stored.bindings) {
            this.settings.legacyBindings = Object.fromEntries(stored.speakers.filter(s => s.name && s.voice).map(s => [s.name, s.voice]));
        } else if (stored.legacyBindings) this.settings.legacyBindings = stored.legacyBindings;
        connectPanel(this);
        this.syncTimer = setInterval(() => {
            if (document.visibilityState === 'visible' && this.catalog.length) this.refresh().catch(() => {});
        }, 30000);
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && this.catalog.length) this.refresh().catch(() => {});
        }, { signal: this.controller.signal });
        document.getElementById('d3_open_panel')?.addEventListener('click', openPanel, { signal: this.controller.signal });
    }

    dispose() {
        this.cancelPrefetches();
        this.controller.abort();
        clearInterval(this.syncTimer);
        connectPanel(null);
    }

    cancelPrefetches() {
        for (const entry of this.inflightPrefetches.values()) {
            try { entry.controller.abort(); } catch {}
        }
        this.inflightPrefetches.clear();
    }

    save() { saveTtsProviderSettings(); }
    async refreshHostMap() { await initVoiceMap(); }

    configure(address, key, admin) {
        const endpoint = endpointUrl(address);
        const saved = { key: key.trim(), admin: admin.trim() };
        try {
            if (saved.key || saved.admin) localStorage.setItem(credentialPrefix + endpoint, JSON.stringify(saved));
            else localStorage.removeItem(credentialPrefix + endpoint);
        } catch {
            throw new Error('浏览器未允许保存密钥，请允许本站本地存储后重试。');
        }
        if (endpoint !== this.settings.endpoint) {
            this.cancelPrefetches();
            this.catalog = [];
            this.catalogVersion = '';
            this.audioCache.clear();
            this.sfxLibrary = null;
        }
        ++this.connectionGeneration;
        credentials.set(endpoint, saved);
        this.settings.endpoint = endpoint;
        this.save();
    }

    connectionGeneration = 0;

    credentials(address = this.settings.endpoint) {
        const endpoint = endpointUrl(address);
        try {
            const saved = JSON.parse(localStorage.getItem(credentialPrefix + endpoint));
            if (saved && typeof saved.key === 'string' && typeof saved.admin === 'string') return saved;
            return { key: '', admin: '' };
        } catch { /* Use this page's existing credentials if storage is unavailable. */ }
        return credentials.get(endpoint) ?? { key: '', admin: '' };
    }

    clearCredentials(address = this.settings.endpoint) {
        const endpoint = endpointUrl(address);
        try { localStorage.removeItem(credentialPrefix + endpoint); }
        catch { throw new Error('浏览器未允许清除本地密钥，请检查本站存储权限。'); }
        credentials.delete(endpoint);
        if (endpoint === endpointUrl(this.settings.endpoint)) {
            ++this.connectionGeneration;
            this.catalog = []; this.catalogVersion = ''; this.audioCache.clear();
        }
    }

    async request(path, { body, admin = false, signal } = {}) {
        const endpoint = endpointUrl(this.settings.endpoint);
        const keys = this.credentials();
        const key = admin ? keys.admin || keys.key : keys.key || keys.admin;
        const headers = {};
        if (key) headers.Authorization = 'Bearer ' + key;
        if (body) headers['Content-Type'] = 'application/json';
        const sources = [this.controller.signal, signal].filter(Boolean);
        let response;
        try {
            response = await fetch(endpoint + path, {
                method: body ? 'POST' : 'GET', headers,
                body: body ? JSON.stringify(body) : undefined,
                credentials: 'omit', redirect: 'error', signal: sources.length === 1 ? sources[0] : AbortSignal.any(sources),
            });
        } catch (error) {
            if (error.name === 'AbortError') throw error;
            throw new Error('连接失败，请检查地址、网络及跨域配置。');
        }
        if (!response.ok) {
            const data = await response.json().catch(() => null);
            const error = new Error(data?.error ?? ('Drama 3 HTTP ' + response.status));
            error.status = response.status;
            throw error;
        }
        return response;
    }

    async refresh(signal) {
        const endpoint = this.settings.endpoint;
        const generation = this.connectionGeneration;
        const refresh = ++this.refreshGeneration;
        const data = await (await this.request('/v1/voices', { signal })).json();
        if (endpoint !== this.settings.endpoint || generation !== this.connectionGeneration || refresh !== this.refreshGeneration) return this.catalog;
        this.presetVersioning = data.preset_versioning === 1;
        this.catalog = data.voices.filter(v => /^[a-z0-9_-]{1,64}$/.test(v.id));
        const version = JSON.stringify(this.catalog);
        if (version !== this.catalogVersion) {
            this.catalogVersion = version;
            document.dispatchEvent(new CustomEvent('d3-catalog', { detail: { provider: this } }));
        }
        return this.catalog;
    }

    async checkReady() { if (!this.catalog.length) await this.refresh(); }
    async onRefreshClick() { await this.refresh(); }
    async fetchTtsVoiceObjects() {
        await this.checkReady();
        return this.catalog.map(v => ({ name: v.id, voice_id: v.id, lang: 'zh-CN', preview_url: false,
            title: sanitizeLabel(v.label) }));
    }
    async getVoice(name) {
        const voice = (await this.fetchTtsVoiceObjects()).find(v => v.voice_id === name);
        if (!voice) throw new Error('找不到音色 ' + name);
        return voice;
    }

    contextHintText(ctx = (typeof SillyTavern !== 'undefined' ? SillyTavern.getContext?.() : null)) {
        if (!ctx) return '';
        const char = Array.isArray(ctx.characters) && ctx.characterId !== undefined
            ? ctx.characters[ctx.characterId]
            : null;
        const parts = [
            ctx.name2,
            char?.name,
            char?.description,
            char?.personality,
            char?.scenario,
            ...(Array.isArray(char?.tags) ? char.tags : []),
        ].filter(part => typeof part === 'string' && part.trim());
        return parts.join('\n').slice(0, 8000);
    }

    bindingSettings() {
        const ctx = typeof SillyTavern !== 'undefined' ? SillyTavern.getContext?.() : null;
        const id = ctx?.chatId ?? '__current__';
        return {
            ...this.settings,
            bindings: { ...this.settings.legacyBindings, ...this.settings.bindings[id] },
            contextText: this.contextHintText(ctx),
        };
    }

    setBindings(bindings) {
        const id = SillyTavern.getContext().chatId ?? '__current__';
        this.settings.bindings[id] = bindings;
        this.save();
    }

    setChatVariant(groupObj, voiceId) {
        const ctx = typeof SillyTavern !== 'undefined' ? SillyTavern.getContext?.() : null;
        const id = ctx?.chatId ?? '__current__';
        const next = { ...(this.settings.bindings[id] ?? {}) };
        for (const existing of Object.keys(next)) {
            if (matchVoiceGroup(existing, [groupObj])) delete next[existing];
        }
        if (voiceId) {
            next[groupObj.key] = voiceId;
            if (ctx?.name2 && matchVoiceGroup(ctx.name2, [groupObj])) {
                next[nameKey(ctx.name2)] = voiceId;
            }
        }
        this.settings.bindings[id] = next;
        if (voiceId && this.settings.voiceMap && typeof this.settings.voiceMap === 'object') {
            for (const existing of Object.keys(this.settings.voiceMap)) {
                if (this.settings.voiceMap[existing] !== 'disabled' && matchVoiceGroup(existing, [groupObj])) {
                    this.settings.voiceMap[existing] = voiceId;
                }
            }
        }
        this.save();
    }

    setVariantDefault(groupObj, voiceId) {
        this.settings.variantDefaults = { ...(this.settings.variantDefaults ?? {}) };
        if (!voiceId || voiceId === groupObj.variants[0]?.id) {
            delete this.settings.variantDefaults[groupObj.key];
        } else {
            this.settings.variantDefaults[groupObj.key] = voiceId;
        }
        // Clear redundant per-chat & stale host voiceMap overrides for this group so global default & card auto-match take effect cleanly
        const id = (typeof SillyTavern !== 'undefined' ? SillyTavern.getContext?.()?.chatId : null) ?? '__current__';
        if (this.settings.bindings[id]) {
            const next = { ...this.settings.bindings[id] };
            for (const existing of Object.keys(next)) {
                if (matchVoiceGroup(existing, [groupObj])) delete next[existing];
            }
            this.settings.bindings[id] = next;
        }
        if (this.settings.voiceMap && typeof this.settings.voiceMap === 'object') {
            const targetId = voiceId || groupObj.variants[0]?.id;
            for (const existing of Object.keys(this.settings.voiceMap)) {
                if (this.settings.voiceMap[existing] !== 'disabled' && matchVoiceGroup(existing, [groupObj])) {
                    this.settings.voiceMap[existing] = targetId;
                }
            }
        }
        this.save();
    }

    /**
     * @param {string} text Displayed message text
     * @param {string} [raw] The raw message, which still holds <sfx> tags
     */
    parse(text, raw) {
        const segments = parseCast(text, this.settings);
        const withSfx = this.settings.sfx?.enabled && typeof raw === 'string'
            ? attachSfx(segments, raw, { fallback: this.settings.sfx.fallback }) : segments;
        // partIndex ties a turn to its decorated span in the chat for reading highlight.
        return withSfx.map((segment, partIndex) => ({ ...segment, partIndex }));
    }

    /** Library status from the bridge: {count, placeholders, entries, path?}. */
    async refreshSfx(signal) {
        const data = await (await this.request('/v1/sfx', { signal })).json();
        this.sfxLibrary = data && Array.isArray(data.entries) ? data : null;
        return this.sfxLibrary;
    }

    sfxIsLoop(id) {
        return this.sfxLibrary?.entries.find(entry => entry.id === id)?.loop ?? true;
    }

    rawFor(text) {
        if (!this.settings.sfx?.enabled) return undefined;
        try {
            const chat = SillyTavern.getContext().chat ?? [];
            const found = chat.findLast(message => message.mes === text || message.extra?.display_text === text)?.mes;
            return found ?? (typeof text === 'string' ? text : undefined);
        } catch { return typeof text === 'string' ? text : undefined; }
    }

    turns(segments, hostVoice = '') {
        const settings = this.bindingSettings();
        return segments.map(segment => {
            const match = resolveCastVoice(segment, settings, this.catalog, hostVoice);
            // Directions go out in the same request as their line. Clearing them
            // here keeps a second turns() pass from prefixing/appending twice.
            const directive = segment.directive ? `${segment.directive} ` : '';
            const trailing = segment.trailingDirective ? ` ${segment.trailingDirective}` : '';
            return { ...segment, ...match, directive: '', trailingDirective: '',
                text: rewriteCues(directive + segment.text + trailing, 'drama-3', this.settings.cues).trim() };
        });
    }

    // The native TTS host flattens line breaks after processText. Preserve the
    // script for its next generateTts call without making markers user-editable.
    async processText(text) {
        const source = nativeText(text);
        const payload = JSON.stringify(this.parse(source, this.rawFor(text) ?? source));
        return 'D3CAST:' + Array.from(new TextEncoder().encode(payload), b => b.toString(16).padStart(2, '0')).join('');
    }

    async generateTts(text, hostVoice) {
        await this.checkReady();
        const marker = /^D3CAST:((?:[a-f0-9]{2})+)$/i.exec(text.trim());
        const source = marker ? '' : nativeText(text);
        const script = marker
            ? JSON.parse(new TextDecoder().decode(Uint8Array.from(marker[1].match(/../g), b => parseInt(b, 16))))
            : this.parse(source, this.rawFor(text) ?? source);
        const turns = this.turns(script, hostVoice).filter(turn => turn.voice && turn.text);
        if (!turns.length) return SILENCE_URL;
        return this.speech(turns);
    }

    async clearAudioCache() {
        this.cancelPrefetches();
        await this.audioCacheStore.clear();
    }

    prepareSpeech(turns, { stream = false, seed = null, reroll = false } = {}) {
        const hasSfx = Boolean(this.settings.sfx?.enabled && turns.some(turn => turn.sfx?.length));
        // SFX are mixed after the full voice exists, so streams never carry them.
        const mixing = !stream && hasSfx;
        const body = { stream, turns: turns.map(({ voice, text, sfx }) => (mixing && sfx?.length ? { voice, text, sfx } : { voice, text })) };
        if (mixing) Object.assign(body, { sfx_gain_db: this.settings.sfx.gainDb, sfx_mode: this.settings.sfx.mode ?? 'fixed' });
        if (Number.isFinite(this.settings.temperature)) body.temperature = this.settings.temperature;
        if (Number.isFinite(this.settings.topP)) body.top_p = this.settings.topP;
        if (Number.isInteger(this.settings.topK)) body.top_k = this.settings.topK;
        const resolvedSeed = Number.isInteger(seed) && seed >= 0 ? seed : (reroll ? randomSeed() : null);
        if (resolvedSeed !== null) body.seed = resolvedSeed;

        const sfxMode = this.settings.sfx?.mode ?? 'fixed';
        // Single-turn non-random clips share a unified cache key across WAV and streamed PCM->WAV.
        const cacheableSingle = turns.length === 1 && !(hasSfx && sfxMode === 'random') ? turns[0] : null;
        const revision = cacheableSingle && this.catalog.find(item => item.id === cacheableSingle.voice)?.revision;
        let endpoint = '';
        try { endpoint = endpointUrl(this.settings.endpoint); } catch { endpoint = String(this.settings.endpoint ?? ''); }
        const sfxKey = hasSfx && cacheableSingle ? { cues: cacheableSingle.sfx ?? [], gainDb: this.settings.sfx.gainDb } : null;
        const key = !revision ? '' : JSON.stringify([
            endpoint,
            cacheableSingle.voice,
            revision,
            cacheableSingle.text,
            sfxKey,
            body.temperature ?? null,
            body.top_p ?? null,
            ...(body.top_k !== undefined && body.top_k !== 4097 ? [body.top_k] : []),
        ]);
        return {
            body,
            hasSfx,
            mixing,
            key,
            bypassCache: reroll || resolvedSeed !== null,
            canStreamSingle: turns.length === 1 && !hasSfx,
        };
    }

    async hasCached(turns) {
        const { key } = this.prepareSpeech(turns, { stream: false });
        if (!key) return false;
        return Boolean(await this.audioCacheStore.get(key));
    }

    async storeCachedAudio(key, blob) {
        if (!key || !blob) return false;
        return this.audioCacheStore.set(key, blob);
    }

    async awaitPrefetch(key, signal) {
        const entry = key ? this.inflightPrefetches.get(key) : null;
        if (!entry) return null;
        if (signal?.aborted) throw signal.reason;
        let onAbort;
        try {
            if (!signal) return await entry.promise;
            return await new Promise((resolve, reject) => {
                onAbort = () => reject(signal.reason);
                signal.addEventListener('abort', onAbort, { once: true });
                entry.promise.then(resolve, () => resolve(null));
            });
        } finally {
            if (onAbort && signal) signal.removeEventListener('abort', onAbort);
        }
    }

    async speech(turns, { stream = false, signal, seed = null, reroll = false } = {}) {
        const { body, key, bypassCache } = this.prepareSpeech(turns, { stream, seed, reroll });
        if (signal?.aborted) throw signal.reason;
        const cacheKey = stream ? '' : key;
        const cached = !bypassCache && cacheKey ? await this.audioCacheStore.get(cacheKey) : null;
        if (cached) return new Response(cached, { headers: { 'Content-Type': cached.type || 'audio/wav' } });
        if (!bypassCache && cacheKey && this.inflightPrefetches.has(cacheKey)) {
            const prefetched = await this.awaitPrefetch(cacheKey, signal);
            if (prefetched) return new Response(prefetched, { headers: { 'Content-Type': prefetched.type || 'audio/wav' } });
        }
        const response = await this.request('/v1/cast/speech', { body, signal });
        if (!cacheKey) return response;
        const audio = await response.blob();
        await this.audioCacheStore.set(cacheKey, audio);
        return new Response(audio, { headers: { 'Content-Type': audio.type || 'audio/wav' } });
    }

    /**
     * Resolve a turn for immediate playback:
     * - Cache hit: returns cached WAV immediately (stream=false).
     * - Cache miss on single turn without SFX: streams SSE PCM for low TTFT and returns cacheKey for post-stream WAV persistence.
     * - Otherwise (SFX mixing or multi-turn): uses non-streaming WAV synthesis.
     */
    async speechPlayable(turns, { signal, seed = null, reroll = false, preferStream = true } = {}) {
        const spec = this.prepareSpeech(turns, { stream: false, seed, reroll });
        if (signal?.aborted) throw signal.reason;
        if (!spec.bypassCache && spec.key) {
            const cached = await this.audioCacheStore.get(spec.key);
            if (cached) {
                return {
                    response: new Response(cached, { headers: { 'Content-Type': cached.type || 'audio/wav' } }),
                    stream: false,
                    fromCache: true,
                    cacheKey: spec.key,
                };
            }
            if (this.inflightPrefetches.has(spec.key)) {
                const prefetched = await this.awaitPrefetch(spec.key, signal);
                if (prefetched) {
                    return {
                        response: new Response(prefetched, { headers: { 'Content-Type': prefetched.type || 'audio/wav' } }),
                        stream: false,
                        fromCache: true,
                        cacheKey: spec.key,
                    };
                }
            }
        }
        if (preferStream && spec.canStreamSingle) {
            const streamSpec = this.prepareSpeech(turns, { stream: true, seed, reroll });
            const response = await this.request('/v1/cast/speech', { body: streamSpec.body, signal });
            return {
                response,
                stream: true,
                fromCache: false,
                cacheKey: streamSpec.key,
            };
        }
        const response = await this.speech(turns, { stream: false, signal, seed, reroll });
        return {
            response,
            stream: false,
            fromCache: false,
            cacheKey: '',
        };
    }

    /** Background non-streaming prefetch of the next single turn into the two-tier audio cache. */
    async prefetch(turns, { signal } = {}) {
        if (!Array.isArray(turns) || turns.length !== 1) return null;
        const spec = this.prepareSpeech(turns, { stream: false });
        if (!spec.key || signal?.aborted) return null;
        if (await this.audioCacheStore.get(spec.key)) return null;
        const existing = this.inflightPrefetches.get(spec.key);
        if (existing) return existing.promise;

        const controller = new AbortController();
        const onAbort = () => controller.abort();
        signal?.addEventListener('abort', onAbort, { once: true });

        const promise = (async () => {
            try {
                const response = await this.request('/v1/cast/speech', { body: spec.body, signal: controller.signal });
                const audio = await response.blob();
                if (controller.signal.aborted) return null;
                await this.audioCacheStore.set(spec.key, audio);
                return audio;
            } catch {
                return null;
            } finally {
                signal?.removeEventListener('abort', onAbort);
                if (this.inflightPrefetches.get(spec.key)?.controller === controller) {
                    this.inflightPrefetches.delete(spec.key);
                }
            }
        })();
        this.inflightPrefetches.set(spec.key, { controller, promise });
        return promise;
    }

    async previewTtsVoice(voice) {
        const { previewVoice } = await import('./panel.js');
        return previewVoice(voice);
    }
}
