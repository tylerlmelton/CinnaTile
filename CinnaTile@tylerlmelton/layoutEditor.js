// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Interactive full-screen on-screen Layout Editor inspired by Tiling Shell.
// Features:
//  - Live split preview line under cursor (Left-click to split; Shift flips V/H; Ctrl for fine 1% steps)
//  - Draggable internal dividers to resize tiles smoothly with live percentage dimensions
//  - Tile delete button (or Right-click) that merges space back into adjacent neighbors
//  - Create, rename, duplicate, and delete layouts; Save or Cancel cleanly.

const Cinnamon = imports.gi.Cinnamon;
const Clutter = imports.gi.Clutter;
const St = imports.gi.St;
const Main = imports.ui.main;

const Extension = imports.ui.extension;
const Me = (typeof Extension.getCurrentExtension === 'function')
    ? Extension.getCurrentExtension()
    : null;
const Layouts = Me ? Me.imports.layouts : require('./layouts');

const TOOLBAR_HEIGHT = 56;
const TOOLBAR_MARGIN = 12;
const DIVIDER_HIT_SIZE = 16;

var LayoutEditor = class LayoutEditor {
    constructor(getConfigFn, getLayoutsFn, getActiveLayoutIdFn, onSaveFn, tiler) {
        this._getConfig = getConfigFn;
        this._getLayouts = getLayoutsFn;
        this._getActiveLayoutId = getActiveLayoutIdFn;
        this._onSave = onSaveFn;
        this._tiler = tiler;

        this._open = false;
        this._isModal = false;
        this._monitorIndex = 0;
        this._workArea = null;
        this._canvasRect = null;

        this._workingLayouts = [];
        this._currentIdx = 0;
        this._splitOrientation = 'vertical'; // 'vertical' (left/right) | 'horizontal' (top/bottom)

        this._draggingDivider = null;
        this._stageCaptureId = 0;

        this._root = null;
        this._toolbar = null;
        this._layoutTabsBox = null;
        this._nameEntry = null;
        this._splitModeBtn = null;
        this._deleteLayoutBtn = null;
        this._canvas = null;
        this._splitGuide = null;
    }

    isOpen() {
        return this._open;
    }

    open(monitorIndex, initialLayoutId) {
        if (this._open)
            return;

        let [px, py] = global.get_pointer();
        this._monitorIndex = (monitorIndex !== undefined && monitorIndex >= 0)
            ? monitorIndex
            : this._tiler.getMonitorIndexAtPoint(px, py);

        this._workArea = this._tiler.getWorkArea(this._monitorIndex);
        this._workingLayouts = Layouts.cloneLayouts(this._getLayouts());

        let targetId = initialLayoutId || this._getActiveLayoutId(this._monitorIndex);
        this._currentIdx = this._workingLayouts.findIndex(l => l.id === targetId);
        if (this._currentIdx < 0)
            this._currentIdx = 0;

        this._splitOrientation = 'vertical';
        this._draggingDivider = null;

        this._buildUI();
        this._open = true;

        if (Main.pushModal(this._root, global.get_current_time(), 0,
            Cinnamon.ActionMode.SYSTEM_MODAL, () => this.close(false))) {
            this._isModal = true;
        }

        // Capture pointer motion & button-release on stage while dragging a divider
        this._stageCaptureId = global.stage.connect('captured-event', (_stage, event) => {
            return this._onStageCapturedEvent(event);
        });
    }

    close(saveChanges) {
        if (!this._open)
            return;

        if (saveChanges) {
            this._syncNameFromEntry();
            let currentLayout = this._workingLayouts[this._currentIdx];
            let activeId = currentLayout ? currentLayout.id : null;
            this._onSave(this._workingLayouts, activeId, this._monitorIndex);
        }

        this._open = false;
        this._draggingDivider = null;

        if (this._stageCaptureId > 0) {
            global.stage.disconnect(this._stageCaptureId);
            this._stageCaptureId = 0;
        }

        if (this._isModal && this._root) {
            Main.popModal(this._root);
            this._isModal = false;
        }

        if (this._root) {
            if (this._root.get_parent())
                this._root.get_parent().remove_child(this._root);
            this._root.destroy();
            this._root = null;
        }

        this._toolbar = null;
        this._layoutTabsBox = null;
        this._nameEntry = null;
        this._splitModeBtn = null;
        this._deleteLayoutBtn = null;
        this._canvas = null;
        this._splitGuide = null;
    }

    _getCurrentLayout() {
        return this._workingLayouts[this._currentIdx];
    }

    _syncNameFromEntry() {
        if (!this._nameEntry)
            return;
        let layout = this._getCurrentLayout();
        if (!layout)
            return;
        let text = (this._nameEntry.get_text() || '').trim();
        if (text.length > 0)
            layout.name = text;
    }

    _buildUI() {
        let wa = this._workArea;

        let cfg = this._getConfig();
        let accent = cfg.accent;
        let theme = cfg.theme;

        this._root = new St.Widget({
            style_class: 'tc-editor-root',
            reactive: true,
            x: wa.x,
            y: wa.y,
            width: wa.width,
            height: wa.height
        });
        if (theme)
            this._root.set_style(`background-color: ${theme.editorBackdrop};`);

        this._root.connect('key-press-event', (_actor, event) => {
            let sym = event.get_key_symbol();
            let state = event.get_state();
            if (sym === Clutter.KEY_Escape) {
                this.close(false);
                return Clutter.EVENT_STOP;
            }
            if ((state & Clutter.ModifierType.CONTROL_MASK) &&
                (sym === Clutter.KEY_s || sym === Clutter.KEY_S)) {
                this.close(true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Canvas occupies full work area behind floating top toolbar
        this._canvasRect = {
            x: 0,
            y: 0,
            width: wa.width,
            height: wa.height
        };

        this._canvas = new St.Widget({
            style_class: 'tc-editor-canvas',
            reactive: true,
            x: 0,
            y: 0,
            width: wa.width,
            height: wa.height
        });
        this._root.add_child(this._canvas);

        // Live split guide line (positioned dynamically on pointer motion)
        this._splitGuide = new St.Widget({
            style_class: 'tc-editor-split-guide',
            reactive: false,
            visible: false
        });
        this._splitGuide.set_style(
            `background-color: ${accent.glow}; ` +
            `box-shadow: 0 0 8px ${accent.border};`
        );
        this._root.add_child(this._splitGuide);

        // Floating top toolbar
        this._toolbar = new St.BoxLayout({
            style_class: 'tc-editor-toolbar',
            vertical: true,
            reactive: true
        });
        if (theme) {
            this._toolbar.set_style(
                `background-color: ${theme.surface}; ` +
                `border: 1px solid ${theme.surfaceBorder}; ` +
                `box-shadow: ${theme.shadow};`
            );
        }
        // Prevent clicks on toolbar from falling through to canvas
        this._toolbar.connect('button-press-event', () => Clutter.EVENT_STOP);
        this._toolbar.connect('enter-event', () => {
            if (this._splitGuide)
                this._splitGuide.hide();
        });

        let styleBtn = (btn) => {
            if (!theme)
                return;
            let rest = `color: ${theme.fg}; background-color: ${theme.btnBg}; border: 1px solid ${theme.btnBorder};`;
            let hover = `color: ${theme.fg}; background-color: ${theme.btnHoverBg}; border: 1px solid ${theme.btnBorder};`;
            btn.set_style(rest);
            btn.connect('enter-event', () => btn.set_style(hover));
            btn.connect('leave-event', () => btn.set_style(rest));
        };

        // Row 1: Layout tabs + actions
        let topRow = new St.BoxLayout({
            style_class: 'tc-editor-toolbar-row',
            vertical: false
        });

        let titleLbl = new St.Label({
            style_class: 'tc-editor-brand',
            text: 'Layout Editor',
            y_align: Clutter.ActorAlign.CENTER
        });
        if (theme)
            titleLbl.set_style(`color: ${theme.fg};`);
        topRow.add_child(titleLbl);

        this._layoutTabsBox = new St.BoxLayout({
            style_class: 'tc-editor-tabs',
            vertical: false,
            x_expand: true
        });
        topRow.add_child(this._layoutTabsBox);

        let cancelBtn = new St.Button({
            style_class: 'tc-editor-btn',
            label: 'Cancel'
        });
        styleBtn(cancelBtn);
        cancelBtn.connect('clicked', () => this.close(false));
        topRow.add_child(cancelBtn);

        let saveBtn = new St.Button({
            style_class: 'tc-editor-btn tc-editor-btn-primary',
            label: 'Save & Close'
        });
        saveBtn.set_style(
            `color: ${accent.fgOnAccent}; ` +
            `background-color: ${accent.fillStrong}; ` +
            `border: 1px solid ${accent.borderBright};`
        );
        saveBtn.connect('clicked', () => this.close(true));
        topRow.add_child(saveBtn);

        this._toolbar.add_child(topRow);

        // Row 2: Name entry, Split toggle, New / Duplicate / Delete + Hint
        let bottomRow = new St.BoxLayout({
            style_class: 'tc-editor-toolbar-row',
            vertical: false
        });

        let nameLbl = new St.Label({
            style_class: 'tc-editor-field-label',
            text: 'Name:',
            y_align: Clutter.ActorAlign.CENTER
        });
        if (theme)
            nameLbl.set_style(`color: ${theme.fgMuted};`);
        bottomRow.add_child(nameLbl);

        this._nameEntry = new St.Entry({
            style_class: 'tc-editor-entry',
            can_focus: true,
            hint_text: 'Layout name'
        });
        if (theme) {
            this._nameEntry.set_style(
                `color: ${theme.fg}; ` +
                `caret-color: ${theme.fg}; ` +
                `background-color: ${theme.entryBg}; ` +
                `border: 1px solid ${theme.entryBorder}; ` +
                `selected-color: ${accent.fgOnAccent}; ` +
                `selection-background-color: ${accent.fillStrong};`
            );
        }
        this._nameEntry.clutter_text.connect('text-changed', () => {
            let layout = this._getCurrentLayout();
            if (layout) {
                let txt = this._nameEntry.get_text().trim();
                if (txt.length > 0) {
                    layout.name = txt;
                    this._refreshTabs();
                }
            }
        });
        bottomRow.add_child(this._nameEntry);

        this._splitModeBtn = new St.Button({
            style_class: 'tc-editor-btn',
            label: 'Split: Vertical |'
        });
        styleBtn(this._splitModeBtn);
        this._splitModeBtn.connect('clicked', () => {
            this._splitOrientation = (this._splitOrientation === 'vertical') ? 'horizontal' : 'vertical';
            this._updateSplitModeButton();
        });
        bottomRow.add_child(this._splitModeBtn);

        let newBtn = new St.Button({
            style_class: 'tc-editor-btn',
            label: '+ New'
        });
        styleBtn(newBtn);
        newBtn.connect('clicked', () => this._createNewLayout());
        bottomRow.add_child(newBtn);

        let dupBtn = new St.Button({
            style_class: 'tc-editor-btn',
            label: 'Duplicate'
        });
        styleBtn(dupBtn);
        dupBtn.connect('clicked', () => this._duplicateCurrentLayout());
        bottomRow.add_child(dupBtn);

        this._deleteLayoutBtn = new St.Button({
            style_class: 'tc-editor-btn tc-editor-btn-danger',
            label: 'Delete Layout'
        });
        this._deleteLayoutBtn.connect('clicked', () => this._deleteCurrentLayout());
        bottomRow.add_child(this._deleteLayoutBtn);

        let hintLbl = new St.Label({
            style_class: 'tc-editor-hint',
            text: 'Click: split • Shift+Click: flip V/H • Drag border: resize • Right-click: remove tile',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER
        });
        if (theme)
            hintLbl.set_style(`color: ${theme.fgMuted};`);
        bottomRow.add_child(hintLbl);

        this._toolbar.add_child(bottomRow);

        let barW = Math.min(wa.width - 32, 1120);
        this._toolbar.set_width(barW);
        this._toolbar.set_position(Math.round((wa.width - barW) / 2), TOOLBAR_MARGIN);
        this._root.add_child(this._toolbar);

        Main.uiGroup.add_child(this._root);

        this._updateSplitModeButton();
        this._refreshAll();
    }

    _updateSplitModeButton() {
        if (!this._splitModeBtn)
            return;
        if (this._splitOrientation === 'vertical') {
            this._splitModeBtn.set_label('Split: Vertical ⬌');
        } else {
            this._splitModeBtn.set_label('Split: Horizontal ⬍');
        }
    }

    _createNewLayout() {
        this._syncNameFromEntry();
        let newLayout = {
            id: Layouts.generateLayoutId(this._workingLayouts),
            name: `Custom ${this._workingLayouts.length + 1}`,
            tiles: [{ x: 0.0, y: 0.0, width: 1.0, height: 1.0 }]
        };
        this._workingLayouts.push(newLayout);
        this._currentIdx = this._workingLayouts.length - 1;
        this._refreshAll();
    }

    _duplicateCurrentLayout() {
        this._syncNameFromEntry();
        let cur = this._getCurrentLayout();
        if (!cur)
            return;
        let copy = Layouts.cloneLayouts([cur])[0];
        copy.id = Layouts.generateLayoutId(this._workingLayouts);
        copy.name = `${cur.name} Copy`;
        this._workingLayouts.splice(this._currentIdx + 1, 0, copy);
        this._currentIdx += 1;
        this._refreshAll();
    }

    _deleteCurrentLayout() {
        if (this._workingLayouts.length <= 1)
            return;
        this._workingLayouts.splice(this._currentIdx, 1);
        if (this._currentIdx >= this._workingLayouts.length)
            this._currentIdx = this._workingLayouts.length - 1;
        this._refreshAll();
    }

    _refreshAll() {
        let cur = this._getCurrentLayout();
        if (this._nameEntry && cur)
            this._nameEntry.set_text(cur.name);
        if (this._deleteLayoutBtn)
            this._deleteLayoutBtn.reactive = this._workingLayouts.length > 1;
        if (this._deleteLayoutBtn)
            this._deleteLayoutBtn.opacity = this._workingLayouts.length > 1 ? 255 : 100;
        this._refreshTabs();
        this._renderCanvas();
    }

    _refreshTabs() {
        if (!this._layoutTabsBox)
            return;
        this._layoutTabsBox.destroy_all_children();

        let cfg = this._getConfig();
        let accent = cfg.accent;
        let theme = cfg.theme;
        for (let i = 0; i < this._workingLayouts.length; i++) {
            let layout = this._workingLayouts[i];
            let isCurrent = (i === this._currentIdx);
            let tabBtn = new St.Button({
                style_class: isCurrent ? 'tc-editor-tab tc-editor-tab-active' : 'tc-editor-tab',
                label: layout.name
            });
            if (isCurrent) {
                tabBtn.set_style(
                    `color: ${accent.fgOnAccent}; ` +
                    `background-color: ${accent.fillStrong}; ` +
                    `border: 1px solid ${accent.borderBright};`
                );
            } else if (theme) {
                let rest = `color: ${theme.fgMuted}; background-color: ${theme.cardBg}; border: 1px solid ${theme.cardBorder};`;
                let hover = `color: ${theme.fg}; background-color: ${theme.btnHoverBg}; border: 1px solid ${theme.btnBorder};`;
                tabBtn.set_style(rest);
                tabBtn.connect('enter-event', () => tabBtn.set_style(hover));
                tabBtn.connect('leave-event', () => tabBtn.set_style(rest));
            }
            tabBtn.connect('clicked', () => {
                if (this._currentIdx !== i) {
                    this._syncNameFromEntry();
                    this._currentIdx = i;
                    this._refreshAll();
                }
            });
            this._layoutTabsBox.add_child(tabBtn);
        }
    }

    _renderCanvas() {
        if (!this._canvas)
            return;

        this._canvas.destroy_all_children();
        this._splitGuide.hide();

        let layout = this._getCurrentLayout();
        if (!layout)
            return;

        let cfg = this._getConfig();
        let accent = cfg.accent;
        let theme = cfg.theme;
        let wa = this._workArea;
        let localWa = { x: 0, y: 0, width: wa.width, height: wa.height };
        let radius = cfg.borderRadius;
        let defaultTileStyle = theme
            ? `border-radius: ${radius}px; background-color: ${theme.surfaceEditorTile}; border: 2px solid ${theme.zoneBorder};`
            : `border-radius: ${radius}px;`;

        // 1. Render editable tile boxes
        for (let i = 0; i < layout.tiles.length; i++) {
            let tile = layout.tiles[i];
            let rect = Layouts.computeTilePixelRect(
                tile, localWa, Math.max(6, cfg.innerGap), Math.max(6, cfg.outerGap), false
            );

            let tileActor = new St.Widget({
                style_class: 'tc-editor-tile',
                reactive: true,
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height
            });
            tileActor.set_style(defaultTileStyle);

            // Center dimension badge (tile number + width% × height%)
            let pctW = Math.round(tile.width * 100);
            let pctH = Math.round(tile.height * 100);
            let centerBox = new St.BoxLayout({
                style_class: 'tc-editor-tile-info',
                vertical: true,
                reactive: false
            });
            let numLabel = new St.Label({
                style_class: 'tc-editor-tile-num',
                text: `${i + 1}`
            });
            let dimLabel = new St.Label({
                style_class: 'tc-editor-tile-dim',
                text: `${pctW}% × ${pctH}%`
            });
            if (theme) {
                numLabel.set_style(`color: ${theme.fg};`);
                dimLabel.set_style(`color: ${theme.fgMuted};`);
            }
            centerBox.add_child(numLabel);
            centerBox.add_child(dimLabel);

            let infoW = Math.min(rect.width - 12, 130);
            let infoH = 54;
            centerBox.set_position(
                Math.round((rect.width - infoW) / 2),
                Math.round((rect.height - infoH) / 2)
            );
            centerBox.set_size(infoW, infoH);
            tileActor.add_child(centerBox);

            // Delete tile '×' button (if more than 1 tile)
            let delBtn = null;
            if (layout.tiles.length > 1) {
                delBtn = new St.Button({
                    style_class: 'tc-editor-tile-delete',
                    label: '✕',
                    x: Math.max(6, rect.width - 34),
                    y: 8,
                    width: 26,
                    height: 26
                });
                if (theme) {
                    delBtn.set_style(
                        `color: ${theme.fg}; ` +
                        `background-color: ${theme.badgeBg}; ` +
                        `border: 1px solid ${theme.badgeBorder};`
                    );
                }
                delBtn.connect('enter-event', () => {
                    if (this._splitGuide)
                        this._splitGuide.hide();
                    delBtn.set_style(
                        'color: #ffffff; ' +
                        'background-color: rgba(224, 72, 72, 0.95); ' +
                        'border: 1px solid rgba(255, 160, 160, 0.95);'
                    );
                });
                delBtn.connect('leave-event', () => {
                    if (theme) {
                        delBtn.set_style(
                            `color: ${theme.fg}; ` +
                            `background-color: ${theme.badgeBg}; ` +
                            `border: 1px solid ${theme.badgeBorder};`
                        );
                    } else {
                        delBtn.set_style(null);
                    }
                });
                delBtn.connect('clicked', () => {
                    if (Layouts.deleteTile(layout, i)) {
                        this._renderCanvas();
                    }
                });
                tileActor.add_child(delBtn);
            }

            // Pointer hover & motion inside tile -> highlight with accent & show live split guide
            tileActor.connect('enter-event', () => {
                if (!this._draggingDivider) {
                    tileActor.set_style(
                        `border-radius: ${radius}px; ` +
                        `background-color: ${accent.fillHover}; ` +
                        `border: 2px solid ${accent.border};`
                    );
                }
            });

            tileActor.connect('motion-event', (_actor, event) => {
                if (this._draggingDivider)
                    return Clutter.EVENT_PROPAGATE;
                if (delBtn && (event.get_source() === delBtn || delBtn.contains(event.get_source()))) {
                    this._splitGuide.hide();
                    return Clutter.EVENT_PROPAGATE;
                }
                this._updateSplitGuide(tile, rect, event);
                return Clutter.EVENT_PROPAGATE;
            });

            tileActor.connect('leave-event', () => {
                tileActor.set_style(defaultTileStyle);
                if (!this._draggingDivider)
                    this._splitGuide.hide();
            });

            tileActor.connect('button-press-event', (_actor, event) => {
                if (this._draggingDivider)
                    return Clutter.EVENT_STOP;

                // Let the delete button handle its own clicks without triggering a tile split
                if (delBtn && (event.get_source() === delBtn || delBtn.contains(event.get_source())))
                    return Clutter.EVENT_PROPAGATE;

                if (this._root)
                    this._root.grab_key_focus();

                let button = event.get_button();
                if (button === 3) {
                    // Right-click deletes & merges tile
                    if (layout.tiles.length > 1 && Layouts.deleteTile(layout, i)) {
                        this._renderCanvas();
                    }
                    return Clutter.EVENT_STOP;
                }

                if (button === 1) {
                    let { orientation, ratio } = this._computeSplitFromEvent(tile, rect, event);
                    if (Layouts.splitTile(layout, i, orientation, ratio)) {
                        this._renderCanvas();
                    }
                    return Clutter.EVENT_STOP;
                }

                return Clutter.EVENT_PROPAGATE;
            });

            this._canvas.add_child(tileActor);
        }

        // 2. Render interactive draggable divider handles on top of tiles
        let dividers = Layouts.findDividers(layout);
        for (let div of dividers) {
            let handle = new St.Widget({
                style_class: div.orientation === 'vertical'
                    ? 'tc-editor-divider tc-editor-divider-v'
                    : 'tc-editor-divider tc-editor-divider-h',
                reactive: true
            });

            let pill = null;
            if (div.orientation === 'vertical') {
                let x = Math.round(div.pos * wa.width) - Math.floor(DIVIDER_HIT_SIZE / 2);
                let y = Math.round(div.start * wa.height) + 12;
                let h = Math.max(24, Math.round((div.end - div.start) * wa.height) - 24);
                handle.set_position(x, y);
                handle.set_size(DIVIDER_HIT_SIZE, h);

                pill = new St.Widget({
                    style_class: 'tc-editor-divider-pill',
                    reactive: false,
                    x: Math.floor((DIVIDER_HIT_SIZE - 6) / 2),
                    y: Math.max(4, Math.round((h - 48) / 2)),
                    width: 6,
                    height: Math.min(48, Math.max(16, h - 8))
                });
                handle.add_child(pill);
            } else {
                let x = Math.round(div.start * wa.width) + 12;
                let y = Math.round(div.pos * wa.height) - Math.floor(DIVIDER_HIT_SIZE / 2);
                let w = Math.max(24, Math.round((div.end - div.start) * wa.width) - 24);
                handle.set_position(x, y);
                handle.set_size(w, DIVIDER_HIT_SIZE);

                pill = new St.Widget({
                    style_class: 'tc-editor-divider-pill',
                    reactive: false,
                    x: Math.max(4, Math.round((w - 48) / 2)),
                    y: Math.floor((DIVIDER_HIT_SIZE - 6) / 2),
                    width: Math.min(48, Math.max(16, w - 8)),
                    height: 6
                });
                handle.add_child(pill);
            }

            let defaultPillStyle = theme ? `background-color: ${theme.dividerPill};` : '';
            if (pill && defaultPillStyle)
                pill.set_style(defaultPillStyle);

            handle.connect('enter-event', () => {
                this._splitGuide.hide();
                handle.add_style_pseudo_class('hover');
                if (pill) {
                    pill.set_style(
                        `background-color: ${accent.glow}; ` +
                        `box-shadow: 0 0 10px ${accent.border};`
                    );
                }
            });

            handle.connect('leave-event', () => {
                if (this._draggingDivider !== div) {
                    handle.remove_style_pseudo_class('hover');
                    if (pill)
                        pill.set_style(defaultPillStyle);
                }
            });

            handle.connect('button-press-event', (_actor, event) => {
                if (event.get_button() === 1) {
                    this._splitGuide.hide();
                    this._draggingDivider = div;
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });

            this._canvas.add_child(handle);
        }
    }

    _computeSplitFromEvent(tile, tileLocalRect, event) {
        let [stageX, stageY] = event.get_coords();
        let state = event.get_state();
        let shiftHeld = (state & Clutter.ModifierType.SHIFT_MASK) !== 0;
        let ctrlHeld = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;

        let orientation = this._splitOrientation;
        if (shiftHeld)
            orientation = (orientation === 'vertical') ? 'horizontal' : 'vertical';

        let localX = stageX - this._workArea.x;
        let localY = stageY - this._workArea.y;

        let rawRatio;
        if (orientation === 'vertical') {
            rawRatio = (localX - tileLocalRect.x) / Math.max(1, tileLocalRect.width);
        } else {
            rawRatio = (localY - tileLocalRect.y) / Math.max(1, tileLocalRect.height);
        }

        // Snap to 5% increments by default, or 1% when holding Ctrl
        let step = ctrlHeld ? 0.01 : 0.05;
        let snapped = Math.round(rawRatio / step) * step;
        snapped = Math.max(0.15, Math.min(0.85, snapped));

        return { orientation, ratio: snapped };
    }

    _updateSplitGuide(tile, tileLocalRect, event) {
        if (!this._splitGuide)
            return;

        let { orientation, ratio } = this._computeSplitFromEvent(tile, tileLocalRect, event);

        if (orientation === 'vertical') {
            let gx = tileLocalRect.x + Math.round(tileLocalRect.width * ratio) - 1;
            this._splitGuide.set_position(gx, tileLocalRect.y + 4);
            this._splitGuide.set_size(3, Math.max(8, tileLocalRect.height - 8));
        } else {
            let gy = tileLocalRect.y + Math.round(tileLocalRect.height * ratio) - 1;
            this._splitGuide.set_position(tileLocalRect.x + 4, gy);
            this._splitGuide.set_size(Math.max(8, tileLocalRect.width - 8), 3);
        }

        this._splitGuide.show();
    }

    _onStageCapturedEvent(event) {
        if (!this._draggingDivider || !this._open)
            return Clutter.EVENT_PROPAGATE;

        let type = event.type();
        if (type === Clutter.EventType.MOTION) {
            let [stageX, stageY] = event.get_coords();
            let state = event.get_state();
            let ctrlHeld = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;
            let step = ctrlHeld ? 0.01 : 0.05;

            let wa = this._workArea;
            let rawPos = (this._draggingDivider.orientation === 'vertical')
                ? (stageX - wa.x) / Math.max(1, wa.width)
                : (stageY - wa.y) / Math.max(1, wa.height);

            let snapped = Math.round(rawPos / step) * step;
            let layout = this._getCurrentLayout();
            if (Layouts.moveDivider(layout, this._draggingDivider, snapped)) {
                this._renderCanvas();
            }
            return Clutter.EVENT_STOP;
        }

        if (type === Clutter.EventType.BUTTON_RELEASE) {
            this._draggingDivider = null;
            this._renderCanvas();
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    destroy() {
        this.close(false);
    }
};
