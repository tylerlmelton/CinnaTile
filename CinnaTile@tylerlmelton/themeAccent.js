// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Detects the active Cinnamon system theme (light/dark surfaces, text, borders, buttons,
// and accent color) dynamically from St.ThemeContext and builds a cohesive palette for all
// CinnaTile overlays, popups, and editors.

const GLib = imports.gi.GLib;
const St = imports.gi.St;
const Main = imports.ui.main;

const DEFAULT_ACCENT_RGB = { r: 53, g: 132, b: 228 };
const DEFAULT_DARK_SURFACE = { r: 30, g: 32, b: 38 };
const DEFAULT_DARK_FG = { r: 245, g: 247, b: 250 };
const DEFAULT_LIGHT_FG = { r: 28, g: 30, b: 34 };

function rgba(rgb, alpha) {
    let a = Math.max(0, Math.min(1, alpha));
    return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${a.toFixed(2)})`;
}

function rgbStr(rgb) {
    return `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`;
}

function clampByte(n) {
    return Math.max(0, Math.min(255, Math.round(n)));
}

function luminance(rgb) {
    return (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
}

function lighten(rgb, amount) {
    return {
        r: clampByte(rgb.r + (255 - rgb.r) * amount),
        g: clampByte(rgb.g + (255 - rgb.g) * amount),
        b: clampByte(rgb.b + (255 - rgb.b) * amount)
    };
}

function darken(rgb, amount) {
    return {
        r: clampByte(rgb.r * (1 - amount)),
        g: clampByte(rgb.g * (1 - amount)),
        b: clampByte(rgb.b * (1 - amount))
    };
}

function parseColorString(str) {
    if (!str || typeof str !== 'string')
        return null;
    let s = str.trim();

    let rgbMatch = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i);
    if (rgbMatch) {
        return {
            r: clampByte(parseInt(rgbMatch[1], 10)),
            g: clampByte(parseInt(rgbMatch[2], 10)),
            b: clampByte(parseInt(rgbMatch[3], 10)),
            a: rgbMatch[4] !== undefined ? parseFloat(rgbMatch[4]) : 1.0
        };
    }

    let hexMatch = s.match(/^#([0-9a-f]{6}|[0-9a-f]{3})$/i);
    if (hexMatch) {
        let hex = hexMatch[1];
        if (hex.length === 3) {
            hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
        }
        return {
            r: parseInt(hex.slice(0, 2), 16),
            g: parseInt(hex.slice(2, 4), 16),
            b: parseInt(hex.slice(4, 6), 16),
            a: 1.0
        };
    }

    return null;
}

function isChromatic(c) {
    if (!c || c.alpha === 0)
        return false;
    let maxC = Math.max(c.red, c.green, c.blue);
    let minC = Math.min(c.red, c.green, c.blue);
    return (maxC - minC) >= 24 && maxC >= 40;
}

function isUsableMidtone(c) {
    if (!c || c.alpha === 0)
        return false;
    let avg = (c.red + c.green + c.blue) / 3;
    return avg >= 45 && avg <= 230;
}

function buildAccentPalette(rgb, customFill, customBorder) {
    let lum = luminance(rgb);
    let bright = lum > 0.65 ? darken(rgb, 0.14) : lighten(rgb, 0.22);
    return {
        rgb: { r: rgb.r, g: rgb.g, b: rgb.b },
        fill: customFill || rgba(rgb, 0.30),
        fillSoft: rgba(rgb, 0.16),
        fillHover: rgba(rgb, 0.24),
        fillStrong: rgba(rgb, 0.90),
        border: customBorder || rgba(rgb, 0.92),
        borderSoft: rgba(rgb, 0.72),
        borderBright: rgba(bright, 0.95),
        glow: rgba(bright, 0.95),
        solid: rgbStr(rgb),
        fgOnAccent: lum > 0.62 ? '#14161a' : '#ffffff'
    };
}

function buildSurfacePalette(surfaceRgb, fgRgb, borderRgb, buttonRgb) {
    let isLight = luminance(surfaceRgb) > 0.55;

    // Ensure readable foreground contrast against detected surface
    let safeFg = fgRgb;
    if (!safeFg || Math.abs(luminance(safeFg) - luminance(surfaceRgb)) < 0.35) {
        safeFg = isLight ? DEFAULT_LIGHT_FG : DEFAULT_DARK_FG;
    }

    let safeBorder = borderRgb
        ? rgba(borderRgb, isLight ? 0.85 : 0.9)
        : (isLight ? 'rgba(0, 0, 0, 0.16)' : 'rgba(255, 255, 255, 0.16)');

    let btnBase = buttonRgb || (isLight ? darken(surfaceRgb, 0.07) : lighten(surfaceRgb, 0.10));
    let btnHover = isLight ? darken(btnBase, 0.08) : lighten(btnBase, 0.10);

    return {
        isLight,
        surfaceRgb: { r: surfaceRgb.r, g: surfaceRgb.g, b: surfaceRgb.b },
        surface: rgba(surfaceRgb, 0.96),
        surfaceSubtle: isLight ? rgba(darken(surfaceRgb, 0.05), 0.94) : rgba(lighten(surfaceRgb, 0.04), 0.94),
        surfaceOverlay: rgba(surfaceRgb, isLight ? 0.58 : 0.44),
        surfaceEditorTile: rgba(surfaceRgb, isLight ? 0.72 : 0.62),
        surfaceBorder: safeBorder,
        shadow: isLight
            ? '0 10px 28px rgba(0, 0, 0, 0.22)'
            : '0 12px 32px rgba(0, 0, 0, 0.50)',
        fg: rgbStr(safeFg),
        fgMuted: rgba(safeFg, 0.68),
        fgSubtle: rgba(safeFg, 0.52),
        cardBg: isLight ? 'rgba(0, 0, 0, 0.05)' : 'rgba(255, 255, 255, 0.06)',
        cardBorder: isLight ? 'rgba(0, 0, 0, 0.13)' : 'rgba(255, 255, 255, 0.14)',
        previewCanvasBg: isLight ? 'rgba(0, 0, 0, 0.06)' : 'rgba(0, 0, 0, 0.28)',
        miniTileBg: isLight ? 'rgba(0, 0, 0, 0.14)' : 'rgba(255, 255, 255, 0.22)',
        miniTileBorder: isLight ? 'rgba(0, 0, 0, 0.16)' : 'rgba(255, 255, 255, 0.18)',
        zoneBorder: isLight ? 'rgba(0, 0, 0, 0.26)' : 'rgba(255, 255, 255, 0.30)',
        badgeBg: rgba(surfaceRgb, 0.86),
        badgeBorder: isLight ? 'rgba(0, 0, 0, 0.18)' : 'rgba(255, 255, 255, 0.22)',
        btnBg: rgba(btnBase, 0.95),
        btnHoverBg: rgba(btnHover, 0.98),
        btnBorder: isLight ? 'rgba(0, 0, 0, 0.16)' : 'rgba(255, 255, 255, 0.16)',
        entryBg: isLight ? 'rgba(0, 0, 0, 0.06)' : 'rgba(255, 255, 255, 0.10)',
        entryBorder: isLight ? 'rgba(0, 0, 0, 0.22)' : 'rgba(255, 255, 255, 0.22)',
        dividerPill: rgba(safeFg, 0.52),
        backdropDim: isLight ? 'rgba(0, 0, 0, 0.30)' : 'rgba(0, 0, 0, 0.52)',
        editorBackdrop: isLight ? 'rgba(20, 24, 30, 0.45)' : 'rgba(10, 12, 18, 0.72)'
    };
}

var ThemeAccentTracker = class ThemeAccentTracker {
    constructor(onChangedCallback) {
        this._onChanged = onChangedCallback;
        this._themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._themeChangedId = 0;
        this._refreshIdleId = 0;

        this._accentRgb = { r: DEFAULT_ACCENT_RGB.r, g: DEFAULT_ACCENT_RGB.g, b: DEFAULT_ACCENT_RGB.b };
        this._surfacePalette = buildSurfacePalette(DEFAULT_DARK_SURFACE, DEFAULT_DARK_FG, null, null);
        this._paletteCacheKey = null;
        this._paletteCacheVal = null;

        this.refresh();

        if (this._themeContext) {
            this._themeChangedId = this._themeContext.connect('changed', () => {
                if (this._refreshIdleId > 0)
                    GLib.source_remove(this._refreshIdleId);
                this._refreshIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._refreshIdleId = 0;
                    this.refresh();
                    if (this._onChanged)
                        this._onChanged(this._accentRgb, this._surfacePalette);
                    return GLib.SOURCE_REMOVE;
                });
            });
        }
    }

    getAccentRgb() {
        return this._accentRgb;
    }

    getSurfacePalette() {
        return this._surfacePalette;
    }

    getPalette(followThemeAccent, customHighlightColor, customBorderColor) {
        let key = `${followThemeAccent ? 1 : 0}|${customHighlightColor || ''}|${customBorderColor || ''}|${this._accentRgb.r},${this._accentRgb.g},${this._accentRgb.b}`;
        if (key === this._paletteCacheKey && this._paletteCacheVal) {
            return this._paletteCacheVal;
        }

        let palette;
        if (followThemeAccent) {
            palette = buildAccentPalette(this._accentRgb, null, null);
        } else {
            let parsedBorder = parseColorString(customBorderColor);
            let parsedFill = parseColorString(customHighlightColor);
            let baseRgb = parsedBorder || parsedFill || this._accentRgb || DEFAULT_ACCENT_RGB;
            palette = buildAccentPalette(baseRgb, customHighlightColor, customBorderColor);
        }
        this._paletteCacheKey = key;
        this._paletteCacheVal = palette;
        return palette;
    }

    refresh() {
        let detectedAccent = this._probeThemeAccent();
        if (detectedAccent) {
            this._accentRgb = detectedAccent;
        }
        this._surfacePalette = this._probeThemeSurface();
    }

    _probeThemeSurface() {
        let surfaceProbes = [
            { styleClass: 'dialog' },
            { styleClass: 'window-list-preview' },
            { styleClass: 'resize-popup' },
            { styleClass: 'switcher-list' },
            { styleClass: 'menu' }
        ];

        let surfaceRgb = null;
        let fgRgb = null;
        let borderRgb = null;

        for (let probe of surfaceProbes) {
            let res = this._runNodeProbe(probe, (node) => ({
                bg: this._readBg(node),
                fg: this._readFg(node),
                border: this._readBorder(node)
            }));
            if (!res)
                continue;
            if (!surfaceRgb && res.bg && res.bg.alpha > 120) {
                surfaceRgb = { r: res.bg.red, g: res.bg.green, b: res.bg.blue };
            }
            if (!fgRgb && res.fg && res.fg.alpha > 120) {
                fgRgb = { r: res.fg.red, g: res.fg.green, b: res.fg.blue };
            }
            if (!borderRgb && res.border && res.border.alpha > 80) {
                borderRgb = { r: res.border.red, g: res.border.green, b: res.border.blue };
            }
            if (surfaceRgb && fgRgb && borderRgb)
                break;
        }

        let buttonRgb = null;
        let btnRes = this._runNodeProbe({ styleClass: 'button' }, (node) => this._readBg(node));
        if (btnRes && btnRes.alpha > 120) {
            buttonRgb = { r: btnRes.red, g: btnRes.green, b: btnRes.blue };
        }

        return buildSurfacePalette(
            surfaceRgb || DEFAULT_DARK_SURFACE,
            fgRgb,
            borderRgb,
            buttonRgb
        );
    }

    _probeThemeAccent() {
        let probes = [
            { styleClass: 'tile-preview', pseudo: null, read: (n) => [this._readBorder(n), this._readBg(n)] },
            { styleClass: 'window-border', pseudo: null, read: (n) => [this._readBorder(n)] },
            { styleClass: 'grouped-window-list-item-box bottom', pseudo: 'active', read: (n) => [this._readBorder(n), this._readBg(n)] },
            { styleClass: 'window-list-item-box bottom', pseudo: 'focus', read: (n) => [this._readBorder(n), this._readBg(n)] },
            { parentClass: 'dialog', styleClass: 'dialog-button', pseudo: 'default', read: (n) => [this._readBg(n), this._readBorder(n)] },
            { styleClass: 'vkeyboard-key enter-key', pseudo: null, read: (n) => [this._readBg(n)] },
            { styleClass: 'run-dialog-entry', pseudo: 'focus', read: (n) => [this._readLookup(n, 'selection-background-color'), this._readBorder(n)] },
            { styleClass: 'hover-click-button', pseudo: 'checked', read: (n) => [this._readBg(n)] },
            { styleClass: 'calendar-today', pseudo: null, read: (n) => [this._readBg(n), this._readBorder(n)] }
        ];

        let fallbackMidtone = null;

        for (let probe of probes) {
            let colors = this._runNodeProbe(probe, probe.read) || [];
            for (let c of colors) {
                if (!c)
                    continue;
                if (isChromatic(c)) {
                    return { r: c.red, g: c.green, b: c.blue };
                }
                if (!fallbackMidtone && isUsableMidtone(c)) {
                    fallbackMidtone = { r: c.red, g: c.green, b: c.blue };
                }
            }
        }

        return fallbackMidtone || { r: DEFAULT_ACCENT_RGB.r, g: DEFAULT_ACCENT_RGB.g, b: DEFAULT_ACCENT_RGB.b };
    }

    _runNodeProbe(probe, readFn) {
        let root = null;
        let target = null;
        let result = null;

        try {
            target = new St.Widget({
                style_class: probe.styleClass,
                visible: false,
                reactive: false
            });
            if (probe.pseudo)
                target.add_style_pseudo_class(probe.pseudo);

            if (probe.parentClass) {
                root = new St.Widget({
                    style_class: probe.parentClass,
                    visible: false,
                    reactive: false
                });
                root.add_child(target);
            } else {
                root = target;
            }

            Main.uiGroup.add_child(root);
            root.ensure_style();
            if (target !== root)
                target.ensure_style();

            let node = target.get_theme_node();
            if (node) {
                result = readFn(node);
            }
        } catch (_e) {
            // Safe fallback if a theme omits or errors on a probe selector
        } finally {
            if (root) {
                try {
                    if (root.get_parent())
                        root.get_parent().remove_child(root);
                    root.destroy();
                } catch (_e) {
                    // ignore
                }
            }
        }

        return result;
    }

    _readBg(node) {
        try {
            return node.get_background_color();
        } catch (_e) {
            return null;
        }
    }

    _readFg(node) {
        try {
            return node.get_foreground_color();
        } catch (_e) {
            return null;
        }
    }

    _readBorder(node) {
        let sides = [St.Side.BOTTOM, St.Side.TOP, St.Side.LEFT, St.Side.RIGHT];
        for (let side of sides) {
            try {
                let c = node.get_border_color(side);
                if (c && c.alpha > 0)
                    return c;
            } catch (_e) {
                // continue
            }
        }
        return null;
    }

    _readLookup(node, propName) {
        try {
            let [found, color] = node.lookup_color(propName, false);
            return found ? color : null;
        } catch (_e) {
            return null;
        }
    }

    destroy() {
        if (this._refreshIdleId > 0) {
            GLib.source_remove(this._refreshIdleId);
            this._refreshIdleId = 0;
        }
        if (this._themeChangedId > 0 && this._themeContext) {
            this._themeContext.disconnect(this._themeChangedId);
            this._themeChangedId = 0;
        }
        this._themeContext = null;
    }
};
