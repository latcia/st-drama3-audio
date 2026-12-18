import { activeMessageIndex, activeProvider, mountPanel, playMessage, playPoint } from './panel.js';
import { messageText, visibleNode, displayed, bindMessageContent, visibleText } from './readable.js';

let mounted = false;

/**
 * Match parsed clickable dialogue segments against visible DOM text nodes.
 * Prefers exact part.text; falls back to non-empty part.plainText when display
 * regex hides voice cues or angle tags. Keeps exact occurrence parity to avoid
 * mis-attaching onto unrelated prose.
 * @param {{data: string}[]} nodes
 * @param {object[]} ranges
 */
export function matchDisplayNodes(nodes, ranges) {
    const byNode = new Map();
    if (!nodes.length || !ranges.length) return byNode;

    let fullText = '';
    const nodeSpans = [];
    for (const node of nodes) {
        const data = String(node?.data ?? '');
        const start = fullText.length;
        fullText += data;
        nodeSpans.push({ node, start, end: fullText.length });
    }
    if (!fullText) return byNode;

    const occupied = [];
    const findHits = needle => {
        const hits = [];
        const step = Math.max(1, needle.length);
        for (let at = fullText.indexOf(needle); at >= 0; at = fullText.indexOf(needle, at + step)) {
            const end = at + needle.length;
            if (occupied.some(span => at < span.end && end > span.start)) continue;
            hits.push({ start: at, end });
        }
        return hits;
    };
    const commit = (parts, hits) => {
        hits.forEach(({ start, end }, index) => {
            occupied.push({ start, end });
            for (const seg of nodeSpans) {
                if (seg.end <= start || seg.start >= end) continue;
                const localStart = Math.max(0, start - seg.start);
                const localEnd = Math.min(seg.end - seg.start, end - seg.start);
                if (localEnd <= localStart) continue;
                if (!byNode.has(seg.node)) byNode.set(seg.node, []);
                byNode.get(seg.node).push({
                    at: localStart,
                    needle: seg.node.data.slice(localStart, localEnd),
                    part: parts[index],
                });
            }
        });
    };

    const runPass = (items, getNeedle) => {
        const groups = new Map();
        const passthrough = [];
        for (const part of items) {
            const needle = getNeedle(part);
            if (!needle) {
                passthrough.push(part);
                continue;
            }
            if (!groups.has(needle)) groups.set(needle, []);
            groups.get(needle).push(part);
        }
        const remaining = [...passthrough];
        for (const [needle, parts] of groups) {
            const hits = findHits(needle);
            if (hits.length === parts.length) commit(parts, hits);
            else remaining.push(...parts);
        }
        return remaining;
    };

    let unmatched = runPass(ranges, part => String(part.rawText ?? part.text ?? '').trim());
    unmatched = runPass(unmatched, part => {
        const raw = String(part.rawText ?? part.text ?? '').trim();
        const dom = String(part.domText ?? '').trim();
        return dom && dom !== raw ? dom : '';
    });
    runPass(unmatched, part => {
        const raw = String(part.rawText ?? part.text ?? '').trim();
        const dom = String(part.domText ?? '').trim();
        const plain = String(part.plainText ?? '').trim();
        return plain && plain !== raw && plain !== dom ? plain : '';
    });

    return byNode;
}

function updateMessageButtonState(button, mesid) {
    const playing = activeMessageIndex() === Number(mesid);
    button.dataset.d3Playing = playing ? 'true' : 'false';
    button.textContent = playing ? '■ 停止配音' : '▶ 播放本楼';
    button.title = playing ? '停止本楼配音' : '播放本楼全部台词并定位到配音台';
    button.setAttribute('aria-pressed', String(playing));
}

function attachMessageButton(mesElement, mesid) {
    if (!mesElement) return null;
    const message = SillyTavern.getContext().chat?.[mesid];
    if (!message || message.is_system || message.is_user || typeof message.mes !== 'string' || !message.mes.trim()) {
        return null;
    }
    const bar = mesElement.querySelector('.extraMesButtons') || mesElement.querySelector('.mes_buttons');
    if (!bar) return null;
    const existing = bar.querySelector('.d3-mes-play');
    if (existing) existing.remove();
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'd3-mes-play mes_button interactable';
    button.dataset.d3Mesid = String(mesid);
    updateMessageButtonState(button, mesid);
    button.addEventListener('click', event => {
        event.stopPropagation();
        playMessage(mesid, button);
    });
    bar.prepend(button);
    return () => button.remove();
}

function syncAllMessageButtons() {
    for (const button of document.querySelectorAll('.d3-mes-play[data-d3-mesid]')) {
        updateMessageButtonState(button, Number(button.dataset.d3Mesid));
    }
}

function decorate(content, mesid) {
    const mesElement = content?.closest?.('.mes') ?? null;
    const removeHeaderBtn = attachMessageButton(mesElement, mesid);
    const created = [];
    if (displayed(content)) {
        const owner = activeProvider();
        const message = SillyTavern.getContext().chat?.[mesid];
        if (owner && message && !message.is_system && !message.is_user && typeof message.mes === 'string') {
            const raw = messageText(mesid);
            // Dialogue becomes clickable; other spoken parts get a plain span so
            // playback can light them up by partIndex.
            const ranges = owner.parse(raw, raw).filter(part => part.clickable || part.text?.trim());
            if (ranges.length) {
                const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
                    acceptNode(node) {
                        return !visibleNode(node, content) || node.parentElement?.closest('a, button, code, pre, script, style, textarea, iframe, [hidden]')
                            ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
                    },
                });
                const nodes = [];
                while (walker.nextNode()) nodes.push(walker.currentNode);
                const byNode = matchDisplayNodes(nodes, ranges);
                for (const [node, matches] of byNode) {
                    matches.sort((a, b) => a.at - b.at || b.needle.length - a.needle.length);
                    const text = node.data;
                    const fragment = document.createDocumentFragment();
                    let offset = 0;
                    for (const match of matches) {
                        if (match.at < offset) continue;
                        fragment.append(text.slice(offset, match.at));
                        if (!match.part.clickable) {
                            const span = document.createElement('span');
                            span.className = 'd3-read';
                            span.dataset.d3Part = String(match.part.partIndex);
                            span.textContent = match.needle;
                            fragment.append(span);
                            created.push(span);
                            offset = match.at + match.needle.length;
                            continue;
                        }
                        const button = document.createElement('button');
                        button.type = 'button';
                        button.className = 'd3-inline';
                        button.dataset.d3Line = '';
                        button.dataset.d3Part = String(match.part.partIndex);
                        button.title = '点击播放这句 · Alt + 点击换 Seed 重配';
                        button.textContent = match.needle;
                        button.addEventListener('click', event => {
                            event.stopPropagation();
                            if (SillyTavern.getContext().chat?.[mesid] === message && message.mes === raw) {
                                playPoint(match.part, button, { reroll: event.altKey, mesid });
                            }
                        });
                        fragment.append(button);
                        created.push(button);
                        offset = match.at + match.needle.length;
                    }
                    fragment.append(text.slice(offset));
                    node.replaceWith(fragment);
                }
            }
        }
    }
    return () => {
        removeHeaderBtn?.();
        for (const button of created) {
            const parent = button.parentNode;
            button.replaceWith(document.createTextNode(button.textContent));
            parent?.normalize();
        }
    };
}

export function mountSurface() {
    if (mounted) return;
    mounted = true;
    mountPanel();
    document.addEventListener('d3-playback-message', syncAllMessageButtons);
    const api = window.__TAURITAVERN__?.api?.chatSurface;
    if (api?.isManagedOwnershipRequired?.()) {
        try {
            if (api.protocolVersion !== 1) return;
            const mountedContent = new Map();
            const redraw = () => {
                for (const entry of mountedContent.values()) {
                    entry.cleanup?.();
                    entry.cleanup = decorate(entry.content, entry.id);
                }
            };
            api.registerParticipant({
                id: 'drama3-cast/dialogue', protocolVersion: 1,
                didCommitContent: ({ content, mesid }) => {
                    const release = bindMessageContent(Number(mesid), content);
                    const entry = { content, id: Number(mesid), cleanup: decorate(content, Number(mesid)) };
                    mountedContent.set(content, entry);
                    return () => { entry.cleanup?.(); release(); mountedContent.delete(content); };
                },
            });
            document.addEventListener('d3-cast-provider', redraw);
            document.addEventListener('d3-cast-capture', redraw);
        } catch (error) {
            console.warn('[Drama 3 Cast] Managed decoration unavailable. Use the dialogue list.', error);
        }
        return;
    }
    const chat = document.getElementById('chat');
    if (!chat) return;
    const tracked = new WeakMap();
    function scan(element, force = false) {
        let changed = false;
        for (const message of element.matches?.('.mes') ? [element] : element.querySelectorAll?.('.mes') ?? []) {
            const content = [...message.querySelectorAll('.mes_text')].find(node => displayed(node));
            if (!content || !message.hasAttribute('mesid')) continue;
            const id = Number(message.getAttribute('mesid'));
            const raw = messageText(id);
            const displayText = visibleText(content);
            const old = tracked.get(content);
            if (old?.raw === raw && old.displayed === displayText && !force) continue;
            old?.cleanup?.();
            tracked.set(content, { raw, displayed: displayText, cleanup: decorate(content, id) });
            changed = true;
        }
        if (changed) document.dispatchEvent(new Event('d3-display'));
    }
    let refreshFrame;
    const observer = new MutationObserver(() => {
        if (!refreshFrame) refreshFrame = requestAnimationFrame(() => { refreshFrame = null; scan(chat); });
    });
    observer.observe(chat, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'style', 'class'] });
    document.addEventListener('d3-cast-provider', () => scan(chat, true));
    document.addEventListener('d3-cast-capture', () => scan(chat, true));
    scan(chat);
    window.addEventListener('pagehide', () => {
        observer.disconnect();
        cancelAnimationFrame(refreshFrame);
        document.removeEventListener('d3-playback-message', syncAllMessageButtons);
    }, { once: true });
}
