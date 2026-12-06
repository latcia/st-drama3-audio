import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCast } from '../parser.js';
import { removeUnspoken } from '../lib.js';
import { attachSfx, extractSfx, keywordSfx, sfxSettings, splitSfx, stripSfxTags } from '../sfx.js';

const settings = { mode: 'quotes', capture: { cn: true, en: true, jp: true, jpDouble: true } };
// What SillyTavern shows: the sanitizer drops the unknown <sfx> element.
const display = raw => stripSfxTags(raw);
const cues = (raw, options) => attachSfx(parseCast(display(raw), settings), raw, options).map(part => part.sfx ?? []);

test('tag syntax is parsed in its common spellings and never reaches Drama 3 text', () => {
    const raw = 'a<sfx id="slap_fast"/>b<SFX id=\'cum_short\'>c<sfx id=bed_creak_slow></sfx>d';
    assert.deepEqual(extractSfx(raw).map(tag => tag.id), ['slap_fast', 'cum_short', 'bed_creak_slow']);
    assert.equal(stripSfxTags(raw), 'abcd');
    // Even if a host shows the literal tag, the speech text drops it.
    assert.equal(removeUnspoken('「啊<sfx id="slap_fast"/>嗯」'), '「啊嗯」');
    assert.deepEqual(parseCast('坎特蕾拉：<sfx id="slap_fast"/>「[moaning] 啊……」', settings).map(p => p.text), ['[moaning] 啊……']);
});

test('a tag before a line applies from its start, inside a line at its position, after it at its end', () => {
    const raw = [
        '旁白：他加快了节奏。',
        '坎特蕾拉：<sfx id="slap_fast"/>「啊……不要停……」',
        '乔克：「再来一次吗？」<sfx id="cum_short"/>',
        '坎特蕾拉：「好<sfx id="sheets_rustle"/>喜欢」',
    ].join('\n');
    assert.deepEqual(cues(raw), [
        [{ id: 'slap_fast', at: 0 }],
        [{ id: 'cum_short', at: 1 }],
        [{ id: 'sheets_rustle', at: 0.333 }],
    ]);
});

test('a tag in narration skipped by quote-only mode moves to the next line, or the last one at the end', () => {
    const raw = '他猛地撞了进去<sfx id="slap_wet_fast"/>\n坎特蕾拉：「啊♡」\n她瘫软下来。<sfx id="cum_long"/>';
    assert.deepEqual(cues(raw), [[{ id: 'slap_wet_fast', at: 0 }, { id: 'cum_long', at: 1 }]]);
});

test('markdown and line breaks in the raw message still match the displayed line', () => {
    const raw = '**坎特蕾拉**：<sfx id="slap_wet_medium"/>「波の音……\n*聞こえる*？」';
    assert.deepEqual(cues(raw), [[{ id: 'slap_wet_medium', at: 0 }]]);
});

test('no tags and no fallback leaves segments untouched; keyword fallback is opt-in', () => {
    const raw = '旁白：他越来越快地撞击着，啪啪作响。\n坎特蕾拉：「啊……」';
    assert.deepEqual(cues(raw), [[]]);
    assert.deepEqual(cues(raw, { fallback: true }), [[{ id: 'slap_fast', at: null }]]);
    assert.equal(keywordSfx('慢慢地抽插，水声咕啾'), 'slap_wet_medium');
    assert.equal(keywordSfx('你好'), null);
});

test('settings default off and clamp the gain', () => {
    assert.deepEqual(sfxSettings(undefined), { enabled: false, gainDb: 0, fallback: false, mode: 'fixed' });
    assert.deepEqual(sfxSettings({ enabled: true, gainDb: 99, mode: 'random' }), { enabled: true, gainDb: 12, fallback: false, mode: 'random' });
    assert.equal(sfxSettings({ mode: 'weird' }).mode, 'fixed');
});

test('cues follow a long line split into request chunks', () => {
    const parts = ['aaaa', 'bbbb'];
    assert.deepEqual(splitSfx([{ id: 'slap_fast', at: null }, { id: 'cum_short', at: null }, { id: 'x', at: 0.75 }], parts,
        id => id !== 'cum_short'), [[{ id: 'slap_fast', at: null }], [{ id: 'slap_fast', at: null }, { id: 'cum_short', at: null }, { id: 'x', at: 0.5 }]]);
});
