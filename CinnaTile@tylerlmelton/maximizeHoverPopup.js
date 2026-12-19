// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Windows 11-style Maximize-Button Hover Snap Layouts Popup.
// Hovering over any tileable window's maximize button for a short delay opens a sleek
// floating Snap Layouts dropdown anchored directly below the maximize button.
// Hovering zones shows a live full-screen destination preview in your theme accent color;
// clicking snaps that window immediately. Clicking the maximize button itself still works normally.

const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Main = imports.ui.main;

const Extension = imports.ui.extension;
const Me = (typeof Extension.getCurrentExtension === 'function')
    ? Extension.getCurrentExtension()
    : null;
const Layouts = Me ? Me.imports.layouts : require('./layouts');

const POLL_IDLE_MS = 100;
const POLL_OPEN_MS = 30;
const CARDS_PER_ROW = 3;
const CARD_W = 94;
const CARD_H = 54;
const MINI_TILE_GAP = 3;
const POPUP_GAP_Y = 6;
const POPUP_PAD = 12;
const CARD_SPACING = 10;

const ANY_MOUSE_BUTTON_MASK =
    Clutter.ModifierType.BUTTON1_MASK |
    Clutter.ModifierType.BUTTON2_MASK |
    Clutter.ModifierType.BUTTON3_MASK;

var MaximizeHoverPopup = class MaximizeHoverPopup {
    constructor(opts) {
        this._getConfig = opts.getConfig;
        this._getLayouts = opts.getLayouts;
        this._getActiveLayoutId = opts.getActiveLayoutId;
        this._setActiveLayout = opts.setActiveLayout;
        this._isBusy = opts.isBusy; // true during window drag / editor / switcher
        this._tiler = opts.tiler;
        this._preview = opts.preview;
        this._onAfterTile = opts.onAfterTile;
        this._onOpenEditor = opts.onOpenEditor;

        this._wmPrefs = null;
        this._buttonLayoutChangedId = 0;
        this._maxButtonSpec = { side: 'right', offsetFromEdge: 1, hasMaximize: true };

        this._pollId = 0;
        this._hoverDelayId = 0;
        this._leaveGraceId = 0;

        this._candidateWindow = null;
        this._candidateButtonRect = null;
        this._suppressedWindow = null; // Avoid re-opening immediately after snapping/dismissing until pointer leaves

        this._open = false;
        this._targetWindow = null;
        this._targetMonitor = -1;
        this._targetButtonRect = null;
        this._popupRect = null;
        this._windowSignalIds = [];

        this._actor = new St.Bin({
            style_class: 'tc-maxhover-popup',
            reactive: true,
            visible: false
        });
        Main.layoutManager.addChrome(this._actor, {
            affectsInputRegion: true,
            affectsStruts: false,
            visibleInFullscreen: false
        });

        this._initButtonLayoutWatcher();
        this._startPolling();
    }

    isOpen() {
        return this._open;
    }

    _initButtonLayoutWatcher() {
        try {
            this._wmPrefs = new Gio.Settings({ schema_id: 'org.cinnamon.desktop.wm.preferences' });
            this._parseButtonLayout();
            this._buttonLayoutChangedId = this._wmPrefs.connect('changed::button-layout', () => {
                this._parseButtonLayout();
            });
        } catch (e) {
            global.logWarning(`[CinnaTile] Could not read wm button-layout: ${e.message}`);
        }
    }

    _parseButtonLayout() {
        let layoutStr = 'menu:minimize,maximize,close';
        try {
            if (this._wmPrefs)
                layoutStr = this._wmPrefs.get_string('button-layout') || layoutStr;
        } catch (_e) {
            // use default
        }

        let parts = layoutStr.split(':');
        let leftBtns = (parts[0] || '').split(',').map(s => s.trim()).filter(s => s.length > 0 && s !== 'spacer');
        let rightBtns = (parts[1] || '').split(',').map(s => s.trim()).filter(s => s.length > 0 && s !== 'spacer');

        let rIdx = rightBtns.indexOf('maximize');
        if (rIdx >= 0) {
            this._maxButtonSpec = {
                side: 'right',
                offsetFromEdge: (rightBtns.length - 1) - rIdx,
                hasMaximize: true
            };
            return;
        }

        let lIdx = leftBtns.indexOf('maximize');
        if (lIdx >= 0) {
            this._maxButtonSpec = {
                side: 'left',
                offsetFromEdge: lIdx,
                hasMaximize: true
            };
            return;
        }

        this._maxButtonSpec = { side: 'right', offsetFromEdge: 1, hasMaximize: false };
    }

    _startPolling() {
        this._stopPolling();
        let interval = this._open ? POLL_OPEN_MS : POLL_IDLE_MS;
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, interval, () => {
            this._onPollTick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopPolling() {
        if (this._pollId > 0) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
    }

    _clearHoverDelay() {
        if (this._hoverDelayId > 0) {
            GLib.source_remove(this._hoverDelayId);
            this._hoverDelayId = 0;
        }
        this._candidateWindow = null;
        this._candidateButtonRect = null;
    }

    _clearLeaveGrace() {
        if (this._leaveGraceId > 0) {
            GLib.source_remove(this._leaveGraceId);
            this._leaveGraceId = 0;
        }
    }

    _getTopWindowAtPoint(px, py) {
        let ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return null;

        let windows = ws.list_windows();
        if (!windows || windows.length === 0)
            return null;

        let stacked = global.display.sort_windows_by_stacking(windows);
        for (let i = stacked.length - 1; i >= 0; i--) {
            let w = stacked[i];
            if (!w || w.minimized)
                continue;
            let type = w.get_window_type();
            if (type === Meta.WindowType.DESKTOP || type === Meta.WindowType.DOCK)
                continue;
            if (w.showing_on_its_workspace && !w.showing_on_its_workspace())
                continue;

            let fr = w.get_frame_rect();
            if (fr && px >= fr.x && px < fr.x + fr.width && py >= fr.y && py < fr.y + fr.height) {
                return w;
            }
        }
        return null;
    }

    _getMaximizeButtonRect(metaWindow) {
        if (!metaWindow || !this._maxButtonSpec.hasMaximize)
            return null;
        if (!this._tiler.isTileable(metaWindow))
            return null;

        let isMaximized = metaWindow.get_maximized && metaWindow.get_maximized() !== 0;
        if (!isMaximized && metaWindow.can_maximize && !metaWindow.can_maximize())
            return null;

        let fr = metaWindow.get_frame_rect();
        if (!fr || fr.width < 120 || fr.height < 60)
            return null;

        let scale = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        let isCSD = metaWindow.is_client_decorated ? metaWindow.is_client_decorated() : false;

        let edgePad = Math.round((isCSD ? (isMaximized ? 4 : 8) : (isMaximized ? 2 : 6)) * scale);
        let btnPitch = Math.round((isCSD ? 36 : 30) * scale);
        let hitW = Math.round((isCSD ? 38 : 34) * scale);
        let hitH = Math.round((isCSD ? 42 : 34) * scale);

        let offset = this._maxButtonSpec.offsetFromEdge;
        let centerX;
        if (this._maxButtonSpec.side === 'right') {
            centerX = fr.x + fr.width - edgePad - Math.round((offset + 0.5) * btnPitch);
        } else {
            centerX = fr.x + edgePad + Math.round((offset + 0.5) * btnPitch);
        }

        return {
            x: Math.round(centerX - hitW / 2),
            y: fr.y,
            width: hitW,
            height: hitH
        };
    }

    _pointInRect(px, py, r, pad) {
        if (!r)
            return false;
        let p = pad || 0;
        return px >= r.x - p && px <= r.x + r.width + p &&
               py >= r.y - p && py <= r.y + r.height + p;
    }

    _onPollTick() {
        let cfg = this._getConfig();
        if (!cfg.enableMaximizeHover || !this._maxButtonSpec.hasMaximize) {
            this._clearHoverDelay();
            if (this._open)
                this.hide();
            return;
        }

        // Pause whenever modal dialogs, overview, expo, or active window drags are running
        if (Main.modalCount > 0 || Main.overview.visible || Main.expo.visible ||
            (this._isBusy && this._isBusy()) ||
            global.display.get_grab_op() !== Meta.GrabOp.NONE) {
            this._clearHoverDelay();
            if (this._open)
                this.hide();
            return;
        }

        let [px, py, mods] = global.get_pointer();

        // If popup is currently open, keep it open ONLY while pointer is on the maximize button,
        // inside the narrow 6px vertical corridor directly beneath the maximize button, or inside the popup.
        // Moving away in any direction dismisses it immediately.
        if (this._open) {
            let inButton = this._pointInRect(px, py, this._targetButtonRect, 2);
            let inPopup = this._pointInRect(px, py, this._popupRect, 2);

            let inBridge = false;
            if (this._targetButtonRect && this._popupRect) {
                let b = this._targetButtonRect;
                let bx1 = b.x - 4;
                let bx2 = b.x + b.width + 4;
                let by1 = b.y + b.height;
                let by2 = this._popupRect.y + 4;
                inBridge = (px >= bx1 && px <= bx2 && py >= by1 && py <= by2);
            }

            if (!inButton && !inPopup && !inBridge) {
                this.hide();
            }
            return;
        }

        // Do not arm hover trigger while a mouse button is held down
        if ((mods & ANY_MOUSE_BUTTON_MASK) !== 0) {
            this._clearHoverDelay();
            return;
        }

        let topWin = this._getTopWindowAtPoint(px, py);
        let btnRect = topWin ? this._getMaximizeButtonRect(topWin) : null;
        let inMaxBtn = btnRect && this._pointInRect(px, py, btnRect, 0);

        if (!inMaxBtn) {
            this._clearHoverDelay();
            // Clear suppression once the pointer leaves the maximize button
            if (this._suppressedWindow)
                this._suppressedWindow = null;
            return;
        }

        if (this._suppressedWindow === topWin)
            return;

        // Already waiting on this same window's maximize button
        if (this._candidateWindow === topWin && this._hoverDelayId > 0) {
            this._candidateButtonRect = btnRect;
            return;
        }

        this._clearHoverDelay();
        this._candidateWindow = topWin;
        this._candidateButtonRect = btnRect;

        let delay = Math.max(150, cfg.maximizeHoverDelay || 450);
        this._hoverDelayId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._hoverDelayId = 0;
            let win = this._candidateWindow;
            let rect = this._candidateButtonRect;
            this._candidateWindow = null;
            this._candidateButtonRect = null;

            if (!win || !rect)
                return GLib.SOURCE_REMOVE;

            // Re-verify pointer is still inside the same window's maximize button with no button pressed
            let [cx, cy, cmods] = global.get_pointer();
            if ((cmods & ANY_MOUSE_BUTTON_MASK) !== 0)
                return GLib.SOURCE_REMOVE;
            if (Main.modalCount > 0 || global.display.get_grab_op() !== Meta.GrabOp.NONE)
                return GLib.SOURCE_REMOVE;

            let curTop = this._getTopWindowAtPoint(cx, cy);
            let curBtn = curTop ? this._getMaximizeButtonRect(curTop) : null;
            if (curTop === win && curBtn && this._pointInRect(cx, cy, curBtn, 2)) {
                this._showForWindow(win, curBtn);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _showForWindow(metaWindow, btnRect) {
        let layouts = this._getLayouts();
        if (!layouts || layouts.length === 0)
            return;

        this.hide();

        let monIdx = metaWindow.get_monitor();
        let wa = this._tiler.getWorkArea(monIdx);
        let cfg = this._getConfig();
        let accent = cfg.accent;
        let theme = cfg.theme;
        let activeLayoutId = this._getActiveLayoutId(monIdx);
        let currentState = this._tiler.getTiledState(metaWindow);

        this._targetWindow = metaWindow;
        this._targetMonitor = monIdx;
        this._targetButtonRect = btnRect;

        if (theme) {
            this._actor.set_style(
                `background-color: ${theme.surface}; ` +
                `border: 1px solid ${theme.surfaceBorder}; ` +
                `box-shadow: ${theme.shadow};`
            );
        }

        let oldChild = this._actor.get_child();
        if (oldChild)
            oldChild.destroy();

        let rootBox = new St.BoxLayout({
            style_class: 'tc-maxhover-root',
            vertical: true
        });

        let gridBox = new St.BoxLayout({
            style_class: 'tc-maxhover-grid',
            vertical: true
        });

        for (let rowStart = 0; rowStart < layouts.length; rowStart += CARDS_PER_ROW) {
            let rowBox = new St.BoxLayout({
                style_class: 'tc-maxhover-row',
                vertical: false
            });
            let rowEnd = Math.min(rowStart + CARDS_PER_ROW, layouts.length);
            for (let i = rowStart; i < rowEnd; i++) {
                let card = this._createLayoutCard(
                    metaWindow, layouts[i], layouts[i].id === activeLayoutId, currentState, monIdx, accent, theme
                );
                rowBox.add_child(card);
            }
            gridBox.add_child(rowBox);
        }

        rootBox.add_child(gridBox);

        // Compact bottom utility row (Center / Untile / Edit Layouts)
        let footer = new St.BoxLayout({
            style_class: 'tc-maxhover-footer',
            vertical: false,
            x_expand: true
        });

        let styleFooterBtn = (btn, enabled) => {
            if (!theme)
                return;
            let rest = `color: ${theme.fg}; background-color: ${theme.btnBg}; border: 1px solid ${theme.btnBorder};`;
            let hover = `color: ${theme.fg}; background-color: ${theme.btnHoverBg}; border: 1px solid ${theme.btnBorder};`;
            btn.set_style(rest);
            if (enabled) {
                btn.connect('enter-event', () => btn.set_style(hover));
                btn.connect('leave-event', () => btn.set_style(rest));
            }
        };

        let centerBtn = new St.Button({
            style_class: 'tc-maxhover-btn',
            label: 'Center',
            x_expand: true
        });
        styleFooterBtn(centerBtn, true);
        centerBtn.connect('clicked', () => {
            this._suppressedWindow = metaWindow;
            this.hide();
            this._tiler.centerWindow(metaWindow);
        });
        footer.add_child(centerBtn);

        let isTiledOrMax = Boolean(currentState) || metaWindow.get_maximized() !== 0;
        let untileBtn = new St.Button({
            style_class: isTiledOrMax ? 'tc-maxhover-btn' : 'tc-maxhover-btn tc-maxhover-btn-disabled',
            label: 'Untile',
            reactive: isTiledOrMax,
            x_expand: true
        });
        styleFooterBtn(untileBtn, isTiledOrMax);
        if (isTiledOrMax) {
            untileBtn.connect('clicked', () => {
                this._suppressedWindow = metaWindow;
                this.hide();
                this._tiler.restoreWindowSize(metaWindow, false);
            });
        }
        footer.add_child(untileBtn);

        let editBtn = new St.Button({
            style_class: 'tc-maxhover-btn',
            label: 'Edit…',
            x_expand: true
        });
        styleFooterBtn(editBtn, true);
        editBtn.connect('clicked', () => {
            this._suppressedWindow = metaWindow;
            this.hide();
            if (this._onOpenEditor)
                this._onOpenEditor(monIdx);
        });
        footer.add_child(editBtn);

        rootBox.add_child(footer);
        this._actor.set_child(rootBox);

        // Compute popup dimensions & anchor cleanly right below the Maximize button
        let numCols = Math.min(layouts.length, CARDS_PER_ROW);
        let numRows = Math.ceil(layouts.length / CARDS_PER_ROW);
        let estW = POPUP_PAD * 2 + numCols * CARD_W + (numCols - 1) * CARD_SPACING;
        let [, natW] = this._actor.get_preferred_width(-1);
        let finalW = Math.max(estW, natW);
        let [, natH] = this._actor.get_preferred_height(finalW);
        let estH = POPUP_PAD * 2 + numRows * CARD_H + (numRows - 1) * CARD_SPACING + 38;
        let finalH = Math.max(estH, natH);

        // Align popup's right edge slightly past maximize button (Windows 11 style),
        // or left edge if buttons are on the left side, clamped to monitor work area.
        let px;
        if (this._maxButtonSpec.side === 'right') {
            px = (btnRect.x + btnRect.width + 16) - finalW;
        } else {
            px = btnRect.x - 16;
        }
        px = Math.max(wa.x + 8, Math.min(wa.x + wa.width - finalW - 8, px));

        let py = btnRect.y + btnRect.height + POPUP_GAP_Y;
        if (py + finalH > wa.y + wa.height - 8) {
            py = Math.max(wa.y + 8, wa.y + wa.height - finalH - 8);
        }

        this._popupRect = { x: Math.round(px), y: Math.round(py), width: Math.round(finalW), height: Math.round(finalH) };
        this._actor.set_position(this._popupRect.x, this._popupRect.y);
        this._actor.set_size(this._popupRect.width, this._popupRect.height);

        // Dismiss immediately if user clicks the Maximize button or moves/closes the window
        this._connectTargetWindowSignals(metaWindow);

        this._open = true;
        this._startPolling(); // Switch to responsive 60ms hover-leave tracking

        Main.uiGroup.set_child_above_sibling(this._actor, null);

        let animate = cfg.enableAnimations && Main.animations_enabled;
        this._actor.remove_all_transitions();
        if (animate) {
            this._actor.opacity = 0;
            this._actor.translation_y = -6;
            this._actor.show();
            this._actor.ease({
                opacity: 255,
                translation_y: 0,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC
            });
        } else {
            this._actor.opacity = 255;
            this._actor.translation_y = 0;
            this._actor.show();
        }
    }

    _createLayoutCard(metaWindow, layout, isActiveLayout, currentState, monIdx, accent, theme) {
        let card = new St.Widget({
            style_class: isActiveLayout ? 'tc-maxhover-card tc-maxhover-card-active' : 'tc-maxhover-card',
            width: CARD_W,
            height: CARD_H,
            reactive: false
        });

        if (isActiveLayout) {
            card.set_style(
                `border: 1px solid ${accent.borderSoft}; ` +
                `background-color: ${accent.fillSoft};`
            );
        } else if (theme) {
            card.set_style(
                `background-color: ${theme.cardBg}; ` +
                `border: 1px solid ${theme.cardBorder};`
            );
        }

        let pad = 5;
        let iw = CARD_W - pad * 2;
        let ih = CARD_H - pad * 2;

        let activeTileSet = new Set(
            (currentState &&
                currentState.monitorIndex === monIdx &&
                currentState.layoutId === layout.id)
                ? currentState.tileIndices
                : []
        );

        let defaultZoneStyle = theme
            ? `background-color: ${theme.miniTileBg}; border: 1px solid ${theme.miniTileBorder};`
            : '';

        for (let i = 0; i < layout.tiles.length; i++) {
            let t = layout.tiles[i];
            let x1 = pad + Math.round(t.x * iw);
            let y1 = pad + Math.round(t.y * ih);
            let x2 = pad + Math.round((t.x + t.width) * iw);
            let y2 = pad + Math.round((t.y + t.height) * ih);

            let pL = t.x <= Layouts.EPS ? 0 : Math.ceil(MINI_TILE_GAP / 2);
            let pR = (t.x + t.width) >= 1 - Layouts.EPS ? 0 : Math.floor(MINI_TILE_GAP / 2);
            let pT = t.y <= Layouts.EPS ? 0 : Math.ceil(MINI_TILE_GAP / 2);
            let pB = (t.y + t.height) >= 1 - Layouts.EPS ? 0 : Math.floor(MINI_TILE_GAP / 2);

            let isCurrent = activeTileSet.has(i);

            let zoneBtn = new St.Button({
                style_class: 'tc-maxhover-zone',
                x: x1 + pL,
                y: y1 + pT,
                width: Math.max(12, (x2 - x1) - pL - pR),
                height: Math.max(12, (y2 - y1) - pT - pB)
            });

            let restStyle = isCurrent
                ? `background-color: ${accent.fill}; border: 1px solid ${accent.border};`
                : defaultZoneStyle;
            if (restStyle)
                zoneBtn.set_style(restStyle);

            zoneBtn.connect('enter-event', () => {
                this._clearLeaveGrace();
                zoneBtn.set_style(
                    `background-color: ${accent.fillStrong}; ` +
                    `border: 1px solid ${accent.borderBright};`
                );
                this._showZonePreview(t, monIdx);
            });

            zoneBtn.connect('leave-event', () => {
                zoneBtn.set_style(restStyle);
                if (this._preview)
                    this._preview.hide();
            });

            zoneBtn.connect('clicked', () => {
                this._snapWindow(metaWindow, layout, i, monIdx);
            });

            card.add_child(zoneBtn);
        }

        return card;
    }

    _showZonePreview(normTile, monIdx) {
        if (!this._preview || !normTile)
            return;
        let cfg = this._getConfig();
        let wa = this._tiler.getWorkArea(monIdx);
        let pixelRect = Layouts.computeTilePixelRect(
            normTile, wa, cfg.innerGap, cfg.outerGap, cfg.smartGaps
        );
        this._preview.show(pixelRect, this._actor);
    }

    _snapWindow(metaWindow, layout, tileIndex, monIdx) {
        let cfg = this._getConfig();
        this._suppressedWindow = metaWindow;
        this.hide();

        if (cfg.snapAssistantActivatesLayout && this._setActiveLayout) {
            this._setActiveLayout(monIdx, layout.id);
        }

        this._tiler.tileWindowToTiles(metaWindow, layout, [tileIndex], monIdx);
        try {
            metaWindow.activate(global.get_current_time());
        } catch (_e) {
            // ignore
        }

        if (this._onAfterTile)
            this._onAfterTile(layout, monIdx, metaWindow);
    }

    _connectTargetWindowSignals(metaWindow) {
        this._disconnectTargetWindowSignals();
        if (!metaWindow)
            return;

        let dismiss = () => {
            this._suppressedWindow = metaWindow;
            this.hide();
        };

        let sigNames = [
            'notify::maximized-horizontally',
            'notify::maximized-vertically',
            'notify::minimized',
            'position-changed',
            'size-changed',
            'unmanaged'
        ];
        for (let name of sigNames) {
            try {
                let id = metaWindow.connect(name, dismiss);
                this._windowSignalIds.push([metaWindow, id]);
            } catch (_e) {
                // ignore if a signal doesn't exist
            }
        }
    }

    _disconnectTargetWindowSignals() {
        for (let [win, id] of this._windowSignalIds) {
            try {
                win.disconnect(id);
            } catch (_e) {
                // ignore
            }
        }
        this._windowSignalIds = [];
    }

    hide() {
        this._clearLeaveGrace();
        this._disconnectTargetWindowSignals();

        if (this._preview && this._open)
            this._preview.hide();

        if (!this._open)
            return;

        this._open = false;
        this._targetWindow = null;
        this._targetButtonRect = null;
        this._popupRect = null;

        this._startPolling(); // Drop back to low-frequency idle poll

        let cfg = this._getConfig();
        let animate = cfg.enableAnimations && Main.animations_enabled;
        this._actor.remove_all_transitions();

        if (animate) {
            this._actor.ease({
                opacity: 0,
                duration: 60,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (!this._open)
                        this._actor.hide();
                }
            });
        } else {
            this._actor.hide();
        }
    }

    destroy() {
        this._stopPolling();
        this._clearHoverDelay();
        this._clearLeaveGrace();
        this._disconnectTargetWindowSignals();

        if (this._buttonLayoutChangedId > 0 && this._wmPrefs) {
            this._wmPrefs.disconnect(this._buttonLayoutChangedId);
            this._buttonLayoutChangedId = 0;
        }
        this._wmPrefs = null;

        if (this._actor) {
            this._actor.remove_all_transitions();
            Main.layoutManager.removeChrome(this._actor);
            this._actor.destroy();
            this._actor = null;
        }
    }
};
