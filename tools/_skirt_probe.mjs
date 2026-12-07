#!/usr/bin/env node
// 临时诊断：裙子为什么"被顶高 / 被扯大"
// 只看两件事：
//   1) 裙/布的 spring 链有几条、几条关节、挂了多少碰撞体；
//   2) 静息时布料顶点到底陷在哪些身体碰撞体里、陷多深、陷的比例多少。
//     —— 陷得深 = 每帧被径向推开一大段 = 布被顶起来、被扯大的直接原因。
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';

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
const pct = (a, p) => a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.round((a.length - 1) * p))] : 0;

const ROLES = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
  'leftShoulder', 'rightShoulder', 'leftUpperArm', 'rightUpperArm', 'leftLowerArm', 'rightLowerArm',
  'leftHand', 'rightHand', 'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg', 'leftFoot', 'rightFoot'];

for (const file of process.argv.slice(2)) {
  const vrm = await loadVRM(file);
  console.log(`\n########## ${file} ##########`);
  const mgr = vrm.springBoneManager;
  const joints = [...mgr.joints];
  const jointBone = new Map(joints.map((j) => [j.bone, j]));

  const roleOf = new Map();
  for (const r of ROLES) { const b = vrm.humanoid.getRawBoneNode(r); if (b) roleOf.set(b, r); }

  // ---- 碰撞体世界胶囊 ----
  const caps = [];
  for (const c of mgr.colliders || []) {
    const role = c.parent && roleOf.get(c.parent);
    if (!role) continue;
    c.updateWorldMatrix(true, false);
    const off = c.shape.offset || new THREE.Vector3();
    const p0 = c.localToWorld(off.clone());
    const p1 = c.shape.tail ? c.localToWorld(c.shape.tail.clone()) : p0.clone();
    caps.push({ role, p0, p1, r: c.shape.radius || 0 });
  }

  // ---- 链清单（只看非头发） ----
  const boneSet = new Set(joints.map((j) => j.bone));
  const chains = [];
  for (const j of joints) {
    if (j.bone.parent && boneSet.has(j.bone.parent)) continue;
    const list = [];
    let cur = j.bone, guard = 0;
    while (cur && boneSet.has(cur) && guard++ < 200) {
      const jj = jointBone.get(cur);
      if (jj) list.push(jj);
      cur = cur.children?.[0];
    }
    chains.push(list);
  }

  // ---- 每个顶点归到"最近的那条链" ----
  const chainVerts = chains.map(() => []);
  const boneToChain = new Map();
  chains.forEach((list, ci) => list.forEach((jj) => boneToChain.set(jj.bone, ci)));

  const meshes = [];
  vrm.scene.traverse((o) => { if (o.isSkinnedMesh && o.geometry?.attributes?.skinIndex) meshes.push(o); });
  for (const mesh of meshes) {
    const pos = mesh.geometry.attributes.position, si = mesh.geometry.attributes.skinIndex, sw = mesh.geometry.attributes.skinWeight;
    mesh.skeleton?.update?.();
    for (let i = 0; i < pos.count; i += 2) {
      let best = -1, bw = 0;
      for (let k = 0; k < 4; k++) { const w = sw.getComponent(i, k); if (w > bw) { bw = w; best = si.getComponent(i, k); } }
      if (bw < 0.5) continue;
      const bone = mesh.skeleton.bones[best];
      const ci = boneToChain.get(bone);
      if (ci == null) continue;
      const p = new THREE.Vector3().fromBufferAttribute(pos, i);
      if (mesh.applyBoneTransform) mesh.applyBoneTransform(i, p);
      p.applyMatrix4(mesh.matrixWorld);
      chainVerts[ci].push(p);
    }
  }

  console.log('链名                       关节  布料顶点  最深陷入  陷入比例  主要顶它的部位');
  const rows = chains.map((list, ci) => {
    const verts = chainVerts[ci];
    if (verts.length < 40) return null;
    const depths = [];
    const roleHit = {};
    let inside = 0;
    for (const p of verts) {
      let worst = 0, worstRole = null;
      for (const c of caps) {
        const d = distSeg(p, c.p0, c.p1);
        const pen = c.r - d;
        if (pen > worst) { worst = pen; worstRole = c.role; }
      }
      if (worst > 0.004) { inside++; depths.push(worst); roleHit[worstRole] = (roleHit[worstRole] || 0) + 1; }
    }
    const top = Object.entries(roleHit).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([r, n]) => `${r}(${n})`).join(' ');
    return { name: list[0]?.bone?.name || '?', joints: list.length, verts: verts.length, max: pct(depths, 0.98), ratio: inside / Math.max(1, verts.length), top };
  }).filter(Boolean).sort((a, b) => b.ratio - a.ratio);

  for (const r of rows.slice(0, 14)) {
    console.log(`${r.name.padEnd(26)} ${String(r.joints).padStart(3)} ${String(r.verts).padStart(8)} ${(r.max * 100).toFixed(1).padStart(8)}cm ${(r.ratio * 100).toFixed(0).padStart(8)}%  ${r.top}`);
  }
  const totalV = rows.reduce((s, r) => s + r.verts, 0);
  const avgJ = rows.length ? (rows.reduce((s, r) => s + r.joints, 0) / rows.length).toFixed(1) : 0;
  console.log(`—— 参与布料的链 ${rows.length} 条，总顶点 ${totalV}，平均每条 ${avgJ} 个关节`);
}