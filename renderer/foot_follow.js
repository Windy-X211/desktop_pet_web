/* ============================ 脚部跟随光标 ============================
 * 与 hand_follow.js 同一条链路：「感应区 → 滞回锁定 → 可及盒 → 两骨解析 IK → 低通平滑」，
 * 但腿的生理约束和手完全不是一回事，这里逐条列清楚：
 *
 * 1) 髋关节：前屈 ≤ 0.40m、后伸 ≤ 0.13m、外展 ≤ 0.20m、内收到离中线 4cm 就停。
 *    双脚交叉是最容易穿模的姿势，宁可「够不着」也不让它跨过去。
 * 2) 膝关节：只能屈、不能反折。极向量取「脚尖方向」（前）+ 少量外展，
 *    并且两个镜像解里取更朝前的那个；只往一侧押注会算出反关节。
 * 3) 高度：抬脚上限 0.34m（再高就得屈髋屈膝成套，站姿下看着像下跪），
 *    下沉上限 0.06m（脚不能陷进地板）。
 * 4) 踝关节：小腿一转，脚背就会整个翻过去，所以 IK 之后把脚骨的「世界朝向」
 *    按权重拉回静息朝向（脚掌保持水平），抬脚时再给一点脚尖下垂。
 * 5) 平滑：低通 + 进快出慢，比手更黏（腿是长杠杆，1px 的抖都会被放大成甩腿）。
 *
 * 与手一样，全程只用世界空间的方向差换算到父空间，不依赖骨骼局部轴向。
 */
import * as THREE from 'three';

/* ---- 感应区 / 权重 ---- */
const RADIUS = 0.17;        // 内圈半径（米，按脚骨世界缩放换算）
const PRE_MARGIN = 0.11;    // 外圈余量
const HOLD_MARGIN = 0.30;   // 释放圈（滞回）
const ENGAGE = 0.60;        // 吸入门槛
const BLEND_IN = 0.36;      // 权重上升时间（秒）
const BLEND_OUT = 0.55;     // 权重回落时间（秒）
const FOLLOW_SPEED = 4.2;   // 目标点跟随速度（1/s）

/* ---- 髋关节 / 腿长限位（米，相对静息站姿） ---- */
const HIP_ABDUCT = 0.38;    // 外展上限（≈27° 髋外展，成人正常活动度的量级）
const HIP_ADDUCT = 0.16;    // 内收上限（≈11°）
const MID_GAP = 0.04;       // 离身体中线的安全距
const FOOT_FORWARD = 0.40;  // 前伸（髋前屈）
const FOOT_BACK = -0.13;    // 后伸（髋后伸）
const LIFT_MAX = 0.58;      // 抬脚上限：大腿能抬到接近水平（高抬腿），再高就成了抱膝
const SINK_MAX = 0.06;      // 下沉上限（别陷进地板）
const REACH_MARGIN = 0.005; // 膝不完全打直：0.5%（腿比手长得多，留 2% 就会把人拽离地面）

/* ---- 踝关节 ---- */
const ANKLE_FOLLOW = 0.78;  // 踝关节跟随胫骨的比例（1=完全软垂，0=焊死在水平）
const ANKLE_MAX = 0.65;     // 相对胫骨的最大转角 ≈ 37°（踝关节生理范围）
const LIFT_TOE = 0.28;      // 抬脚时额外脚尖下垂（弧度）

/* ---- 扭转限位：IK 只保证「方向对」，绕骨轴的自转是自由的，
 * 大角度外展/内收时那点自转会被放大成「腿被拧了一圈」（小腿肚转到前面、脚腕翻过去）。
 * 这里把「绕骨轴」的分量单独夹住，摆动分量不动 —— 关节方向一点不受影响。 ---- */
const THIGH_TWIST = 0.16;       // 大腿绕自身骨轴 ≈ 9°（髋内外旋；之前完全没限，躺姿里最像「麻花」）
const THIGH_TWIST_SEAT = 0.12;  // 坐/躺姿再收紧到 ≈ 7°
const KNEE_TWIST = 0.14;    // 小腿绕自身骨轴 ≈ 8°（胫骨内外旋）
const KNEE_TWIST_SEAT = 0.10;
const ANKLE_TWIST = 0.20;   // 脚相对小腿的自转上限 ≈ 11°（踝内外翻）
const ANKLE_TWIST_SEAT = 0.14;
const ANKLE_MAX_SEAT = 0.35;    // 坐/躺姿踝相对胫骨的最大转角 ≈ 20°（原来 37°，脚掌翻太多）
const ANKLE_FOLLOW_SEAT = 0.60;

/* ---- 膝关节极向量 ---- */
const POLE_FWD = 1.0;
const POLE_OUT = 0.12;

/* ---- 重心平衡 ----
 * 单脚离地时重心必须挪到支撑脚上方，否则看着就是「吊威亚」。
 * 髋部位置不能动（applyLife 里髋部一浮动双脚就离地），所以重心靠上身倾 + 手臂配重：
 *   脊柱/胸向支撑侧倾 → 上半身压到支撑脚上方；
 *   头部反向一点点 → 别歪着脑袋；
 *   摆动侧手臂外展当配重，支撑侧手臂略收。
 * 角度都压在 8° 以内，属于「用力站稳」的量级，不是体操。 */
const BAL_TAU = 5.5;        // 平衡量平滑速度（1/s）
const BAL_LIFT_REF = 0.32;  // 抬到这个高度（米）平衡量就吃满，再高也只按满额处理
const HIP_ROLL = 0.035;     // 骨盆侧倾 ≈ 2°（整条髋线跟着倒向支撑侧）
const SPINE_LEAN = 0.045;   // 脊柱侧倾 ≈ 2.6°
const CHEST_LEAN = 0.020;   // 胸腔再补 ≈ 1.1°
const HEAD_LEVEL = 0.030;   // 头部反向 ≈ 1.7°
const ARM_SWING_UP = 0.14;  // 摆动侧手臂外展 ≈ 8°
const ARM_SUPPORT_IN = 0.05; // 支撑侧手臂内收 ≈ 3°

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _v5 = new THREE.Vector3();
const _v6 = new THREE.Vector3();
const _v7 = new THREE.Vector3();
const _v8 = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _aim = new THREE.Vector3();
const _knee = new THREE.Vector3();
const _knee2 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _kneeL = new THREE.Vector3();
const _hipL = new THREE.Vector3();
const _restL = new THREE.Vector3();
const _restW = new THREE.Vector3();
const _fwdW = new THREE.Vector3();
const _outW = new THREE.Vector3();
const _upW = new THREE.Vector3();
const _axisW = new THREE.Vector3();
const _camPos = new THREE.Vector3();
const _camFwd = new THREE.Vector3();
const _depthV = new THREE.Vector3();
const _pkA = new THREE.Vector3();
const _pkB = new THREE.Vector3();
const _proj = new THREE.Vector3();
const _anchorW = new THREE.Vector3();
const _ftFwd = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _q3 = new THREE.Quaternion();
const _q4 = new THREE.Quaternion();
const _q5 = new THREE.Quaternion();
const _q6 = new THREE.Quaternion();
const _q7 = new THREE.Quaternion();
const _q8 = new THREE.Quaternion();
const IDENT = new THREE.Quaternion();

const _ballOutSup = new THREE.Vector3();
const _ballOutLift = new THREE.Vector3();
const _balAxis = new THREE.Vector3();
const _balAxis2 = new THREE.Vector3();
const _balQ = new THREE.Quaternion();

/* ---- 坐/躺姿：改用「髋→踝 方向 + 距离」直接定姿势（不再划位置盒） ----
 * 位置盒在折叠姿态里等于用两把尺子量同一块地方：某个方向能跟、换个方向纹丝不动。
 * 改成角度空间之后，方向按髋关节 ROM 夹、距离按腿长夹，两者互相独立：
 *   方向超界 → 沿 ROM 边界滑；距离超界 → 夹到 |l1-l2| .. 0.995×(l1+l2)。
 * 于是任意光标位置都必然映射成一个合法姿势，不存在「算不出来只好不动」。 */
const HIP_FLEX = 1.95;      // 髋前屈上限 ≈ 112°（膝盖能抬到胸口）
const HIP_EXT = 0.32;       // 髋后伸上限 ≈ 18°
/* 站姿髋关节角度 ROM（位置盒之外的兜底）：
 * 位置盒按「米」限制能到哪，管不住关节转到多少度 —— 尤其可及盒临时关闭时，
 * 腿会被 IK 直接拉到光标处，可能出现抬过胸口、甩到身后这类非生理姿态。
 * 数值取成人被动 ROM 的保守侧。 */
const HIP_FLEX_ST = 1.75;   // 髋前屈 ≈ 100°
const HIP_EXT_ST = 0.26;    // 髋后伸 ≈ 15°
const HIP_ABD_ST = 0.73;    // 髋外展 ≈ 42°
const HIP_ADD_ST = 0.35;    // 髋内收 ≈ 20°
const KNEE_BEND_MIN = 0.07; // 膝最小屈曲 ≈ 4°：防止两骨 IK 把腿拉成一条直线（过伸）
const HIP_ABD = 0.78;       // 髋外展上限 ≈ 45°
const HIP_ADD = 0.55;       // 髋内收上限 ≈ 31°
const SEAT_SINK = 0.04;     // 坐/躺姿往地面压的余地（脚不能穿地板）
const LIE_HIP_SWING = 0.62;   // 躺姿大腿摆幅 ≈ 35°
const LIE_KNEE_SWING = 0.44;  // 躺姿小腿追加 ≈ 25°

/* ---- 身体坐标系 ----
 * 站姿下「上 = 世界 +Y、前 = 世界 +Z」成立，坐姿勉强，躺姿完全失效：
 * 躺着时世界 +Y 指向身体侧面，抬腿会被算成横踢，膝点也会翻到背后。
 * 所以方向一律从骨架现场量：上 = 髋→胸（躯干轴），侧 = 世界 X 去掉躯干分量，
 * 前 = 侧 × 上。站着时这三根轴和世界轴重合，行为不变。 */
const BF = {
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
  if (!hips) { BF.ok = false; return BF; }
  const torso = nodes.get('chest') || nodes.get('spine');
  if (torso) {
    hips.getWorldPosition(_bfA);
    torso.getWorldPosition(_bfB).sub(_bfA);
    if (_bfB.lengthSq() > 1e-6) BF.up.copy(_bfB).normalize();
    else BF.up.set(0, 1, 0).transformDirection(scene.matrixWorld);
  } else {
    BF.up.set(0, 1, 0).transformDirection(scene.matrixWorld);
  }
  BF.out.set(1, 0, 0).transformDirection(scene.matrixWorld);
  BF.out.addScaledVector(BF.up, -BF.out.dot(BF.up));
  /* 躺姿里躯干轴会转到「模型 X」方向上，这时世界 X 去掉躯干分量只剩几厘米的残差，
   * 归一化后方向基本由浮点噪声决定；残差一翻号，整条腿就按镜像解算 —— 看起来就是关节被拧过去。
   * 残差过短时改用 hips 自己的 X 轴（身体的左右轴），并且保持和残差同号，方向就稳定了。 */
  if (BF.out.lengthSq() < 0.0625) {
    hips.getWorldQuaternion(_bfQ);
    _bfC.set(1, 0, 0).applyQuaternion(_bfQ);
    _bfC.addScaledVector(BF.up, -_bfC.dot(BF.up));
    if (_bfC.lengthSq() > 1e-4) {
      if (_bfC.dot(BF.out) < 0) _bfC.negate();
      BF.out.copy(_bfC);
    }
  }
  if (BF.out.lengthSq() < 1e-6) BF.out.set(1, 0, 0).transformDirection(scene.matrixWorld);
  BF.out.normalize();
  BF.fwd.copy(BF.out).cross(BF.up).normalize();
  BF.ok = true;
  return BF;
}

const _tv1 = new THREE.Vector3();
const _tv2 = new THREE.Vector3();
const _tv3 = new THREE.Vector3();
const _tv4 = new THREE.Vector3();
const _tq1 = new THREE.Quaternion();
const _tq2 = new THREE.Quaternion();
const _tq3 = new THREE.Quaternion();
const _tq4 = new THREE.Quaternion();

const clamp = THREE.MathUtils.clamp;

/* 把 q 里「绕 axis（世界/父空间）」的分量夹到 ±max，摆动分量保留。
 * q = twist · swing → twist 换成夹过的角度再乘回去，骨骼朝向完全不变，只去掉多余的滚转。 */
function clampTwistQ(q, axis, max) {
  const d = q.x * axis.x + q.y * axis.y + q.z * axis.z;
  const theta = 2 * Math.atan2(d, q.w);
  if (Math.abs(theta) <= max) return q;
  const thC = clamp(theta, -max, max);
  const twist = _tq3.setFromAxisAngle(axis, theta);
  const swing = _tq4.copy(twist).invert().multiply(q);
  const twistC = _tq3.setFromAxisAngle(axis, thC);
  return q.copy(twistC).multiply(swing);
}

/* 四元数绕 axis 的扭转角（有符号） */
function twistAngle(q, axis) {
  let d = q.x * axis.x + q.y * axis.y + q.z * axis.z;
  let w = q.w;
  /* 四元数 q 与 -q 是同一个朝向。w 为负时 2*atan2 会绕到 ±360° 那一支，
   * 夹取就会按「差 346°」去补转，等于猛拧一下。先统一到 (-180°, 180°]。 */
  if (w < 0) { d = -d; w = -w; }
  return 2 * Math.atan2(d, w);
}

/* 限制骨骼绕自身骨轴的自转 —— 必须用**世界**朝向量。
 * 本地角量不出「上一节骨一转、整段跟着滚过去」（大腿一转，小腿的本地角可能一点没变），
 * 结果就是躺姿里整条腿像麻花一样拧着，限位却一直显示 0°。
 * 做法：绕当前骨向补一个反向扭转，子节点位置不动，只把滚转压回静息。 */
const _twA = new THREE.Vector3();
const _twB = new THREE.Vector3();
const _twC = new THREE.Vector3();
const _twQ1 = new THREE.Quaternion();
const _twQ2 = new THREE.Quaternion();
const _twQ3 = new THREE.Quaternion();

function clampWorldTwist(node, child, restWorldQ, max) {
  if (!node || !child || !restWorldQ || !(max > 0)) return;
  node.updateWorldMatrix(true, false);
  child.updateWorldMatrix(true, false);
  node.getWorldPosition(_twC);
  const axis = _twB.copy(child.getWorldPosition(_twA)).sub(_twC);
  if (axis.lengthSq() < 1e-10) return;
  axis.normalize();

  const qW = node.getWorldQuaternion(_twQ1);
  const rel = twistAngle(_twQ2.copy(qW).multiply(_twQ3.copy(restWorldQ).invert()), axis);
  if (Math.abs(rel) <= max) return;

  const ang = clamp(rel, -max, max) - rel;
  _twQ2.setFromAxisAngle(axis, ang);
  const pq = node.parent.getWorldQuaternion(_twQ3);
  node.quaternion.premultiply(_twQ1.copy(pq).invert().multiply(_twQ2).multiply(pq)).normalize();
  node.updateWorldMatrix(false, true);
}

const PM = {
  left: { w: 0, d: 0, inner: 0, outer: 0, hold: 0 },
  right: { w: 0, d: 0, inner: 0, outer: 0, hold: 0 }
};

/* 光标到脚踝的像素距离 → 权重 + 各圈半径（像素）
 * anchorWorld = 这只脚已经抬到的位置：测量时取它和静息位置里更近的那个，
 * 否则脚一抬离静息位，光标就被判成「离脚很远」，抬到一半就脱锁。 */
function measureFoot(foot, camera, pointer, out, anchorWorld, ofs, ofsPx) {
  foot.getWorldPosition(_v1);
  camera.getWorldPosition(_camPos);
  /* 深度取「沿视线方向」的分量：透视缩放只取决于它。
   * 再减掉模型的世界位移（ofs），让测量发生在「模型在原点」的那套坐标里。 */
  camera.getWorldDirection(_camFwd);
  _depthV.copy(_v1).sub(_camPos);
  if (ofs) _depthV.sub(ofs);
  const depth = Math.max(0.2, _depthV.dot(_camFwd));

  const focal = (window.innerHeight / 2) / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  foot.getWorldScale(_scale);
  const s = Math.max(0.05, (Math.abs(_scale.x) + Math.abs(_scale.y) + Math.abs(_scale.z)) / 3);
  const k = focal / depth;

  out.inner = RADIUS * s * k;
  out.outer = (RADIUS + PRE_MARGIN) * s * k;
  out.hold = (RADIUS + HOLD_MARGIN) * s * k;

  const screenDist = (p) => {
    _proj.copy(p);
    if (ofs) _proj.sub(ofs);          // 世界点换到「模型在原点」的坐标
    _proj.project(camera);
    const sx = (_proj.x * 0.5 + 0.5) * window.innerWidth;
    const sy = (-_proj.y * 0.5 + 0.5) * window.innerHeight;
    // 光标同样减掉模型在屏幕上的位移，两边才在同一个原点帧里比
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

/* 站姿可及盒：把目标点夹进「这条腿蹲得到、且不违反关节限制」的范围。
 * 全部在身体坐标系里做（左右 / 上下 / 前后都相对身体，不相对世界），
 * 基准是**采集到的静息脚位**（不是当前脚位，否则脚一动盒子就跟着漂）。 */
const _cfT = new THREE.Vector3();
const _cfR = new THREE.Vector3();
const _cfH = new THREE.Vector3();

/* 临时开关：关掉「可及盒」的位置/中线夹取，让脚直接去光标所在点。
 * 只用于定位「脚够不着是盒子吃掉的还是 IK 解不出来的」，验收后改回 false。
 * 注意：关掉后关节极限仍由 solveLeg 的 dMax 兜着，不会把腿拉断。 */
let boxOff = true;

function clampFoot(targetWorld, restWorld, hipWorld, outwardSign) {
  if (boxOff) return _cfT.copy(targetWorld);
  const bf = BF;
  const out = _cfT.copy(targetWorld).sub(restWorld);
  const do_ = out.dot(bf.out);
  const du_ = out.dot(bf.up);
  const df_ = out.dot(bf.fwd);

  const lo = outwardSign > 0 ? -HIP_ADDUCT : -HIP_ABDUCT;
  const hi = outwardSign > 0 ? HIP_ABDUCT : HIP_ADDUCT;
  _cfR.copy(restWorld).addScaledVector(bf.out, clamp(do_, lo, hi));
  _cfR.addScaledVector(bf.up, clamp(du_, -SINK_MAX, LIFT_MAX));
  _cfR.addScaledVector(bf.fwd, clamp(df_, FOOT_BACK, FOOT_FORWARD));

  /* 中线保护：双脚交叉最容易穿模，宁可够不着也不许跨过去。
   * 量的是「相对身体中线的横向坐标」，不是相对髋关节 —— 髋本来就偏在中线外侧 9cm。 */
  const hipLat = _cfH.copy(hipWorld).dot(bf.out);
  const lat = hipLat + clamp(do_, lo, hi);
  const fixed = outwardSign > 0 ? Math.max(lat, MID_GAP) : Math.min(lat, -MID_GAP);
  if (fixed !== lat) _cfR.addScaledVector(bf.out, fixed - lat);
  return _cfR;
}

/* 站姿髋关节角度夹取：在位置盒之后叠加一道「关节角」限制。
 * 用法与 clampSeatLeg 一致 —— 把「髋→踝」方向换成身体坐标下的前屈角/外展角，
 * 超界就把方向沿 ROM 边界转回来，距离保持不变（脚该伸多远还是多远）。
 * 方向本来就在 ROM 内时原样返回，不引入任何浮点抖动。 */
const _hsV = new THREE.Vector3();
const _hsD = new THREE.Vector3();
/* 只读：最近一次髋角夹取的输入/输出（度），给 debug 用 */
const ROMDBG = { on: false, flex: 0, abd: 0, flexOut: 0, abdOut: 0 };

function clampHipRom(targetWorld, hipWorld, outwardSign) {
  if (!BF.ok) return targetWorld;
  const out = _hsD.copy(targetWorld).sub(hipWorld);
  const d = out.length();
  if (d < 1e-5) return targetWorld;
  const f = out.dot(BF.fwd);
  const u = -out.dot(BF.up);                        // 沿「腿自然垂下」为正
  const o = (out.dot(BF.out) * outwardSign);         // 外展为正
  const flex = Math.atan2(f, u);
  const abd = Math.atan2(o, Math.max(1e-5, Math.hypot(f, u)));
  const flexC = clamp(flex, -HIP_EXT_ST, HIP_FLEX_ST);
  const abdC = clamp(abd, -HIP_ADD_ST, HIP_ABD_ST);
  const D2R = 180 / Math.PI;
  ROMDBG.on = true;
  ROMDBG.flex = flex * D2R; ROMDBG.abd = abd * D2R;
  ROMDBG.flexOut = flexC * D2R; ROMDBG.abdOut = abdC * D2R;
  if (flexC === flex && abdC === abd) return targetWorld;

  const cf = Math.cos(flexC), sf = Math.sin(flexC), ca = Math.cos(abdC), sa = Math.sin(abdC);
  _hsV.set(0, 0, 0)
    .addScaledVector(BF.fwd, sf * ca)
    .addScaledVector(BF.up, -cf * ca)
    .addScaledVector(BF.out, sa * outwardSign)
    .normalize();
  return _hsD.copy(hipWorld).addScaledVector(_hsV, d);
}

/* 坐/躺姿：用「髋→踝」的方向 + 距离直接定姿势，不再划位置盒。
 * 方向按髋关节 ROM 夹（屈/伸/外展/内收），距离单独决定屈膝量 —— 两者相互独立，
 * 所以任意光标位置都必然映射成一个合法姿势：方向超界就沿 ROM 边界滑，
 * 距离超界就夹到腿长允许的区间，折叠的腿也可以按需要展开（不反关节即可）。 */
const _slV = new THREE.Vector3();
const _slR = new THREE.Vector3();

function clampSeatLeg(targetWorld, restWorld, hipWorld, outwardSign, dMin, dMax) {
  const v = _slV.copy(targetWorld).sub(hipWorld);
  const d = v.length();
  if (d < 1e-5) return null;
  v.divideScalar(d);

  const f = v.dot(BF.fwd);
  const u = -v.dot(BF.up);            // 沿「腿自然垂下」方向的分量
  const o = v.dot(BF.out) * outwardSign;

  const flex = clamp(Math.atan2(f, u), -HIP_EXT, HIP_FLEX);
  const abd = clamp(Math.atan2(o, Math.max(1e-5, Math.hypot(f, u))), -HIP_ADD, HIP_ABD);
  const cf = Math.cos(flex), sf = Math.sin(flex), ca = Math.cos(abd), sa = Math.sin(abd);

  v.set(0, 0, 0)
    .addScaledVector(BF.fwd, sf * ca)
    .addScaledVector(BF.up, -cf * ca)
    .addScaledVector(BF.out, sa * outwardSign)
    .normalize();

  _slR.copy(hipWorld).addScaledVector(v, clamp(d, dMin, dMax));
  // 脚不能穿到地面/床面以下：以静息脚位所在水平面为界
  const floorY = restWorld.y - SEAT_SINK;
  if (_slR.y < floorY) _slR.y = floorY;
  return _slR;
}
/* 把 node→child 这段骨从当前世界方向 aim 到 targetPos（按 weight 混合） */
function aimBone(node, child, targetPos, weight) {
  const p = node.getWorldPosition(_v5);
  const cur = child.getWorldPosition(_v6).sub(p);
  const want = _v7.copy(targetPos).sub(p);
  if (cur.lengthSq() < 1e-10 || want.lengthSq() < 1e-10) return;

  cur.normalize();
  want.normalize();

  _q1.setFromUnitVectors(cur, want);
  if (weight < 1) _q1.slerp(IDENT, 1 - weight);

  const pq = node.parent.getWorldQuaternion(_q2);
  const inv = _q3.copy(pq).invert();
  const localDelta = inv.multiply(_q1).multiply(pq);

  node.quaternion.premultiply(localDelta).normalize();
  node.updateWorldMatrix(false, true);
}

/* 两骨解析 IK（髋 → 膝 → 踝）。
 * 膝极向量取脚尖方向（前）+ 少量外展：腿只会往前弯，绝不会反关节。
 * 两个镜像解都算，取「更朝前」的那个（脚尖朝前比朝外更符合站姿）。 */
/* 静息死区：目标就在静息位附近时不要解 IK。
 * 两骨 IK 一旦重解，膝点会被极向量拉到「标准解」上，哪怕脚踝一点没动，
 * 小腿和脚的朝向也会跟原始姿势差十来度 —— 坐姿/躺姿里这就是「一靠近脚就变形」。
 * 所以离静息位 1cm 以内完全不动，3.5cm 内平滑过渡。 */
const REST_DEAD = 0.010;
const REST_FADE = 0.035;

let SOLVE_W = 1;

/* 只读调试快照：solveLeg 把自己的中间量写进来，createFootFollow().apply() 再补上
 * pointer/target/实际脚位，最后由 debug() 交给 ws 桥。全程不参与任何计算。 */
const SDBG = {
  ok: false, side: null, seated: false,
  hp: new THREE.Vector3(), lo: new THREE.Vector3(), ank: new THREE.Vector3(),
  restW: new THREE.Vector3(), clamped: new THREE.Vector3(),
  l1: 0, l2: 0, near: 0, wEff: 0, d0: 0, dMax: 0, reach: 0
};

export function solveLeg(side, targetWorld, weight, vrm, nodes, toesNode, restBone, restAnkleWorld, seated, noDead) {
  const up = nodes.get(side + 'UpperLeg');
  const lo = nodes.get(side + 'LowerLeg');
  const foot = nodes.get(side + 'Foot');
  if (!up || !lo || !foot) return false;

  up.updateWorldMatrix(true, true);

  const scene = vrm.scene;
  scene.updateWorldMatrix(true, false);

  const Hp = up.getWorldPosition(_v1);
  const Kp = lo.getWorldPosition(_v2);
  const Ap = foot.getWorldPosition(_v3);
  const l1 = Hp.distanceTo(Kp);
  const l2 = Kp.distanceTo(Ap);
  if (l1 < 1e-4 || l2 < 1e-4) return false;

  /* 髋关节的轴向自转先压回静息：必须在 aim 之前做。
   * 髋一滚，整条腿（连同膝盖）都跟着滚，最后看着就是「大腿拧了一圈」。
   * 放在 aim 之前才不会把已经落到位的脚踝甩走 —— aim 是最小旋转，会保留这一步的滚转。 */


  /* 朝向全部取身体坐标：脚尖方向只在站姿里等于「前」，
   * 躺下之后脚尖朝上，拿它当极向量会把膝盖翻到背后。 */
  const bf = updateBodyFrame(nodes, scene);
  if (bf.ok) {
    _fwdW.copy(bf.fwd);
  } else if (toesNode) {
    _fwdW.copy(toesNode.getWorldPosition(_v6)).sub(Ap);
    _fwdW.y = 0;
    if (_fwdW.lengthSq() < 1e-8) _fwdW.set(0, 0, 1).transformDirection(scene.matrixWorld);
    _fwdW.normalize();
  } else {
    _fwdW.set(0, 0, 1).transformDirection(scene.matrixWorld);
  }

  const restW = restAnkleWorld || Ap;
  const restL = _restL.copy(restW);
  scene.worldToLocal(restL);
  /* 外展方向取「脚在中线哪一侧」：脚踝和髋的横向坐标几乎相等（直腿），
   * 拿两者相减判方向会被浮点噪声带偏，一翻就把腿甩到身体另一边去。 */
  const outwardSign = Math.abs(restL.x) > 1e-3
    ? Math.sign(restL.x)
    : (side === 'left' ? 1 : -1);

  const reach = l1 + l2;
  /* 膝不完全打直：除了留长度余量，再按「最小屈曲角」反算一个距离上限。
   * 两骨 IK 里踝离髋越近、膝弯越多；距离等于 l1+l2 时就是完全伸直（过伸）。 */
  const dMaxKnee = Math.sqrt(l1 * l1 + l2 * l2 + 2 * l1 * l2 * Math.cos(KNEE_BEND_MIN));
  const dMax = Math.min(reach * (1 - REACH_MARGIN), dMaxKnee);
  const dMin = Math.abs(l1 - l2) * 1.02 + 1e-3;

  /* 站姿划位置盒，坐/躺姿改走「方向 + 距离」：两者都夹完之后再统一进解析 IK。
   * 坐/躺姿也走 IK 之后，脚是真的「到得了」光标，而不是只朝那个方向摆一下。 */
  const target = seated
    ? (clampSeatLeg(targetWorld, restW, Hp, outwardSign, dMin, dMax) || _cfR.copy(restW))
    /* 站姿再叠一道关节角限制：位置盒管「能到哪」，它管「关节转到多少度才算生理」。
     * 位置盒开着时两者几乎重合，只有盒子被关掉或目标极远时才真正生效。 */
    : clampHipRom(clampFoot(targetWorld, restW, Hp, outwardSign), Hp, outwardSign);

  /* 静息死区：目标贴着静息位就不解 IK，原姿势一个像素都不动 */
  const near = target.distanceTo(restW);
  const wEff = noDead ? weight : weight * clamp((near - REST_DEAD) / REST_FADE, 0, 1);
  SOLVE_W = wEff;

  SDBG.ok = true;
  SDBG.side = side;
  SDBG.seated = !!seated;
  SDBG.hp.copy(Hp);
  SDBG.lo.copy(Kp);
  SDBG.ank.copy(Ap);
  SDBG.restW.copy(restW);
  SDBG.clamped.copy(target);
  SDBG.l1 = l1;
  SDBG.l2 = l2;
  SDBG.near = near;
  SDBG.wEff = wEff;
  SDBG.d0 = target.distanceTo(Hp);
  SDBG.dMax = dMax;
  SDBG.reach = reach;

  if (wEff <= 0.002) return true;

  const dir = _dir.copy(target).sub(Hp);
  let d0 = dir.length();
  if (d0 < 1e-4) return false;
  dir.divideScalar(d0);

  // 夹到可达范围：膝不打直锁死，也不会把小腿压进大腿

  const aimPoint = _aim.copy(Hp).addScaledVector(dir, clamp(d0, dMin, dMax));

  const aimDir = _dir.copy(aimPoint).sub(Hp);
  const dist = aimDir.length();
  if (dist < 1e-4) return false;
  aimDir.divideScalar(dist);

  const a = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist);
  const h = Math.sqrt(Math.max(0, l1 * l1 - a * a));

  const fwdW = _fwdW;
  const outW = bf.ok ? _outW.copy(bf.out) : _outW.set(outwardSign, 0, 0).transformDirection(scene.matrixWorld);
  const upW = bf.ok ? _upW.copy(bf.up) : _upW.set(0, 1, 0).transformDirection(scene.matrixWorld);

  const poleOf = (sign, out) => {
    out.copy(fwdW).multiplyScalar(POLE_FWD)
      .addScaledVector(outW, POLE_OUT * sign);
    out.addScaledVector(aimDir, -out.dot(aimDir));
    if (out.lengthSq() < 1e-8) {
      out.copy(upW).addScaledVector(aimDir, -upW.dot(aimDir));
      if (out.lengthSq() < 1e-8) out.set(1, 0, 0);
    }
    return out.normalize();
  };

  let knee = _knee.copy(Hp).addScaledVector(aimDir, a).addScaledVector(poleOf(1, _p1), h);
  if (h > 1e-4) {
    const alt = _knee2.copy(Hp).addScaledVector(aimDir, a).addScaledVector(poleOf(-1, _p2), h);
    // 世界空间里比「膝点相对髋点的前向分量」，取更朝前的那个
    const fwdMain = _kneeL.copy(knee).sub(Hp).dot(fwdW);
    const fwdAlt = _kneeL.copy(alt).sub(Hp).dot(fwdW);
    if (fwdAlt > fwdMain) knee = alt;
  }

  aimBone(up, lo, knee, wEff);
  /* 髋的轴向自转夹一道：这一步绕「髋→膝」轴转，膝盖不动、脚踝会被甩开，
   * 所以夹完必须再解一次小腿把脚踝拉回目标。顺序反过来（先夹后解）等于白夹 ——
   * aim 的最小旋转本身就会在「新骨向」上带出滚转。 */
  if (restBone && restBone.upW) {
    clampWorldTwist(up, lo, restBone.upW, seated ? THIGH_TWIST_SEAT : THIGH_TWIST);
  }
  aimBone(lo, foot, aimPoint, wEff);

  /* 小腿只保留「屈膝」这个转动，绕骨轴的自转夹在 KNEE_TWIST 内。
   * setFromUnitVectors 给的是最小旋转，大角度外展/后伸时会顺带滚一圈，
   * 表现就是小腿肚转到前面、脚腕被拧过去 —— 这一句把它压回去，方向一点不变。 */
  if (restBone && restBone.loW) {
    clampWorldTwist(lo, foot, restBone.loW, seated ? KNEE_TWIST_SEAT : KNEE_TWIST);
  }
  return true;
}

/* 摆动脚的踝关节：不能按「永远水平」钉死，否则小腿怎么走脚背都像焊住的。
 * 做法是拿「踝关节静息角」当支点，让脚按比例跟着胫骨走（软踝），
 * 再叠一点随抬腿加深的脚尖下垂，最后把「偏离静息角」的转角夹在 ANKLE_MAX 内。
 * 这里必须用脚骨自己的静息本地旋转，不能假设静息是世界轴 —— raw 骨骼（坐姿/动作轨）
 * 的静息角各模型都不一样，写死会把脚掰断。 */
function naturalAnkle(foot, scene, restLocalQ, ankleRestLocalQ, weight, lift01, seated) {
  if (!foot || !foot.parent) return;
  const shinW = foot.parent.getWorldQuaternion(_q2);
  const bodyW = scene.getWorldQuaternion(_q3);
  const restW = _q5.multiplyQuaternions(bodyW, restLocalQ);          // 静息的世界朝向（脚掌贴平）
  const base = ankleRestLocalQ
    ? _q6.multiplyQuaternions(shinW, ankleRestLocalQ)                // 踝保持静息角、跟着胫骨走
    : _q6.copy(shinW);
  /* 坐/躺姿把踝收紧：腿是折着的，踝一旦跟着胫骨大幅软垂，脚掌就整片翻过去。 */
  const follow = seated ? ANKLE_FOLLOW_SEAT : ANKLE_FOLLOW;
  const maxAng = seated ? ANKLE_MAX_SEAT : ANKLE_MAX;
  const maxTwist = seated ? ANKLE_TWIST_SEAT : ANKLE_TWIST;
  const want = _q1.copy(restW).slerp(base, follow);

  // 生理夹取：相对「静息踝角」最多再屈 ANKLE_MAX
  const rel = _q7.copy(base).invert().multiply(want);
  const ang = 2 * Math.acos(Math.min(1, Math.abs(rel.w)));
  if (ang > maxAng) {
    rel.slerp(IDENT, 1 - maxAng / ang);
    want.copy(base).multiply(rel);
  }

  /* 踝关节绕胫骨轴的自转（内翻/外翻）单独夹住：
   * 脚掌贴平不能以「脚腕被拧一圈」为代价，这一下只去掉滚转。
   * 轴要取「base 坐标系里的胫骨方向」，写世界轴会随姿势越转越偏。
   * 注意 base 就是个临时对象，求逆必须落在另一个临时量上，
   * 否则 base 被就地反转，后面的 want 全是错的（脚会翻过去）。 */
  const shinAxis = _tv1.copy(foot.position).normalize();
  if (ankleRestLocalQ && shinAxis.lengthSq() > 1e-8) {
    shinAxis.applyQuaternion(_q8.copy(ankleRestLocalQ).invert());
    const dev = _q7.copy(base).invert().multiply(want);
    want.copy(base).multiply(clampTwistQ(dev, shinAxis.normalize(), maxTwist));
  }

  // 抬起时脚尖自然下垂（方向取身体坐标的「上 × 脚前向」，躺姿也不会垂反）
  if (lift01 > 0.001) {
    _ftFwd.set(0, 0, 1).applyQuaternion(restW);
    _axisW.copy(BF.ok ? BF.up : _upW.set(0, 1, 0)).cross(_ftFwd);
    if (_axisW.lengthSq() > 1e-8) {
      _q4.setFromAxisAngle(_axisW.normalize(), LIFT_TOE * lift01);
      want.premultiply(_q4);
    }
  }

  const cur = foot.getWorldQuaternion(_q4);
  const desired = cur.slerp(want, clamp(weight, 0, 1));
  foot.quaternion.copy(shinW).invert().multiply(desired).normalize();
  foot.updateWorldMatrix(false, true);
}

/* 支撑脚：脚掌必须贴平（重心压在它上面，翻一点就是崴脚） */
function plantFoot(foot, scene, restLocalQ, weight) {
  if (!foot) return;
  const cur = foot.getWorldQuaternion(_q1);
  const want = _q3.multiplyQuaternions(scene.getWorldQuaternion(_q4), restLocalQ);
  const desired = cur.slerp(want, clamp(weight, 0, 1));
  const pq = foot.parent.getWorldQuaternion(_q2);
  foot.quaternion.copy(pq.invert()).multiply(desired).normalize();
  foot.updateWorldMatrix(false, true);
}

/* 绕世界轴给骨骼加一个旋转增量（换算到父空间，不依赖局部轴向） */
function addWorldRot(node, axisW, angle) {
  if (!node || Math.abs(angle) < 1e-5) return;
  _balQ.setFromAxisAngle(axisW, angle);
  const pq = node.parent.getWorldQuaternion(_q2);
  const inv = _q3.copy(pq).invert();
  const localDelta = inv.multiply(_balQ).multiply(pq);
  node.quaternion.premultiply(localDelta).normalize();
  node.updateWorldMatrix(false, true);
}

/* 支撑脚诊断快照：只在 balancePelvis 真的跑过的那一帧有效（fresh=false 表示这帧没钉） */
const BD = {
  fresh: false, side: null, bal: 0, dMax: 0, hpToRest: 0,
  restW: new THREE.Vector3(),
  foot: new THREE.Vector3(), err: 0, pinOk: false
};

/* 重心平衡 · 下半身：骨盆整体倒向支撑侧。
 * 只倾脊柱的话「看起来没在让重心」，髋线得跟着倒；
 * 但髋（normalized 根）一转，两条腿都被带走 —— 支撑脚会被甩出去 3cm 左右，
 * 所以这里必须立刻用 IK 把它钉回静息落点，摆动腿的 IK 排在后面自己会重算。 */
function balancePelvis(scene, nodes, vrm, liftSide, amount, rest) {
  const support = liftSide === 'left' ? 'right' : 'left';
  const supSign = Math.sign(rest[support].pos.x) || (support === 'left' ? 1 : -1);
  const outSup = _ballOutSup.set(supSign, 0, 0).transformDirection(scene.matrixWorld);

  _balAxis.set(0, 1, 0).cross(outSup).normalize();
  addWorldRot(nodes.get('hips'), _balAxis, HIP_ROLL * amount);

  if (!rest[support].ok) return;
  const ankle = _v8.copy(rest[support].pos);
  scene.localToWorld(ankle);
  const toes = vrm.humanoid.getNormalizedBoneNode?.(support + 'Toes') || null;
  BD.fresh = true;
  BD.side = support;
  BD.bal = amount;
  BD.restW.copy(ankle);
  const pinOk = solveLeg(support, ankle, 1, vrm, nodes, toes, rest[support], ankle, false, true);
  BD.pinOk = pinOk;
  BD.dMax = SDBG.dMax;
  BD.hpToRest = +ankle.distanceTo(SDBG.hp).toFixed(3);
  if (!pinOk) return;
  const foot = nodes.get(support + 'Foot');
  if (foot) {
    plantFoot(foot, scene, rest[support].q, 1);   // 支撑脚脚掌依然贴平
    foot.getWorldPosition(BD.foot);
    BD.err = +BD.foot.distanceTo(BD.restW).toFixed(3);
  }
}

/* 重心平衡 · 上半身：胸背继续倒向支撑侧、头保持水平、手臂当配重 */
function balanceTorso(scene, nodes, liftSide, amount, rest) {
  const support = liftSide === 'left' ? 'right' : 'left';
  const supSign = Math.sign(rest[support].pos.x) || (support === 'left' ? 1 : -1);
  const liftSign = Math.sign(rest[liftSide].pos.x) || (liftSide === 'left' ? 1 : -1);

  const outSup = _ballOutSup.set(supSign, 0, 0).transformDirection(scene.matrixWorld);
  const outLift = _ballOutLift.set(liftSign, 0, 0).transformDirection(scene.matrixWorld);

  // 上身继续倒向支撑侧：绕「上 × 支撑外向」正向旋转，头顶就会往支撑脚上方压
  _balAxis.set(0, 1, 0).cross(outSup).normalize();
  addWorldRot(nodes.get('spine'), _balAxis, SPINE_LEAN * amount);
  addWorldRot(nodes.get('chest'), _balAxis, CHEST_LEAN * amount);
  addWorldRot(nodes.get('head'), _balAxis, -HEAD_LEVEL * amount);   // 头保持水平，别歪脖子

  // 手臂配重：绕「下 × 外向」正向旋转 = 手往外抬
  _balAxis2.set(0, -1, 0).cross(outLift).normalize();
  addWorldRot(nodes.get(liftSide + 'UpperArm'), _balAxis2, ARM_SWING_UP * amount);
  _balAxis2.set(0, -1, 0).cross(outSup).normalize();
  addWorldRot(nodes.get(support + 'UpperArm'), _balAxis2, -ARM_SUPPORT_IN * amount);
}

export function createFootFollow() {
  const w = { left: 0, right: 0 };
  const target = new THREE.Vector3();
  let hasTarget = false;
  let engaged = null;   // 'left' | 'right' | null
  let bal = 0;          // 重心平衡量（平滑后的 0..1）

  // 静息基准（模型局部）：脚踝位置 / 世界朝向，权重≈0 时每帧刷新
  const rest = {
    left: { pos: new THREE.Vector3(), q: new THREE.Quaternion(), ql: new THREE.Quaternion(), qs: new THREE.Quaternion(), upW: new THREE.Quaternion(), loW: new THREE.Quaternion(), footW: new THREE.Quaternion(), ok: false, lift: 0 },
    right: { pos: new THREE.Vector3(), q: new THREE.Quaternion(), ql: new THREE.Quaternion(), qs: new THREE.Quaternion(), upW: new THREE.Quaternion(), loW: new THREE.Quaternion(), footW: new THREE.Quaternion(), ok: false, lift: 0 }
  };
  const anchor = {
    left: { v: new THREE.Vector3(), ok: false },
    right: { v: new THREE.Vector3(), ok: false }
  };

  let vrmRef = null;
  let lastNodes = null;   // 只给 debug() 用：静息（weight=0）时也要能读实时脚位

  /* 峰值记录器：吸附期间每帧记双脚间距/抬升的极值，附一帧现场快照。
   * 劈叉是瞬态，外面按点查询抓不到，就在应用内部把最坏那一帧留住。
   * 每次吸附开始时清空，只读、不参与计算。 */
  const PK = {
    n: 0, minGap: null, maxGap: null, maxLift: null,
    snapMin: null, snapMax: null, snapLift: null
  };
  const pkReset = () => { PK.n = 0; PK.minGap = null; PK.maxGap = null; PK.maxLift = null; PK.snapMin = null; PK.snapMax = null; PK.snapLift = null; };
  const pkTake = (extra) => {
    const r3 = (v) => [+v.x.toFixed(3), +v.y.toFixed(3), +v.z.toFixed(3)];
    return {
      n: PK.n, side: extra.side, w: +extra.w.toFixed(2), gap: +extra.gap.toFixed(3), lift: +extra.lift.toFixed(3),
      dClampToFoot: +extra.dClamp.toFixed(3), dTgtToClamp: +extra.dTgtClamp.toFixed(3),
      tgt: r3(extra.tgt), clamped: r3(extra.clamped), restW: r3(extra.restW),
      foot: r3(extra.foot), other: r3(extra.other), hp: r3(extra.hp)
    };
  };
  /* 只读快照：每帧末尾把这一帧的输入/输出抄一份，供 debug() 读取 */
  const D = {
    track: null, side: null, engaged: null, weight: 0, solveW: 0, ok: false, live: false,
    blocked: false, hasPw: false, hasAnchor: false, seated: false, hasOfs: false,
    ofs: new THREE.Vector3(),
    pw: new THREE.Vector3(), tgt: new THREE.Vector3(), clamped: new THREE.Vector3(),
    restW: new THREE.Vector3(), hp: new THREE.Vector3(), foot: new THREE.Vector3(),
    anchor: new THREE.Vector3(), near: 0, d0: 0, dMax: 0, reach: 0, l1: 0, l2: 0
  };
  const anchorWorld = (side) => (anchor[side].ok
    ? _anchorW.copy(anchor[side].v).applyMatrix4(vrmRef.scene.matrixWorld)
    : null);

  function reset() {
    w.left = 0;
    w.right = 0;
    engaged = null;
    hasTarget = false;
    bal = 0;
    D.ok = false;
    D.hasPw = false;
    D.hasAnchor = false;
    pkReset();
    for (const s of ['left', 'right']) {
      anchor[s].ok = false;
      rest[s].ok = false;
      rest[s].lift = 0;
    }
  }

  /* 记录静息基准：脚还没被 IK 碰过时，它的位置/朝向就是「站着的脚」。
   * 位置存模型局部（走动/转身都不会失效）；q 是相对模型的朝向，ql 是相对小腿的踝角。 */
  function captureRest(side, foot, nodes, scene) {
    if (!foot) return;
    foot.getWorldPosition(_v1);
    scene.worldToLocal(rest[side].pos.copy(_v1));
    scene.getWorldQuaternion(_q1).invert().multiply(foot.getWorldQuaternion(_q2));
    rest[side].q.copy(_q1);
    rest[side].ql.copy(foot.quaternion);   // 踝关节的静息本地角（跟随胫骨的支点）
    if (foot.parent) rest[side].qs.copy(foot.parent.quaternion);   // 小腿静息角
    /* 扭转基准必须是**世界**朝向：本地角量不出「上一节骨一转、整段跟着滚过去」。 */
    const ul = nodes.get(side + 'UpperLeg');
    const ll = nodes.get(side + 'LowerLeg');
    if (ul) rest[side].upW.copy(ul.getWorldQuaternion(_q2));
    if (ll) rest[side].loW.copy(ll.getWorldQuaternion(_q2));
    rest[side].footW.copy(foot.getWorldQuaternion(_q2));
    rest[side].ok = true;
    rest[side].lift = 0;
  }

  /* ctx: { enabled, vrm, nodes, camera, pointer:{x,y,inside}, pointerWorld, blocked, seated, rawBones } */
  function apply(dt, ctx) {
    const { enabled, vrm, nodes, camera, pointer, pointerWorld, blocked, seated, rawBones, originOffset, originOffsetPx } = ctx;
    if (!vrm || !vrm.humanoid) { reset(); return; }
    vrmRef = vrm;
    lastNodes = nodes;
    const scene = vrm.scene;

    const feet = {
      left: nodes.get('leftFoot'),
      right: nodes.get('rightFoot')
    };
    if (!feet.left && !feet.right) { reset(); return; }

    /* 1) 感应 + 滞回锁定 */
    const live = enabled && !blocked && pointer && pointer.inside && pointerWorld;
    D.track = rawBones ? 'seat' : 'stand';
    if (originOffset) { D.ofs.copy(originOffset); D.hasOfs = true; } else { D.hasOfs = false; }
    BD.fresh = false;
    D.live = !!live;
    D.blocked = !!blocked;
    D.seated = !!seated;
    if (!live) {
      engaged = null;
    } else {
      if (feet.left) measureFoot(feet.left, camera, pointer, PM.left, anchorWorld('left'), originOffset, originOffsetPx); else PM.left.w = 0;
      if (feet.right) measureFoot(feet.right, camera, pointer, PM.right, anchorWorld('right'), originOffset, originOffsetPx); else PM.right.w = 0;

      if (!engaged) {
        const cand = PM.left.w >= PM.right.w ? 'left' : 'right';
        if (PM[cand].w >= ENGAGE) engaged = cand;
      } else {
        const other = engaged === 'left' ? 'right' : 'left';
        if (PM[other].w >= 0.85 && PM[other].w > PM[engaged].w + 0.15) {
          engaged = other;
          anchor[engaged].ok = false;
        }
      }
      if (!engaged) {
        anchor.left.ok = false;
        anchor.right.ok = false;
      } else if (PM[engaged].d > PM[engaged].hold) {
        engaged = null;
        anchor.left.ok = false;
        anchor.right.ok = false;
      }
    }

    /* 2) 权重：锁住的那只脚目标权重 1，进快出慢 */
    const wantW = {
      left: engaged === 'left' ? 1 : 0,
      right: engaged === 'right' ? 1 : 0
    };
    for (const s of ['left', 'right']) {
      const t = wantW[s];
      const cur = w[s];
      const rate = dt / (t > cur ? BLEND_IN : BLEND_OUT);
      w[s] = clamp(cur + Math.sign(t - cur) * Math.min(Math.abs(t - cur), rate), 0, 1);
    }

    /* 2.5) 重心平衡量：跟着「实际离地高度 × 权重」走，0.32m 吃满，松脚后自己落回 0 */
    const balTarget = engaged ? w[engaged] * rest[engaged].lift : 0;
    bal += (balTarget - bal) * (1 - Math.exp(-dt * BAL_TAU));

    /* 3) 静息基准：只有权重≈0（脚没被 IK 碰过）时才刷新，否则基准会跟着飘。
     *    还没采到基准时（刚加载完、光标正好压在脚上）无条件采一次，否则永远起不来。 */
    for (const s of ['left', 'right']) {
      if (feet[s] && (w[s] <= 0.01 || !rest[s].ok)) captureRest(s, feet[s], nodes, scene);
    }

    const side = w.left >= w.right ? 'left' : 'right';
    const weight = Math.max(w.left, w.right);
    D.side = side;
    D.engaged = engaged;
    D.weight = weight;
    if (pointerWorld) { D.pw.copy(pointerWorld); D.hasPw = true; } else { D.hasPw = false; }
    if (weight <= 0.002) { hasTarget = false; D.ok = false; pkReset(); return; }
    if (!rest[side].ok) return;   // 还没采到基准，这帧先不动

    /* 3.5) 骨盆先倒向支撑侧，并把支撑脚钉回原位。
     *      必须排在摆动腿 IK 之前 —— 骨盆一转，摆动腿的根也跟着动。 */
    if (bal > 0.002 && engaged && !seated) balancePelvis(scene, nodes, vrm, engaged, bal, rest);

    /* 4) 目标点：光标世界点直接进可及盒；低通压掉 30Hz 抖动 */
    if (pointer && pointer.inside && pointerWorld) {
      if (!hasTarget) { target.copy(pointerWorld); hasTarget = true; }
      else target.lerp(pointerWorld, 1 - Math.exp(-dt * FOLLOW_SPEED));
    }
    if (!hasTarget) return;

    // 趾骨参考必须和脚骨同源：坐姿 raw 轨脚骨是 raw，趾骨也取 raw，
    // 否则跨层级取到静息位置，脚尖前向指反，膝点会选到身后（反关节）。
    const toes = rawBones
      ? (vrm.humanoid.getRawBoneNode?.(side + 'Toes') || null)
      : (vrm.humanoid.getNormalizedBoneNode?.(side + 'Toes') || null);
    // 静息脚位（世界）：可及盒的基准。用采集值而不是当前脚位，脚才不会越跑越偏。
    const restW = _restW.copy(rest[side].pos).applyMatrix4(scene.matrixWorld);
    const ok = solveLeg(side, target, weight, vrm, nodes, toes, rest[side], restW, seated);

    /* 调试快照：把 solveLeg 的中间量抄出来（下一帧坐姿轨会覆盖 SDBG，所以必须当场抄） */
    D.ok = ok;
    D.tgt.copy(target);
    D.solveW = SDBG.wEff;
    D.clamped.copy(SDBG.clamped);
    D.restW.copy(SDBG.restW);
    D.hp.copy(SDBG.hp);
    D.near = SDBG.near;
    D.d0 = SDBG.d0;
    D.dMax = SDBG.dMax;
    D.reach = SDBG.reach;
    D.l1 = SDBG.l1;
    D.l2 = SDBG.l2;

    /* 5) 踝关节回正：抬多高就垂多少，脚掌始终「站得住」 */
    if (ok) {
      const foot = feet[side];
      if (foot) {
        foot.getWorldPosition(_v3);
        /* 抬升量按身体坐标的「上」量：躺姿下世界 Y 不是高度，
         * 拿世界 Y 会算出「没抬腿」，脚尖垂角和平衡量都跟着失灵。 */
        _v4.copy(_v3).sub(restW);
        const hM = Math.max(0, BF.ok ? _v4.dot(BF.up) : _v4.y);
        const lift = clamp(hM / BAL_LIFT_REF, 0, 1);
        rest[side].lift += (lift - rest[side].lift) * (1 - Math.exp(-dt * 8));
        naturalAnkle(foot, scene, rest[side].q, rest[side].ql, weight * SOLVE_W, rest[side].lift, seated);
        /* 脚掌的绝对滚转也夹一道：小腿的滚转 + 踝的滚转累加起来，脚掌整片翻过去最显眼。 */
        if (toes) clampWorldTwist(foot, toes, rest[side].footW, seated ? ANKLE_TWIST_SEAT : ANKLE_TWIST);

        scene.worldToLocal(foot.getWorldPosition(anchor[side].v));
        anchor[side].ok = true;
      }
    }

    /* 6) 重心平衡（上半身）：胸背继续倒向支撑侧，摆动侧手臂外展当配重。
     *    必须压在持手 IK 之前（pet.js 里 footFollow 先跑），否则会把已经对准光标的手带歪。 */
    if (bal > 0.002 && engaged && !seated) balanceTorso(scene, nodes, engaged, bal, rest);

    /* 调试快照：这一帧最终的脚位 / 吸附锚点（IK 之后再取，才反映实际落点） */
    if (feet[side]) feet[side].getWorldPosition(D.foot);
    const aw = anchorWorld(side);
    if (aw) { D.anchor.copy(aw); D.hasAnchor = true; } else { D.hasAnchor = false; }

    /* 峰值记录：吸附中每帧比一次双脚间距与抬升，留住最坏那一帧 */
    const other = side === 'left' ? 'right' : 'left';
    if (weight > 0.3 && feet[side] && feet[other]) {
      feet[side].getWorldPosition(_pkA);
      feet[other].getWorldPosition(_pkB);
      const gap = _pkA.distanceTo(_pkB);
      const liftM = Math.max(0, _pkA.y - restW.y);
      PK.n++;
      const extra = {
        side, w: weight, gap, lift: liftM,
        dClamp: D.clamped.distanceTo(D.foot), dTgtClamp: D.tgt.distanceTo(D.clamped),
        tgt: D.tgt, clamped: D.clamped, restW: D.restW, foot: D.foot, other: _pkB, hp: D.hp
      };
      if (PK.minGap == null || gap < PK.minGap) { PK.minGap = gap; PK.snapMin = pkTake(extra); }
      if (PK.maxGap == null || gap > PK.maxGap) { PK.maxGap = gap; PK.snapMax = pkTake(extra); }
      if (PK.maxLift == null || liftM > PK.maxLift) { PK.maxLift = liftM; PK.snapLift = pkTake(extra); }
    }
  }

  /* 只读诊断输出：一条命令看清「目标算哪去了」还是「权重没解够」 */
  function debug() {
    const r = (v) => [+v.x.toFixed(3), +v.y.toFixed(3), +v.z.toFixed(3)];
    const dist = (a, b) => +a.distanceTo(b).toFixed(3);
    return {
      track: D.track, live: D.live, blocked: D.blocked, seated: D.seated,
      boxOff,
      rom: ROMDBG.on
        ? { flex: +ROMDBG.flex.toFixed(1), abd: +ROMDBG.abd.toFixed(1),
            flexOut: +ROMDBG.flexOut.toFixed(1), abdOut: +ROMDBG.abdOut.toFixed(1) }
        : null,
      hasOfs: D.hasOfs, ofs: D.hasOfs ? r(D.ofs) : null,
      weight: +D.weight.toFixed(2), solveW: +D.solveW.toFixed(3),
      near: +D.near.toFixed(3), d0: +D.d0.toFixed(3), dMax: +D.dMax.toFixed(3),
      reach: +D.reach.toFixed(3), l1: +D.l1.toFixed(3), l2: +D.l2.toFixed(3),
      /* 关键三角：光标→目标（低通滞后多少）、目标→夹取点（盒子吃掉多少）、
       * 夹取点→实际脚（IK 没跟上多少，也就是肉眼看到的「分离」） */
      dPwToTgt: D.hasPw ? dist(D.pw, D.tgt) : null,
      dTgtToClamp: dist(D.tgt, D.clamped),
      dClampToFoot: dist(D.clamped, D.foot),
      dFootToRest: dist(D.foot, D.restW),
      dHpToClamp: dist(D.hp, D.clamped),
      pw: D.hasPw ? r(D.pw) : null,
      tgt: r(D.tgt), clamped: r(D.clamped), restW: r(D.restW),
      hp: r(D.hp), foot: r(D.foot), anchor: D.hasAnchor ? r(D.anchor) : null,
      /* 支撑脚：这帧是否被骨盆平衡钉过、钉的落点、钉完的实际脚位、残差 */
      sup: {
        fresh: BD.fresh, side: BD.side, bal: +BD.bal.toFixed(3), pinOk: BD.pinOk, err: BD.err,
        restW: BD.fresh ? r(BD.restW) : null, foot: BD.fresh ? r(BD.foot) : null,
        hpToRest: BD.fresh ? BD.hpToRest : null,
        dMax: BD.fresh ? +BD.dMax.toFixed(3) : null
      },
      /* 实时读数：跟解算无关，静息（weight=0）时也有效 —— 判断「脚到底在哪」看这一段 */
      now: nowRead(),
      /* 本次吸附期间的最坏帧：劈叉看 maxGap，脚被提起看 maxLift */
      peak: {
        n: PK.n,
        minGap: PK.minGap == null ? null : +PK.minGap.toFixed(3),
        maxGap: PK.maxGap == null ? null : +PK.maxGap.toFixed(3),
        maxLift: PK.maxLift == null ? null : +PK.maxLift.toFixed(3),
        snapMin: PK.snapMin, snapMax: PK.snapMax, snapLift: PK.snapLift
      }
    };
  }

  /* 直接读骨骼：左右脚的世界位、各自静息基准、两者残差、双脚间距，以及吸附判定用的像素圈 */
  function nowRead() {
    if (!vrmRef || !lastNodes) return null;
    const V = (x) => new THREE.Vector3(x.x, x.y, x.z);
    const r3 = (v) => [+v.x.toFixed(3), +v.y.toFixed(3), +v.z.toFixed(3)];
    const mw = vrmRef.scene.matrixWorld;
    const out = { px: { left: ring('left'), right: ring('right') } };
    const fw = {};
    for (const s of ['left', 'right']) {
      const f = lastNodes.get(s + 'Foot');
      if (!f) { out[s] = null; continue; }
      const fp = f.getWorldPosition(V({ x: 0, y: 0, z: 0 }));
      const rp = rest[s].ok ? V(rest[s].pos).applyMatrix4(mw) : null;
      fw[s] = fp;
      out[s] = { foot: r3(fp), rest: rp ? r3(rp) : null, d: rp ? +fp.distanceTo(rp).toFixed(3) : null, w: +w[s].toFixed(2) };
    }
    if (fw.left && fw.right) out.feetGap = +fw.left.distanceTo(fw.right).toFixed(3);
    const hips = lastNodes.get('hips');
    if (hips) {
      const hp = hips.getWorldPosition(V({ x: 0, y: 0, z: 0 }));
      out.hips = r3(hp);
      if (fw.left && fw.right) out.hipsMid = +hp.distanceTo(fw.left.clone().add(fw.right).multiplyScalar(0.5)).toFixed(3);
    }
    return out;
  }

  function ring(s) {
    const p = PM[s];
    return { w: +p.w.toFixed(2), d: +p.d.toFixed(0), inner: +p.inner.toFixed(0), outer: +p.outer.toFixed(0), hold: +p.hold.toFixed(0) };
  }

  /* 临时：可及盒开关（true = 关闭夹取）。返回当前状态，便于确认。 */
  function setBox(off) {
    boxOff = !!off;
    return boxOff;
  }

  return { apply, reset, debug, setBox, get boxOff() { return boxOff; }, get weights() { return { ...w }; }, get engaged() { return engaged; } };
}
