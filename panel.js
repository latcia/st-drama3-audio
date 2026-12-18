import { CastPlayer } from './player.js';
import { clampSampling, DEFAULT_SAMPLING, SAMPLING_PRESETS } from './lib.js';
import { QUOTES, describeSkinGroup, matchVoiceGroup, nameKey, resolveGroupVariant, voiceGroups } from './parser.js';
import { SubmissionQueue } from './submission.js';
import { movableDock } from './dock.js';
import { messageText } from './readable.js';
import { applyTheme, currentTheme, cycleTheme, highlightEnabled, initAppearance, setHighlight, themeLabel } from './theme.js';

let provider = null;
let root;
let player;
let submissions;
let queue = [];
let nextIndex = 0;
let selectedIndex = null;
let playingMesid = null;
let queueMesid = null;
const reading = { mesid: null, part: null };
let savedReference;
let voiceLoad = 0;
let editorDirty = false;
let savingVoice = false;
const worldbookUrl = new URL('./drama3-worldbook.json', import.meta.url).href;
const sfxWorldbookUrl = new URL('./worldbook/drama3_sfx_worldbook.json', import.meta.url).href;
const $ = id => root?.querySelector('#d3_' + id);
const value = id => $(id).value;
const status = message => { if ($('status')) $('status').textContent = message; };
const connection = message => { $('connection_status').textContent = message; };
const button = (label, action) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.onclick = action;
    return element;
};
const safe = action => async event => {
    try { await action(event); } catch (error) { status(error.message || String(error)); }
};

export const activeProvider = () => provider;
export const activeMessageIndex = () => playingMesid;

function setPlayingMessage(mesid) {
    const next = mesid === null || mesid === undefined ? null : Number(mesid);
    if (playingMesid === next) return;
    playingMesid = next;
    document.dispatchEvent(new Event('d3-playback-message'));
}

function clearReading() {
    reading.mesid = null;
    reading.part = null;
    for (const element of document.querySelectorAll('[data-d3-reading], [data-d3-read]')) {
        delete element.dataset.d3Reading;
        delete element.dataset.d3Read;
    }
}

/** Light up the chat text and list row of the turn that just started playing. */
function markReading(mesid, turn) {
    if (!Number.isInteger(turn?.partIndex)) return;
    reading.mesid = Number(mesid);
    reading.part = turn.partIndex;
    for (const element of document.querySelectorAll(`.mes[mesid="${reading.mesid}"] [data-d3-part]`)) {
        const part = Number(element.dataset.d3Part);
        if (part === reading.part) element.dataset.d3Reading = '';
        else delete element.dataset.d3Reading;
        if (part < reading.part) element.dataset.d3Read = 'done';
        else delete element.dataset.d3Read;
    }
    if (currentTargetIndex() !== reading.mesid) return;
    for (const row of root?.querySelectorAll('#d3_lines > div') ?? []) {
        if (Number(row.dataset.d3Part) === reading.part) row.dataset.d3Reading = '';
        else delete row.dataset.d3Reading;
    }
}

export function connectPanel(next) {
    if (provider !== next) {
        player?.stop();
        submissions?.clear();
        queue = [];
        nextIndex = 0;
        selectedIndex = null;
        setPlayingMessage(null);
        if (root) {
            $('edit_voice').value = '';
            savedReference = null;
            editorDirty = false;
            voiceLoad++;
            for (const id of ['voice_id', 'label', 'aliases', 'transcript', 'audio']) $(id).value = '';
            $('voice_id').readOnly = false;
            renderReference();
        }
    }
    provider = next;
    if (root?.open && next) sync();
    document.dispatchEvent(new Event('d3-cast-provider'));
}

export function mountPanel() {
    if (root) return;
    initAppearance();
    const dock = document.createElement('div');
    dock.className = 'd3-dock';
    dock.innerHTML = `
      <div class="d3-float-status" role="status" aria-atomic="true">
        <strong></strong><small></small>
      </div>
      <button type="button" class="d3-float" aria-label="打开 Drama 3 配音台" aria-haspopup="dialog">
        <span class="d3-float-wave" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
      </button>`;
    const float = dock.querySelector('button');
    const floatStatus = dock.querySelector('.d3-float-status');
    float.title = '点击打开，拖动调整位置';
    root = document.createElement('dialog');
    root.className = 'd3-console';
    root.setAttribute('aria-labelledby', 'd3_title');
    root.innerHTML = `
      <header class="d3-header">
        <div class="d3-brand"><span class="d3-brand-mark" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
          <div><small>DRAMA 3 CAST</small><h2 id="d3_title">多角色配音台</h2></div></div>
        <div class="d3-header-actions"><p id="d3_status" role="status" class="d3-status">等待操作</p>
          <button type="button" id="d3_theme" class="d3-icon-button" aria-label="切换外观">◐</button>
          <button type="button" id="d3_close" class="d3-icon-button" aria-label="关闭">×</button></div>
      </header>
      <div class="d3-body">
      <nav aria-label="配音设置" class="d3-tabs">
        <button data-tab="play">播放</button>
        <button data-tab="voices">角色与音色</button>
        <button data-tab="capture">台词识别</button>
        <button data-tab="connection">连接与外观</button>
      </nav>
      <div class="d3-content">
      <section data-page="play">
        <div class="d3-floor-nav">
          <button type="button" id="d3_floor_prev" aria-label="上一楼">‹</button>
          <span id="d3_floor_label" class="d3-floor-label">跟随最新楼</span>
          <button type="button" id="d3_floor_next" aria-label="下一楼">›</button>
          <button type="button" id="d3_floor_latest">回到最新</button>
        </div>
        <p id="d3_source_status" class="d3-help" role="status"></p>
        <div id="d3_play_skins" class="d3-skin-groups" hidden></div>
        <div class="d3-section-heading"><h4>台词</h4><small>点击试听 · ↻ 换 Seed 重配</small></div>
        <div id="d3_lines" class="d3-lines"></div>
        <details class="d3-fold">
          <summary>播放方式</summary>
          <div class="d3-fold-body">
            <label>整轮播放方式<select id="d3_playback"><option value="segments">分段队列（逐句实时流式）</option><option value="stream">整场流式（单请求连读）</option></select></label>
            <label class="d3-check"><input id="d3_autoStreamPlay" type="checkbox">正文生成后自动流式播放（秒出声）</label>
            <p class="d3-help">正文高亮只在分段队列模式下生效。</p>
          </div>
        </details>
        <details class="d3-fold">
          <summary>生成参数<small id="d3_sampling_summary"></small></summary>
          <div class="d3-fold-body">
            <div class="d3-presets">
              <button type="button" data-preset="steady">稳健清晰</button>
              <button type="button" data-preset="natural">自然灵动</button>
              <button type="button" data-preset="expressive">高张力演出</button>
            </div>
            <div class="d3-grid d3-grid-3">
              <label>Temperature<input id="d3_temperature" type="number" min="0.1" max="2" step="0.02" value="0.95"></label>
              <label>Top P<input id="d3_topP" type="number" min="0.05" max="1" step="0.01" value="0.90"></label>
              <label>Top K<input id="d3_topK" type="number" min="0" max="32768" step="1" value="4097"></label>
            </div>
            <p class="d3-help">Top K 填 4097 表示不截断。</p>
            <div class="d3-actions"><button type="button" id="d3_clear_cache">清空音频缓存</button></div>
          </div>
        </details>
        <details class="d3-fold" id="d3_submit_fold">
          <summary>分段提交<small><kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>D</kbd></small></summary>
          <div class="d3-fold-body">
            <div class="d3-submit-options">
              <label class="d3-check"><input id="d3_autoSubmit" type="checkbox">正文生成后自动提交</label>
              <label class="d3-check"><input id="d3_submitAutoplay" type="checkbox">返回后自动播放</label>
            </div>
            <label>提交范围<select id="d3_submitScope"><option value="dialogue">仅台词（按已选引号）</option><option value="full">全文（旁白与台词）</option></select></label>
            <div class="d3-actions"><button type="button" id="d3_submit" aria-keyshortcuts="Alt+Shift+D">提交当前楼层</button><button type="button" id="d3_submit_stop">停止提交</button></div>
            <p class="d3-help">逐段生成，返回一段就可以听一段。每条结果旁支持换 Seed 重配。</p>
            <div id="d3_results" class="d3-results"></div>
          </div>
        </details>
      </section>
      <section data-page="voices" hidden>
        <div class="d3-page-heading"><h3>角色与音色</h3><p>设置默认音色、聊天分配和音色预设。</p></div>
        <div class="d3-voice-layout">
        <div class="d3-card d3-preset-card">
        <h4>音色预设</h4>
        <div class="d3-actions"><button type="button" id="d3_refresh_voices">刷新音色库</button><button type="button" id="d3_reload_voice">重新载入所选</button></div>
        <p id="d3_sync_status" class="d3-help" role="status">连接后同步服务端预设。编辑中的内容不会被自动覆盖。</p>
        <label>选择预设<select id="d3_edit_voice"></select></label>
        <div class="d3-grid"><label>音色 ID<input id="d3_voice_id" maxlength="64" placeholder="cantarella"></label>
        <label>显示名<input id="d3_label" maxlength="80" placeholder="坎特蕾拉"></label></div>
        <label>捕获角色名<input id="d3_aliases" placeholder="坎特蕾拉，Cantarella"></label>
        <div class="d3-reference">
          <div class="d3-reference-info">
            <span class="d3-reference-tag" id="d3_reference_tag">参考音频</span>
            <strong id="d3_filename">尚未选择音频</strong>
          </div>
          <div class="d3-reference-actions">
            <input id="d3_audio" type="file" accept="audio/*,.wav,.mp3,.flac,.m4a,.ogg" hidden>
            <button type="button" id="d3_pick_audio">选择文件</button>
            <button type="button" id="d3_preview_reference" disabled>试听原声</button>
          </div>
        </div>
        <label>参考音频对应文字<textarea id="d3_transcript" rows="3" placeholder="填入参考音频里实际说的话"></textarea></label>
        <div class="d3-actions d3-preset-actions"><button id="d3_save_voice">保存预设</button><button id="d3_preview_voice">试听合成效果</button></div>
        </div>
        <div class="d3-card d3-assign-card">
        <h4>角色分配</h4>
        <div id="d3_skin_groups" class="d3-skin-groups" hidden></div>
        <label>全局默认音色<select id="d3_defaultVoice"></select></label>
        <label>旁白音色<select id="d3_narrator"></select></label>
        <label>当前聊天手动绑定 <small>每行填写 角色名 = 音色ID。填写 muted 可静音。</small>
          <textarea id="d3_bindings" rows="3" placeholder="乔克 = jok"></textarea></label>
        <button id="d3_save_bindings">保存分配</button>
        </div></div>
      </section>
      <section data-page="capture" hidden>
        <div class="d3-page-heading"><h3>台词识别</h3><p>选择朗读范围和可识别的引号。</p></div>
        <div class="d3-card">
        <label>识别范围<select id="d3_mode"><option value="all">角色台词和旁白</option><option value="labels">只读角色标签行</option><option value="quotes">只读选定引号内</option></select></label>
        <div id="d3_quotes" class="d3-actions"></div>
        <p class="d3-help">只有已勾选引号里的台词会加下划线。译文、翻译行不参与配音；旁白是否朗读由识别范围决定。</p>
        <label class="d3-check"><input id="d3_cues" type="checkbox">保留 Drama 3 表演提示</label>
        </div>
        <div class="d3-section-heading"><h4>配音世界书</h4></div>
        <div class="d3-card">
        <p class="d3-help">世界书采用段内无感嵌入规则：台词直接融入正文大段，无需单独换行，引号内开头用「[角色名 | English voice cue] 台词」（普通句用「[@角色名] 台词」）匹配音色与声学指令；兼容传统「角色名: 「台词」」。</p>
        <a id="d3_worldbook" download="Drama 3 融合配音世界书 v6.json">下载世界书</a>
        </div>
        <div class="d3-section-heading"><h4>预存音效</h4></div>
        <div class="d3-card">
        <label class="d3-check"><input id="d3_sfxEnabled" type="checkbox">启用音效库（回复里的 &lt;sfx id="…"/&gt; 标签）</label>
        <label>音效音量偏移 <small>dB，0 = 比人声低 6dB</small><input id="d3_sfxGain" type="number" min="-30" max="12" step="1" value="0"></label>
        <label>音效选择方式<select id="d3_sfxMode"><option value="fixed">固定首位（一直用排第一的最佳版本）</option><option value="random">随机（同类同档、在随机池里的版本中随机挑）</option></select></label>
        <label class="d3-check"><input id="d3_sfxFallback" type="checkbox">没有标签时按关键词猜音效（实验，默认关）</label>
        <div class="d3-actions"><button type="button" id="d3_sfx_refresh">刷新音效库</button>
        <a id="d3_sfx_worldbook" download="Drama 3 音效标签.json">下载音效世界书</a>
        <a id="d3_sfx_listen" target="_blank" rel="noopener">打开音效库试听页</a></div>
        <p id="d3_sfx_status" class="d3-help" role="status">音效库状态：未读取</p>
        <p class="d3-help">音效在服务端混到人声下方。分段队列、点读、分段提交和宿主朗读会混入；整场流式不混音效。</p>
        </div>
      </section>
      <section data-page="connection" hidden>
        <div class="d3-page-heading"><h3>连接与外观</h3><p>配置合成服务，再试听一句验证播放。</p></div>
        <div class="d3-card">
        <label>API 基础地址<input id="d3_endpoint" type="url" placeholder="http://127.0.0.1:8036"></label>
        <div class="d3-grid"><label>合成密钥<input id="d3_key" type="password" autocomplete="off"></label>
        <label>音色管理密钥<input id="d3_admin" type="password" autocomplete="off"></label></div>
        <p class="d3-help">密钥按 API 地址保存在本机，重启后自动恢复。远程地址用 HTTPS。</p>
        <div class="d3-actions"><button id="d3_connect">保存并测试连接</button><button id="d3_test">试听一句</button><button type="button" id="d3_clear_keys">清除此地址的密钥</button></div>
        <p id="d3_connection_status" role="status"></p>
        </div>
        <div class="d3-section-heading"><h4>外观</h4><small>只保存在这台设备</small></div>
        <div class="d3-card">
          <div class="d3-theme-choices" role="group" aria-label="主题">
            <button type="button" data-theme-choice="minimal">极简暗色</button>
            <button type="button" data-theme-choice="studio">录音棚</button>
            <button type="button" data-theme-choice="paper">纸本</button>
          </div>
          <label class="d3-check"><input id="d3_highlight" type="checkbox">播放时在正文高亮正在读的句子</label>
        </div>
      </section>
      </div></div>
      <footer class="d3-transport">
        <div class="d3-now"><strong id="d3_now_text">等待操作</strong><small id="d3_now_detail"></small></div>
        <div class="d3-transport-actions">
          <button type="button" id="d3_continue" title="从上次停下的那句继续分段播放">续播</button>
          <button type="button" id="d3_pause" disabled>暂停</button>
          <button type="button" id="d3_stop" disabled>停止</button>
          <button type="button" id="d3_play" class="d3-primary">播放本楼</button>
        </div>
      </footer>`;
    document.body.append(dock, root);
    const cleanupDock = movableDock(dock, float, openPanel);
    let activeTrigger;
    let hideStatus;
    const showPlaybackState = (phase, text, detail = '') => {
        status(text);
        root.dataset.phase = phase;
        dock.dataset.phase = phase;
        $('now_text').textContent = phase === 'error' ? '配音失败' : text;
        $('now_detail').textContent = phase === 'error' ? text : detail;
        floatStatus.querySelector('strong').textContent = phase === 'error' ? '配音失败' : text;
        floatStatus.querySelector('small').textContent = phase === 'error' ? text : detail;
        float.title = text;
        clearTimeout(hideStatus);
        if (!['waiting', 'playing', 'paused'].includes(phase)) {
            hideStatus = setTimeout(() => { delete dock.dataset.phase; }, phase === 'error' ? 6500 : 2200);
        }
    };
    player = new CastPlayer((phase, text, detail, trigger) => {
        if (phase === 'waiting') submissions.pauseAudio();
        const busy = ['waiting', 'playing', 'paused'].includes(phase);
        if (activeTrigger && (activeTrigger !== trigger || !busy)) {
            delete activeTrigger.dataset.d3State;
            activeTrigger.removeAttribute('aria-busy');
        }
        activeTrigger = busy ? trigger : null;
        if (!busy) {
            setPlayingMessage(null);
            clearReading();
        }
        if (activeTrigger) {
            activeTrigger.dataset.d3State = phase;
            activeTrigger.setAttribute('aria-busy', String(phase === 'waiting'));
        }
        $('preview_reference').textContent = activeTrigger === $('preview_reference') ? '停止原声' : '试听原声';
        $('pause').disabled = phase !== 'playing' && phase !== 'paused';
        $('pause').textContent = phase === 'paused' ? '继续' : '暂停';
        $('stop').disabled = !busy;
        showPlaybackState(phase, text, detail);
    });
    submissions = new SubmissionQueue($('results'), (phase, text, detail) => {
        if (!player.job) showPlaybackState(phase, text, detail);
    }, () => player.stop(), () => !player.job);
    $('worldbook').href = worldbookUrl;
    $('sfx_worldbook').href = sfxWorldbookUrl;
    $('sfxEnabled').onchange = () => {
        if (!provider) return;
        provider.settings.sfx.enabled = $('sfxEnabled').checked;
        changed();
        if (provider.settings.sfx.enabled) refreshSfxStatus();
    };
    $('sfxFallback').onchange = () => {
        if (!provider) return;
        provider.settings.sfx.fallback = $('sfxFallback').checked;
        changed();
    };
    $('sfxGain').onchange = () => {
        if (!provider) return;
        const gain = Math.round(Number(value('sfxGain')));
        provider.settings.sfx.gainDb = Number.isFinite(gain) ? Math.max(-30, Math.min(12, gain)) : 0;
        $('sfxGain').value = provider.settings.sfx.gainDb;
        provider.audioCache.clear();
        provider.save();
    };
    $('sfx_refresh').onclick = () => refreshSfxStatus();
    $('sfxMode').onchange = () => {
        if (!provider) return;
        provider.settings.sfx.mode = value('sfxMode') === 'random' ? 'random' : 'fixed';
        provider.save();
    };
    $('close').onclick = () => root.close();
    const syncAppearance = () => {
        const theme = currentTheme();
        for (const choice of root.querySelectorAll('[data-theme-choice]')) {
            choice.setAttribute('aria-pressed', String(choice.dataset.themeChoice === theme));
        }
        $('theme').title = '外观：' + themeLabel(theme) + '（点击切换）';
        $('highlight').checked = highlightEnabled();
    };
    $('theme').onclick = () => { cycleTheme(); syncAppearance(); status('外观：' + themeLabel(currentTheme())); };
    for (const choice of root.querySelectorAll('[data-theme-choice]')) {
        choice.onclick = () => { applyTheme(choice.dataset.themeChoice); syncAppearance(); };
    }
    $('highlight').onchange = () => setHighlight($('highlight').checked);
    syncAppearance();
    root.addEventListener('click', event => {
        if (!event.target.closest?.('.d3-skin-menu, .d3-skin-actions')) closeSkinMenu();
    });
    root.addEventListener('close', closeSkinMenu);
    root.addEventListener('click', event => {
        if (event.target === root) {
            const box = root.getBoundingClientRect();
            if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) root.close();
        }
    });
    for (const tab of root.querySelectorAll('[data-tab]')) tab.onclick = () => show(tab.dataset.tab);
    for (const [key, pair] of Object.entries(QUOTES)) {
        const label = document.createElement('label');
        label.className = 'd3-check';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.dataset.quote = key;
        checkbox.onchange = () => { if (provider) { provider.settings.capture[key] = checkbox.checked; changed(); } };
        label.append(checkbox, pair.join('…'));
        $('quotes').append(label);
    }
    for (const id of ['mode', 'playback', 'defaultVoice', 'narrator', 'cues', 'autoStreamPlay', 'autoSubmit', 'submitScope', 'submitAutoplay']) {
        $(id).onchange = () => {
            if (!provider) return;
            provider.settings[id] = $(id).type === 'checkbox' ? $(id).checked : value(id);
            if (id === 'autoStreamPlay' && provider.settings.autoStreamPlay && provider.settings.autoSubmit) {
                provider.settings.autoSubmit = false;
                $('autoSubmit').checked = false;
            } else if (id === 'autoSubmit' && provider.settings.autoSubmit && provider.settings.autoStreamPlay) {
                provider.settings.autoStreamPlay = false;
                $('autoStreamPlay').checked = false;
            }
            if (id === 'autoStreamPlay' || id === 'autoSubmit' || id.startsWith('submit')) provider.save();
            else changed();
        };
    }
    $('connect').onclick = safe(async () => {
        provider.configure(value('endpoint'), value('key'), value('admin'));
        const started = performance.now();
        connection('正在检查连接…');
        try {
            await provider.refresh();
            await provider.refreshHostMap();
            renderVoices();
            renderLines();
            connection('连接正常 · ' + provider.catalog.length + ' 个音色 · ' + Math.round(performance.now() - started) + ' ms');
        } catch (error) { connection(error.message); }
    });
    $('endpoint').oninput = () => {
        let keys = { key: '', admin: '' };
        try { keys = provider.credentials(value('endpoint')); } catch { /* Address may be incomplete while typing. */ }
        $('key').value = keys.key; $('admin').value = keys.admin;
    };
    $('clear_keys').onclick = safe(() => {
        provider.clearCredentials(value('endpoint'));
        $('key').value = ''; $('admin').value = '';
        player.stop(); submissions.stop();
        connection('已清除此地址保存在本机的两把密钥。');
    });
    $('edit_voice').onchange = safe(loadVoice);
    $('reload_voice').onclick = safe(loadVoice);
    $('refresh_voices').onclick = safe(async () => {
        await provider.refresh(); renderVoices(); renderLines();
        $('sync_status').textContent = '已刷新服务端音色库。若要放弃当前编辑并读取最新内容，点「重新载入所选」。';
    });
    for (const id of ['voice_id', 'label', 'aliases', 'transcript', 'audio']) {
        $(id).addEventListener('input', () => { editorDirty = true; });
    }
    const catalogChanged = event => {
        if (event.detail.provider !== provider) return;
        renderVoices();
        if (root.open) renderLines();
        const selected = provider.catalog.find(item => item.id === value('edit_voice'));
        const stale = savedReference && selected && savedReference.metadata_version !== selected.metadata_version;
        $('sync_status').textContent = stale
            ? '另一端更新了当前预设。你的编辑已保留，请重新载入后合并修改。'
            : '音色库已同步 · ' + provider.catalog.length + ' 个音色';
    };
    document.addEventListener('d3-catalog', catalogChanged);
    const displayChanged = () => { if (root.open && provider) renderLines(); };
    document.addEventListener('d3-display', displayChanged);
    $('pick_audio').onclick = () => $('audio').click();
    $('audio').onchange = () => {
        stopReference();
        renderReference();
    };
    $('preview_reference').onclick = safe(previewReference);
    root.addEventListener('close', stopReference);
    $('save_voice').onclick = safe(saveVoice);
    $('save_bindings').onclick = safe(saveBindings);
    $('preview_voice').onclick = safe(() => previewVoice(value('edit_voice')));
    $('test').onclick = safe(async () => {
        await previewVoice(provider.settings.defaultVoice);
    });
    $('play').onclick = safe(() => playText());
    $('submit').onclick = submitTarget;
    $('submit_stop').onclick = () => submissions.stop();
    $('continue').onclick = safe(async () => {
        if (nextIndex >= queue.length) return status('暂无可续播的台词。');
        return playQueue(queue, 'segments', nextIndex, { mesid: queueMesid });
    });
    $('pause').onclick = () => player.togglePause();
    $('stop').onclick = () => player.stop();

    for (const presetBtn of root.querySelectorAll('[data-preset]')) {
        presetBtn.onclick = () => {
            if (!provider) return;
            const preset = SAMPLING_PRESETS[presetBtn.dataset.preset];
            if (!preset) return;
            provider.settings.temperature = preset.temperature;
            provider.settings.topP = preset.topP;
            provider.settings.topK = preset.topK;
            syncSamplingUi();
            provider.save();
            status(`已切换参数档位：${preset.label}（T=${preset.temperature} / P=${preset.topP} / K=${preset.topK}）`);
        };
    }
    $('temperature').onchange = () => {
        if (!provider) return;
        provider.settings.temperature = clampSampling(value('temperature'), 0.1, 2.0, DEFAULT_SAMPLING.temperature);
        syncSamplingUi();
        provider.save();
    };
    $('topP').onchange = () => {
        if (!provider) return;
        provider.settings.topP = clampSampling(value('topP'), 0.05, 1.0, DEFAULT_SAMPLING.topP);
        syncSamplingUi();
        provider.save();
    };
    $('topK').onchange = () => {
        if (!provider) return;
        const k = Math.round(Number(value('topK')));
        provider.settings.topK = Number.isFinite(k) && k >= 0 && k <= 32768 ? k : DEFAULT_SAMPLING.topK;
        syncSamplingUi();
        provider.save();
    };
    $('clear_cache').onclick = safe(async () => {
        if (!ensureProvider()) return;
        await provider.clearAudioCache();
        status('已清空本地与持久化音频缓存');
    });

    $('floor_prev').onclick = () => stepFloor(-1);
    $('floor_next').onclick = () => stepFloor(1);
    $('floor_latest').onclick = () => {
        selectedIndex = null;
        renderLines();
    };

    const { eventSource, eventTypes } = SillyTavern.getContext();
    const extractMesid = arg => {
        if (typeof arg === 'number' && Number.isInteger(arg)) return arg;
        if (typeof arg === 'string' && /^\d+$/.test(arg)) return Number(arg);
        if (arg && typeof arg === 'object') {
            const candidate = arg.messageId ?? arg.mesid ?? arg.id ?? arg.index;
            if (Number.isInteger(Number(candidate))) return Number(candidate);
        }
        return null;
    };
    const handlers = [];
    if (eventTypes?.CHAT_CHANGED) {
        handlers.push([eventTypes.CHAT_CHANGED, () => {
            player.stop();
            queue = [];
            nextIndex = 0;
            selectedIndex = null;
            setPlayingMessage(null);
            submissions.clear();
            if (root.open) syncIfReady();
        }]);
    }
    for (const name of ['MESSAGE_SWIPED', 'MESSAGE_UPDATED', 'MESSAGE_EDITED', 'MESSAGE_DELETED']) {
        const event = eventTypes?.[name];
        if (!event) continue;
        handlers.push([event, arg => {
            const mesid = extractMesid(arg);
            const message = mesid !== null ? SillyTavern.getContext().chat?.[mesid] : null;
            if (name === 'MESSAGE_DELETED' || mesid === null || playingMesid === mesid || currentTargetIndex() === mesid) {
                player.stop();
                queue = [];
                nextIndex = 0;
            }
            if (name === 'MESSAGE_DELETED' && selectedIndex !== null && (mesid === null || selectedIndex >= mesid)) {
                selectedIndex = null;
            }
            submissions.invalidateMessage(mesid, message);
            if (root.open) syncIfReady();
            document.dispatchEvent(new Event('d3-cast-capture'));
        }]);
    }
    const receivedEvent = eventTypes?.CHARACTER_MESSAGE_RENDERED ?? eventTypes?.MESSAGE_RECEIVED;
    if (receivedEvent) {
        let generationStopped = false;
        if (eventTypes.GENERATION_STARTED) handlers.push([eventTypes.GENERATION_STARTED, (_type, _options, dryRun) => {
            if (!dryRun) generationStopped = false;
        }]);
        if (eventTypes.GENERATION_STOPPED) handlers.push([eventTypes.GENERATION_STOPPED, () => {
            generationStopped = true;
        }]);
        handlers.push([receivedEvent, (index, type) => {
            if (root.open) renderLines();
            if (generationStopped || !['normal', 'regenerate', 'swipe', 'continue', 'append', 'appendFinal'].includes(type)) return;
            const message = SillyTavern.getContext().chat?.[index];
            if (!isReply(message)) return;
            if (provider?.settings.autoStreamPlay) {
                playMessage(Number(index)).catch(error => status(error?.message || '自动流式播放失败'));
                return;
            }
            if (provider?.settings.autoSubmit) {
                try { submissions.submit(provider, message, Number(index), true); }
                catch (error) { status(error.message); }
            }
        }]);
    } else {
        $('autoStreamPlay').disabled = true;
        $('autoSubmit').disabled = true;
        $('autoSubmit').parentElement.title = '当前酒馆没有提供回复生成完成事件';
    }
    for (const [event, handler] of handlers) eventSource?.on(event, handler);
    const shortcut = event => {
        if (!provider || event.defaultPrevented || event.repeat || event.isComposing || event.code !== 'KeyD' ||
            !event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey ||
            event.target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable=false])')) return;
        event.preventDefault();
        submitTarget();
    };
    document.addEventListener('keydown', shortcut);
    window.addEventListener('pagehide', () => {
        for (const [event, handler] of handlers) eventSource?.removeListener(event, handler);
        document.removeEventListener('keydown', shortcut);
        submissions.clear();
        player.stop();
        clearTimeout(hideStatus);
        cleanupDock();
        document.removeEventListener('d3-catalog', catalogChanged);
        document.removeEventListener('d3-display', displayChanged);
    }, { once: true });
}

function syncIfReady() { if (provider) sync(); }

function renderSfxStatus(error) {
    const box = $('sfx_status');
    if (!box) return;
    const library = provider?.sfxLibrary;
    if (error) { box.textContent = '音效库读取失败：' + error; return; }
    if (!library) { box.textContent = '音效库状态：未读取（需更新并重启桥接）'; return; }
    const parts = ['已载入 ' + library.count + ' 个音效' + (library.clips ? '（' + library.clips + ' 条音频）' : '')];
    if (library.placeholders) parts.push(library.placeholders + ' 条为开发占位');
    if (library.path) parts.push(library.path);
    if (library.error) parts.push(library.error);
    box.textContent = parts.join(' · ');
    box.title = library.entries.map(entry => entry.id + (entry.variant ? '_' + entry.variant : '')
        + (entry.loop ? '' : '（单次）') + (entry.issue ? '（' + entry.issue + '）' : '')).join('\n');
    const flagged = library.entries.filter(entry => entry.issue).length;
    if (flagged) box.textContent += ' · ' + flagged + ' 条有已知问题（悬停查看）';
}

async function refreshSfxStatus() {
    if (!provider) return;
    const owner = provider;
    $('sfx_status').textContent = '正在读取音效库…';
    try {
        await owner.refreshSfx();
        if (owner === provider) renderSfxStatus();
    } catch (error) {
        if (owner === provider) renderSfxStatus(error.status === 404 ? '桥接版本过旧，请更新后重启' : error.message);
    }
}

function show(page) {
    if (page !== 'voices') stopReference();
    for (const section of root.querySelectorAll('[data-page]')) section.hidden = section.dataset.page !== page;
    for (const tab of root.querySelectorAll('[data-tab]')) tab.setAttribute('aria-pressed', String(tab.dataset.tab === page));
    root.querySelector('.d3-content').scrollTop = 0;
    if (page === 'play') renderLines();
}

function ensureProvider() {
    if (provider) return true;
    const select = document.getElementById('tts_provider');
    if (select && [...select.options].some(option => option.value === 'Drama 3 Cast (Local)')) {
        select.value = 'Drama 3 Cast (Local)';
        select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (!provider) status('请先在酒馆 TTS 设置中选择 Drama 3 Cast (Local)。');
    return !!provider;
}

export function openPanel() {
    mountPanel();
    if (!root.open) root.showModal();
    if (!ensureProvider()) return;
    sync();
    if (!provider.catalog.length) {
        show('connection');
        provider.checkReady().then(() => { renderVoices(); connection('连接正常'); }).catch(error => connection(error.message));
    } else {
        show('play');
        provider.refresh().catch(error => { $('sync_status').textContent = error.message; });
    }
}

function syncSamplingUi() {
    if (!root || !provider) return;
    const temp = provider.settings.temperature ?? DEFAULT_SAMPLING.temperature;
    const topP = provider.settings.topP ?? DEFAULT_SAMPLING.topP;
    const topK = provider.settings.topK ?? DEFAULT_SAMPLING.topK;
    $('temperature').value = String(temp);
    $('topP').value = String(topP);
    if ($('topK')) $('topK').value = String(topK);
    $('sampling_summary').textContent = `T ${temp} · P ${topP} · K ${topK}`;
    for (const presetBtn of root.querySelectorAll('[data-preset]')) {
        const preset = SAMPLING_PRESETS[presetBtn.dataset.preset];
        const active = preset && Math.abs(preset.temperature - temp) < 0.005 &&
            Math.abs(preset.topP - topP) < 0.005 && preset.topK === topK;
        presetBtn.setAttribute('aria-pressed', String(Boolean(active)));
    }
}

function sync() {
    const settings = provider.settings;
    for (const id of ['endpoint', 'mode', 'playback', 'submitScope']) $(id).value = settings[id];
    const keys = provider.credentials();
    $('key').value = keys.key;
    $('admin').value = keys.admin;
    for (const id of ['cues', 'autoStreamPlay', 'autoSubmit', 'submitAutoplay']) $(id).checked = Boolean(settings[id]);
    $('sfxEnabled').checked = settings.sfx.enabled;
    $('sfxFallback').checked = settings.sfx.fallback;
    $('sfxGain').value = settings.sfx.gainDb;
    $('sfxMode').value = settings.sfx.mode;
    syncSamplingUi();
    try { $('sfx_listen').href = new URL('/v1/sfx/listen', settings.endpoint).href; } catch { /* Endpoint is checked on connect. */ }
    if (settings.sfx.enabled && !provider.sfxLibrary) refreshSfxStatus();
    else renderSfxStatus();
    for (const checkbox of root.querySelectorAll('[data-quote]')) checkbox.checked = settings.capture[checkbox.dataset.quote];
    $('bindings').value = Object.entries(provider.bindingSettings().bindings).map(([name, id]) => name + ' = ' + (id === '__muted__' ? 'muted' : id)).join('\n');
    renderVoices();
    renderLines();
}

function syncBindingsField() {
    if (!root || !provider || !$('bindings')) return;
    $('bindings').value = Object.entries(provider.bindingSettings().bindings)
        .map(([name, id]) => name + ' = ' + (id === '__muted__' ? 'muted' : id))
        .join('\n');
}

function chooseSkin(group, variant) {
    player?.stop();
    provider.setChatVariant(group, variant.id);
    skinChanged(`「${group.group}」已切换为：${variant.variant}`);
}

function skinChanged(message) {
    syncBindingsField();
    renderLines();
    document.dispatchEvent(new Event('d3-cast-capture'));
    status(message);
}

function skinMark(className, text, title) {
    const mark = document.createElement('span');
    mark.className = className;
    mark.textContent = text;
    if (title) mark.title = title;
    mark.setAttribute('aria-hidden', 'true');
    return mark;
}

function buildSkinRow(group, settings, segments) {
    const view = describeSkinGroup(group, settings, segments);
    const row = document.createElement('div');
    row.className = 'd3-skin';
    row.dataset.scope = view.scope;

    const name = document.createElement('span');
    name.className = 'd3-skin-name';
    name.textContent = group.group;

    const options = document.createElement('div');
    options.className = 'd3-skin-options';
    options.setAttribute('role', 'group');
    options.setAttribute('aria-label', group.group + ' 的皮肤声线');
    for (const variant of group.variants) {
        const option = button('', () => chooseSkin(group, variant));
        option.className = 'd3-skin-option';
        option.setAttribute('aria-pressed', String(view.voice === variant.id));
        option.append(variant.variant);
        const notes = [];
        if (variant.id === view.defaultId) {
            option.append(skinMark('d3-skin-star', '★'));
            notes.push('默认皮肤');
        }
        if (view.auto?.id === variant.id) {
            option.append(skinMark('d3-skin-auto', '✦'));
            notes.push(`卡面出现「${view.auto.keyword}」`);
        }
        const uses = view.lineUses[variant.id];
        if (uses) {
            option.append(skinMark('d3-skin-uses', String(uses)));
            notes.push(`本楼有 ${uses} 句台词指定此皮肤`);
        }
        option.title = [...notes, '点击切换'].join(' · ');
        options.append(option);
    }

    const actions = document.createElement('div');
    actions.className = 'd3-skin-actions';
    if (view.scope === 'chat') {
        const reset = button('↺', () => {
            player?.stop();
            provider.setChatVariant(group, null);
            skinChanged(`「${group.group}」已恢复自动判定`);
        });
        reset.className = 'd3-icon-button';
        reset.title = '取消手动选择，恢复卡面匹配 / 默认皮肤';
        reset.setAttribute('aria-label', reset.title);
        actions.append(reset);
    }
    const more = button('⋯', event => {
        event.stopPropagation();
        openSkinMenu(group, more);
    });
    more.className = 'd3-icon-button';
    more.title = '试听各皮肤 / 设为默认';
    more.setAttribute('aria-label', group.group + '：' + more.title);
    more.setAttribute('aria-haspopup', 'menu');
    actions.append(more);

    const meta = document.createElement('p');
    meta.className = 'd3-skin-meta';
    const active = group.variants.find(v => v.id === view.voice);
    const parts = [];
    if (view.scope === 'chat') parts.push('手动选择 · 全局生效');
    else if (view.scope === 'context' && view.auto) parts.push(`✦ 卡面出现「${view.auto.keyword}」，自动使用${active?.variant ?? ''}`);
    else parts.push(view.label);
    const extra = Object.entries(view.lineUses)
        .map(([id, count]) => `${count} 句台词指定「${group.variants.find(v => v.id === id)?.variant ?? id}」`);
    if (extra.length) parts.push('另有 ' + extra.join('、'));
    meta.textContent = parts.join(' · ');
    // The pressed option already says "原皮 / 默认"; only explain other sources.
    meta.hidden = !extra.length && (view.scope === 'base' || view.scope === 'default');

    row.append(name, options, actions, meta);
    return row;
}

function closeSkinMenu() {
    root?.querySelector('.d3-skin-menu')?.remove();
}

function openSkinMenu(group, anchor) {
    const wasOpen = root.querySelector('.d3-skin-menu')?.dataset.group === group.key;
    closeSkinMenu();
    if (wasOpen) return;
    const view = describeSkinGroup(group, provider.bindingSettings());
    const menu = document.createElement('div');
    menu.className = 'd3-skin-menu';
    menu.dataset.group = group.key;
    menu.setAttribute('role', 'menu');
    for (const variant of group.variants) {
        const row = document.createElement('div');
        row.className = 'd3-skin-menu-row';
        const label = document.createElement('span');
        label.textContent = variant.variant;
        const listen = button('▶ 试听', event => {
            event.stopPropagation();
            previewVoice(variant.id).catch(error => status(error.message));
        });
        const isDefault = variant.id === view.defaultId;
        const pin = button(isDefault ? '★ 默认' : '☆ 设为默认', event => {
            event.stopPropagation();
            if (isDefault) return;
            player?.stop();
            provider.setVariantDefault(group, variant.id);
            closeSkinMenu();
            skinChanged(`已将「${group.group} · ${variant.variant}」设为默认皮肤`);
        });
        pin.dataset.on = String(isDefault);
        row.append(label, listen, pin);
        menu.append(row);
    }
    const tip = document.createElement('p');
    tip.textContent = '默认皮肤在没有手动选择、卡面也没匹配时使用。设为默认会同时取消手动选择。';
    menu.append(tip);
    root.append(menu);
    const box = root.getBoundingClientRect();
    const at = anchor.getBoundingClientRect();
    const width = menu.offsetWidth;
    menu.style.left = Math.max(8, Math.min(at.right - box.left - width, box.width - width - 8)) + 'px';
    const below = at.bottom - box.top + 6;
    menu.style.top = (below + menu.offsetHeight > box.height - 8 ? at.top - box.top - menu.offsetHeight - 6 : below) + 'px';
}

function renderSkinSwitchers(segments = []) {
    if (!root || !provider) return;
    closeSkinMenu();
    const fullBox = $('skin_groups');
    const playBox = $('play_skins');
    if (!fullBox || !playBox) return;
    fullBox.replaceChildren();
    playBox.replaceChildren();

    const groups = voiceGroups(provider.catalog);
    if (!groups.length) {
        fullBox.hidden = true;
        playBox.hidden = true;
        return;
    }

    const settings = provider.bindingSettings();
    const activeNames = [];
    const activeVoiceIds = new Set();
    if (settings.defaultVoice) activeVoiceIds.add(settings.defaultVoice);
    for (const seg of segments) {
        if (seg.speaker) activeNames.push(seg.speaker);
        if (seg.voice) activeVoiceIds.add(seg.voice);
    }
    const ctxName = typeof SillyTavern !== 'undefined' ? SillyTavern.getContext?.()?.name2 : '';
    if (ctxName) activeNames.push(ctxName);

    const isGroupActive = g =>
        activeNames.some(n => matchVoiceGroup(n, [g])?.group === g) ||
        g.variants.some(v => activeVoiceIds.has(v.id)) ||
        resolveGroupVariant(g, settings).scope === 'chat';
    const sortedGroups = [...groups].sort((a, b) => Number(isGroupActive(b)) - Number(isGroupActive(a)));

    const heading = (title, hint) => {
        const head = document.createElement('div');
        head.className = 'd3-skin-heading';
        const strong = document.createElement('h4');
        strong.textContent = title;
        const small = document.createElement('small');
        small.textContent = hint;
        head.append(strong, small);
        return head;
    };
    const legend = '★ 默认 · ✦ 卡面匹配 · 数字 = 台词指定';
    fullBox.append(heading('多皮肤声线', legend));
    for (const group of sortedGroups) fullBox.append(buildSkinRow(group, settings, segments));
    fullBox.hidden = false;

    const activeGroups = sortedGroups.filter(isGroupActive);
    playBox.hidden = !activeGroups.length;
    if (activeGroups.length) {
        playBox.append(heading('皮肤声线', legend));
        for (const group of activeGroups) playBox.append(buildSkinRow(group, settings, segments));
    }
}

function renderVoices() {
    if (!provider) return;
    for (const id of ['defaultVoice', 'narrator', 'edit_voice']) {
        const select = $(id);
        const old = id === 'edit_voice' ? select.value : provider.settings[id];
        select.replaceChildren();
        if (id !== 'defaultVoice') select.append(new Option(id === 'narrator' ? '跟随默认音色' : '新建预设', ''));
        for (const voice of provider.catalog) select.append(new Option(voice.label + ' · ' + voice.id, voice.id));
        if ([...select.options].some(option => option.value === old)) select.value = old;
    }
    renderSkinSwitchers();
}

function stopReference() {
    if (player?.job?.trigger === $('preview_reference')) player.stop();
}

function renderReference() {
    const file = $('audio').files[0];
    const filename = file?.name ?? savedReference?.filename;
    $('filename').textContent = filename || (savedReference ? '已保存的参考音频' : '尚未选择音频');
    $('filename').title = filename ?? '';
    $('reference_tag').textContent = file ? '待保存 · 参考音频' : savedReference ? '已保存 · 参考音频' : '参考音频';
    $('pick_audio').textContent = file || savedReference ? '更换文件' : '选择文件';
    $('preview_reference').disabled = !file && !savedReference;
}

async function loadVoice() {
    const load = ++voiceLoad;
    stopReference();
    savedReference = null;
    const id = value('edit_voice');
    const owner = provider;
    editorDirty = false;
    $('voice_id').value = id;
    $('voice_id').readOnly = !!id;
    $('audio').value = '';
    $('transcript').value = '';
    const voice = provider.catalog.find(item => item.id === id);
    $('label').value = voice?.label ?? '';
    $('aliases').value = (voice?.aliases ?? []).join('，');
    renderReference();
    if (id) {
        const result = await (await owner.request('/v1/voice-presets', { admin: true })).json();
        if (load !== voiceLoad || provider !== owner || id !== value('edit_voice')) return;
        savedReference = result.voices.find(item => item.id === id);
        if (!editorDirty) {
            $('transcript').value = savedReference?.text ?? '';
            $('label').value = savedReference?.label ?? voice?.label ?? '';
            $('aliases').value = (savedReference?.aliases ?? voice?.aliases ?? []).join('，');
        }
        renderReference();
    }
}

async function previewReference() {
    const trigger = $('preview_reference');
    if (player.job?.trigger === trigger) return player.stop();
    const file = $('audio').files[0];
    const preset = savedReference;
    const owner = provider;
    if (!file && !preset) return;
    await player.play(async function* (signal) {
        if (file) yield file;
        else yield await owner.request('/v1/voice-presets?audio=' + encodeURIComponent(preset.id), { admin: true, signal });
    }, 'wav', { waiting: '正在读取参考音频…', detail: file?.name ?? preset?.filename, trigger });
}

async function saveVoice() {
    if (savingVoice) return;
    const owner = provider;
    const generation = owner.connectionGeneration;
    if (!owner.presetVersioning) throw new Error('服务端需升级后才能安全保存多端预设，请先更新并重启桥接。');
    if (value('edit_voice') && !savedReference?.metadata_version) throw new Error('请先重新载入所选预设，再保存修改。');
    const body = { id: value('voice_id').trim(), label: value('label').trim(), text: value('transcript').trim(),
        aliases: value('aliases'), expected_version: savedReference?.metadata_version ?? null };
    const file = $('audio').files[0];
    savingVoice = true;
    const editorControls = ['save_voice', 'edit_voice', 'voice_id', 'label', 'aliases', 'transcript', 'audio', 'pick_audio', 'reload_voice'];
    for (const id of editorControls) $(id).disabled = true;
    try {
    let audio;
    if (file) {
        if (file.size > 8 * 1024 * 1024) throw new Error('参考音频最多 8 MiB。');
        const url = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
        audio = url.slice(url.indexOf(',') + 1);
    }
    if (owner !== provider || generation !== owner.connectionGeneration) throw new Error('连接已切换，请重新保存。');
    Object.assign(body, { audio, filename: file?.name });
    await owner.request('/v1/voice-presets', { admin: true, body });
    await owner.refresh();
    if (owner !== provider || generation !== owner.connectionGeneration) return;
    renderVoices();
    $('edit_voice').value = body.id;
    await loadVoice();
    status('音色预设已保存');
    } catch (error) {
        if (error.status === 409) {
            $('sync_status').textContent = error.message;
            owner.refresh().catch(() => {});
        }
        throw error;
    } finally {
        savingVoice = false;
        for (const id of editorControls) $(id).disabled = false;
    }
}

function saveBindings() {
    const bindings = Object.create(null);
    for (const line of value('bindings').split(/\n/)) {
        if (!line.trim()) continue;
        const [name, id, ...rest] = line.split('=').map(part => part.trim());
        if (!name || !id || rest.length || (id !== 'muted' && !provider.catalog.some(item => item.id === id))) {
            throw new Error('绑定格式应为 角色名 = 音色ID（或 muted）');
        }
        bindings[nameKey(name)] = id === 'muted' ? '__muted__' : id;
    }
    provider.setBindings(bindings);
    status('当前聊天的角色分配已保存');
    renderLines();
}

function changed() {
    provider.save();
    renderLines();
    document.dispatchEvent(new Event('d3-cast-capture'));
}

function isReply(message) {
    return message && !message.is_system && !message.is_user && typeof message.mes === 'string' && message.mes.trim();
}

function replyIndices() {
    const chat = SillyTavern.getContext().chat ?? [];
    const list = [];
    for (let i = 0; i < chat.length; i++) {
        if (isReply(chat[i])) list.push(i);
    }
    return list;
}

function currentTargetIndex() {
    const indices = replyIndices();
    if (!indices.length) return -1;
    if (selectedIndex !== null && indices.includes(selectedIndex)) return selectedIndex;
    selectedIndex = null;
    return indices[indices.length - 1];
}

function stepFloor(delta) {
    const indices = replyIndices();
    if (!indices.length) return;
    const current = currentTargetIndex();
    const pos = indices.indexOf(current);
    const nextPos = Math.max(0, Math.min(indices.length - 1, pos + delta));
    const nextIndexId = indices[nextPos];
    selectedIndex = nextPos === indices.length - 1 ? null : nextIndexId;
    renderLines();
}

function targetText() {
    const index = currentTargetIndex();
    return index >= 0 ? messageText(index) : '';
}

function submitTarget() {
    if (!ensureProvider()) return;
    const chat = SillyTavern.getContext().chat ?? [];
    const index = currentTargetIndex();
    if (index < 0) return status('当前聊天还没有可提交的回复。');
    $('submit_fold').open = true;
    try { submissions.submit(provider, chat[index], index, false); }
    catch (error) { status(error.message); }
}

function renderLines() {
    if (!root) return;
    const box = $('lines');
    box.replaceChildren();
    if (!provider) return;
    const indices = replyIndices();
    const index = currentTargetIndex();
    const pos = indices.indexOf(index);
    const isLatest = pos >= 0 && pos === indices.length - 1 && selectedIndex === null;
    $('floor_prev').disabled = pos <= 0;
    $('floor_next').disabled = pos < 0 || pos >= indices.length - 1;
    $('floor_latest').disabled = !indices.length || isLatest;
    $('floor_label').textContent = index < 0 ? '暂无回复楼层'
        : `第 ${index + 1} 楼` + (pos === indices.length - 1 ? '（最新）' : ` · 共 ${indices.length} 条回复`);

    const text = index >= 0 ? messageText(index) : '';
    const segments = text ? provider.turns(provider.parse(text, text)) : [];
    renderSkinSwitchers(segments);
    $('source_status').textContent = index < 0 ? '当前没有可读取的回复。'
        : `读取第 ${index + 1} 条回复原文 · ${text.length} 字 · ${segments.length} 段`;
    if (!segments.length && text.includes('「') && !provider.settings.capture.jp) {
        $('source_status').textContent += '。正文含「」，请在台词识别中启用「」。';
    }
    for (const segment of segments) {
        const line = button('', safe(event => playPoint(segment, event.currentTarget, { mesid: index })));
        line.className = 'd3-line-play';
        line.disabled = !segment.voice;
        const who = document.createElement('span');
        who.className = 'd3-line-who';
        who.textContent = segment.speaker ?? (segment.narration ? '旁白' : '对白');
        const said = document.createElement('span');
        said.className = 'd3-line-text';
        said.textContent = segment.text;
        line.append(who, said);
        line.setAttribute('aria-label', who.textContent + ' · ' + segment.text);
        const reroll = button('↻ 重配', safe(event => playPoint(segment, event.currentTarget, { reroll: true, mesid: index })));
        reroll.className = 'd3-reroll';
        reroll.title = '换随机 Seed 重新生成这句并覆盖缓存';
        reroll.disabled = !segment.voice;
        const controls = document.createElement('div');
        controls.className = 'd3-line-controls';
        controls.append(line, reroll);
        const row = document.createElement('div');
        row.dataset.d3Part = String(segment.partIndex);
        row.dataset.narration = String(Boolean(segment.narration));
        if (reading.mesid === index && reading.part === segment.partIndex) row.dataset.d3Reading = '';
        const label = document.createElement('small');
        label.textContent = (segment.voice ?? '静音') + ' · ' + segment.reason
            + (segment.sfx?.length ? ' · 音效 ' + segment.sfx.map(cue => cue.id).join('、') : '');
        row.append(controls, label);
        box.append(row);
    }
}

async function playQueue(turns, mode, start = 0, options = {}) {
    const owner = provider;
    const { reroll = false, mesid = null, ...playOptions } = options;
    queue = turns;
    queueMesid = mesid;
    nextIndex = start;
    setPlayingMessage(mesid);
    clearReading();
    if (mode === 'stream') {
        await player.play(async function* (signal) {
            yield await owner.speech(turns.slice(start), { stream: true, signal });
        }, 'stream', { detail: '整轮流式 · ' + turns.length + ' 段', ...playOptions });
    } else {
        await player.play(async function* (signal, setDetail) {
            for (let index = start; index < turns.length; index++) {
                if (signal.aborted) return;
                if (turns.length > 1) setDetail('分段流式 ' + (index + 1) + ' / ' + turns.length);
                const item = await owner.speechPlayable([turns[index]], {
                    signal,
                    reroll: reroll && turns.length === 1,
                    preferStream: true,
                });
                yield {
                    response: item.response,
                    stream: item.stream,
                    complete: () => { nextIndex = index + 1; },
                    onStart: mesid === null ? undefined : () => markReading(mesid, turns[index]),
                    onStreamComplete: item.cacheKey
                        ? wavBlob => owner.storeCachedAudio(item.cacheKey, wavBlob)
                        : null,
                };
            }
        }, 'wav', playOptions);
    }
}

export async function playMessage(mesid, trigger = null) {
    const target = Number(mesid);
    if (player?.job && playingMesid === target) {
        player.stop();
        return;
    }
    mountPanel();
    if (!ensureProvider()) { openPanel(); return; }
    try {
        if (!provider.catalog.length) await provider.checkReady();
    } catch (error) {
        status(error.message || '请先到连接与外观页刷新音色。');
        openPanel();
        return;
    }
    const indices = replyIndices();
    selectedIndex = indices.length && target === indices[indices.length - 1] ? null : target;
    if (root?.open) renderLines();
    const raw = messageText(target);
    if (!raw.trim()) return status(`第 ${target + 1} 楼没有可读取的正文。`);
    const turns = provider.turns(provider.parse(raw, raw)).filter(turn => turn.voice && turn.text);
    if (!turns.length) return status(`第 ${target + 1} 楼没有可朗读台词。`);
    await playQueue(turns, provider.settings.playback, 0, {
        trigger,
        mesid: target,
        detail: `第 ${target + 1} 楼 · ${turns.length} 段`,
    });
}

export async function playText(text) {
    if (!ensureProvider()) return;
    if (!provider.catalog.length) return status('请先到连接与外观页刷新音色。');
    const explicit = typeof text === 'string';
    const mesid = explicit ? null : currentTargetIndex();
    const source = explicit ? text : targetText();
    const turns = provider.turns(provider.parse(source, source)).filter(turn => turn.voice && turn.text);
    if (!turns.length) return status('这条消息没有可朗读台词。');
    await playQueue(turns, provider.settings.playback, 0, {
        mesid,
        detail: mesid !== null && mesid >= 0 ? `第 ${mesid + 1} 楼 · ${turns.length} 段` : undefined,
    });
}

export async function playPoint(segment, trigger = null, { reroll = false, mesid = null } = {}) {
    mountPanel();
    if (!reroll && trigger && player.job?.trigger === trigger) return;
    if (!ensureProvider()) { openPanel(); return; }
    try {
        if (!provider.catalog.length) { openPanel(); return; }
        const [turn] = provider.turns([segment]);
        if (!turn.voice || !turn.text) return status('此段已静音。');
        const voice = provider.catalog.find(item => item.id === turn.voice);
        await playQueue([turn], 'segments', 0, {
            trigger,
            reroll,
            mesid: null,
            detail: (segment.speaker ?? voice?.label ?? '对白') + (reroll ? ' · 换 Seed 重配' : ' · 单句'),
        });
        if (mesid !== null && root?.open) renderLines();
    } catch (error) { status(error.message); }
}

export async function previewVoice(id) {
    mountPanel();
    if (!ensureProvider()) return;
    const voice = provider.catalog.find(item => item.id === id) ?? provider.catalog[0];
    if (!voice) throw new Error('请先连接服务并选择音色。');
    await playQueue([{ voice: voice.id, text: '你好。你听见海浪的声音了吗？' }], 'segments');
}
