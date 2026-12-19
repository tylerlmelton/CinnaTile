// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Layout data model, geometry math, gap calculation, neighbor lookup, and editor operations.

var EPS = 0.002;
var MIN_TILE_SIZE = 0.08;

var DEFAULT_LAYOUTS = [
    {
        id: 'layout-2col',
        name: '2 Columns',
        tiles: [
            { x: 0.0, y: 0.0, width: 0.5, height: 1.0 },
            { x: 0.5, y: 0.0, width: 0.5, height: 1.0 }
        ]
    },
    {
        id: 'layout-main-stack',
        name: 'Main + Stack',
        tiles: [
            { x: 0.0, y: 0.0, width: 0.6, height: 1.0 },
            { x: 0.6, y: 0.0, width: 0.4, height: 0.5 },
            { x: 0.6, y: 0.5, width: 0.4, height: 0.5 }
        ]
    },
    {
        id: 'layout-3col-focus',
        name: 'Priority 3-Col',
        tiles: [
            { x: 0.0,  y: 0.0, width: 0.25, height: 1.0 },
            { x: 0.25, y: 0.0, width: 0.50, height: 1.0 },
            { x: 0.75, y: 0.0, width: 0.25, height: 1.0 }
        ]
    },
    {
        id: 'layout-3col-even',
        name: '3 Equal Columns',
        tiles: [
            { x: 0.0,     y: 0.0, width: 0.3333, height: 1.0 },
            { x: 0.3333,  y: 0.0, width: 0.3334, height: 1.0 },
            { x: 0.6667,  y: 0.0, width: 0.3333, height: 1.0 }
        ]
    },
    {
        id: 'layout-quad',
        name: '2×2 Grid',
        tiles: [
            { x: 0.0, y: 0.0, width: 0.5, height: 0.5 },
            { x: 0.5, y: 0.0, width: 0.5, height: 0.5 },
            { x: 0.0, y: 0.5, width: 0.5, height: 0.5 },
            { x: 0.5, y: 0.5, width: 0.5, height: 0.5 }
        ]
    },
    {
        id: 'layout-ultrawide',
        name: 'Ultrawide 4-Zone',
        tiles: [
            { x: 0.0,  y: 0.0, width: 0.25, height: 1.0 },
            { x: 0.25, y: 0.0, width: 0.50, height: 1.0 },
            { x: 0.75, y: 0.0, width: 0.25, height: 0.5 },
            { x: 0.75, y: 0.5, width: 0.25, height: 0.5 }
        ]
    }
];

function cloneLayouts(layouts) {
    return JSON.parse(JSON.stringify(layouts));
}

function getDefaultLayouts() {
    return cloneLayouts(DEFAULT_LAYOUTS);
}

function sanitizeTile(tile) {
    if (!tile || typeof tile !== 'object')
        return null;
    let x = Number(tile.x);
    let y = Number(tile.y);
    let width = Number(tile.width);
    let height = Number(tile.height);
    if (!isFinite(x) || !isFinite(y) || !isFinite(width) || !isFinite(height))
        return null;
    x = Math.max(0, Math.min(1 - MIN_TILE_SIZE, x));
    y = Math.max(0, Math.min(1 - MIN_TILE_SIZE, y));
    width = Math.max(MIN_TILE_SIZE, Math.min(1 - x, width));
    height = Math.max(MIN_TILE_SIZE, Math.min(1 - y, height));
    return {
        x: Math.round(x * 10000) / 10000,
        y: Math.round(y * 10000) / 10000,
        width: Math.round(width * 10000) / 10000,
        height: Math.round(height * 10000) / 10000
    };
}

function validateLayouts(raw) {
    if (!Array.isArray(raw) || raw.length === 0)
        return getDefaultLayouts();

    let result = [];
    let seenIds = new Set();
    for (let i = 0; i < raw.length; i++) {
        let item = raw[i];
        if (!item || typeof item !== 'object' || !Array.isArray(item.tiles))
            continue;
        let tiles = [];
        for (let t of item.tiles) {
            let st = sanitizeTile(t);
            if (st)
                tiles.push(st);
        }
        if (tiles.length === 0)
            continue;

        let id = (typeof item.id === 'string' && item.id.trim().length > 0)
            ? item.id.trim()
            : `layout-custom-${i + 1}`;
        while (seenIds.has(id))
            id += '-dup';
        seenIds.add(id);

        let name = (typeof item.name === 'string' && item.name.trim().length > 0)
            ? item.name.trim()
            : `Layout ${result.length + 1}`;

        result.push({ id, name, tiles });
    }

    return result.length > 0 ? result : getDefaultLayouts();
}

function parseLayoutsJson(jsonStr) {
    if (!jsonStr || typeof jsonStr !== 'string' || jsonStr.trim() === '')
        return getDefaultLayouts();
    try {
        let parsed = JSON.parse(jsonStr);
        return validateLayouts(parsed);
    } catch (e) {
        return getDefaultLayouts();
    }
}

function generateLayoutId(existingLayouts) {
    let ids = new Set(existingLayouts.map(l => l.id));
    let n = 1;
    while (ids.has(`layout-custom-${n}`))
        n++;
    return `layout-custom-${n}`;
}

/**
 * Compute the bounding normalized rectangle covering one or more tiles.
 */
function unionNormalizedRects(tiles) {
    if (!tiles || tiles.length === 0)
        return null;
    let minX = 1.0, minY = 1.0, maxX = 0.0, maxY = 0.0;
    for (let t of tiles) {
        if (t.x < minX) minX = t.x;
        if (t.y < minY) minY = t.y;
        if (t.x + t.width > maxX) maxX = t.x + t.width;
        if (t.y + t.height > maxY) maxY = t.y + t.height;
    }
    return {
        x: minX,
        y: minY,
        width: Math.max(MIN_TILE_SIZE, maxX - minX),
        height: Math.max(MIN_TILE_SIZE, maxY - minY)
    };
}

/**
 * Convert a normalized tile rectangle ({x, y, width, height} in [0..1])
 * into pixel coordinates within `workArea`, applying inner & outer gaps.
 */
function computeTilePixelRect(normTile, workArea, innerGap, outerGap, smartGaps) {
    let touchesLeft = normTile.x <= EPS;
    let touchesTop = normTile.y <= EPS;
    let touchesRight = (normTile.x + normTile.width) >= (1.0 - EPS);
    let touchesBottom = (normTile.y + normTile.height) >= (1.0 - EPS);

    let isFullWorkArea = touchesLeft && touchesTop && touchesRight && touchesBottom;
    let effOuter = (smartGaps && isFullWorkArea) ? 0 : Math.max(0, outerGap || 0);
    let effInner = Math.max(0, innerGap || 0);

    let halfInnerFloor = Math.floor(effInner / 2);
    let halfInnerCeil = Math.ceil(effInner / 2);

    let rawX1 = workArea.x + Math.round(normTile.x * workArea.width);
    let rawY1 = workArea.y + Math.round(normTile.y * workArea.height);
    let rawX2 = workArea.x + Math.round((normTile.x + normTile.width) * workArea.width);
    let rawY2 = workArea.y + Math.round((normTile.y + normTile.height) * workArea.height);

    let padLeft = touchesLeft ? effOuter : halfInnerCeil;
    let padRight = touchesRight ? effOuter : halfInnerFloor;
    let padTop = touchesTop ? effOuter : halfInnerCeil;
    let padBottom = touchesBottom ? effOuter : halfInnerFloor;

    let x = rawX1 + padLeft;
    let y = rawY1 + padTop;
    let width = Math.max(50, (rawX2 - rawX1) - padLeft - padRight);
    let height = Math.max(50, (rawY2 - rawY1) - padTop - padBottom);

    return { x, y, width, height };
}

/**
 * Find the tile index containing normalized coordinates (nx, ny), or -1.
 */
function findTileIndexAtPoint(layout, px, py, workArea) {
    if (!layout || !layout.tiles || !workArea || workArea.width <= 0 || workArea.height <= 0)
        return -1;

    let nx = (px - workArea.x) / workArea.width;
    let ny = (py - workArea.y) / workArea.height;
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1)
        return -1;

    for (let i = 0; i < layout.tiles.length; i++) {
        let t = layout.tiles[i];
        let inX = nx >= t.x - EPS && nx <= (t.x + t.width) + EPS;
        let inY = ny >= t.y - EPS && ny <= (t.y + t.height) + EPS;
        if (inX && inY)
            return i;
    }

    // Fallback: nearest tile center
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < layout.tiles.length; i++) {
        let t = layout.tiles[i];
        let cx = t.x + t.width / 2;
        let cy = t.y + t.height / 2;
        let dist = Math.hypot(nx - cx, ny - cy);
        if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
        }
    }
    return bestIdx;
}

/**
 * Find the best neighboring tile index from a current normalized rect in `direction`
 * ('left' | 'right' | 'up' | 'down').
 */
function findNeighborTileIndex(layout, currentNormRect, direction, excludeIndices) {
    if (!layout || !layout.tiles || layout.tiles.length === 0)
        return -1;

    let excluded = new Set(excludeIndices || []);
    let curCx = currentNormRect.x + currentNormRect.width / 2;
    let curCy = currentNormRect.y + currentNormRect.height / 2;
    let curRight = currentNormRect.x + currentNormRect.width;
    let curBottom = currentNormRect.y + currentNormRect.height;

    let bestIdx = -1;
    let bestScore = Infinity;

    for (let i = 0; i < layout.tiles.length; i++) {
        if (excluded.has(i))
            continue;
        let t = layout.tiles[i];
        let tCx = t.x + t.width / 2;
        let tCy = t.y + t.height / 2;
        let tRight = t.x + t.width;
        let tBottom = t.y + t.height;

        let primaryDist = -1;
        let overlap = 0;
        let secondaryDist = 0;

        if (direction === 'left') {
            if (tCx >= curCx - EPS) continue;
            primaryDist = Math.max(0, currentNormRect.x - tRight);
            overlap = Math.max(0, Math.min(curBottom, tBottom) - Math.max(currentNormRect.y, t.y));
            secondaryDist = Math.abs(curCy - tCy);
        } else if (direction === 'right') {
            if (tCx <= curCx + EPS) continue;
            primaryDist = Math.max(0, t.x - curRight);
            overlap = Math.max(0, Math.min(curBottom, tBottom) - Math.max(currentNormRect.y, t.y));
            secondaryDist = Math.abs(curCy - tCy);
        } else if (direction === 'up') {
            if (tCy >= curCy - EPS) continue;
            primaryDist = Math.max(0, currentNormRect.y - tBottom);
            overlap = Math.max(0, Math.min(curRight, tRight) - Math.max(currentNormRect.x, t.x));
            secondaryDist = Math.abs(curCx - tCx);
        } else if (direction === 'down') {
            if (tCy <= curCy + EPS) continue;
            primaryDist = Math.max(0, t.y - curBottom);
            overlap = Math.max(0, Math.min(curRight, tRight) - Math.max(currentNormRect.x, t.x));
            secondaryDist = Math.abs(curCx - tCx);
        }

        // Strongly prefer tiles that overlap on the orthogonal axis and touch our edge
        let overlapPenalty = overlap > EPS ? 0 : 10;
        let score = overlapPenalty + primaryDist * 5 + secondaryDist;
        if (score < bestScore) {
            bestScore = score;
            bestIdx = i;
        }
    }

    return bestIdx;
}

/**
 * Pick an intuitive starting tile when snapping an untiled window via arrow keys.
 */
function findInitialTileIndexForDirection(layout, direction) {
    if (!layout || !layout.tiles || layout.tiles.length === 0)
        return -1;

    let bestIdx = 0;
    let bestScore = Infinity;

    for (let i = 0; i < layout.tiles.length; i++) {
        let t = layout.tiles[i];
        let cx = t.x + t.width / 2;
        let cy = t.y + t.height / 2;
        let score = 0;
        if (direction === 'left')
            score = t.x * 10 + Math.abs(cy - 0.5);
        else if (direction === 'right')
            score = (1 - (t.x + t.width)) * 10 + Math.abs(cy - 0.5);
        else if (direction === 'up')
            score = t.y * 10 + Math.abs(cx - 0.5);
        else if (direction === 'down')
            score = (1 - (t.y + t.height)) * 10 + Math.abs(cx - 0.5);

        if (score < bestScore) {
            bestScore = score;
            bestIdx = i;
        }
    }
    return bestIdx;
}

/**
 * Split a tile in-place inside `layout` vertically (left/right) or horizontally (top/bottom).
 * `ratio` is within [0..1] relative to that tile's width/height.
 */
function splitTile(layout, tileIndex, orientation, ratio) {
    if (!layout || tileIndex < 0 || tileIndex >= layout.tiles.length)
        return false;

    let t = layout.tiles[tileIndex];
    let clampedRatio = Math.max(0.15, Math.min(0.85, ratio));

    if (orientation === 'vertical') {
        let leftW = Math.round(t.width * clampedRatio * 10000) / 10000;
        let rightW = Math.round((t.width - leftW) * 10000) / 10000;
        if (leftW < MIN_TILE_SIZE || rightW < MIN_TILE_SIZE)
            return false;

        let t1 = { x: t.x, y: t.y, width: leftW, height: t.height };
        let t2 = { x: Math.round((t.x + leftW) * 10000) / 10000, y: t.y, width: rightW, height: t.height };
        layout.tiles.splice(tileIndex, 1, t1, t2);
        return true;
    } else {
        let topH = Math.round(t.height * clampedRatio * 10000) / 10000;
        let botH = Math.round((t.height - topH) * 10000) / 10000;
        if (topH < MIN_TILE_SIZE || botH < MIN_TILE_SIZE)
            return false;

        let t1 = { x: t.x, y: t.y, width: t.width, height: topH };
        let t2 = { x: t.x, y: Math.round((t.y + topH) * 10000) / 10000, width: t.width, height: botH };
        layout.tiles.splice(tileIndex, 1, t1, t2);
        return true;
    }
}

/**
 * Delete a tile and merge its space into adjacent neighbor(s) sharing a full edge.
 */
function deleteTile(layout, tileIndex) {
    if (!layout || layout.tiles.length <= 1 || tileIndex < 0 || tileIndex >= layout.tiles.length)
        return false;

    let target = layout.tiles[tileIndex];
    let tRight = target.x + target.width;
    let tBottom = target.y + target.height;

    // Strategy 1: single neighbor sharing an entire edge (exact span match)
    for (let i = 0; i < layout.tiles.length; i++) {
        if (i === tileIndex) continue;
        let n = layout.tiles[i];
        let nRight = n.x + n.width;
        let nBottom = n.y + n.height;

        // Same vertical span -> merge horizontally
        if (Math.abs(n.y - target.y) <= EPS && Math.abs(nBottom - tBottom) <= EPS) {
            if (Math.abs(nRight - target.x) <= EPS) {
                n.width = Math.round((n.width + target.width) * 10000) / 10000;
                layout.tiles.splice(tileIndex, 1);
                return true;
            }
            if (Math.abs(n.x - tRight) <= EPS) {
                n.x = target.x;
                n.width = Math.round((n.width + target.width) * 10000) / 10000;
                layout.tiles.splice(tileIndex, 1);
                return true;
            }
        }

        // Same horizontal span -> merge vertically
        if (Math.abs(n.x - target.x) <= EPS && Math.abs(nRight - tRight) <= EPS) {
            if (Math.abs(nBottom - target.y) <= EPS) {
                n.height = Math.round((n.height + target.height) * 10000) / 10000;
                layout.tiles.splice(tileIndex, 1);
                return true;
            }
            if (Math.abs(n.y - tBottom) <= EPS) {
                n.y = target.y;
                n.height = Math.round((n.height + target.height) * 10000) / 10000;
                layout.tiles.splice(tileIndex, 1);
                return true;
            }
        }
    }

    // Strategy 2: group of neighbors collectively spanning one full edge of target
    let sides = [
        {
            match: (n) => Math.abs((n.x + n.width) - target.x) <= EPS && n.y >= target.y - EPS && (n.y + n.height) <= tBottom + EPS,
            span: (n) => n.height,
            targetSpan: target.height,
            expand: (n) => { n.width = Math.round((n.width + target.width) * 10000) / 10000; }
        },
        {
            match: (n) => Math.abs(n.x - tRight) <= EPS && n.y >= target.y - EPS && (n.y + n.height) <= tBottom + EPS,
            span: (n) => n.height,
            targetSpan: target.height,
            expand: (n) => { n.x = target.x; n.width = Math.round((n.width + target.width) * 10000) / 10000; }
        },
        {
            match: (n) => Math.abs((n.y + n.height) - target.y) <= EPS && n.x >= target.x - EPS && (n.x + n.width) <= tRight + EPS,
            span: (n) => n.width,
            targetSpan: target.width,
            expand: (n) => { n.height = Math.round((n.height + target.height) * 10000) / 10000; }
        },
        {
            match: (n) => Math.abs(n.y - tBottom) <= EPS && n.x >= target.x - EPS && (n.x + n.width) <= tRight + EPS,
            span: (n) => n.width,
            targetSpan: target.width,
            expand: (n) => { n.y = target.y; n.height = Math.round((n.height + target.height) * 10000) / 10000; }
        }
    ];

    for (let side of sides) {
        let group = [];
        let totalSpan = 0;
        for (let i = 0; i < layout.tiles.length; i++) {
            if (i === tileIndex) continue;
            if (side.match(layout.tiles[i])) {
                group.push(layout.tiles[i]);
                totalSpan += side.span(layout.tiles[i]);
            }
        }
        if (group.length > 0 && Math.abs(totalSpan - side.targetSpan) <= 0.02) {
            for (let n of group)
                side.expand(n);
            layout.tiles.splice(tileIndex, 1);
            return true;
        }
    }

    // Fallback: remove without leaving layout empty
    layout.tiles.splice(tileIndex, 1);
    return true;
}

/**
 * Discover all internal shared dividers (vertical and horizontal) for interactive dragging.
 * Returns array of:
 *   { orientation: 'vertical'|'horizontal', pos, start, end, beforeIndices: [], afterIndices: [] }
 */
function findDividers(layout) {
    if (!layout || !layout.tiles || layout.tiles.length < 2)
        return [];

    let vPositions = [];
    let hPositions = [];

    for (let t of layout.tiles) {
        let right = t.x + t.width;
        let bottom = t.y + t.height;
        if (right > EPS && right < 1 - EPS) {
            if (!vPositions.some(p => Math.abs(p - right) <= EPS))
                vPositions.push(right);
        }
        if (bottom > EPS && bottom < 1 - EPS) {
            if (!hPositions.some(p => Math.abs(p - bottom) <= EPS))
                hPositions.push(bottom);
        }
    }

    let dividers = [];

    for (let pos of vPositions) {
        let leftTiles = [];
        let rightTiles = [];
        let minY = 1.0, maxY = 0.0;
        for (let i = 0; i < layout.tiles.length; i++) {
            let t = layout.tiles[i];
            if (Math.abs((t.x + t.width) - pos) <= EPS) {
                leftTiles.push(i);
                minY = Math.min(minY, t.y);
                maxY = Math.max(maxY, t.y + t.height);
            } else if (Math.abs(t.x - pos) <= EPS) {
                rightTiles.push(i);
                minY = Math.min(minY, t.y);
                maxY = Math.max(maxY, t.y + t.height);
            }
        }
        if (leftTiles.length > 0 && rightTiles.length > 0) {
            dividers.push({
                orientation: 'vertical',
                pos,
                start: minY,
                end: maxY,
                beforeIndices: leftTiles,
                afterIndices: rightTiles
            });
        }
    }

    for (let pos of hPositions) {
        let topTiles = [];
        let botTiles = [];
        let minX = 1.0, maxX = 0.0;
        for (let i = 0; i < layout.tiles.length; i++) {
            let t = layout.tiles[i];
            if (Math.abs((t.y + t.height) - pos) <= EPS) {
                topTiles.push(i);
                minX = Math.min(minX, t.x);
                maxX = Math.max(maxX, t.x + t.width);
            } else if (Math.abs(t.y - pos) <= EPS) {
                botTiles.push(i);
                minX = Math.min(minX, t.x);
                maxX = Math.max(maxX, t.x + t.width);
            }
        }
        if (topTiles.length > 0 && botTiles.length > 0) {
            dividers.push({
                orientation: 'horizontal',
                pos,
                start: minX,
                end: maxX,
                beforeIndices: topTiles,
                afterIndices: botTiles
            });
        }
    }

    return dividers;
}

/**
 * Move an internal divider to `newPos`, resizing all connected before/after tiles safely.
 */
function moveDivider(layout, divider, newPos) {
    if (!layout || !divider)
        return false;

    let minAllowed = 0.0;
    let maxAllowed = 1.0;

    if (divider.orientation === 'vertical') {
        for (let idx of divider.beforeIndices) {
            let t = layout.tiles[idx];
            if (t) minAllowed = Math.max(minAllowed, t.x + MIN_TILE_SIZE);
        }
        for (let idx of divider.afterIndices) {
            let t = layout.tiles[idx];
            if (t) maxAllowed = Math.min(maxAllowed, (t.x + t.width) - MIN_TILE_SIZE);
        }
        if (minAllowed >= maxAllowed)
            return false;

        let clamped = Math.round(Math.max(minAllowed, Math.min(maxAllowed, newPos)) * 10000) / 10000;
        for (let idx of divider.beforeIndices) {
            let t = layout.tiles[idx];
            if (t) t.width = Math.round((clamped - t.x) * 10000) / 10000;
        }
        for (let idx of divider.afterIndices) {
            let t = layout.tiles[idx];
            if (t) {
                let right = t.x + t.width;
                t.x = clamped;
                t.width = Math.round((right - clamped) * 10000) / 10000;
            }
        }
        divider.pos = clamped;
        return true;
    } else {
        for (let idx of divider.beforeIndices) {
            let t = layout.tiles[idx];
            if (t) minAllowed = Math.max(minAllowed, t.y + MIN_TILE_SIZE);
        }
        for (let idx of divider.afterIndices) {
            let t = layout.tiles[idx];
            if (t) maxAllowed = Math.min(maxAllowed, (t.y + t.height) - MIN_TILE_SIZE);
        }
        if (minAllowed >= maxAllowed)
            return false;

        let clamped = Math.round(Math.max(minAllowed, Math.min(maxAllowed, newPos)) * 10000) / 10000;
        for (let idx of divider.beforeIndices) {
            let t = layout.tiles[idx];
            if (t) t.height = Math.round((clamped - t.y) * 10000) / 10000;
        }
        for (let idx of divider.afterIndices) {
            let t = layout.tiles[idx];
            if (t) {
                let bottom = t.y + t.height;
                t.y = clamped;
                t.height = Math.round((bottom - clamped) * 10000) / 10000;
            }
        }
        divider.pos = clamped;
        return true;
    }
}
