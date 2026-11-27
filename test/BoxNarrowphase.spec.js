/* eslint-env es6, jest */
"use strict";

// Differential tests for the box path of `Collision.collides` against the
// general path the same function takes for any other pair. The box path is
// two closed forms written out inside `collides`: the fused separating-axis
// test (standing in for two `Collision._overlapAxes` calls) and the support
// search (standing in for `Collision._findSupports`, the hill-climb). Neither
// is a function of its own, because the calls cost more than the work, so
// they are reached through `collides`:
//
// - the general answer for the same pair comes from `collides` itself, with
//   both bodies' box tags cleared for the call (`withoutBoxTags`);
// - each support search is observed through the containment test it feeds:
//   every search's two vertices are the arguments of the next
//   `Collision._containsPair` call, or of the `Vertices.contains` calls on the
//   second side (`recordSearches`).
//
// The fused SAT is a RE-BASELINE, not a bit-identical rewrite: it computes the
// overlap from `position` and the half extents rather than from the vertices,
// so the overlap differs in its last bits. The DECISIONS made on it (the
// separating verdict, the axis object chosen) match the general code on every
// call the sweeps and scenes below make, but not everywhere: a pair within
// about 1e-10 px of touching can get the other verdict, and an exact tie
// between two axes (squares on the diagonal, parallel faces) can pick the
// other axis and so the other normal (review-9). Random poses almost never
// land on either, so a pass here says nothing about them; what bounds them is
// that both answers are within float noise of each other.
//
// The box search must pick the SAME two vertex objects in the SAME order as
// the hill-climb on every search, because `Pair.update` matches contacts by
// vertex identity and the solver walks them in order: a swapped pair, or a
// different but equally deep corner, is a different simulation. The
// 46-example suite can only see that where a scene happens to hit it, so this
// compares the two on EVERY search:
//
// 1. a directed sweep of search directions over boxes of several shapes,
//    rotations and scales, aimed at the ties (a normal along a box's own face,
//    at 45 degrees to a square's faces, and a hair either side of both), which
//    is where a closed form and a float comparison can disagree. A long thin
//    probe box is laid against the box under test with its face normal along
//    the direction, so `collides` searches the box along that normal, and the
//    hill-climb is run on the normal `collides` settled on;
// 2. a directed sweep of the fused SAT over box pairs at random poses;
// 3. a shadow differential inside two small storm-shaped churn scenes, one on
//    the game's axis-aligned statics and one on rotated statics: every box
//    pair's `collides` is run again on the general path, on the same state,
//    and the two are compared on verdict, normal, depth, supports and every
//    search;
// 4. mutants that must be caught, so the differential can say no;
// 5. near-boxes (a corner moved 0.01 px, a slight shear) the tag must refuse.
const Matter = require('../src/module/main.js');
const { Engine, Composite, Bodies, Body, Collision, Detector, Vertices } = Matter;

// the margin under which the box search treats two corners as level (the
// `_boxSupportTolerance` private to Collision.js)
const BOX_SUPPORT_TOLERANCE = 1e-6;

function makeRandom(seed) {
    let state = seed;
    return function random() {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        return state / 0x7fffffff;
    };
}

// runs fn with both bodies' box tags cleared, so `collides` takes the general
// path for them, and puts the tags back
function withoutBoxTags(bodyA, bodyB, fn) {
    const cornersA = bodyA._boxCorners;
    const cornersB = bodyB._boxCorners;
    bodyA._boxCorners = -1;
    bodyB._boxCorners = -1;

    try {
        return fn();
    } finally {
        bodyA._boxCorners = cornersA;
        bodyB._boxCorners = cornersB;
    }
}

// runs fn, logging the point arguments of every containment test `collides`
// makes: one entry per search on a `_containsPair` call, and one per point on
// a `Vertices.contains` call. With `exits`, also counts the box search exits
// that are still calls (`_supportsBesideDeepest`, and `_findSupports`, which
// the box path reaches only as its fallback)
function recordSearches(fn, exits) {
    const log = [];
    const containsPair = Collision._containsPair;
    const contains = Vertices.contains;
    const beside = Collision._supportsBesideDeepest;
    const general = Collision._findSupports;

    Collision._containsPair = function(vertices, pointA, pointB) {
        log.push(['pair', vertices, pointA, pointB]);
        return containsPair(vertices, pointA, pointB);
    };
    Vertices.contains = function(vertices, point) {
        log.push(['one', vertices, point]);
        return contains(vertices, point);
    };

    if (exits) {
        Collision._supportsBesideDeepest = function() {
            exits.beside++;
            return beside.apply(this, arguments);
        };
        Collision._findSupports = function() {
            exits.general++;
            return general.apply(this, arguments);
        };
    }

    try {
        return { result: fn(), log };
    } finally {
        Collision._containsPair = containsPair;
        Vertices.contains = contains;
        Collision._supportsBesideDeepest = beside;
        Collision._findSupports = general;
    }
}

function sameLog(logA, logB) {
    if (logA.length !== logB.length) {
        return false;
    }

    return logA.every((entry, index) => entry.length === logB[index].length
        && entry.every((value, slot) => value === logB[index][slot]));
}

// which exit of the box search a search of `box` along `normalX, normalY`
// takes, by the search's own margin rule (for coverage counts only)
function classifySearch(box, normalX, normalY) {
    const dot0 = normalX * box.axes[0].x + normalY * box.axes[0].y;
    const dot1 = normalX * box.axes[1].x + normalY * box.axes[1].y;
    const margin0 = box._boxHalf0 * Math.abs(dot0);
    const margin1 = box._boxHalf1 * Math.abs(dot1);

    if (margin0 > BOX_SUPPORT_TOLERANCE && margin1 > BOX_SUPPORT_TOLERANCE) {
        const level = !(margin0 + BOX_SUPPORT_TOLERANCE < margin1) && !(margin1 + BOX_SUPPORT_TOLERANCE < margin0);
        return level ? 'beside' : 'fast';
    }

    if (margin0 > BOX_SUPPORT_TOLERANCE || margin1 > BOX_SUPPORT_TOLERANCE) {
        return 'level';
    }

    return 'fallback';
}

// the hill-climb's answer for one search, copied out of the shared array
function generalSupports(insideBody, searchBody, normal, direction) {
    const result = Collision._findSupports(insideBody, searchBody, normal, direction);
    return [result[0], result[1]];
}

// the searches `collides` makes on the general path for the normal it settled
// on, as `recordSearches` logs them: side 0 searches bodyB (direction 1); side
// 1 searches bodyA (direction -1) while fewer than two supports were found
function expectedSearchLog(collision) {
    const bodyA = collision.bodyA;
    const bodyB = collision.bodyB;
    const normal = { x: collision.normal.x, y: collision.normal.y };
    const log = [];
    const first = generalSupports(bodyA, bodyB, normal, 1);
    log.push(['pair', bodyA.vertices, first[0], first[1]]);
    const inside = Collision._containsPair(bodyA.vertices, first[0], first[1]);
    let count = (inside & 1 ? 1 : 0) + (inside & 2 ? 1 : 0);

    if (count < 2) {
        const second = generalSupports(bodyB, bodyA, normal, -1);

        if (count === 0) {
            log.push(['pair', bodyB.vertices, second[0], second[1]]);
        } else {
            log.push(['one', bodyB.vertices, second[0]]);

            if (Vertices.contains(bodyB.vertices, second[0])) {
                count++;
            }

            if (count < 2) {
                log.push(['one', bodyB.vertices, second[1]]);
            }
        }
    }

    return log;
}

describe('directed sweep: every search direction, aimed at the ties', () => {
    function makeBoxes() {
        return [
            ['rectangle 30x40', () => Bodies.rectangle(100, 100, 30, 40)],
            ['rectangle 30x40 at angle 0.3', () => Bodies.rectangle(100, 100, 30, 40, { angle: 0.3 })],
            ['rectangle 30x40 at 45 degrees', () => Bodies.rectangle(100, 100, 30, 40, { angle: Math.PI / 4 })],
            ['square polygon', () => Bodies.polygon(100, 100, 4, 20)],
            ['square polygon at angle 1.7', () => Bodies.polygon(100, 100, 4, 20, { angle: 1.7 })],
            ['1x1 px rectangle at angle 2.2', () => Bodies.rectangle(100, 100, 1, 1, { angle: 2.2 })],
            ['sliver 200x1 at angle -0.4', () => Bodies.rectangle(100, 100, 200, 1, { angle: -0.4 })],
            ['rectangle at page coordinates, angle 1.1', () => Bodies.rectangle(1e6, 2e5, 17, 9, { angle: 1.1 })],
            ['a box too small to reason about (1e-6 px)', () => Bodies.rectangle(100, 100, 1e-6, 1e-6, { angle: 0.6 })]
        ];
    }

    // search directions: a uniform sweep, plus the box's own face normals and
    // the directions halfway between them, each nudged a hair either way
    function makeDirections(box) {
        const angles = [];

        for (let i = 0; i < 720; i++) {
            angles.push((i / 720) * 2 * Math.PI);
        }

        const faceAngle = Math.atan2(box.axes[0].y, box.axes[0].x);
        const nudges = [0, 1e-15, -1e-15, 1e-12, -1e-12, 1e-9, -1e-9, 1e-7, -1e-7, 1e-5, -1e-5];

        for (let quarter = 0; quarter < 8; quarter++) {
            for (const nudge of nudges) {
                angles.push(faceAngle + quarter * Math.PI / 4 + nudge);
            }
        }

        const directions = angles.map((angle) => ({ x: Math.cos(angle), y: Math.sin(angle) }));

        // the exact face normals, as the SAT hands them over (the axis object's
        // own components, negated or not)
        for (const axis of box.axes) {
            directions.push({ x: axis.x, y: axis.y });
            directions.push({ x: -axis.x, y: -axis.y });
        }

        return directions;
    }

    // a long thin box laid against `box` from `direction`, its face normal
    // along it and its near face a little inside the box's far extent, moved
    // `slide` along its own length (the search measures from the probe's
    // position, and its float rounding depends on where that is). Built before
    // the box under test, so it is the pair's bodyA and the box is searched
    // first, with direction 1
    function makeProbe(direction, box, slide) {
        const reach = box._boxHalf0 * Math.abs(direction.x * box.axes[0].x + direction.y * box.axes[0].y)
            + box._boxHalf1 * Math.abs(direction.x * box.axes[1].x + direction.y * box.axes[1].y);
        const thickness = 2;
        const depth = Math.min(0.25, reach / 2);
        const along = { x: -direction.y, y: direction.x };
        const offset = reach + thickness / 2 - depth;

        return Bodies.rectangle(
            box.position.x + direction.x * offset + along.x * slide,
            box.position.y + direction.y * offset + along.y * slide,
            1200, thickness,
            { angle: Math.atan2(along.y, along.x) }
        );
    }

    it('picks the hill-climb\'s vertices, in its order, on every search', () => {
        const exits = { fast: 0, beside: 0, level: 0, fallback: 0 };
        const callExits = { beside: 0, general: 0 };
        let searches = 0;
        let missed = 0;
        const mismatches = [];

        for (const [label, makeBox] of makeBoxes()) {
            for (const slide of [0, 37.3, -113.5]) {
                const template = makeBox();

                for (const direction of makeDirections(template)) {
                    // a fresh pair per direction, the probe first so it has the lower id
                    const probe = makeProbe(direction, template, slide);
                    const box = makeBox();
                    expect(box._boxCorners).toBeGreaterThanOrEqual(0);
                    expect(probe._boxCorners).toBeGreaterThanOrEqual(0);

                    const recorded = recordSearches(() => Collision.collides(probe, box), callExits);
                    const collision = recorded.result;

                    if (collision === null) {
                        missed++;
                        continue;
                    }

                    expect(collision.bodyB).toBe(box);
                    exits[classifySearch(box, collision.normal.x, collision.normal.y)]++;
                    searches += recorded.log.length;

                    if (!sameLog(recorded.log, expectedSearchLog(collision))) {
                        mismatches.push(`${label}, slide ${slide}: normal (${collision.normal.x}, ${collision.normal.y})`);
                    }
                }
            }
        }

        expect(mismatches.slice(0, 5)).toEqual([]);
        expect(missed).toBe(0);
        expect(searches).toBeGreaterThan(30000);

        // every exit of the box search was taken: the two written out, read off
        // the margins, and the two that are calls, counted on the call
        expect(exits.fast).toBeGreaterThan(0);
        expect(exits.level).toBeGreaterThan(0);
        expect(exits.beside).toBeGreaterThan(0);
        expect(exits.fallback).toBeGreaterThan(0);
        expect(callExits.beside).toBeGreaterThan(0);
        expect(callExits.general).toBeGreaterThan(0);
    });
});

// one box pair through `collides` on both paths, in the counts `sat` keeps:
// the separating verdict, the normal (the axis chosen), and how far the depth
// moved. With `crossTie`, the general overlaps of the two sides are level, so
// `collides` picking the other side's axis is the documented tie (the two
// overlaps differ in their last bits between the paths): it is counted apart
// when the two normals are parallel to within float noise
function compareCollides(sat, general, fused, crossTie) {
    sat.calls++;

    if ((general === null) !== (fused === null)) {
        sat.verdictMismatch++;
        return;
    }

    if (general === null) {
        return;
    }

    if (general.normalX !== fused.normal.x || general.normalY !== fused.normal.y) {
        const parallel = Math.abs(general.normalX - fused.normal.x) < 1e-9 && Math.abs(general.normalY - fused.normal.y) < 1e-9;

        if (crossTie && parallel) {
            sat.crossTieSwaps++;
        } else {
            sat.axisMismatch++;
        }
    }

    const delta = Math.abs(general.depth - fused.depth);

    if (delta > sat.maxDelta) {
        sat.maxDelta = delta;
    }
}

// the parts of a general-path collision record the comparisons read, copied
// before anything can reuse it
function readGeneral(collision) {
    if (collision === null) {
        return null;
    }

    return {
        normalX: collision.normal.x,
        normalY: collision.normal.y,
        depth: collision.depth,
        supportCount: collision.supportCount,
        supports: [collision.supports[0], collision.supports[1]]
    };
}

function runSatSweep({ mutant }) {
    const random = makeRandom(4242);
    const sat = { calls: 0, axisMismatch: 0, verdictMismatch: 0, maxDelta: 0, crossTieSwaps: 0 };
    let overlapping = 0;
    let separated = 0;

    for (let i = 0; i < 4000; i++) {
        // page-scale coordinates, sizes from a 1px sliver to a panel
        const originX = random() * 2e5;
        const originY = random() * 2e5;
        const bodyA = Bodies.rectangle(originX, originY, 1 + random() * 120, 1 + random() * 60, { angle: (random() - 0.5) * 7 });
        const reach = 10 + random() * 150;
        const bodyB = Bodies.rectangle(
            originX + (random() - 0.5) * reach, originY + (random() - 0.5) * reach,
            1 + random() * 80, 1 + random() * 40,
            // a quarter of the pairs axis-aligned, where exact ties live
            { angle: i % 4 === 0 ? 0 : (random() - 0.5) * 7 }
        );
        if (i % 4 === 0) {
            Body.setAngle(bodyA, 0);
        }

        // the two general overlaps, to tell a tie between the sides apart
        const generalAB = { overlap: 0, axis: null };
        const generalBA = { overlap: 0, axis: null };
        Collision._overlapAxes(generalAB, bodyA, bodyB.vertices, bodyA.axes);

        if (generalAB.overlap > 0) {
            Collision._overlapAxes(generalBA, bodyB, bodyA.vertices, bodyB.axes);
        }

        const crossTie = generalAB.overlap > 0 && generalBA.overlap > 0
            && Math.abs(generalAB.overlap - generalBA.overlap) <= 1e-9;
        const general = readGeneral(withoutBoxTags(bodyA, bodyB, () => Collision.collides(bodyA, bodyB)));
        const fused = withMutant(mutant, bodyA, bodyB, () => Collision.collides(bodyA, bodyB));
        compareCollides(sat, general, fused, crossTie);

        if (general === null) {
            separated++;
        } else {
            overlapping++;
        }
    }

    return { sat, overlapping, separated };
}

// A small storm-shaped churn scene in the game's configuration: a grid of
// static tiles released a few per step with a push, debris evicted after a
// fixed life and replaced by a new static, plus a few NON-box movers (circles
// and a trapezoid) so the general search also runs through `collides`.
function buildScene({ rotatedStatics }) {
    const random = makeRandom(97531);
    const engine = Engine.create({ enableSleeping: false, enableSolvedVelocityAndBounds: false, detector: Detector.create({ broadphase: 'grid' }) });
    const world = engine.world;

    Composite.add(world, [
        Bodies.rectangle(500, 830, 1100, 40, { isStatic: true }),
        Bodies.rectangle(-30, 400, 40, 900, { isStatic: true }),
        Bodies.rectangle(1030, 400, 40, 900, { isStatic: true })
    ]);

    const tiles = [];
    const tileWidth = 38;
    const tileHeight = 22;

    function makeTile(x, y) {
        const angle = rotatedStatics ? (random() - 0.5) * Math.PI : 0;
        const tile = Bodies.rectangle(x, y, tileWidth, tileHeight, { angle: angle });
        Body.setStatic(tile, true);
        Composite.add(world, tile);
        tiles.push(tile);
        return tile;
    }

    for (let row = 0; row < 14; row++) {
        for (let col = 0; col < 22; col++) {
            makeTile(30 + col * 43, 30 + row * 40);
        }
    }

    const nonBoxes = [
        Bodies.circle(200, 700, 9),
        Bodies.circle(520, 690, 14),
        Bodies.circle(810, 700, 4),
        Bodies.trapezoid(400, 700, 30, 16, 0.4)
    ];
    Composite.add(world, nonBoxes);

    const order = tiles.map((_, index) => index);
    for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        const swap = order[i];
        order[i] = order[j];
        order[j] = swap;
    }

    let released = 0;
    let frame = 0;
    const live = [];

    function churn() {
        frame++;

        for (let k = 0; k < 5 && released < order.length; k++) {
            const tile = tiles[order[released++]];
            Body.setStatic(tile, false);
            Body.setVelocity(tile, { x: (random() - 0.5) * 6, y: 4 + random() * 4 });
            Body.setAngularVelocity(tile, (random() - 0.5) * 0.2);
            live.push({ body: tile, bornFrame: frame });
        }

        while (live.length > 0 && frame - live[0].bornFrame > 40) {
            Composite.remove(world, live.shift().body);
            makeTile(60 + random() * 880, 30 + random() * 520);
            order.push(tiles.length - 1);
        }
    }

    return {
        engine,
        nonBoxes,
        step() {
            churn();
            Engine.update(engine, 1000 / 60);
        }
    };
}

const MUTANTS = {
    none: null,
    // reads each box's half extents crossed over: the SAT projects each box
    // as if turned a quarter, and the search picks the partner corner across
    // the wrong axis wherever the two margins differ
    swapHalves: 'swapHalves',
    // reads each side's corner one vertex along, as a corner map built in the
    // wrong winding would: the search names the wrong vertices while the SAT,
    // which never reads the map, is untouched
    rotateCorners: 'rotateCorners'
};

function swapHalvesOf(body) {
    const half0 = body._boxHalf0;
    body._boxHalf0 = body._boxHalf1;
    body._boxHalf1 = half0;
}

function rotatedCorners(corners) {
    let rotated = 0;

    for (let side = 0; side < 4; side++) {
        const vertex = (corners >> (side << 1)) & 3;
        rotated |= ((vertex + 1) & 3) << (side << 1);
    }

    return rotated;
}

// runs fn with the mutant applied to both bodies, then undoes it
function withMutant(mutant, bodyA, bodyB, fn) {
    const cornersA = bodyA._boxCorners;
    const cornersB = bodyB._boxCorners;

    if (mutant === MUTANTS.swapHalves) {
        swapHalvesOf(bodyA);
        swapHalvesOf(bodyB);
    }

    if (mutant === MUTANTS.rotateCorners) {
        bodyA._boxCorners = rotatedCorners(cornersA);
        bodyB._boxCorners = rotatedCorners(cornersB);
    }

    try {
        return fn();
    } finally {
        bodyA._boxCorners = cornersA;
        bodyB._boxCorners = cornersB;

        if (mutant === MUTANTS.swapHalves) {
            swapHalvesOf(bodyA);
            swapHalvesOf(bodyB);
        }
    }
}

function runShadowDifferential({ rotatedStatics, mutant, steps }) {
    const realCollides = Collision.collides;
    const counters = { boxPairs: 0, generalPairs: 0, searches: 0, searchMismatch: 0, supportMismatch: 0 };
    const sat = { calls: 0, axisMismatch: 0, verdictMismatch: 0, maxDelta: 0 };
    const exits = { fast: 0, beside: 0, level: 0, fallback: 0 };

    // the world steps on the box path's result, as shipped; the general path
    // runs first, on the same state, into a record of its own (no `pairs`, so
    // the record table is untouched)
    Collision.collides = function(bodyA, bodyB, pairs) {
        if (!(bodyA._boxCorners >= 0 && bodyB._boxCorners >= 0)) {
            counters.generalPairs++;
            return realCollides(bodyA, bodyB, pairs);
        }

        counters.boxPairs++;
        const generalRun = recordSearches(() => withoutBoxTags(bodyA, bodyB, () => realCollides(bodyA, bodyB)));
        const general = readGeneral(generalRun.result);
        const fusedRun = recordSearches(() => withMutant(mutant, bodyA, bodyB, () => realCollides(bodyA, bodyB, pairs)));
        const fused = fusedRun.result;

        compareCollides(sat, general, fused);

        if (general !== null && fused !== null && general.normalX === fused.normal.x && general.normalY === fused.normal.y) {
            counters.searches += fusedRun.log.length;
            exits[classifySearch(fused.bodyB, fused.normal.x, fused.normal.y)]++;

            if (!sameLog(fusedRun.log, generalRun.log)) {
                counters.searchMismatch++;
            }

            if (general.supportCount !== fused.supportCount
                || general.supports[0] !== fused.supports[0]
                || (general.supportCount === 2 && general.supports[1] !== fused.supports[1])) {
                counters.supportMismatch++;
            }
        }

        return fused;
    };

    try {
        const scene = buildScene({ rotatedStatics });

        for (let i = 0; i < steps; i++) {
            scene.step();
        }

        const bodies = Composite.allBodies(scene.engine.world);
        const untaggedBoxes = bodies.filter((body) => body._boxCorners < 0 && scene.nonBoxes.indexOf(body) === -1).length;

        return { counters, sat, exits, untaggedBoxes, bodies: bodies.length };
    } finally {
        Collision.collides = realCollides;
    }
}

describe('directed sweep: the fused SAT over box pairs at every relative pose', () => {
    it('chooses the general axis and verdict, to within 1e-9 of its depth', () => {
        const result = runSatSweep({ mutant: MUTANTS.none });

        expect(result.overlapping).toBeGreaterThan(500);
        expect(result.separated).toBeGreaterThan(500);
        expect(result.sat.axisMismatch).toBe(0);
        expect(result.sat.verdictMismatch).toBe(0);
        expect(result.sat.maxDelta).toBeLessThan(1e-9);
    });
});

// The differentials above only ask that the box path agree with the general
// path, so they cannot see a change to the SAT's own tie and touching rules
// where the general path lands on the same answer by another route. These
// pairs pin the box path's output, taken from 9a32833 (perf21, before the SAT
// was written out in `collides`). Each one changes under one of these edits:
// `overlap1 < overlap0` made `<=` on A's axes, the same on B's axes, and
// `overlap0 <= 0` made `< 0` (touching counted as a hit). Supports are named
// by body and vertex index; A is built first, so it is the record's bodyA
// whichever body is passed first.
describe('pinned box pairs: the fused SAT\'s tie and touching rules', () => {
    const pinned = [
        {
            label: 'A\'s two axes level',
            make: () => [
                Bodies.rectangle(728, 654, 16, 16, { angle: Math.PI / 2, isStatic: true }),
                Bodies.rectangle(728, 654, 3, 3, { angle: -2.336323607247323 })
            ],
            expected: { normal: [1, -6.123233995736766e-17], depth: 10.120901553561493, supports: ['B3', 'B2'] }
        },
        {
            label: 'B\'s two axes level',
            make: () => [
                Bodies.polygon(587, 754.4542800169438, 4, 9.358263676054776, { angle: Math.PI / 2 }),
                Bodies.rectangle(693.9444932807237, 893.7099360693246, 203.88898656144738, 268.5113121047616)
            ],
            expected: { normal: [-0, -1], depth: 1.6169999999999618, supports: ['B0', 'A3'] }
        },
        {
            label: 'touching, not overlapping',
            // B is the first argument: touching is decided on the first
            // argument's axis 0
            callBFirst: true,
            make: () => [
                Bodies.rectangle(337, 409.7841111943126, 11.8843192178756, 27.71571913175285, { angle: Math.PI, isStatic: true }),
                Bodies.rectangle(336, 394.32892651855946, 78.32443569228053, 3.1946502197533846)
            ],
            expected: null
        }
    ];

    function nameVertex(vertex, bodyA, bodyB) {
        const indexA = bodyA.vertices.indexOf(vertex);
        return indexA >= 0 ? 'A' + indexA : 'B' + bodyB.vertices.indexOf(vertex);
    }

    it.each(pinned.map((entry) => [entry.label, entry]))('%s', (label, entry) => {
        const [bodyA, bodyB] = entry.make();
        expect(bodyA._boxCorners).toBeGreaterThanOrEqual(0);
        expect(bodyB._boxCorners).toBeGreaterThanOrEqual(0);

        const collision = entry.callBFirst ? Collision.collides(bodyB, bodyA) : Collision.collides(bodyA, bodyB);

        if (entry.expected === null) {
            expect(collision).toBeNull();
            return;
        }

        expect(collision).not.toBeNull();
        expect(collision.bodyA).toBe(bodyA);
        // toBe is Object.is, so a -0 component must stay -0
        expect(collision.normal.x).toBe(entry.expected.normal[0]);
        expect(collision.normal.y).toBe(entry.expected.normal[1]);
        expect(collision.depth).toBe(entry.expected.depth);
        expect(collision.supportCount).toBe(entry.expected.supports.length);
        expect(entry.expected.supports.map((_, index) => nameVertex(collision.supports[index], bodyA, bodyB)))
            .toEqual(entry.expected.supports);
    });
});

describe.each([
    ['axis-aligned statics', false],
    ['rotated statics', true]
])('shadow differential in a storm-shaped churn scene (%s)', (label, rotatedStatics) => {
    let result;

    beforeAll(() => {
        result = runShadowDifferential({ rotatedStatics, mutant: MUTANTS.none, steps: 240 });
    });

    it('tagged every box in the world', () => {
        expect(result.bodies).toBeGreaterThan(300);
        expect(result.untaggedBoxes).toBe(0);
    });

    it('ran both paths, and every exit of the box search the scene reaches', () => {
        expect(result.counters.boxPairs).toBeGreaterThan(10000);
        expect(result.counters.generalPairs).toBeGreaterThan(0);
        expect(result.counters.searches).toBeGreaterThan(10000);
        expect(result.exits.fast).toBeGreaterThan(0);
        expect(result.exits.level).toBeGreaterThan(0);
    });

    it('picked the hill-climb\'s vertices, in its order, on every search, and the same supports', () => {
        expect(result.counters.searchMismatch).toBe(0);
        expect(result.counters.supportMismatch).toBe(0);
    });

    it('the fused SAT chose the general axis and verdict on every call, to within 1e-9 of its depth', () => {
        expect(result.sat.calls).toBeGreaterThan(10000);
        expect(result.sat.axisMismatch).toBe(0);
        expect(result.sat.verdictMismatch).toBe(0);
        expect(result.sat.maxDelta).toBeGreaterThan(0);
        expect(result.sat.maxDelta).toBeLessThan(1e-9);
    });
});

describe('the differential catches a wrong box path', () => {
    it('half extents read crossed over, in a scene', () => {
        const result = runShadowDifferential({ rotatedStatics: true, mutant: MUTANTS.swapHalves, steps: 120 });
        expect(result.counters.searchMismatch + result.sat.axisMismatch + result.sat.verdictMismatch).toBeGreaterThan(0);
    });

    it('half extents read crossed over by the fused SAT alone', () => {
        const result = runSatSweep({ mutant: MUTANTS.swapHalves });
        expect(result.sat.axisMismatch + result.sat.verdictMismatch).toBeGreaterThan(0);
    });

    it('corners read one vertex along by the search alone, on both statics', () => {
        for (const rotatedStatics of [false, true]) {
            const result = runShadowDifferential({ rotatedStatics, mutant: MUTANTS.rotateCorners, steps: 120 });
            expect(result.sat.axisMismatch + result.sat.verdictMismatch).toBe(0);
            expect(result.counters.searchMismatch).toBeGreaterThan(0);
        }
    });
});

describe('near-boxes stay on the general search', () => {
    // four vertices and two orthogonal axes, but not a box about its
    // position: the tag must refuse them, or the closed form answers for a
    // shape it does not describe
    it('a 40 x 20 rectangle with one corner moved 0.01 px is untagged', () => {
        const body = Body.create({
            position: { x: 100, y: 100 },
            vertices: [{ x: 0, y: 0 }, { x: 40, y: -0.01 }, { x: 40, y: 20 }, { x: 0, y: 20 }]
        });

        expect(body.axes.length).toBe(2);
        expect(body._boxCorners).toBe(-1);
    });

    it('a rotated rectangle sheared slightly by a non-uniform scale is untagged', () => {
        const body = Bodies.rectangle(100, 100, 40, 20, { angle: 0.5 });
        Body.scale(body, 1.001, 1);

        expect(body.axes.length).toBe(2);
        expect(body._boxCorners).toBe(-1);
    });
});
