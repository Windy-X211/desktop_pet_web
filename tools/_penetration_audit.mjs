#!/usr/bin/env node
/**
 * tools/_penetration_audit.mjs  —— 穿模审计器 v0.3（只读）
 *
 * 纯 Node 下的几何体检，不需要 Electron / WebGL。核心不是"数穿模顶点"，而是分清两种失败：
 *
 *   ① 覆盖失败（uncovered）：布料穿进了身体，但那块身体的碰撞体**根本没挂在这条链上**
 *      —— 补碰撞体就能解决，属数据问题；
 *   ② 求解失败（covered）  ：碰撞体挂了、也测到了，但布料还是穿过去了
 *      —— 单点单次迭代 / 无自碰撞 / 步长太大，属算法问题。
 *
 * 身体体积以 VRM 自带碰撞体为准（作者摆的位置就是"肉身"），对没有碰撞体的部位（肩、脚等）
 * 用蒙皮顶点 PCA 拟合的胶囊补位，并标注来源。
 *
 * 用法：
 *   node tools/_penetration_audit.mjs --model "E:\vrm模型\涂山小玉1.02.vrm"
 *   node tools/_penetration_audit.mjs --dir "E:\vrm模型" --out tools/_audit
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { calibrateColliders } from '../renderer/collider_calib.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D2R = Math.PI / 180;
const PEN_EPS = 0.004;

/* ============================ 1. GLB ============================ */

function parseGLB(buf) {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('不是 GLB/VRM');
  let off = 12, json = null, bin = null;
  while (off < buf.byteLength) {
    const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
    const d = buf.slice(off + 8, off + 8 + len);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(d));
    else if (type === 0x004e4942) bin = d;
    off += 8 + len;
  }
  return { json, bin };
}

function buildGLB(json, bin) {
  const s = JSON.stringify(json), sl = Buffer.byteLength(s), sp = (4 - (sl % 4)) % 4;
  const bl = bin ? bin.byteLength : 0, bp = (4 - (bl % 4)) % 4;
  const total = 12 + 8 + sl + sp + (bin ? 8 + bl + bp : 0);
  const o = Buffer.alloc(total);
  let p = 0;
  o.writeUInt32LE(0x46546c67, p); p += 4;
  o.writeUInt32LE(2, p); p += 4;
  o.writeUInt32LE(total, p); p += 4;
  o.writeUInt32LE(sl + sp, p); p += 4;
  o.writeUInt32LE(0x4e4f534a, p); p += 4;
  o.write(s, p, 'utf8');
  for (let i = 0; i < sp; i++) o.write(' ', p + sl + i, 'utf8');
  p += sl + sp;
  if (bin) {
    o.writeUInt32LE(bl + bp, p); p += 4;
    o.writeUInt32LE(0x004e4942, p); p += 4;
    Buffer.from(bin).copy(o, p);
  }
  return o;
}

function stripTextures(json) {
  const j = JSON.parse(JSON.stringify(json));
  delete j.images; delete j.samplers; delete j.textures;
  for (const m of j.materials || []) {
    delete m.pbrMetallicRoughness?.baseColorTexture;
    delete m.pbrMetallicRoughness?.metallicRoughnessTexture;
    delete m.normalTexture; delete m.occlusionTexture; delete m.emissiveTexture;
    delete m.extensions;
  }
  if (j.extensions?.VRM?.materialProperties) delete j.extensions.VRM.materialProperties;
  for (const e of Object.values(j.extensions || {})) if (Array.isArray(e?.textures)) delete e.textures;
  return j;
}

/* ============================ 2. 数学 ============================ */

function covariance3(pts) {
  const c = new THREE.Vector3();
  for (const p of pts) c.add(p);
  c.multiplyScalar(1 / pts.length);
  const m = new Float64Array(9);
  for (const p of pts) {
    const x = p.x - c.x, y = p.y - c.y, z = p.z - c.z;
    m[0] += x * x; m[1] += x * y; m[2] += x * z;
    m[3] += y * x; m[4] += y * y; m[5] += y * z;
    m[6] += z * x; m[7] += z * y; m[8] += z * z;
  }
  for (let i = 0; i < 9; i++) m[i] /= pts.length;
  return { mean: c, cov: m };
}

function principalAxis(cov, iters = 60) {
  let v = new THREE.Vector3(1, 0.2, 0.1).normalize();
  for (let k = 0; k < iters; k++) {
    const n = new THREE.Vector3(
      cov[0] * v.x + cov[1] * v.y + cov[2] * v.z,
      cov[3] * v.x + cov[4] * v.y + cov[5] * v.z,
      cov[6] * v.x + cov[7] * v.y + cov[8] * v.z
    );
    if (n.lengthSq() < 1e-20) break;
    v = n.normalize();
  }
  return v;
}

const pct = (a, p) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((s.length - 1) * p)))];
};

function distSeg(pt, a, b, tmp) {
  tmp.subVectors(b, a);
  const l2 = tmp.lengthSq();
  if (l2 < 1e-12) return pt.distanceTo(a);
  let t = (pt.x - a.x) * tmp.x + (pt.y - a.y) * tmp.y + (pt.z - a.z) * tmp.z;
  t = Math.max(0, Math.min(1, t / l2));
  return Math.hypot(pt.x - (a.x + tmp.x * t), pt.y - (a.y + tmp.y * t), pt.z - (a.z + tmp.z * t));
}

/* ============================ 3. 加载 ============================ */

function loadVRM(file) {
  return new Promise((resolve, reject) => {
    const buf = fs.readFileSync(file);
    const { json, bin } = parseGLB(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    const glb = buildGLB(stripTextures(json), bin);
    const loader = new GLTFLoader();
    loader.register((p) => new VRMLoaderPlugin(p));
    loader.parse(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength), '', (gltf) => {
      const vrm = gltf.userData.vrm;
      if (!vrm) return reject(new Error('没有解析出 VRM'));
      if (vrm.meta?.metaVersion === '0') VRMUtils.rotateVRM0(vrm);
      vrm.scene.updateMatrixWorld(true);
      resolve(vrm);
    }, reject);
  });
}

/* ============================ 4. 顶点 ============================ */

const _v = new THREE.Vector3();

function collectMeshes(vrm) {
  const out = [];
  vrm.scene.traverse((o) => {
    if (o.isSkinnedMesh && o.geometry?.attributes?.position && o.geometry.attributes.skinIndex) out.push(o);
  });
  return out;
}

function skinnedWorld(mesh, i, out) {
  out.fromBufferAttribute(mesh.geometry.attributes.position, i);
  if (mesh.applyBoneTransform) mesh.applyBoneTransform(i, out);
  else if (mesh.boneTransform) mesh.boneTransform(i, out);
  return out.applyMatrix4(mesh.matrixWorld);
}

function dominantBoneIndex(mesh, i) {
  const si = mesh.geometry.attributes.skinIndex, sw = mesh.geometry.attributes.skinWeight;
  let best = -1, bw = 0;
  for (let k = 0; k < 4; k++) {
    const w = sw.getComponent(i, k);
    if (w > bw) { bw = w; best = si.getComponent(i, k); }
  }
  return { boneIndex: best, weight: bw };
}

/* ============================ 5. 身体代理 ============================ */

const ROLE_LIST = [
  'hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
  'leftShoulder', 'rightShoulder', 'leftUpperArm', 'rightUpperArm',
  'leftLowerArm', 'rightLowerArm', 'leftHand', 'rightHand',
  'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg',
  'leftFoot', 'rightFoot',
];

/** 从 VRM 自带的 collider 构建身体代理（世界空间实时求值） */
function buildVRMColliders(vrm, roleOf, joints) {
  // 布料子树：关节自身 + 后代；以及关节的所有祖先（如头发挂点）
  const clothSet = new Set();
  for (const j of joints) j.bone.traverse((o) => clothSet.add(o));
  const ancestors = new Set();
  for (const j of joints) { let p = j.bone.parent; while (p) { ancestors.add(p); p = p.parent; } }

  const CLOTH_NAME = /hair|dress|cloth|ribbon|tail|xiu[LR]|skirt|sleeve|髪|裙|发|丝带|尾/i;
  const list = [];
  for (const c of vrm.springBoneManager?.colliders || []) {
    const host = c.parent;
    // 只把"身体"上的碰撞体当肉身：映射到人形骨的一律算身体；
    // 否则按名字/子树排除布料挂点（部分模型有同名重复节点，只能靠名字兜底）
    if (host && !roleOf.has(host)) {
      if (clothSet.has(host) || ancestors.has(host) || CLOTH_NAME.test(host.name)) continue;
    }
    list.push({ obj: c, shape: c.shape, host, role: roleOf.get(host) || host?.name || '?' });
  }
  return list;
}

/** 用蒙皮顶点 PCA 拟合的胶囊（补 VRM 碰撞体没覆盖的部位） */
function fitCapsules(meshes, skipBones, roleOf, minVerts = 18) {
  const byBone = new Map();
  for (const mesh of meshes) {
    const pos = mesh.geometry.attributes.position;
    const bones = mesh.skeleton.bones;
    const step = pos.count > 60000 ? 3 : 1;
    for (let i = 0; i < pos.count; i += step) {
      const { boneIndex } = dominantBoneIndex(mesh, i);
      const bone = bones[boneIndex];
      if (!bone || skipBones.has(bone)) continue;
      skinnedWorld(mesh, i, _v);
      const local = bone.worldToLocal(_v.clone());
      if (!byBone.has(bone)) byBone.set(bone, []);
      byBone.get(bone).push(local);
    }
  }
  const out = [];
  for (const [bone, pts] of byBone) {
    if (pts.length < minVerts) continue;
    const { mean, cov } = covariance3(pts);
    const axis = principalAxis(cov);
    const proj = [], perp = [];
    for (const p of pts) {
      const d = new THREE.Vector3().subVectors(p, mean);
      const t = d.dot(axis);
      proj.push(t); perp.push(d.addScaledVector(axis, -t).length());
    }
    const tMin = pct(proj, 0.02), tMax = pct(proj, 0.98);
    if (tMax - tMin < 1e-4) continue;
    const SEG = 3;
    for (let s = 0; s < SEG; s++) {
      const a = tMin + (tMax - tMin) * (s / SEG);
      const b = tMin + (tMax - tMin) * ((s + 1) / SEG);
      const rs = [];
      for (let k = 0; k < pts.length; k++) if (proj[k] >= a && proj[k] <= b) rs.push(perp[k]);
      if (rs.length < 5) continue;
      out.push({
        bone, role: roleOf.get(bone) || bone.name,
        p0: mean.clone().addScaledVector(axis, a),
        p1: mean.clone().addScaledVector(axis, b),
        rCore: Math.max(0.004, pct(rs, 0.55)),
        rOuter: Math.max(0.004, pct(rs, 0.90)),
        verts: rs.length,
      });
    }
  }
  return out;
}

/* ============================ 6. spring 清单 ============================ */

function springInfo(vrm, roleOf) {
  const sm = vrm.springBoneManager;
  if (!sm) return { joints: [], chains: [], jointCount: 0, chainCount: 0, colliderCount: 0 };
  const joints = [...sm.joints];
  const boneSet = new Set(joints.map((j) => j.bone));
  const chains = [];
  for (const j of joints) {
    if (j.bone.parent && boneSet.has(j.bone.parent)) continue;
    const chainJoints = [];
    let cur = j.bone;
    const seen = new Set();
    while (cur && boneSet.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      const jj = joints.find((x) => x.bone === cur);
      if (jj) chainJoints.push(jj);
      cur = cur.children?.[0];
    }
    const groups = new Set();
    const hosts = new Set();
    for (const jj of chainJoints) {
      for (const g of jj.colliderGroups || []) {
        groups.add(g);
        for (const c of g.colliders || []) hosts.add(roleOf.get(c.parent) || c.parent?.name || '?');
      }
    }
    chains.push({
      root: j.bone.name,
      length: chainJoints.length,
      role: roleOf.get(j.bone) || '',
      colliderGroups: groups.size,
      hostRoles: [...hosts].sort(),
    });
  }
  return { joints, chains, jointCount: joints.length, chainCount: chains.length, colliderCount: (sm.colliders || []).length };
}

/* ============================ 7. 布料 ============================ */

function classifyCloth(vrm, meshes, jointMap) {
  const h = vrm.humanoid;
  const headY = h.getRawBoneNode('head')?.getWorldPosition(new THREE.Vector3()).y ?? 1.4;
  const hipsY = h.getRawBoneNode('hips')?.getWorldPosition(new THREE.Vector3()).y ?? 0.9;
  const g = { hair: [], skirt: [], other: [] };
  meshes.forEach((mesh, mi) => {
    const pos = mesh.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const { boneIndex, weight } = dominantBoneIndex(mesh, i);
      if (weight < 0.5) continue;
      const bone = mesh.skeleton.bones[boneIndex];
      const joint = bone && jointMap.get(bone);
      if (!joint) continue;
      const w = skinnedWorld(mesh, i, _v);
      const kind = w.y > headY - 0.12 ? 'hair' : (w.y < hipsY + 0.25 ? 'skirt' : 'other');
      g[kind].push({ mi, vi: i, joint, bone });
    }
  });
  return g;
}

/* ============================ 8. 姿态 ============================ */

function makeFrames(vrm) {
  const P = (n) => vrm.humanoid.getRawBoneNode(n);
  const up = new THREE.Vector3(0, 1, 0);
  const L = P('leftUpperLeg'), R = P('rightUpperLeg');
  const right = (L && R)
    ? new THREE.Vector3().subVectors(R.getWorldPosition(new THREE.Vector3()), L.getWorldPosition(new THREE.Vector3())).normalize()
    : new THREE.Vector3(1, 0, 0);
  const forward = new THREE.Vector3().crossVectors(right, up).normalize();
  const foot = P('leftFoot'), toe = P('leftToes');
  if (foot && toe) {
    const d = new THREE.Vector3().subVectors(toe.getWorldPosition(new THREE.Vector3()), foot.getWorldPosition(new THREE.Vector3()));
    if (d.dot(forward) < 0) forward.negate();
  }
  return { right, up, forward };
}

function rotateWorld(bone, axis, deg) {
  if (!bone) return;
  const pq = bone.parent.getWorldQuaternion(new THREE.Quaternion());
  const q = new THREE.Quaternion().setFromAxisAngle(axis, deg * D2R);
  bone.quaternion.premultiply(pq.clone().invert().multiply(q).multiply(pq)).normalize();
  bone.updateWorldMatrix(true, true);
}

function buildPoses(f) {
  const flex = f.right.clone(), lat = f.up.clone(), tw = f.forward.clone();
  return [
    { name: 'rest 静息', ops: [] },
    { name: 'walk 行走前摆45°', ops: [['leftUpperLeg', flex, -45], ['rightUpperLeg', flex, 45]] },
    { name: 'sit 屈髋90°直腿', ops: [['leftUpperLeg', flex, -90], ['rightUpperLeg', flex, -90]] },
    { name: 'sit 屈髋+屈膝90°', ops: [['leftUpperLeg', flex, -90], ['rightUpperLeg', flex, -90], ['leftLowerLeg', flex, 90], ['rightLowerLeg', flex, 90]] },
    { name: 'cross 双腿内收交叉', ops: [['leftUpperLeg', lat, -18], ['rightUpperLeg', lat, -18], ['leftUpperLeg', flex, -20], ['rightUpperLeg', flex, -20]] },
    { name: 'kneeUp 高抬膝110°', ops: [['leftUpperLeg', flex, -110], ['leftLowerLeg', flex, 100]] },
    { name: 'armsCross 双臂抱胸', ops: [['leftUpperArm', flex, -55], ['leftUpperArm', lat, -35], ['rightUpperArm', flex, -55], ['rightUpperArm', lat, 35]] },
    { name: 'headDown 低头35°+转头40°', ops: [['head', flex, -35], ['head', lat, 40], ['neck', flex, -12]] },
    { name: 'twist 扭转30°+屈髋60°', ops: [['spine', tw, 20], ['chest', tw, 10], ['leftUpperLeg', flex, -60], ['rightUpperLeg', flex, 30]] },
  ];
}

/* ============================ 9. 测量 ============================ */

function measureWorld(vrm, vrmColliders, fitted, roleBone) {
  vrm.scene.updateMatrixWorld(true);
  const items = [];
  for (const c of vrmColliders) {
    c.obj.updateWorldMatrix(true, false);
    const off = c.shape.offset || new THREE.Vector3();
    const p0 = c.obj.localToWorld(off.clone());
    const p1 = c.shape.tail ? c.obj.localToWorld(c.shape.tail.clone()) : p0.clone();
    items.push({ p0, p1, r: c.shape.radius ?? 0, role: c.role, collider: c.obj, src: 'vrm' });
  }
  for (const f of fitted) {
    const bone = f.bone;
    if (!bone) continue;
    items.push({
      p0: bone.localToWorld(f.p0.clone()),
      p1: bone.localToWorld(f.p1.clone()),
      r: f.rCore * bone.getWorldScale(new THREE.Vector3()).x,
      role: f.role, collider: null, src: 'fit',
    });
  }
  return items;
}

function runPose(vrm, meshes, bodyItems, cloth) {
  const tmp = new THREE.Vector3();
  const res = { hair: [], skirt: [], other: [] };
  for (const kind of ['hair', 'skirt', 'other']) {
    for (const v of cloth[kind]) {
      const p = skinnedWorld(meshes[v.mi], v.vi, new THREE.Vector3());
      let worst = 0, worstItem = null;
      for (const it of bodyItems) {
        const d = distSeg(p, it.p0, it.p1, tmp);
        const pen = it.r - d;
        if (pen > worst) { worst = pen; worstItem = it; }
      }
      if (worst > PEN_EPS) {
        const groups = v.joint.colliderGroups || [];
        const covered = worstItem.collider
          ? groups.some((g) => (g.colliders || []).includes(worstItem.collider))
          : null; // fit 代理无法谈"是否挂上"，记 null
        res[kind].push({ depth: worst, role: worstItem.role, src: worstItem.src, covered });
      }
    }
  }
  return res;
}

/* ============================ 10. 主流程 ============================ */

async function audit(file, outRoot, withCalib = false) {
  const t0 = Date.now();
  const vrm = await loadVRM(file);
  const meshes = collectMeshes(vrm);
  // --calib：先跑一遍运行时碰撞体自校准，再量穿透（用于对比校准前后）
  let calib = null;
  if (withCalib) {
    const r = calibrateColliders(vrm, {});
    calib = r.ok ? { total: r.total, rows: r.rows } : { error: r.reason };
    vrm.scene.updateMatrixWorld(true);
  }

  const roleOf = new Map();
  const roleBone = {};
  for (const r of ROLE_LIST) {
    const b = vrm.humanoid.getRawBoneNode(r);
    if (b) { roleOf.set(b, r); roleBone[r] = b; }
  }

  const info = springInfo(vrm, roleOf);
  const jointMap = new Map(info.joints.map((j) => [j.bone, j]));
  const vrmColliders = buildVRMColliders(vrm, roleOf, info.joints);

  // 已挂碰撞体的部位不再用拟合胶囊补，避免重复
  const coveredRoles = new Set(vrmColliders.map((c) => c.role));
  const fittedAll = fitCapsules(meshes, new Set(info.joints.map((j) => j.bone)), roleOf);
  const fitted = fittedAll.filter((f) => ROLE_LIST.includes(f.role) && !coveredRoles.has(f.role));

  const cloth = classifyCloth(vrm, meshes, jointMap);
  const frames = makeFrames(vrm);

  const restQ = new Map();
  vrm.scene.traverse((o) => { if (o.isBone) restQ.set(o, o.quaternion.clone()); });
  const restore = () => { for (const [o, q] of restQ) o.quaternion.copy(q); vrm.scene.updateMatrixWorld(true); };
  restore();

  const results = [];
  for (const pose of buildPoses(frames)) {
    restore();
    for (const [n, axis, deg] of pose.ops) rotateWorld(roleBone[n], axis, deg);
    vrm.scene.updateMatrixWorld(true);
    const bodyItems = measureWorld(vrm, vrmColliders, fitted, roleBone);
    const r = runPose(vrm, meshes, bodyItems, cloth);
    const sum = (arr, total) => {
      if (!arr.length) return { count: 0, pct: 0, max: 0, uncovered: 0, covered: 0, worst: '-' };
      const d = arr.map((x) => x.depth);
      const cnt = {};
      for (const x of arr) cnt[x.role] = (cnt[x.role] || 0) + 1;
      return {
        count: arr.length,
        pct: +(arr.length / Math.max(1, total) * 100).toFixed(1),
        max: +(Math.max(...d) * 100).toFixed(1),
        mean: +(d.reduce((a, b) => a + b, 0) / d.length * 100).toFixed(1),
        uncovered: arr.filter((x) => x.covered === false).length,
        covered: arr.filter((x) => x.covered === true).length,
        worst: Object.entries(cnt).sort((a, b) => b[1] - a[1])[0][0],
      };
    };
    results.push({ pose: pose.name, skirt: sum(r.skirt, cloth.skirt.length), hair: sum(r.hair, cloth.hair.length) });
  }
  restore();

  // 各链挂了哪些部位的碰撞体
  const chainSummary = info.chains
    .filter((c) => c.length >= 2 || /dress|hair|Hair|cloth|Cloth|xiu/.test(c.root))
    .map((c) => ({ root: c.root, len: c.length, groups: c.colliderGroups, hosts: c.hostRoles.join(',') || '（无）' }));

  let boneCount = 0;
  vrm.scene.traverse((o) => { if (o.isBone) boneCount++; });

  const name = path.basename(file).replace(/\.vrm$/i, '');
  const dir = path.join(outRoot, name);
  fs.mkdirSync(dir, { recursive: true });

  const report = {
    model: name, file, ms: Date.now() - t0,
    vrmVersion: vrm.meta?.metaVersion || '?',
    bones: boneCount,
    meshes: meshes.length,
    spring: { joints: info.jointCount, chains: info.chainCount, colliders: info.colliderCount },
    cloth: { hair: cloth.hair.length, skirt: cloth.skirt.length, other: cloth.other.length },
    chains: chainSummary,
    fittedFill: fitted.map((f) => ({ role: f.role, rCoreCm: +(f.rCore * 100).toFixed(1) })),
    calib,
    poses: results,
  };
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));

  const md = [];
  md.push(`# 穿模审计 · ${name}\n`);
  md.push(`- \`${file}\``);
  md.push(`- VRM ${report.vrmVersion} · 骨骼 ${boneCount} · 蒙皮网格 ${meshes.length} · 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  md.push(`- springBone：${info.jointCount} 关节 / ${info.chainCount} 链 / **${info.colliderCount} 碰撞体**`);
  md.push(`- 布料顶点：发 ${cloth.hair.length} / 裙 ${cloth.skirt.length} / 其他 ${cloth.other.length}\n`);
  if (calib) md.push(`- 碰撞体自校准：${calib.error ? '失败 ' + calib.error : `收缩 ${calib.total} 个`}\n`);
  md.push(`## 链条 → 挂载的碰撞体部位\n`);
  md.push(`| 链 | 关节数 | 碰撞体组 | 覆盖部位 |`);
  md.push(`| --- | --- | --- | --- |`);
  for (const c of chainSummary.slice(0, 40)) md.push(`| ${c.root} | ${c.len} | ${c.groups} | ${c.hosts} |`);
  md.push(`\n## 姿态 × 穿透（uncovered=该部位没挂到这条链上；covered=挂了仍穿）\n`);
  md.push(`| 姿态 | 裙穿透 | 最深 | 主穿部位 | 未覆盖/已覆盖 | 发穿透 | 最深 | 主穿部位 |`);
  md.push(`| --- | --- | --- | --- | --- | --- | --- | --- |`);
  for (const p of results) {
    md.push(`| ${p.pose} | ${p.skirt.pct}% (${p.skirt.count}) | ${p.skirt.max}cm | ${p.skirt.worst} | ${p.skirt.uncovered}/${p.skirt.covered} | ${p.hair.pct}% (${p.hair.count}) | ${p.hair.max}cm | ${p.hair.worst} |`);
  }
  fs.writeFileSync(path.join(dir, 'report.md'), md.join('\n'), 'utf8');
  return report;
}

/* ---------- CLI ---------- */
const outRootName = path.join(HERE, '_audit');
const argv = process.argv.slice(2);
const getArg = (k, d = null) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const withCalib = argv.includes('--calib');
const outRoot = path.resolve(getArg('--out', withCalib ? path.join(HERE, '_audit_calib') : outRootName));
const files = [];
if (getArg('--model')) files.push(path.resolve(getArg('--model')));
if (getArg('--dir')) for (const f of fs.readdirSync(getArg('--dir'))) if (/\.vrm$/i.test(f)) files.push(path.join(getArg('--dir'), f));
if (!files.length) { console.error('用法: --model <a.vrm> | --dir <目录> [--out <目录>]'); process.exit(1); }

for (const f of files) {
  console.log(`\n=== ${path.basename(f)} ===`);
  try {
    const r = await audit(f, outRoot, withCalib);
    console.log(`骨骼 ${r.bones} / 网格 ${r.meshes} / 关节 ${r.spring.joints} / 链 ${r.spring.chains} / 碰撞体 ${r.spring.colliders}`);
    console.log(`布料：发 ${r.cloth.hair} / 裙 ${r.cloth.skirt} / 其他 ${r.cloth.other}`);
    for (const p of r.poses) {
      console.log(`  ${p.pose.padEnd(22)} 裙 ${String(p.skirt.pct).padStart(5)}% max ${String(p.skirt.max).padStart(4)}cm ${String(p.skirt.worst).padEnd(12)} 未/已 ${p.skirt.uncovered}/${p.skirt.covered}`.padEnd(96)
        + ` | 发 ${String(p.hair.pct).padStart(5)}% max ${String(p.hair.max).padStart(4)}cm ${p.hair.worst}`);
    }
  } catch (e) {
    console.error(`  ✗ ${e.message}`);
    console.error(e.stack);
  }
}
console.log(`\n输出：${outRoot}`);