import { DRAMA_TAGS, removeUnspoken, SYSTEM_BLOCK_TAGS } from './lib.js';
import { stripSfxTags } from './sfx.js';

export const QUOTES = { cn: ['“', '”'], en: ['"', '"'], jp: ['「', '」'], jpDouble: ['『', '』'] };
export const DEFAULT_CAPTURE = { cn: true, en: true, jp: true, jpDouble: true };
const DRAMA_TAG_RE = new RegExp(`</?(?:${DRAMA_TAGS.join('|')})>`, 'gi');
const INLINE_CUE_RE = / ?\[[^\[\]\n]{1,80}\](?!\()/g;

export function toDomText(text) {
    return stripSfxTags(String(text ?? ''))
        .replace(DRAMA_TAG_RE, '')
        .trim();
}

export function toPlainText(text) {
    return toDomText(text)
        .replace(INLINE_CUE_RE, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

export function nameKey(value) {
    return String(value ?? '').normalize('NFKC').trim().toLowerCase();
}

const NAME = /^\s*(?:\*\*|__)?([\p{L}\p{N}][\p{L}\p{N} .’'_-]{0,39}?)(?:\*\*|__)?\s*[:：](?!\/\/)\s*/u;

// A displayed paragraph or <br> can split a single quoted utterance.
function scriptLines(text) {
    // Parse all quote boundaries first, then apply the user's capture filter.
    // Disabled quote contents must never fall back to unquoted character speech.
    const pairs = Object.values(QUOTES);
    const result = [];
    let current = '', active = null, depth = 0;
    for (const line of text.split(/\r?\n/)) {
        // An unclosed quote must not swallow the next speaker or translation.
        if (active && NAME.test(line)) {
            result.push(current); current = ''; active = null; depth = 0;
        }
        current += (current ? ' ' : '') + line.trim();
        for (let i = 0; i < line.length; i++) {
            if (line[i - 1] === '\\') continue;
            if (!active) {
                active = pairs.find(([open]) => line[i] === open) ?? null;
                if (active) depth = 1;
            } else if (line[i] === active[1]) {
                if (--depth === 0) active = null;
            } else if (active[0] !== active[1] && line[i] === active[0]) depth++;
        }
        if (!active) { result.push(current); current = ''; }
    }
    if (current) result.push(current);
    return result;
}

export function quoteRanges(text, capture = DEFAULT_CAPTURE) {
    const pairs = Object.entries(QUOTES).filter(([key]) => capture[key]);
    const ranges = [];
    for (let index = 0; index < text.length; index++) {
        const selected = pairs.find(([, [open]]) => text[index] === open && (index === 0 || text[index - 1] !== '\\'));
        if (!selected) continue;
        const [kind, pair] = selected;
        let end = index + 1;
        let depth = 1;
        for (; end < text.length; end++) {
            if (text[end - 1] === '\\') continue;
            if (pair[0] !== pair[1] && text[end] === pair[0]) depth++;
            if (text[end] === pair[1] && --depth === 0) break;
        }
        if (end === text.length || !text.slice(index + 1, end).trim()) continue;
        ranges.push({ start: index + 1, end, text: text.slice(index + 1, end).trim(), kind });
        index = end;
    }
    return ranges;
}

// A delivery direction is a bracket block at the start of the line body or
// right before the quote: "乔克：[低声]「台词」" / "他顿了顿，[低声]「台词」".
// It belongs to the following line and is sent with it, never read as narration.
const DIRECTIVE_BLOCK = /\[[^\[\]\n]{1,80}\](?!\()/;
const DIRECTIVE_TAIL = /\[[^\[\]\n]{1,80}\](?!\()$/;
const INLINE_SPEAKER_ANY_RE = /\[\s*(?:(?:speaker|sp)\s*[:：]\s*|@\s*)([\p{L}\p{N}][\p{L}\p{N} .’'_-]{0,39}?)\s*(?:[|｜]\s*([^\[\]\n]*?))?\s*\]|\[\s*([\p{L}\p{N}][\p{L}\p{N} .’'_-]{0,39}?)\s*[|｜]\s*([^\[\]\n]*?)\s*\]/giu;

export function extractInlineSpeaker(text) {
    const source = String(text ?? '');
    let foundSpeaker = null;
    INLINE_SPEAKER_ANY_RE.lastIndex = 0;
    const cleaned = source.replace(INLINE_SPEAKER_ANY_RE, (_full, expName, expCue, pipeName, pipeCue) => {
        const spk = (expName ?? pipeName ?? '').trim();
        const cue = (expCue ?? pipeCue ?? '').trim();
        if (spk && !foundSpeaker) foundSpeaker = spk;
        return cue ? `[${cue}]` : '';
    });
    if (!foundSpeaker) return { speaker: null, text: source };
    const normalized = cleaned.replace(/[ \t]{2,}/g, ' ').trim();
    return {
        speaker: foundSpeaker,
        text: normalized,
    };
}

function splitDirective(text) {
    const head = [];
    const tail = [];
    let rest = text;
    for (;;) {
        const trimmed = rest.replace(/^\s+/, '');
        const match = DIRECTIVE_BLOCK.exec(trimmed);
        if (!match || match.index !== 0) break;
        head.push(match[0]);
        rest = trimmed.slice(match[0].length);
    }
    for (;;) {
        const trimmed = rest.replace(/\s+$/, '');
        const match = DIRECTIVE_TAIL.exec(trimmed);
        if (!match) break;
        tail.unshift(match[0]);
        rest = trimmed.slice(0, match.index);
    }
    return { directive: [...head, ...tail].join(' '), remaining: rest.trim() };
}

function splitLeadingDirectives(text) {
    const head = [];
    let rest = text;
    for (;;) {
        const trimmed = rest.replace(/^\s+/, '');
        const match = DIRECTIVE_BLOCK.exec(trimmed);
        if (!match || match.index !== 0) break;
        head.push(match[0]);
        rest = trimmed.slice(match[0].length);
    }
    return { directive: head.join(' '), remaining: rest.trim() };
}

export function parseCast(text, settings = {}) {
    const capture = settings.capture ?? DEFAULT_CAPTURE;
    const mode = settings.mode ?? 'all';
    const clean = removeUnspoken(text, { extraTags: SYSTEM_BLOCK_TAGS });
    const segments = [];
    const pushSegment = segment => {
        const rawSource = segment.rawText ?? segment.text;
        segments.push({
            ...segment,
            domText: toDomText(rawSource),
            plainText: toPlainText(segment.text),
        });
    };
    let translating = false;
    let pendingSpeaker = null;
    for (const line of scriptLines(clean)) {
        if (!line.trim()) continue;
        const label = NAME.exec(line);
        const namedSpeaker = label?.[1]?.trim() ?? null;
        if (label && /^(译文|翻译|中文译文|中文翻译|translation)$/iu.test(nameKey(namedSpeaker))) {
            translating = true; pendingSpeaker = null;
            continue;
        }
        if (label) translating = false;
        if (translating) continue;
        const speaker = namedSpeaker ?? pendingSpeaker;
        pendingSpeaker = null;
        const narration = speaker === null || ['旁白', 'narrator'].includes(nameKey(speaker));
        const body = line.slice(label?.[0].length ?? 0).trim();
        if (!body) { pendingSpeaker = speaker; continue; }
        const quotes = quoteRanges(body);
        if (quotes.length) {
            let offset = 0;
            for (let qi = 0; qi < quotes.length; qi++) {
                const quote = quotes[qi];
                const before = body.slice(offset, quote.start - 1).trim();
                const { directive, remaining } = splitDirective(before);
                if (remaining && mode === 'all') pushSegment({ speaker: null, narration: true, text: remaining, clickable: false });
                let trailingDirective = '';
                let nextOffset = quote.end + 1;
                const nextQuote = quotes[qi + 1];
                const gap = body.slice(nextOffset, nextQuote ? nextQuote.start - 1 : body.length);
                const leadingAfter = splitLeadingDirectives(gap);
                if (leadingAfter.directive && (!nextQuote || leadingAfter.remaining)) {
                    trailingDirective = leadingAfter.directive;
                    const consumedLength = gap.length - leadingAfter.remaining.length;
                    nextOffset += consumedLength;
                }
                if (capture[quote.kind]) {
                    const fromDirective = extractInlineSpeaker(directive);
                    const fromQuote = extractInlineSpeaker(quote.text);
                    const resolvedSpeaker = fromQuote.speaker ?? fromDirective.speaker ?? speaker;
                    const cleanDirective = fromDirective.speaker ? fromDirective.text : directive;
                    const cleanQuoteText = fromQuote.speaker ? fromQuote.text : quote.text;
                    if (cleanQuoteText.trim()) {
                        const dialogue = {
                            speaker: resolvedSpeaker,
                            narration: false,
                            text: cleanQuoteText,
                            rawText: quote.text,
                            clickable: true,
                        };
                        if (cleanDirective) dialogue.directive = cleanDirective;
                        if (trailingDirective) dialogue.trailingDirective = trailingDirective;
                        pushSegment(dialogue);
                    }
                }
                offset = nextOffset;
            }
            const after = body.slice(offset).trim();
            if (after && mode === 'all') pushSegment({ speaker: null, narration: true, text: after, clickable: false });
        } else if (!Object.values(QUOTES).flat().some(mark => body.includes(mark))) {
            const fromBody = extractInlineSpeaker(body);
            const resolvedSpeaker = fromBody.speaker ?? speaker;
            const resolvedNarration = resolvedSpeaker === null || ['旁白', 'narrator'].includes(nameKey(resolvedSpeaker));
            const cleanBody = fromBody.speaker ? fromBody.text : body;
            if (cleanBody.trim() && (mode === 'all' || (mode === 'labels' && !resolvedNarration))) {
                // Explicit narration/label playback may include unquoted text, while
                // only selected quote interiors ever receive dialogue click targets.
                pushSegment({ speaker: resolvedSpeaker, narration: resolvedNarration, text: cleanBody, rawText: body, clickable: false });
            }
        }
    }
    return segments;
}

function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function voiceGroups(catalog = []) {
    const map = new Map();
    for (const item of catalog ?? []) {
        const groupName = typeof item?.group === 'string' ? item.group.trim() : '';
        if (!groupName) continue;
        const key = nameKey(groupName);
        if (!key) continue;
        if (!map.has(key)) map.set(key, { key, group: groupName, items: [] });
        map.get(key).items.push(item);
    }
    const groups = [];
    for (const entry of map.values()) {
        if (entry.items.length < 2) continue;
        const primary = entry.items[0];
        const genericKeys = new Set([
            entry.key,
            nameKey(primary.id),
            nameKey(primary.label),
            ...(primary.aliases ?? []).map(nameKey).filter(Boolean),
        ]);
        const variantKeyMap = new Map();
        for (let idx = 1; idx < entry.items.length; idx++) {
            const item = entry.items[idx];
            for (const raw of [item.id, item.label, ...(item.aliases ?? [])]) {
                const k = nameKey(raw);
                if (k && !genericKeys.has(k) && !variantKeyMap.has(k)) {
                    variantKeyMap.set(k, item.id);
                }
            }
        }
        const allKeys = new Set([...genericKeys, ...variantKeyMap.keys()]);
        groups.push({
            key: entry.key,
            group: entry.group,
            genericKeys,
            variantKeyMap,
            allKeys,
            variants: entry.items.map((item, idx) => ({
                id: item.id,
                label: item.label,
                variant: (typeof item.variant === 'string' && item.variant.trim()) ? item.variant.trim() : item.label,
                themeKeywords: Array.isArray(item.theme_keywords)
                    ? item.theme_keywords.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim())
                    : [],
                isPrimary: idx === 0,
            })),
        });
    }
    return groups;
}

export function matchVoiceGroup(rawName, groups = []) {
    const k = nameKey(rawName);
    if (!k || !groups.length) return null;
    for (const g of groups) {
        if (g.genericKeys.has(k)) return { group: g, explicitVariantId: null };
        if (g.variantKeyMap.has(k)) return { group: g, explicitVariantId: g.variantKeyMap.get(k) };
    }
    // Fuzzy match decorated card names like "九尾妖狐·阿狸", "阿狸（现代篇）", or "Ahri - Fox"
    for (const g of groups) {
        for (const gk of g.genericKeys) {
            if (gk.length < 2) continue;
            if (/^[a-z0-9_ -]+$/.test(gk)) {
                if (gk.length >= 3 && new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(gk)}(?:$|[^a-z0-9])`).test(k)) {
                    return { group: g, explicitVariantId: null };
                }
            } else if (k.includes(gk)) {
                return { group: g, explicitVariantId: null };
            }
        }
    }
    return null;
}

export function resolveGroupVariant(groupObj, settings = {}, explicitVariantId = null) {
    const validIds = new Set(groupObj.variants.map(v => v.id));
    const belongsToGroup = rawName => {
        const nk = nameKey(rawName);
        if (!nk) return false;
        if (groupObj.allKeys ? groupObj.allKeys.has(nk) : groupObj.genericKeys.has(nk)) return true;
        return Boolean(matchVoiceGroup(nk, [groupObj]));
    };
    for (const [name, value] of Object.entries(settings.bindings ?? {})) {
        if (!belongsToGroup(name)) continue;
        if (value === '__muted__') return { voice: null, reason: '已静音', scope: 'chat' };
        if (validIds.has(value)) return { voice: value, reason: '当前聊天绑定', scope: 'chat' };
    }
    if (settings.voiceMap) {
        for (const [name, value] of Object.entries(settings.voiceMap)) {
            if (!belongsToGroup(name)) continue;
            if (value === 'disabled') return { voice: null, reason: '酒馆静音', scope: 'host' };
        }
    }
    if (explicitVariantId && validIds.has(explicitVariantId)) {
        return { voice: explicitVariantId, reason: '预设别名', scope: 'explicit' };
    }
    const autoMatched = contextSkinMatch(groupObj, settings.contextText);
    if (autoMatched) return { voice: autoMatched.id, reason: '卡面皮肤匹配', scope: 'context' };
    const pinned = settings.variantDefaults?.[groupObj.key];
    if (validIds.has(pinned)) return { voice: pinned, reason: '默认皮肤预设', scope: 'default' };
    // Ignore SillyTavern initVoiceMap's automatic primary assignment (variants[0].id),
    // while still honoring a deliberate non-primary host voiceMap choice when nothing else was set.
    if (settings.voiceMap) {
        const primaryId = groupObj.variants[0]?.id;
        for (const [name, value] of Object.entries(settings.voiceMap)) {
            if (!belongsToGroup(name)) continue;
            if (validIds.has(value) && value !== primaryId) {
                return { voice: value, reason: '酒馆角色绑定', scope: 'host' };
            }
        }
    }
    return { voice: groupObj.variants[0].id, reason: '预设别名', scope: 'base' };
}

/**
 * The first skin whose theme keyword appears in the character card text.
 * @returns {{id: string, keyword: string} | null}
 */
export function contextSkinMatch(groupObj, contextText = '') {
    const text = typeof contextText === 'string' ? contextText.toLowerCase() : '';
    if (!text) return null;
    for (const variant of groupObj.variants) {
        const keyword = variant.themeKeywords.find(kw => text.includes(kw.toLowerCase()));
        if (keyword) return { id: variant.id, keyword };
    }
    return null;
}

export const SKIN_SCOPE_LABELS = Object.freeze({
    chat: '手动选择',
    explicit: '台词指定',
    context: '卡面匹配',
    default: '默认皮肤',
    host: '酒馆绑定',
    base: '原皮',
});

/**
 * Everything the skin capsule shows for one multi-skin character.
 * `lineUses` counts resolved lines of this floor that play a different skin
 * than the capsule selection, e.g. lines spoken as "星守阿狸".
 * @param {object} groupObj Entry from voiceGroups()
 * @param {object} settings bindingSettings()
 * @param {{voice?: string|null}[]} segments Resolved turns of the current floor
 */
export function describeSkinGroup(groupObj, settings = {}, segments = []) {
    const resolved = resolveGroupVariant(groupObj, settings);
    const ids = new Set(groupObj.variants.map(v => v.id));
    const pinned = settings.variantDefaults?.[groupObj.key];
    const lineUses = {};
    for (const segment of segments ?? []) {
        const voice = segment?.voice;
        if (!voice || !ids.has(voice) || voice === resolved.voice) continue;
        lineUses[voice] = (lineUses[voice] ?? 0) + 1;
    }
    return {
        voice: resolved.voice,
        scope: resolved.scope,
        label: resolved.voice ? SKIN_SCOPE_LABELS[resolved.scope] ?? resolved.reason : resolved.reason,
        defaultId: ids.has(pinned) ? pinned : groupObj.variants[0]?.id ?? null,
        auto: contextSkinMatch(groupObj, settings.contextText),
        lineUses,
    };
}

export function resolveCastVoice(segment, settings, catalog, hostVoice = '') {
    const explicitKey = nameKey(segment.speaker);
    const contextName = !explicitKey && !segment.narration
        ? (settings.characterName ?? (typeof globalThis.SillyTavern !== 'undefined' ? globalThis.SillyTavern?.getContext?.()?.name2 : ''))
        : '';
    const key = explicitKey || nameKey(contextName);
    const available = id => catalog.some(item => item.id === id);
    const groups = voiceGroups(catalog);
    const binding = key && Object.entries(settings.bindings ?? {}).find(([name]) => nameKey(name) === key)?.[1];
    if (binding === '__muted__') return { voice: null, reason: '已静音' };
    if (available(binding)) return { voice: binding, reason: '当前聊天绑定' };
    if (key && settings.voiceMap) {
        const hostBinding = Object.entries(settings.voiceMap).find(([name]) => nameKey(name) === key)?.[1];
        if (hostBinding === 'disabled') return { voice: null, reason: '酒馆静音' };
    }
    if (key && groups.length) {
        const hit = matchVoiceGroup(key, groups);
        if (hit) {
            const resolved = resolveGroupVariant(hit.group, settings, hit.explicitVariantId);
            const reason = (resolved.scope === 'base' || resolved.scope === 'explicit') && !explicitKey
                ? '当前角色匹配' : resolved.reason;
            return { voice: resolved.voice, reason };
        }
    }
    if (key && settings.voiceMap) {
        const hostBinding = Object.entries(settings.voiceMap).find(([name]) => nameKey(name) === key)?.[1];
        if (available(hostBinding)) return { voice: hostBinding, reason: '酒馆角色绑定' };
    }
    const match = key && catalog.find(item =>
        (item.aliases ?? []).some(alias => nameKey(alias) === key) || nameKey(item.label) === key);
    if (match) return { voice: match.id, reason: explicitKey ? '预设别名' : '当前角色匹配' };
    if (segment.narration && available(settings.narrator)) return { voice: settings.narrator, reason: '旁白音色' };
    if (!segment.speaker && !segment.narration && available(hostVoice)) {
        const hostGroup = groups.find(g => g.variants.some(v => v.id === hostVoice));
        if (hostGroup) {
            const resolved = resolveGroupVariant(hostGroup, settings);
            return { voice: resolved.voice, reason: resolved.scope === 'base' ? '消息音色' : resolved.reason };
        }
        return { voice: hostVoice, reason: '消息音色' };
    }
    const fallbackId = available(settings.defaultVoice) ? settings.defaultVoice : catalog[0]?.id ?? null;
    if (fallbackId && groups.length) {
        const fallbackGroup = groups.find(g => g.variants.some(v => v.id === fallbackId));
        if (fallbackGroup) {
            const resolved = resolveGroupVariant(fallbackGroup, settings);
            if (resolved.scope === 'chat' || (resolved.scope === 'default' && fallbackId === fallbackGroup.variants[0]?.id)) {
                return { voice: resolved.voice, reason: resolved.reason };
            }
        }
    }
    return { voice: fallbackId, reason: '默认音色' };
}
