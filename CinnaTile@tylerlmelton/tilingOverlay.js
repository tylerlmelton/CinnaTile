// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Full-monitor drag-to-tile zone overlay with multi-tile spanning support.

const Clutter = imports.gi.Clutter;
const St = imports.gi.St;
const Main = imports.ui.main;

const Extension = imports.ui.extension;
const Me = (typeof Extension.getCurrentExtension === 'function')
    ? Extension.getCurrentExtension()
    : null;
const Layouts = Me ? Me.imports.layouts : require('./layouts');
const BackdropBlur = Me ? Me.imports.backdropBlur : require('./backdropBlur');

var TilingOverlay = class TilingOverlay {
    constructor(getConfigFn, tiler, previewOverlay) {
        this._getConfig = getConfigFn;
        this._tiler = tiler;
        this._preview = previewOverlay;

        this._visible = false;
        this._monitorIndex = -1;
        this._layout = null;
        this._workArea = null;
        this._tileActors = [];

        this._spanAnchorIdx = -1;
        this._selectedIndices = [];
        this._selection = null;

        this.actor = new St.Widget({
            style_class: 'tc-tiling-overlay',
            reactive: false,
            visible: false
        });
        Main.uiGroup.add_child(this.actor);
    }

    isVisible() {
        return this._visible;
    }

    getSelection() {
        return this._selection;
    }

    show(monitorIndex, layout) {
        if (!layout || !layout.tiles || layout.tiles.length === 0)
            return;

        let needsRebuild = (!this._visible ||
            this._monitorIndex !== monitorIndex ||
            !this._layout ||
            this._layout.id !== layout.id ||
            this._tileActors.length !== layout.tiles.length);

        this._monitorIndex = monitorIndex;
        this._layout = layout;
        this._workArea = this._tiler.getWorkArea(monitorIndex);

        if (needsRebuild) {
            this._rebuildTiles();
            this._spanAnchorIdx = -1;
            this._selectedIndices = [];
            this._selection = null;
        }

        if (!this._visible) {
            this._visible = true;
            Main.uiGroup.set_child_above_sibling(this.actor, null);
            let cfg = this._getConfig();
            let animate = cfg.enableAnimations && Main.animations_enabled;
            this.actor.remove_all_transitions();
            if (animate) {
                this.actor.opacity = 0;
                this.actor.show();
                this.actor.ease({
                    opacity: 255,
                    duration: 120,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD
                });
            } else {
                this.actor.opacity = 255;
                this.actor.show();
            }
        }
    }

    hide() {
        if (!this._visible)
            return;

        this._visible = false;
        this._spanAnchorIdx = -1;
        this._selectedIndices = [];
        this._selection = null;
        this._preview.hide();

        let cfg = this._getConfig();
        let animate = cfg.enableAnimations && Main.animations_enabled;
        this.actor.remove_all_transitions();
        if (animate) {
            this.actor.ease({
                opacity: 0,
                duration: 100,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (!this._visible)
                        this.actor.hide();
                }
            });
        } else {
            this.actor.hide();
        }
    }

    _clearTiles() {
        for (let i = 0; i < this._tileActors.length; i++) {
            let item = this._tileActors[i];
            if (item.backdrop) {
                item.backdrop.destroy();
                item.backdrop = null;
            }
        }
        this.actor.destroy_all_children();
        this._tileActors = [];
    }

    _rebuildTiles() {
        this._clearTiles();

        let cfg = this._getConfig();
        let theme = cfg.theme;
        let wa = this._workArea;
        let radius = cfg.borderRadius;
        let blur = Math.max(0, Number(cfg.overlayBlur) || 0);

        this.actor.set_position(wa.x, wa.y);
        this.actor.set_size(wa.width, wa.height);

        let defaultZoneStyle = theme
            ? `border-radius: ${radius}px; background-color: ${theme.surfaceOverlay}; border: 2px solid ${theme.zoneBorder};`
            : `border-radius: ${radius}px;`;

        for (let i = 0; i < this._layout.tiles.length; i++) {
            let tile = this._layout.tiles[i];
            let rect = Layouts.computeTilePixelRect(
                tile, wa, cfg.innerGap, cfg.outerGap, cfg.smartGaps
            );

            let container = new Clutter.Actor({ reactive: false });
            container.set_position(rect.x - wa.x, rect.y - wa.y);
            container.set_size(rect.width, rect.height);
            this.actor.add_child(container);

            let backdrop = null;
            if (blur > 0) {
                backdrop = new BackdropBlur.BackdropBlur();
                container.add_child(backdrop.actor);
                backdrop.update(rect, blur, radius);
            }

            let box = new St.Bin({
                style_class: 'tc-zone-tile',
                reactive: false
            });
            box.set_position(0, 0);
            box.set_size(rect.width, rect.height);
            box.set_style(defaultZoneStyle);

            if (cfg.showTileNumbers) {
                let badge = new St.Label({
                    style_class: 'tc-zone-number',
                    text: `${i + 1}`,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER
                });
                if (theme) {
                    badge.set_style(
                        `color: ${theme.fg}; ` +
                        `background-color: ${theme.badgeBg}; ` +
                        `border: 1px solid ${theme.badgeBorder};`
                    );
                }
                box.set_child(badge);
            }

            container.add_child(box);
            this._tileActors.push({ container, backdrop, actor: box, rect, tile, highlighted: false });
        }
    }

    /**
     * Update hover state given global pointer coordinates (px, py) and whether the
     * multi-tile span modifier is held.
     */
    updatePointer(px, py, spanHeld) {
        if (!this._visible || !this._layout || !this._workArea)
            return null;

        let idx = Layouts.findTileIndexAtPoint(this._layout, px, py, this._workArea);
        if (idx < 0) {
            this._selectedIndices = [];
            this._selection = null;
            this._updateVisualSelection();
            this._preview.hide();
            return null;
        }

        let indices = [];
        if (spanHeld) {
            if (this._spanAnchorIdx < 0 || this._spanAnchorIdx >= this._layout.tiles.length)
                this._spanAnchorIdx = idx;

            let anchorTile = this._layout.tiles[this._spanAnchorIdx];
            let curTile = this._layout.tiles[idx];
            let spanNorm = Layouts.unionNormalizedRects([anchorTile, curTile]);

            // Include every tile whose center lies within the spanned bounding box
            for (let i = 0; i < this._layout.tiles.length; i++) {
                let t = this._layout.tiles[i];
                let cx = t.x + t.width / 2;
                let cy = t.y + t.height / 2;
                if (cx >= spanNorm.x - Layouts.EPS &&
                    cx <= spanNorm.x + spanNorm.width + Layouts.EPS &&
                    cy >= spanNorm.y - Layouts.EPS &&
                    cy <= spanNorm.y + spanNorm.height + Layouts.EPS) {
                    indices.push(i);
                }
            }
            if (indices.length === 0)
                indices = [idx];
        } else {
            this._spanAnchorIdx = idx;
            indices = [idx];
        }

        let changed = indices.length !== this._selectedIndices.length ||
            indices.some((val, k) => val !== this._selectedIndices[k]);

        if (!changed && this._selection)
            return this._selection;

        this._selectedIndices = indices;

        let selectedTiles = indices.map(i => this._layout.tiles[i]);
        let normRect = Layouts.unionNormalizedRects(selectedTiles);
        let cfg = this._getConfig();
        let pixelRect = Layouts.computeTilePixelRect(
            normRect, this._workArea, cfg.innerGap, cfg.outerGap, cfg.smartGaps
        );

        this._selection = {
            layout: this._layout,
            monitorIndex: this._monitorIndex,
            tileIndices: indices,
            normRect,
            pixelRect
        };

        this._updateVisualSelection(cfg);
        this._preview.show(pixelRect, this.actor);

        return this._selection;
    }

    _updateVisualSelection(cfgArg = null) {
        let selectedSet = this._selectedIndices.length > 0 ? new Set(this._selectedIndices) : null;
        let cfg = cfgArg || this._getConfig();
        let accent = cfg.accent;
        let theme = cfg.theme;
        let radius = cfg.borderRadius;
        let restStyle = theme
            ? `border-radius: ${radius}px; background-color: ${theme.surfaceOverlay}; border: 2px solid ${theme.zoneBorder};`
            : `border-radius: ${radius}px;`;
        let hoverStyle =
            `border-radius: ${radius}px; ` +
            `background-color: ${accent.fillSoft}; ` +
            `border: 2px solid ${accent.border};`;
        for (let i = 0; i < this._tileActors.length; i++) {
            let item = this._tileActors[i];
            let wantHighlight = Boolean(selectedSet && selectedSet.has(i));
            if (wantHighlight === item.highlighted)
                continue;
            item.highlighted = wantHighlight;
            if (wantHighlight) {
                item.actor.add_style_pseudo_class('hover');
                item.actor.set_style(hoverStyle);
            } else {
                item.actor.remove_style_pseudo_class('hover');
                item.actor.set_style(restStyle);
            }
        }
    }

    destroy() {
        this.actor.remove_all_transitions();
        this._clearTiles();
        if (this.actor.get_parent())
            this.actor.get_parent().remove_child(this.actor);
        this.actor.destroy();
        this.actor = null;
    }
};
