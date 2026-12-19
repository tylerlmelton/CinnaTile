// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Window Suggestions popup: after snapping a window into a tile, offers a quick-pick
// list of other open windows to fill remaining empty tiles in the same layout.

const Cinnamon = imports.gi.Cinnamon;
const Clutter = imports.gi.Clutter;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Main = imports.ui.main;

const Extension = imports.ui.extension;
const Me = (typeof Extension.getCurrentExtension === 'function')
    ? Extension.getCurrentExtension()
    : null;
const Layouts = Me ? Me.imports.layouts : require('./layouts');

var WindowSuggestions = class WindowSuggestions {
    constructor(getConfigFn, tiler) {
        this._getConfig = getConfigFn;
        this._tiler = tiler;

        this._visible = false;
        this._isModal = false;
        this._layout = null;
        this._monitorIndex = -1;
        this._emptyTiles = [];
        this._snappedWindows = new Set();

        this._backdrop = null;
        this._panel = null;
    }

    isVisible() {
        return this._visible;
    }

    /**
     * Show window suggestions for remaining empty tiles after snapping `justSnappedWindow`.
     */
    showForLayout(layout, monitorIndex, justSnappedWindow) {
        this.hide();

        if (!layout || !layout.tiles || layout.tiles.length < 2)
            return;

        this._layout = layout;
        this._monitorIndex = monitorIndex;
        this._snappedWindows = new Set();
        if (justSnappedWindow)
            this._snappedWindows.add(justSnappedWindow);

        this._emptyTiles = this._tiler.getEmptyTileIndices(layout, monitorIndex, justSnappedWindow);
        if (this._emptyTiles.length === 0)
            return;

        this._showNextEmptyTile();
    }

    _getCandidateWindows() {
        let ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return [];

        return ws.list_windows().filter(w => {
            if (!w || this._snappedWindows.has(w))
                return false;
            if (!this._tiler.isTileable(w))
                return false;
            if (w.get_window_type() !== Meta.WindowType.NORMAL)
                return false;
            // Skip windows already tiled into this same layout on this monitor
            let st = this._tiler.getTiledState(w);
            if (st && st.monitorIndex === this._monitorIndex && st.layoutId === this._layout.id)
                return false;
            return true;
        });
    }

    _showNextEmptyTile() {
        this._cleanupActors();

        if (this._emptyTiles.length === 0) {
            this.hide();
            return;
        }

        let candidates = this._getCandidateWindows();
        if (candidates.length === 0) {
            this.hide();
            return;
        }

        let tileIdx = this._emptyTiles[0];
        let tile = this._layout.tiles[tileIdx];
        if (!tile) {
            this.hide();
            return;
        }

        let cfg = this._getConfig();
        let wa = this._tiler.getWorkArea(this._monitorIndex);
        let tileRect = Layouts.computeTilePixelRect(
            tile, wa, cfg.innerGap, cfg.outerGap, cfg.smartGaps
        );

        // Full-stage transparent click-catcher backdrop to dismiss on outside click
        this._backdrop = new St.Widget({
            style_class: 'tc-suggestions-backdrop',
            reactive: true,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height
        });

        this._backdrop.connect('button-press-event', () => {
            this.hide();
            return Clutter.EVENT_STOP;
        });

        this._backdrop.connect('key-press-event', (_actor, event) => {
            let sym = event.get_key_symbol();
            if (sym === Clutter.KEY_Escape) {
                this.hide();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Subtle highlight showing which empty tile will be filled
        let accent = cfg.accent;
        let theme = cfg.theme;
        let targetHighlight = new St.Widget({
            style_class: 'tc-suggestions-target',
            reactive: false,
            x: tileRect.x,
            y: tileRect.y,
            width: tileRect.width,
            height: tileRect.height
        });
        targetHighlight.set_style(
            `border-radius: ${cfg.borderRadius}px; ` +
            `background-color: ${accent.fillSoft}; ` +
            `border: 2px solid ${accent.border};`
        );
        this._backdrop.add_child(targetHighlight);

        // Floating suggestion panel centered inside the empty tile
        let panelW = Math.min(Math.max(260, tileRect.width - 40), 420);
        let maxItems = Math.min(candidates.length, 6);
        let panelMaxH = Math.min(tileRect.height - 32, 360);

        this._panel = new St.BoxLayout({
            style_class: 'tc-suggestions-panel',
            vertical: true,
            reactive: true
        });
        if (theme) {
            this._panel.set_style(
                `background-color: ${theme.surface}; ` +
                `border: 1px solid ${theme.surfaceBorder}; ` +
                `box-shadow: ${theme.shadow};`
            );
        }

        // Prevent clicks inside the panel from bubbling to backdrop dismissal
        this._panel.connect('button-press-event', () => Clutter.EVENT_STOP);

        let headerBox = new St.BoxLayout({
            style_class: 'tc-suggestions-header',
            vertical: false
        });

        let headerLabel = new St.Label({
            style_class: 'tc-suggestions-title',
            text: `Fill Tile ${tileIdx + 1}`,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER
        });
        if (theme)
            headerLabel.set_style(`color: ${theme.fg};`);
        headerBox.add_child(headerLabel);

        let closeBtn = new St.Button({
            style_class: 'tc-suggestions-close',
            label: '✕'
        });
        if (theme) {
            closeBtn.set_style(
                `color: ${theme.fgMuted}; ` +
                `background-color: ${theme.btnBg}; ` +
                `border: 1px solid ${theme.btnBorder};`
            );
        }
        closeBtn.connect('clicked', () => this.hide());
        headerBox.add_child(closeBtn);

        this._panel.add_child(headerBox);

        let tracker = Cinnamon.WindowTracker.get_default();
        let listBox = new St.BoxLayout({
            style_class: 'tc-suggestions-list',
            vertical: true
        });

        let itemRestStyle = theme
            ? `background-color: ${theme.cardBg}; border: 1px solid ${theme.cardBorder};`
            : '';

        for (let i = 0; i < maxItems; i++) {
            let win = candidates[i];
            let btn = new St.Button({
                style_class: 'tc-suggestions-item',
                x_expand: true
            });
            if (itemRestStyle)
                btn.set_style(itemRestStyle);

            let row = new St.BoxLayout({
                style_class: 'tc-suggestions-row',
                vertical: false,
                x_expand: true
            });

            let iconActor = null;
            try {
                let app = tracker ? tracker.get_window_app(win) : null;
                if (app)
                    iconActor = app.create_icon_texture(24);
            } catch (_e) {
                iconActor = null;
            }
            if (!iconActor) {
                iconActor = new St.Icon({
                    icon_name: 'application-x-executable-symbolic',
                    icon_type: St.IconType.SYMBOLIC,
                    icon_size: 24
                });
            }
            iconActor.set_y_align(Clutter.ActorAlign.CENTER);
            row.add_child(iconActor);

            let title = win.get_title() || 'Window';
            if (title.length > 36)
                title = title.slice(0, 35) + '…';

            let label = new St.Label({
                style_class: 'tc-suggestions-item-label',
                text: title,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER
            });
            if (theme)
                label.set_style(`color: ${theme.fg};`);
            row.add_child(label);

            btn.set_child(row);
            btn.connect('enter-event', () => {
                btn.set_style(
                    `background-color: ${accent.fill}; ` +
                    `border: 1px solid ${accent.border};`
                );
            });
            btn.connect('leave-event', () => {
                btn.set_style(itemRestStyle);
            });
            btn.connect('clicked', () => {
                this._onPickWindow(win, tileIdx);
            });
            listBox.add_child(btn);
        }

        this._panel.add_child(listBox);

        let hint = new St.Label({
            style_class: 'tc-suggestions-hint',
            text: 'Click a window to snap here • Esc to dismiss'
        });
        if (theme)
            hint.set_style(`color: ${theme.fgSubtle};`);
        this._panel.add_child(hint);

        this._panel.set_width(panelW);
        this._backdrop.add_child(this._panel);
        Main.uiGroup.add_child(this._backdrop);

        // Compute natural height to center cleanly inside tileRect
        let [, natH] = this._panel.get_preferred_height(panelW);
        let finalH = Math.min(Math.max(100, natH), Math.max(120, panelMaxH));
        let px = tileRect.x + Math.round((tileRect.width - panelW) / 2);
        let py = tileRect.y + Math.round((tileRect.height - finalH) / 2);
        this._panel.set_position(
            Math.max(wa.x + 8, Math.min(wa.x + wa.width - panelW - 8, px)),
            Math.max(wa.y + 8, Math.min(wa.y + wa.height - finalH - 8, py))
        );

        this._visible = true;

        if (!this._isModal) {
            if (Main.pushModal(this._backdrop, global.get_current_time(), 0,
                Cinnamon.ActionMode.SYSTEM_MODAL, () => this.hide())) {
                this._isModal = true;
            }
        } else {
            global.stage.set_key_focus(this._backdrop);
        }

        let animate = cfg.enableAnimations && Main.animations_enabled;
        if (animate) {
            this._panel.opacity = 0;
            this._panel.ease({
                opacity: 255,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD
            });
        }
    }

    _onPickWindow(win, tileIdx) {
        // Move window to current monitor & snap to tileIdx
        this._tiler.tileWindowToTiles(win, this._layout, [tileIdx], this._monitorIndex);
        try {
            win.activate(global.get_current_time());
        } catch (_e) {
            // ignore
        }

        this._snappedWindows.add(win);
        this._emptyTiles.shift();

        if (this._emptyTiles.length > 0) {
            this._showNextEmptyTile();
        } else {
            this.hide();
        }
    }

    _cleanupActors() {
        if (this._isModal && this._backdrop) {
            Main.popModal(this._backdrop);
            this._isModal = false;
        }
        if (this._backdrop) {
            if (this._backdrop.get_parent())
                this._backdrop.get_parent().remove_child(this._backdrop);
            this._backdrop.destroy();
            this._backdrop = null;
            this._panel = null;
        }
    }

    hide() {
        this._visible = false;
        this._cleanupActors();
        this._emptyTiles = [];
        this._snappedWindows.clear();
    }

    destroy() {
        this.hide();
    }
};
