/**
* The `Matter.Common` module contains utility functions that are common to all modules.
*
* @class Common
*/

var Common = {};

module.exports = Common;

(function() {

    Common._baseDelta = 1000 / 60;
    Common._nextId = 0;
    Common._seed = 0;
    Common._nowStartTime = +(new Date());
    Common._warnedOnce = {};
    Common._decomp = null;

    /**
     * Counter bumped whenever any body's moving-vs-resting classification
     * changes: `Body.setStatic`, `Sleeping.set`, and a `Body` setter moving a
     * resting body the grid has indexed, which promotes it to a mover (see
     * `Body._promoteIfIndexed`).
     *
     * `Engine.update` and the grid broadphase both need the list of
     * moving bodies each step, and building it means touching every body in the
     * world. On a dense static page (thousands of intact tiles, a few hundred
     * movers) that walk is memory-bound and became one of the largest single
     * costs in the step. Both now cache their list and rebuild it only when this
     * counter moves (or when the world's body set itself changes), which is rare
     * in normal play.
     *
     * This lives on `Common` because it is read by modules that must not depend
     * on each other (`Engine`, `Detector`) and written by `Body` / `Sleeping`.
     *
     * Contract: code that flips `body.isStatic` or `body.isSleeping` by direct
     * assignment instead of through those methods will leave the cached lists
     * stale (the body keeps its old moving/resting role until the next genuine
     * change). Matter has always documented those flags as setter-owned.
     */
    Common._bodyStaticEpoch = 0;

    /**
     * Counter bumped by `Composite.setModified` whenever it marks a composite
     * modified, which every membership change makes: `Composite.add` /
     * `remove` / `clear`, and a caller that edits `composite.bodies` directly
     * and then calls it (the only signal such a caller gives).
     *
     * `Engine.update` hands a world with no child composites to its passes and
     * its detector as `world.bodies` ITSELF (see `Composite._ownBodies`), so
     * the array's identity no longer changes when its membership does, and the
     * two mover classifications (`Engine.update`, and the grid
     * broadphase) key on this instead. Every membership change bumps it: a
     * direct edit through `setModified`, which is the only signal such a
     * caller gives, and `Composite`'s own add and remove through
     * `_setModifiedJournaled`, which also keeps the body journal (see
     * `_journalTouch`) live.
     *
     * It is shared by every composite, so a change to one world also rebuilds
     * the other's lists: a wasted walk, never a wrong one.
     */
    Common._bodySetEpoch = 0;

    /**
     * The stamp of the last full classification walk of any grid
     * detector. One counter for every detector, so a stamp names one walk of
     * one world, which is what lets it serve as a membership generation (see
     * `_journalTouch`).
     * @private
     */
    Common._walkStamp = 0;

    /**
     * How many full classification walks have run over an array that was not
     * their detector's own world's array: a detector used on its own, a world
     * with child composites, an update's array a listener has replaced. Such
     * a walk restamps bodies some other world's journal may hold as members,
     * so every journal started before it is read no more (see
     * Detector._classifyFromJournal); the engine's own walks of a flat world
     * never count.
     * @private
     */
    Common._foreignWalks = 0;

    /**
     * Records `body` in its world's body journal, if it is a member of a world
     * that keeps one.
     *
     * The journal is how the grid broadphase learns what changed in a
     * flat world without walking every body in it. Once a detector has
     * classified a world in full, the world keeps the list of bodies whose
     * membership or moving-vs-resting role may have changed since
     * (`composite._touched`, its first `_touchedCount` entries):
     * `Composite.addBody`, `removeBodyAt` and `removeBodies` record the bodies
     * they add or remove, and `Body.setStatic`, `Sleeping.set` and the
     * promotion of a moved indexed resting body (`Body._promoteIfIndexed`)
     * record a member through this. The detector then classifies just those
     * bodies (`Detector._classifyFromJournal`).
     *
     * A body is a member while `body._sOwner` is the world and `body._sWalk`
     * is the world's `_memberGen`, the stamp of the full walk that started
     * the journal. A body in no world, or removed from one, records nothing,
     * which is what keeps a body flagged before it is added out of the lists.
     * Anything the journal cannot describe switches it off (`_journalLive`
     * false) until the next full walk: a direct edit of `composite.bodies`
     * signalled through `Composite.setModified`, `Composite.clear`, a body
     * added twice, a list too long to be worth reading.
     * @method _journalTouch
     * @private
     * @param {body} body
     */
    Common._journalTouch = function(body) {
        var owner = body._sOwner;

        if (owner !== null && owner._journalLive === true && body._sWalk === owner._memberGen) {
            Common._journalPush(owner, body);
        }
    };

    /**
     * Appends `body` to `composite`'s journal, or switches the journal off
     * once it holds a quarter of the world, where a full walk is the cheaper
     * answer. The list is filled BY INDEX up to `_touchedCount` and never
     * shrunk, so the steady state does not allocate.
     * @method _journalPush
     * @private
     * @param {composite} composite
     * @param {body} body
     */
    Common._journalPush = function(composite, body) {
        var count = composite._touchedCount;

        if (count >= 64 && count >= (composite.bodies.length >> 2)) {
            composite._journalLive = false;
            return;
        }

        composite._touched[count] = body;
        composite._touchedCount = count + 1;
    };

    /**
     * Whether the velocity solver may read `body` as the REST row: a static
     * body whose `position - positionPrev` and `angle - anglePrev` are each
     * exactly `+0` and whose `inverseInertia` is exactly `+0`.
     *
     * Such a body contributes a velocity of exactly `+0` at every contact
     * point and a `+0` inertia term to every contact share, whatever its
     * position, so `Resolver.preSolveVelocity` writes it a constant zero row
     * without reading the body (see there). Every `Body` method that writes
     * one of those fields stores the answer in `body._restStatic`, as does the
     * position correction in `Resolver`.
     *
     * Each difference must be `+0`, not merely equal to zero: `-0` is equal to
     * zero, and a `-0` velocity can reach a solved value as a `-0` where the
     * zero row gives `+0`. A non-finite position fails too, since its
     * difference is `NaN`.
     *
     * Contract: the same as `_bodyStaticEpoch` above. Code that assigns
     * `position`, `positionPrev`, `angle`, `anglePrev` or `inverseInertia` of a
     * static body directly, instead of through the `Body` methods, leaves the
     * flag stale.
     * @private
     * @method _isRestingStatic
     * @param {body} body
     * @return {boolean}
     */
    Common._isRestingStatic = function(body) {
        if (body.isStatic !== true) {
            return false;
        }

        var position = body.position,
            positionPrev = body.positionPrev,
            inverseInertia = body.inverseInertia,
            deltaX = position.x - positionPrev.x,
            deltaY = position.y - positionPrev.y,
            deltaAngle = body.angle - body.anglePrev;

        // `1 / d` is `Infinity` for `+0` only (`-Infinity` for `-0`)
        return deltaX === 0 && 1 / deltaX === Infinity
            && deltaY === 0 && 1 / deltaY === Infinity
            && deltaAngle === 0 && 1 / deltaAngle === Infinity
            && inverseInertia === 0 && 1 / inverseInertia === Infinity;
    };

    /**
     * Extends the object in the first argument using the object in the second argument.
     * @method extend
     * @param {} obj
     * @param {boolean} deep
     * @return {} obj extended
     */
    Common.extend = function(obj, deep) {
        var argsStart,
            args,
            deepClone;

        if (typeof deep === 'boolean') {
            argsStart = 2;
            deepClone = deep;
        } else {
            argsStart = 1;
            deepClone = true;
        }

        for (var i = argsStart; i < arguments.length; i++) {
            var source = arguments[i];

            if (source) {
                for (var prop in source) {
                    if (deepClone && source[prop] && source[prop].constructor === Object) {
                        if (!obj[prop] || obj[prop].constructor === Object) {
                            obj[prop] = obj[prop] || {};
                            Common.extend(obj[prop], deepClone, source[prop]);
                        } else {
                            obj[prop] = source[prop];
                        }
                    } else {
                        obj[prop] = source[prop];
                    }
                }
            }
        }
        
        return obj;
    };

    /**
     * Creates a new clone of the object, if deep is true references will also be cloned.
     * @method clone
     * @param {} obj
     * @param {bool} deep
     * @return {} obj cloned
     */
    Common.clone = function(obj, deep) {
        return Common.extend({}, deep, obj);
    };

    /**
     * Returns the list of keys for the given object.
     * @method keys
     * @param {} obj
     * @return {string[]} keys
     */
    Common.keys = function(obj) {
        if (Object.keys)
            return Object.keys(obj);

        // avoid hasOwnProperty for performance
        var keys = [];
        for (var key in obj)
            keys.push(key);
        return keys;
    };

    /**
     * Returns the list of values for the given object.
     * @method values
     * @param {} obj
     * @return {array} Array of the objects property values
     */
    Common.values = function(obj) {
        var values = [];
        
        if (Object.keys) {
            var keys = Object.keys(obj);
            for (var i = 0; i < keys.length; i++) {
                values.push(obj[keys[i]]);
            }
            return values;
        }
        
        // avoid hasOwnProperty for performance
        for (var key in obj)
            values.push(obj[key]);
        return values;
    };

    /**
     * Gets a value from `base` relative to the `path` string.
     * @method get
     * @param {} obj The base object
     * @param {string} path The path relative to `base`, e.g. 'Foo.Bar.baz'
     * @param {number} [begin] Path slice begin
     * @param {number} [end] Path slice end
     * @return {} The object at the given path
     */
    Common.get = function(obj, path, begin, end) {
        path = path.split('.').slice(begin, end);

        for (var i = 0; i < path.length; i += 1) {
            obj = obj[path[i]];
        }

        return obj;
    };

    /**
     * Sets a value on `base` relative to the given `path` string.
     * @method set
     * @param {} obj The base object
     * @param {string} path The path relative to `base`, e.g. 'Foo.Bar.baz'
     * @param {} val The value to set
     * @param {number} [begin] Path slice begin
     * @param {number} [end] Path slice end
     * @return {} Pass through `val` for chaining
     */
    Common.set = function(obj, path, val, begin, end) {
        var parts = path.split('.').slice(begin, end);
        Common.get(obj, path, 0, -1)[parts[parts.length - 1]] = val;
        return val;
    };

    /**
     * Shuffles the given array in-place.
     * The function uses a seeded random generator.
     * @method shuffle
     * @param {array} array
     * @return {array} array shuffled randomly
     */
    Common.shuffle = function(array) {
        for (var i = array.length - 1; i > 0; i--) {
            var j = Math.floor(Common.random() * (i + 1));
            var temp = array[i];
            array[i] = array[j];
            array[j] = temp;
        }
        return array;
    };

    /**
     * Randomly chooses a value from a list with equal probability.
     * The function uses a seeded random generator.
     * @method choose
     * @param {array} choices
     * @return {object} A random choice object from the array
     */
    Common.choose = function(choices) {
        return choices[Math.floor(Common.random() * choices.length)];
    };

    /**
     * Returns true if the object is a HTMLElement, otherwise false.
     * @method isElement
     * @param {object} obj
     * @return {boolean} True if the object is a HTMLElement, otherwise false
     */
    Common.isElement = function(obj) {
        if (typeof HTMLElement !== 'undefined') {
            return obj instanceof HTMLElement;
        }

        return !!(obj && obj.nodeType && obj.nodeName);
    };

    /**
     * Returns true if the object is an array.
     * @method isArray
     * @param {object} obj
     * @return {boolean} True if the object is an array, otherwise false
     */
    Common.isArray = function(obj) {
        return Object.prototype.toString.call(obj) === '[object Array]';
    };

    /**
     * Returns true if the object is a function.
     * @method isFunction
     * @param {object} obj
     * @return {boolean} True if the object is a function, otherwise false
     */
    Common.isFunction = function(obj) {
        return typeof obj === "function";
    };

    /**
     * Returns true if the object is a plain object.
     * @method isPlainObject
     * @param {object} obj
     * @return {boolean} True if the object is a plain object, otherwise false
     */
    Common.isPlainObject = function(obj) {
        return typeof obj === 'object' && obj.constructor === Object;
    };

    /**
     * Returns true if the object is a string.
     * @method isString
     * @param {object} obj
     * @return {boolean} True if the object is a string, otherwise false
     */
    Common.isString = function(obj) {
        return toString.call(obj) === '[object String]';
    };
    
    /**
     * Returns the given value clamped between a minimum and maximum value.
     * @method clamp
     * @param {number} value
     * @param {number} min
     * @param {number} max
     * @return {number} The value clamped between min and max inclusive
     */
    Common.clamp = function(value, min, max) {
        if (value < min)
            return min;
        if (value > max)
            return max;
        return value;
    };
    
    /**
     * Returns the sign of the given value.
     * @method sign
     * @param {number} value
     * @return {number} -1 if negative, +1 if 0 or positive
     */
    Common.sign = function(value) {
        return value < 0 ? -1 : 1;
    };
    
    /**
     * Returns the current timestamp since the time origin (e.g. from page load).
     * The result is in milliseconds and will use high-resolution timing if available.
     * @method now
     * @return {number} the current timestamp in milliseconds
     */
    Common.now = function() {
        if (typeof window !== 'undefined' && window.performance) {
            if (window.performance.now) {
                return window.performance.now();
            } else if (window.performance.webkitNow) {
                return window.performance.webkitNow();
            }
        }

        if (Date.now) {
            return Date.now();
        }

        return (new Date()) - Common._nowStartTime;
    };
    
    /**
     * Returns a random value between a minimum and a maximum value inclusive.
     * The function uses a seeded random generator.
     * @method random
     * @param {number} min
     * @param {number} max
     * @return {number} A random number between min and max inclusive
     */
    Common.random = function(min, max) {
        min = (typeof min !== "undefined") ? min : 0;
        max = (typeof max !== "undefined") ? max : 1;
        return min + _seededRandom() * (max - min);
    };

    var _seededRandom = function() {
        // https://en.wikipedia.org/wiki/Linear_congruential_generator
        var seed = Common._seed;

        // a whole seed in [0, 233280), which is every seed the generator
        // makes from a whole non-negative start, keeps the step a whole
        // number below 2^32, so its remainder is taken in unsigned 32-bit
        // integers instead of floating point. test/BodyCreate.spec.js checks
        // that every such seed steps to the same value either way
        if (seed >>> 0 === seed && seed < 233280) {
            Common._seed = ((seed * 9301 + 49297) >>> 0) % 233280;
        } else {
            Common._seed = (seed * 9301 + 49297) % 233280;
        }

        return Common._seed / 233280;
    };

    /**
     * Converts a CSS hex colour string into an integer.
     * @method colorToNumber
     * @param {string} colorString
     * @return {number} An integer representing the CSS hex string
     */
    Common.colorToNumber = function(colorString) {
        colorString = colorString.replace('#','');

        if (colorString.length == 3) {
            colorString = colorString.charAt(0) + colorString.charAt(0)
                        + colorString.charAt(1) + colorString.charAt(1)
                        + colorString.charAt(2) + colorString.charAt(2);
        }

        return parseInt(colorString, 16);
    };

    /**
     * The console logging level to use, where each level includes all levels above and excludes the levels below.
     * The default level is 'debug' which shows all console messages.  
     *
     * Possible level values are:
     * - 0 = None
     * - 1 = Debug
     * - 2 = Info
     * - 3 = Warn
     * - 4 = Error
     * @static
     * @property logLevel
     * @type {Number}
     * @default 1
     */
    Common.logLevel = 1;

    /**
     * Shows a `console.log` message only if the current `Common.logLevel` allows it.
     * The message will be prefixed with 'matter-js' to make it easily identifiable.
     * @method log
     * @param ...objs {} The objects to log.
     */
    Common.log = function() {
        if (console && Common.logLevel > 0 && Common.logLevel <= 3) {
            console.log.apply(console, ['matter-js:'].concat(Array.prototype.slice.call(arguments)));
        }
    };

    /**
     * Shows a `console.info` message only if the current `Common.logLevel` allows it.
     * The message will be prefixed with 'matter-js' to make it easily identifiable.
     * @method info
     * @param ...objs {} The objects to log.
     */
    Common.info = function() {
        if (console && Common.logLevel > 0 && Common.logLevel <= 2) {
            console.info.apply(console, ['matter-js:'].concat(Array.prototype.slice.call(arguments)));
        }
    };

    /**
     * Shows a `console.warn` message only if the current `Common.logLevel` allows it.
     * The message will be prefixed with 'matter-js' to make it easily identifiable.
     * @method warn
     * @param ...objs {} The objects to log.
     */
    Common.warn = function() {
        if (console && Common.logLevel > 0 && Common.logLevel <= 3) {
            console.warn.apply(console, ['matter-js:'].concat(Array.prototype.slice.call(arguments)));
        }
    };

    /**
     * Uses `Common.warn` to log the given message one time only.
     * @method warnOnce
     * @param ...objs {} The objects to log.
     */
    Common.warnOnce = function() {
        var message = Array.prototype.slice.call(arguments).join(' ');

        if (!Common._warnedOnce[message]) {
            Common.warn(message);
            Common._warnedOnce[message] = true;
        }
    };

    /**
     * Shows a deprecated console warning when the function on the given object is called.
     * The target function will be replaced with a new function that first shows the warning
     * and then calls the original function.
     * @method deprecated
     * @param {object} obj The object or module
     * @param {string} name The property name of the function on obj
     * @param {string} warning The one-time message to show if the function is called
     */
    Common.deprecated = function(obj, prop, warning) {
        obj[prop] = Common.chain(function() {
            Common.warnOnce('🔅 deprecated 🔅', warning);
        }, obj[prop]);
    };

    /**
     * Returns the next unique sequential ID.
     * @method nextId
     * @return {Number} Unique sequential ID
     */
    Common.nextId = function() {
        return Common._nextId++;
    };

    /**
     * A cross browser compatible indexOf implementation.
     * @method indexOf
     * @param {array} haystack
     * @param {object} needle
     * @return {number} The position of needle in haystack, otherwise -1.
     */
    Common.indexOf = function(haystack, needle) {
        if (haystack.indexOf)
            return haystack.indexOf(needle);

        for (var i = 0; i < haystack.length; i++) {
            if (haystack[i] === needle)
                return i;
        }

        return -1;
    };

    /**
     * A cross browser compatible array map implementation.
     * @method map
     * @param {array} list
     * @param {function} func
     * @return {array} Values from list transformed by func.
     */
    Common.map = function(list, func) {
        if (list.map) {
            return list.map(func);
        }

        var mapped = [];

        for (var i = 0; i < list.length; i += 1) {
            mapped.push(func(list[i]));
        }

        return mapped;
    };

    /**
     * Takes a directed graph and returns the partially ordered set of vertices in topological order.
     * Circular dependencies are allowed.
     * @method topologicalSort
     * @param {object} graph
     * @return {array} Partially ordered set of vertices in topological order.
     */
    Common.topologicalSort = function(graph) {
        // https://github.com/mgechev/javascript-algorithms
        // Copyright (c) Minko Gechev (MIT license)
        // Modifications: tidy formatting and naming
        var result = [],
            visited = [],
            temp = [];

        for (var node in graph) {
            if (!visited[node] && !temp[node]) {
                Common._topologicalSort(node, visited, temp, graph, result);
            }
        }

        return result;
    };

    Common._topologicalSort = function(node, visited, temp, graph, result) {
        var neighbors = graph[node] || [];
        temp[node] = true;

        for (var i = 0; i < neighbors.length; i += 1) {
            var neighbor = neighbors[i];

            if (temp[neighbor]) {
                // skip circular dependencies
                continue;
            }

            if (!visited[neighbor]) {
                Common._topologicalSort(neighbor, visited, temp, graph, result);
            }
        }

        temp[node] = false;
        visited[node] = true;

        result.push(node);
    };

    /**
     * Takes _n_ functions as arguments and returns a new function that calls them in order.
     * The arguments applied when calling the new function will also be applied to every function passed.
     * The value of `this` refers to the last value returned in the chain that was not `undefined`.
     * Therefore if a passed function does not return a value, the previously returned value is maintained.
     * After all passed functions have been called the new function returns the last returned value (if any).
     * If any of the passed functions are a chain, then the chain will be flattened.
     * @method chain
     * @param ...funcs {function} The functions to chain.
     * @return {function} A new function that calls the passed functions in order.
     */
    Common.chain = function() {
        var funcs = [];

        for (var i = 0; i < arguments.length; i += 1) {
            var func = arguments[i];

            if (func._chained) {
                // flatten already chained functions
                funcs.push.apply(funcs, func._chained);
            } else {
                funcs.push(func);
            }
        }

        var chain = function() {
            // https://github.com/GoogleChrome/devtools-docs/issues/53#issuecomment-51941358
            var lastResult,
                // cold arguments copy, densely filled on the next lines and discarded
                // eslint-disable-next-line no-restricted-syntax
                args = new Array(arguments.length);

            for (var i = 0, l = arguments.length; i < l; i++) {
                args[i] = arguments[i];
            }

            for (i = 0; i < funcs.length; i += 1) {
                var result = funcs[i].apply(lastResult, args);

                if (typeof result !== 'undefined') {
                    lastResult = result;
                }
            }

            return lastResult;
        };

        chain._chained = funcs;

        return chain;
    };

    /**
     * Chains a function to excute before the original function on the given `path` relative to `base`.
     * See also docs for `Common.chain`.
     * @method chainPathBefore
     * @param {} base The base object
     * @param {string} path The path relative to `base`
     * @param {function} func The function to chain before the original
     * @return {function} The chained function that replaced the original
     */
    Common.chainPathBefore = function(base, path, func) {
        return Common.set(base, path, Common.chain(
            func,
            Common.get(base, path)
        ));
    };

    /**
     * Chains a function to excute after the original function on the given `path` relative to `base`.
     * See also docs for `Common.chain`.
     * @method chainPathAfter
     * @param {} base The base object
     * @param {string} path The path relative to `base`
     * @param {function} func The function to chain after the original
     * @return {function} The chained function that replaced the original
     */
    Common.chainPathAfter = function(base, path, func) {
        return Common.set(base, path, Common.chain(
            Common.get(base, path),
            func
        ));
    };

    /**
     * Provide the [poly-decomp](https://github.com/schteppe/poly-decomp.js) library module to enable
     * concave vertex decomposition support when using `Bodies.fromVertices` e.g. `Common.setDecomp(require('poly-decomp'))`.
     * @method setDecomp
     * @param {} decomp The [poly-decomp](https://github.com/schteppe/poly-decomp.js) library module.
     */
    Common.setDecomp = function(decomp) {
        Common._decomp = decomp;
    };

    /**
     * Returns the [poly-decomp](https://github.com/schteppe/poly-decomp.js) library module provided through `Common.setDecomp`,
     * otherwise returns the global `decomp` if set.
     * @method getDecomp
     * @return {} The [poly-decomp](https://github.com/schteppe/poly-decomp.js) library module if provided.
     */
    Common.getDecomp = function() {
        // get user provided decomp if set
        var decomp = Common._decomp;

        try {
            // otherwise from window global
            if (!decomp && typeof window !== 'undefined') {
                decomp = window.decomp;
            }
    
            // otherwise from node global
            if (!decomp && typeof global !== 'undefined') {
                decomp = global.decomp;
            }
        } catch (e) {
            // decomp not available
            decomp = null;
        }

        return decomp;
    };
})();
