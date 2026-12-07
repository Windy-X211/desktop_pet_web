#!/usr/bin/env node
// 临时诊断：只读地预览 collider_calib 的拟合结果（dryRun，不改任何东西）
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { calibrateColliders } from '../renderer/collider_calib.js';

function parseGLB(buf) {
  const dv = new DataView(buf);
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
    delete m.pbrMetallicRoughness?.baseColorTexture;
    delete m.pbrMetallicRoughness?.metallicRoughnessTexture;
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

for (const f of process.argv.slice(2)) {
  console.log(`\n=== ${f} ===`);
  const t0 = Date.now();
  const vrm = await loadVRM(f);
  const res = calibrateColliders(vrm, { dryRun: true });
  if (!res.ok) { console.log('跳过：', res.reason); continue; }
  console.log('部位            收缩数  原半径   目标半径  静息穿透  布料顶点/个');
  for (const r of res.rows) {
    console.log(`${r.role.padEnd(15)} ${String(r.colliders).padStart(4)}  ${String(r.oldCm).padStart(6)}cm ${String(r.newCm).padStart(6)}cm ${String(r.penCm).padStart(6)}cm ${String(r.verts).padStart(6)}`);
  }
  console.log(`合计收缩 ${res.total} 个；布料顶点 ${res.clothVerts}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}