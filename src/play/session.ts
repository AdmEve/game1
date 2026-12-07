/**
 * One level being played: owns the rules state and the 3D objects, turns taps into rule events and
 * rule events into animation, in the right order (a car must reach its bay before anyone boards).
 */
import * as THREE from 'three';
import * as sfx from '../audio';
import { disposeTree } from '../render/dispose';
import { haptic } from '../haptics';
import { KIND, DELTA, addBay, cellsOf, cloneState, lane, route, startState as newState, tap as ruleTap, whistle as ruleWhistle, type Event, type Level, type State } from '../game/rules';
import { CELL, makeArrow, makeVehicle, type VehicleObj } from '../render/fleet';
import { TUNNEL_COLORS, tunnelMouth, blowOff, brokenBadge, carCover, colorSymbol, fruitCart, hazard, plateBadge, poseOfficer, seatsBadge, setBrokenBadge, setPlateBadge, setWeddingBadge, trafficOfficer, vipMarker, weddingBadge, weddingDecor } from '../render/mechanics';
import { drive, ease, keepRight, occupy, roundedPath, settleBody, tween, wait } from '../render/anim';
import { raycastModel, slot } from '../render/instancer';
import { granny, person, type Person } from '../render/people';
import { Weather, wetten, type WeatherKind } from '../render/weather';
import { BAY_D, BAY_W, LOT_Y, ROAD, buildWorld, buildWorldSteps, obstacleProp, type Layout, type WorldOpts } from '../render/world';
import { bayWarning, confetti, coinBurst, lanePreview, puff, tapRing } from '../render/fx';
import { hintFor, type HintVerdict } from '../game/solver';

const VISIBLE_QUEUE = 16;

/** Shared pigeon geometry and materials (kept across levels). */
let pigeonKit: { grey: THREE.Material; neck: THREE.Material; bodyG: THREE.BufferGeometry; headG: THREE.BufferGeometry } | null = null;
function pigeonParts() {
  if (pigeonKit) return pigeonKit;
  const grey = new THREE.MeshStandardMaterial({ color: 0x8b93a1, roughness: 0.8 }), neck = new THREE.MeshStandardMaterial({ color: 0x4b6b74, roughness: 0.5, metalness: 0.3 });
  const bodyG = new THREE.SphereGeometry(0.07, 10, 8), headG = new THREE.SphereGeometry(0.04, 8, 6);
  for (const x of [grey, neck, bodyG, headG]) x.userData.keep = true;
  return (pigeonKit = { grey, neck, bodyG, headG });
}

/** Shared crane geometry and materials (kept across levels so first crane use never stalls). */
let craneKit: { cableG: THREE.BufferGeometry; cableM: THREE.Material; hookG: THREE.BufferGeometry; hookM: THREE.Material } | null = null;
function craneParts() {
  if (craneKit) return craneKit;
  const cableG = new THREE.CylinderGeometry(0.025, 0.025, 1, 6);
  const cableM = new THREE.MeshStandardMaterial({ color: 0x222831, metalness: 0.6 });
  const hookG = new THREE.TorusGeometry(0.12, 0.035, 8, 16, Math.PI * 1.4);
  const hookM = new THREE.MeshStandardMaterial({ color: 0xf59e0b, metalness: 0.6, roughness: 0.3 });
  for (const x of [cableG, cableM, hookG, hookM]) x.userData.keep = true;
  return (craneKit = { cableG, cableM, hookG, hookM });
}
const IDLE_V = new THREE.Vector3();

/** The hint worker (created on first use); falls back to a small search on the main thread if workers are unavailable. */
let hintWorker: Worker | null | undefined;
const PICK_INV = new THREE.Matrix4(), PICK_RAY = new THREE.Ray(), PICK_P = new THREE.Vector3(), PICK_BOX = new THREE.Box3();
const PICK_PAD = new THREE.Vector3(0.1, 0.1, 0.1), PICK_CAND: [number, number][] = [], PICK_HITS: THREE.Intersection[] = [];
let hintSeq = 0;
type HintDone = (move: number, verdict: HintVerdict) => void;
const hintWaiting = new Map<number, { done: HintDone; level: Level; s: State }>();
/** Losing-move searches waiting for the worker (C12). */
const reviewWaiting = new Map<number, (tap: number | null) => void>();
/** The small main-thread search used when workers are unavailable. */
const hintHere = (level: Level, s: State) => hintFor(level, s, 4000, MAX_BAYS);
/** The worker, created on first use (null where workers can't run). */
function searchWorker(): Worker | null {
  if (hintWorker === undefined) {
    try {
      hintWorker = new Worker(new URL('../workers/hint.worker.ts', import.meta.url), { type: 'module' });
      hintWorker.onmessage = (e: MessageEvent<{ id: number; move: number; verdict: HintVerdict; review?: number | null }>) => {
        const r = reviewWaiting.get(e.data.id);
        if (r) { reviewWaiting.delete(e.data.id); r(e.data.review ?? null); return; }
        hintWaiting.get(e.data.id)?.done(e.data.move, e.data.verdict); hintWaiting.delete(e.data.id);
      };
      // A worker can also fail after it was created (older WebViews without module workers): answer whatever was
      // waiting here, and search on the main thread from now on, or the hint for that position would never come.
      hintWorker.onerror = () => {
        hintWorker = null;
        for (const r of reviewWaiting.values()) r(null);
        reviewWaiting.clear();
        const waiting = [...hintWaiting.values()]; hintWaiting.clear();
        for (const w of waiting) { const h = hintHere(w.level, w.s); w.done(h.move, h.verdict); }
      };
    } catch { hintWorker = null; }
  }
  return hintWorker;
}
function askHint(level: Level, s: State, done: HintDone) {
  searchWorker();
  if (!hintWorker) { const h = hintHere(level, s); done(h.move, h.verdict); return; }
  const id = ++hintSeq;
  hintWaiting.set(id, { done, level, s });
  const { level: _l, ...plain } = s;
  hintWorker.postMessage({ id, level, state: { ...plain, level: null }, limit: 60_000, maxBays: MAX_BAYS });
}
export const MAX_BAYS = 6;

/**
 * The last world built. Levels of one chapter share their scenery, so going on to the next level (or trying
 * again) reuses it instead of rebuilding hundreds of meshes.
 */
type World = ReturnType<typeof buildWorld>;
/**
 * Built worlds by key, oldest first. Two are kept: the one on screen and one prepared ahead (the next level's,
 * built while the win card shows), so going on usually finds its world ready.
 */
const worlds = new Map<string, World>();
const worldKey = (w: number, h: number, seed: number, o: WorldOpts) => [w, h, seed, o.night, o.light, o.snow, o.landmark, o.autumn, o.boulevard, o.yalda, o.nowruz, o.stop].join('|');
function worldFor(w: number, h: number, seed: number, o: WorldOpts) {
  const it = worldSteps(w, h, seed, o);
  for (;;) { const r = it.next(); if (r.done) return r.value; }
}
/** Builds in progress, so a prepare and a level start asking for the same world share one build. */
const building = new Map<string, Generator<void, World>>();
/** The level's world, built in steps (a loading screen yields between them) unless it is already built. */
export function* worldSteps(w: number, h: number, seed: number, o: WorldOpts): Generator<void, World> {
  const key = worldKey(w, h, seed, o);
  const hit = worlds.get(key);
  if (hit) { worlds.delete(key); worlds.set(key, hit); return hit; }
  let it = building.get(key);
  if (!it) { it = buildWorldSteps(w, h, MAX_BAYS, seed, o); building.set(key, it); }
  for (;;) {
    const r = it.next();
    if (r.done) {
      building.delete(key);
      // Another caller may have finished this same build a moment ago.
      const world = worlds.get(key) ?? r.value;
      worlds.set(key, world);
      // Keep at most two; never free one that is on screen (its group still has a parent).
      for (const [k, wd] of worlds) { if (worlds.size <= 2) break; if (k !== key && !wd.group.parent) { disposeTree(wd.group); worlds.delete(k); } }
      return world;
    }
    yield;
  }
}
/** Test hook: the cached worlds, oldest first, and what holds each one. */
export const worldCacheInfo = () => [...worlds].map(([k, wd]) => ({ key: k, parent: wd.group.parent ? (wd.group.parent.type + (wd.group.parent.parent ? '+' : '')) : null }));
/** Whether a level with these settings needs a new world (a chapter change), i.e. a longer load. */
export const worldCached = (w: number, h: number, seed: number, o: WorldOpts) => worlds.has(worldKey(w, h, seed, o));
/** The textures of a built world (to upload ahead of its first frame). */
export function worldTextures(w: number, h: number, seed: number, o: WorldOpts): THREE.Texture[] {
  const wd = worlds.get(worldKey(w, h, seed, o));
  const out = new Set<THREE.Texture>();
  wd?.group.traverse((m) => {
    const mat = (m as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
    if (!mat) return;
    for (const k of ['map', 'emissiveMap', 'normalMap', 'roughnessMap', 'alphaMap'] as const) if (mat[k]) out.add(mat[k]!);
  });
  return [...out];
}

export interface SessionHooks {
  queueLeft(n: number, total: number): void;
  toast(text: string): void;
  won(): void;
  lost(reason?: 'time' | 'moves'): void;
  /** The win beat begins (the lot is clear; the card follows in a moment). */
  cheer?(): void;
  /** Hard-mode counters: seconds left and taps left (null when the level has no such limit). */
  limits(time: number | null, moves: number | null): void;
  /** Whether input should currently be accepted (no modal open). */
  canPlay(): boolean;
  /** Floating text at a world point. */
  float(text: string, at: THREE.Vector3, kind: 'coin' | 'combo' | 'bad'): void;
  shake(amp: number): void;
  /** «طرح زوج و فرد» sign: allowed parity and exits until it switches (null when the level has no plate rule). */
  parity(p: 0 | 1 | null, left: number): void;
  /** «پلیس راهور» sign (null when there is no officer). */
  officer(axis: 'v' | 'h' | null): void;
  /** Speed-camera flash for a wrong plate. */
  flash(): void;
}

const COMBO = ['', '', 'دوتایی!', 'سه‌تایی!', 'چهارتایی!', 'محشره!', 'افسانه‌ای!'];

interface Seat { sprite: THREE.Sprite; ctx: CanvasRenderingContext2D; tex: THREE.CanvasTexture; }

/** Most coins one level's combos can add. */
const COMBO_CAP = 120;

/** A car's turn at a bay. */
interface BayTurn { started: Promise<void>; freed: Promise<void>; isFreed: () => boolean }

export class Session {
  readonly s: State;
  readonly group = new THREE.Group();
  readonly L: Layout;
  private cars: VehicleObj[] = [];
  private cones: THREE.Object3D[] = [];
  private carts: THREE.Object3D[] = [];
  private queue: Person[] = []; // visible people, front first
  private vq = 0; // index (in s.queue) of the person at the front of the visible queue
  private chain: Promise<void> = Promise.resolve();
  /** Per bay, resolves when its latest claimant has backed out again; cars take turns through it. */
  private bayGate: BayTurn[] = [];
  /** Lets the next car into the bay once this vehicle (by index) has backed out. */
  private bayRelease = new Map<number, { started: () => void; freed: () => void }>();
  private seats = new Map<number, Seat>();
  private lockGate: THREE.Group;
  private pending = 0;
  /** Exits whose animations are still playing out. */
  get backlog() { return this.pending; }
  private ended = false;
  private lastDepart = -10;
  private combo = 0;
  /** Coins earned during the level (combos), paid out with the win reward. */
  bonus = 0;
  /** Longest chain of quick departures this level. */
  bestCombo = 0;
  private covers = new Map<number, THREE.Object3D>();
  private broken = new Map<number, { badge: THREE.Sprite; hazard: THREE.Object3D; nextPuff: number }>();
  /** «ماشین عروس» countdown badges, until the car leaves the lot. */
  private weddings = new Map<number, THREE.Sprite>();
  private plates = new Map<number, THREE.Sprite>();

  private colorblind: boolean;
  private symbols = new Map<number, THREE.Sprite>();

  /**
   * The level's callbacks into the game, silenced once the level is torn down: a win or loss decided just before
   * the player left (the finale runs for a few seconds) must not land on the next level (scripts/staleresult.cjs).
   */
  readonly hooks: SessionHooks;
  private detached = false;
  /** Called when the level is left: nothing still in flight may report back after this. */
  detach(): void { this.detached = true; }

  constructor(readonly level: Level, hooks: SessionHooks, seed = 1, worldOpts: WorldOpts = {}) {
    const live = {} as Record<string, (...a: unknown[]) => unknown>;
    for (const [k, f] of Object.entries(hooks)) live[k] = (...a: unknown[]) => (this.detached ? undefined : (f as (...a: unknown[]) => unknown)(...a));
    this.hooks = live as unknown as SessionHooks;
    this.s = newState(level);
    this.colorblind = !!worldOpts.colorblind;
    performance.mark('w0');
    const world = worldFor(level.w, level.h, worldOpts.worldSeed ?? seed, worldOpts);
    this.worldGroup = world.group;
    performance.measure('world', 'w0');
    performance.mark('v0');
    this.L = world.L;
    this.landmark = world.landmark;
    this.chapterPlace = worldOpts.landmark ?? 'both';
    this.landmarkView = world.view;
    this.group.add(world.group);
    for (let k = 0; k < MAX_BAYS; k++) this.bayGate.push({ started: Promise.resolve(), freed: Promise.resolve(), isFreed: () => true });
    level.vehicles.forEach((v, idx) => {
      // Restored classics from the garage take the place of some ordinary sedans.
      const owned = worldOpts.skins ?? [];
      const sedan = v.kind === 'pride' || v.kind === 'peykan' || v.kind === 'p405';
      // Each classic stands in for its own kind of vehicle.
      const skins = sedan ? owned.filter((k) => k !== 'vanet' && k !== 'benz') : v.kind === 'zamyad' ? owned.filter((k) => k === 'vanet') : v.kind === 'bus' ? owned.filter((k) => k === 'benz') : [];
      const roll = (idx * 2654435761 + seed * 40503) >>> 0;
      let skin = skins.length && roll % (sedan ? 4 : 2) === 0 ? skins[(roll >>> 4) % skins.length] : undefined;
      if (!skin && v.kind === 'p405' && true) skin = 'pars'; // every 405 is a Peugeot Pars
      const o = makeVehicle(v.kind, v.color, skin, { headlights: !!(worldOpts.night || worldOpts.light === 'dusk') });
      const cells = cellsOf(v);
      const a = this.L.cell(...cells[0]), b = this.L.cell(...cells[cells.length - 1]);
      o.root.position.set((a.x + b.x) / 2, LOT_Y, (a.z + b.z) / 2);
      o.root.rotation.y = { up: 0, down: Math.PI, left: Math.PI / 2, right: -Math.PI / 2 }[v.dir];
      this.group.add(o.root);
      this.cars.push(o);
      const i = this.cars.length - 1;
      if (v.covered) {
        const roof = v.kind === 'zamyad' ? 1.25 : v.kind === 'bus' ? 1.42 : 0.82;
        const cover = carCover(o.length, roof);
        const arrow = makeArrow(); arrow.position.y = cover.userData.top + 0.02; cover.add(arrow);
        o.root.add(cover); this.covers.set(i, cover);
      }
      if (v.wait) {
        const badge = brokenBadge(v.wait); badge.scale.set(0.86, 0.5, 1); badge.position.set(0, 1.5, 0); o.root.add(badge);
        const hz = hazard(); hz.position.set(0, LOT_Y + 0.17, o.length / 2 + 0.28); hz.rotation.x = -0.25;
        o.root.add(hz);
        this.broken.set(i, { badge, hazard: hz, nextPuff: 0 });
      }
      if (v.wedding) {
        // Fit the flowers to this model's real hood: measure the body in its own frame.
        const bb = o.box;
        // The body's model space faces +x; the decor is built facing −z.
        const decor = weddingDecor(-bb.max.x, bb.max.y * 0.6, bb.max.y * 0.93); decor.rotation.y = -Math.PI / 2;
        o.body.add(decor);
        const wb = weddingBadge(v.wedding); wb.scale.set(1.0, 0.58, 1); wb.position.set(0, 1.5, 0); o.root.add(wb);
        this.weddings.set(i, wb);
      }
      if (this.colorblind && v.kind !== 'bike' && !v.covered) this.addSymbol(i);
      if (level.oddEven && v.plate !== undefined) {
        const pb = plateBadge(v.plate); pb.scale.set(0.74, 0.43, 1); pb.position.set(0, 1.25, o.length * 0.32); o.root.add(pb); this.plates.set(i, pb);
      }
    });
    (level.obstacles ?? []).forEach((c, k) => {
      if (c.kind !== 'tunnel') return;
      // Both mouths of a pair share a color and a letter.
      const pairNo = (level.obstacles ?? []).slice(0, Math.min(k, c.pair!)).filter((o) => o.kind === 'tunnel').length / 2;
      const m = tunnelMouth(TUNNEL_COLORS[pairNo % TUNNEL_COLORS.length], `تونل ${'آبپت'[pairNo] ?? ''}`.trim());
      m.position.copy(this.L.cell(c.col, c.row)).setY(LOT_Y - 0.1);
      this.group.add(m);
    });
    for (const c of level.obstacles ?? []) {
      if (c.kind === 'tunnel') continue;
      if (c.kind === 'cart') {
        const m = fruitCart(); m.position.copy(this.L.cell(c.col, c.row)).setY(LOT_Y);
        m.rotation.y = c.dir === 'up' || c.dir === 'down' ? Math.PI / 2 : 0;
        this.group.add(m); this.carts.push(m);
        continue;
      }
      const m = obstacleProp(this.chapterPlace, c.col * 7 + c.row); m.position.copy(this.L.cell(c.col, c.row)).setY(LOT_Y); m.rotation.y += c.col * 1.3; this.group.add(m); this.cones.push(m);
    }
    performance.measure('vehicles', 'v0');
    performance.mark('q0');
    for (let k = 0; k < Math.min(VISIBLE_QUEUE, this.s.queue.length); k++) this.spawn(k, false);
    performance.measure('queue', 'q0');
    performance.mark('r0');
    this.lockGate = this.gate(this.s.bays.length);
    hooks.queueLeft(this.s.queue.length, this.s.queue.length);
    this.timeLeft = level.time ?? 0;
    hooks.limits(level.time ?? null, level.moves ?? null);
    this.refreshPlates();
    performance.measure('misc', 'r0');
    performance.mark('d0');
    this.dressStreets(seed);
    performance.measure('streets', 'd0');
    if (level.officer) {
      // He stands on the ring road at the lot's top-left corner, facing the lot.
      this.officer = trafficOfficer();
      this.officer.position.set(this.L.lotX0 - 0.55, 0, -0.55);
      this.officer.rotation.y = -Math.PI / 4;
      this.officer.scale.setScalar(1.7);
      this.group.add(this.officer);
      poseOfficer(this.officer, this.s.axis);
    }
    hooks.officer(level.officer ? this.s.axis : null);
    if (worldOpts.weather) this.makeWeather(worldOpts.weather);
  }

  // ───── Weather ─────
  weather: Weather | null = null;
  /** The scenery (kept between levels of a chapter). */
  readonly worldGroup: THREE.Object3D;
  private lastT = 0;
  private makeWeather(kind: WeatherKind) {
    this.weather = new Weather(kind, this.L.lotW, this.L.lotH);
    if (kind === 'rain' || kind === 'storm') wetten(this.group);
    this.group.add(this.weather.object);
  }
  private officer: THREE.Group | null = null;

  // ───── Street life: cars parked on the kerbs, pigeons on the pavement ─────
  /** Passengers-to-be strolling along the park path behind the sidewalk. */
  private chapterPlace = '';
  private walkers: { p: Person; x: number; dir: number; speed: number; phase: number }[] = [];
  private pigeons: { o: THREE.Group; head: THREE.Object3D; home: THREE.Vector3; away: boolean }[] = [];
  private dressStreets(seed: number) {
    let r = seed * 48271 % 2147483647;
    const rnd = () => ((r = (r * 48271) % 2147483647) / 2147483647);
    const kinds = ['pride', 'peykan', 'p405', 'pride'] as const, cols = ['white', 'silver', 'black', 'white', 'silver'] as const;
    for (const side of [-1, 1]) {
      const x = side * (this.L.lotW / 2 + 0.22 + 1.8 + 0.75);
      for (let z = 0.6; z < this.L.lotH - 1; z += 2.9 + rnd() * 1.4) {
        if (rnd() < 0.3) continue;
        const o = makeVehicle(kinds[Math.floor(rnd() * kinds.length)], cols[Math.floor(rnd() * cols.length)], undefined, { arrow: false });
        o.root.position.set(x, 0, z + 1);
        o.root.rotation.y = rnd() < 0.5 ? 0 : Math.PI;
        this.group.add(o.root);
      }
    }
    // The park behind the sidewalk (every chapter with one) has people strolling along its path.
    if (this.chapterPlace !== 'bazaar' && this.chapterPlace !== 'darband' && this.chapterPlace !== 'tabiat') {
      const colors = ['red', 'yellow', 'blue', 'green', 'purple', 'orange'] as const;
      for (let k = 0; k < 5; k++) {
        const p = person(colors[Math.floor(rnd() * colors.length)], 7 + k * 3);
        p.root.scale.setScalar(1.0);
        const x = -11 + rnd() * 22, dir = rnd() < 0.5 ? 1 : -1;
        p.root.position.set(x, 0.04, this.L.walkZ - 5.2 + (rnd() - 0.5) * 0.7);
        this.group.add(p.root);
        this.walkers.push({ p, x, dir, speed: 0.45 + rnd() * 0.5, phase: rnd() * 6 });
      }
    }
    // Pigeons are drawn instanced (two draw calls for the whole flock).
    const { grey, neck, bodyG, headG } = pigeonParts();
    for (let k = 0; k < 6; k++) {
      const o = new THREE.Group();
      const b = slot(bodyG, grey); b.scale.set(1.4, 1, 1); b.position.y = 0.07; o.add(b);
      const hd = slot(headG, neck); hd.position.set(0.09, 0.13, 0); hd.name = 'head'; o.add(hd);
      const home = new THREE.Vector3(this.L.bayX[this.L.bayX.length - 1] - 0.4 + rnd() * 2.2, 0.18, this.L.walkZ + 0.75 + rnd() * 0.3);
      o.position.copy(home); o.rotation.y = rnd() * 6.28;
      this.group.add(o);
      this.pigeons.push({ o, head: hd, home, away: false });
    }
  }
  private scarePigeons() {
    for (const p of this.pigeons) {
      if (p.away) continue;
      p.away = true;
      const from = p.o.position.clone(), dir = new THREE.Vector3(Math.random() - 0.5, 0, -1).normalize();
      void tween(1.2, (k) => { p.o.position.copy(from).addScaledVector(dir, k * 6).setY(from.y + k * 4); p.o.rotation.z = Math.sin(k * 40) * 0.3; }, ease.in)
        .then(() => tween(0.01, () => {}))
        .then(() => setTimeout(() => {
          const back = p.o.position.clone();
          void tween(1.4, (k) => { p.o.position.lerpVectors(back, p.home, k); p.o.position.y = p.home.y + (1 - k) * 2 + Math.sin(k * Math.PI) * 0.5; p.o.rotation.z = Math.sin(k * 30) * 0.2 * (1 - k); }, ease.out).then(() => { p.away = false; });
        }, 4000));
    }
  }

  private addSymbol(i: number) {
    const o = this.cars[i];
    const sym = colorSymbol(this.level.vehicles[i].color);
    sym.position.set(0, 1.05, -o.length * 0.3);
    o.root.add(sym); this.symbols.set(i, sym);
  }

  private refreshPlates() {
    const p = this.level.oddEven ? this.s.parity : null;
    this.hooks.parity(p, this.level.oddEven ? this.level.oddEven - this.s.sinceSwitch : 0);
    for (const [i, s] of this.plates) setPlateBadge(s, this.level.vehicles[i].plate!, this.level.vehicles[i].plate! % 2 === p);
  }

  /** Wedding cars count down with every exit; the one that just left takes its badge along. */
  private refreshWeddings(ev: Event[]) {
    for (const [i, b] of [...this.weddings]) {
      const o = this.cars[i];
      if (!this.s.inLot[i]) { this.weddings.delete(i); void tween(0.3, (k) => b.scale.setScalar(Math.max(0.001, (1 - k) * 0.6)), ease.in).then(() => this.retire(b)); continue; }
      const late = ev.some((e) => e.t === 'late' && e.v === i);
      const left = late ? 0 : (this.level.vehicles[i].wedding ?? 0) - this.s.exits;
      setWeddingBadge(b, left);
      void tween(0.3, (k) => b.scale.set(1.0 * (1 + Math.sin(k * Math.PI) * 0.3), 0.58 * (1 + Math.sin(k * Math.PI) * 0.3), 1), ease.out);
      if (late) {
        this.weddings.delete(i);
        this.lastLate = i;
        void tween(0.6, (k) => b.scale.setScalar(Math.max(0.001, (1 - k) * 0.6)), ease.in).then(() => this.retire(b));
        this.hooks.float('عروس دیر رسید!', o.root.position.clone().add(new THREE.Vector3(0, 1.4, 0)), 'bad');
        void this.wiggle(o);
      } else if (left === 1) this.hooks.float('عجله کن! عروس منتظره', o.root.position.clone().add(new THREE.Vector3(0, 1.4, 0)), 'bad');
    }
  }

  /** Broken cars count down as others leave; at zero they cough back to life. */
  private refreshBroken() {
    for (const [i, b] of [...this.broken]) {
      const left = (this.level.vehicles[i].wait ?? 0) - this.s.exits;
      if (left > 0) { setBrokenBadge(b.badge, left); void tween(0.3, (k) => b.badge.scale.set(0.86 * (1 + Math.sin(k * Math.PI) * 0.3), 0.5 * (1 + Math.sin(k * Math.PI) * 0.3), 1), ease.out); continue; }
      this.broken.delete(i);
      const o = this.cars[i];
      sfx.engine(0.1, false); sfx.horn('old', 1, 0.5);
      this.hooks.float('درست شد!', o.root.position.clone().add(new THREE.Vector3(0, 1.3, 0)), 'combo');
      void this.wiggle(o);
      void tween(0.3, (k) => b.badge.scale.setScalar(Math.max(0.001, (1 - k) * 0.6)), ease.in).then(() => this.retire(b.badge));
      void tween(0.4, (k) => { b.hazard.scale.setScalar(Math.max(0.001, 1 - k)); }, ease.in).then(() => this.retire(b.hazard));
    }
  }

  // ───── Queue of people ─────
  private slot(k: number) {
    return new THREE.Vector3(this.L.queueX0 - k * 0.56, 0.18, this.L.walkZ + 0.3 + (k % 2 ? 0.07 : -0.05));
  }
  /** Passenger `idx` of the queue, with the markers they need («دربست», two seats, colour symbol). */
  private passenger(idx: number) {
    const gran = this.s.granny[idx];
    const p = gran ? granny(this.s.queue[idx], idx) : person(this.s.queue[idx], idx);
    if (this.s.vip[idx]) { const m = vipMarker(); m.scale.setScalar(1 / 1.12); p.root.add(m); }
    if (gran) { const m = seatsBadge(2); m.position.y = 1.32; m.scale.multiplyScalar(1 / 1.12); p.root.add(m); }
    if (this.colorblind) { const sym = colorSymbol(this.s.queue[idx], 0.3); sym.position.y = this.s.vip[idx] || gran ? 1.75 : 1.32; p.root.add(sym); }
    p.userData = { vip: this.s.vip[idx], gran };
    return p;
  }

  private spawn(k: number, animate: boolean) {
    const idx = this.vq + k;
    if (idx >= this.s.queue.length) return;
    const p = this.passenger(idx);
    p.root.position.copy(this.slot(k));
    p.root.rotation.y = Math.PI / 2 + (((idx * 37) % 10) - 5) * 0.04;
    this.group.add(p.root);
    this.queue[k] = p;
    if (animate) { p.root.scale.setScalar(0.01); void tween(0.3, (e) => p.root.scale.setScalar(1.12 * e), ease.back); }
  }

  // ───── Locked sixth bay: a barrier you can lift with the parking booster ─────
  private gate(k: number) {
    const g = new THREE.Group();
    const x = this.L.bayX[k], z = this.L.bayZ + BAY_D / 2 - 0.15;
    const post = new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.5, roughness: 0.4 });
    for (const dx of [-BAY_W / 2 + 0.1, BAY_W / 2 - 0.1]) { const p = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.7, 10), post); p.position.set(x + dx, 0.35, z); p.castShadow = true; g.add(p); }
    const barTex = (() => { const c = document.createElement('canvas'); c.width = 128; c.height = 16; const x2 = c.getContext('2d')!; for (let i = 0; i < 8; i++) { x2.fillStyle = i % 2 ? '#ffffff' : '#e11d2a'; x2.fillRect(i * 16, 0, 16, 16); } const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t; })();
    const pivot = new THREE.Group(); pivot.position.set(x - BAY_W / 2 + 0.1, 0.62, z);
    const bar = new THREE.Mesh(new THREE.BoxGeometry(BAY_W - 0.1, 0.08, 0.08), new THREE.MeshStandardMaterial({ map: barTex, roughness: 0.5 }));
    bar.position.x = (BAY_W - 0.1) / 2; bar.castShadow = true; pivot.add(bar);
    g.add(pivot);
    // Padlock.
    const lock = new THREE.Group();
    const bodyM = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.22, 0.1), new THREE.MeshStandardMaterial({ color: 0xf5b400, metalness: 0.6, roughness: 0.3 }));
    const shackle = new THREE.Mesh(new THREE.TorusGeometry(0.08, 0.022, 8, 16, Math.PI), new THREE.MeshStandardMaterial({ color: 0xcbd5e1, metalness: 0.9, roughness: 0.2 }));
    shackle.position.y = 0.11; lock.add(bodyM, shackle); lock.position.set(BAY_W / 2 - 0.05, -0.2, 0.06); pivot.add(lock);
    g.userData.pivot = pivot; g.userData.lock = lock;
    this.group.add(g);
    return g;
  }
  private openGate() {
    const pivot = this.lockGate.userData.pivot as THREE.Group, lock = this.lockGate.userData.lock as THREE.Object3D;
    void tween(0.25, (k) => lock.scale.setScalar(1 - k), ease.in).then(() => { lock.visible = false; });
    void tween(0.7, (k) => { pivot.rotation.z = k * 1.45; }, ease.back);
  }

  // ───── Seat counters over cars in bays ─────
  private seat(bay: number, v: number) {
    const c = document.createElement('canvas'); c.width = 256; c.height = 64;
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
    sprite.renderOrder = 10;
    const cap = KIND[this.level.vehicles[v].kind].cap;
    sprite.scale.set(0.3 * cap * 0.42 + 0.3, 0.3, 1);
    sprite.position.set(this.L.bayX[bay], 1.75, this.L.bayZ + 0.2);
    this.group.add(sprite);
    const seat = { sprite, ctx: c.getContext('2d')!, tex };
    this.seats.set(bay, seat);
    this.drawSeat(bay, 0, cap, this.level.vehicles[v].color);
    sprite.scale.multiplyScalar(0.01);
    const target = sprite.scale.clone().multiplyScalar(100);
    void tween(0.3, (k) => sprite.scale.copy(target).multiplyScalar(Math.max(0.01, k)), ease.back);
  }
  private drawSeat(bay: number, boarded: number, cap: number, color: string) {
    const st = this.seats.get(bay); if (!st) return;
    const g = st.ctx, W = 256, H = 64, n = cap, d = Math.min(26, (W - 24) / n - 4), w = n * (d + 4) + 14;
    g.clearRect(0, 0, W, H);
    g.fillStyle = 'rgba(15,23,42,.72)'; g.beginPath(); g.roundRect((W - w) / 2, (H - d - 14) / 2, w, d + 14, (d + 14) / 2); g.fill();
    const COL: Record<string, string> = { red: '#ff4d4f', yellow: '#ffc31a', blue: '#4b8bff', green: '#2fc26b', purple: '#a66bff', orange: '#ff8a3d', white: '#f1f5f9', pink: '#ff6fa8' };
    for (let i = 0; i < n; i++) {
      const x = (W - w) / 2 + 7 + i * (d + 4) + d / 2, y = H / 2;
      g.beginPath(); g.arc(x, y, d / 2, 0, Math.PI * 2);
      g.fillStyle = i < boarded ? COL[color] : 'rgba(255,255,255,.22)'; g.fill();
      if (i < boarded) { g.strokeStyle = 'rgba(255,255,255,.9)'; g.lineWidth = 2; g.stroke(); }
    }
    st.tex.needsUpdate = true;
  }
  private dropSeat(bay: number) {
    const st = this.seats.get(bay); if (!st) return;
    this.seats.delete(bay);
    const s0 = st.sprite.scale.clone();
    void tween(0.2, (k) => st.sprite.scale.copy(s0).multiplyScalar(1 - k + 0.001), ease.in).then(() => { this.group.remove(st.sprite); st.tex.dispose(); });
  }

  // ───── Input ─────
  /** Which vehicle (if any) is under a ground point. */
  /**
   * Where a newly introduced mechanic first shows on the board (for pointing at it after its intro card), or
   * null when it lives in the HUD or is not in sight.
   */
  mechanicSpot(kind: string): THREE.Vector3 | null {
    const v = this.level.vehicles;
    const car = (f: (x: (typeof v)[number]) => boolean) => { const i = v.findIndex((x, j) => this.s.inLot[j] && f(x)); return i >= 0 ? this.anchor(i) : null; };
    switch (kind) {
      case 'cover': return car((x) => !!x.covered);
      case 'broken': return car((x) => !!x.wait);
      case 'courier': return car((x) => x.kind === 'bike');
      case 'wedding': return car((x) => !!x.wedding);
      case 'cart': case 'tunnel': {
        const o = (this.level.obstacles ?? []).find((x) => x.kind === kind);
        return o ? this.L.cell(o.col, o.row).setY(0.9) : null;
      }
      case 'vip': case 'granny': {
        const p = this.queue.find((q) => (kind === 'vip' ? q.userData?.vip : q.userData?.gran));
        return p ? p.root.getWorldPosition(new THREE.Vector3()).setY(1.6) : null;
      }
      default: return null;
    }
  }

  /** A car's outline on screen: the centre and half-size of its projected bounds, in CSS pixels. */
  screenBounds(i: number, cam: THREE.Camera, W: number, H: number) {
    const o = this.cars[i];
    o.body.updateWorldMatrix(true, false);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let k = 0; k < 8; k++) {
      PICK_P.set(k & 1 ? o.box.max.x : o.box.min.x, k & 2 ? o.box.max.y : o.box.min.y, k & 4 ? o.box.max.z : o.box.min.z).applyMatrix4(o.body.matrixWorld).project(cam);
      const x = ((PICK_P.x + 1) / 2) * W, y = ((1 - PICK_P.y) / 2) * H;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, rx: (x1 - x0) / 2, ry: (y1 - y0) / 2 };
  }

  /**
   * The car a tap lands on: the car whose drawn shape (body, cover, arrow, badges) the tap's ray hits first.
   * A tap just beside a car, within a third of a cell of its body, still counts.
   */
  pickRay(rc: THREE.Raycaster): number {
    const ray = rc.ray;
    // Cheap pass: cars whose bounds (with room above for arrows and badges) the ray crosses, nearest first.
    PICK_CAND.length = 0;
    for (let i = 0; i < this.cars.length; i++) {
      if (!this.s.inLot[i]) continue;
      const o = this.cars[i];
      o.root.updateWorldMatrix(true, true);
      PICK_INV.copy(o.body.matrixWorld).invert();
      PICK_RAY.copy(ray).applyMatrix4(PICK_INV);
      PICK_BOX.copy(o.box).expandByVector(PICK_PAD); PICK_BOX.max.y += 0.7;
      if (!PICK_RAY.intersectBox(PICK_BOX, PICK_P)) continue;
      PICK_CAND.push([i, PICK_P.applyMatrix4(o.body.matrixWorld).distanceTo(ray.origin)]);
    }
    PICK_CAND.sort((a, b) => a[1] - b[1]);
    let best = -1, bd = Infinity;
    for (const [i, d] of PICK_CAND) {
      if (d > bd) break; // everything left starts behind the hit already found
      PICK_HITS.length = 0;
      raycastModel(this.cars[i].root, rc, PICK_HITS);
      for (const h of PICK_HITS) if (h.distance < bd) { bd = h.distance; best = i; }
    }
    if (best >= 0) return best;
    // A near miss: walk the ray down through the height of the cars and take the car it passes closest to.
    if (ray.direction.y >= -1e-3) return -1;
    let near = CELL / 3;
    for (let i = 0; i < this.cars.length; i++) {
      if (!this.s.inLot[i]) continue;
      const o = this.cars[i];
      PICK_INV.copy(o.body.matrixWorld).invert();
      for (let k = 0; k <= 6; k++) {
        const y = LOT_Y + (o.box.max.y * k) / 6;
        ray.at((y - ray.origin.y) / ray.direction.y, PICK_P).applyMatrix4(PICK_INV);
        const d = o.box.distanceToPoint(PICK_P);
        if (d < near) { near = d; best = i; }
      }
    }
    return best;
  }

  vehicleAt(p: THREE.Vector3): number {
    const c = Math.floor((p.x - this.L.lotX0) / CELL), r = Math.floor((p.z - this.L.lotZ0) / CELL);
    let best = -1, bd = Infinity;
    this.level.vehicles.forEach((v, i) => {
      if (!this.s.inLot[i]) return;
      for (const [cc, rr] of cellsOf(v)) {
        const d = Math.hypot(cc - c, rr - r);
        if (d < bd) { bd = d; best = i; }
      }
    });
    return bd <= 0.75 ? best : -1;
  }

  /**
   * Things taken off the board during the level (departed cars, badges, covers, the crane's cable). They are freed
   * with the rest of the level when it ends; only what is still attached would be otherwise, and these leaked.
   */
  readonly retired: THREE.Object3D[] = [];
  private retire(...objs: (THREE.Object3D | undefined)[]) {
    for (const o of objs) { if (!o) continue; o.removeFromParent(); this.retired.push(o); }
  }

  taps = 0;
  /** Hard mode: the clock starts at the first tap; bonuses come from a paid continue. */
  private timeLeft = 0; private moveBonus = 0; private lastShown = -1;
  limitLost: 'time' | 'moves' | null = null;
  private hops = new Map<number, ReturnType<typeof lane>['hops']>();
  /** The wedding car that was last late (for the lose screen), or -1. */
  lastLate = -1;
  lastInput = performance.now();

  /**
   * The losing-move record (C12): the position before each tap since the board last changed outside the rules (a
   * help, a continue), and which car each tap was.
   */
  private record: { snaps: State[]; cars: number[]; from: number } = { snaps: [], cars: [], from: 0 };
  /** A help or a continue changed the board: the record starts again here. */
  private restartRecord() { this.record = { snaps: [], cars: [], from: this.taps }; }

  tap(i: number) {
    if (this.ended || !this.hooks.canPlay()) return;
    this.record.snaps.push(cloneState(this.s)); this.record.cars.push(i);
    this.taps++;
    this.lastInput = performance.now();
    // The tunnel hops of the way out, read before the tap rolls the fruit carts on.
    this.hops.set(i, lane(this.s, i).hops);
    this.play(ruleTap(this.s, i, false, this.bayOrder()), i);
    if (this.level.moves && !this.ended) {
      this.showLimits();
      if (this.taps >= this.level.moves + this.moveBonus && this.s.inLot.some(Boolean)) void this.loseBy('moves');
    }
  }

  /**
   * Which bay a newly tapped car should get: bays with nothing in or heading for them come first (so a
   * car never queues for the first bay while the others stand empty), then the rest, lowest first.
   */
  private bayOrder(): number[] {
    const all = this.s.bays.map((_, k) => k);
    const clear = (k: number) => this.bayGate[k].isFreed();
    return [...all.filter(clear), ...all.filter((k) => !clear(k))];
  }

  private movesLeft() { return this.level.moves ? Math.max(0, this.level.moves + this.moveBonus - this.taps) : null; }
  private showLimits() { this.hooks.limits(this.level.time ? Math.ceil(this.timeLeft) : null, this.movesLeft()); }

  /** The level's time or tap budget ran out with cars still in the lot. */
  private async loseBy(reason: 'time' | 'moves') {
    this.ended = true; this.limitLost = reason;
    await wait(0.9);
    sfx.lose(); haptic('warn');
    this.hooks.lost(reason);
  }

  /** A paid continue after a time or tap loss. */
  extend(): boolean {
    if (!this.limitLost) return false;
    if (this.limitLost === 'time') this.timeLeft += 15; else this.moveBonus += 4;
    this.limitLost = null; this.ended = false;
    this.showLimits();
    return true;
  }

  /**
   * Hold to see the way out (BEST_IN_MARKET_PLAN D4): vehicle i's route on the ground, through any tunnel, ending
   * in an arrow past the edge or a bar at what is in the way; `i` < 0 hides it. Covered cars show nothing.
   */
  preview(i: number) {
    const hide = () => lanePreview(null, [], new THREE.Vector3(), new THREE.Vector3(), 'go', 0);
    if (i < 0 || this.ended || !this.s.inLot[i] || !this.s.revealed[i]) { hide(); return; }
    const r = route(this.s, i), [dc, dr] = DELTA[r.dir], dir = new THREE.Vector3(dc, 0, dr), half = CELL / 2;
    const at = (c: number, row: number) => this.L.cell(c, row).setY(LOT_Y + 0.03);
    const legs = r.legs.map((l) => ({ a: at(l.from[0], l.from[1]).addScaledVector(dir, -half), b: at(l.to[0], l.to[1]).addScaledVector(dir, half) }));
    let end: THREE.Vector3;
    if (r.end === 'blocked') end = at(r.by![0], r.by![1]).addScaledVector(dir, -half - CELL * 0.12);
    else {
      // Out past the curb: the last leg runs on a little, and the arrow sits beyond it.
      const v = this.level.vehicles[i], last = legs[legs.length - 1];
      const from = last ? last.b : (() => { const f = cellsOf(v)[dc > 0 || dr > 0 ? KIND[v.kind].len - 1 : 0]; return at(f[0], f[1]).addScaledVector(dir, half); })();
      if (last) last.b = from.clone().addScaledVector(dir, CELL * 0.35);
      end = from.clone().addScaledVector(dir, CELL * 0.75);
    }
    lanePreview(this.group, legs, dir, end, r.end === 'blocked' ? 'stop' : r.hold ? 'wait' : 'go', CELL * 0.46);
  }

  /** Finger down on a vehicle: it squats a little, like it is about to launch. */
  press(i: number, down: boolean) {
    const o = this.cars[i];
    if (!o || !this.s.inLot[i]) return;
    if (down) tapRing(this.group, o.root.position, o.root.rotation.y, o.box.max.z - o.box.min.z, o.length);
    const from = o.body.scale.y, to = down ? 0.9 : 1;
    void tween(down ? 0.08 : 0.25, (k) => { const y = from + (to - from) * k; o.body.scale.set(1 + (1 - y) * 0.5, y, 1 + (1 - y) * 0.5); }, down ? ease.out : ease.elastic);
  }

  /** The next move of a winning line from the current state (for the tutorial hand and idle hints). */
  /**
   * The vehicle to suggest, or -1 (none yet, or none). The search runs in a worker: the first call for a
   * position starts it and returns -1; later calls return the answer once it has arrived, until the state moves on.
   */
  hint(): number {
    if (this.ended || this.pending > 0) return -1;
    const at = this.stateKey();
    if (this.hintFor === at) return this.hintMove;
    if (this.hintAsked === at) return -1;
    this.hintAsked = at;
    askHint(this.level, this.s, (move, verdict) => { if (this.hintAsked === at) { this.hintFor = at; this.hintMove = move; this.hintSays = verdict; } });
    return -1;
  }
  /** Why the hint for the current position is what it is, once its search has answered (null before). */
  hintVerdict(): HintVerdict | null { return this.hintFor === this.stateKey() ? this.hintSays : null; }
  private hintSays: HintVerdict = 'unsure';
  private hintFor = '';
  private hintAsked = '';
  private hintMove = -1;
  private stateKey() { return `${this.s.exits}|${this.s.q}|${this.s.inLot.map((x) => (x ? 1 : 0)).join('')}|${this.s.queue.slice(this.s.q, this.s.q + 4).join()}`; }

  /** Screen anchor for a vehicle (world point on its roof). */
  anchor(i: number): THREE.Vector3 {
    return this.cars[i].root.position.clone().add(new THREE.Vector3(0, 0.9, 0));
  }

  /** Crane booster: lift any vehicle out, even if it is boxed in. */
  crane(i: number): boolean {
    if (this.ended || !this.s.inLot[i] || this.s.bays.every((b) => b)) return false;
    this.play(ruleTap(this.s, i, true), i, true);
    this.restartRecord();
    return true;
  }

  /**
   * For the lose card's paid continue: can one more bay still win from where the bays filled? true or false, or null
   * when unknown (the search ran out, or no bay is left to add); undefined while the search runs. Started the moment
   * the loss is decided, so it is usually known by the time the card shows (BEST_IN_MARKET_PLAN C9).
   */
  continueKnown: boolean | null | undefined = undefined;
  continueWins: Promise<boolean | null> = Promise.resolve(null);
  private checkContinue() {
    if (this.s.bays.length >= MAX_BAYS) { this.continueKnown = null; this.continueWins = Promise.resolve(null); return; }
    const more = cloneState(this.s); addBay(more);
    this.continueKnown = undefined;
    this.continueWins = new Promise<boolean | null>((done) => {
      const late = setTimeout(() => done(null), 2500);
      askHint(this.level, more, (_move, verdict) => { clearTimeout(late); done(verdict === 'ok' ? true : verdict === 'unsure' ? null : false); });
    }).then((v) => (this.continueKnown = v));
  }

  /**
   * After a loss: which tap lost the level (C12), as the tap's number in the level, the car and whether it was still
   * under its cover then. Null when it can't be told (no worker, a search ran out, nothing recorded).
   */
  review(): Promise<{ move: number; car: number; covered: boolean; k: number } | null> {
    const { snaps, cars, from } = this.record;
    const w = searchWorker();
    if (!w || !snaps.length) return Promise.resolve(null);
    const id = ++hintSeq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { reviewWaiting.delete(id); resolve(null); }, 10_000);
      reviewWaiting.set(id, (k) => {
        clearTimeout(timer);
        if (k === null || k >= cars.length) { resolve(null); return; }
        const car = cars[k];
        resolve({ move: from + k + 1, car, covered: !!this.level.vehicles[car].covered && !snaps[k].revealed[car], k });
      });
      w.postMessage({ id, kind: 'review', level: this.level, snaps: snaps.map(({ level: _l, ...p }) => ({ ...p, level: null })), limit: 60_000 });
    });
  }

  /**
   * For a rewind to before the losing move (C13): the bays the level started with and the taps up to tap `k` of the
   * record, if a fresh start of the level replays them to exactly the position before that tap. Only when the record
   * began at the start of the level, with nothing but bays added before the first tap (a win streak's free bay): a
   * whistle or the crane can't be replayed. Checked here with the rules alone, before anything is offered.
   */
  rewindPlan(k: number): { bays: number; taps: number[] } | null {
    const { snaps, cars, from } = this.record;
    // Before the first tap would only be a restart: not something to sell.
    if (from !== 0 || k < 1 || k >= cars.length || !snaps.length) return null;
    const plain = (x: State) => JSON.stringify({ ...cloneState(x), level: null });
    const fresh = newState(this.level);
    while (fresh.bays.length < snaps[0].bays.length) addBay(fresh);
    if (plain(fresh) !== plain(snaps[0])) return null;
    // The taps, replayed by the rules, must reach the same lot, queue and exits (which bay a car took may differ).
    for (let t = 0; t < k; t++) ruleTap(fresh, cars[t], false);
    const key = (x: State) => JSON.stringify([x.inLot, x.q, x.exits, x.revealed, x.over]);
    if (key(fresh) !== key(snaps[k])) return null;
    return { bays: snaps[0].bays.length, taps: cars.slice(0, k) };
  }

  /** Parking booster / continue: unlock the sixth bay. */
  extraBay(): boolean {
    const wasLost = this.s.over === 'lost';
    if (this.s.bays.length >= MAX_BAYS) {
      // A late wedding car with bays to spare: the continue just lets the level go on.
      if (!wasLost || this.isFull()) return false;
      this.s.over = false; this.ended = false;
      this.restartRecord();
      return true;
    }
    addBay(this.s);
    this.openGate();
    if (wasLost) this.ended = false;
    this.restartRecord();
    return true;
  }

  /** Police whistle: reorder the head of the queue to fill waiting cars. */
  whistle(): boolean {
    if (this.ended || this.pending > 0) return false;
    sfx.whistleSound();
    const ev = ruleWhistle(this.s);
    this.restartRecord();
    // Recolor the visible queue to the new order with a little shuffle hop.
    this.queue.forEach((p, k) => {
      const idx = this.vq + k;
      if (!p || idx >= this.s.queue.length || (p.color === this.s.queue[idx] && p.userData?.gran === this.s.granny[idx] && p.userData?.vip === this.s.vip[idx])) return;
      const np = this.passenger(idx);
      np.root.position.copy(p.root.position); np.root.rotation.copy(p.root.rotation);
      this.retire(p.root); this.group.add(np.root); this.queue[k] = np;
      void tween(0.35, (e) => { np.root.position.y = 0.18 + Math.sin(e * Math.PI) * 0.35; }, ease.linear);
    });
    this.chain = this.chain.then(() => wait(0.2)).then(() => this.playBoards(ev));
    return true;
  }

  isFull() { return this.s.bays.every((b) => b); }

  private play(ev: Event[], i: number, craned = false) {
    const first = ev[0];
    if (!first) return;
    if (first.t === 'blocked') { void this.animBlocked(i, first.by); return; }
    if (first.t === 'locked') { this.animLocked(i, first.why); return; }
    if (first.t === 'bays-full') { this.hooks.toast('جای پارک پره!'); void this.wiggle(this.cars[i]); sfx.bump(); haptic('warn'); return; }
    if (first.t !== 'exit') return;
    haptic('light');
    this.pending++;
    const arrived = craned ? this.animCrane(first.v, first.bay) : this.animExit(first.v, first.bay);
    // Covers blow off and the plate camera switches right away; boarding waits for the car.
    for (const e of ev) {
      if (e.t === 'axis') {
        sfx.whistleSound();
        this.hooks.officer(e.axis);
        const o = this.officer;
        if (o) void tween(0.35, () => poseOfficer(o, e.axis, 0.3), ease.out);
      }
      if (e.t === 'reveal') this.uncover(e.v);
      if (e.t === 'cart') {
        const m = this.carts[e.i];
        if (m) {
          const from = m.position.clone(), to = this.L.cell(e.col, e.row).setY(LOT_Y);
          const yaw = Math.abs(to.x - from.x) > 0.01 ? 0 : Math.PI / 2;
          sfx.chirp(0.05, 0.2);
          void tween(0.5, (k) => { m.position.lerpVectors(from, to, k); m.position.y = LOT_Y + Math.abs(Math.sin(k * Math.PI * 3)) * 0.03; m.rotation.y = yaw; }, ease.inOut);
        }
      }
      if (e.t === 'parity') { sfx.click(); this.hooks.float(e.parity ? 'نوبت پلاک فرد!' : 'نوبت پلاک زوج!', this.L.cell(Math.floor(this.level.w / 2), 0).add(new THREE.Vector3(0, 1.5, -1)), 'combo'); }
    }
    this.refreshPlates();
    this.refreshBroken();
    this.refreshWeddings(ev);
    const rest = ev.slice(1).filter((e) => e.t !== 'reveal' && e.t !== 'parity' && e.t !== 'axis' && e.t !== 'cart');
    this.chain = this.chain.then(() => arrived).then(() => this.playBoards(rest)).finally(() => { this.pending--; });
  }

  private async playBoards(ev: Event[]) {
    const landings: Promise<void>[] = [];
    const lastLanding = new Map<number, Promise<void>>();
    for (const e of ev) {
      if (e.t === 'board') {
        const landed = this.animBoard(e.bay, e.v);
        lastLanding.set(e.bay, landed);
        landings.push(landed);
        await wait(0.09);
      } else if (e.t === 'depart') {
        const after = lastLanding.get(e.bay) ?? Promise.resolve();
        const done = after.then(() => this.animDepart(e.bay, e.v));
        landings.push(done);
      } else if (e.t === 'won') {
        this.ended = true;
        await Promise.all(landings);
        await this.celebrate();
        this.hooks.won();
      } else if (e.t === 'lost') {
        this.ended = true;
        this.checkContinue();
        await Promise.all(landings);
        await wait(0.3);
        sfx.lose(); haptic('warn');
        this.hooks.lost();
      }
    }
  }

  private uncover(i: number) {
    const cover = this.covers.get(i);
    if (!cover) return;
    this.covers.delete(i);
    if (this.colorblind && this.s.inLot[i]) this.addSymbol(i);
    // Re-parent into the world so it can fly free of the car.
    const at = new THREE.Vector3(); cover.getWorldPosition(at);
    const q = new THREE.Quaternion(); cover.getWorldQuaternion(q);
    this.group.add(cover); cover.position.copy(at); cover.quaternion.copy(q);
    sfx.chirp(0, 0.36);
    void blowOff(cover, (d, f) => tween(d, f, ease.out)).then(() => this.retire(cover));
  }

  private animLocked(i: number, why: 'broken' | 'plate' | 'officer') {
    const o = this.cars[i];
    const at = o.root.position.clone().add(new THREE.Vector3(0, 1.3, 0));
    haptic('warn');
    if (why === 'broken') {
      sfx.engine(0, true); setTimeout(() => sfx.bump(), 250);
      const left = (this.level.vehicles[i].wait ?? 0) - this.s.exits;
      this.hooks.float(`خرابه! ${left} ماشین دیگه`, at, 'bad');
      for (let k = 0; k < 3; k++) setTimeout(() => puff(this.group, o.root.position.clone().add(new THREE.Vector3(0, 0.5, -0.3)), 0.9), k * 120);
      void this.wiggle(o);
    } else if (why === 'officer') {
      sfx.whistleSound();
      this.hooks.float(this.s.axis === 'v' ? 'پلیس: الان نوبت عمودی‌هاست!' : 'پلیس: الان نوبت افقی‌هاست!', at, 'bad');
      const o = this.officer;
      if (o) void tween(0.4, (k) => { o.rotation.z = Math.sin(k * Math.PI * 4) * 0.08; }, ease.linear);
      void this.wiggle(this.cars[i]);
    } else {
      this.hooks.flash();
      this.hooks.float(this.level.vehicles[i].plate! % 2 ? 'پلاک فرده! صبر کن' : 'پلاک زوجه! صبر کن', at, 'bad');
      void this.wiggle(o);
    }
  }

  // ───── Animations ─────
  private wiggle(o: VehicleObj) {
    return tween(0.4, (k) => { o.body.rotation.x = Math.sin(k * Math.PI * 6) * 0.06 * (1 - k); }, ease.linear);
  }

  private async animBlocked(i: number, by: { v?: number; cell: [number, number] }) {
    const v = this.level.vehicles[i], o = this.cars[i];
    const [fc, fr] = (() => { const len = KIND[v.kind].len; return v.dir === 'up' ? [v.col, v.row - 1] : v.dir === 'down' ? [v.col, v.row + len] : v.dir === 'left' ? [v.col - 1, v.row] : [v.col + len, v.row]; })();
    // Blocked beyond a tunnel: the car only nudges up to the mouth.
    const hop = lane(this.s, i).hops[0], target = hop ? hop[0] : by.cell;
    const gap = Math.abs(target[0] - fc) + Math.abs(target[1] - fr);
    const [dc, dr] = DELTA[v.dir];
    const dist = gap * CELL + 0.1;
    const start = o.root.position.clone();
    sfx.chirp(0, 0.29);
    await tween(0.1 + gap * 0.07, (k) => { o.root.position.set(start.x + dc * dist * k, start.y, start.z + dr * dist * k); o.body.rotation.z = 0.04 * (1 - k); }, ease.in);
    sfx.bump(); haptic('medium');
    const kindHorn = v.kind === 'bus' ? 'bus' : v.kind === 'peykan' || v.kind === 'zamyad' ? 'old' : 'new';
    sfx.horn(kindHorn, 2, 0.05);
    this.hooks.shake(0.06);
    this.scarePigeons();
    this.hooks.float('بوق!', o.root.position.clone().add(new THREE.Vector3(0, 1.1, 0)), 'bad');
    if (by.v !== undefined) { const b = this.cars[by.v]; void this.wiggle(b); }
    else { const c = [...this.cones, ...this.carts].find((m) => Math.hypot(m.position.x - this.L.cell(...by.cell).x, m.position.z - this.L.cell(...by.cell).z) < 0.3); if (c) void tween(0.5, (k) => { c.rotation.z = Math.sin(k * 20) * 0.25 * (1 - k); }, ease.linear); }
    o.body.rotation.z = -0.05;
    await tween(0.32, (k) => { o.root.position.set(start.x + dc * dist * (1 - k), start.y, start.z + dr * dist * (1 - k)); }, ease.out);
    void settleBody(o.body);
  }

  /** Route from the vehicle's spot to its bay, around the ring road. */
  private route(i: number, bay: number, from?: THREE.Vector3): THREE.Vector3[] {
    const v = this.level.vehicles[i], L = this.L, p = (from ?? this.cars[i].root.position).clone().setY(0);
    const bx = L.bayX[bay], top = L.topRoadZ, V = (x: number, z: number) => new THREE.Vector3(x, 0, z);
    const intoBay = [V(bx, top), V(bx, L.bayZ + 0.05)];
    // Straight out of the lot to the kerb (past the neighbours), then keep right on the ring road.
    return keepRight(this.routePoints(v.dir, p, bx, top, intoBay, L, V), 0.45, 2);
  }

  private routePoints(dir: 'up' | 'down' | 'left' | 'right', p: THREE.Vector3, bx: number, top: number, intoBay: THREE.Vector3[], L: Layout, V: (x: number, z: number) => THREE.Vector3): THREE.Vector3[] {
    switch (dir) {
      case 'up': return [p, V(p.x, top + ROAD / 2), V(p.x, top), ...intoBay];
      case 'left': return [p, V(L.leftRoadX + ROAD / 2, p.z), V(L.leftRoadX, p.z), V(L.leftRoadX, top), ...intoBay];
      case 'right': return [p, V(L.rightRoadX - ROAD / 2, p.z), V(L.rightRoadX, p.z), V(L.rightRoadX, top), ...intoBay];
      case 'down': {
        const side = p.x < 0 ? L.leftRoadX : L.rightRoadX;
        return [p, V(p.x, L.bottomRoadZ - ROAD / 2), V(p.x, L.bottomRoadZ), V(side, L.bottomRoadZ), V(side, top), ...intoBay];
      }
    }
  }

  /** Take a turn at a bay: returns a promise for when the car before us has left it. */
  /**
   * Take a turn at a bay, in tap order. Returns the previous car's turn: `started` once it begins to
   * leave the bay, `freed` once it has backed out.
   */
  private claimBay(bay: number, v: number): BayTurn {
    const prev = this.bayGate[bay];
    let started!: () => void, freed!: () => void, done = false;
    const turn: BayTurn = {
      started: new Promise((r) => { started = r; }),
      freed: new Promise((r) => { freed = () => { done = true; r(); }; }),
      isFreed: () => done,
    };
    this.bayGate[bay] = turn;
    this.bayRelease.set(v, { started, freed });
    return prev;
  }


  private async animExit(i: number, bay: number) {
    // Claim the bay now, in tap order, before any waiting below.
    const turn = this.claimBay(bay, i);
    const o = this.cars[i], v = this.level.vehicles[i];
    this.uncover(i);
    const sy = this.symbols.get(i); if (sy) { this.retire(sy); this.symbols.delete(i); }
    const pb = this.plates.get(i); if (pb) { this.retire(pb); this.plates.delete(i); }
    const heavy = v.kind === 'bus' || v.kind === 'zamyad';
    sfx.engine(0, heavy); sfx.chirp(0.05);
    // «تونل نیایش»: drive into the mouth, drop out of sight, come up out of its twin.
    for (const [a, b] of this.hops.get(i) ?? []) {
      const into = this.L.cell(a[0], a[1]).setY(LOT_Y), out = this.L.cell(b[0], b[1]).setY(LOT_Y);
      const from = o.root.position.clone();
      await drive(o.root, o.body, roundedPath([from, into], 0.3), { vmax: 6 });
      sfx.chirp(0, 0.29);
      await tween(0.22, (k) => { o.root.position.y = LOT_Y - k * 0.9; o.root.scale.setScalar(1 - k * 0.5); }, ease.in);
      o.root.position.set(out.x, LOT_Y - 0.9, out.z);
      await tween(0.26, (k) => { o.root.position.y = LOT_Y - 0.9 * (1 - k); o.root.scale.setScalar(0.5 + k * 0.5); }, ease.out);
      puff(this.group, out, 0.5);
    }
    const pts = this.route(i, bay);
    // Drop off the lot curb onto the road during the first stretch (build the full path once and reuse it).
    const fullPath = roundedPath(pts, 0.8);
    const exitFrac = Math.min(0.5, (pts[0].distanceTo(pts[1]) * 0.6) / Math.max(1e-4, fullPath.getLength()));
    const smoke = setInterval(() => puff(this.group, o.root.position, 0.5), 90);
    setTimeout(() => clearInterval(smoke), 350);
    // Set off at once: a tapped car must never sit still. The car leaving the bay does so through the
    // exit lane, so it cannot be blocked by us; if the bay is still busy we pull up short of its mouth.
    const opts = { vmax: heavy ? 9 : 13, onProgress: (u: number) => { o.root.position.y = u < exitFrac ? LOT_Y * (1 - u / exitFrac) : 0; } };
    if (turn.isFreed()) await drive(o.root, o.body, fullPath, opts);
    else {
      // Stop a car's length short of the bay's mouth until the car in it has driven out.
      const n = pts.length, mouth = pts[n - 2], dir = mouth.clone().sub(pts[n - 3]).setY(0).normalize();
      const stop = mouth.clone().addScaledVector(dir, -Math.min(1.8, mouth.distanceTo(pts[n - 3]) * 0.6));
      await drive(o.root, o.body, roundedPath([...pts.slice(0, n - 2), stop], 0.8), opts);
      const pause = occupy(o.root);
      await turn.freed;
      pause();
      // From where the car actually stands (not where it was meant to stop), so nothing jumps.
      await drive(o.root, o.body, roundedPath([o.root.position.clone().setY(0), mouth, pts[n - 1]], 0.8), { vmax: 9.5, accel: 28 });
    }
    this.seat(bay, i);
  }

  private async animCrane(i: number, bay: number) {
    const turn = this.claimBay(bay, i);
    const o = this.cars[i];
    this.uncover(i);
    const sy0 = this.symbols.get(i); if (sy0) { this.retire(sy0); this.symbols.delete(i); }
    const pb = this.plates.get(i); if (pb) { this.retire(pb); this.plates.delete(i); }
    const br = this.broken.get(i); if (br) { this.retire(br.badge, br.hazard); this.broken.delete(i); }
    sfx.craneSound(); haptic('medium');
    const { cableG, cableM, hookG, hookM } = craneParts();
    const cable = new THREE.Mesh(cableG, cableM);
    const hook = new THREE.Mesh(hookG, hookM);
    this.group.add(cable, hook);
    const place = () => {
      const top = o.root.position.y + 1.35, sky = 16;
      cable.scale.y = sky - top; cable.position.set(o.root.position.x, (sky + top) / 2, o.root.position.z);
      hook.position.set(o.root.position.x, top - 0.08, o.root.position.z);
    };
    const start = o.root.position.clone(), end = new THREE.Vector3(this.L.bayX[bay], 0, this.L.bayZ + 0.05);
    const yaw0 = o.root.rotation.y;
    let yaw1 = 0; while (yaw1 - yaw0 > Math.PI) yaw1 -= 2 * Math.PI; while (yaw1 - yaw0 < -Math.PI) yaw1 += 2 * Math.PI;
    await tween(0.5, (k) => { o.root.position.y = start.y + k * 2.2; o.body.rotation.x = Math.sin(k * 9) * 0.05; place(); }, ease.out);
    await turn.freed;
    await tween(0.9, (k) => {
      o.root.position.x = THREE.MathUtils.lerp(start.x, end.x, k);
      o.root.position.z = THREE.MathUtils.lerp(start.z, end.z, k);
      o.root.position.y = 2.2 + Math.sin(k * Math.PI) * 0.8;
      o.root.rotation.y = THREE.MathUtils.lerp(yaw0, yaw1, k);
      o.body.rotation.x = Math.sin(k * 7) * 0.06;
      place();
    }, ease.inOut);
    await tween(0.45, (k) => { o.root.position.y = 2.2 * (1 - k); place(); }, ease.in);
    sfx.bump(); this.hooks.shake(0.12); puff(this.group, o.root.position, 0.8); puff(this.group, o.root.position.clone().add(new THREE.Vector3(0.4, 0, 0.3)), 0.8);
    void settleBody(o.body);
    await tween(0.3, (k) => { cable.position.y += k * 3; hook.position.y += k * 3; }, ease.in);
    this.retire(cable, hook);
    this.seat(bay, i);
  }

  private animBoard(bay: number, v: number): Promise<void> {
    const p = this.queue.shift();
    const idx = this.vq++;
    // Everyone steps forward one place; a new face joins the back of the line.
    this.queue.forEach((q, k) => {
      const from = q.root.position.clone(), to = this.slot(k);
      // A little waddle as everyone shuffles forward.
      void tween(0.32, (e) => {
        q.root.position.lerpVectors(from, to, e);
        q.root.position.y = 0.18 + Math.abs(Math.sin(e * Math.PI * 2)) * 0.05;
        q.body.rotation.z = Math.sin(e * Math.PI * 4) * 0.12 * (1 - e);
      }, ease.inOut);
    });
    this.spawn(this.queue.length, true);
    this.hooks.queueLeft(this.s.queue.length - this.vq, this.s.queue.length);
    if (!p) return Promise.resolve();
    const car = this.cars[v];
    const from = p.root.position.clone();
    const to = new THREE.Vector3(car.root.position.x + (((idx * 7) % 3) - 1) * 0.15, 0.35, car.root.position.z - 0.25);
    const cap = KIND[this.level.vehicles[v].kind].cap;
    const yaw0 = p.root.rotation.y;
    return tween(0.3, (e) => {
      p.root.position.lerpVectors(from, to, e);
      p.root.position.y = from.y + (to.y - from.y) * e + Math.sin(e * Math.PI) * 0.9;
      p.root.rotation.y = yaw0 + e * 3.6; // a twirl in, the same at any frame rate
      if (e > 0.7) p.root.scale.setScalar(1.12 * (1 - (e - 0.7) / 0.3) + 0.001);
    }, ease.linear).then(() => {
      this.retire(p.root);
      // The rules may already have sent this car off; count seats from the animation instead.
      const st = this.seats.get(bay);
      const boarded = (st?.sprite.userData.boarded ?? 0) + (this.s.granny[idx] ? 2 : 1);
      if (st) st.sprite.userData.boarded = boarded;
      this.drawSeat(bay, boarded, cap, this.level.vehicles[v].color);
      sfx.pop(boarded / cap); // no buzz per passenger: the full car gets one (haptics stay meaningful)
      void tween(0.18, (e) => { car.body.position.y = -Math.sin(e * Math.PI) * 0.04; }, ease.linear);
    });
  }

  private async animDepart(bay: number, v: number) {
    const o = this.cars[v], kind = this.level.vehicles[v].kind;
    this.dropSeat(bay);
    sfx.horn(kind === 'bus' ? 'bus' : kind === 'peykan' || kind === 'zamyad' ? 'old' : 'new', 2);
    haptic('medium'); // a car filled (the success pattern is kept for the win)
    coinBurst(this.group, o.root.position.clone().setY(1.2));
    sfx.coin(0.1);
    const now = performance.now() / 1000;
    this.combo = now - this.lastDepart < 1.8 ? this.combo + 1 : 1;
    this.lastDepart = now;
    this.bestCombo = Math.max(this.bestCombo, this.combo);
    const at = o.root.position.clone().add(new THREE.Vector3(0, 1.6, 0));
    this.hooks.float(`+${KIND[kind].cap}`, at, 'coin');
    if (this.combo >= 2) {
      // Combos pay out, but within a level the bonus is capped so speed can't be farmed.
      const extra = Math.min(5 * this.combo, Math.max(0, COMBO_CAP - this.bonus));
      this.bonus += extra;
      setTimeout(() => { this.hooks.float(`${COMBO[Math.min(this.combo, COMBO.length - 1)]}${extra ? ` +${extra}` : ''}`, at.clone().add(new THREE.Vector3(0, 0.8, 0)), 'combo'); sfx.coin(0); sfx.coin(0.12); }, 250);
    }
    if (this.level.vehicles[v].wedding && !this.s.late[v]) {
      // Just married: the convoy honks, confetti flies and the guests tip.
      this.bonus += 30;
      sfx.weddingHorns(0.3);
      confetti(this.group, o.root.position.clone().setY(1.4), 70);
      setTimeout(() => this.hooks.float('مبارکه! +۳۰', at.clone().add(new THREE.Vector3(0, 1.2, 0)), 'combo'), 450);
    }
    await tween(0.22, (k) => { o.body.position.y = Math.sin(k * Math.PI) * 0.12; }, ease.out);
    // The next car for this bay may set off now.
    this.bayRelease.get(v)?.started();
    const bx = this.L.bayX[bay], exitZ = this.L.exitZ;
    // Drive straight out through the top of the bay onto the exit lane, then off toward the nearer side.
    const s = bx >= 0 ? 1 : -1;
    const lane = exitZ + 0.45 * s;
    const out = roundedPath([o.root.position.clone().setY(0), new THREE.Vector3(bx, 0, lane), new THREE.Vector3(s * 34, 0, lane)], 0.9);
    const cleared = (BAY_D / 2 + 0.9) / out.getLength();
    let freed = false;
    sfx.engine(0, kind === 'bus' || kind === 'zamyad');
    await drive(o.root, o.body, out, { vmax: 14, accel: 26, brake: true, onProgress: (u) => { if (!freed && u >= cleared) { freed = true; this.bayRelease.get(v)?.freed(); this.bayRelease.delete(v); } } });
    if (!freed) { this.bayRelease.get(v)?.freed(); this.bayRelease.delete(v); }
    this.retire(o.root);
  }

  private async celebrate() {
    sfx.win(); haptic('success');
    this.hooks.cheer?.();
    confetti(this.group, new THREE.Vector3(0, 6, this.L.lotH / 2));
    await wait(1.1);
  }

  /** The bay that is the last one free (warned about), or -1; and whether this level has said so yet. */
  private warnBay = -1; private warned = false;
  private hasCarInLot(): boolean {
    const a = this.s.inLot;
    for (let i = 0; i < a.length; i++) if (a[i]) return true;
    return false;
  }
  private updateBayWarning(t: number) {
    let free = 0, k = -1;
    for (let b = 0; b < this.s.bays.length; b++) if (!this.s.bays[b]) { free++; k = b; }
    const bay = !this.ended && !this.s.over && free === 1 && this.hasCarInLot() ? k : -1;
    if (bay !== this.warnBay) {
      this.warnBay = bay;
      if (bay >= 0) { haptic('light'); if (!this.warned) { this.warned = true; this.hooks.toast('آخرین جای پارک! با حساب بزن.'); } }
    }
    bayWarning(this.group, bay >= 0 ? PICK_P.set(this.L.bayX[bay], LOT_Y, this.L.bayZ) : null, BAY_W, BAY_D, t);
  }

  /** Ambient life each frame: passengers shift their weight and glance around. */
  idle(t: number) {
    this.updateBayWarning(t);
    const real = Math.max(0, t - this.lastT), dt = Math.min(0.05, real); this.lastT = t;
    // Hard mode clock: runs from the first tap while cars are still in the lot and no modal is open.
    if (this.level.time && this.taps > 0 && !this.ended && this.hooks.canPlay() && this.hasCarInLot()) {
      this.timeLeft = Math.max(0, this.timeLeft - Math.min(0.25, real));
      if (Math.ceil(this.timeLeft) !== this.lastShown) { this.lastShown = Math.ceil(this.timeLeft); this.showLimits(); }
      if (this.timeLeft <= 0) void this.loseBy('time');
    }
    this.weather?.update(dt);
    for (let i = 0; i < this.walkers.length; i++) {
      const w = this.walkers[i];
      w.x += w.dir * w.speed * dt;
      if (w.x > 12) w.dir = -1; else if (w.x < -12) w.dir = 1;
      w.p.root.position.x = w.x;
      w.p.root.rotation.y = w.dir > 0 ? Math.PI / 2 : -Math.PI / 2;
      const ph = t * 5.5 * w.speed + w.phase;
      w.p.body.position.y = Math.abs(Math.sin(ph)) * 0.05; w.p.body.rotation.z = Math.sin(ph) * 0.06;
    }
    for (let k = 0; k < this.pigeons.length; k++) {
      const p = this.pigeons[k];
      if (p.away) continue;
      const peck = Math.max(0, Math.sin(t * 3 + k * 1.7)) ** 6;
      p.head.position.set(0.09 + peck * 0.03, 0.13 - peck * 0.08, 0);
    }
    // Cars waiting in the bays idle: a faint shake and a puff of exhaust now and then.
    for (let i = 0; i < this.s.bays.length; i++) {
      const b = this.s.bays[i];
      if (!b) continue;
      const o = this.cars[b.v];
      o.body.position.x = Math.sin(t * 47 + b.v) * 0.004;
      if (Math.random() < 0.012) puff(this.group, IDLE_V.set(0, 0.25, o.length / 2 + 0.1).applyQuaternion(o.root.quaternion).add(o.root.position), 0.35);
    }
    for (const [i, b] of this.broken) {
      if (t < b.nextPuff) continue;
      b.nextPuff = t + 0.35 + Math.random() * 0.3;
      const o = this.cars[i];
      puff(this.group, IDLE_V.set(0, 0.55, -o.length * 0.3).applyQuaternion(o.root.quaternion).add(o.root.position), 0.55);
    }
    for (let k = 0; k < this.queue.length; k++) {
      const p = this.queue[k];
      if (!p) continue;
      const ph = t * 2.2 + (this.vq + k) * 1.7;
      p.body.position.y = Math.max(0, Math.sin(ph)) * 0.025;
      p.body.rotation.y = Math.sin(ph * 0.31) * 0.35;
    }
  }

  /** After a loss: the car (still in the lot) the front passenger was waiting for, if any. */
  culprit(): number {
    const want = this.s.queue[this.s.q];
    let best = -1;
    this.level.vehicles.forEach((v, i) => { if (this.s.inLot[i] && v.color === want && (best < 0 || i < best)) best = i; });
    return best;
  }

  /** A pulsing ring under a vehicle, to point it out. */
  highlight(i: number) {
    const o = this.cars[i];
    if (!o) return;
    const mat = new THREE.MeshBasicMaterial({ color: 0xffd34d, transparent: true, depthWrite: false });
    const geo = new THREE.RingGeometry(0.75, 0.95, 40);
    const ring = new THREE.Mesh(geo, mat);
    ring.rotation.x = -Math.PI / 2; ring.position.y = 0.05; ring.scale.set(1, o.length / 1.6, 1);
    o.root.add(ring);
    void tween(3, (k) => { const p = 1 + 0.15 * Math.sin(k * Math.PI * 8); ring.scale.set(p, (o.length / 1.6) * p, 1); mat.opacity = 0.9 * (1 - k * 0.3); }, ease.linear)
      .then(() => { o.root.remove(ring); geo.dispose(); mat.dispose(); });
  }

  /** Where the camera should look and what it must keep in view. */
  focus() { return this.L.focus; }
  /** Where the chapter's landmark stands (for the level-start camera). */
  landmark = new THREE.Vector3();
  landmarkView?: { from: THREE.Vector3; look: THREE.Vector3 };
}

