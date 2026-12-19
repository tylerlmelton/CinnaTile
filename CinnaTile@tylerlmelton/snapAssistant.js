// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Windows 11 / Tiling Shell-style Top-Edge Snap Assistant.
// Slides down from the top center of the monitor when dragging a window to the top edge,
// letting the user drop the window onto any tile (or spanned tiles) of any saved layout.

const Clutter = imports.gi.Clutter;
const St = imports.gi.St;
const Main = imports.ui.main;

const Extension = imports.ui.extension;
const Me = (typeof Extension.getCurrentExtension === 'function')
    ? Extension.getCurrentExtension()
    : null;
const Layouts = Me ? Me.imports.layouts : require('./layouts');

const MINI_CARD_WIDTH = 112;
const MINI_CARD_HEIGHT = 64;
const MINI_TILE_GAP = 3;
const BAR_TOP_MARGIN = 10;
const BAR_PAD_X = 14;
const BAR_PAD_Y = 12;
const CARD_SPACING = 12;
const LABEL_HEIGHT = 20;
const HITBOX_PADDING = 36;

var SnapAssistant = class SnapAssistant {
    constructor(getConfigFn, getLayoutsFn, getActiveLayoutIdFn, tiler, previewOverlay) {
        this._getConfig = getConfigFn;
        this._getLayouts = getLayoutsFn;
        this._getActiveLayoutId = getActiveLayoutIdFn;
        this._tiler = tiler;
        this._preview = previewOverlay;

        this._visible = false;
        this._monitorIndex = -1;
        this._workArea = null;
        this._barRect = null;

        // Rendered layout cards with exact screen-space hitboxes for pointer polling
        // [{ layout, cardRect, tileBoxes: [{ actor, absRect, index, highlighted }] }]
        this._cards = [];
        this._builtCacheKey = null;
        this._hoveredCardIdx = -1;
        this._spanAnchorIdx = -1;
        this._hoveredIndices = [];
        this._selection = null;
        this._lastPx = null;
        this._lastPy = null;
        this._lastSpanHeld = null;

        this.actor = new St.Widget({
            style_class: 'tc-snap-assistant',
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

    isPointInTriggerOrBar(px, py, monitorIndex, workArea = null, snapThreshold = null) {
        let wa = workArea || this._tiler.getWorkArea(monitorIndex);
        let threshold = Math.max(8, (snapThreshold != null ? snapThreshold : this._getConfig().snapAssistantThreshold) || 24);

        // Top trigger strip across middle 80% of monitor (avoids top-left/top-right corner tiling)
        let cornerMargin = Math.min(120, Math.round(wa.width * 0.1));
        let inTopTrigger = (
            py >= wa.y - 4 &&
            py <= wa.y + threshold &&
            px >= wa.x + cornerMargin &&
            px <= wa.x + wa.width - cornerMargin
        );

        if (inTopTrigger)
            return true;

        if (this._visible && this._monitorIndex === monitorIndex && this._barRect) {
            let b = this._barRect;
            if (px >= b.x - HITBOX_PADDING &&
                px <= b.x + b.width + HITBOX_PADDING &&
                py >= b.y - BAR_TOP_MARGIN - 8 &&
                py <= b.y + b.height + HITBOX_PADDING) {
                return true;
            }
        }

        return false;
    }

    _computeBarCacheKey(layouts, wa, activeId, cfg) {
        let theme = cfg.theme;
        let accent = cfg.accent;
        let themeSig = theme
            ? `${theme.surface}|${theme.surfaceBorder}|${theme.cardBg}|${theme.miniTileBg}|${theme.fg}`
            : 'none';
        let accentSig = accent
            ? `${accent.border}|${accent.fillSoft}|${accent.fillStrong}`
            : 'none';
        let layoutsSig = layouts.map(l =>
            `${l.id}:${l.name}:${l.tiles.map(t => `${t.x},${t.y},${t.width},${t.height}`).join(';')}`
        ).join('|');
        return `${this._monitorIndex}|${wa.x},${wa.y},${wa.width},${wa.height}|${activeId}|${themeSig}|${accentSig}|${layoutsSig}`;
    }

    show(monitorIndex, workArea = null) {
        if (this._visible && this._monitorIndex === monitorIndex)
            return;

        let layouts = this._getLayouts();
        if (!layouts || layouts.length === 0)
            return;

        let wa = workArea || this._tiler.getWorkArea(monitorIndex);
        let cfg = this._getConfig();
        let activeId = this._getActiveLayoutId(monitorIndex);

        this._monitorIndex = monitorIndex;
        this._workArea = wa;
        this._hoveredCardIdx = -1;
        this._spanAnchorIdx = -1;
        this._hoveredIndices = [];
        this._selection = null;
        this._lastPx = null;
        this._lastPy = null;
        this._lastSpanHeld = null;

        let cacheKey = this._computeBarCacheKey(layouts, wa, activeId, cfg);
        if (cacheKey !== this._builtCacheKey) {
            this._buildBar(layouts, wa, activeId, cfg);
            this._builtCacheKey = cacheKey;
        } else {
            this._updateVisualHighlights(cfg);
        }

        this._visible = true;
        Main.uiGroup.set_child_above_sibling(this.actor, null);

        let animate = cfg.enableAnimations && Main.animations_enabled;
        let slideOffset = -(this._barRect.height + BAR_TOP_MARGIN);
        let wasActorVisible = this.actor.visible;
        this.actor.remove_all_transitions();

        if (animate) {
            if (!wasActorVisible) {
                this.actor.translation_y = slideOffset;
                this.actor.opacity = 0;
                this.actor.show();
            }
            this.actor.ease({
                translation_y: 0,
                opacity: 255,
                duration: 150,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC
            });
        } else {
            this.actor.translation_y = 0;
            this.actor.opacity = 255;
            this.actor.show();
        }
    }

    hide() {
        if (!this._visible)
            return;

        this._visible = false;
        this._hoveredCardIdx = -1;
        this._spanAnchorIdx = -1;
        this._hoveredIndices = [];
        this._selection = null;
        this._lastPx = null;
        this._lastPy = null;
        this._lastSpanHeld = null;
        this._preview.hide();

        let cfg = this._getConfig();
        let animate = cfg.enableAnimations && Main.animations_enabled;

        this.actor.remove_all_transitions();
        if (animate && this._barRect) {
            let slideOffset = -(this._barRect.height + BAR_TOP_MARGIN);
            this.actor.ease({
                translation_y: slideOffset,
                opacity: 0,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    if (!this._visible) {
                        this.actor.hide();
                        this.actor.translation_y = 0;
                    }
                }
            });
        } else {
            this.actor.translation_y = 0;
            this.actor.hide();
        }
    }

    _buildBar(layouts, wa, activeId, cfg) {
        this.actor.destroy_all_children();
        this._cards = [];

        // Fit up to max cards per row gracefully if user creates many layouts
        let maxBarWidth = Math.max(300, wa.width - 80);
        let cardsPerRow = Math.max(1, Math.floor((maxBarWidth - BAR_PAD_X * 2 + CARD_SPACING) / (MINI_CARD_WIDTH + CARD_SPACING)));
        let numCols = Math.min(layouts.length, cardsPerRow);
        let numRows = Math.ceil(layouts.length / numCols);

        let cardTotalH = MINI_CARD_HEIGHT + LABEL_HEIGHT;
        let barW = BAR_PAD_X * 2 + numCols * MINI_CARD_WIDTH + (numCols - 1) * CARD_SPACING;
        let barH = BAR_PAD_Y * 2 + numRows * cardTotalH + (numRows - 1) * CARD_SPACING;

        let barX = wa.x + Math.round((wa.width - barW) / 2);
        let barY = wa.y + BAR_TOP_MARGIN;

        this._barRect = { x: barX, y: barY, width: barW, height: barH };
        this.actor.set_position(barX, barY);
        this.actor.set_size(barW, barH);

        let theme = cfg.theme;
        let accent = cfg.accent;
        if (theme) {
            this.actor.set_style(
                `background-color: ${theme.surface}; ` +
                `border: 1px solid ${theme.surfaceBorder}; ` +
                `box-shadow: ${theme.shadow};`
            );
        }

        let miniRestStyle = theme
            ? `background-color: ${theme.miniTileBg}; border: 1px solid ${theme.miniTileBorder};`
            : null;
        let cardRestStyle = theme
            ? `background-color: ${theme.cardBg}; border: 1px solid ${theme.cardBorder};`
            : null;
        let cardActiveStyle = `border: 1px solid ${accent.border}; background-color: ${accent.fillSoft};`;

        for (let idx = 0; idx < layouts.length; idx++) {
            let layout = layouts[idx];
            let col = idx % numCols;
            let row = Math.floor(idx / numCols);

            // Center partial last row
            let itemsInRow = (row === numRows - 1) ? (layouts.length - row * numCols) : numCols;
            let rowW = itemsInRow * MINI_CARD_WIDTH + (itemsInRow - 1) * CARD_SPACING;
            let rowStartX = Math.round((barW - rowW) / 2);

            let relCardX = rowStartX + col * (MINI_CARD_WIDTH + CARD_SPACING);
            let relCardY = BAR_PAD_Y + row * (cardTotalH + CARD_SPACING);

            let isActive = (layout.id === activeId);

            let previewBg = new St.Widget({
                style_class: isActive ? 'tc-snap-card tc-snap-card-active' : 'tc-snap-card',
                reactive: false
            });
            previewBg.set_position(relCardX, relCardY);
            previewBg.set_size(MINI_CARD_WIDTH, MINI_CARD_HEIGHT);
            if (isActive) {
                previewBg.set_style(cardActiveStyle);
            } else if (cardRestStyle) {
                previewBg.set_style(cardRestStyle);
            }
            this.actor.add_child(previewBg);

            let tileBoxes = [];
            let innerPad = 5;
            let innerW = MINI_CARD_WIDTH - innerPad * 2;
            let innerH = MINI_CARD_HEIGHT - innerPad * 2;

            for (let tIdx = 0; tIdx < layout.tiles.length; tIdx++) {
                let t = layout.tiles[tIdx];
                let tx = innerPad + Math.round(t.x * innerW);
                let ty = innerPad + Math.round(t.y * innerH);
                let tx2 = innerPad + Math.round((t.x + t.width) * innerW);
                let ty2 = innerPad + Math.round((t.y + t.height) * innerH);

                let padL = t.x <= Layouts.EPS ? 0 : Math.ceil(MINI_TILE_GAP / 2);
                let padR = (t.x + t.width) >= 1 - Layouts.EPS ? 0 : Math.floor(MINI_TILE_GAP / 2);
                let padT = t.y <= Layouts.EPS ? 0 : Math.ceil(MINI_TILE_GAP / 2);
                let padB = (t.y + t.height) >= 1 - Layouts.EPS ? 0 : Math.floor(MINI_TILE_GAP / 2);

                let rx = tx + padL;
                let ry = ty + padT;
                let rw = Math.max(8, (tx2 - tx) - padL - padR);
                let rh = Math.max(8, (ty2 - ty) - padT - padB);

                let miniTile = new St.Widget({
                    style_class: 'tc-snap-mini-tile',
                    reactive: false
                });
                miniTile.set_position(rx, ry);
                miniTile.set_size(rw, rh);
                if (miniRestStyle) {
                    miniTile.set_style(miniRestStyle);
                }
                previewBg.add_child(miniTile);

                tileBoxes.push({
                    actor: miniTile,
                    index: tIdx,
                    highlighted: false,
                    absRect: {
                        x: barX + relCardX + rx,
                        y: barY + relCardY + ry,
                        width: rw,
                        height: rh
                    }
                });
            }

            let label = new St.Label({
                style_class: isActive ? 'tc-snap-card-label tc-snap-card-label-active' : 'tc-snap-card-label',
                text: layout.name
            });
            if (theme) {
                label.set_style(`color: ${isActive ? theme.fg : theme.fgMuted};`);
            }
            label.set_position(relCardX, relCardY + MINI_CARD_HEIGHT + 4);
            label.set_size(MINI_CARD_WIDTH, LABEL_HEIGHT);
            this.actor.add_child(label);

            this._cards.push({
                layout,
                previewBg,
                cardAbsRect: {
                    x: barX + relCardX,
                    y: barY + relCardY,
                    width: MINI_CARD_WIDTH,
                    height: MINI_CARD_HEIGHT
                },
                tileBoxes
            });
        }
    }

    /**
     * Poll pointer position against Snap Assistant miniature tiles.
     * Returns selection object if hovering a tile, or null.
     */
    updatePointer(px, py, spanHeld) {
        if (!this._visible || !this._workArea)
            return null;

        if (px === this._lastPx && py === this._lastPy && spanHeld === this._lastSpanHeld)
            return this._selection;
        this._lastPx = px;
        this._lastPy = py;
        this._lastSpanHeld = spanHeld;

        let hitCardIdx = -1;
        let hitTileIdx = -1;

        for (let cIdx = 0; cIdx < this._cards.length; cIdx++) {
            let card = this._cards[cIdx];
            let r = card.cardAbsRect;
            if (px >= r.x && px <= r.x + r.width && py >= r.y && py <= r.y + r.height) {
                hitCardIdx = cIdx;
                // Find exact mini-tile or closest mini-tile inside this card
                for (let tb of card.tileBoxes) {
                    let tr = tb.absRect;
                    if (px >= tr.x - 2 && px <= tr.x + tr.width + 2 &&
                        py >= tr.y - 2 && py <= tr.y + tr.height + 2) {
                        hitTileIdx = tb.index;
                        break;
                    }
                }
                if (hitTileIdx < 0 && card.tileBoxes.length > 0) {
                    let bestDist = Infinity;
                    for (let tb of card.tileBoxes) {
                        let tr = tb.absRect;
                        let dist = Math.hypot(px - (tr.x + tr.width / 2), py - (tr.y + tr.height / 2));
                        if (dist < bestDist) {
                            bestDist = dist;
                            hitTileIdx = tb.index;
                        }
                    }
                }
                break;
            }
        }

        if (hitCardIdx < 0 || hitTileIdx < 0) {
            if (this._hoveredCardIdx !== -1 || this._hoveredIndices.length > 0) {
                this._hoveredCardIdx = -1;
                this._spanAnchorIdx = -1;
                this._hoveredIndices = [];
                this._selection = null;
                this._updateVisualHighlights();
                this._preview.hide();
            }
            return null;
        }

        let card = this._cards[hitCardIdx];
        let layout = card.layout;

        let indices = [];
        if (spanHeld && this._hoveredCardIdx === hitCardIdx && this._spanAnchorIdx >= 0) {
            let anchorTile = layout.tiles[this._spanAnchorIdx];
            let curTile = layout.tiles[hitTileIdx];
            let spanNorm = Layouts.unionNormalizedRects([anchorTile, curTile]);
            for (let i = 0; i < layout.tiles.length; i++) {
                let t = layout.tiles[i];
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
                indices = [hitTileIdx];
        } else {
            this._spanAnchorIdx = hitTileIdx;
            indices = [hitTileIdx];
        }

        let changed = (hitCardIdx !== this._hoveredCardIdx ||
            indices.length !== this._hoveredIndices.length ||
            indices.some((v, k) => v !== this._hoveredIndices[k]));

        if (!changed && this._selection)
            return this._selection;

        this._hoveredCardIdx = hitCardIdx;
        this._hoveredIndices = indices;

        let selectedTiles = indices.map(i => layout.tiles[i]);
        let normRect = Layouts.unionNormalizedRects(selectedTiles);
        let cfg = this._getConfig();
        let pixelRect = Layouts.computeTilePixelRect(
            normRect, this._workArea, cfg.innerGap, cfg.outerGap, cfg.smartGaps
        );

        this._selection = {
            layout,
            monitorIndex: this._monitorIndex,
            tileIndices: indices,
            normRect,
            pixelRect
        };

        this._updateVisualHighlights(cfg);
        this._preview.show(pixelRect, this.actor);

        return this._selection;
    }

    _updateVisualHighlights(cfgArg = null) {
        let cfg = cfgArg || this._getConfig();
        let theme = cfg.theme;
        let accent = cfg.accent;
        let hoveredSet = this._hoveredIndices.length > 0 ? new Set(this._hoveredIndices) : null;
        let restStyle = theme
            ? `background-color: ${theme.miniTileBg}; border: 1px solid ${theme.miniTileBorder};`
            : null;
        let hoverStyle =
            `background-color: ${accent.fillStrong}; ` +
            `border: 1px solid ${accent.borderBright};`;

        for (let cIdx = 0; cIdx < this._cards.length; cIdx++) {
            let card = this._cards[cIdx];
            let isCardHovered = (cIdx === this._hoveredCardIdx);
            for (let tb of card.tileBoxes) {
                let wantHighlight = Boolean(isCardHovered && hoveredSet && hoveredSet.has(tb.index));
                if (wantHighlight === tb.highlighted)
                    continue;
                tb.highlighted = wantHighlight;
                if (wantHighlight) {
                    tb.actor.add_style_pseudo_class('hover');
                    tb.actor.set_style(hoverStyle);
                } else {
                    tb.actor.remove_style_pseudo_class('hover');
                    tb.actor.set_style(restStyle);
                }
            }
        }
    }

    destroy() {
        this.actor.remove_all_transitions();
        if (this.actor.get_parent())
            this.actor.get_parent().remove_child(this.actor);
        this.actor.destroy();
        this.actor = null;
        this._cards = [];
        this._builtCacheKey = null;
    }
};
