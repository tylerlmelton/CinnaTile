// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Real-time GPU backdrop blur for CinnaTile overlays using
// Meta.X11BackgroundActor + Clutter.Clone of visible window actors + Cinnamon.GLSLEffect.

const Clutter = imports.gi.Clutter;
const Cinnamon = imports.gi.Cinnamon;
const GObject = imports.gi.GObject;
const Meta = imports.gi.Meta;
const St = imports.gi.St;

const USE_GLSL_EFFECT = (Cinnamon.GLSLEffect !== undefined);

const BLUR_DECLARATIONS = `
uniform sampler2D tex;
uniform float sigma;
uniform float dir;
uniform float width;
uniform float height;
uniform float corner_radius;
uniform float apply_corners;

vec4 ct_sample(vec2 uv) {
    float minX = 2.0 / max(width, 4.0);
    float minY = 2.0 / max(height, 4.0);
    uv.x = clamp(uv.x, minX, 1.0 - minX);
    uv.y = clamp(uv.y, minY, 1.0 - minY);
    return texture2D(tex, uv);
}

float ct_rounded_rect_alpha(vec2 p, vec2 size, float r) {
    float rad = min(r, min(size.x, size.y) * 0.5);
    if (rad <= 0.5)
        return 1.0;

    vec2 center;
    if (p.x < rad)
        center.x = rad;
    else if (p.x > size.x - rad)
        center.x = size.x - rad;
    else
        return 1.0;

    if (p.y < rad)
        center.y = rad;
    else if (p.y > size.y - rad)
        center.y = size.y - rad;
    else
        return 1.0;

    float dist = length(p - center);
    return clamp(rad + 0.5 - dist, 0.0, 1.0);
}

void ct_blur_main() {
    vec2 uv = cogl_tex_coord_in[0].xy;
    vec4 outColor;

    if (sigma <= 0.1) {
        outColor = ct_sample(uv);
    } else {
        vec2 direction = (dir > 0.5) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
        float pixel_step = (dir > 0.5) ? (1.0 / max(width, 1.0)) : (1.0 / max(height, 1.0));

        vec3 gauss;
        gauss.x = 1.0 / (sqrt(2.0 * 3.14159265) * sigma);
        gauss.y = exp(-0.5 / (sigma * sigma));
        gauss.z = gauss.y * gauss.y;

        float total = gauss.x;
        vec4 acc = ct_sample(uv) * gauss.x;
        gauss.xy *= gauss.yz;

        int n_steps = int(min(ceil(1.5 * sigma), 32.0)) * 2;
        for (int i = 1; i <= n_steps; i += 2) {
            float sub = gauss.x;
            gauss.xy *= gauss.yz;
            sub += gauss.x;
            if (sub <= 0.0)
                break;

            float ratio = gauss.x / sub;
            vec2 offset = direction * (float(i) + ratio) * pixel_step;

            acc += ct_sample(uv + offset) * sub;
            acc += ct_sample(uv - offset) * sub;

            total += 2.0 * sub;
            gauss.xy *= gauss.yz;
        }
        outColor = acc / total;
    }

    if (outColor.a >= 0.5)
        outColor.a = 1.0;

    if (apply_corners > 0.5 && corner_radius > 0.5) {
        vec2 pos = uv * vec2(width, height);
        float a = ct_rounded_rect_alpha(pos, vec2(width, height), corner_radius);
        outColor = vec4(outColor.rgb * a, outColor.a * a);
    }

    cogl_color_out = outColor * cogl_color_in;
}
`;

const BLUR_SNIPPET_CODE =
    'ct_blur_main();\n' +
    'cogl_color_out.rgb /= max(cogl_color_out.a, 0.0001);\n';

const CinnaTileBlurEffect = USE_GLSL_EFFECT ? GObject.registerClass({
    GTypeName: `CinnaTileBlurEffect_${Math.floor(Math.random() * 1000000) + 1}`,
}, class CinnaTileBlurEffect extends Cinnamon.GLSLEffect {
    _init(params = {}) {
        super._init();
        this._sigma = params.sigma !== undefined ? Number(params.sigma) : 8.0;
        this._dir = params.dir !== undefined ? Number(params.dir) : 0.0;
        this._cornerRadius = params.cornerRadius !== undefined ? Number(params.cornerRadius) : 0.0;
        this._applyCorners = params.applyCorners ? 1.0 : 0.0;
        this._lastW = -1;
        this._lastH = -1;
        this._dirty = true;
    }

    vfunc_build_pipeline() {
        this.add_glsl_snippet(
            Cinnamon.SnippetHook.FRAGMENT,
            BLUR_DECLARATIONS,
            BLUR_SNIPPET_CODE,
            true
        );
    }

    setParams(sigma, dir, cornerRadius, applyCorners) {
        let s = Number(sigma) || 0.0;
        let d = Number(dir) || 0.0;
        let r = Number(cornerRadius) || 0.0;
        let c = applyCorners ? 1.0 : 0.0;
        if (s === this._sigma && d === this._dir &&
            r === this._cornerRadius && c === this._applyCorners) {
            return;
        }
        this._sigma = s;
        this._dir = d;
        this._cornerRadius = r;
        this._applyCorners = c;
        this._dirty = true;
        this.queue_repaint();
    }

    vfunc_paint_target(...params) {
        let actor = this.get_actor();
        let w = actor ? Math.max(1.0, actor.width) : 1.0;
        let h = actor ? Math.max(1.0, actor.height) : 1.0;

        if (this._dirty || w !== this._lastW || h !== this._lastH) {
            this._lastW = w;
            this._lastH = h;
            this._dirty = false;

            this.set_uniform_float(this.get_uniform_location('sigma'), 1, [this._sigma]);
            this.set_uniform_float(this.get_uniform_location('dir'), 1, [this._dir]);
            this.set_uniform_float(this.get_uniform_location('width'), 1, [w]);
            this.set_uniform_float(this.get_uniform_location('height'), 1, [h]);
            this.set_uniform_float(this.get_uniform_location('corner_radius'), 1, [this._cornerRadius]);
            this.set_uniform_float(this.get_uniform_location('apply_corners'), 1, [this._applyCorners]);
        }

        super.vfunc_paint_target(...params);
    }
}) : null;

var BackdropBlur = class BackdropBlur {
    constructor() {
        this.actor = new St.Group({
            reactive: false,
            clip_to_allocation: true,
            visible: false
        });
        this._scene = null;
        this._sceneRect = null;
        this._hEffect = null;
        this._vEffect = null;
        this._fallbackEffect = null;
    }

    _ensureEffects() {
        if (USE_GLSL_EFFECT) {
            if (!this._hEffect) {
                this._hEffect = new CinnaTileBlurEffect({ dir: 1.0, applyCorners: false });
                this.actor.add_effect_with_name('cinnatile-blur-h', this._hEffect);
            }
            if (!this._vEffect) {
                this._vEffect = new CinnaTileBlurEffect({ dir: 0.0, applyCorners: true });
                this.actor.add_effect_with_name('cinnatile-blur-v', this._vEffect);
            }
        } else if (!this._fallbackEffect) {
            this._fallbackEffect = new Clutter.BlurEffect();
            this.actor.add_effect_with_name('cinnatile-blur-fallback', this._fallbackEffect);
        }
    }

    _clearScene() {
        if (this._scene) {
            if (this._scene.get_parent())
                this._scene.get_parent().remove_child(this._scene);
            this._scene.destroy();
            this._scene = null;
        }
        this._sceneRect = null;
    }

    _detachEffects() {
        if (this.actor) {
            if (this._hEffect) {
                this.actor.remove_effect(this._hEffect);
                this._hEffect = null;
            }
            if (this._vEffect) {
                this.actor.remove_effect(this._vEffect);
                this._vEffect = null;
            }
            if (this._fallbackEffect) {
                this.actor.remove_effect(this._fallbackEffect);
                this._fallbackEffect = null;
            }
        }
    }

    _rebuildScene(rect) {
        this._clearScene();

        let stageW = global.stage ? global.stage.width : (rect.x + rect.width);
        let stageH = global.stage ? global.stage.height : (rect.y + rect.height);

        let scene = new Clutter.Actor({
            reactive: false,
            x: -rect.x,
            y: -rect.y,
            width: stageW,
            height: stageH
        });

        // 1. Desktop wallpaper layer
        if (!Meta.is_wayland_compositor() && Meta.X11BackgroundActor) {
            try {
                let bg = Meta.X11BackgroundActor.new_for_display(global.display);
                if (bg)
                    scene.add_child(bg);
            } catch (e) {
                global.logError(`[CinnaTile] BackdropBlur wallpaper failed: ${e}`);
            }
        }

        // 2. Visible window actors overlapping rect (in bottom-to-top stacking order)
        let activeWs = global.workspace_manager
            ? global.workspace_manager.get_active_workspace()
            : null;
        let actors = global.get_window_actors ? global.get_window_actors() : [];

        for (let i = 0; i < actors.length; i++) {
            let winActor = actors[i];
            if (!winActor || !winActor.visible || winActor.opacity === 0)
                continue;

            let metaWin = winActor.meta_window;
            if (!metaWin || metaWin.minimized)
                continue;

            let wtype = metaWin.get_window_type();
            if (wtype === Meta.WindowType.DOCK || wtype === Meta.WindowType.DROPDOWN_MENU ||
                wtype === Meta.WindowType.POPUP_MENU || wtype === Meta.WindowType.TOOLTIP) {
                continue;
            }

            if (activeWs && !metaWin.is_on_all_workspaces() &&
                metaWin.get_workspace() !== activeWs) {
                continue;
            }

            let wx = winActor.x;
            let wy = winActor.y;
            let ww = winActor.width;
            let wh = winActor.height;
            if (ww <= 0 || wh <= 0)
                continue;

            if (wx + ww <= rect.x || wx >= rect.x + rect.width ||
                wy + wh <= rect.y || wy >= rect.y + rect.height) {
                continue;
            }

            let clone = new Clutter.Clone({
                reactive: false,
                x: wx,
                y: wy,
                width: ww,
                height: wh
            });
            scene.add_child(clone);
            clone.set_source(winActor);
        }

        this.actor.add_child(scene);
        this._scene = scene;
        this._sceneRect = {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height
        };
    }

    update(rect, blurRadius, cornerRadius) {
        let blur = Math.max(0, Number(blurRadius) || 0);
        let radius = Math.max(0, Number(cornerRadius) || 0);

        if (blur <= 0 || !rect || rect.width <= 0 || rect.height <= 0) {
            this._detachEffects();
            this._clearScene();
            this.actor.hide();
            return;
        }

        let sameRect = this._scene && this._sceneRect &&
            this._sceneRect.x === rect.x &&
            this._sceneRect.y === rect.y &&
            this._sceneRect.width === rect.width &&
            this._sceneRect.height === rect.height;

        this.actor.set_size(rect.width, rect.height);
        if (!sameRect)
            this._rebuildScene(rect);
        this._ensureEffects();

        if (this._hEffect && this._vEffect) {
            let sigma = Math.max(0.5, blur * 0.5);
            this._hEffect.setParams(sigma, 1.0, 0.0, false);
            this._vEffect.setParams(sigma, 0.0, radius, true);
        }

        this.actor.show();
    }

    clear() {
        this._clearScene();
        if (this.actor)
            this.actor.hide();
    }

    destroy() {
        this._detachEffects();
        this._clearScene();
        if (this.actor) {
            if (this.actor.get_parent())
                this.actor.get_parent().remove_child(this.actor);
            this.actor.destroy();
            this.actor = null;
        }
    }
};
