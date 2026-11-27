/* eslint-env es6, jest */
"use strict";

// Body construction stays BIT-IDENTICAL to the perf21 path. Each original that
// construction replaced is copied below as an oracle, and the current code is
// held to it value for value, by `Object.is`.
const Body = require('../src/body/Body');
const Bodies = require('../src/factory/Bodies');
const Vertices = require('../src/geometry/Vertices');
const Vector = require('../src/geometry/Vector');
const Bounds = require('../src/geometry/Bounds');
const Axes = require('../src/geometry/Axes');
const Common = require('../src/core/Common');

// the perf21 originals, verbatim apart from the names
const originalFillStyles = ['#f19648', '#f5d259', '#f55a3c', '#063e7b', '#ececd1'];

function originalInitProperties(body, options) {
    options = options || {};

    // init required properties (order is important)
    Body.set(body, {
        bounds: body.bounds || Bounds.create(body.vertices),
        positionPrev: body.positionPrev || Vector.clone(body.position),
        anglePrev: body.anglePrev || body.angle,
        vertices: body.vertices,
        parts: body.parts || [body],
        isStatic: body.isStatic,
        isSleeping: body.isSleeping,
        parent: body.parent || body
    });

    Vertices.rotate(body.vertices, body.angle, body.position);
    Axes.rotate(body.axes, body.angle);
    Bounds.update(body.bounds, body.vertices, body.velocity);

    // allow options to override the automatically calculated properties
    Body.set(body, {
        axes: options.axes || body.axes,
        area: options.area || body.area,
        mass: options.mass || body.mass,
        inertia: options.inertia || body.inertia
    });

    // render properties
    var defaultFillStyle = (body.isStatic ? '#14151f' : Common.choose(originalFillStyles)),
        defaultStrokeStyle = body.isStatic ? '#555' : '#ccc',
        defaultLineWidth = body.isStatic && body.render.fillStyle === null ? 1 : 0;
    body.render.fillStyle = body.render.fillStyle || defaultFillStyle;
    body.render.strokeStyle = body.render.strokeStyle || defaultStrokeStyle;
    body.render.lineWidth = body.render.lineWidth || defaultLineWidth;
    body.render.sprite.xOffset += -(body.bounds.min.x - body.position.x) / (body.bounds.max.x - body.bounds.min.x);
    body.render.sprite.yOffset += -(body.bounds.min.y - body.position.y) / (body.bounds.max.y - body.bounds.min.y);
}

function originalCentre(vertices) {
    var area = Vertices.area(vertices, true),
        centre = { x: 0, y: 0 },
        cross,
        temp,
        j;

    for (var i = 0; i < vertices.length; i++) {
        j = (i + 1) % vertices.length;
        cross = Vector.cross(vertices[i], vertices[j]);
        temp = Vector.mult(Vector.add(vertices[i], vertices[j]), cross);
        centre = Vector.add(centre, temp);
    }

    return Vector.div(centre, 6 * area);
}

function originalSeededRandom() {
    Common._seed = (Common._seed * 9301 + 49297) % 233280;
    return Common._seed / 233280;
}

function originalRandom(min, max) {
    min = (typeof min !== "undefined") ? min : 0;
    max = (typeof max !== "undefined") ? max : 1;
    return min + originalSeededRandom() * (max - min);
}

function originalExtendDefaults(defaults, options) {
    return Common.extend(defaults, options);
}

// Runs `build` with every original swapped in, counting the calls each one
// takes, then restores the current code.
function withOriginals(build) {
    const current = {
        extendDefaults: Body._extendDefaults,
        initProperties: Body._initProperties,
        centre: Vertices.centre,
        random: Common.random
    };
    const calls = { extendDefaults: 0, initProperties: 0, centre: 0, random: 0 };
    const counted = (name, original) => function() {
        calls[name]++;
        return original.apply(this, arguments);
    };
    Body._extendDefaults = counted('extendDefaults', originalExtendDefaults);
    Body._initProperties = counted('initProperties', originalInitProperties);
    Vertices.centre = counted('centre', originalCentre);
    Common.random = counted('random', originalRandom);
    try {
        return { result: build(), calls };
    } finally {
        Body._extendDefaults = current.extendDefaults;
        Body._initProperties = current.initProperties;
        Vertices.centre = current.centre;
        Common.random = current.random;
    }
}

// The originals run only while construction reaches them through the module
// objects (`Body._extendDefaults`, `Body._initProperties`, `Vertices.centre`,
// `Common.random`). A refactor to a local call would quietly compare the
// current code with itself, so every build through the originals must show
// that they ran.
function expectOriginalsRan(reference, calls) {
    expect(calls.extendDefaults).toBeGreaterThan(0);
    expect(calls.initProperties).toBe(calls.extendDefaults);
    if (!reference.threw) {
        expect(calls.centre).toBeGreaterThan(0);
        // only a dynamic body picks a render colour
        if (!reference.isStatic) {
            expect(calls.random).toBeGreaterThan(0);
        }
    }
}

const STREAMS_AT_START = { id: 1000, seed: 4321, epoch: 77 };

function resetStreams() {
    Common._nextId = STREAMS_AT_START.id;
    Common._seed = STREAMS_AT_START.seed;
    Common._bodyStaticEpoch = STREAMS_AT_START.epoch;
}

function readStreams() {
    return { id: Common._nextId, seed: Common._seed, epoch: Common._bodyStaticEpoch };
}

// Walks both graphs together. Collects every difference rather than stopping
// at the first, so a failure names all of them.
function collectDifferences(reference, current, path, seen, differences) {
    if (typeof reference !== 'object' || reference === null) {
        if (!Object.is(reference, current)) {
            differences.push(`${path}: ${String(reference)} became ${String(current)}`);
        }
        return;
    }

    if (typeof current !== 'object' || current === null) {
        differences.push(`${path}: an object became ${String(current)}`);
        return;
    }

    if (seen.has(reference)) {
        if (seen.get(reference) !== current) {
            differences.push(`${path}: points at a different object`);
        }
        return;
    }

    seen.set(reference, current);

    if (Object.getPrototypeOf(reference) !== Object.getPrototypeOf(current)) {
        differences.push(`${path}: prototype differs`);
    }

    const referenceKeys = Object.keys(reference);
    const currentKeys = Object.keys(current);

    if (referenceKeys.join() !== currentKeys.join()) {
        differences.push(`${path}: keys ${referenceKeys.join()} became ${currentKeys.join()}`);
        return;
    }

    for (const key of referenceKeys) {
        collectDifferences(reference[key], current[key], `${path}.${key}`, seen, differences);
    }
}

function buildOrError(build, followUp) {
    try {
        const body = build();
        if (followUp) {
            followUp(body);
        }
        return body;
    } catch (error) {
        return { threw: `${error.name}: ${error.message}` };
    }
}

// Builds one body through the originals and one through the current code,
// from the same id, seed and epoch, applies the same follow-up to each, then
// compares every field (by `Object.is`), the key order of every object, the
// reference structure, and the id, seed and epoch streams. An input the
// original throws on must throw the same error.
function expectIdentical(build, followUp) {
    resetStreams();
    const { result: reference, calls } = withOriginals(() => buildOrError(build, followUp));
    expectOriginalsRan(reference, calls);
    const referenceStreams = readStreams();

    resetStreams();
    const current = buildOrError(build, followUp);

    const differences = [];
    collectDifferences(reference, current, 'body', new Map(), differences);
    expect(differences).toEqual([]);
    expect(readStreams()).toEqual(referenceStreams);
}

function corners(width, height) {
    return [
        { x: 0, y: 0 }, { x: width, y: 0 },
        { x: width, y: height }, { x: 0, y: height }
    ];
}

// the game's builder (`createRectangleBody` in Page Rage), with its options
function gameRectangle(centerX, centerY, width, height, options) {
    options.label = options.label || 'Rectangle Body';
    options.position = { x: centerX, y: centerY };
    options.vertices = corners(width, height);
    return Body.create(options);
}

function destructibleOptions() {
    return {
        density: 0.0015,
        restitution: 0.12,
        friction: 0.3,
        frictionAir: 0.02,
        label: 'destructible',
        collisionFilter: { category: 2, mask: 0x3f }
    };
}

function simulatorOptions() {
    return {
        isSensor: false,
        density: 0.001,
        friction: 0.1,
        frictionAir: 0.01,
        restitution: 0,
        collisionFilter: { category: 4, mask: 7, group: 0 }
    };
}

function readCountingOptions(reads) {
    const options = {};
    const values = {
        label: 'counted',
        position: { x: 12.5, y: -3 },
        vertices: corners(9, 4),
        render: { lineWidth: 3 }
    };
    for (const key of Object.keys(values)) {
        Object.defineProperty(options, key, {
            enumerable: true,
            get() {
                reads.push(key);
                return values[key];
            }
        });
    }
    return options;
}

const CASES = {
    'the bench rectangle': () => gameRectangle(37, 11, 23, 17, {}),
    'a destructible tile': () => gameRectangle(640.5, 1203.25, 312.5, 18.75, destructibleOptions()),
    'a simulator body': () => gameRectangle(-20.125, 3e5, 1e-3, 7, simulatorOptions()),
    'a rectangle at the origin': () => gameRectangle(0, 0, 1, 1, {}),
    'a far rectangle': () => gameRectangle(1e7 + 0.1, -4e6 - 0.3, 0.7, 1900.3, {}),
    'no options': () => Body.create(),
    'undefined options': () => Body.create(undefined),
    'boolean options': () => Body.create(true),
    'string options': () => Body.create('ab'),
    'an angle': () => Body.create({ angle: 0.7, position: { x: 3, y: 4 }, vertices: corners(10, 6) }),
    'static': () => Body.create({ isStatic: true, vertices: corners(10, 6) }),
    'static by a truthy number': () => Body.create({ isStatic: 1, vertices: corners(10, 6) }),
    'asleep': () => Body.create({ isSleeping: true, velocity: { x: 3, y: 1 }, vertices: corners(10, 6) }),
    'a velocity': () => Body.create({ velocity: { x: 3, y: -2 }, vertices: corners(10, 6) }),
    'a negative zero velocity': () => Body.create({ velocity: { x: -0, y: -0 }, position: { x: -0, y: 0 }, vertices: corners(10, 6) }),
    'a mass': () => Body.create({ mass: 5, vertices: corners(10, 6) }),
    'an inertia': () => Body.create({ inertia: 123, vertices: corners(10, 6) }),
    'an area': () => Body.create({ area: 50, vertices: corners(10, 6) }),
    'axes': () => Body.create({ axes: [{ x: 1, y: 0 }, { x: 0, y: 1 }], vertices: corners(10, 6) }),
    'render settings': () => Body.create({ render: { fillStyle: 'red', lineWidth: 2, sprite: { xOffset: 0.25 } }, vertices: corners(10, 6) }),
    'a plugin': () => Body.create({ plugin: { wrap: { min: { x: 0, y: 0 } } }, vertices: corners(10, 6) }),
    'an empty parts list': () => Body.create({ parts: [], vertices: corners(10, 6) }),
    'a compound': () => Body.create({ parts: [Bodies.rectangle(0, 0, 10, 10), Bodies.rectangle(10, 0, 10, 12)] }),
    'an original to restore': () => Body.create({
        _original: { restitution: 0.5, friction: 0.2, mass: 3, inertia: 9, density: 0.01, inverseMass: 0.3, inverseInertia: 0.2 },
        vertices: corners(10, 6)
    }),
    'a claimed rest row, static': () => Body.create({ _restStatic: true, isStatic: true, vertices: corners(10, 6) }),
    'a claimed rest row, dynamic': () => Body.create({ _restStatic: true, vertices: corners(10, 6) }),
    'stale bounds, frozen': () => Body.create({ _boundsStale: true, isStatic: true, velocity: { x: 2, y: 1 }, vertices: corners(10, 6) }),
    'grid indexed': () => Body.create({ _sIndexed: true, vertices: corners(10, 6) }),
    'grid indexed and static': () => Body.create({ _sIndexed: true, isStatic: true, vertices: corners(10, 6) }),
    // the vertices are already centred on the position, so the bounds do not move
    'grid indexed, already in place': () => Body.create({ _sIndexed: true, isStatic: true, position: { x: 5, y: 3 }, vertices: corners(10, 6) }),
    'frozen with an impulse': () => Body.create({ isStatic: true, positionImpulse: { x: 1, y: 0 }, vertices: corners(10, 6) }),
    'bounds given': () => Body.create({ bounds: { min: { x: -1, y: -2 }, max: { x: 1, y: 2 } }, vertices: corners(10, 6) }),
    'a previous pose given': () => Body.create({ positionPrev: { x: 4, y: 4 }, anglePrev: 0.2, angle: 0.3, vertices: corners(10, 6) }),
    'inherited options': () => {
        const options = Object.create({ isStatic: true, label: 'inherited' });
        options.vertices = corners(8, 3);
        return Body.create(options);
    },
    'options read through getters': () => Body.create(readCountingOptions([])),
    'Bodies.rectangle': () => Bodies.rectangle(100, 50, 30, 20),
    'Bodies.rectangle at an angle': () => Bodies.rectangle(100, 50, 30, 20, { angle: 2.5 }),
    'Bodies.rectangle, static': () => Bodies.rectangle(100, 50, 30, 20, { isStatic: true }),
    'Bodies.rectangle, chamfered': () => Bodies.rectangle(10, 20, 30, 40, { chamfer: { radius: 5 } }),
    'Bodies.circle': () => Bodies.circle(100, 100, 13),
    'Bodies.polygon': () => Bodies.polygon(10, 20, 5, 9, { angle: -0.7 }),
    'Bodies.trapezoid': () => Bodies.trapezoid(100, 100, 40, 20, 0.3)
};

describe('Body.create matches the perf21 construction path', () => {
    for (const name of Object.keys(CASES)) {
        it(name, () => {
            expectIdentical(CASES[name]);
        });
    }

    it('then frozen, as the game freezes a page tile', () => {
        expectIdentical(CASES['a destructible tile'], (body) => Body.setStatic(body, true));
        expectIdentical(CASES['a simulator body'], (body) => {
            Body.setAngle(body, 0.4);
            Body.setStatic(body, true);
        });
    });

    it('over a sweep of game rectangles', () => {
        let state = 12345;
        const next = () => {
            state = (state * 1664525 + 1013904223) >>> 0;
            return state / 0xffffffff;
        };
        const sizes = [1e-6, 0.3, 1, 7.25, 100, 1e5];
        for (let index = 0; index < 400; index++) {
            const centerX = (next() - 0.5) * Math.pow(10, Math.floor(next() * 8));
            const centerY = (next() - 0.5) * Math.pow(10, Math.floor(next() * 8));
            const width = sizes[index % sizes.length] * (0.5 + next());
            const height = sizes[(index >> 2) % sizes.length] * (0.5 + next());
            const options = index % 2 === 0 ? destructibleOptions() : simulatorOptions();
            expectIdentical(() => gameRectangle(centerX, centerY, width, height, Object.assign({}, options)));
        }
    });

    it('reads options as often, and in the same order, as the original', () => {
        const referenceReads = [];
        const currentReads = [];
        resetStreams();
        const { result: reference, calls } = withOriginals(() => Body.create(readCountingOptions(referenceReads)));
        expectOriginalsRan(reference, calls);
        resetStreams();
        Body.create(readCountingOptions(currentReads));
        expect(currentReads).toEqual(referenceReads);
        expect(currentReads.length).toBeGreaterThan(4);
    });
});

describe('Body._extendDefaults matches Common.extend on a defaults literal', () => {
    function defaults() {
        return {
            label: 'Body', parts: [], plugin: {}, angle: 0, position: { x: 0, y: 0 },
            render: { visible: true, sprite: { xScale: 1 } }, bounds: null, events: null, parent: null
        };
    }

    const optionSets = [
        undefined, null, 0, '', false, true, 7, 'ab',
        {},
        { label: 'x', angle: 0.5, position: { x: 3, y: -0 } },
        { parts: [1, 2], render: { sprite: { texture: 't', xScale: 0 } } },
        { plugin: { a: { b: 1 } }, bounds: { min: { x: 1, y: 2 } } },
        { events: Object.create(null), parent: [], position: null, render: 0 },
        { render: { sprite: [1] }, extra: { deep: { deeper: true } } },
        Object.create({ inherited: { a: 1 }, angle: 2 })
    ];

    for (const options of optionSets) {
        it(`for ${JSON.stringify(options)}`, () => {
            const reference = Common.extend(defaults(), options);
            const current = Body._extendDefaults(defaults(), options);
            const differences = [];
            collectDifferences(reference, current, 'merged', new Map(), differences);
            expect(differences).toEqual([]);
        });
    }
});

describe('Vertices.centre matches the original Vector form', () => {
    it('on rectangles, polygons and degenerate sets', () => {
        const sets = [
            corners(23, 17), corners(1e-3, 7), corners(312.5, 18.75),
            Vertices.create([{ x: -0, y: -0 }, { x: 5, y: -0 }, { x: 5, y: 3 }, { x: -0, y: 3 }]),
            Bodies.circle(3, 4, 13).vertices,
            Bodies.polygon(-10, 20, 7, 9.5).vertices,
            Bodies.rectangle(1e7, 3e6, 0.7, 1900.3, { angle: 1.1 }).vertices,
            Bodies.trapezoid(100, 100, 40, 20, 0.3).vertices,
            [{ x: 1, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 1 }],
            [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }],
            []
        ];
        let state = 99;
        for (let index = 0; index < 300; index++) {
            state = (state * 1664525 + 1013904223) >>> 0;
            const scale = Math.pow(10, (state % 12) - 4);
            const offset = (state % 7 - 3) * Math.pow(10, state % 9);
            sets.push(corners(scale * (1 + (state % 13) / 7), scale * (1 + (state % 5) / 3))
                .map((point) => ({ x: point.x + offset, y: point.y - offset })));
        }

        for (const vertices of sets) {
            const reference = originalCentre(vertices);
            const current = Vertices.centre(vertices);
            expect(Object.is(current.x, reference.x)).toBe(true);
            expect(Object.is(current.y, reference.y)).toBe(true);
            expect(Object.keys(current)).toEqual(['x', 'y']);
        }
    });
});

describe('the seeded random generator matches the floating-point remainder', () => {
    function stepBoth(seed) {
        Common._seed = seed;
        const expected = originalRandom();
        const expectedSeed = Common._seed;
        Common._seed = seed;
        const actual = Common.random();
        return Object.is(actual, expected) && Object.is(Common._seed, expectedSeed);
    }

    it('for every seed the generator can reach, and the ones it cannot', () => {
        const savedSeed = Common._seed;
        let mismatches = 0;
        for (let seed = 0; seed < 233280; seed++) {
            if (!stepBoth(seed)) {
                mismatches++;
            }
        }
        const outside = [-0, -1, -233279, 0.5, 233279.5, 233280, 461770, 4294967295, 4294967296, 1e15, 1e300, NaN, Infinity, -Infinity];
        for (const seed of outside) {
            if (!stepBoth(seed)) {
                mismatches++;
            }
        }
        Common._seed = savedSeed;
        expect(mismatches).toBe(0);
    });
});
