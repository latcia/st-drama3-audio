const THEMES = Object.freeze({ minimal: '极简暗色', studio: '录音棚', paper: '纸本' });
const THEME_KEY = 'd3-cast:theme';
const HIGHLIGHT_KEY = 'd3-cast:highlight';

const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key, value) => { try { localStorage.setItem(key, value); } catch { /* Private mode keeps the in-page choice. */ } };

export const themeNames = () => Object.keys(THEMES);
export const themeLabel = id => THEMES[id] ?? THEMES.minimal;

export function currentTheme() {
    const stored = read(THEME_KEY);
    return stored in THEMES ? stored : 'minimal';
}

export function applyTheme(id) {
    const theme = id in THEMES ? id : 'minimal';
    document.documentElement.dataset.d3Theme = theme;
    write(THEME_KEY, theme);
    document.dispatchEvent(new CustomEvent('d3-theme', { detail: { theme } }));
    return theme;
}

export function cycleTheme() {
    const names = themeNames();
    return applyTheme(names[(names.indexOf(currentTheme()) + 1) % names.length]);
}

export const highlightEnabled = () => read(HIGHLIGHT_KEY) !== 'off';

export function setHighlight(enabled) {
    document.documentElement.dataset.d3Highlight = enabled ? 'on' : 'off';
    write(HIGHLIGHT_KEY, enabled ? 'on' : 'off');
}

export function initAppearance() {
    document.documentElement.dataset.d3Theme = currentTheme();
    document.documentElement.dataset.d3Highlight = highlightEnabled() ? 'on' : 'off';
}
