#!/usr/bin/env node
// 临时对照：坐姿下 three-vrm 原弹簧 vs skirt_pass 自研解算
// 指标：裙顶点穿透比例/最深，以及"下摆被顶高"——裙顶点相对静息的最高上升量。
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { createSkirtPass } from '../renderer/skirt_pass.js';
import { calibrateColliders } from '../renderer/collider_calib.js';

function parseGLB(buf) {
  const dv = new DataView(buf); let off = 12, json = null, bin = null;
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
  const o = Buffer.alloc(total); let p = 0;
  o.writeUInt32LE(0x46546c67, p); p += 4; o.writeUInt32LE(2, p); p += 4;
  o.writeUInt32LE(total, p); p += 4; o.writeUInt32LE(sl + sp, p); p += 4;
  o.writeUInt32LE(0x4e4f534a, p); p += 4; o.write(s, p, 'utf8');
  for (let i = 0; i < sp; i++) o.write(' ', p + sl + i, 'utf8');
  p += sl + sp;
  if (bin) { o.writeUInt32LE(bl + bp, p); p += 4; o.writeUInt32LE(0x004e4942, p); p += 4; Buffer.from(bin).copy(o, p); }
  return o;
}
function stripTextures(json) {
  const j = JSON.parse(JSON.stringify(json));
  delete j.images; delete j.samplers; delete j.textures;
  for (const m of j.materials || []) {
    delete m.pbrMetallicRoughness?.baseColorTexture; delete m.pbrMetallicRoughness?.metallicRoughnessTexture;
    delete m.normalTexture; delete m.occlusionTexture; delete m.emissiveTexture; delete m.extensions;
  }
  if (j.extensions?.VRM?.materialProperties) delete j.extensions.VRM.materialProperties;
  for (const e of Object.values(j.extensions || {})) if (Array.isArray(e?.textures)) delete e.textures;
  return j;
}
function loadVRM(file) {
  return new Promise((resolve, reject) => {
    const buf = fs.readFileSync(file);
    const { json, bin } = parseGLB(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    const glb = buildGLB(stripTextures(json), bin);
    const loader = new GLTFLoader();
    loader.register((p) => new VRMLoaderPlugin(p));
    loader.parse(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength), '', (gltf) => {
      const vrm = gltf.userData.vrm;
      if (!vrm) return reject(new Error('no vrm'));
      if (vrm.meta?.metaVersion === '0') VRMUtils.rotateVRM0(vrm);
      vrm.scene.updateMatrixWorld(true);
      resolve(vrm);
    }, reject);
  });
}

const _t = new THREE.Vector3();
function distSeg(pt, a, b) {
  _t.subVectors(b, a);
  const l2 = _t.lengthSq();
  if (l2 < 1e-12) return pt.distanceTo(a);
  let t = (pt.x - a.x) * _t.x + (pt.y - a.y) * _t.y + (pt.z - a.z) * _t.z;
  t = Math.max(0, Math.min(1, t / l2));
  return Math.hypot(pt.x - (a.x + _t.x * t), pt.y - (a.y + _t.y * t), pt.z - (a.z + _t.z * t));
}

const ROLES = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
  'leftShoulder', 'rightShoulder', 'leftUpperArm', 'rightUpperArm', 'leftLowerArm', 'rightLowerArm',
  'leftHand', 'rightHand', 'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg', 'leftFoot', 'rightFoot'];

function bodyCaps(vrm) {
  const roleOf = new Map();
  for (const r of ROLES) { const b = vrm.humanoid.getRawBoneNode(r); if (b) roleOf.set(b, r); }
  const caps = [];
  for (const c of vrm.springBoneManager.colliders || []) {
    if (!c.parent || !roleOf.has(c.parent)) continue;
    c.updateWorldMatrix(true, false);
    const off = c.shape.offset || new THREE.Vector3();
    const p0 = c.localToWorld(off.clone());
    const p1 = c.shape.tail ? c.localToWorld(c.shape.tail.clone()) : p0.clone();
    caps.push({ p0, p1, r: c.shape.radius || 0 });
  }
  return caps;
}

function skirtVerts(vrm) {
  const boneSet = new Set([...vrm.springBoneManager.joints].map((j) => j.bone));
  const out = [];
  vrm.scene.traverse((mesh) => {
    if (!mesh.isSkinnedMesh || !mesh.geometry?.attributes?.skinIndex) return;
    const pos = mesh.geometry.attributes.position, si = mesh.geometry.attributes.skinIndex, sw = mesh.geometry.attributes.skinWeight;
    mesh.skeleton?.update?.();
    for (let i = 0; i < pos.count; i += 4) {
      let best = -1, bw = 0;
      for (let k = 0; k < 4; k++) { const w = sw.getComponent(i, k); if (w > bw) { bw = w; best = si.getComponent(i, k); } }
      if (bw < 0.5) continue;
      if (!boneSet.has(mesh.skeleton.bones[best])) continue;
      const p = new THREE.Vector3().fromBufferAttribute(pos, i);
      if (mesh.applyBoneTransform) mesh.applyBoneTransform(i, p);
      p.applyMatrix4(mesh.matrixWorld);
      out.push({ mesh, i, y: p.y, bone: mesh.skeleton.bones[best] });
    }
  });
  return out;
}

function sample(vrm, verts, caps) {
  let pen = 0, worst = 0, riseSum = 0, riseMax = 0, rSum = 0, rMax = 0;
  const p = new THREE.Vector3();
  const hips = vrm.humanoid.getRawBoneNode('hips');
  const hp = hips ? hips.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3();
  // applyBoneTransform 用的是 skeleton.boneMatrices，必须先 update 一次
  const meshes = new Set(verts.map((v) => v.mesh));
  for (const m of meshes) m.skeleton?.update?.();
  for (const v of verts) {
    p.fromBufferAttribute(v.mesh.geometry.attributes.position, v.i);
    v.mesh.applyBoneTransform(v.i, p);
    p.applyMatrix4(v.mesh.matrixWorld);
    const rise = p.y - v.y;
    riseSum += rise; if (rise > riseMax) riseMax = rise;
    const r = Math.hypot(p.x - hp.x, p.z - hp.z);
    rSum += r; if (r > rMax) rMax = r;
    let w = 0;
    for (const c of caps) {
      const d = distSeg(p, c.p0, c.p1);
      const x = c.r - d;
      if (x > w) w = x;
    }
    if (w > 0.004) { pen++; if (w > worst) worst = w; }
  }
  return { pct: pen / Math.max(1, verts.length) * 100, worst: worst * 100, riseAvg: riseSum / Math.max(1, verts.length) * 100, riseMax: riseMax * 100,
    rAvg: rSum / Math.max(1, verts.length) * 100, rMax: rMax * 100 };
}

function rotateWorld(bone, axis, deg) {
  const pq = bone.parent.getWorldQuaternion(new THREE.Quaternion());
  const q = new THREE.Quaternion().setFromAxisAngle(axis, deg * Math.PI / 180);
  bone.quaternion.premultiply(pq.clone().invert().multiply(q).multiply(pq)).normalize();
  bone.updateWorldMatrix(true, true);
}

for (const file of process.argv.slice(2)) {
  console.log(`\n########## ${file} ##########`);
  const vrm = await loadVRM(file);
  calibrateColliders(vrm, {});
  vrm.scene.updateMatrixWorld(true);

  const P = (n) => vrm.humanoid.getRawBoneNode(n);
  const up = new THREE.Vector3(0, 1, 0);
  const L = P('leftUpperLeg'), R = P('rightUpperLeg');
  const right = L && R ? new THREE.Vector3().subVectors(R.getWorldPosition(new THREE.Vector3()), L.getWorldPosition(new THREE.Vector3())).normalize() : new THREE.Vector3(1, 0, 0);
  const flex = right.clone();

  const restQ = new Map();
  vrm.scene.traverse((o) => { if (o.isBone) restQ.set(o, o.quaternion.clone()); });
  const restore = () => { for (const [o, q] of restQ) o.quaternion.copy(q); vrm.scene.updateMatrixWorld(true); };

  // 只统计"被 skirt_pass 接管的那几条链"的顶点，否则会被胸布/头发稀释
  const probe = createSkirtPass();
  probe.attach(vrm, {});
  const owned = probe.bones;
  const verts = skirtVerts(vrm).filter((v) => owned.has(v.bone));
  const restY = verts.map((v) => {
    const p = new THREE.Vector3().fromBufferAttribute(v.mesh.geometry.attributes.position, v.i);
    v.mesh.applyBoneTransform(v.i, p); p.applyMatrix4(v.mesh.matrixWorld);
    return p.y;
  });
  verts.forEach((v, i) => { v.y = restY[i]; });

  // 标定测量本身：静息 / 只摆姿态不跑物理
  {
    restore();
    const caps = bodyCaps(vrm);
    const s0 = sample(vrm, verts, caps);
    console.log(`静息（未摆姿）    裙穿透 ${s0.pct.toFixed(1)}%  最深 ${s0.worst.toFixed(1)}cm`);
    rotateWorld(P('leftUpperLeg'), flex, -90);
    rotateWorld(P('rightUpperLeg'), flex, -90);
    rotateWorld(P('leftLowerLeg'), flex, 55);
    rotateWorld(P('rightLowerLeg'), flex, 55);
    vrm.scene.updateMatrixWorld(true);
    const s1 = sample(vrm, verts, caps);
    console.log(`摆姿但不跑物理    裙穿透 ${s1.pct.toFixed(1)}%  最深 ${s1.worst.toFixed(1)}cm  抬升 ${s1.riseAvg.toFixed(1)}/${s1.riseMax.toFixed(1)}cm`);
  }

for (const [label, mode, popts] of [['原 springbone', 'spring'], ['两者叠加', 'both'], ['仅 skirt_pass', 'only'], ['仅 pass·零重力', 'only', { gravity: 0 }]]) {
    restore();
    rotateWorld(P('leftUpperLeg'), flex, -90);
    rotateWorld(P('rightUpperLeg'), flex, -90);
    rotateWorld(P('leftLowerLeg'), flex, 55);
    rotateWorld(P('rightLowerLeg'), flex, 55);
    vrm.scene.updateMatrixWorld(true);

    const pass = createSkirtPass();
    const info = mode === 'spring' ? null : pass.attach(vrm, popts || {});
    const dt = 1 / 60;
    let steps = 0;
    for (let f = 0; f < 120; f++) {
      if (mode !== 'only') vrm.springBoneManager.update(dt);
      if (mode !== 'spring') steps += pass.update(dt, true);
      vrm.scene.updateMatrixWorld(true);
    }
    const caps = bodyCaps(vrm);
    const s = sample(vrm, verts, caps);
    console.log(`${label.padEnd(16)} 裙穿透 ${s.pct.toFixed(1)}%  最深 ${s.worst.toFixed(1)}cm  抬升 ${s.riseAvg.toFixed(1)}/${s.riseMax.toFixed(1)}cm  离胯 ${s.rAvg.toFixed(1)}/${s.rMax.toFixed(1)}cm` + (info ? `  [${info.chains} 链/${info.joints} 关节/子步 ${steps}/写入 ${pass.stats.rotations} 最大转 ${pass.stats.maxAngleDeg.toFixed(0)}°]` : ''));
    if (mode !== 'spring') console.log('   debug:', JSON.stringify(pass.debug[0]));
  }
}