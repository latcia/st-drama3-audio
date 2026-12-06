// Pre-stored sound effects. Pure helpers, no SillyTavern imports, so Node can test them.
//
// The chat model writes <sfx id="slap_fast"/> in its reply. SillyTavern's
// sanitizer drops unknown tags from the display, and removeUnspoken strips any
// literal tag before text reaches Drama 3, so the cue is read from the raw
// message and attached to the dialogue segment it sits in or next to.

export const SFX_TAG_RE = /<sfx\b[^>]*?\bid\s*=\s*["']?([a-z0-9_]{1,48})["']?[^>]*?\/?>(?:\s*<\/sfx>)?/gi;
export const DEFAULT_SFX = Object.freeze({ enabled: false, gainDb: 0, fallback: false, mode: 'fixed' });
const MAX_CUES = 8;

/** @param {Record<string, any>} [stored] */
export function sfxSettings(stored) {
    const gain = Number(stored?.gainDb);
    return {
        enabled: stored?.enabled === true,
        gainDb: Number.isFinite(gain) ? Math.max(-30, Math.min(12, gain)) : 0,
        fallback: stored?.fallback === true,
        // fixed: always the library's ranked-first clip. random: any pooled clip of the same id.
        mode: stored?.mode === 'random' ? 'random' : 'fixed',
    };
}

/** @param {string} text */
export function stripSfxTags(text) {
    return String(text).replace(SFX_TAG_RE, '').replace(/<\/sfx>/gi, '');
}

/** @param {string} raw @returns {{id: string, index: number}[]} */
export function extractSfx(raw) {
    return [...String(raw ?? '').matchAll(SFX_TAG_RE)].map(match => ({ id: match[1].toLowerCase(), index: match.index }));
}

// Characters that differ between the raw message and the displayed text.
const IGNORED = /[\s*_~`#>|"'“”‘’「」『』«»()（）[\]【】\\]/u;

/**
 * The raw message reduced to comparable characters, with the position of
 * every SFX tag and the raw line each kept character came from.
 * @param {string} raw
 */
function flatten(raw) {
    const chars = [];
    const lines = [];
    const tags = [];
    let line = 0;
    const source = String(raw ?? '').replace(
        /<(think|thinking|reasoning|analysis|cot|think_nya|report_nya|update|updatevariable|options|selection|status_current_variable|infobox|status|stats|statusbar|status_bar|summary|comment|thought|os|background)\b[^>]*~?>[\s\S]*?(?:<\/\1~?>|$)/gi,
        '',
    );
    const token = /<sfx\b[^>]*?\bid\s*=\s*["']?([a-z0-9_]{1,48})["']?[^>]*?\/?>(?:\s*<\/sfx>)?|<\/?[a-zA-Z][^>]*>|[\s\S]/giu;
    for (const match of source.matchAll(token)) {
        const [piece, id] = match;
        if (id) { tags.push({ id: id.toLowerCase(), at: chars.length, line }); continue; }
        if (piece.length > 1) continue;
        if (piece === '\n') { line++; continue; }
        if (IGNORED.test(piece)) continue;
        chars.push(piece);
        lines.push(line);
    }
    return { text: chars.join(''), lines, tags };
}

/** @param {string} text */
const compact = text => [...stripSfxTags(text)].filter(char => !IGNORED.test(char)).join('');

const KEYWORDS = [
    { re: /射|内射|灌满|cum|ejaculat/i, id: intensity => (intensity === 'fast' ? 'cum_long' : 'cum_short') },
    { re: /啪啪|撞击|拍打|臀|slap|pound/i, id: intensity => 'slap_' + intensity },
    { re: /水声|咕啾|抽插|噗嗤|湿|squelch|thrust|wet/i, id: intensity => (intensity === 'fast' ? 'slap_wet_fast' : 'slap_wet_medium') },
    { re: /床.{0,2}(吱|响|摇)|creak/i, id: intensity => (intensity === 'slow' ? 'bed_creak_slow' : 'bed_creak_fast') },
];

/** @param {string} text */
export function keywordSfx(text) {
    const value = String(text ?? '');
    const intensity = /快|猛|狠|激烈|疯狂|faster|hard|rough/i.test(value) ? 'fast'
        : /慢|缓|轻轻|温柔|slow|gentle/i.test(value) ? 'slow' : 'medium';
    const hit = KEYWORDS.find(item => item.re.test(value));
    return hit ? hit.id(intensity) : null;
}

/**
 * Attaches SFX cues from the raw message to parsed segments as
 * `segment.sfx = [{id, at}]`. `at` is the cue's position in the line from 0 to
 * 1, or null for "the whole line" (loops) / "at the end" (one-shots).
 * A tag inside a line applies at that point. A tag after a line on the same
 * raw line applies at its end. Any other tag applies from the start of the
 * next line, or at the end of the last one.
 * @param {object[]} segments parseCast output
 * @param {string} raw The message's raw text (chat[index].mes)
 * @param {{fallback?: boolean}} [options]
 */
export function attachSfx(segments, raw, { fallback = false } = {}) {
    const out = segments.map(segment => ({ ...segment }));
    if (!out.length || typeof raw !== 'string') return out;
    const flat = flatten(raw);
    const spans = [];
    let cursor = 0;
    for (const segment of out) {
        const needle = compact(segment.rawText ?? segment.text);
        const head = needle.slice(0, 24);
        const start = head ? flat.text.indexOf(head, cursor) : -1;
        if (start < 0) { spans.push(null); continue; }
        const full = flat.text.startsWith(needle, start) ? needle.length : head.length;
        spans.push({ start, end: start + full });
        cursor = start + full;
    }
    const add = (index, id, at) => {
        const list = out[index].sfx ??= [];
        if (list.length < MAX_CUES) list.push({ id, at: at === null ? null : Math.round(at * 1000) / 1000 });
    };
    const matched = spans.map((span, index) => (span ? index : -1)).filter(index => index >= 0);
    if (flat.tags.length) {
        for (const tag of flat.tags) {
            if (!matched.length) { add(0, tag.id, null); continue; }
            const inside = matched.find(index => spans[index].start < tag.at && tag.at < spans[index].end);
            if (inside !== undefined) {
                const { start, end } = spans[inside];
                add(inside, tag.id, (tag.at - start) / (end - start));
                continue;
            }
            const before = matched.filter(index => spans[index].end <= tag.at).at(-1);
            const after = matched.find(index => spans[index].start >= tag.at);
            if (before !== undefined && (after === undefined || flat.lines[spans[before].end - 1] === tag.line)) add(before, tag.id, 1);
            else add(after ?? before, tag.id, after === undefined ? 1 : 0);
        }
    } else if (fallback) {
        // No tags anywhere: guess from the line and the narration right before it.
        let previous = 0;
        for (const index of matched) {
            const context = flat.text.slice(previous, spans[index].end);
            previous = spans[index].end;
            const id = keywordSfx(context);
            if (id) add(index, id, null);
        }
    }
    return out;
}

/**
 * Splits a segment's cues across the chunks one long line is sent as.
 * @param {{id: string, at: number|null}[]|undefined} cues
 * @param {string[]} parts
 * @param {(id: string) => boolean} isLoop
 */
export function splitSfx(cues, parts, isLoop = () => true) {
    const result = parts.map(() => []);
    if (!cues?.length || !parts.length) return result;
    const lengths = parts.map(part => Math.max(1, part.length));
    const total = lengths.reduce((a, b) => a + b, 0);
    for (const cue of cues) {
        if (cue.at === null) {
            if (isLoop(cue.id)) result.forEach(list => list.push({ ...cue }));
            else result.at(-1).push({ ...cue });
            continue;
        }
        let offset = cue.at * total;
        let index = 0;
        while (index < parts.length - 1 && offset > lengths[index]) offset -= lengths[index++];
        result[index].push({ id: cue.id, at: Math.round(Math.min(1, offset / lengths[index]) * 1000) / 1000 });
    }
    return result;
}
