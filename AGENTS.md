# Working in this fork

A performance fork of `matter-js@0.20.0`. Its one consumer is
[Page Rage](https://page-rage.com), which shatters a web page into thousands of
static tiles with debris moving through them, so the regime this fork optimises
for is **a dense static field with a few hundred movers**, plus **sustained
membership change** while the page is being destroyed.

Upstream is dormant (no master commits since mid-2024), so changes live here
rather than going upstream.

## The release loop

Work happens here; the consumer pins a release TAG. Run it in this order, and do
not skip step 1 or step 4.

```bash
# 1. BUMP THE VERSION FIRST, in `package.json` AND in the two places README.md
#    carries it: the install command, and the fork-tag example under
#    "Differences from upstream". `package.json` version IS the release tag
#    without its leading `v`, e.g. tag v0.20.0-perf18 -> version "0.20.0-perf18".
#    Edit package.json directly; do NOT use `npm version`, whose `preversion`
#    hook runs `test-node -- --save=true` and REWRITES the example references.

# 2. gate correctness
npm run test-unit
npm run audit-shapes
NODE_OPTIONS=--openssl-legacy-provider npm run build-dev
node --expose-gc node_modules/.bin/jest --force-exit --no-cache --runInBand \
  --roots ./test --testPathPattern "test/Examples.spec.js"

# 3. measure (see "Measuring" below)

# 4. REBUILD THE SHIPPED BUNDLE. Consumers install a tarball and run no build
#    step, so a stale build/matter.js ships stale code AND a stale version.
NODE_OPTIONS=--openssl-legacy-provider npm run build

# 5. commit, tag, push to the fork remote (NOT `origin`, which is upstream)
git commit -am "perf: ..."
git tag v0.20.0-perf18
git push fork master v0.20.0-perf18
```

Add a row to the README's "What changed" table in the same commit. It is the
only public record of what a release bought, and a release whose row is missing
reads as a release that did nothing.

### Why the version bump is load-bearing

`Matter.version` reports the fork tag (`0.20.0-perf18`), not `0.20.0`. That
exists so a consumer can assert in CI that it resolved the release it pinned;
Page Rage does this in a unit test and again over its built bundle. Before
`perf16` every tag reported `0.20.0`, so telling `perf7` from `perf15` meant
grepping the bundle for a symbol that happened to be added in the release you
wanted, which is a guess that rots silently.

`test/Version.spec.js` (part of `npm run test-unit`) makes most of this
mechanical: it fails if the version is not a `-perfN` release version, if the
committed `build/matter.js` does not report the current `package.json` version
(the forgot-to-rebuild case), and if either README version is stale (the
forgot-the-README case, which shipped at `perf18`). **The remaining gap is a tag
name that disagrees with `package.json`**, which nothing here can see, because
the tag does not exist yet when the tests run. Read the version back before
tagging:

```bash
node -e "console.log(require('./build/matter.js').version)"   # must equal the tag, minus the leading v
```

## Hard rules

These are load-bearing; each has cost real time when broken.

- **Bit-identical is the default bar.** A change should not alter the
  simulation. The gate is `test/Determinism.spec.js` plus the 46-example
  suite, which prints `·` (no change) / `●` (extrinsics changed) / `◆`
  (intrinsics changed) per example. A change advertised as bit-identical must
  print `·` on all 46.
- **Never regroup arithmetic.** Only hoist EXACT subexpressions. `a*b*c` is not
  `a*(b*c)` in floating point, and reassociation silently breaks a
  bit-identical claim that the examples suite may not catch.
- **Every per-body / per-pair / per-contact scratch field is declared in its
  factory** (`Body.create`, `Pair.create`, ...). A lazily added field splits the
  population's hidden class and degrades every hot property site engine-wide:
  measured 1.3-4.8x per phase. Enforced by `test/Shape.spec.js` and
  `npm run audit-shapes`.
- **No holey arrays reachable from the engine.** A bare `new Array(n)` without
  `.fill` is that class. `npm run audit-shapes` checks it.
- **The grid broadphase is what the consumer runs**, pinned at boot:
  `Engine.create({ detector: Detector.create({ broadphase: 'grid', cellSize }) })`.
  Through `perf18` it was the `gridStatic` mode, set on module globals
  (`Detector._mode`, `Detector._cellSize`), and every older tag still reads
  those. The sweep path must keep working but is not the hot path.
- **A bench configures the broadphase through `bench/lib/broadphase.js`,
  never by hand.** It knows both APIs, so an A/B of this tree against an older
  release still runs BOTH arms on the grid; a bench that set `_mode` on a
  current build would set a field nothing reads and silently time the sweep.
  `ab-churn`, `ab-inline`, `profile-churn` and `profile-game` count each
  arm's grid calls and fail on a mismatch.
- **The consumer greps its built bundle for `_collisionsGrid`** to prove it
  shipped this fork rather than upstream (both builds keep property names).
  Renaming `Detector._collisionsGrid` breaks the consumer's build, loudly and
  on purpose: change its marker in the same release.
- **A resting body a setter moves is promoted, not tagged.** `Body.setPosition`,
  `setAngle`, `setPositionAndAngle`, `scale` and `setVertices` (so also
  `translate`, `rotate`, `setParts` and `Body.set`) call
  `Body._promoteIfIndexed` with the bounds the body had BEFORE the setter
  ran, which turns a static or sleeping body the grid has already indexed into
  a mover when those bounds changed (the bounds are all the index holds of a
  body, so a setter that leaves them as they were promotes nothing), until a
  real `Body.setStatic` / `Sleeping.set` transition ends it
  (`Body._endPromotion`). The RESOLVER moves one kind of resting body too, a body
  frozen while it carries a warmed `positionImpulse`: `Body.setStatic`
  promotes it up front and `Body._driftEnded` ends that when the resolver
  clears the impulse. A new path that moves a resting body without a setter
  needs the same. A NEW
  method that moves or reshapes a body must capture the bounds first and call
  it with them after, or the grid keeps answering for the old pose.
  `test/Detector.spec.js` runs every setter against the sweep.

## Gates

| command | covers |
| --- | --- |
| `npm run test-unit` | Body, Engine, Detector, Pairs, Determinism, Shape, Version, DeadWrites, BoxTag, BoxNarrowphase, RestRow, BodyJournal, Axes, BodyCreate |
| `npm run audit-shapes` | V8 natives: one body map per population, no dictionary-mode objects, no sizeable holey arrays |
| Examples suite (below) | the 46-example similarity gate |
| `node bench/grid-correctness.js` | grid vs sweep pair differential, 7 scenes x 5 cell sizes: one a static moved every step with no tag, one statics added and dynamics frozen next to RESTING movers (a lost changed-cell report), one debris frozen while carrying an impulse plus statics released, moved and frozen again between updates |
| `CHECK=1 node bench/ab-churn.js <baseline> 500` | per-step body-state equivalence under membership change |

**`npm run test-node` cannot run while `.bench/` exists.** `bench-suite`
provisions baseline worktrees under `.bench/`, and the script's
`./test/Examples.spec.js` argument is a jest PATH REGEX, so it also matches the
copy in there and fails on a `build/matter.dev` it never built. That red is the
harness, not the change. Run the real gate directly with the `--roots ./test`
form in the release loop above, or remove the worktree first.

## Measuring

- **Interleave arms, always.** Whole-scene timing swings several percent
  run-to-run on a busy machine. `bench/ab-inline.js` runs two builds in ONE
  process against identical scenes in alternating blocks and asserts
  bit-identical final state as a side effect. Prefer it to `bench/ab-src.sh`,
  which spawns a fresh process per sample and gave opposite verdicts for the
  same change on identical trees.
- **Run the arms BOTH ways.** `ab-churn` has a measured resident-arm bias of
  ~7-10% for some change classes: it called the resident build slower in BOTH
  orientations. If the blame follows residency rather than the code, the
  harness is the finding. Clean interleaved single-build process runs
  adjudicate.
- **Measure the CHURN regime too.** Every other bench holds the body set
  constant, so every cache in this fork hits 100% of the time, which is the
  opposite of a page being destroyed. `bench/profile-churn.js` and
  `bench/ab-churn.js` cover it.
- **Before converting any count into a share of "the step", read what the
  harness actually TIMES.** `bench/profile-churn.js` and `bench/ab-churn.js`
  both call `churn()` BEFORE starting the timer, so the whole membership-change
  path, `Composite.removeBody` included, is 0% of `us/update`. It still shows in
  a profile: `Composite.removeBodyAt`, `Composite.removeBody` and
  `Bodies.rectangle` are ~3.8% of churn samples and none of it is step cost.
  Three of four hunters on 2026-08-14 priced that path as a share of the churn
  step before anyone read the harness.
- **A bench scene must not hold a body the game never builds.** The floor and
  the two walls exceed the grid's oversize predicate as single bodies, so
  each lands on `g.sOver`, which EVERY mover rescans in full EVERY step: 900
  tests per calm step and 1476 per churn step, against ZERO oversized statics in
  the shipped game. Worse than a flat tax, because the cost scales with MOVERS,
  which a population sweep holds fixed, so it dilutes a per-body delta more at
  low STATICS than at high and manufactures a trend. `bench/lib/bounds.js` builds
  the same geometry as tiles and asserts, after a step, that no piece reached
  `sOver`. Use it for any new page-regime scene. `bench/suite.js` is the ONE
  deliberate exception (its scene is what every published README cell was
  measured on) and says so at `buildPage`.
- **To compare two RELEASES**, use `BASELINE_REF`:
  `BASELINE_REF=v0.20.0-perf16 npm run bench-suite`. This is the only
  whole-suite instrument that can see a single release. A fork release as the
  baseline gets a grid arm of its own (four arms, so four processes), and the
  grid column then reads grid against grid; every arm's grid calls are counted
  and a wrong broadphase fails the run. Loaded from `src`, every tree before
  `9c42889` holds `Matter.Body` in dictionary mode (the circular require that
  commit fixed), so prefer `BASELINE_REF=9c42889` to `v0.20.0-perf18` for
  perf18: same engine, fast load. On the page scenes it measured no difference
  (stock `0.20.0` from source against its bundle, same build position); the
  commit records it biasing the in-process A/B benches.
- **Build order is not neutral.** On the page scenes, the arm BUILT first in a
  process read 20-50% slower than the same code built second (three copies of
  stock `0.20.0` in one process, blocks interleaved, 2026-09-27; a `gc()`
  between builds did not remove it). The grid arms barely feel it; the sweep
  arms, which touch every body every step, do. Through perf18 `bench/suite.js`
  always built the upstream arm first, so every published upstream PAGE cell
  carried that penalty and the fork's page percentages were overstated, the
  drop-in ones most. The suite now rotates the build order across its processes,
  one process per arm, and keeps each arm's best. `bench/vs-rapier.js` still
  builds upstream first. Any in-process bench that builds its arms in a fixed
  order carries the same bias: rotate it, or run the arms both ways.
- **A bench that releases page tiles must build them DYNAMIC and then make them
  static.** `Body.setStatic(body, false)` on a body CREATED static leaves `mass`
  at `Infinity`, the solver divides by a zero inverse mass, and every released
  body goes non-finite within a few steps, silently. Assert zero NaN movers
  before believing any churn number.

## Publishing README numbers

The README's fork-vs-upstream table has a self-check in its methodology block:
keeping the fastest reading per cell should bring every upstream number within
`7%` of the previous release's. That agreement is what proves the table measured
the engine rather than a busy laptop. At `perf19` the upstream PAGE cells fell
3-23% at once, which is the build-order fix above and not the machine: the
general cells held within 2%, and each run's rotation-0 process (the old build
order) read five of the seven old page cells back within 7%. Check against the
`perf19` cells from now on.

**A release whose win is smaller than that table's session noise gets measured
build-to-build, not published into those cells.** This happened at `perf15`: the
machine could not reproduce four upstream cells within `7%` however many samples
were taken (`page-8k` read `+20%` over ten) while the fork columns held a `1.4%`
spread on the same cell. Republishing would have moved the public percentages in
both directions for environmental reasons, making the drop-in headline worse and
the grid headline better, neither because of any code change. Allocation
IS safe to republish; it reproduces within `1%`.

## Gotchas

- **`origin` is UPSTREAM** (`liabru/matter-js`). Push to `fork`.
- The min build fails on Node 22+ without
  `NODE_OPTIONS=--openssl-legacy-provider` (webpack 4 / terser vs OpenSSL 3).
  Only affects `matter.min.js`; the consumer loads the non-min `matter.js`.
- `ncu` and Dependabot misread the `-perfN` suffix as a prerelease.
- The consumer can develop against this repo's SOURCE with `MATTER_LOCAL=1`, in
  which case `Matter.version` reports `*` (the DefinePlugin never ran). That is
  deliberate: it makes "am I on the local clone" detectable, and the consumer's
  CI asserts it is not.

## Decision record

The full per-era history (what landed, what was measured, and what was evaluated
and REJECTED with numbers) lives in the consumer's repo, because that is where
the profiling harness and the product context are:

- `docs/matter-js.md` - every era `perf2` through `perf16`, and the rejected list
  per era. **Read the rejected lists before proposing an optimisation**; this
  fork is sixteen eras deep and most obvious ideas have been tried and measured.
- `docs/performance.md` - the numbered investigation record.
