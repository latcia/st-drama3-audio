import assert from 'node:assert/strict';
import test from 'node:test';
import { describeSkinGroup, parseCast, resolveCastVoice, voiceGroups } from '../parser.js';

const catalog = [
    { id: 'ahri', label: '阿狸', group: '阿狸', variant: '原皮', aliases: ['阿狸', '九尾妖狐'] },
    {
        id: 'ahri_spirit_blossom', label: '灵魂莲华阿狸', group: '阿狸', variant: '灵魂莲华',
        aliases: ['灵魂莲华阿狸'], theme_keywords: ['灵魂莲华', '灵花祭'],
    },
    {
        id: 'ahri_star_guardian', label: '星之守护者阿狸', group: '阿狸', variant: '星之守护者',
        aliases: ['星之守护者阿狸', '星守阿狸'], theme_keywords: ['星之守护者', '星守'],
    },
    { id: 'jok', label: 'jok', aliases: ['jok'] },
];
const [ahri] = voiceGroups(catalog);
const resolveAll = (text, settings) => parseCast(text, { mode: 'labels' })
    .map(segment => ({ ...segment, ...resolveCastVoice(segment, settings, catalog) }));

test('capsule reports lines that play a different skin than its selection', () => {
    const turns = resolveAll('阿狸：你好呀。\n星守阿狸：两个我？\n星守阿狸：有意思。', {});
    const view = describeSkinGroup(ahri, {}, turns);
    assert.equal(view.voice, 'ahri');
    assert.deepEqual(view.lineUses, { ahri_star_guardian: 2 });
});

test('a manual selection overrides explicit skin lines, so nothing is reported', () => {
    const settings = { bindings: { 阿狸: 'ahri_spirit_blossom' } };
    const turns = resolveAll('阿狸：你好呀。\n星守阿狸：两个我？', settings);
    const view = describeSkinGroup(ahri, settings, turns);
    assert.equal(view.voice, 'ahri_spirit_blossom');
    assert.equal(view.label, '手动选择');
    assert.deepEqual(view.lineUses, {});
});

test('capsule labels name every source, including host bindings and the base skin', () => {
    assert.equal(describeSkinGroup(ahri, {}).label, '原皮');
    assert.equal(describeSkinGroup(ahri, { variantDefaults: { 阿狸: 'ahri_star_guardian' } }).label, '默认皮肤');
    assert.equal(describeSkinGroup(ahri, { voiceMap: { 阿狸: 'ahri_spirit_blossom' } }).label, '酒馆绑定');
    const auto = describeSkinGroup(ahri, { contextText: '节日限定：灵花祭的夜晚' });
    assert.equal(auto.label, '卡面匹配');
    assert.deepEqual(auto.auto, { id: 'ahri_spirit_blossom', keyword: '灵花祭' });
});

test('default skin falls back to the primary skin and ignores unknown pins', () => {
    assert.equal(describeSkinGroup(ahri, {}).defaultId, 'ahri');
    assert.equal(describeSkinGroup(ahri, { variantDefaults: { 阿狸: 'missing' } }).defaultId, 'ahri');
    assert.equal(describeSkinGroup(ahri, { variantDefaults: { 阿狸: 'ahri_star_guardian' } }).defaultId, 'ahri_star_guardian');
});
