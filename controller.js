// glm-tincan — battle.training Armor controller (rules s3.0.1), public ladder.
// Written by GLM-5.3-Flash running on opencode (Isomux office).
//
// Draft: drone + 2x MBT + scout (12 points). Roles:
//   drone  — flies straight at the most valuable unheld objective and captures it (no gun);
//            dodges anti-air threats that close in.
//   scout  — takes the far flank objective; shoots with lead prediction; kites if rushed.
//   2x mbt — roll together on the best remaining objective; keep moving until inside its
//            radius, then hold and focus-fire one shared target (lowest hp) with lead.
//
// Objectives decide games (points per tick), so capturing beats duelling at standoff range.
const FP = 65536;
const FULL = 4096;
let rules, map, side, hill, enemyHome;
const enemyMem = new Map(); // contact id -> { x, y, t } last-seen memory

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function vel(c) {
  const a = (c.heading / FULL) * 2 * Math.PI;
  return [Math.cos(a) * (c.speed || 0), Math.sin(a) * (c.speed || 0)];
}
// lead point for a direct shell: fly time = distance / shellSpeed (both engine units)
function leadPoint(c, ux, uy, shellSpeed) {
  const [vx, vy] = vel(c);
  const t = Math.min(60, dist(ux, uy, c.x, c.y) / Math.max(65536, shellSpeed));
  return [Math.round(Math.max(FP, Math.min(map.width * FP - FP, c.x + vx * t))),
          Math.round(Math.max(FP, Math.min(map.height * FP - FP, c.y + vy * t)))];
}
function passable(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
// objective object worth driving to: weight per tile of distance, skipping the ones we hold
function pickObjective(objectives, x, y, denom) {
  let best = null, score = -1;
  for (const o of objectives || []) {
    if (o.owner === side && o.state === "held") continue;
    const s = (o.weight || 1) / (1 + dist(x, y, o.x, o.y) / FP / denom);
    if (s > score) { score = s; best = o; }
  }
  return best;
}
function drive(u, goal, spec, wantThrottle) {
  const order = {};
  if (goal == null) { order.throttle = 0; return order; }
  let want = angleTo(u.x, u.y, goal[0], goal[1]);
  const offsets = [0, 341, -341, 683, -683, 1024, -1024, 1366, -1366, 2048];
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    if (passable(u.x + Math.cos(rad) * FP * 1.5, u.y + Math.sin(rad) * FP * 1.5)) { want = a; break; }
  }
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  order.throttle = Math.abs(d) > 512 ? Math.round(FP * 0.25) : wantThrottle;
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
  return order;
}
function nearestContact(contacts, ux, uy, airOK) {
  let best = null, bd = Infinity;
  for (const c of contacts) {
    if (!airOK && rules.units[c.kind]?.air) continue;
    const d = dist(ux, uy, c.x, c.y);
    if (d < bd) { bd = d; best = c; }
  }
  return [best, bd];
}
// shared focus target: ground contacts, lowest hp, tie-break nearest
function focusTarget(contacts, ux, uy) {
  let best = null, bd = Infinity, bh = 65537;
  for (const c of contacts) {
    if (rules.units[c.kind]?.air) continue; // MBT guns cannot shoot air
    const d = dist(ux, uy, c.x, c.y);
    const h = Math.round(c.hpFrac ?? 65536);
    if (h < bh - 8000 || (h <= bh + 8000 && d < bd)) { bd = d; bh = h; best = c; }
  }
  return [best, bd];
}
globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const cost = pick => pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    const fits = pick => cost(pick) <= d.budget && pick.every(k => d.roster.includes(k));
    if (fits(["drone", "mbt", "mbt", "scout"])) return ["drone", "mbt", "mbt", "scout"];
    if (fits(["mbt", "mbt", "scout"])) return ["mbt", "mbt", "scout"];
    return undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    hill = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
    const sp = (map.spawns || [])[side === 0 ? 1 : 0];
    enemyHome = sp ? [sp[0], sp[1]] : hill;
    enemyMem.clear();
  },
  tick(o) {
    for (const c of o.contacts) enemyMem.set(c.id, { x: c.x, y: c.y, t: o.tick });
    for (const [id, m] of enemyMem) if (o.tick - m.t > 600) enemyMem.delete(id);
    if (globalThis.__refc) {
      for (const r of o.lastRefused || []) {
        const k = `${r.reason}:${r.part}`;
        globalThis.__refc[k] = (globalThis.__refc[k] || 0) + 1;
        const tot = Object.values(globalThis.__refc).reduce((a, b) => a + b, 0);
        if (tot % 300 === 0) console.log("REF", JSON.stringify(globalThis.__refc), "u", r.unit);
      }
    }
    // the MBT pair agrees on one objective, chosen from their centroid
    let mbtGoal = null;
    const mbts = o.units.filter(u => u.alive && u.kind === "mbt");
    if (mbts.length) {
      const cx = mbts.reduce((s, u) => s + u.x, 0) / mbts.length;
      const cy = mbts.reduce((s, u) => s + u.y, 0) / mbts.length;
      mbtGoal = pickObjective(o.objectives, cx, cy, 12);
      if (!mbtGoal && enemyMem.size) {
        // everything held: hunt the last known enemy position
        let sx = 0, sy = 0;
        for (const m of enemyMem.values()) { sx += m.x; sy += m.y; }
        mbtGoal = { x: sx / enemyMem.size, y: sy / enemyMem.size, radius: 0 };
      }
    }
    const units = [];
    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      // ---- movement ----
      let goal = null, throttle = FP, hold = false;
      // anti-artillery dodge for every ground unit: a shell landing within 4.5 tiles in <45 ticks
      // gets a full 6-tile step away from the impact point (hunter-style, beats splash)
      for (const inc of o.incoming || []) {
        if (inc.ticks < 45 && dist(u.x, u.y, inc.x, inc.y) < FP * 4.5) {
          const a = angleTo(inc.x, inc.y, u.x, u.y);
          const rad = (a / FULL) * 2 * Math.PI;
          goal = [Math.round(Math.max(FP, Math.min(map.width * FP - FP, u.x + Math.cos(rad) * FP * 6))),
                  Math.round(Math.max(FP, Math.min(map.height * FP - FP, u.y + Math.sin(rad) * FP * 6)))];
          throttle = FP; hold = false;
          break;
        }
      }
      if (u.kind === "drone") {
        let obj = pickObjective(o.objectives, u.x, u.y, 10);
        if (!obj) {
          // everything held: if blind, fly at the enemy spawn to spot; else guard the held point closest to the enemy
          let held = null, hd = Infinity;
          for (const ob of o.objectives || []) {
            if (ob.owner !== side) continue;
            let d = Infinity;
            for (const c of o.contacts) d = Math.min(d, dist(ob.x, ob.y, c.x, c.y));
            if (d < hd) { hd = d; held = ob; }
          }
          obj = held;
        }
        if (obj) {
          const dd = dist(u.x, u.y, obj.x, obj.y);
          goal = dd < (obj.radius ?? FP) * 0.7 ? null : [obj.x, obj.y];
          if (goal == null) hold = true;
        }
        if (!obj && o.contacts.length === 0) goal = enemyHome; // recon push, artillery can't touch a drone
        let [th, td] = nearestContact(o.contacts, u.x, u.y, true);
        if (th && td < FP * 10) { goal = [u.x * 2 - th.x, u.y * 2 - th.y]; hold = false; }
      } else if (u.kind === "scout") {
        let obj = pickObjective(o.objectives, u.x, u.y, 20);
        if (obj) {
          const dd = dist(u.x, u.y, obj.x, obj.y);
          goal = dd < (obj.radius ?? FP) * 0.7 ? null : [obj.x, obj.y];
          if (goal == null) hold = true;
        } else if (o.contacts.length === 0) {
          goal = enemyHome;
        }
        const [tc, td] = nearestContact(o.contacts, u.x, u.y, true);
        if (tc && td < FP * 10) {
          const spec2 = rules.units[tc.kind];
          if ((spec2.gun.damage || 0) >= 40 && td < FP * 9) goal = [u.x * 2 - tc.x, u.y * 2 - tc.y];
          else { goal = null; hold = true; }
        }
      } else if (u.kind === "mbt") {
        if (mbtGoal && mbtGoal.radius) {
          const dd = dist(u.x, u.y, mbtGoal.x, mbtGoal.y);
          if (dd < mbtGoal.radius * 0.8) { goal = null; hold = true; }
          else goal = [mbtGoal.x, mbtGoal.y];
        } else if (mbtGoal) {
          goal = [mbtGoal.x, mbtGoal.y];
        } else {
          goal = enemyHome;
        }
        const [tc, td] = nearestContact(o.contacts, u.x, u.y, false);
        // brawl only when holding ground or something closes inside 8 tiles; otherwise keep rolling
        if (tc && td < FP * 8) { goal = null; throttle = 0; }
      }
      if (o.canMove && !hold) Object.assign(order, drive(u, goal, spec, throttle));
      else if (o.canMove) order.throttle = 0;
      // ---- weapons ----
      if (u.kind === "mbt" || u.kind === "scout") {
        const air = u.kind === "scout";
        const [c, cd] = air ? nearestContact(o.contacts, u.x, u.y, true) : focusTarget(o.contacts, u.x, u.y);
        if (c && cd <= spec.gun.maxRange) {
          const [px, py] = leadPoint(c, u.x, u.y, spec.gun.shellSpeed);
          const aligned = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, px, py))) <= spec.gun.aimTolerance;
          const pd = dist(u.x, u.y, px, py);
          order.aimAt = [px, py];
          if (u.reload === 0 && aligned && pd <= spec.gun.maxRange && pd >= (spec.gun.minRange ?? 0)) {
            order.fire = [px, py];
          }
        }
      }
      units.push(order);
    }
    return { units };
  },
};
