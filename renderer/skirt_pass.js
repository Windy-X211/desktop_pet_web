// skirt_pass.js —— 裙摆专用解算（接管裙链，springbone 只留头发/飘带）
//
// 为什么要自己算：
//   three-vrm 的弹簧只对"关节"积分，碰撞是**径向硬置位**——布料一旦陷进胶囊，
//   一帧就被沿半径推到球面上，方向由陷入位置随机决定。裙子于是不是"绕到一边"，
//   而是整片被顶上/撑大。镇海前后两片长布各 5 个关节却带 3800 个顶点，
//   一次硬置位等于把整片布平移，看上去就是"直接往上顶、还被扯得很大"。
//
// 这套解算做的事：
//   1) 链式 Verlet 积分（重力 + 阻尼），固定子步 120Hz，帧率无关；
//   2) 每步重新约束"相邻关节间距 = 静息长度"——布不会被拉长；
//   3) 碰撞推离**默认只走水平方向**（verticalPush 0.15）——腿抬起来时布绕到一边，
//      而不是被顶到腿上方；单步推离量有上限，不会一帧暴涨；带摩擦，不在腿上打滑；
//   4) 末端加重：越靠下摆的关节重力权重越大，被顶起来能自己落回去。
//
// 只接管几何上判定为"裙"的链（根部在胯以下、整体朝下）。胸部布、头发仍归 three-vrm。
// 开关：settings.skirtPass。

import * as THREE from 'three';

const ROLE_LIST = [
  'hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
  'leftShoulder', 'rightShoulder', 'leftUpperArm', 'rightUpperArm',
  'leftLowerArm', 'rightLowerArm', 'leftHand', 'rightHand',
  'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg',
  'leftFoot', 'rightFoot',
];

export const SKIRT_DEFAULTS = {
  gravity: -9.8,
  drag: 0.16,           // 每子步速度衰减
  subStepHz: 100,
  maxSubSteps: 2,
  iterations: 2,        // 链长 + 碰撞 交替迭代次数（性能敏感）
  verticalPush: 0.15,   // 碰撞推离保留多少竖直分量；0 = 纯水平（布绕到一边）
  pushLimit: 0.03,      // 单个子步最大推离量（米）
  friction: 0.25,       // 0 = 推完贴回去，1 = 完全不动
  tipGravity: 0.75,     // 末端额外重力权重
  maxJoints: 160,       // 最多接管多少关节，超了就停（性能保护）
};

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _p0 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _zero = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _q3 = new THREE.Quaternion();

/** p 到线段 a-b 的最近点，写进 out */
function closestOnSeg(p, a, b, out) {
  _v3.subVectors(b, a);
  const l2 = _v3.lengthSq();
  if (l2 < 1e-12) return out.copy(a);
  let t = (p.x - a.x) * _v3.x + (p.y - a.y) * _v3.y + (p.z - a.z) * _v3.z;
  t = Math.max(0, Math.min(1, t / l2));
  return out.copy(a).addScaledVector(_v3, t);
}

export function createSkirtPass() {
  let vrmRef = null;
  let chains = [];
  let colliders = [];
  let opts = { ...SKIRT_DEFAULTS };
  let acc = 0;
  let enabled = true;
  let yLimit = 1.2;
  // 每帧只算一次的世界空间胶囊缓存（热循环里只做标量运算，不再碰 Vector3/matrixWorld）
  const capsWorld = [];
  let capCount = 0;

  /* ---------- 挂载：筛出裙链与身体碰撞体 ---------- */
  function attach(vrm, options = {}) {
    opts = { ...SKIRT_DEFAULTS, ...options };
    vrmRef = vrm;
    chains = [];
    colliders = [];
    acc = 0;
    if (!vrm?.springBoneManager) return { ok: false, reason: 'no springBoneManager' };

    vrm.scene.updateMatrixWorld(true);

    const roleOf = new Map();
    for (const r of ROLE_LIST) {
      const b = vrm.humanoid?.getRawBoneNode?.(r);
      if (b) roleOf.set(b, r);
    }
    const hips = vrm.humanoid?.getRawBoneNode?.('hips');
    const hipsY = hips ? hips.getWorldPosition(new THREE.Vector3()).y : 0.9;
    yLimit = hipsY + 0.05;   // 腰部以上的布不参与这套解算

    // 裙子只会碰到腰以下这几处，手臂/手指碰撞体全部剔除，热循环少一大半
const SKIRT_ROLES = new Set(['hips', 'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg', 'leftFoot', 'rightFoot']);

for (const c of vrm.springBoneManager.colliders || []) {
      if (!c?.parent) continue;
      if (!SKIRT_ROLES.has(roleOf.get(c.parent))) continue;   // 非腰腿碰撞体、布料自碰撞体都不参与
      if (!(c.shape?.radius > 0)) continue;
      colliders.push({ obj: c, r: c.shape.radius });
    }

    const mgr = vrm.springBoneManager;
    const joints = [...mgr.joints];
    const boneSet = new Set(joints.map((j) => j.bone));
    let jointCount = 0;

    for (const j of joints) {
      const root = j.bone;
      if (root.parent && boneSet.has(root.parent)) continue;   // 只从链首开始

      const bones = [];
      let cur = root, guard = 0;
      while (cur && boneSet.has(cur) && guard++ < 64) {
        bones.push(cur);
        cur = cur.children?.[0];
      }

      // 几何判定"裙"：根部在胯部附近或以下，且整体朝下
      const pRoot = bones[0].getWorldPosition(new THREE.Vector3());
      if (pRoot.y > hipsY + 0.25) continue;                    // 胸、头、头发
      const pLast = bones[bones.length - 1].getWorldPosition(new THREE.Vector3());
      const span = pRoot.distanceTo(pLast);
      const drop = pRoot.y - pLast.y;
      if (bones.length === 1) {
        const child = bones[0].children?.find((c) => c.isBone);
        if (!child) continue;
        const d = child.getWorldPosition(new THREE.Vector3()).sub(pRoot);
        if (d.y > -0.5 * d.length()) continue;
      } else if (span > 1e-4 && drop < 0.25 * span) continue;

      const restLen = [];
      const restDirLocal = [];
      // 静息长度直接量"相邻链关节的世界距离"——由骨架层级决定，绝对可靠；
      // 局部子偏移只用来算"该骨转到哪个朝向"，最后一段没有下一个关节，就不参与
      const wpos = bones.map((b) => b.getWorldPosition(new THREE.Vector3()));
      for (let i = 1; i < bones.length; i++) {
        const len = wpos[i].distanceTo(wpos[i - 1]);
        if (!(len > 1e-5)) break;
        restLen[i] = len;
        const local = bones[i].position.clone();
        if (local.lengthSq() < 1e-10) break;
        restDirLocal[i - 1] = local.normalize();
      }
      if (!restLen.length) continue;

      const origins = wpos.map((p) => p.clone());
      chains.push({ bones, restLen, restDirLocal, origins, prev: origins.map((p) => p.clone()), n: bones.length });
      jointCount += bones.length;
      if (jointCount > opts.maxJoints) break;
    }

    return { ok: chains.length > 0, chains: chains.length, joints: jointCount, colliders: colliders.length };
  }

  /* ---------- 单个子步 ---------- */
  function substep(dt) {
    const w = 1 - Math.min(0.95, opts.drag);
    const g = opts.gravity;

    for (const ch of chains) {
      // 1) Verlet 积分，末端重力加权
      for (let i = 1; i < ch.n; i++) {
        const p = ch.origins[i], pv = ch.prev[i];
        const wg = 1 + opts.tipGravity * (i / Math.max(1, ch.n - 1));
        const nx = p.x + (p.x - pv.x) * w;
        const ny = p.y + (p.y - pv.y) * w + g * wg * dt * dt;
        const nz = p.z + (p.z - pv.z) * w;
        pv.copy(p);
        p.set(nx, ny, nz);
      }
    }

    for (let it = 0; it < opts.iterations; it++) {
      // 2) 链长约束
      for (const ch of chains) {
        for (let i = 1; i < ch.n; i++) {
          const a = ch.origins[i - 1], b = ch.origins[i], len = ch.restLen[i];
          if (!(len > 0)) continue;
          _v1.subVectors(b, a);
          const d = _v1.length();
          if (d < 1e-6) _v1.set(0, -1, 0);
          else _v1.multiplyScalar(1 / d);
          b.copy(a).addScaledVector(_v1, len);
        }
      }
      // 3) 碰撞推离（只用每帧缓存好的标量胶囊）
      for (const ch of chains) {
        for (let i = 1; i < ch.n; i++) {
          const p = ch.origins[i];
          if (p.y > yLimit) continue;             // 腰以上的布不管
          for (let k = 0; k < capCount; k++) {
            const cap = capsWorld[k];
            let t = 0;
            if (cap.l2 > 1e-12) {
              t = ((p.x - cap.x0) * cap.ex + (p.y - cap.y0) * cap.ey + (p.z - cap.z0) * cap.ez) / cap.l2;
              t = t < 0 ? 0 : (t > 1 ? 1 : t);
            }
            let nx = p.x - (cap.x0 + cap.ex * t);
            let ny = p.y - (cap.y0 + cap.ey * t);
            let nz = p.z - (cap.z0 + cap.ez * t);
            const d2 = nx * nx + ny * ny + nz * nz;
            if (d2 >= cap.r2) continue;
            const dist = Math.sqrt(d2);
            const need = Math.min(cap.r - dist, opts.pushLimit);
            if (dist > 1e-4) {
              const inv = 1 / dist;
              nx *= inv; ny *= inv; nz *= inv;
            } else {
              // 退化：布正压在轴上，取与轴垂直的稳定方向，否则会被判成"往下推"而永远出不来
              const al = Math.sqrt(cap.l2) || 1;
              nx = cap.ey / al; ny = -cap.ex / al; nz = 0;
              const l0 = Math.hypot(nx, ny);
              if (l0 < 1e-4) { nx = 1; ny = 0; nz = 0; } else { nx /= l0; ny /= l0; }
            }
            ny *= opts.verticalPush;                // 竖直分量压低：绕开腿而不是被顶起
            let L = Math.sqrt(nx * nx + ny * ny + nz * nz);
            if (L < 1e-4) { nx = 0; ny = -1; nz = 0; L = 1; }
            const s = need * (1 - opts.friction) / L;
            p.x += nx * s; p.y += ny * s; p.z += nz * s;
          }
        }
      }
    }
  }

  const stats = { rotations: 0, maxAngleDeg: 0 };

  /* ---------- 位置 → 骨骼旋转 ---------- */
  function writeBack() {
    for (const ch of chains) {
      for (let i = 0; i < ch.n; i++) {
        const bone = ch.bones[i];
        const dirLocal = ch.restDirLocal[i];
        if (!dirLocal) continue;
        const head = ch.origins[i];
        const next = i + 1 < ch.n ? ch.origins[i + 1] : null;
        const worldDir = _v1.subVectors(next || head, next ? head : (ch.origins[i - 1] || head));
        if (worldDir.lengthSq() < 1e-10) continue;
        worldDir.normalize();
        if (!next) {
          // 末端没有子骨：沿用上一段方向，不必再转
          continue;
        }
        bone.getWorldQuaternion(_q1);
        const curDir = _v2.copy(dirLocal).applyQuaternion(_q1);
        const q = _q3.setFromUnitVectors(curDir.normalize(), worldDir);   // _q3 暂存
        const delta = new THREE.Quaternion(_q3.x, _q3.y, _q3.z, _q3.w);
        const pq = bone.parent.getWorldQuaternion(_q2);
        bone.quaternion.premultiply(_q3.copy(pq).invert().multiply(delta).multiply(pq)).normalize();
        stats.rotations++;
        stats.maxAngleDeg = Math.max(stats.maxAngleDeg, THREE.MathUtils.radToDeg(delta.angleTo(new THREE.Quaternion())));
        // 只刷新自己这条矩阵（父级已在上一层更新过），不要递归整棵子树
        bone.updateWorldMatrix(true, false);
      }
    }
  }

  /* ---------- 每帧入口 ---------- */
  function update(dt, useEnabled = true) {
    if (!vrmRef || !chains.length || !enabled || !useEnabled) return 0;

    // 胶囊世界坐标：每帧一次，之后热循环里只有标量运算
    capCount = 0;
    for (const c of colliders) {
      const obj = c.obj;
      if (!obj?.shape) continue;
      obj.updateWorldMatrix(true, false);
      _p0.copy(obj.shape.offset || _zero);
      obj.localToWorld(_p0);
      let x1 = _p0.x, y1 = _p0.y, z1 = _p0.z;
      if (obj.shape.tail) {
        _p1.copy(obj.shape.tail);
        obj.localToWorld(_p1);
        x1 = _p1.x; y1 = _p1.y; z1 = _p1.z;
      }
      let cap = capsWorld[capCount];
      if (!cap) cap = capsWorld[capCount] = {};
      cap.x0 = _p0.x; cap.y0 = _p0.y; cap.z0 = _p0.z;
      cap.ex = x1 - _p0.x; cap.ey = y1 - _p0.y; cap.ez = z1 - _p0.z;
      cap.l2 = cap.ex * cap.ex + cap.ey * cap.ey + cap.ez * cap.ez;
      cap.r = c.r;
      cap.r2 = c.r * c.r;
      capCount++;
    }

    for (const ch of chains) {
      ch.prev[0].copy(ch.origins[0]);
      ch.origins[0].setFromMatrixPosition(ch.bones[0].matrixWorld);
    }
    const step = 1 / opts.subStepHz;
    acc = Math.min(acc + dt, step * opts.maxSubSteps);
    let n = 0;
    while (acc >= step && n < opts.maxSubSteps) {
      substep(step);
      acc -= step;
      n++;
    }
    if (n) writeBack();
    return n;
  }

  return {
    attach,
    update,
    get bones() { return new Set(chains.flatMap((c) => c.bones)); },
    get stats() { return { ...stats }; },
    resetStats() { stats.rotations = 0; stats.maxAngleDeg = 0; },
    get info() { return { chains: chains.length, joints: chains.reduce((s, c) => s + c.n, 0), colliders: colliders.length }; },
    get debug() {
      return chains.slice(0, 2).map((c) => ({
        root: c.bones[0].name, n: c.n,
        origins: c.origins.map((v) => [+v.y.toFixed(4), +v.z.toFixed(4)]),
        bones: c.bones.map((b) => [+b.getWorldPosition(new THREE.Vector3()).y.toFixed(4)]),
      }));
    },
    setEnabled(v) { enabled = !!v; },
    setOptions(o) { opts = { ...opts, ...o }; },
    reset() { acc = 0; for (const ch of chains) ch.prev.forEach((p, i) => p.copy(ch.origins[i])); },
  };
}