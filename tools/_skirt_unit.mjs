#!/usr/bin/env node
// 单元测试：不加载 VRM，直接造一条竖着的骨链 + 一根竖胶囊，
// 验证 skirt_pass 是否把布"绕到胶囊外面"，而不是穿过去。
import * as THREE from 'three';
import { createSkirtPass } from '../renderer/skirt_pass.js';

const scene = new THREE.Scene();
const hips = new THREE.Object3D(); hips.name = 'hips'; hips.position.set(0, 0.9, 0); scene.add(hips);

const bones = [];
let parent = hips;
for (let i = 0; i < 6; i++) {
  const b = new THREE.Object3D();
  b.name = 'dress_' + i;
  b.position.set(0, i === 0 ? 0 : -0.1, 0);
  parent.add(b);
  bones.push(b);
  parent = b;
}

// 胶囊：竖在正中间，链正好穿过去
const cap = new THREE.Object3D();
cap.position.set(0, -0.15, 0);
cap.shape = { radius: 0.05, offset: new THREE.Vector3(0, 0, 0), tail: new THREE.Vector3(0, -0.3, 0) };
hips.add(cap);

scene.updateMatrixWorld(true);

const vrm = {
  scene,
  springBoneManager: { joints: bones.map((b) => ({ bone: b, colliderGroups: [] })), colliders: [cap] },
  humanoid: { getRawBoneNode: (n) => (n === 'hips' ? hips : null) },
};

const pass = createSkirtPass();
const info = pass.attach(vrm, { gravity: -9.8 });
console.log('attach:', info);

const dt = 1 / 60;
for (let f = 0; f < 180; f++) {
  pass.update(dt, true);
  scene.updateMatrixWorld(true);
}

const p = new THREE.Vector3();
let worstInside = 0;
const rows = [];
for (const b of bones) {
  b.getWorldPosition(p);
  const inRange = p.y <= 0.9 - 0.15 && p.y >= 0.9 - 0.45;
  const radial = Math.hypot(p.x, p.z);
  if (inRange) worstInside = Math.max(worstInside, 0.05 - radial);
  rows.push(`  ${b.name}  y=${p.y.toFixed(3)}  r=${radial.toFixed(3)}${inRange ? '  ← 胶囊范围内' : ''}`);
}
console.log(rows.join('\n'));
console.log(`\n胶囊半径 0.050m，范围内最深穿入 ${(worstInside * 100).toFixed(2)}cm`);
console.log(worstInside < 0.005 ? '✓ 布已绕出胶囊' : '✗ 布仍穿在胶囊里');