// collider_calib.js —— 运行时碰撞体自校准（只改内存，不动 .vrm 文件）
//
// 问题：VRM 作者手摆的 springBone 碰撞体经常比真实身体粗一大圈。
//   伊邪那美 hips 半径 11cm，实测髋部只有 7cm —— 裙子被撑成伞，坐下时整块布面鼓起来。
//   不同模型偏大偏小的方向都不一样，手工调每个模型不成立，只能加载时自动重标。
//
// 策略：**只缩不放**。
//   1) 收集"布料顶点"（主导骨落在 springBone 关节上的顶点：头发/裙子/飘带）；
//   2) 对每个碰撞体，找落进它胶囊范围内的布料顶点，量静息时的穿透深度；
//   3) 按穿透深度中位数收缩半径，缩到让布料刚好离开表面（留 4mm 余量）。
//   静息姿态就是作者的意图：裙子该贴着身体，不该陷进去。
//   只缩不放：放大碰撞体正是"裙面被顶大"的成因，不做。
//
// 单位：three-vrm 里碰撞体半径直接和世界空间距离比较（`length - objectRadius - this.radius`），
//   所以 radius 是世界空间的长度，不需要考虑节点缩放。

import * as THREE from 'three';

const ROLE_LIST = [
  'hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
  'leftShoulder', 'rightShoulder', 'leftUpperArm', 'rightUpperArm',
  'leftLowerArm', 'rightLowerArm', 'leftHand', 'rightHand',
  'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg',
  'leftFoot', 'rightFoot',
];

const DEFAULTS = {
  gap: 0.004,        // 收缩后保留的余量（4mm），防止布料贴着碰撞体抖
  minPen: 0.006,     // 穿透中位数小于 6mm 的碰撞体不动
  maxShrink: 0.45,   // 最多缩掉 45%（半径不低于原值 55%）
  minRadius: 0.004,
  sampleStep: 2,
  minVerts: 12,      // 胶囊范围内至少 12 个布料顶点才敢改
  strength: 1,       // 0~1，介于原值和目标值之间
  dryRun: false,
};

const _p = new THREE.Vector3();
const _seg = new THREE.Vector3();
const _zero = new THREE.Vector3();

/** 顶点到线段距离（自带临时向量，避免和外部共用） */
const _tmpSeg = new THREE.Vector3();
function distToSeg(pt, a, b) {
  _tmpSeg.subVectors(b, a);
  const l2 = _tmpSeg.lengthSq();
  if (l2 < 1e-12) return pt.distanceTo(a);
  let t = (pt.x - a.x) * _tmpSeg.x + (pt.y - a.y) * _tmpSeg.y + (pt.z - a.z) * _tmpSeg.z;
  t = Math.max(0, Math.min(1, t / l2));
  return Math.hypot(pt.x - (a.x + _tmpSeg.x * t), pt.y - (a.y + _tmpSeg.y * t), pt.z - (a.z + _tmpSeg.z * t));
}

const pctOf = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)))];

/** 布料顶点：主导骨是 springBone 关节（头发/裙子/飘带）的世界坐标 */
function collectClothPoints(vrm, step) {
  const mgr = vrm.springBoneManager;
  const jointBones = new Set((mgr?.joints ? [...mgr.joints] : []).map((j) => j.bone));
  if (!jointBones.size) return [];
  const out = [];
  vrm.scene.traverse((mesh) => {
    if (!mesh.isSkinnedMesh) return;
    const pos = mesh.geometry?.attributes?.position;
    const si = mesh.geometry?.attributes?.skinIndex;
    const sw = mesh.geometry?.attributes?.skinWeight;
    if (!pos || !si || !sw) return;
    mesh.skeleton?.update?.();
    for (let i = 0; i < pos.count; i += step) {
      let best = -1, bw = 0;
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k);
        if (w > bw) { bw = w; best = si.getComponent(i, k); }
      }
      if (bw < 0.5) continue;
      const bone = mesh.skeleton?.bones?.[best];
      if (!bone || !jointBones.has(bone)) continue;
      _p.fromBufferAttribute(pos, i);
      if (mesh.applyBoneTransform) mesh.applyBoneTransform(i, _p);
      else if (mesh.boneTransform) mesh.boneTransform(i, _p);
      _p.applyMatrix4(mesh.matrixWorld);
      out.push(_p.clone());
    }
  });
  return out;
}

/**
 * 按静息穿透深度收缩 springBone 碰撞体半径。
 * @param {object} vrm
 * @param {object} opts DEFAULTS 覆盖项
 * @returns {{ok:boolean, reason?:string, rows:Array, total:number}}
 */
export function calibrateColliders(vrm, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const mgr = vrm?.springBoneManager;
  if (!mgr || !mgr.colliders?.length) return { ok: false, reason: '没有 springBone 碰撞体', rows: [], total: 0 };

  vrm.scene.updateMatrixWorld(true);

  const roleOf = new Map();
  for (const r of ROLE_LIST) {
    const b = vrm.humanoid?.getRawBoneNode?.(r);
    if (b) roleOf.set(b, r);
  }

  const cloth = collectClothPoints(vrm, o.sampleStep);
  if (!cloth.length) return { ok: false, reason: '没有布料顶点', rows: [], total: 0 };

  const byRole = new Map(); // role -> 统计
  let total = 0;

  for (const c of mgr.colliders) {
    if (!c?.shape || !(c.shape.radius > 0)) continue;
    const host = c.parent;
    const role = host && roleOf.get(host);
    // 只校准"身体"碰撞体。挂在头发/裙骨上的碰撞体是布料自碰撞用的，缩放它会改变发丝层间距
    if (!role) continue;

    c.updateWorldMatrix(true, false);
    const p0 = c.localToWorld((c.shape.offset || _zero).clone());
    const p1 = c.shape.tail ? c.localToWorld(c.shape.tail.clone()) : p0.clone();
    _seg.subVectors(p1, p0);
    const l2 = _seg.lengthSq();
    const cur = c.shape.radius;

    const pen = [];
    const reach = cur; // 只看陷进胶囊内部的点
    for (const p of cloth) {
      let t = 0;
      if (l2 > 1e-12) t = ((p.x - p0.x) * _seg.x + (p.y - p0.y) * _seg.y + (p.z - p0.z) * _seg.z) / l2;
      if (t < -0.08 || t > 1.08) continue;
      const d = distToSeg(p, p0, p1);
      if (d >= reach) continue;
      pen.push(cur - d);
    }
    if (pen.length < o.minVerts) continue;

    pen.sort((a, b) => a - b);
    const med = pctOf(pen, 0.5);
    if (med < o.minPen) continue;

    let shrink = (med - o.gap) * Math.max(0, Math.min(1, o.strength));
    shrink = Math.min(shrink, cur * o.maxShrink);
    const next = Math.max(o.minRadius, cur - shrink);
    if (cur - next < 0.002) continue;
    if (!o.dryRun) c.shape.radius = next;

    total++;
    if (!byRole.has(role)) byRole.set(role, { n: 0, oldSum: 0, newSum: 0, penSum: 0, verts: 0 });
    const a = byRole.get(role);
    a.n++; a.oldSum += cur; a.newSum += next; a.penSum += med; a.verts += pen.length;
  }

  const rows = [...byRole.entries()].map(([role, a]) => ({
    role,
    colliders: a.n,
    oldCm: +(a.oldSum / a.n * 100).toFixed(1),
    newCm: +(a.newSum / a.n * 100).toFixed(1),
    penCm: +(a.penSum / a.n * 100).toFixed(1),
    verts: Math.round(a.verts / a.n),
  })).sort((x, y) => y.colliders - x.colliders);

  return { ok: true, rows, total, clothVerts: cloth.length };
}

/** 一行摘要，方便看日志 */
export function summarizeCalibration(res) {
  if (!res.ok) return `[calib] 跳过：${res.reason}`;
  const parts = res.rows.slice(0, 8).map((r) => `${r.role} ${r.oldCm}→${r.newCm}cm(${r.colliders})`);
  return `[calib] 收缩 ${res.total} 个碰撞体（布料顶点 ${res.clothVerts}）：${parts.join('，') || '无'}`;
}