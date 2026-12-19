// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Visual Layout Switcher HUD: lets users quickly pick or cycle the active layout
// for the current monitor (or workspace + monitor) and jump to the Layout Editor.

const Cinnamon = imports.gi.Cinnamon;
const Clutter = imports.gi.Clutter;
const St = imports.gi.St;
const Main = imports.ui.main;

const Extension = imports.ui.extension;
const Me = (typeof Extension.getCurrentExtension === 'function')
    ? Extension.getCurrentExtension()
    : null;
const Layouts = Me ? Me.imports.layouts : require('./layouts');

const CARD_W = 144;
const CARD_H = 84;
const MINI_GAP = 3;

var LayoutSwitcher = class LayoutSwitcher {
    constructor(getConfigFn, getLayoutsFn, getActiveLayoutIdFn, onSelectFn, onOpenEditorFn, tiler) {
        this._getConfig = getConfigFn;
        this._getLayouts = getLayoutsFn;
        this._getActiveLayoutId = getActiveLayoutIdFn;
        this._onSelect = onSelectFn;
        this._onOpenEditor = onOpenEditorFn;
        this._tiler = tiler;

        this._open = false;
        this._isModal = false;
        this._monitorIndex = 0;
        this._focusedIdx = 0;
        this._layouts = [];
        this._cardButtons = [];

        this._backdrop = null;
        this._dialog = null;
    }

    isOpen() {
        return this._open;
    }

    open(monitorIndex) {
        if (this._open) {
            this.close();
            return;
        }

        let [px, py] = global.get_pointer();
        this._monitorIndex = (monitorIndex !== undefined && monitorIndex >= 0)
            ? monitorIndex
            : this._tiler.getMonitorIndexAtPoint(px, py);

        this._layouts = this._getLayouts();
        if (!this._layouts || this._layouts.length === 0)
            return;

        let activeId = this._getActiveLayoutId(this._monitorIndex);
        this._focusedIdx = this._layouts.findIndex(l => l.id === activeId);
        if (this._focusedIdx < 0)
            this._focusedIdx = 0;

        this._buildUI(activeId);
        this._open = true;

        if (Main.pushModal(this._backdrop, global.get_current_time(), 0,
            Cinnamon.ActionMode.SYSTEM_MODAL, () => this.close())) {
            this._isModal = true;
        }
    }

    close() {
        if (!this._open)
            return;
        this._open = false;

        if (this._isModal && this._backdrop) {
            Main.popModal(this._backdrop);
            this._isModal = false;
        }

        if (this._backdrop) {
            if (this._backdrop.get_parent())
                this._backdrop.get_parent().remove_child(this._backdrop);
            this._backdrop.destroy();
            this._backdrop = null;
            this._dialog = null;
        }
        this._cardButtons = [];
    }

    _buildUI(activeId) {
        let wa = this._tiler.getWorkArea(this._monitorIndex);

        let cfg = this._getConfig();
        let accent = cfg.accent;
        let theme = cfg.theme;

        this._backdrop = new St.Widget({
            style_class: 'tc-switcher-backdrop',
            reactive: true,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height
        });
        if (theme)
            this._backdrop.set_style(`background-color: ${theme.backdropDim};`);

        this._backdrop.connect('button-press-event', () => {
            this.close();
            return Clutter.EVENT_STOP;
        });

        this._backdrop.connect('key-press-event', (_actor, event) => {
            let sym = event.get_key_symbol();
            if (sym === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_Right || sym === Clutter.KEY_Tab) {
                this._focusedIdx = (this._focusedIdx + 1) % this._layouts.length;
                this._updateFocusVisuals();
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_Left || sym === Clutter.KEY_ISO_Left_Tab) {
                this._focusedIdx = (this._focusedIdx - 1 + this._layouts.length) % this._layouts.length;
                this._updateFocusVisuals();
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter || sym === Clutter.KEY_space) {
                let chosen = this._layouts[this._focusedIdx];
                if (chosen)
                    this._selectAndClose(chosen.id);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._dialog = new St.BoxLayout({
            style_class: 'tc-switcher-dialog',
            vertical: true,
            reactive: true
        });
        if (theme) {
            this._dialog.set_style(
                `background-color: ${theme.surface}; ` +
                `border: 1px solid ${theme.surfaceBorder}; ` +
                `box-shadow: ${theme.shadow};`
            );
        }
        this._dialog.connect('button-press-event', () => Clutter.EVENT_STOP);

        // Header
        let header = new St.BoxLayout({
            style_class: 'tc-switcher-header',
            vertical: false
        });
        let title = new St.Label({
            style_class: 'tc-switcher-title',
            text: `Tiling Layouts — Monitor ${this._monitorIndex + 1}`,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER
        });
        if (theme)
            title.set_style(`color: ${theme.fg};`);
        header.add_child(title);

        let editBtn = new St.Button({
            style_class: 'tc-editor-btn tc-editor-btn-primary',
            label: 'Edit Layouts…'
        });
        editBtn.set_style(
            `color: ${accent.fgOnAccent}; ` +
            `background-color: ${accent.fillStrong}; ` +
            `border: 1px solid ${accent.borderBright};`
        );
        editBtn.connect('clicked', () => {
            let mon = this._monitorIndex;
            this.close();
            this._onOpenEditor(mon);
        });
        header.add_child(editBtn);

        this._dialog.add_child(header);

        // Grid of layout cards (up to 4 per row)
        let cols = Math.min(this._layouts.length, 4);
        let gridBox = new St.BoxLayout({
            style_class: 'tc-switcher-grid',
            vertical: true
        });

        this._cardButtons = [];
        for (let rowStart = 0; rowStart < this._layouts.length; rowStart += cols) {
            let rowBox = new St.BoxLayout({
                style_class: 'tc-switcher-row',
                vertical: false
            });
            for (let i = rowStart; i < Math.min(rowStart + cols, this._layouts.length); i++) {
                let layout = this._layouts[i];
                let cardInfo = this._createLayoutCard(layout, layout.id === activeId, i);
                rowBox.add_child(cardInfo.btn);
                this._cardButtons.push(cardInfo);
            }
            gridBox.add_child(rowBox);
        }
        this._dialog.add_child(gridBox);

        let footer = new St.Label({
            style_class: 'tc-switcher-hint',
            text: 'Click or use Arrow/Tab + Enter to select • Esc to close'
        });
        if (theme)
            footer.set_style(`color: ${theme.fgSubtle};`);
        this._dialog.add_child(footer);

        this._backdrop.add_child(this._dialog);
        Main.uiGroup.add_child(this._backdrop);

        // Center dialog on the target monitor's work area
        let [, natW] = this._dialog.get_preferred_width(-1);
        let [, natH] = this._dialog.get_preferred_height(natW);
        let dx = wa.x + Math.round((wa.width - natW) / 2);
        let dy = wa.y + Math.round((wa.height - natH) / 2);
        this._dialog.set_position(dx, dy);

        this._updateFocusVisuals();

        if (cfg.enableAnimations && Main.animations_enabled) {
            this._dialog.opacity = 0;
            this._dialog.ease({
                opacity: 255,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD
            });
        }
    }

    _createLayoutCard(layout, isActive, index) {
        let theme = this._getConfig().theme;
        let btn = new St.Button({
            style_class: isActive ? 'tc-switcher-card tc-switcher-card-active' : 'tc-switcher-card'
        });

        let content = new St.BoxLayout({
            vertical: true,
            style_class: 'tc-switcher-card-inner'
        });

        let preview = new St.Widget({
            style_class: 'tc-switcher-preview',
            width: CARD_W,
            height: CARD_H
        });
        if (theme) {
            preview.set_style(
                `background-color: ${theme.previewCanvasBg}; ` +
                `border: 1px solid ${theme.cardBorder};`
            );
        }

        let pad = 6;
        let iw = CARD_W - pad * 2;
        let ih = CARD_H - pad * 2;
        let miniTiles = [];

        for (let t of layout.tiles) {
            let x1 = pad + Math.round(t.x * iw);
            let y1 = pad + Math.round(t.y * ih);
            let x2 = pad + Math.round((t.x + t.width) * iw);
            let y2 = pad + Math.round((t.y + t.height) * ih);

            let pL = t.x <= Layouts.EPS ? 0 : Math.ceil(MINI_GAP / 2);
            let pR = (t.x + t.width) >= 1 - Layouts.EPS ? 0 : Math.floor(MINI_GAP / 2);
            let pT = t.y <= Layouts.EPS ? 0 : Math.ceil(MINI_GAP / 2);
            let pB = (t.y + t.height) >= 1 - Layouts.EPS ? 0 : Math.floor(MINI_GAP / 2);

            let tileBox = new St.Widget({
                style_class: 'tc-switcher-mini-tile',
                x: x1 + pL,
                y: y1 + pT,
                width: Math.max(8, (x2 - x1) - pL - pR),
                height: Math.max(8, (y2 - y1) - pT - pB)
            });
            preview.add_child(tileBox);
            miniTiles.push(tileBox);
        }

        content.add_child(preview);

        let nameLabel = new St.Label({
            style_class: 'tc-switcher-card-name',
            text: layout.name
        });
        if (theme)
            nameLabel.set_style(`color: ${theme.fg};`);
        content.add_child(nameLabel);

        let subLabel = new St.Label({
            style_class: 'tc-switcher-card-sub',
            text: `${layout.tiles.length} ${layout.tiles.length === 1 ? 'zone' : 'zones'}`
        });
        if (theme)
            subLabel.set_style(`color: ${theme.fgMuted};`);
        content.add_child(subLabel);

        btn.set_child(content);
        btn.connect('clicked', () => this._selectAndClose(layout.id));
        btn.connect('enter-event', () => {
            this._focusedIdx = index;
            this._updateFocusVisuals();
        });

        return { btn, isActive, miniTiles };
    }

    _updateFocusVisuals() {
        let cfg = this._getConfig();
        let accent = cfg.accent;
        let theme = cfg.theme;
        let defaultCardStyle = theme
            ? `background-color: ${theme.cardBg}; border: 2px solid ${theme.cardBorder};`
            : '';
        let defaultMiniStyle = theme
            ? `background-color: ${theme.miniTileBg}; border: 1px solid ${theme.miniTileBorder};`
            : '';

        for (let i = 0; i < this._cardButtons.length; i++) {
            let item = this._cardButtons[i];
            if (i === this._focusedIdx) {
                item.btn.add_style_pseudo_class('focus');
                item.btn.set_style(
                    `background-color: ${accent.fillHover}; ` +
                    `border: 2px solid ${accent.borderBright};`
                );
                for (let mt of item.miniTiles) {
                    mt.set_style(
                        `background-color: ${accent.borderSoft}; ` +
                        `border: 1px solid ${accent.borderBright};`
                    );
                }
            } else {
                item.btn.remove_style_pseudo_class('focus');
                if (item.isActive) {
                    item.btn.set_style(
                        `background-color: ${accent.fillSoft}; ` +
                        `border: 2px solid ${accent.border};`
                    );
                } else {
                    item.btn.set_style(defaultCardStyle);
                }
                for (let mt of item.miniTiles) {
                    mt.set_style(defaultMiniStyle);
                }
            }
        }
    }

    _selectAndClose(layoutId) {
        let mon = this._monitorIndex;
        this.close();
        this._onSelect(layoutId, mon);
    }

    destroy() {
        this.close();
    }
};
