/* ============================ 手部跟随光标 ============================
 * 移植 Mate-Engine 的 HandHolder.cs 思路，适配 three-vrm 的 normalized 骨骼：
 *
 * 1) 感应区：以手骨为中心的一个球（半径按骨长换算成屏幕像素），
 *    光标进入内圈 = 权重 1，进入外圈后线性衰减到 0。远近两只手只驱动更近的那只。
 * 2) 锁定：一旦吸入就「锁住」这只手，直到光标离开更大的释放圈才松手。
 *    否则手往上一抬、光标离静息姿态越来越远，权重自己掉回 0，看起来就是「抬不上去」。
 * 3) 目标点：光标世界位置投到身体平面，换算到模型局部后夹进「可及盒」——
 *    前向距离、肩高上下限、不过身体中线、不伸到背后（对应原版 minForwardOffset / maxHandDistance）。
 * 4) 两骨解析 IK：余弦定理算肘点 + 极向量定弯曲方向，再按世界方向差逐级 aim。
 *    全程只用世界空间方向差换算到父空间，不依赖骨骼局部轴向，换模型不会炸。
 * 5) 平滑：目标点一阶低通（FOLLOW_SPEED），权重进快出慢，避免光标 30Hz 跳动带出抖。
 */
import * as THREE from 'three';

/* ---- 可调参数 ---- */
const RADIUS = 0.16;        // 内圈半径（米，按手骨世界缩放换算）
const PRE_MARGIN = 0.10;    // 外圈余量：0.16 → 0.26 米线性淡入
const HOLD_MARGIN = 0.30;   // 释放圈：吸住后要离开 0.46 米才松手（滞回，防抬手中途脱锁）
const ENGAGE = 0.55;        // 吸入门槛：内圈权重达到这个值才锁定
const BLEND_IN = 0.30;      // 权重上升时间（秒）
const BLEND_OUT = 0.45;     // 权重回落时间（秒）
const FOLLOW_SPEED = 5.5;   // 目标点跟随速度（1/s）：越小越黏、越顺滑
const FORWARD_MIN = 0.14;   // 前向最小距离：手不会缩回身体里
const FORWARD_MAX = 0.52;   // 前向最大距离：手不会完全伸直去够远处
const SIDE_LIMIT = 0.42;    // 横向夹紧：不跨过身体中线
const UP_OFFSET = 0.04;     // 目标点上抬一点，手腕观感更自然
const SHOULDER_UP = 0.44;   // 手最高不超过肩高 + 0.44m，别把手甩过头顶
const SHOULDER_DOWN = 0.70; // 手最低不低于肩高 - 0.70m
const SHOULDER_BACK = 0.10; // 手不能伸到肩后 0.10m 以外
const REACH_MARGIN = 0.02;  // 肘部不完全打直：留 2% 弯度，避免「锁死」的僵硬感

/* 极向量（手肘朝向）：向外 + 略向后 + 略向下 */
const POLE_OUT = 1.0;
const POLE_BACK = 0.55;
const POLE_DOWN = 0.25;

/* ---- 坐/躺姿：同样改成「方向 + 距离」定姿势 ----
 * 位置盒换成关节角之后，肩的朝向按 ROM 夹、肘的屈曲由「肩→腕距离」唯一确定，
 * 两者都合法，所以任意光标位置都能解出一个不反关节的姿势，手也是真的到得了。 */
const SHOULDER_FLEX = 2.95;  // 肩前屈 ≈ 169°（躺着能把手举到头顶上方；与站姿同步）
const SHOULDER_EXT = 0.70;   // 肩后伸 ≈ 40°
const SHOULDER_ABD = 2.00;   // 肩外展 ≈ 115°
const SHOULDER_ADD = 0.55;   // 肩内收 ≈ 31°
const SEAT_HAND_SINK = 0.03; // 坐/躺姿手往下压的余地（不穿桌面/床面）
const SEAT_FWD_MIN = -0.06;  // 坐/躺姿手最多能落在胸中面之后多少（米）：再往后就是「背手」/穿床

/* ---- 扭转限位 ----
 * IK 只保证「骨骼朝哪指」，绕骨轴的自转它不管；大臂一转，前臂和手掌会跟着整条滚过去。
 * 这里按「相对静息姿势新增了多少自转」夹住：前臂 ≈10°、手腕 ≈20°。 */
const UPPERARM_TWIST = 0.14;      // 大臂绕自身骨轴 ≈ 8°（肩内外旋；之前完全没限）
const UPPERARM_TWIST_SEAT = 0.10;
const ARM_TWIST = 0.18;
const ARM_TWIST_SEAT = 0.12;
const WRIST_TWIST = 0.35;
const WRIST_TWIST_SEAT = 0.24;

/* ---- 站姿肩关节角度 ROM ----
 * 站姿原来只有「可及盒」（按米：前向 0.14~0.52、横向 0.42、肩高 ±）。
 * 盒子管「手能到哪」，管不住「肩转到多少度」；关掉盒子后必须靠角度兜底，
 * 否则光标拉到极远处会把肩解成反关节。数值取成人保守 ROM，与坐姿同一套量级。 */
const S_FLEX_ST = 2.95;   // 肩前屈 ≈ 169°：手能抬到头顶略前（146° 只能到斜上 56°，不够「身体上方」）
const S_EXT_ST = 0.70;    // 肩后伸 ≈ 40°
const S_ABD_ST = 1.92;    // 肩外展 ≈ 110°
const S_ADD_ST = 0.52;    // 肩内收 ≈ 30°
const ELBOW_BEND_MIN = 0.10;  // 肘最小屈曲 ≈ 6°：防止两骨 IK 把手臂拉直锁死
/* 手（腕）相对肩至少要在身体前方这么多米：约等于躯干半厚 + 余量。
 * 可及盒关掉后，光标落在躯干范围内时求交平面在模型中心深度，
 * 世界点就在躯干里甚至肩后，肩→腕的前向分量变负 —— 手会绕到背后穿出来。
 * 这道下限把目标沿身体「前」推出去，手只会停在胸前，不会穿到背侧。 */
const MIN_FRONT = 0.12;

/* 可及盒开关：false = 启用位置盒（默认，恢复原行为）；
 * true = 临时关闭位置夹取，改由肩 ROM + pushInFront 兜底（可用 ws 命令 hand.box 切换）。
 * 肩 ROM 那套只在 boxOff 分支里生效，盒子模式下完全不参与计算。 */
let boxOff = false;

/* 只读：最近一次肩角夹取的输入/输出（度） */
const SROM = { on: false, flex: 0, abd: 0, flexOut: 0, abdOut: 0 };

/* ---- 身体坐标系（同上：站着与世界轴重合，坐/躺跟着身体走） ---- */
const BFH = {
  up: new THREE.Vector3(0, 1, 0),
  out: new THREE.Vector3(1, 0, 0),
  fwd: new THREE.Vector3(0, 0, 1),
  ok: false
};
const _bfA = new THREE.Vector3();
const _bfB = new THREE.Vector3();
const _bfC = new THREE.Vector3();
const _bfQ = new THREE.Quaternion();

function updateBodyFrame(nodes, scene) {
  const hips = nodes.get('hips');
  if (!hips) { BFH.ok = false; return BFH; }
  const torso = nodes.get('chest') || nodes.get('spine');
  if (torso) {
    hips.getWorldPosition(_bfA);
    torso.getWorldPosition(_bfB).sub(_bfA);
    if (_bfB.lengthSq() > 1e-6) BFH.up.copy(_bfB).normalize();
    else BFH.up.set(0, 1, 0).transformDirection(scene.matrixWorld);
  } else {
    BFH.up.set(0, 1, 0).transformDirection(scene.matrixWorld);
  }
  BFH.out.set(1, 0, 0).transformDirection(scene.matrixWorld);
  BFH.out.addScaledVector(BFH.up, -BFH.out.dot(BFH.up));
  /* 躺姿下躯干轴会转到「模型 X」方向，世界 X 去掉躯干分量只剩几厘米残差，
   * 归一化后方向由浮点噪声决定，残差一翻号整条胳膊就按镜像解算 —— 看着就是关节被拧过去。
   * 残差过短时改用 hips 自己的 X 轴，并与残差同号。 */
  if (BFH.out.lengthSq() < 0.0625) {
    hips.getWorldQuaternion(_bfQ);
    _bfC.set(1, 0, 0).applyQuaternion(_bfQ);
    _bfC.addScaledVector(BFH.up, -_bfC.dot(BFH.up));
    if (_bfC.lengthSq() > 1e-4) {
      if (_bfC.dot(BFH.out) < 0) _bfC.negate();
      BFH.out.copy(_bfC);
    }
  }
  if (BFH.out.lengthSq() < 1e-6) BFH.out.set(1, 0, 0).transformDirection(scene.matrixWorld);
  BFH.out.normalize();
  BFH.fwd.copy(BFH.out).cross(BFH.up).normalize();
  BFH.ok = true;
  return BFH;
}

/* 绕 axis 的扭转角（有符号） */
function twistAngle(q, axis) {
  let d = q.x * axis.x + q.y * axis.y + q.z * axis.z;
  let w = q.w;
  /* 四元数 q 与 -q 是同一个朝向。w 为负时 2*atan2 会绕到 ±360° 那一支，
   * 夹取就会按「差 346°」去补转，等于猛拧一下。先统一到 (-180°, 180°]。 */
  if (w < 0) { d = -d; w = -w; }
  return 2 * Math.atan2(d, w);
}

/* 限制骨骼绕自身骨轴的自转（世界空间版）。
 * 必须用世界朝向对比：大臂一转，前臂的「本地角」可能一点没变，
 * 但整条手臂在世界里已经滚过去了 —— 只在本地量会一直量到 0，夹取永远不触发。
 * 绕当前骨向补反向扭转，子节点位置不动，只把滚转压回去。 */
function clampWorldTwist(node, child, restWorldQ, max) {
  if (!node || !child || !restWorldQ || !(max > 0)) return;
  node.updateWorldMatrix(true, false);
  child.updateWorldMatrix(true, false);
  const A = node.getWorldPosition(_tvA);
  const B = child.getWorldPosition(_tvB);
  const axis = _tvB.sub(A);
  if (axis.lengthSq() < 1e-10) return;
  axis.normalize();

  const qW = node.getWorldQuaternion(_tqA);
  const rel = twistAngle(_tqB.copy(qW).multiply(_tqC.copy(restWorldQ).invert()), axis);
  if (Math.abs(rel) <= max) return;

  const ang = THREE.MathUtils.clamp(rel, -max, max) - rel;
  _tqD.setFromAxisAngle(axis, ang);
  const pq = node.parent.getWorldQuaternion(_tqB);
  node.quaternion.premultiply(_tqC.copy(pq).invert().multiply(_tqD).multiply(pq)).normalize();
  node.updateWorldMatrix(false, true);
}

/* ---- 手掌形态：握手的半握拳 ----
 * 每根手指三节各自的弯曲角（弧度，约 52°/63°/29°），拇指另算。
 * 只弯手指，不动手腕：手腕朝向由 IK 决定，硬掰会破坏「顺着光标」的观感。 */
const GRIP_CURL = {
  thumb: [0.30, 0.42, 0.48],
  index: [0.78, 0.98, 0.45],
  middle: [0.92, 1.12, 0.52],
  ring: [0.98, 1.18, 0.54],
  little: [1.04, 1.24, 0.58]
};
/* 手掌朝向参考：VRM 规范的 T-pose 手掌朝下，归一化骨骼静息即世界轴，
 * 因此每个指节的屈曲轴 = cross(指骨方向, (0,-1,0))，绕它正向旋转就是握向掌心。 */
const PALM_DOWN = new THREE.Vector3(0, -1, 0);
const FINGER_SEGS = {
  thumb: ['ThumbMetacarpal', 'ThumbProximal', 'ThumbDistal'],
  index: ['IndexProximal', 'IndexIntermediate', 'IndexDistal'],
  middle: ['MiddleProximal', 'MiddleIntermediate', 'MiddleDistal'],
  ring: ['RingProximal', 'RingIntermediate', 'RingDistal'],
  little: ['LittleProximal', 'LittleIntermediate', 'LittleDistal']
};

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v5 = new THREE.Vector3();
const _v6 = new THREE.Vector3();
const _v7 = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _aim = new THREE.Vector3();
const _elbow = new THREE.Vector3();
const _elbow2 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _clampV = new THREE.Vector3();
const _shL = new THREE.Vector3();
const _bodyL = new THREE.Vector3();
const _elbL = new THREE.Vector3();
const _elbF = new THREE.Vector3();
const _outW = new THREE.Vector3();
const _fwdW = new THREE.Vector3();
const _upW = new THREE.Vector3();
const _camPos = new THREE.Vector3();
const _camFwd = new THREE.Vector3();
const _depthV = new THREE.Vector3();
const _proj = new THREE.Vector3();
const _proj2 = new THREE.Vector3();
const _anchorW = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _q3 = new THREE.Quaternion();
const _tvA = new THREE.Vector3();
const _tvB = new THREE.Vector3();
const _tqA = new THREE.Quaternion();
const _tqB = new THREE.Quaternion();
const _tqC = new THREE.Quaternion();
const _tqD = new THREE.Quaternion();
const IDENT = new THREE.Quaternion();

/* 每只手的测量结果（复用对象，避免每帧 new） */
const PM = {
  left: { w: 0, d: 0, inner: 0, outer: 0, hold: 0 },
  right: { w: 0, d: 0, inner: 0, outer: 0, hold: 0 }
};

/* 光标到手掌的像素距离 → 权重 + 各圈半径（像素）
 * anchorWorld 是「这只手已经抬到的位置」：测量时取它和静息位置里更近的那个。
 * 否则抬手时手离开静息位，光标反而被判成「离手掌很远」，抬到一半就脱锁。 */
function measureHand(hand, camera, pointer, out, anchorWorld, ofs, ofsPx) {
  hand.getWorldPosition(_v1);
  camera.getWorldPosition(_camPos);
  /* 深度取「沿视线方向」的分量：透视缩放只取决于它。
   * 再减掉模型的世界位移（ofs），把测量放回「模型在原点」的坐标里。 */
  camera.getWorldDirection(_camFwd);
  _depthV.copy(_v1).sub(_camPos);
  if (ofs) _depthV.sub(ofs);
  const depth = Math.max(0.2, _depthV.dot(_camFwd));

  const focal = (window.innerHeight / 2) / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  hand.getWorldScale(_scale);
  // 用三轴平均缩放（length() 对单位缩放会给 1.73，感应区会莫名其妙变大）
  const s = Math.max(0.05, (Math.abs(_scale.x) + Math.abs(_scale.y) + Math.abs(_scale.z)) / 3);
  const k = focal / depth;

  out.inner = RADIUS * s * k;
  out.outer = (RADIUS + PRE_MARGIN) * s * k;
  out.hold = (RADIUS + HOLD_MARGIN) * s * k;

  const screenDist = (p) => {
    _proj.copy(p);
    if (ofs) _proj.sub(ofs);
    _proj.project(camera);
    const sx = (_proj.x * 0.5 + 0.5) * window.innerWidth;
    const sy = (-_proj.y * 0.5 + 0.5) * window.innerHeight;
    const cx = pointer.x - (ofsPx ? ofsPx.x : 0);
    const cy = pointer.y - (ofsPx ? ofsPx.y : 0);
    return Math.hypot(cx - sx, cy - sy);
  };

  out.d = screenDist(_v1);
  if (anchorWorld) out.d = Math.min(out.d, screenDist(anchorWorld));

  if (out.d >= out.outer) out.w = 0;
  else if (out.d <= out.inner) out.w = 1;
  else out.w = 1 - (out.d - out.inner) / Math.max(1e-3, out.outer - out.inner);
  return out;
}

/* 把目标点夹进「这条胳膊够得到、且不违反关节限制」的盒子（模型局部空间）
 * shLocal / bodyX 由 solveArm 算好传进来：VRM0 与 VRM1 的左右镜像相反，
 * 外侧方向必须按骨架实际位置判断，写死 side==='left' ? -1 : 1 会把肘点算到身体里。 */
function clampToReachable(targetWorld, scene, shLocal, bodyX, outwardSign) {
  const out = _clampV.copy(targetWorld);
  scene.worldToLocal(out);

  // 横向：不越过身体中线（离中轴至少 4cm）
  if (outwardSign > 0) out.x = THREE.MathUtils.clamp(out.x, bodyX + 0.04, bodyX + SIDE_LIMIT);
  else out.x = THREE.MathUtils.clamp(out.x, bodyX - SIDE_LIMIT, bodyX - 0.04);

  // 纵向：肩高上下限，别把手甩过头顶、也别垂到膝盖
  out.y = THREE.MathUtils.clamp(out.y, shLocal.y - SHOULDER_DOWN, shLocal.y + SHOULDER_UP);

  // 前向：不伸到背后，也不缩回胸腔
  out.z = THREE.MathUtils.clamp(out.z, Math.max(FORWARD_MIN, shLocal.z - SHOULDER_BACK), FORWARD_MAX);

  return scene.localToWorld(out);
}

/* 站姿肩关节角度夹取（可及盒关闭时的替代）：与坐姿 clampSeatArm 同一套算法，
 * 只把「肩→腕」方向按 ROM 夹角，距离保持不变 —— 手该伸多远还是多远，
 * 只是不允许肩转到非生理角度（举过头顶、甩到背后、横穿身体）。 */
const _srD = new THREE.Vector3();
const _srV = new THREE.Vector3();

function clampShoulderRom(targetWorld, shoulderWorld, outwardSign) {
  if (!BFH.ok) return targetWorld;
  const out = _srD.copy(targetWorld).sub(shoulderWorld);
  const d = out.length();
  if (d < 1e-5) return targetWorld;

  const f = out.dot(BFH.fwd);
  const u = -out.dot(BFH.up);                        // 沿「手自然垂下」为正
  const o = out.dot(BFH.out) * outwardSign;
  const flex = Math.atan2(f, u);
  const abd = Math.atan2(o, Math.max(1e-5, Math.hypot(f, u)));
  const flexC = THREE.MathUtils.clamp(flex, -S_EXT_ST, S_FLEX_ST);
  const abdC = THREE.MathUtils.clamp(abd, -S_ADD_ST, S_ABD_ST);
  const D2R = 180 / Math.PI;
  SROM.on = true;
  SROM.flex = flex * D2R; SROM.abd = abd * D2R;
  SROM.flexOut = flexC * D2R; SROM.abdOut = abdC * D2R;
  if (flexC === flex && abdC === abd) return targetWorld;

  const cf = Math.cos(flexC), sf = Math.sin(flexC), ca = Math.cos(abdC), sa = Math.sin(abdC);
  _srV.set(0, 0, 0)
    .addScaledVector(BFH.fwd, sf * ca)
    .addScaledVector(BFH.up, -cf * ca)
    .addScaledVector(BFH.out, sa * outwardSign)
    .normalize();
  return _srD.copy(shoulderWorld).addScaledVector(_srV, d);
}

/* 手不许落后于「肩前 MIN_FRONT」这一层：超界的点沿身体前向推出去，
 * 上下左右的分量一个不动，所以手是「贴着身前那一面走」而不是被整体拉走。 */
const _fpV = new THREE.Vector3();

function pushInFront(targetWorld, shoulderWorld, minFront) {
  if (!BFH.ok) return targetWorld;
  const d = _fpV.copy(targetWorld).sub(shoulderWorld);
  const f = d.dot(BFH.fwd);
  if (f >= minFront) return targetWorld;
  return _fpV.copy(targetWorld).addScaledVector(BFH.fwd, minFront - f);
}

/* 坐/躺姿：用「肩→腕」的方向 + 距离定姿势，不再用位置盒。
 * 方向按肩 ROM 夹（前屈/后伸/外展/内收），距离唯一决定肘的屈曲角（余弦定理），
 * 于是任意光标位置都映射成一个合法姿势 —— 不会因为盒子太紧而「跟不动」，
 * 也不会因为太松而把折叠的胳膊拽成反关节。 */
const _caDir = new THREE.Vector3();
const _caR = new THREE.Vector3();
const _caB = new THREE.Vector3();

function clampSeatArm(targetWorld, shoulderWorld, restWorld, outwardSign, dMin, dMax) {
  const v = _caDir.copy(targetWorld).sub(shoulderWorld);
  const d = v.length();
  if (d < 1e-5) return null;
  v.divideScalar(d);

  const f = v.dot(BFH.fwd);
  const u = -v.dot(BFH.up);              // 沿「手自然垂下」方向的分量
  const o = v.dot(BFH.out) * outwardSign;

  const flex = THREE.MathUtils.clamp(Math.atan2(f, u), -SHOULDER_EXT, SHOULDER_FLEX);
  const abd = THREE.MathUtils.clamp(
    Math.atan2(o, Math.max(1e-5, Math.hypot(f, u))), -SHOULDER_ADD, SHOULDER_ABD);
  const cf = Math.cos(flex), sf = Math.sin(flex);
  const ca = Math.cos(abd), sa = Math.sin(abd);

  v.set(0, 0, 0)
    .addScaledVector(BFH.fwd, sf * ca)
    .addScaledVector(BFH.up, -cf * ca)
    .addScaledVector(BFH.out, sa * outwardSign)
    .normalize();

  _caR.copy(shoulderWorld).addScaledVector(v, THREE.MathUtils.clamp(d, dMin, dMax));

  /* 手不许跑到身体背面：躺姿里「背面」就是床里，坐姿里就是背后 —— 都会穿模，
   * 观感也不对（跟随应该是「往前伸手」，不是「背手」）。
   * 与站姿的 SHOULDER_BACK 同口径：肩后再多给 SEAT_BACK_MAX。 */
  _caB.copy(_caR).sub(shoulderWorld);
  const back = _caB.dot(BFH.fwd);
  if (back < SEAT_FWD_MIN) {
    _caR.addScaledVector(BFH.fwd, SEAT_FWD_MIN - back);
    _caB.copy(_caR).sub(shoulderWorld);
    const dd = _caB.length();
    if (dd > 1e-5) {
      _caR.copy(shoulderWorld).addScaledVector(_caB.divideScalar(dd), THREE.MathUtils.clamp(dd, dMin, dMax));
    }
  }
  // 手不能按到桌面/床面以下
  if (restWorld) {
    const floorY = restWorld.y - SEAT_HAND_SINK;
    if (_caR.y < floorY) _caR.y = floorY;
  }
  return _caR;
}
/* 光标世界点 → 目标点（局部夹前向 + 微抬） */
function computeTarget(pointerWorld, vrm, out) {
  const scene = vrm.scene;
  out.copy(pointerWorld);
  if (boxOff) {
    /* 可及盒关闭：不再夹局部前向/横向，只保留一点上抬（站姿模型只绕 Y 旋转，世界 y = 局部 y） */
    out.y += UP_OFFSET;
    return out;
  }
  scene.worldToLocal(out);
  out.z = THREE.MathUtils.clamp(out.z, FORWARD_MIN, FORWARD_MAX);
  out.x = THREE.MathUtils.clamp(out.x, -SIDE_LIMIT, SIDE_LIMIT);
  out.y += UP_OFFSET;
  scene.localToWorld(out);
  return out;
}

/* 把 node→child 这条骨段从当前世界方向 aim 到 targetPos（weight 部分混合） */
function aimBone(node, child, targetPos, weight) {
  const p = node.getWorldPosition(_v5);
  const cur = child.getWorldPosition(_v6).sub(p);
  const want = _v7.copy(targetPos).sub(p);
  if (cur.lengthSq() < 1e-10 || want.lengthSq() < 1e-10) return;

  cur.normalize();
  want.normalize();

  // 世界空间增量：cur → want
  _q1.setFromUnitVectors(cur, want);
  if (weight < 1) _q1.slerp(IDENT, 1 - weight);

  // 换算到父空间：p⁻¹ · Δ · p
  const pq = node.parent.getWorldQuaternion(_q2);
  const inv = _q3.copy(pq).invert();
  const localDelta = inv.multiply(_q1).multiply(pq);

  node.quaternion.premultiply(localDelta).normalize();
  // 这一步必须做：下一段骨要读更新后的世界位置
  node.updateWorldMatrix(false, true);
}

/* 两骨解析 IK（肩 → 肘 → 手）
 * free=true 时跳过「可及盒」夹取（前向距离 / 横向 ±SIDE_LIMIT / 不过身体中线），
 * 只保留臂长约束 —— 藏身抓边要求手必须精确落在边线上，不能被盒子拽走。 */
export function solveArm(side, targetWorld, weight, vrm, nodes, free, seated, restBone) {
  const up = nodes.get(side + 'UpperArm');
  const lo = nodes.get(side + 'LowerArm');
  const hand = nodes.get(side + 'Hand');
  if (!up || !lo || !hand) return false;

  up.updateWorldMatrix(true, true);

  const scene = vrm.scene;
  scene.updateWorldMatrix(true, false);

  const S = up.getWorldPosition(_v1);
  const E = lo.getWorldPosition(_v2);
  const H = hand.getWorldPosition(_v3);
  const l1 = S.distanceTo(E);
  const l2 = E.distanceTo(H);
  if (l1 < 1e-4 || l2 < 1e-4) return false;

  const bf = updateBodyFrame(nodes, scene);

  /* 外侧方向：肩相对身体中轴（胸/脊柱）的横向偏移方向。
   * 不写死 side，VRM0/VRM1 左右镜像不同，写死会把肘点算进身体里。 */
  const shLocal = _shL.copy(S);
  scene.worldToLocal(shLocal);
  const ref = nodes.get('chest') || nodes.get('spine') || nodes.get('hips');
  let bodyX = 0;
  if (ref) {
    ref.getWorldPosition(_bodyL);
    scene.worldToLocal(_bodyL);
    bodyX = _bodyL.x;
  }
  const outwardSign = Math.sign(shLocal.x - bodyX) || (side === 'left' ? 1 : -1);

  let target;
  const reach = l1 + l2;
  /* 肘不完全打直：留长度余量之外，再按「最小屈曲角」反算距离上限，防手臂被拉成直线。
   * 只作用于站姿；坐/躺姿的屈肘量由坐姿夹取里的 dMin/dMax 决定，手感保持不变。 */
  const dMaxElbow = Math.sqrt(l1 * l1 + l2 * l2 + 2 * l1 * l2 * Math.cos(ELBOW_BEND_MIN));
  const dMax = seated
    ? reach * (1 - REACH_MARGIN)
    : Math.min(reach * (1 - REACH_MARGIN), dMaxElbow);
  const dMin = Math.abs(l1 - l2) * 1.02 + 1e-3;

  if (free) target = targetWorld;
  else if (seated) target = clampSeatArm(targetWorld, S, (restBone && restBone.ok) ? restBone.pos : null,
    outwardSign, dMin, dMax) || targetWorld;
  else if (boxOff) target = pushInFront(clampShoulderRom(targetWorld, S, outwardSign), S, MIN_FRONT);
  else target = clampToReachable(targetWorld, scene, shLocal, bodyX, outwardSign);

  const dir = _dir.copy(target).sub(S);
  let d0 = dir.length();
  if (d0 < 1e-4) return false;
  dir.divideScalar(d0);

  let aimPoint = _aim.copy(S).addScaledVector(dir, Math.min(dMax, Math.max(dMin, d0)));

  /* 二次夹取：目标超出臂长时会沿原方向继续前伸到 dMax，
   * 这一步可能越过身体中线、扎进躯干 —— 所以对「延伸后的可达点」再夹一次。
   * 坐/躺姿已经用身体坐标夹过了，这里再来一次世界盒会把躺姿的手拽到身体上方。 */
  if (!free && !seated) {
    aimPoint.copy(boxOff
      ? pushInFront(clampShoulderRom(aimPoint, S, outwardSign), S, MIN_FRONT)
      : clampToReachable(aimPoint, scene, shLocal, bodyX, outwardSign));
  }
  if (free) aimPoint.copy(S).addScaledVector(dir, Math.min(dMax, Math.max(dMin, d0)));

  let aimDir = _dir.copy(aimPoint).sub(S);
  let dist = aimDir.length();
  if (dist < 1e-4) return false;
  aimDir.divideScalar(dist);

  // 夹取后仍需落在臂长范围内（夹到盒子外侧时沿同方向回缩）
  if (dist > dMax) {
    dist = dMax;
    aimPoint.copy(S).addScaledVector(aimDir, dist);
  } else if (dist < dMin) {
    dist = dMin;
    aimPoint.copy(S).addScaledVector(aimDir, dist);
  }

  // 余弦定理：肘点沿目标方向的投影 a、垂直分量 h
  const a = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist);
  const h = Math.sqrt(Math.max(0, l1 * l1 - a * a));

  /* 极向量：外 + 后 + 下（对照 Mate-Engine 的 GetElbowHint），
   * 去掉沿目标方向的分量后就是肘点绕目标轴的偏移方向。 */
  const outW = bf.ok ? _outW.copy(bf.out).multiplyScalar(1) : _outW.set(outwardSign, 0, 0).transformDirection(scene.matrixWorld);
  const fwdW = bf.ok ? _fwdW.copy(bf.fwd) : _fwdW.set(0, 0, 1).transformDirection(scene.matrixWorld);
  const upW = bf.ok ? _upW.copy(bf.up) : _upW.set(0, 1, 0).transformDirection(scene.matrixWorld);

  const poleOf = (sign, out) => {
    out.copy(outW).multiplyScalar(POLE_OUT * sign)
      .addScaledVector(fwdW, -POLE_BACK)
      .addScaledVector(upW, -POLE_DOWN);
    out.addScaledVector(aimDir, -out.dot(aimDir));
    if (out.lengthSq() < 1e-8) {
      // 退化成与目标同向：任取一个垂直方向兜底
      out.copy(upW).addScaledVector(aimDir, -upW.dot(aimDir));
      if (out.lengthSq() < 1e-8) out.set(1, 0, 0);
    }
    return out.normalize();
  };

  /* 两个镜像的肘点都算出来，取「更靠身体外侧」的那个。
   * 只往一侧押注会在某些目标方向上把肘点算进躯干（大臂穿模、看着像反关节）。 */
  let elbow = _elbow.copy(S).addScaledVector(aimDir, a).addScaledVector(poleOf(1, _p1), h);
  if (h > 1e-4) {
    const alt = _elbow2.copy(S).addScaledVector(aimDir, a).addScaledVector(poleOf(-1, _p2), h);
    _elbL.copy(elbow);
    scene.worldToLocal(_elbL);
    const outMain = (_elbL.x - bodyX) * outwardSign;
    _elbL.copy(alt);
    scene.worldToLocal(_elbL);
    const outAlt = (_elbL.x - bodyX) * outwardSign;
    if (outAlt > outMain) elbow = alt;

    /* 肘也别落到身体背面去（躺姿里就是扎进床）：主解把肘放到胸平面之后、
     * 另一支明显更靠前时，改用另一支。位置误差不变，只是换了臂平面。 */
    const fwdMain = _elbF.copy(elbow).sub(S).dot(bf.fwd);
    const fwdAlt = _elbF.copy(alt).sub(S).dot(bf.fwd);
    if (fwdMain < -0.05 && fwdAlt > fwdMain + 0.02) elbow = alt;
  }

  aimBone(up, lo, elbow, weight);

  /* 大臂的轴向自转压回静息：这一步绕「肩→肘」轴转，肩膀和肘不动，手会被甩开，
   * 所以夹完必须再解一次前臂把手拉回目标。顺序反了（先夹后 aim）等于白夹 ——
   * aim 的最小旋转本身就在「新骨向」上带出滚转，滚回去看着就是「肩拧了」。 */
  if (restBone && restBone.upW) {
    clampWorldTwist(up, lo, restBone.upW, seated ? UPPERARM_TWIST_SEAT : UPPERARM_TWIST);
  }
  aimBone(lo, hand, aimPoint, weight);

  /* 去掉多余的自转：大臂一转，前臂和手掌会跟着整条滚过去（躺姿里最明显，
   * 看着像胳膊被拧成麻花）。绕骨轴转不改变手的位置，只把滚转压回静息。
   * 基准用「该手在静息时采到的世界朝向」，不能用上一帧的姿势 —— 那样会一帧放 10°、
   * 越转越多。 */
  if (restBone) {
    clampWorldTwist(lo, hand, restBone.loW || null, seated ? ARM_TWIST_SEAT : ARM_TWIST);
    const finger = nodes.get(side + 'MiddleProximal')
      || nodes.get(side + 'IndexProximal')
      || nodes.get(side + 'MiddleIntermediate');
    if (finger) clampWorldTwist(hand, finger, restBone.handW || null, seated ? WRIST_TWIST_SEAT : WRIST_TWIST);
  }
  return true;
}

/* 采集 5 指 × 3 节的静息四元数 + 屈曲轴。归一化骨骼的静息为单位四元数，
 * 所以「子骨骼相对本节的偏移」直接就是本节局部空间里的指骨方向。 */
function buildGrip(vrm) {
  const hum = vrm.humanoid;
  const out = { left: [], right: [] };
  if (!hum || typeof hum.getNormalizedBoneNode !== 'function') return out;

  for (const side of ['left', 'right']) {
    for (const f of Object.keys(FINGER_SEGS)) {
      const nodes = FINGER_SEGS[f].map((seg) => hum.getNormalizedBoneNode(side + seg));
      const angles = GRIP_CURL[f];
      const dir = new THREE.Vector3();

      /* 掌心方向：优先用模型自带的屈指弧度反推（cross(第一节, 第二节) 就指向掌心），
       * 手指是直的（规范 T-pose）才退回「掌面朝下」。有些模型的 T-pose 掌面朝前，
       * 写死朝下会让手指往手背方向翻 —— 那就是明显的穿帮。 */
      const palm = new THREE.Vector3().copy(PALM_DOWN);
      if (nodes[0] && nodes[1] && nodes[2]) {
        const d1 = new THREE.Vector3().copy(nodes[1].position).normalize();
        const d2 = new THREE.Vector3().copy(nodes[2].position).normalize();
        // cross(d1, d2) 是「从 d1 转到 d2」的旋转轴，即屈曲轴；掌心方向 = cross(屈曲轴, 指骨方向)
        const bendAxis = new THREE.Vector3().crossVectors(d1, d2);
        if (bendAxis.length() > 0.1) {
          palm.crossVectors(bendAxis.normalize(), d1);
          if (palm.lengthSq() > 1e-8) palm.normalize();
        }
      }

      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (!node) continue;
        const next = nodes[i + 1];
        // 指骨方向：优先取下一节骨骼的静息偏移，没有（末节）就取本节自身的偏移
        if (next) dir.copy(next.position);
        else dir.copy(node.position);
        if (dir.lengthSq() < 1e-10) continue;
        dir.normalize();
        const axis = new THREE.Vector3().crossVectors(dir, palm);
        if (axis.lengthSq() < 1e-10) continue;   // 指骨朝上下时无解，跳过这一节
        axis.normalize();
        out[side].push({
          node,
          rest: node.quaternion.clone(),
          axis,
          angle: angles[i],
          q: new THREE.Quaternion()
        });
      }
    }
  }
  return out;
}

/* 按权重把手指从静息弯到「握手」的弧度 */
function applyGrip(grip, weight) {
  if (!grip) return;
  for (const j of grip) {
    j.q.setFromAxisAngle(j.axis, j.angle * weight);
    j.node.quaternion.copy(j.rest).multiply(j.q);
  }
}

/* 把手掌当前的屏幕像素坐标带回给上层：拉拽判定只看「光标比手掌领先多少像素」，
 * 世界/模型局部/窗口偏移之间来回换算太容易算错（scene.position.x 会被重复扣一次），
 * 直接用投影后的像素，换缩放、换窗口位置都不会失真。 */
function info(side, nodes, camera, weight) {
  const out = { side: side || null, weight: weight || 0, hand: null };
  if (!side || !nodes || !camera) return out;
  const handNode = nodes.get(side + 'Hand');
  if (!handNode) return out;
  handNode.getWorldPosition(_v1).project(camera);
  out.hand = {
    x: (_v1.x * 0.5 + 0.5) * window.innerWidth,
    y: (-_v1.y * 0.5 + 0.5) * window.innerHeight
  };
  return out;
}

export function createHandFollow() {
  const w = { left: 0, right: 0 };
  const target = new THREE.Vector3();
  let hasTarget = false;
  let engaged = null;   // 'left' | 'right' | null
  // 记录每只手已经抬到的位置（模型局部坐标），供下一帧的量距用
  const anchor = {
    left: { v: new THREE.Vector3(), ok: false },
    right: { v: new THREE.Vector3(), ok: false }
  };
  let vrmRef = null;
  let grip = null;
  let gripVrm = null;
  const gripOn = { left: false, right: false };
  /* 扭转基准：手没被 IK 碰过时的前臂/手掌本地角。只在权重≈0 时刷新，
   * 否则基准会跟着被自己改过的姿势跑。 */
  const restBone = {
    left: { upW: new THREE.Quaternion(), loW: new THREE.Quaternion(), handW: new THREE.Quaternion(), pos: new THREE.Vector3(), ok: false },
    right: { upW: new THREE.Quaternion(), loW: new THREE.Quaternion(), handW: new THREE.Quaternion(), pos: new THREE.Vector3(), ok: false }
  };
  const anchorWorld = (side) => (anchor[side].ok
    ? _anchorW.copy(anchor[side].v).applyMatrix4(vrmRef.scene.matrixWorld)
    : null);

  function reset() {
    w.left = 0;
    w.right = 0;
    engaged = null;
    hasTarget = false;
    anchor.left.ok = false;
    anchor.right.ok = false;
    restBone.left.ok = false;
    restBone.right.ok = false;
    grip = null;
    gripVrm = null;
    gripOn.left = false;
    gripOn.right = false;
  }

  /* ctx: { enabled, vrm, nodes, camera, pointer:{x,y,inside}, pointerWorld, blocked,
   *        lying, pullLock } */
  function apply(dt, ctx) {
    const { enabled, vrm, nodes, camera, pointer, pointerWorld, blocked, lying, pullLock, originOffset, originOffsetPx } = ctx;
    /* 坐姿与站姿同一套跟法：位置盒 + computeTarget + 站立扭转限位。
     * 只有「坐久了躺下」才走身体坐标那套（lying 由 pet.js 传 seat.lying），
     * 因为躺姿里模型局部 +Z 已经不是「前」了，位置盒会把手拽到身体上方。 */
    const seated = !!ctx.seated && !!lying;
    if (!vrm || !vrm.humanoid) { reset(); return info(null, nodes, camera); }
    vrmRef = vrm;

    /* 1) 感应 + 锁定（滞回）：吸入后看释放圈，而不是内圈，否则抬手抬到一半就掉权重。
     * pullLock：被拉走期间必须锁死这只手 —— 窗口在动、光标局部坐标瞬变，
     * 按普通释放圈判定会中途脱锁，拉拽状态机直接被掐断。 */
    const lock = pullLock || null;
    const live = enabled && !blocked && pointer && pointer.inside && pointerWorld;
    if (!live) {
      if (!lock) engaged = null;
    } else {
      const lh = nodes.get('leftHand');
      const rh = nodes.get('rightHand');
      if (lh) measureHand(lh, camera, pointer, PM.left, anchorWorld('left'), originOffset, originOffsetPx); else PM.left.w = 0;
      if (rh) measureHand(rh, camera, pointer, PM.right, anchorWorld('right'), originOffset, originOffsetPx); else PM.right.w = 0;

      if (!engaged) {
        const cand = PM.left.w >= PM.right.w ? 'left' : 'right';
        if (PM[cand].w >= ENGAGE) engaged = cand;
      } else {
        // 光标明确压到另一只手上时换手，避免抬着一只手去够另一只手
        const other = engaged === 'left' ? 'right' : 'left';
        if (PM[other].w >= 0.85 && PM[other].w > PM[engaged].w + 0.15) {
          engaged = other;
          anchor[engaged].ok = false;
        }
      }
      if (!engaged) {
        anchor.left.ok = false;
        anchor.right.ok = false;
      } else if (!lock && PM[engaged].d > PM[engaged].hold) {
        engaged = null;
        anchor.left.ok = false;
        anchor.right.ok = false;
      }
    }

    /* 2) 权重：锁住的那只手目标权重 1，另一只 0；进快出慢 */
    const wantW = {
      left: engaged === 'left' ? 1 : 0,
      right: engaged === 'right' ? 1 : 0
    };
    for (const side of ['left', 'right']) {
      const t = wantW[side];
      const cur = w[side];
      const rate = dt / (t > cur ? BLEND_IN : BLEND_OUT);
      w[side] = THREE.MathUtils.clamp(cur + Math.sign(t - cur) * Math.min(Math.abs(t - cur), rate), 0, 1);
    }

    /* 3) 手掌形态：握手。只弯被吸住的那只手，另一只保持原样；
     * 权重回落后写回静息，松手后不会留着一只攥紧的拳头。 */
    if (!grip || gripVrm !== vrm) {
      grip = buildGrip(vrm);
      gripVrm = vrm;
      gripOn.left = false;
      gripOn.right = false;
    }
    for (const s of ['left', 'right']) {
      const g = grip[s];
      if (!g || !g.length) continue;
      if (w[s] > 0.001) { applyGrip(g, Math.min(1, w[s])); gripOn[s] = true; }
      else if (gripOn[s]) { applyGrip(g, 0); gripOn[s] = false; }
    }

    const side = w.left >= w.right ? 'left' : 'right';
    const weight = Math.max(w.left, w.right);
    if (weight <= 0.002) { hasTarget = false; return info(engaged, nodes, camera); }

    /* 4) 目标点低通：光标 30Hz 一跳，跟太快就是「甩」，这里压到慢半拍 */
    if (pointer && pointer.inside && pointerWorld) {
      if (seated) {
        /* 坐/躺姿：不做世界盒夹取（那会把躺姿的手拽到身体上方），
         * 只沿身体「上」轻抬一点，真正的范围由 solveArm 里的坐姿夹取负责。 */
        _v1.copy(pointerWorld).addScaledVector(BFH.up, UP_OFFSET);
      } else {
        computeTarget(pointerWorld, vrm, _v1);
      }
      if (!hasTarget) { target.copy(_v1); hasTarget = true; }
      else target.lerp(_v1, 1 - Math.exp(-dt * FOLLOW_SPEED));
    }
    if (!hasTarget) return info(engaged, nodes, camera, weight);

    /* 4b) 被拉走：手臂必须始终水平 —— 目标点不再跟着光标的 y/z 走，
     * 直接落在「肩高、沿当前水平方向、满臂长」的位置（等于被平着拽住手腕）。
     * 横向仍由光标驱动（外层按像素残差平移模型），所以无论拉多快，
     * 大臂小臂都在同一个水平面上，不会因为光标上下漂而垂手/翘手。 */
    if (ctx.levelW > 0.001) {
      const upN = nodes.get(side + 'UpperArm');
      const loN = nodes.get(side + 'LowerArm');
      const hdN = nodes.get(side + 'Hand');
      if (upN && loN && hdN) {
        upN.updateWorldMatrix(true, false);
        const S = upN.getWorldPosition(_v5);
        const E = loN.getWorldPosition(_v6);
        const Hh = hdN.getWorldPosition(_v7);
        const reach = S.distanceTo(E) + E.distanceTo(Hh);
        /* 水平方向 = 屏幕「拉动侧」在地面上的方向，用相机右轴取，不再用「肩→手」的
         * 当前朝向 —— 那是拿 IK 的输出当下一帧的输入，手臂会自激抖动（抖一下方向就变，
         * 变完再抖回来）。相机右轴只跟视角有关，拉多久都是同一条线。 */
        _dir.set(1, 0, 0).applyQuaternion(camera.quaternion);
        _dir.y = 0;
        if (_dir.lengthSq() < 1e-6) _dir.set(1, 0, 0);
        _dir.normalize().multiplyScalar((ctx.levelDir || 1) > 0 ? 1 : -1);
        _v1.copy(S).addScaledVector(_dir, reach * 0.98);
        _v1.y = S.y;
        target.lerp(_v1, Math.min(1, ctx.levelW));
      }
    }

    /* 扭转基准：这只手还没被碰过时才刷新 */
    const loNode = nodes.get(side + 'LowerArm');
    const handNode0 = nodes.get(side + 'Hand');
    if (loNode && handNode0 && (w[side] <= 0.01 || !restBone[side].ok)) {
      const upNode = nodes.get(side + 'UpperArm');
      if (upNode) restBone[side].upW.copy(upNode.getWorldQuaternion(_tqA));
      restBone[side].loW.copy(loNode.getWorldQuaternion(_tqA));
      restBone[side].handW.copy(handNode0.getWorldQuaternion(_tqA));
      handNode0.getWorldPosition(restBone[side].pos);
      restBone[side].ok = true;
    }

    solveArm(side, target, weight, vrm, nodes, false, seated, restBone[side].ok ? restBone[side] : null);

    /* 5) 记下这只手现在的世界位置（转成模型局部，模型走动也不失效） */
    if (engaged) {
      const handNode = nodes.get(engaged + 'Hand');
      if (handNode) {
        vrm.scene.worldToLocal(handNode.getWorldPosition(anchor[engaged].v));
        anchor[engaged].ok = true;
      }
    }
    return info(engaged, nodes, camera, weight);
  }

  /* 临时：手部可及盒开关（true = 关闭位置夹取，改由肩 ROM 兜底）。返回当前状态。 */
  function setBox(off) {
    boxOff = !!off;
    return boxOff;
  }

  function debug() {
    return {
      boxOff,
      engaged: engaged,
      weights: { left: +w.left.toFixed(2), right: +w.right.toFixed(2) },
      rom: SROM.on
        ? { flex: +SROM.flex.toFixed(1), abd: +SROM.abd.toFixed(1),
            flexOut: +SROM.flexOut.toFixed(1), abdOut: +SROM.abdOut.toFixed(1) }
        : null
    };
  }

  return { apply, reset, debug, setBox, get boxOff() { return boxOff; }, get weights() { return { ...w }; }, get engaged() { return engaged; } };
}

