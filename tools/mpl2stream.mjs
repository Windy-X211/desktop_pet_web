// mpl2stream.mjs —— MPL（语义姿势脚本）→ 本插件流式自定义动画
//
//   node tools/mpl2stream.mjs --file mpl/burpee.mpl --dump           # 只解析，打印结构
//   node tools/mpl2stream.mjs --file mpl/burpee.mpl --still squat    # 摆一个静态姿势（--hold 3000 保持）
//   node tools/mpl2stream.mjs --file mpl/burpee.mpl --play           # 按 @animation 播放一遍
//   node tools/mpl2stream.mjs --file mpl/burpee.mpl --play --json out.json --keep
//
// 设计要点：
//   1. 语义轴不抄 MMD 常量表（那是 MMD 骨骼局部系的数值），从模型绑定姿态现算：
//      bend 轴 = normalize(cross(骨段方向, 角色朝前))
//      sway 轴 = normalize(cross(骨段方向, 角色朝上))，竖直骨段退化时用「角色朝前」
//      turn 轴 = 角色朝上
//      换模型自动适配，不需要每个模型改一张表。
//   2. 插件侧 q = restQ_local · delta，所以 delta = Qw⁻¹ · R · Qw
//      （Qw = 该骨绑定姿态世界朝向，R = 角色空间旋转）。渲染端零改动。
//   3. 输出走 euler 通道：rotation 用 delta 的 XYZ 欧拉（与 quatFromDeg 同序）+ 位移通道
//      （quat 流一个骨只能占 4 个分量，塞不进 translation）。
//   4. 关键帧按 fps 采样成等间隔行，start_stream 一次灌进去，插件按 interval 播。

import fs from 'node:fs';
import * as THREE from 'three';
import { connect } from './petws.mjs';

/* ------------------------------------------------------------------ 语法 */

const BONE_ALIAS = {
  root: 'hips', base: 'hips', center: 'hips', hips: 'hips',
  spine: 'spine', upper_body: 'spine', waist: 'spine',
  chest: 'chest', upper_chest: 'upperChest', upperChest: 'upperChest',
  neck: 'neck', head: 'head',
  shoulder_l: 'leftShoulder', shoulder_r: 'rightShoulder',
  arm_l: 'leftUpperArm', arm_r: 'rightUpperArm',
  elbow_l: 'leftLowerArm', elbow_r: 'rightLowerArm',
  wrist_l: 'leftHand', wrist_r: 'rightHand',
  leg_l: 'leftUpperLeg', leg_r: 'rightUpperLeg',
  knee_l: 'leftLowerLeg', knee_r: 'rightLowerLeg',
  ankle_l: 'leftFoot', ankle_r: 'rightFoot',
  foot_l: 'leftFoot', foot_r: 'rightFoot',
  hand_l: 'leftHand', hand_r: 'rightHand',
  toe_l: 'leftToes', toe_r: 'rightToes',
};

const ARM_BONES = new Set(['leftShoulder', 'rightShoulder', 'leftUpperArm', 'rightUpperArm', 'leftLowerArm', 'rightLowerArm', 'leftHand', 'rightHand']);
const LEG_BONES = new Set(['leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg', 'leftFoot', 'rightFoot', 'leftToes', 'rightToes']);

const boneKind = (n) => (n === 'hips' ? 'hips' : ARM_BONES.has(n) ? 'arm' : LEG_BONES.has(n) ? 'leg' : 'spine');

function parseStatement(stmt) {
  const s = stmt.trim();
  if (!s) return null;
  const out = [];
  let bone = null;
  for (const raw of s.split(',').map((x) => x.trim()).filter(Boolean)) {
    const tok = raw.split(/\s+/);
    /* world move <x> <y> <z>：整具身体的世界坐标偏移（米）。
     * 和 hips move 的区别：hips move 只挪骨盆，脚还钉在原地（腿部 IK 会把位移吃成拉长），
     * world move 是在 pose 求完、脚也解完之后，给最终骨架整体加的刚体平移，所以人是真的走过去。 */
    if (tok[0] === 'world') {
      if (tok[1] === 'reset') { out.push({ bone: null, action: 'worldreset' }); continue; }
      if (tok[1] === 'move') {
        const v = tok.slice(2, 5).map(Number);
        if (tok.length !== 5 || !v.every(Number.isFinite)) {
          throw new Error('world move 要写三个数值（世界坐标米）：world move <x> <y> <z> ← ' + raw);
        }
        out.push({ bone: null, action: 'worldmove', v });
        continue;
      }
      throw new Error('world 后面只能接 move / reset ← ' + raw);
    }
    if (tok[0] === 'ground') { out.push({ bone: null, action: 'ground', on: tok[1] !== 'off' }); continue; }
    if (BONE_ALIAS[tok[0]]) { bone = BONE_ALIAS[tok[0]]; tok.shift(); }
    if (!bone) throw new Error('缺少骨骼名 ← ' + raw);
    if (tok[0] === 'reset') { out.push({ bone, action: 'reset' }); continue; }
    const deg = Number(tok[2] ?? 0);
    if (!Number.isFinite(deg)) throw new Error('角度不合法: ' + raw);
    out.push({ bone, action: tok[0], dir: tok[1], deg });
  }
  return out;
}

export function parseMPL(text) {
  const src = text.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const poses = new Map();
  const anims = new Map();
  const loops = new Map();     // animation -> [a, b]（无限循环尾段，秒）
  const paths = new Map();     // animation -> 轨迹（目前只有 circle）
  let main = null;
  let m;
  const poseRe = /@pose\s+([A-Za-z_]\w*)\s*\{([\s\S]*?)\}/g;
  while ((m = poseRe.exec(src))) {
    poses.set(m[1], m[2].split(';').map((s) => s.trim()).filter(Boolean).map(parseStatement).filter(Boolean).flat());
  }
  const dirRe = /^(repeat|loop)\s+([\d.]+)\s*\.\.\s*([\d.]+)(?:\s+(\d+))?$/;
  /* 空中翻滚：spin <pitch|roll|yaw> <度数> <起>..<止>
   * pitch = 绕横轴前后翻（正数前空翻、负数后空翻），roll = 绕前后轴侧翻（正数向左侧翻），
   * yaw = 额外的转体（和 path 的 face 叠加）。度数是带符号的累计角度，窗口内平滑加速-减速。 */
  const spinRe = /^spin\s+(pitch|roll|yaw)\s+(-?[\d.]+)\s+([\d.]+)\s*\.\.\s*([\d.]+)$/;
  /* 腾空：jump <起飞高度> <顶点高度> <落地高度> <起>..<止>
   * 三个高度都是髋部相对站立髋高的位移（米，和 hips move up 同一套量），
   * 窗口内直接接管髋的高度、走抛物线，姿势里的 hips move up 不再生效。 */
  const jumpRe = /^jump\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+([\d.]+)\s*\.\.\s*([\d.]+)$/;
  /* 轨迹：path circle <r> <T> [right|left] [face|noface]
   *       path s      <r> <T> [face|noface]                 8 字（Gerono 双纽线）
   *       path poly   <n> <R> <T> [圆角半径] [face|noface]   正多边形，默认自动圆角
   *       path spline <T> <x1> <z1> <x2> <z2> ... [face|noface]  任意点列，Catmull-Rom 圆滑
   * 关键帧只能给「离散的世界坐标」，曲线靠关键帧插值永远是多边形；
   * 这条指令交给烘焙阶段按弧长解析求值，所以是真曲线、且速度恒定。 */
  const pathRe = /^path\s+(circle|s|poly|spline)\b(.*)$/;
  const spinsMap = new Map();
  const jumpsMap = new Map();
  const animRe = /@animation\s+([A-Za-z_]\w*)\s*\{([\s\S]*?)\}/g;
  while ((m = animRe.exec(src))) {
    const keys = [];
    const dirs = [];
    const spins = [];
    const jumps = [];
    let pathSpec = null;
    for (const line of m[2].split(';')) {
      const t = line.trim();
      if (!t) continue;
      const km = t.match(/^([\d.]+)\s*:\s*([A-Za-z_]\w*)$/);
      if (km) { keys.push({ t: Number(km[1]), pose: km[2] }); continue; }
      const dm = t.match(dirRe);
      if (dm) {
        dirs.push({ type: dm[1], a: Number(dm[2]), b: Number(dm[3]), n: dm[4] ? Number(dm[4]) : null, raw: t });
        continue;
      }
      const sm = t.match(spinRe);
      if (sm) {
        const a = Number(sm[3]), b = Number(sm[4]);
        if (!(b > a)) throw new Error(`${t}：翻滚的结束时间要大于开始时间`);
        spins.push({ axis: sm[1], deg: Number(sm[2]), a, b, raw: t });
        continue;
      }
      const jm = t.match(jumpRe);
      if (jm) {
        const a = Number(jm[4]), b = Number(jm[5]);
        if (!(b > a)) throw new Error(`${t}：腾空的结束时间要大于开始时间`);
        jumps.push({ ya: Number(jm[1]), top: Number(jm[2]), yb: Number(jm[3]), a, b, raw: t });
        continue;
      }
      const pm = t.match(pathRe);
      if (pm) {
        if (pathSpec) throw new Error('一条动画只能有一条 path');
        const type = pm[1];
        const rest2 = pm[2] || '';
        const face = !/noface/.test(rest2);
        const nums = (rest2.match(/-?\d*\.?\d+/g) || []).map(Number);
        if (type === 'circle') {
          const [r, T] = nums;
          if (!(r > 0)) throw new Error(`${t}：半径要 > 0`);
          if (!(T > 0)) throw new Error(`${t}：一圈（一个周期）秒数要 > 0`);
          pathSpec = { type, r, T, dir: /left/.test(rest2) ? 'left' : 'right', face, raw: t };
        } else if (type === 's') {
          const [r, T] = nums;
          if (!(r > 0)) throw new Error(`${t}：半宽要 > 0`);
          if (!(T > 0)) throw new Error(`${t}：周期秒数要 > 0`);
          pathSpec = { type, r, T, face, raw: t };
        } else if (type === 'poly') {
          const n = Math.round(nums[0]);
          const [R, T] = [nums[1], nums[2]];
          if (!(n >= 3)) throw new Error(`${t}：边数要 ≥ 3`);
          if (!(R > 0)) throw new Error(`${t}：外接圆半径要 > 0`);
          if (!(T > 0)) throw new Error(`${t}：周期秒数要 > 0`);
          // 省略圆角时自动取边长的 1/4（不超过 R 的 0.35），否则顶点会硬拐
          const side = 2 * R * Math.sin(Math.PI / n);
          const corner = nums.length >= 4 ? nums[3] : Math.min(side * 0.25, R * 0.35);
          pathSpec = { type, n, r: R, T, corner, face, raw: t };
        } else {
          const T = nums[0];
          const pair = nums.slice(1);
          if (!(T > 0)) throw new Error(`${t}：周期秒数要 > 0`);
          if (pair.length < 6 || pair.length % 2) throw new Error(`${t}：至少要 3 个点（x z 成对）`);
          const pts = [];
          for (let k = 0; k < pair.length; k += 2) pts.push([pair[k], pair[k + 1]]);
          pathSpec = { type, T, pts, face, raw: t };
        }
        continue;
      }
      throw new Error('@animation 行不合法: ' + t);
    }
    keys.sort((a, b) => a.t - b.t);
    const { list, loop } = expandKeys(keys, dirs);
    anims.set(m[1], list);
    if (loop) loops.set(m[1], loop);
    if (pathSpec) {
      paths.set(m[1], pathSpec);
      // 圆周和 loop 段必须对得上：走不满整圈回跳会瞬移
      if (loop) {
        const L = loop[1] - loop[0];
        const n = L / pathSpec.T;
        if (Math.abs(n - Math.round(n)) > 0.02) {
          throw new Error(`${pathSpec.raw}：loop 段 ${loop[0]}~${loop[1]}s 长 ${L.toFixed(3)}s，不是周期 ${pathSpec.T}s 的整数倍（${n.toFixed(3)} 圈），循环接缝会瞬移；把周期改成 ${(L / Math.max(1, Math.round(n))).toFixed(3)}s，或让 loop 段长 = 周期的整数倍`);
        }
        // 圈数取整后，把周期锁成 L/圈数：接缝处相位正好回到 0，不会差半帧
        pathSpec.laps = Math.max(1, Math.round(n));
        pathSpec.loopLen = L;
      }
    }
    if (spins.length) {
      spinsMap.set(m[1], spins);
      if (loop) {
        /* 翻滚是「累计角度」：窗口结束后停在终值。要能无缝循环，每个轴的累计角度
         * 必须是 360° 的整数倍（否则第二圈开头人是倒着的）。 */
        for (const axis of ['pitch', 'roll', 'yaw']) {
          const tot = spins.filter((s) => s.axis === axis).reduce((v, s) => v + s.deg, 0);
          if (Math.abs(tot) > 1e-6 && Math.abs(tot % 360) > 1e-6 && Math.abs(Math.abs(tot % 360) - 360) > 1e-6) {
            throw new Error(`spin ${axis} 累计 ${tot}° 不是 360° 的整数倍，循环回跳时会突然翻到反面；改成 ±360/±720，或把这条 spin 去掉 loop`);
          }
        }
      }
    }
    if (jumps.length) {
      jumpsMap.set(m[1], jumps);
      if (loop) {
        for (const j of jumps) {
          if (Math.abs(j.ya - j.yb) > 1e-6) {
            throw new Error(`jump ${j.raw}：循环动画里起跳高度 ${j.ya}m 和落地高度 ${j.yb}m 必须相等，否则循环回跳会突然升降`);
          }
        }
      }
    }
  }
  const mm = src.match(/main\s*\{\s*([A-Za-z_]\w*)\s*;?\s*\}/);
  if (mm) main = mm[1];
  return { poses, anims, main, loops, paths, spins: spinsMap, jumps: jumpsMap };
}

/* repeat <a>..<b> <次数>：把区间播 n 遍（含第一遍），之后的动作时间整体后移
 * loop   <a>..<b>       ：区间无限循环，必须是整条动画的结尾
 * 两条指令里的 a/b 都按**脚本里写的关键帧时间**解释（不是展开后的时间），
 * 因此 repeat 也能写在 loop 前面，互不干扰。 */
function expandKeys(keys, dirs) {
  const orig = keys.map((k) => ({ ...k }));
  const idx = (t) => orig.findIndex((k) => Math.abs(k.t - t) < 1e-6);
  const reps = [];
  let loopSpec = null;

  for (const d of dirs) {
    const ia = idx(d.a);
    const ib = idx(d.b);
    if (ia < 0 || ib < 0 || ia === ib) {
      throw new Error(`${d.raw}：起止必须是已有关键帧时间点，且不能相同`);
    }
    if (orig[ia].pose !== orig[ib].pose) {
      throw new Error(`${d.raw}：段首尾必须是同一个姿势（现在是 ${orig[ia].pose} → ${orig[ib].pose}），否则重复/回环时会跳帧`);
    }
    if (d.type === 'loop') {
      if (loopSpec) throw new Error('一条动画只能有一个 loop 段');
      if (ib !== orig.length - 1) {
        throw new Error(`loop 段必须在动画结尾：现在 ${d.b}s 后面还有关键帧到 ${orig[orig.length - 1].t}s`);
      }
      loopSpec = { ia, ib, raw: d.raw };
    } else {
      const n = d.n == null ? 1 : d.n;
      if (n < 2) throw new Error(`${d.raw}：次数要 ≥ 2（等于 1 没有意义）`);
      if (reps.some((r) => !(ib < r.ia || ia > r.ib))) throw new Error(`${d.raw}：repeat 段之间不能重叠`);
      reps.push({ ia, ib, n, raw: d.raw });
    }
  }
  if (loopSpec && reps.some((r) => !(r.ib < loopSpec.ia || r.ia > loopSpec.ib))) {
    throw new Error(`${loopSpec.raw}：loop 段不能和 repeat 段重叠`);
  }

  reps.sort((x, y) => x.ia - y.ia);
  const out = [];
  const mapped = new Map();      // 原始时间 -> 展开后时间
  let shift = 0;
  for (let i = 0; i < orig.length; i++) {
    mapped.set(orig[i].t, +(orig[i].t + shift).toFixed(4));
    out.push({ t: mapped.get(orig[i].t), pose: orig[i].pose });
    const rep = reps.find((x) => x.ib === i);
    if (rep && i === rep.ib) {
      const span = orig[rep.ib].t - orig[rep.ia].t;
      for (let r = 1; r < rep.n; r++) {
        for (let j = rep.ia + 1; j <= rep.ib; j++) {
          out.push({ t: +(orig[j].t + shift + span * r).toFixed(4), pose: orig[j].pose });
        }
      }
      shift += span * (rep.n - 1);
    }
  }

  out.sort((x, y) => x.t - y.t);
  const dedup = out.filter((k, i) => i === 0 || Math.abs(k.t - out[i - 1].t) > 1e-6);
  const loop = loopSpec ? [mapped.get(orig[loopSpec.ia].t), mapped.get(orig[loopSpec.ib].t)] : null;
  return { list: dedup, loop };
}

/* ------------------------------------------------------- 模型语义轴标定 */

const rest = { bones: {}, hipsY: 0.9, fwd: new THREE.Vector3(0, 0, 1) };

function buildBasis(restBones, hipsY) {
  const V = (p) => new THREE.Vector3(p[0], p[1], p[2]);
  const pos = {};
  const qw = {};
  for (const [k, v] of Object.entries(restBones)) {
    pos[k] = V(v.p);
    qw[k] = new THREE.Quaternion(v.q[0], v.q[1], v.q[2], v.q[3]);
  }

  // 角色朝前 = 脚趾相对脚踝的水平方向（比硬编码 +Z 稳）
  const fwd = new THREE.Vector3(0, 0, 1);
  if (pos.leftToes && pos.leftFoot) {
    fwd.copy(pos.leftToes).sub(pos.leftFoot);
    fwd.y = 0;
    if (fwd.lengthSq() > 1e-6) fwd.normalize(); else fwd.set(0, 0, 1);
  }
  const up = new THREE.Vector3(0, 1, 0);

  const CHILD = {
    hips: 'spine', spine: 'chest', chest: 'upperChest', upperChest: 'neck', neck: 'head',
    leftShoulder: 'leftUpperArm', leftUpperArm: 'leftLowerArm', leftLowerArm: 'leftHand',
    rightShoulder: 'rightUpperArm', rightUpperArm: 'rightLowerArm', rightLowerArm: 'rightHand',
    leftUpperLeg: 'leftLowerLeg', leftLowerLeg: 'leftFoot', leftFoot: 'leftToes',
    rightUpperLeg: 'rightLowerLeg', rightLowerLeg: 'rightFoot', rightFoot: 'rightToes',
  };
  const LEAF_FROM_PARENT = {
    head: 'neck', leftHand: 'leftLowerArm', rightHand: 'rightLowerArm',
    leftToes: 'leftFoot', rightToes: 'rightFoot',
  };

  const bones = {};
  for (const name of Object.keys(pos)) {
    let dir = null;
    const c = CHILD[name];
    if (c && pos[c]) dir = pos[c].clone().sub(pos[name]);
    else if (LEAF_FROM_PARENT[name]) dir = pos[name].clone().sub(pos[LEAF_FROM_PARENT[name]]);
    if (!dir || dir.lengthSq() < 1e-8) dir = up.clone();
    dir.normalize();

    const aBend = new THREE.Vector3().crossVectors(dir, fwd);
    if (aBend.lengthSq() < 1e-6) aBend.set(1, 0, 0);
    aBend.normalize();

    const aSway = new THREE.Vector3().crossVectors(dir, up);
    if (aSway.lengthSq() < 0.04) aSway.copy(fwd).clone().normalize();
    else aSway.normalize();

    bones[name] = { kind: boneKind(name), dir, qw: qw[name], aBend, aSway, aTurn: new THREE.Vector3(0, 1, 0) };
  }
  rest.bones = bones;
  rest.hipsY = hipsY;
  rest.fwd = fwd;
  rest.up = up;
  rest.pos = pos;
  rest.qw = qw;
  return rest;
}

/* ------------------------------------------------------ 脚落地自校正（A） */
/* 纯 FK 管线里没有任何接触约束，姿态是「关节角 → 结果」。这里反过来解一次：
 * 已知大腿/膝的角度（意图），求髋要放多高才能让脚踝回到绑定姿态的高度，
 * 同时把脚掌的水平漂移抵掉。等价于「脚钉死，反求骨盆」。 */

function fkAnkle(side, map) {
  const p = rest.pos;
  const qw = rest.qw;
  const B = { hips: 'hips', leg: side === 'l' ? 'leftUpperLeg' : 'rightUpperLeg', knee: side === 'l' ? 'leftLowerLeg' : 'rightLowerLeg', foot: side === 'l' ? 'leftFoot' : 'rightFoot' };
  if (!p[B.leg] || !p[B.knee] || !p[B.foot] || !p[B.hips]) return null;

  const e = (n) => map.get(n) || EMPTY();
  const hips = e('hips');
  // 骨骼旋转是叠加在绑定姿态上的世界旋转；子骨再叠父骨
  const qH = hips.R.clone();
  const qL = qH.clone().multiply(e(B.leg).R);
  const qK = qL.clone().multiply(e(B.knee).R);

  const o1 = p[B.leg].clone().sub(p[B.hips]).applyQuaternion(qH);
  const o2 = p[B.knee].clone().sub(p[B.leg]).applyQuaternion(qL);
  const o3 = p[B.foot].clone().sub(p[B.knee]).applyQuaternion(qK);

  const ankle = p[B.hips].clone().add(hips.T).add(o1).add(o2).add(o3);
  return { ankle, rest: p[B.foot].clone() };
}

/** 把 hips 的位移修正到「双脚踩在绑定姿态的地面位置」；返回修正量（米） */
function groundFix(map) {
  const fixes = [];
  for (const side of ['l', 'r']) {
    const r = fkAnkle(side, map);
    if (r) fixes.push(r.ankle.clone().sub(r.rest));
  }
  if (!fixes.length) return { dy: 0, dz: 0, residual: 0 };

  // 左右脚取平均：髋只有一组自由度，两脚不可能同时完全对齐
  const corr = new THREE.Vector3();
  for (const f of fixes) corr.add(f);
  corr.multiplyScalar(1 / fixes.length);

  const dy = corr.dot(rest.up);
  const dz = corr.dot(rest.fwd);

  if (!map.has('hips')) map.set('hips', { R: new THREE.Quaternion(), T: new THREE.Vector3() });
  const hips = map.get('hips');
  hips.T.y -= dy;
  hips.T.addScaledVector(rest.fwd, -dz);

  // 残差：修正后左右脚离地高度（米）
  let residual = 0;
  for (const side of ['l', 'r']) {
    const r = fkAnkle(side, map);
    if (r) residual = Math.max(residual, Math.abs(r.ankle.y - r.rest.y));
  }
  return { dy, dz, residual };
}

/* --------------------------------------------------- 双骨 IK + 接触点（B） */
/* 接触语义：把脚踝 / 手腕钉在世界坐标的某一点上，反解大腿-膝、上臂-肘。
 * 骨骼链、骨长、静息朝向全部来自绑定姿态快照，换模型不用改代码。
 * 每个 pose 先按「躯干意图」（脊柱/髋旋转 + 髋位移）做一次 FK，得到肩点和髋点，
 * 再用两条 2-bone IK 去够接触点，够不到就夹到最大伸展并报残差。 */

const CHAIN = {
  torso: ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head'],
  armL: ['leftShoulder', 'leftUpperArm', 'leftLowerArm', 'leftHand'],
  armR: ['rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand'],
  legL: ['leftUpperLeg', 'leftLowerLeg', 'leftFoot'],
  legR: ['rightUpperLeg', 'rightLowerLeg', 'rightFoot'],
};

const R_ID = () => new THREE.Quaternion();
const clampf = (v, a, b) => Math.min(b, Math.max(a, v));

/** 只按躯干旋转 + 髋位移做 FK，得到各关节的世界朝向 W 与位置 P */
function fkAll(map) {
  const p = rest.pos;
  const W = new Map();
  const P = new Map();
  const R = (n) => (map.get(n)?.R ?? R_ID());

  if (!p.hips) return { W, P };

  const hips = map.get('hips');
  P.set('hips', p.hips.clone().add(hips?.T ?? new THREE.Vector3()));
  W.set('hips', R('hips').clone());

  const walk = (child, parent) => {
    if (!p[child] || !p[parent]) return false;
    P.set(child, P.get(parent).clone().add(p[child].clone().sub(p[parent]).applyQuaternion(W.get(parent))));
    W.set(child, W.get(parent).clone().multiply(R(child)));
    return true;
  };

  let prev = 'hips';
  for (const b of CHAIN.torso.slice(1)) {
    if (!p[b]) continue;
    walk(b, prev);
    prev = b;
  }

  for (const [side, chain] of [['l', CHAIN.armL], ['r', CHAIN.armR]]) {
    if (!p[chain[0]]) continue;
    walk(chain[0], prev);                    // 肩挂在最靠下的那段躯干上
    for (let i = 1; i < chain.length; i++) walk(chain[i], chain[i - 1]);
  }
  for (const side of ['legL', 'legR']) {
    const chain = CHAIN[side];
    if (!p[chain[0]]) continue;
    walk(chain[0], 'hips');
    for (let i = 1; i < chain.length; i++) walk(chain[i], chain[i - 1]);
  }
  return { W, P };
}

/** 解析双骨 IK：root 出发，够 target；pole 决定关节往哪边鼓 */
function ik2(root, target, a, b, pole) {
  const v = target.clone().sub(root);
  const dRaw = v.length();
  const dMax = (a + b) * 0.999;
  const d = clampf(dRaw, Math.abs(a - b) * 1.001 + 1e-4, dMax);
  const dir = v.clone().normalize();

  const cosA = clampf((a * a + d * d - b * b) / (2 * a * d), -1, 1);
  const alpha = Math.acos(cosA);

  let axis = new THREE.Vector3().crossVectors(dir, pole);
  // 极点与骨骼方向接近平行时叉积退化（数值噪声主导轴向），关节会被甩到侧面/地下。
  // 阈值放宽到 sin≈0.25（约 14°），并回退到上方向，保证躺姿时关节朝上鼓。
  if (axis.length() < 0.25) axis = new THREE.Vector3().crossVectors(dir, rest.up);
  if (axis.lengthSq() < 1e-8) axis = new THREE.Vector3().crossVectors(dir, rest.fwd);
  axis.normalize();

  const upperDir = dir.clone().applyAxisAngle(axis, alpha).normalize();
  const joint = root.clone().addScaledVector(upperDir, a);
  const lowerDir = target.clone().sub(joint).normalize();
  return { upperDir, lowerDir, reach: dRaw / (a + b), residual: Math.max(0, dRaw - dMax) };
}

const qFrom = (from, to) => new THREE.Quaternion().setFromUnitVectors(from.clone().normalize(), to.clone().normalize());

/** 解一条腿：脚踝钉在 target，脚趾朝 toeDir（默认为「脚掌朝前平放」） */
function solveLeg(side, map, target, fk, toeTarget) {
  const p = rest.pos;
  const leg = side === 'l' ? 'leftUpperLeg' : 'rightUpperLeg';
  const knee = side === 'l' ? 'leftLowerLeg' : 'rightLowerLeg';
  const foot = side === 'l' ? 'leftFoot' : 'rightFoot';
  const toes = side === 'l' ? 'leftToes' : 'rightToes';
  if (!p[leg] || !p[knee] || !p[foot]) return null;

  const a = p[knee].distanceTo(p[leg]);
  const b = p[foot].distanceTo(p[knee]);
  const ik = ik2(fk.P.get(leg), target, a, b, rest.fwd);

  // 大腿世界旋转：静息世界方向 → 目标方向
  const restThigh = p[knee].clone().sub(p[leg]);
  const Wthigh = qFrom(restThigh, ik.upperDir);
  const Wh = fk.W.get('hips').clone();
  map.set(leg, { R: Wh.clone().invert().multiply(Wthigh), T: new THREE.Vector3() });

  const Wknee = qFrom(p[foot].clone().sub(p[knee]), ik.lowerDir);
  map.set(knee, { R: Wthigh.clone().invert().multiply(Wknee), T: new THREE.Vector3() });

  // 脚掌朝向：平放 = 沿用「绑定姿态的踝→趾向量」；蹬地 = 脚趾指向身后偏下
  //
  // 这里不能拿 rest.fwd（水平朝前）当默认脚尖方向：脚踝→脚趾并不是水平的，
  // 各模型的脚骨静息俯仰差得很远（梦见月瑞希 −28°、涂山小玉 −48°、镇海 −53°），
  // 按水平去对齐等于把脚尖整体抬一个静息角，表现为「脚掌上翘、脚踝着地」。
  // 平放在视觉上就等于绑定姿态（模型作者摆的站立姿势，鞋底自然贴地），
  // 所以默认目标直接取绑定姿态里的 脚趾 − 脚踝，方向和长度都跟着模型走。
  if (p[toes]) {
    const tip = toeTarget ?? target.clone().add(p[toes].clone().sub(p[foot]));
    const Wfoot = qFrom(p[toes].clone().sub(p[foot]), tip.clone().sub(target));
    map.set(foot, { R: Wknee.clone().invert().multiply(Wfoot), T: new THREE.Vector3() });
  }
  return { reach: ik.reach, residual: ik.residual, y: target.y };
}

/** 解一条手臂：手腕钉在 target */
function solveArm(side, map, target, fk) {
  const p = rest.pos;
  const up = side === 'l' ? 'leftUpperArm' : 'rightUpperArm';
  const lo = side === 'l' ? 'leftLowerArm' : 'rightLowerArm';
  const hand = side === 'l' ? 'leftHand' : 'rightHand';
  if (!p[up] || !p[lo] || !p[hand] || !fk.P.get(up)) return null;

  const a = p[lo].distanceTo(p[up]);
  const b = p[hand].distanceTo(p[lo]);
  const pole = rest.fwd.clone().negate();          // 肘尖朝后
  const ik = ik2(fk.P.get(up), target, a, b, pole);

  const Wup = qFrom(p[lo].clone().sub(p[up]), ik.upperDir);
  const parent = side === 'l' ? 'leftShoulder' : 'rightShoulder';
  const Wp = fk.W.get(parent) || fk.W.get('chest') || fk.W.get('hips');
  map.set(up, { R: Wp.clone().invert().multiply(Wup), T: new THREE.Vector3() });

  const Wlo = qFrom(p[hand].clone().sub(p[lo]), ik.lowerDir);
  map.set(lo, { R: Wup.clone().invert().multiply(Wlo), T: new THREE.Vector3() });

  // 手掌压平：指骨朝身前、掌心朝下（钉地时手才像"撑着"，而不是垂着）
  if (rest.bones[hand]?.dir) {
    const W_hand = qFrom(rest.bones[hand].dir, rest.fwd);
    map.set(hand, { R: Wlo.clone().invert().multiply(W_hand), T: new THREE.Vector3() });
  }
  return { reach: ik.reach, residual: ik.residual, y: target.y };
}

/* ------------------------------------------------------------ 姿态求值 */

const DEG = Math.PI / 180;
const axisRot = (axis, deg) => new THREE.Quaternion().setFromAxisAngle(axis, deg * DEG);

function dirSpec(kind, action, dir) {
  if (action === 'bend') return { ax: 'aBend', s: dir === 'backward' ? -1 : 1 };
  if (action === 'turn') return { ax: 'aTurn', s: dir === 'right' ? -1 : 1 };
  if (action === 'sway') {
    if (dir === 'up') return { ax: 'aSway', s: 1 };
    if (dir === 'down') return { ax: 'aSway', s: -1 };
    return { ax: 'aSway', s: dir === 'left' ? -1 : 1 };
  }
  if (action === 'raise') return { ax: 'aSway', s: dir === 'down' ? -1 : 1 };
  return null;
}

function evalBone(name, stmts) {
  const b = rest.bones[name];
  const R = new THREE.Quaternion();
  const T = new THREE.Vector3();
  if (!b) throw new Error('模型缺骨骼: ' + name);
  for (const s of stmts) {
    if (s.action === 'reset') { R.identity(); T.set(0, 0, 0); continue; }
    if (s.action === 'move') {
      const v = new THREE.Vector3();
      if (s.dir === 'up') v.y = 1; else if (s.dir === 'down') v.y = -1;
      else if (s.dir === 'left') v.x = 1; else if (s.dir === 'right') v.x = -1;
      else if (s.dir === 'forward') v.z = 1; else if (s.dir === 'backward') v.z = -1;
      T.addScaledVector(v, s.deg);
      continue;
    }
    const m = dirSpec(b.kind, s.action, s.dir);
    if (!m) throw new Error(`未知动作 ${s.action} ${s.dir}`);
    R.multiply(axisRot(b[m.ax], m.s * s.deg));
  }
  return { R, T };
}

function evalPose(stmts) {
  let ground = true;
  let hasMove = false;
  const pins = new Map();
  const byBone = new Map();
  const world = new THREE.Vector3();   // 整具身体的世界坐标偏移（world move 累加）
  for (const s of stmts) {
    if (s.action === 'ground') { ground = !!s.on; continue; }
    if (s.action === 'pin') { pins.set(s.bone, { dir: s.dir, v: s.deg }); continue; }
    if (s.action === 'worldmove') { world.x += s.v[0]; world.y += s.v[1]; world.z += s.v[2]; continue; }
    if (s.action === 'worldreset') { world.set(0, 0, 0); continue; }
    if (s.action === 'move') hasMove = true;
    if (!byBone.has(s.bone)) byBone.set(s.bone, []);
    byBone.get(s.bone).push(s);
  }
  const out = new Map();
  for (const [bone, list] of byBone) out.set(bone, evalBone(bone, list));
  return { map: out, ground, pins, hasMove, world };
}

/** 接触点目标：脚踝钉在地面某个位置；手腕钉在地面某个前伸距离 */
function footTarget(bone, pin) {
  const rest0 = rest.pos[bone];
  const t = rest0.clone();
  if (!pin) return t;
  const v = pin.v || 0;
  if (pin.dir === 'backward') t.addScaledVector(rest.fwd, -v);
  else if (pin.dir === 'forward') t.addScaledVector(rest.fwd, v);
  else if (pin.dir === 'left') t.x += v;
  else if (pin.dir === 'right') t.x -= v;
  return t;
}

function wristTarget(bone, pin) {
  const side = bone.startsWith('left') ? 'l' : 'r';
  const up = side === 'l' ? 'leftUpperArm' : 'rightUpperArm';
  const t = rest.pos[bone].clone();
  t.y = 0.03;
  t.x = (rest.pos[up]?.x ?? t.x * 0.25) * 1.6;   // 手放在肩宽略外侧，而不是 T-pose 的臂端
  if (pin) {
    const v = pin.v || 0;
    if (pin.dir === 'floor' || pin.dir === 'forward') t.z = rest.pos.hips.z + v;
    else if (pin.dir === 'up' || pin.dir === 'down') t.y = v;
  }
  return t;
}

/* 带落地校正 + 接触点 IK 的求值（同一段语句只算一次） */
const poseCache = new WeakMap();
function solvePose(stmts) {
  let hit = poseCache.get(stmts);
  if (hit) return hit;

  const raw = evalPose(stmts);
  const map = raw.map;

  // 1) 脚钉在默认位置时，先用 A 的方法把髋高垫对（省得每个 pose 手写 move down）
  const footPinBones = [...raw.pins.keys()].filter((b) => /Foot$/.test(b));
  const customFoot = footPinBones.some((b) => raw.pins.get(b).dir !== 'none');
  const fix = (raw.ground && !raw.hasMove && !customFoot)
    ? groundFix(map)
    : { dy: 0, dz: 0, residual: 0 };

  // 2) 躯干 FK
  const fk = fkAll(map);

  // 3) 腿：接地就解 IK（脚踝钉在地面），腾空就用 pose 里的角度
  const legReport = {};
  if (raw.ground) {
    for (const side of ['l', 'r']) {
      const foot = side === 'l' ? 'leftFoot' : 'rightFoot';
      const pin = raw.pins.get(foot);
      const tp = footTarget(foot, pin);
      // 脚在身后（平板支撑）= 踮脚尖：脚跟抬起，脚趾落在踝前下方
      const behind = pin && pin.dir === 'backward' && (pin.v || 0) > 0.15;
      const toe = behind
        ? new THREE.Vector3(tp.x, 0.045, tp.z + 0.045)
        : null;
      const r = solveLeg(side, map, tp, fk, toe);
      if (r) legReport[side] = r;
    }
  }

  // 4) 手腕钉点（解 IK 用的是腿解完之后的 map，躯干部分不变）
  const armReport = {};
  for (const side of ['l', 'r']) {
    const hand = side === 'l' ? 'leftHand' : 'rightHand';
    const pin = raw.pins.get(hand);
    if (!pin) continue;
    const r = solveArm(side, map, wristTarget(hand, pin), fk);
    if (r) armReport[side] = r;
  }

  hit = { map, ground: raw.ground, fix, legs: legReport, arms: armReport, world: raw.world };
  hit.pts = {
    hips: fk.P.get('hips')?.clone(),
    chest: fk.P.get('chest')?.clone(),
    shoulder: fk.P.get('leftUpperArm')?.clone(),
    head: fk.P.get('head')?.clone(),
    ankle: fk.P.get('leftFoot')?.clone(),
    ankle_l: fk.P.get('leftFoot')?.clone(),
    ankle_r: fk.P.get('rightFoot')?.clone(),
    wrist: wristTarget('leftHand', raw.pins.get('leftHand')),
  };
  poseCache.set(stmts, hit);
  return hit;
}

/* -------------------------------------------------------------- 烘焙 */

const EMPTY = () => ({ R: new THREE.Quaternion(), T: new THREE.Vector3() });

/* ---------------------------------------------------------- 世界轨迹 */
/* path circle 的解析形式：从原点出发，圆心在角色右侧/左侧 r 米处。
 *   right: x = r(cosα-1), z = r·sinα      left: x = r(1-cosα), z = r·sinα
 * 按帧求值，所以是真圆（关键帧插值只能逼近多边形）。
 * face：身体同时绕世界竖轴转向切线（right 时 yaw = -α，left 时 yaw = +α）。 */
function pathAt(pathSpec, alpha) {
  const out = { off: new THREE.Vector3(), yaw: 0 };
  if (!pathSpec) return out;
  if (pathSpec.type === 's') return pathAtS(pathSpec, alpha);
  if (pathSpec.type === 'poly' || pathSpec.type === 'spline') return pathAtPts(pathSpec, alpha);
  if (pathSpec.type !== 'circle') return out;
  const s = pathSpec.dir === 'left' ? -1 : 1;
  out.off.set(pathSpec.r * (s * (Math.cos(alpha) - 1)), 0, pathSpec.r * Math.sin(alpha));
  if (pathSpec.face) out.yaw = -s * alpha;
  return out;
}

/* path s（8 字）：Gerono 双纽线。曲率连续，所以两瓣相接处不像「双圆相切」那样
 * 角速度在一帧内突然反向（那就是看着顿一下的原因），而是顺着穿过去。
 * 参数式：x = r·cos t，z = (r/2)·sin 2t，t 从 π/2 递减 —— 起点正好是自交点 (0,0)，
 * 也就是角色站的原地，整条 8 字左右对称地铺在原点两侧（x ∈ [−r, r]，z ∈ [−r/2, r/2]）。
 * 起点切线是斜 45°（从交叉点斜着穿出去），face 模式下第一帧身体就朝这个方向，之后就连续了。
 * 按弧长查表求值，速度恒定（速度一变脚就会滑）。 */
const S_TABN = 1440;
function sArcTable(spec) {
  if (spec._arc) return spec._arc;
  const a = spec.r, N = S_TABN;
  const ss = [], xs = [], zs = [], ys = [];
  let acc = 0, yaw = Math.PI / 4, prev = null, prevRaw = Math.PI / 4;
  for (let k = 0; k <= N; k++) {
    const t = Math.PI / 2 - (k / N) * Math.PI * 2;
    const x = a * Math.cos(t), z = (a / 2) * Math.sin(2 * t);
    if (prev) {
      const dx = x - prev[0], dz = z - prev[1];
      acc += Math.hypot(dx, dz);
      const raw = Math.atan2(dx, dz);          // 朝向向量 (sin yaw, 0, cos yaw)
      let d = raw - prevRaw;
      while (d > Math.PI) d -= Math.PI * 2;
      while (d < -Math.PI) d += Math.PI * 2;
      yaw += d;
      prevRaw = raw;
    }
    ss.push(acc); xs.push(x); zs.push(z); ys.push(yaw);
    prev = [x, z];
  }
  spec._arc = { ss, xs, zs, ys, L: acc };
  return spec._arc;
}
function pathAtS(spec, alpha) {
  const q = queryTable(sArcTable(spec), alpha);
  const out = { off: new THREE.Vector3(q.x, 0, q.z), yaw: 0 };
  if (spec.face) out.yaw = q.yaw;
  return out;
}

/* ---- 通用点列轨迹：poly / spline 都先铺成密集折线，再走同一套弧长表 ----
 * 查表按弧长百分比定位，所以不管折线疏密，前进速度都是恒定的。 */
function buildTable(pts) {
  const n = pts.length;
  const ss = [], xs = [], zs = [], raw = [];
  let acc = 0;
  for (let k = 0; k < n; k++) {
    const x = pts[k][0], z = pts[k][1];
    if (k > 0) acc += Math.hypot(x - pts[k - 1][0], z - pts[k - 1][1]);
    ss.push(acc); xs.push(x); zs.push(z);
    /* 每个点记的是「从这里往前走的切线方向」；最后一个点（= 首点的复制）用入边方向，
     * 这样首点的朝向不会退化成 0（0 就是正对镜头，接缝处会看到人猛地把脸转正）。 */
    let dx, dz;
    if (k < n - 1) { dx = pts[k + 1][0] - x; dz = pts[k + 1][1] - z; }
    else { dx = x - pts[k - 1][0]; dz = z - pts[k - 1][1]; }
    raw.push(Math.hypot(dx, dz) > 1e-9 ? Math.atan2(dx, dz) : (k > 0 ? raw[k - 1] : 0));
  }
  const ys = [raw[0]];
  let yaw = raw[0], prev = raw[0];
  for (let k = 1; k < n; k++) {
    let d = raw[k] - prev;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    yaw += d;
    prev = raw[k];
    ys.push(yaw);
  }
  return { ss, xs, zs, ys, L: acc };
}
function queryTable(tab, alpha) {
  const TAU = Math.PI * 2;
  const ph = ((alpha % TAU) + TAU) % TAU;
  const target = (ph / TAU) * tab.L;
  let lo = 0, hi = tab.ss.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (tab.ss[mid] <= target) lo = mid; else hi = mid;
  }
  const seg = tab.ss[hi] - tab.ss[lo] || 1e-12;
  const w = (target - tab.ss[lo]) / seg;
  return {
    x: tab.xs[lo] + (tab.xs[hi] - tab.xs[lo]) * w,
    z: tab.zs[lo] + (tab.zs[hi] - tab.zs[lo]) * w,
    yaw: tab.ys[lo] + (tab.ys[hi] - tab.ys[lo]) * w,
  };
}
const norm2 = (v) => { const l = Math.hypot(v[0], v[1]) || 1; return [v[0] / l, v[1] / l]; };

/* 正多边形：直边 + 每个顶点一段圆弧（圆角），顶点就不会硬拐。
 * 第一个点会被平移到原点，所以角色从轨迹起点出发、不会开场瞬移。 */
function polyPoints(spec) {
  if (spec._pts) return spec._pts;
  const n = spec.n, R = spec.r, c = spec.corner;
  const D = Math.PI * 2 / n, theta = Math.PI - D;
  const verts = [];
  for (let i = 0; i < n; i++) verts.push([R * Math.sin(i * D), R * Math.cos(i * D)]);
  const pts = [];
  if (!(c > 1e-6)) {
    for (const v of verts) pts.push([v[0], v[1]]);
  } else {
    const tl = c / Math.tan(theta / 2);
    const cd = c / Math.sin(theta / 2);
    for (let i = 0; i < n; i++) {
      const V = verts[i], A = verts[(i - 1 + n) % n], B = verts[(i + 1) % n];
      const d1 = norm2([V[0] - A[0], V[1] - A[1]]);
      const d2 = norm2([B[0] - V[0], B[1] - V[1]]);
      const p1 = [V[0] - d1[0] * tl, V[1] - d1[1] * tl];
      const bis = norm2([d2[0] - d1[0], d2[1] - d1[1]]);
      const C = [V[0] + bis[0] * cd, V[1] + bis[1] * cd];
      const sweep = Math.sign(d1[0] * d2[1] - d1[1] * d2[0]) * D;   // 外角
      const K = Math.max(6, Math.round(Math.abs(sweep) / 0.05));
      const r1 = [p1[0] - C[0], p1[1] - C[1]];
      pts.push(p1);
      for (let k = 1; k <= K; k++) {
        const a = sweep * k / K, ca = Math.cos(a), sa = Math.sin(a);
        pts.push([C[0] + r1[0] * ca - r1[1] * sa, C[1] + r1[0] * sa + r1[1] * ca]);
      }
    }
  }
  const ox = pts[0][0], oz = pts[0][1];
  const out = pts.map((p) => [p[0] - ox, p[1] - oz]);
  out.push([out[0][0], out[0][1]]);
  spec._pts = out;
  return out;
}

/* 任意轨迹：向心 Catmull-Rom 闭合样条（α=0.5）。均匀参数化在点距不均时会打圈、
 * 甚至拧出曲率半径几厘米的尖点；向心参数化能保证曲线不打结，切线连续。
 * 点列按闭合处理，所以能无缝 loop；同样把第一个点平移到原点。 */
function splinePoints(spec) {
  if (spec._pts) return spec._pts;
  const P = spec.pts, n = P.length, SEG = 48, out = [];
  const dist = (a, b) => Math.pow(Math.hypot(b[0] - a[0], b[1] - a[1]), 0.5) || 1e-6;
  const lerp2 = (a, b, ta, tb, t) => {
    const w = (t - ta) / (tb - ta || 1e-12);
    return [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w];
  };
  for (let i = 0; i < n; i++) {
    const p0 = P[(i - 1 + n) % n], p1 = P[i], p2 = P[(i + 1) % n], p3 = P[(i + 2) % n];
    const t0 = 0, t1 = t0 + dist(p0, p1), t2 = t1 + dist(p1, p2), t3 = t2 + dist(p2, p3);
    for (let k = 0; k < SEG; k++) {
      const t = t1 + (t2 - t1) * (k / SEG);
      const a1 = lerp2(p0, p1, t0, t1, t), a2 = lerp2(p1, p2, t1, t2, t), a3 = lerp2(p2, p3, t2, t3, t);
      const b1 = lerp2(a1, a2, t0, t2, t), b2 = lerp2(a2, a3, t1, t3, t);
      out.push(lerp2(b1, b2, t1, t2, t));
    }
  }
  const ox = out[0][0], oz = out[0][1];
  const res = out.map((p) => [p[0] - ox, p[1] - oz]);
  res.push([res[0][0], res[0][1]]);
  spec._pts = res;
  return res;
}

function pathAtPts(spec, alpha) {
  if (!spec._arc) spec._arc = buildTable(spec.type === 'poly' ? polyPoints(spec) : splinePoints(spec));
  const q = queryTable(spec._arc, alpha);
  const out = { off: new THREE.Vector3(q.x, 0, q.z), yaw: 0 };
  if (spec.face) out.yaw = q.yaw;
  return out;
}

/** 一条 path 走一圈的总弧长（米） */
function pathLength(spec) {
  if (!spec) return 0;
  if (spec.type === 'circle') return Math.PI * 2 * spec.r;
  if (spec.type === 's') return sArcTable(spec).L;
  pathAtPts(spec, 0);
  return spec._arc.L;
}

/* 欧拉通道要连续：同一个四元数在 XYZ 欧拉下有两组等价写法
 *   (x, y, z) 与 (x+180, 180-y, z+180)
 * 大角度转身（比如 path circle 的 face 转过 ±90°）时，setFromQuaternion 会在两组之间跳，
 * 渲染端按分量线性插值就会在那一帧抽出十几度的抖动。这里每帧挑离上一帧最近的那组。 */
function eulerDegNear(q, prev) {
  const e = new THREE.Euler().setFromQuaternion(q, 'XYZ');
  const base = [e.x / DEG, e.y / DEG, e.z / DEG];
  if (!prev) return base;
  const cands = [base, [base[0] + 180, 180 - base[1], base[2] + 180]];
  let best = base;
  let bestCost = Infinity;
  for (const c of cands) {
    const w = c.slice();
    for (let j = 0; j < 3; j++) {
      while (w[j] - prev[j] > 180) w[j] -= 360;
      while (w[j] - prev[j] < -180) w[j] += 360;
    }
    const cost = Math.max(Math.abs(w[0] - prev[0]), Math.abs(w[1] - prev[1]), Math.abs(w[2] - prev[2]));
    if (cost < bestCost) { bestCost = cost; best = w; }
  }
  return best;
}

/* 圆周相位要按帧对齐，所以帧数算法必须和 bake 里那一份完全一致 */
const frameCount = (durSec, fps) => Math.max(2, Math.round(durSec * fps));

/* 有 loop 段时，算出「循环切片」的起始帧与跨度，供 path circle 的相位对齐用。
 * 渲染端按 i0 = round(from_ms/interval) 切片，这里必须用同一个公式。 */
function lapSeq(laps, i0, span) {
  return laps ? { laps, i0, span: Math.max(1, span) } : null;
}

function loopPhase(pathSpec, a, durSec, fps, intervalMs) {
  if (!pathSpec || !pathSpec.laps) return null;
  const N = frameCount(durSec, fps);
  const i0 = a > 1e-6 ? Math.min(N - 1, Math.max(1, Math.round((a * 1000) / intervalMs))) : 0;
  return lapSeq(pathSpec.laps, i0, N - 1 - i0);
}

/* 翻滚的速度曲线：梯形（前 22% 加速、中间匀速、后 22% 减速）。
 * 不用 smoothstep：那样起跳瞬间和落地前角速度都是 0，人会在空中「先飘一下再转」，
 * 跟起跳那一下接不上。真实后空翻是蹬地一离地就在转，落地前才刹住。 */
const SPIN_RAMP = 0.22;
function spinEase(u) {
  const r = SPIN_RAMP;
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  if (u < r) return (u * u) / (2 * r * (1 - r));
  if (u > 1 - r) return 1 - ((1 - u) * (1 - u)) / (2 * r * (1 - r));
  return (r / 2 + (u - r)) / (1 - r);
}

/** 某个轴在时刻 t 的累计翻滚角度（度）。窗口内按上面的梯形曲线，窗口外保持终值。 */
function spinAngleAt(spins, axis, t) {
  if (!spins) return 0;
  let s = 0;
  for (const sp of spins) {
    if (sp.axis !== axis) continue;
    s += sp.deg * spinEase((t - sp.a) / Math.max(1e-6, sp.b - sp.a));
  }
  return s;
}

/* 腾空高度：二次 Bezier，起止高度 + 顶点高度自己给，中点严格等于顶点。
 * 关键帧插值是分段线性 + smoothstep，起跳和顶点两处速度都会归零，看着像"被吊上去再掉下来"；
 * 抛物线在起跳处有速度、落地处有冲击，才和翻滚连得上。返回 null 表示这一帧不在窗口里。 */
function jumpYAt(jumps, t) {
  if (!jumps) return null;
  let y = null;
  for (const j of jumps) {
    if (t < j.a - 1e-9 || t > j.b + 1e-9) continue;
    const u = Math.min(1, Math.max(0, (t - j.a) / Math.max(1e-6, j.b - j.a)));
    const c = 2 * j.top - (j.ya + j.yb) / 2;
    const v = (1 - u) * (1 - u) * j.ya + 2 * u * (1 - u) * c + u * u * j.yb;
    y = y === null ? v : y + v;
  }
  return y;
}

function bake(keys, poses, fps, durSec, opt = {}) {
  const pathSpec = opt.path || null;
  const loopStart = opt.loopStart ?? 0;
  /* 有世界位移的动画里，pin 是没意义的：pin 把脚踝钉在「绑定姿态的绝对位置」上，
   * 身体一旦真的走出去（比如绕圈 1 米），腿就再也够不着，只会被拉成一米长的面条。
   * 所以这类姿势直接忽略 pin，腿的角度完全按关节角来（跑步就该这样摆）。
   * memo 一下：每个 pose 只解一次，后面每帧复用。 */
  const solveCache = new Map();
  const solve = (poseName) => {
    if (!solveCache.has(poseName)) {
      const stmts = poses.get(poseName);
      const walking = !!pathSpec || stmts.some((s) => s.action === 'worldmove' && (s.v[0] || s.v[1] || s.v[2]));
      solveCache.set(poseName, solvePose(walking ? stmts.filter((s) => s.action !== 'pin') : stmts));
    }
    return solveCache.get(poseName);
  };
  const all = new Set();
  for (const k of keys) for (const b of solve(k.pose).map.keys()) all.add(b);

  // 有了世界位移，hips 就算姿势里一个字都没提到，也要出 translation 通道
  const hasWorld = !!pathSpec || keys.some((k) => solve(k.pose).world.lengthSq() > 1e-10) || !!opt.phase
    || !!(opt.jumps && opt.jumps.length);
  if (hasWorld) all.add('hips');
  const bonesList = [...all].sort();

  const moved = bonesList.filter((b) => {
    if (b === 'hips' && hasWorld) return true;
    for (const k of keys) {
      const s = solve(k.pose).map.get(b);
      if (s && s.T.lengthSq() > 1e-10) return true;
    }
    return false;
  });

  /* 输出格式：默认 quat —— 每根骨 4 个数（四元数 xyzw），有位移再跟 3 个数（米）。
   * 渲染端对四元数帧走 slerp，不会像欧拉分量那样在万向锁附近抽抖；
   * 保留 euler 是为了向后兼容（老版本渲染端 / 想看人眼可读的角度）。 */
  const useQuat = opt.format !== 'euler';
  const withPos = moved.length > 0;
  const params = useQuat
    ? [...bonesList]
    : [...bonesList.flatMap((b) => ['x', 'y', 'z'].map((a) => `${b}.rotation.${a}`)),
       ...moved.flatMap((b) => ['x', 'y', 'z'].map((a) => `${b}.translation.${a}`))];

  const n = frameCount(durSec, fps);
  const rows = [];
  const prevEuler = new Map();
  const prevQ = new Map();

  for (let i = 0; i < n; i++) {
    const t = (i / (n - 1)) * durSec;
    let k = 0;
    while (k < keys.length - 1 && keys[k + 1].t <= t) k++;
    const k0 = keys[k];
    const k1 = keys[Math.min(k + 1, keys.length - 1)];
    let f = k1 === k0 ? 0 : (t - k0.t) / Math.max(1e-6, k1.t - k0.t);
    f = Math.min(1, Math.max(0, f));
    const fLin = f;                       // 位移用线性插值：匀速走，别在关键帧上一顿一顿
    f = f * f * (3 - 2 * f);

    const p0 = solve(k0.pose).map;
    const p1 = solve(k1.pose).map;
    // 世界位移 = 姿势里写的 world move（线性插值）+ 轨迹解析值
    const w0 = solve(k0.pose).world;
    const w1 = solve(k1.pose).world;
    /* 圆周相位：有 loop 段时按「帧号」给（span 帧正好走 laps 圈），
     * 这样循环切片的首尾帧相位严格相等，接缝不会差半帧；
     * 循环起点之前的前缀帧钉在相位 0（原地起步），不然动画一开始人就在圈的另一头，
     * 会从站立位置「瞬移」过去。一次性动画按时间走，起点固定为 0。 */
    let alpha = 0;
    if (pathSpec) {
      alpha = opt.phase
        ? (Math.PI * 2 * opt.phase.laps * Math.max(0, i - opt.phase.i0)) / Math.max(1, opt.phase.span)
        : (Math.PI * 2 * (t - loopStart)) / pathSpec.T;
    }
    const traj = pathAt(pathSpec, alpha);
    const rootW = w0.clone().lerp(w1, fLin).add(traj.off);
    const rootYaw = traj.yaw;
    /* 根骨整体旋转 = 行进朝向（yaw）× 翻滚（roll）× 前后翻（pitch）。
     * 都乘在 hips 的姿势旋转右侧，所以轴跟着角色自己的朝向走（跑着翻也不会歪）。 */
    let rootRot = null;
    if (rootYaw) rootRot = new THREE.Quaternion().setFromAxisAngle(rest.up, rootYaw);
    const spinP = spinAngleAt(opt.spins, 'pitch', t) * DEG;
    const spinR = spinAngleAt(opt.spins, 'roll', t) * DEG;
    const spinY = spinAngleAt(opt.spins, 'yaw', t) * DEG;
    if (spinR || spinP || spinY) {
      const qa = new THREE.Quaternion();
      if (spinR) qa.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), spinR));
      if (spinP) qa.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), spinP));
      if (spinY) qa.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), spinY));
      rootRot = rootRot ? rootRot.multiply(qa) : qa;
    }

    const row = [];
    const movedSet = useQuat ? new Set(moved) : null;
    /* 单根骨的位移（绑定空间，米）：姿势重心 + 世界平移，髋就是靠这个真的走出去 */
    const posOf = (name) => {
      const b = rest.bones[name];
      const a = p0.get(name) || EMPTY();
      const c = p1.get(name) || EMPTY();
      const Tw = a.T.clone().lerp(c.T, f);
      /* 腾空：窗口内髋部的竖直位移由抛物线接管（T 是相对绑定姿态的增量，和 hips move up 同一套量） */
    const jy = name === 'hips' ? jumpYAt(opt.jumps, t) : null;
    if (jy !== null) Tw.y = jy;
    if (name === 'hips') Tw.add(rootW);   // 刚体平移：骨架整体走，脚也跟着走，不会被腿 IK 吃回去
      return Tw.applyQuaternion(b.qw.clone().invert());
    };

    for (const name of bonesList) {
      const b = rest.bones[name];
      const a = p0.get(name) || EMPTY();
      const c = p1.get(name) || EMPTY();
      const q0 = a.R.clone();
      const q1 = c.R.clone();
      if (q0.dot(q1) < 0) q1.set(-q1.x, -q1.y, -q1.z, -q1.w);
      const R = q0.clone().slerp(q1, f);
      // 身体跟着切线转身 / 空中翻滚：绕角色自己的轴转（写在姿势之后，所以前倾方向也跟着转）
      if (rootRot && name === 'hips') R.multiply(rootRot);

      const inv = b.qw.clone().invert();
      const delta = inv.clone().multiply(R).multiply(b.qw);
      if (useQuat) {
        /* 四元数有双重覆盖：同一朝向 q 和 -q 都行。整圈 yaw 累计到 360° 时符号会翻一次，
         * 逐分量插值的消费端会在那一帧拧一下，所以这里强制相邻帧 dot ≥ 0。 */
        const prev = prevQ.get(name);
        if (prev && prev.dot(delta) < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w);
        prevQ.set(name, delta.clone());
        row.push(delta.x, delta.y, delta.z, delta.w);
        if (withPos) {
          const p = movedSet.has(name) ? posOf(name) : { x: 0, y: 0, z: 0 };
          row.push(p.x, p.y, p.z);
        }
      } else {
        const deg = eulerDegNear(delta, prevEuler.get(name));
        prevEuler.set(name, deg);
        row.push(deg[0], deg[1], deg[2]);
      }
    }

    if (!useQuat) for (const name of moved) {
      const p = posOf(name);
      row.push(p.x, p.y, p.z);
    }
    rows.push(row);
  }
  return { format: useQuat ? 'quat' : 'euler', params, rows, bones: bonesList, moved };
}

/* -------------------------------------------------------------- 播放 */

async function play(pet, baked, { fps, repeat = false, fade = 220 }) {
  return pet.call('start_stream', {
    stream_data: {
      format: baked.format || 'euler',
      interval: Math.round(1000 / fps),
      params: baked.params,
      values: baked.rows.map((r) => r.map((v) => +v.toFixed(4))),
      repeat,
      fade_ms: fade,
    },
  });
}

/* ------------------------------------------------------------------ CLI */

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  if (i < 0) return d;
  const v = argv[i + 1];
  return v == null || v.startsWith('--') ? true : v;
};
const FILE = arg('file', null);
let FPS = Number(arg('fps', 30));
const FMT = arg('format', 'quat') === 'euler' ? 'euler' : 'quat';   // 默认四元数帧
const PORT = Number(arg('port', 8765));
if (!FILE) {
  console.error('用法: node tools/mpl2stream.mjs --file x.mpl [--dump|--still pose|--play] [--fps 30]');
  process.exit(1);
}

let parsed;
try {
  parsed = parseMPL(fs.readFileSync(FILE, 'utf8'));
} catch (e) {
  // 语法/几何校验错误只报一句话，别把栈甩给调用方（nl2mpl 会把这段原文回喂给模型）
  console.error('[mpl] 语法错误: ' + (e && e.message ? e.message : e));
  process.exit(2);
}
const { poses, anims, main, loops, paths, spins: spinsMap, jumps: jumpsMap } = parsed;
const spinsOf = (n) => spinsMap.get(n) || [];
const jumpsOf = (n) => jumpsMap.get(n) || [];
/* 输出四元数帧后，大角度转身不再过欧拉通道，万向锁问题自然消失，不需要再提帧率 */
const pet = await connect(PORT);
const info = await pet.call('bone.rest');
buildBasis(info.bones, info.hipsY);
console.log(`[mpl] 模型=${info.model} hipsY=${info.hipsY} 前向=(${rest.fwd.toArray().map((x) => x.toFixed(2)).join(',')})`);

if (arg('dump')) {
  console.log(`[mpl] pose=${poses.size} animation=${anims.size} main=${main}`);
  for (const [n, k] of anims) {
    const lp = loops.get(n);
    console.log('  @animation', n, k.map((x) => `${x.t}s→${x.pose}`).join('  '));
    if (lp) console.log(`      loop ${lp[0]}..${lp[1]}s（尾段无限循环）`);
    const p = paths.get(n);
    if (p) {
      const f = p.face ? 'face' : 'noface';
      if (p.type === 's') console.log(`      path s r=${p.r}m T=${p.T}s ${f}（8 字双纽线，曲率连续）`);
      else if (p.type === 'poly') console.log(`      path poly ${p.n} 边 R=${p.r}m 圆角=${p.corner.toFixed(3)}m T=${p.T}s ${f}`);
      else if (p.type === 'spline') console.log(`      path spline ${p.pts.length} 个点 T=${p.T}s ${f}（Catmull-Rom 闭合）`);
      else console.log(`      path circle r=${p.r}m T=${p.T}s ${p.dir}${p.face ? ' face' : ' noface'}（圆心在角色${p.dir === 'left' ? '左' : '右'}侧，从原点出发）`);
      const len = pathLength(p);
      if (len > 0) console.log(`      轨迹总长 ${len.toFixed(3)}m，速度 ${(len / p.T).toFixed(3)} m/s（想改速度就改 T）`);
    }
    for (const sp of spinsOf(n)) {
      const name = sp.axis === 'pitch' ? (sp.deg < 0 ? '后空翻' : '前空翻') : sp.axis === 'roll' ? '侧翻' : '转体';
      console.log(`      spin ${sp.axis} ${sp.deg}° ${sp.a}..${sp.b}s（${name}，绕角色自己的${sp.axis === 'pitch' ? '横' : sp.axis === 'roll' ? '前后' : '竖'}轴）`);
    }
    for (const j of jumpsOf(n)) {
      console.log(`      jump ${j.a}..${j.b}s 起跳 ${j.ya}m → 顶点 ${j.top}m → 落地 ${j.yb}m（抛物线接管髋高）`);
    }
  }
  for (const [n, s] of poses) {
    const r = solvePose(s);
    const tag = r.ground ? '落地' : '腾空';
    const w = r.world.lengthSq() > 1e-10 ? `  世界偏移=(${r.world.toArray().map((x) => x.toFixed(3)).join(',')})` : '';
    console.log(`  @pose ${n.padEnd(11)} ${tag}  ΔY=${(-r.fix.dy).toFixed(3)}  ΔZ=${(-r.fix.dz).toFixed(3)}  残差=${(r.fix.residual * 1000).toFixed(1)}mm  ${s.length} stmt${w}`);
    for (const [side, l] of Object.entries(r.legs)) {
      console.log(`      leg_${side} reach=${l.reach.toFixed(3)} 欠=${(l.residual * 1000).toFixed(0)}mm 踝Y=${l.y.toFixed(3)}`);
    }
    for (const [side, a] of Object.entries(r.arms)) {
      console.log(`      arm_${side} reach=${a.reach.toFixed(3)} 欠=${(a.residual * 1000).toFixed(0)}mm 腕Y=${a.y.toFixed(3)}`);
    }
    if (arg('probe')) {
      const f = (v) => (v ? v.toArray().map((x) => x.toFixed(3)).join(',') : '-');
      for (const [k, v] of Object.entries(r.pts)) console.log(`      ${k.padEnd(9)} ${f(v)}`);
    }
  }
  pet.close();
  process.exit(0);
}

if (arg('still')) {
  const name = arg('still');
  if (!poses.has(name)) throw new Error('没有这个 pose: ' + name);
  const one = bake([{ t: 0, pose: name }, { t: 1, pose: name }], poses, FPS, 0.05, { format: FMT });
  const r = await play(pet, one, { fps: FPS, fade: 260 });
  console.log(`[mpl] still ${name} → ${one.params.length} 通道`, JSON.stringify(r));
  if (arg('hold')) await new Promise((res) => setTimeout(res, Number(arg('hold'))));
  else await new Promise((res) => setTimeout(res, 900));
  pet.close();
  process.exit(0);
}

/* --bake-json <路径>：只烘焙不自播，写一份和 BVH 帧数据同构的 JSON
 * （动画库的 MPL 条目走这条：主进程编译 → 渲染端当普通帧数据播） */
if (arg('bake-json')) {
  const name = main;
  if (!anims.has(name)) throw new Error('没有这个 animation: ' + name);
  const keys = anims.get(name);
  const dur = keys[keys.length - 1].t;
  const lp = loops.get(name) || null;
  const pathSpec = paths.get(name);
  const intervalMs = Math.round(1000 / FPS);
  // 整条烘焙时，圆周相位按「循环切片的帧号」算，和渲染端切片方式严格一致
  const baked = bake(keys, poses, FPS, dur, {
    format: FMT,
    path: pathSpec,
    loopStart: lp ? lp[0] : 0,
    phase: lp ? loopPhase(pathSpec, lp[0], dur, FPS, intervalMs) : null,
    spins: spinsOf(name),
    jumps: jumpsOf(name),
  });
  const out = {
    format: baked.format,
    interval_ms: Math.round(1000 / FPS),
    fps: FPS,
    duration_ms: Math.round(dur * 1000),
    params: baked.params,
    values: baked.rows.map((r) => r.map((v) => +v.toFixed(4))),
    frames: baked.rows.length,
    bones: baked.bones.length,
    animation: name,
    // 有 loop 段时：播到 from_ms 之后回跳到 from_ms 无限循环（渲染端切片，从帧号 i0 = from_ms/interval）
    loop: lp ? { from_ms: Math.round(lp[0] * 1000), to_ms: Math.round(lp[1] * 1000) } : null,
  };
  fs.writeFileSync(arg('bake-json'), JSON.stringify(out));
  console.log(`[mpl] bake ${name} ${dur}s | ${baked.bones.length} 骨 / ${baked.params.length} 通道 / ${baked.rows.length} 帧`);
  pet.close();
  process.exit(0);
}

if (arg('play')) {
  const name = arg('play') === true ? main : arg('play');
  if (!anims.has(name)) throw new Error('没有这个 animation: ' + name);
  const keys = anims.get(name);
  const dur = keys[keys.length - 1].t;
  const lp = loops.get(name) || null;
  const fade = Number(arg('fade', 200));

  if (lp) {
    // 尾段无限循环：先播前缀（0~a），到点再切成 loop 段并 repeat
    const [a, b] = lp;
    const pathSpec = paths.get(name);
    const laps = pathSpec && pathSpec.laps ? pathSpec.laps : 0;
    const nTail = frameCount(b - a, FPS);
    if (a > 1e-6) {
      const head = keys.filter((k) => k.t <= a + 1e-6);
      // 前缀的相位以「前缀最后一帧 = 尾段第 0 帧」对齐，接缝才不跳
      const nHead = frameCount(a, FPS);
      const hb = bake(head, poses, FPS, a, {
        format: FMT,
        path: pathSpec,
        loopStart: a,
        phase: lapSeq(laps, nHead - 1, nTail - 1),
        spins: spinsOf(name),
        jumps: jumpsOf(name),
      });
      await play(pet, hb, { fps: FPS, fade });
      console.log(`[mpl] play ${name} 前缀 0~${a}s | ${hb.rows.length} 帧`);
      await new Promise((res) => setTimeout(res, a * 1000));
    }
    const tailKeys = keys.filter((k) => k.t >= a - 1e-6).map((k) => ({ t: +(k.t - a).toFixed(4), pose: k.pose }));
    const tb = bake(tailKeys, poses, FPS, b - a, {
      format: FMT,
      path: pathSpec,
      loopStart: 0,
      phase: lapSeq(laps, 0, nTail - 1),
      spins: spinsOf(name),
      jumps: jumpsOf(name),
    });
    await play(pet, tb, { fps: FPS, fade, repeat: true });
    console.log(`[mpl] play ${name} 尾段 ${a}~${b}s 循环 | ${tb.rows.length} 帧`);
    await new Promise((res) => setTimeout(res, (b - a) * 1000 + 400));
    if (!arg('keep')) await pet.call('stop_stream');
  } else {
    const baked = bake(keys, poses, FPS, dur, { format: FMT, path: paths.get(name), loopStart: 0, spins: spinsOf(name), jumps: jumpsOf(name) });
    const r = await play(pet, baked, { fps: FPS, fade });
    console.log(`[mpl] play ${name} ${dur}s | ${baked.bones.length} 骨 / ${baked.params.length} 通道 / ${baked.rows.length} 帧`, JSON.stringify(r));
    if (arg('json')) {
      fs.writeFileSync(arg('json'), JSON.stringify({ params: baked.params, interval: Math.round(1000 / FPS), rows: baked.rows }));
      console.log('[mpl] wrote', arg('json'));
    }
    await new Promise((res) => setTimeout(res, dur * 1000 + 500));
    if (!arg('keep')) await pet.call('stop_stream');
  }
  pet.close();
}

