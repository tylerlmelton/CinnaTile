// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Smooth animated preview box showing the exact destination geometry before dropping a window.

const Clutter = imports.gi.Clutter;
const St = imports.gi.St;
const Main = imports.ui.main;

const Extension = imports.ui.extension;
const Me = (typeof Extension.getCurrentExtension === 'function')
    ? Extension.getCurrentExtension()
    : null;
const BackdropBlur = Me ? Me.imports.backdropBlur : require('./backdropBlur');

var TilePreviewOverlay = class TilePreviewOverlay {
    constructor(getConfigFn) {
        this._getConfig = getConfigFn;
        this._showing = false;
        this._lastRect = null;
        this._lastStyle = null;
        this._lastBelowActor = null;

        this.actor = new Clutter.Actor({
            reactive: false,
            visible: false
        });
        this.actor.set_pivot_point(0, 0);

        this._backdrop = new BackdropBlur.BackdropBlur();
        this.actor.add_child(this._backdrop.actor);

        this._surface = new St.Widget({
            style_class: 'tc-tile-preview',
            reactive: false
        });
        this.actor.add_child(this._surface);

        Main.uiGroup.add_child(this.actor);
    }

    _applyDynamicStyle(cfg) {
        let style =
            `background-color: ${cfg.highlightColor}; ` +
            `border: 2px solid ${cfg.borderColor}; ` +
            `border-radius: ${cfg.borderRadius}px;`;
        if (style !== this._lastStyle) {
            this._lastStyle = style;
            this._surface.set_style(style);
        }
    }

    show(rect, belowActor = null) {
        if (!rect)
            return;

        let targetBelow = (belowActor && belowActor.get_parent() === Main.uiGroup) ? belowActor : null;

        if (this._showing && this._lastRect &&
            this._lastRect.x === rect.x &&
            this._lastRect.y === rect.y &&
            this._lastRect.width === rect.width &&
            this._lastRect.height === rect.height) {
            let cfg = this._getConfig();
            this._applyDynamicStyle(cfg);
            this._backdrop.update(this._lastRect, cfg.overlayBlur, cfg.borderRadius);
            if (this._lastBelowActor !== targetBelow) {
                if (targetBelow)
                    Main.uiGroup.set_child_below_sibling(this.actor, targetBelow);
                else
                    Main.uiGroup.set_child_above_sibling(this.actor, null);
                this._lastBelowActor = targetBelow;
            }
            return;
        }

        let cfg = this._getConfig();
        this._applyDynamicStyle(cfg);

        // Adjust z-order only when first showing or when the target sibling changes
        if (!this._showing || this._lastBelowActor !== targetBelow) {
            if (targetBelow) {
                Main.uiGroup.set_child_below_sibling(this.actor, targetBelow);
            } else {
                Main.uiGroup.set_child_above_sibling(this.actor, null);
            }
            this._lastBelowActor = targetBelow;
        }

        let animate = cfg.enableAnimations && Main.animations_enabled;
        let targetW = Math.max(20, rect.width);
        let targetH = Math.max(20, rect.height);
        let targetRect = { x: rect.x, y: rect.y, width: targetW, height: targetH };

        this._surface.set_size(targetW, targetH);
        this._backdrop.update(targetRect, cfg.overlayBlur, cfg.borderRadius);

        if (!this._showing) {
            this._showing = true;
            this.actor.remove_all_transitions();
            this.actor.set_position(rect.x, rect.y);
            this.actor.set_size(targetW, targetH);

            if (animate) {
                // GPU-only pop-in transform (avoids per-frame Cairo texture re-rasterization)
                let startScale = 0.96;
                this.actor.scale_x = startScale;
                this.actor.scale_y = startScale;
                this.actor.translation_x = Math.round(targetW * (1 - startScale) / 2);
                this.actor.translation_y = Math.round(targetH * (1 - startScale) / 2);
                this.actor.opacity = 0;
                this.actor.show();
                this.actor.ease({
                    scale_x: 1.0,
                    scale_y: 1.0,
                    translation_x: 0,
                    translation_y: 0,
                    opacity: 255,
                    duration: 120,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD
                });
            } else {
                this.actor.scale_x = 1.0;
                this.actor.scale_y = 1.0;
                this.actor.translation_x = 0;
                this.actor.translation_y = 0;
                this.actor.opacity = 255;
                this.actor.show();
            }
        } else {
            let prev = this._lastRect;
            let curX = prev ? (prev.x + this.actor.translation_x) : rect.x;
            let curY = prev ? (prev.y + this.actor.translation_y) : rect.y;
            let curW = prev ? Math.max(20, prev.width * this.actor.scale_x) : targetW;
            let curH = prev ? Math.max(20, prev.height * this.actor.scale_y) : targetH;

            this.actor.remove_all_transitions();
            this.actor.set_position(rect.x, rect.y);
            this.actor.set_size(targetW, targetH);

            if (animate) {
                // Morph from previous visual rect to target rect purely on the GPU
                this.actor.translation_x = curX - rect.x;
                this.actor.translation_y = curY - rect.y;
                this.actor.scale_x = curW / targetW;
                this.actor.scale_y = curH / targetH;
                this.actor.ease({
                    translation_x: 0,
                    translation_y: 0,
                    scale_x: 1.0,
                    scale_y: 1.0,
                    opacity: 255,
                    duration: 110,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD
                });
            } else {
                this.actor.translation_x = 0;
                this.actor.translation_y = 0;
                this.actor.scale_x = 1.0;
                this.actor.scale_y = 1.0;
                this.actor.opacity = 255;
            }
        }

        this._lastRect = { x: rect.x, y: rect.y, width: targetW, height: targetH };
    }

    hide() {
        if (!this._showing)
            return;

        this._showing = false;
        this._lastRect = null;
        this._lastBelowActor = null;

        let cfg = this._getConfig();
        let animate = cfg.enableAnimations && Main.animations_enabled;

        this.actor.remove_all_transitions();
        if (animate) {
            this.actor.ease({
                opacity: 0,
                duration: 100,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (!this._showing) {
                        this.actor.hide();
                        if (this._backdrop)
                            this._backdrop.clear();
                    }
                }
            });
        } else {
            this.actor.hide();
            if (this._backdrop)
                this._backdrop.clear();
        }
    }

    isShowing() {
        return this._showing;
    }

    destroy() {
        this.actor.remove_all_transitions();
        if (this._backdrop) {
            this._backdrop.destroy();
            this._backdrop = null;
        }
        if (this.actor.get_parent())
            this.actor.get_parent().remove_child(this.actor);
        this.actor.destroy();
        this.actor = null;
        this._surface = null;
    }
};
