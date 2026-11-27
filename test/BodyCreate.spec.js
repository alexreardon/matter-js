/* eslint-env es6, jest */
"use strict";

// Body construction stays BIT-IDENTICAL to the perf21 path. Each original that
// construction replaced is copied below as an oracle, and the current code is
// held to it value for value, by `Object.is`.
const Bodies = require('../src/factory/Bodies');
const Vertices = require('../src/geometry/Vertices');
const Vector = require('../src/geometry/Vector');
const Common = require('../src/core/Common');

// the perf21 originals, verbatim apart from the names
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

function corners(width, height) {
    return [
        { x: 0, y: 0 }, { x: width, y: 0 },
        { x: width, y: height }, { x: 0, y: height }
    ];
}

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
