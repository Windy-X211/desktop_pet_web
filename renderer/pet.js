import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin } from '@pixiv/three-vrm';
import { VRMAnimationLoaderPlugin, createVRMAnimationClip } from '@pixiv/three-vrm-animation';
import { restInfoFromVrm, createRetargeter } from './retarget.js';
import { createMotionLayer } from './motion_layer.js';
import { createHandFollow, solveArm } from './hand_follow.js';
import { createHandPull } from './hand_pull.js';
import { createFootFollow } from './foot_follow.js';
import { calibrateColliders, summarizeCalibration } from './collider_calib.js';
import { createSkirtPass } from './skirt_pass.js';

/* ============================ 动作自匹配 ============================
 * BVH 动作文件（format: 'srcquat'）只存源骨架自己的旋转，跟模型无关；
 * 目标模型的轴向修正、静息朝向、父子链在这里按当前 VRM 现算。
 * 所以换模型只要重建一次重定向器，动作文件不用重新生成。 */
const selfMatch = { rest: null, rt: null, model: '' };

/* 流式动作的补充层（视线 / 呼吸 / 末端阻尼），见 motion_layer.js */
const motionLayer = createMotionLayer();

/* 手部跟随光标：光标靠近手掌时，最近的那只手跟过去（见 hand_follow.js） */
const handFollow = createHandFollow();
/* 被拉走：手顶到横向极限后光标继续外推，人被拽着走（见 hand_pull.js） */
const handPull = createHandPull();
/* 脚部跟随光标：同一套思路，但按髋/膝/踝的生理限位夹取（见 foot_follow.js） */
const footFollow = createFootFollow();
/* 裙摆解算：接管裙链的积分与碰撞，见 skirt_pass.js */
const skirtPass = createSkirtPass();

function resetSelfMatch() {
  selfMatch.rest = null;
  selfMatch.rt = null;
  selfMatch.model = '';
}

/* 模型就绪后调用：必须在任何 vrm.humanoid.update() 改写过 raw 骨骼之前采集静息快照 */
function buildSelfMatch() {
  resetSelfMatch();
  if (!vrm || !vrm.humanoid) return false;
  try {
    const keys = HUMAN_BONES.concat(['leftToes', 'rightToes']);
    selfMatch.rest = restInfoFromVrm(vrm, keys);
    selfMatch.rest.model = state.modelName || '';
    selfMatch.rt = createRetargeter(selfMatch.rest);
    selfMatch.model = state.modelName || '';
    return true;
  } catch (e) {
    console.warn('[selfMatch] 构建失败', e);
    return false;
  }
}

/* 模型无关动作 → 当前模型的帧数据；已经是常规格式就原样返回 */
function adaptAnim(j) {
  if (!j || j.format !== 'srcquat') return j;
  if (!selfMatch.rt) throw new Error('模型还没就绪，无法做动作自匹配');
  return selfMatch.rt.build(j);
}

/* ============================ 舞台 ============================ */
const canvas = document.getElementById('view');
const panel = document.getElementById('panel');
const ctxmenu = document.getElementById('ctxmenu');
const modellib = document.getElementById('modellib');
const animlib = document.getElementById('animlib');
const panelOpen = () => panel.classList.contains('show')
  || ctxmenu.classList.contains('show')
  || modellib.classList.contains('show')
  || animlib.classList.contains('show');
const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, premultipliedAlpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setClearAlpha(0);
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(28, window.innerWidth / window.innerHeight, 0.1, 100);

const hemi = new THREE.HemisphereLight(0xffffff, 0x8a8a96, 1.6);
hemi.position.set(0, 2, 0);
scene.add(hemi);
const keyLight = new THREE.DirectionalLight(0xffffff, 1.4);
keyLight.position.set(1.2, 2.4, 2.2);
scene.add(keyLight);
const rimLight = new THREE.DirectionalLight(0xbfd4ff, 0.7);
rimLight.position.set(-1.6, 1.4, -1.8);
scene.add(rimLight);

function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);

/* ============================ 骨骼 ============================ */
const BONES = new Map();  // name -> {name,node,restQ,restP,restS}
const ALIAS = new Map();  // alias -> real bone name
const RESTW = new Map();  // alias -> {q:[x,y,z,w], p:[x,y,z]} 绑定姿态下的世界朝向/位置（语义轴标定用，只读）

const HUMAN_BONES = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
  'leftShoulder', 'leftUpperArm', 'leftLowerArm', 'leftHand',
  'rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot',
  'rightUpperLeg', 'rightLowerLeg', 'rightFoot'];

function resolveBone(name) {
  if (!name) return null;
  if (BONES.has(name)) return BONES.get(name);
  const a = ALIAS.get(name);
  if (a && BONES.has(a)) return BONES.get(a);
  const norm = String(name).toLowerCase().replace(/[_\s-]/g, '');
  for (const [k, v] of BONES) if (k.toLowerCase().replace(/[_\s-]/g, '') === norm) return v;
  return null;
}

/* ============================ 设置 ============================ */
const DEFAULT_SETTINGS = {
  scale: 1,
  idleInterval: 12,
  transitionMs: 1200,
  fpsLimit: 60,
  alwaysOnTop: true,
  followMouse: true,
  handFollow: true,
  pullByHand: true,   // 手被拉到极限继续外推时，拽着模型走
  footFollow: true,
  walk: true,
  motionLayer: true,
  windowSit: true,
  edgeHang: true,
  lieWhileSit: false,
  seatLiftPx: 0,      // 坐高微调（px，正数=坐更高），只管正坐，菜单 ±6 调
  lieLiftPx: 0,       // 躺高微调（px，正数=躺更高），只管躺姿，与坐高独立
  peekDepth: 0,       // 藏深档（米，正数=藏更靠外、露出更少；内缩量 insetM 减去它），菜单 ±调
  peekEdges: true,    // 靠边（屏边 / 窗口边）站久了会藏起来露头
  springLate: true,   // 弹簧物理后置：等所有骨骼写完再算头发/裙子，坐姿不再慢一帧
  calibrateColliders: true, // 载入时按蒙皮实测肉芯重标 springBone 碰撞体半径
  skirtPass: true,    // 裙摆专用解算：接管裙链，碰撞只做水平推离 + 链长约束
  model: ''
};
let settings = { ...DEFAULT_SETTINGS };

/* ============================ 运行时状态 ============================ */
let vrm = null;
let mixer = null;
const state = {
  ready: false,
  modelName: '',
  metaVersion: '',
  bones: 0,
  stream: null,
  overrides: new Map(),
  streamMorphs: new Map(),
  forearmLen: 0      // 两侧前臂平均骨长（世界米），边缘挂贴边补偿按它算，换模型自适应
};

const clock = new THREE.Clock();

/* ---------------- 通用工具 ---------------- */
const _e = new THREE.Euler();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _q2 = new THREE.Quaternion();
/* 流式四元数通道用的临时量：逐帧会调用上千次，不能每次 new */
const _qs0 = new THREE.Quaternion();
const _qs1 = new THREE.Quaternion();
const _qsO = new THREE.Quaternion();
const _qsF = new THREE.Quaternion();
const Q_IDENT = new THREE.Quaternion();

function quatFromDeg(x, y, z) {
  _e.set(THREE.MathUtils.degToRad(x), THREE.MathUtils.degToRad(y), THREE.MathUtils.degToRad(z), 'XYZ');
  return _q.setFromEuler(_e);
}
const clamp = THREE.MathUtils.clamp;
const lerp = THREE.MathUtils.lerp;
const smooth = (t) => t * t * (3 - 2 * t);

/* ============================ 生命层（normalized 骨骼） ============================
 * 关键点：所有姿态写 VRM 的 normalized 骨骼 —— 它的局部轴向是 VRM 规范定义的，
 * 换模型也不会炸；raw 骨骼的轴向各模型不同，只用来接收外部流式覆盖。
 * 写入时机在 vrm.update() 之前，这样 springbone（头发/裙子）会跟着动。
 */
const NORM = new Map();       // humanoid key -> node
const NORM_REST = new Map();  // key -> 四元数
const NORM_POS = new Map();   // key -> 位置（只存 hips）
const ARM_BASE = new Map();   // 'left' | 'right' -> 手臂自然下垂的四元数
const RAW_NODES = new Map();  // humanoid key -> raw 骨骼节点（坐姿后置跟随用）

/* 动作库：按键给「相对 normalized 静息姿态的角度」，单位度 */
const ACTIONS = {
  idle: { dur: 2.0, pose: () => ({}) },

  lookAround: {
    dur: 5.0,
    pose(t) {
      const a = Math.sin(t * Math.PI * 2);
      return { head: [a * 2, a * 17, a * 2], neck: [0, a * 7, 0], chest: [0, a * 3, 0] };
    }
  },

  tiltHead: {
    dur: 3.4,
    pose(t) {
      const a = Math.sin(t * Math.PI);
      return { head: [-a * 4, a * 6, a * 13], neck: [0, 0, a * 4] };
    }
  },

  nod: {
    dur: 1.6,
    pose(t) {
      const a = Math.sin(t * Math.PI * 2);
      return { head: [a * 10, 0, 0], neck: [a * 4, 0, 0] };
    }
  },

  shakeHead: {
    dur: 1.8,
    pose(t) {
      const a = Math.sin(t * Math.PI * 4);
      return { head: [0, a * 13, 0], neck: [0, a * 5, 0] };
    }
  },

  sway: {
    dur: 5.0,
    pose(t) {
      const a = Math.sin(t * Math.PI * 2);
      // 只动上半身，髋与腿保持不动，双脚才不会滑
      return { spine: [0, 0, a * 2.4], chest: [0, 0, -a * 1.8], upperChest: [0, 0, a * 1.2], head: [0, 0, a * 2.0] };
    }
  },

  breatheDeep: {
    dur: 4.0,
    pose(t) {
      const a = Math.sin(t * Math.PI);
      return { chest: [-a * 3.5, 0, 0], head: [a * 2, 0, 0], neck: [-a * 1.5, 0, 0] };
    }
  },

  /* 伸个懒腰：微仰头 + 挺胸 + 手肘内收 */
  stretch: {
    dur: 3.4,
    pose(t) {
      const a = Math.sin(t * Math.PI);
      return {
        head: [-a * 7, 0, 0],
        neck: [-a * 3, 0, 0],
        chest: [-a * 4, 0, 0],
        spine: [-a * 2, 0, 0],
        leftLowerArm: [-a * 12, 0, 0],
        rightLowerArm: [-a * 12, 0, 0]
      };
    },
    armSwing: { left: 4, right: 4 }
  },

  /* 被摸头：点头 + 眯眼笑 */
  pat: {
    dur: 1.3,
    morphs: { happy: 0.85, blink: 0.35 },
    pose(t) {
      const a = Math.sin(t * Math.PI);
      return { head: [a * 9, 0, a * 4], neck: [a * 3, 0, 0], chest: [-a * 2, 0, 0] };
    }
  },

  /* 打招呼：轻微前倾 + 笑 */
  greet: {
    dur: 2.2,
    morphs: { happy: 0.7 },
    pose(t) {
      const a = Math.sin(t * Math.PI);
      return { head: [-a * 6, 0, a * 5], chest: [a * 3, 0, 0], leftLowerArm: [-a * 8, 0, 0] };
    }
  },

  /* 抖一下肩膀 / 小跳，节奏短的"活着"动作 */
  bounce: {
    dur: 1.8,
    morphs: { happy: 0.35 },
    pose(t) {
      const a = Math.abs(Math.sin(t * Math.PI * 2));
      // 小跳改成上半身起伏，腿不动 → 脚不离地
      return {
        spine: [a * 2, 0, 0],
        chest: [a * 1.5, 0, 0],
        head: [-a * 2, 0, 0],
        leftShoulder: [0, 0, a * 5],
        rightShoulder: [0, 0, -a * 5]
      };
    }
  },

  /* 背手歪头：安静的"在看你" */
  handsBack: {
    dur: 4.6,
    pose(t) {
      const a = Math.sin(t * Math.PI);
      return {
        head: [a * 2, a * 5, a * 8],
        neck: [0, 0, a * 3],
        chest: [-a * 1.5, 0, 0],
        leftLowerArm: [-a * 14, 0, 0],
        rightLowerArm: [-a * 14, 0, 0]
      };
    },
    armSwing: { left: -6, right: -6 }
  },

  /* 抬头想事情 */
  lookUp: {
    dur: 4.0,
    pose(t) {
      const a = Math.sin(t * Math.PI);
      return { head: [-a * 12, a * 8, 0], neck: [-a * 5, a * 3, 0], chest: [-a * 2, 0, 0] };
    }
  },

  /* 耸肩：肩膀抬起 + 头缩一下 */
  shrug: {
    dur: 1.8,
    pose(t) {
      const a = Math.sin(t * Math.PI);
      return {
        leftShoulder: [0, 0, a * 10],
        rightShoulder: [0, 0, -a * 10],
        head: [a * 4, 0, 0],
        neck: [a * 3, 0, 0],
        leftLowerArm: [-a * 10, 0, 0],
        rightLowerArm: [-a * 10, 0, 0]
      };
    }
  },

  /* 走路的腿部循环（由 composeWalk 驱动，这里保留占位便于 action.list） */
  walk: { dur: 1.0, pose: () => ({}) },

  /* ---- 补齐到 19 组待机（原版 totalIdleAnimations = 18 组 + 1 套自定义）---- */

  /* 挥手 */
  wave: {
    dur: 2.8,
    morphs: { happy: 0.5 },
    pose(t) {
      const a = Math.sin(t * Math.PI);
      const w = Math.sin(t * Math.PI * 4);
      return {
        head: [-a * 3, a * 6, a * 3],
        chest: [0, a * 4, 0],
        leftLowerArm: [-a * 55, 0, 0],
        rightLowerArm: [-a * 12, 0, 0],
        leftShoulder: [0, 0, a * w * 6]
      };
    },
    armSwing: { left: 42, right: 0 }
  },

  /* 托腮想事情 */
  think: {
    dur: 5.2,
    pose(t) {
      const a = Math.sin(t * Math.PI);
      const b = Math.sin(t * Math.PI * 1.5);
      return {
        head: [a * 5, a * 9, a * 7],
        neck: [a * 2, a * 4, a * 3],
        chest: [-a * 2, 0, 0],
        leftLowerArm: [-a * 38, 0, 0]
      };
    },
    armSwing: { left: 16, right: -2 }
  },

  /* 哼歌：头和肩轻轻打拍子 */
  hum: {
    dur: 4.4,
    morphs: { happy: 0.25 },
    pose(t) {
      const a = Math.sin(t * Math.PI * 6) * Math.sin(t * Math.PI);
      return {
        head: [-Math.abs(a) * 2, a * 5, a * 2],
        neck: [0, a * 2, 0],
        leftShoulder: [0, 0, a * 3],
        rightShoulder: [0, 0, -a * 3],
        chest: [0, 0, a * 1.5]
      };
    }
  },

  /* 抬手理头发 */
  fixHair: {
    dur: 3.2,
    pose(t) {
      const a = Math.sin(t * Math.PI);
      return {
        head: [a * 4, -a * 8, -a * 4],
        rightLowerArm: [-a * 62, 0, 0],
        rightShoulder: [0, 0, -a * 5]
      };
    },
    armSwing: { left: 0, right: 46 }
  },

  /* 低头看看脚下 */
  lookDown: {
    dur: 3.6,
    pose(t) {
      const a = Math.sin(t * Math.PI);
      return {
        head: [a * 16, 0, 0],
        neck: [a * 7, 0, 0],
        chest: [a * 3, 0, 0],
        spine: [a * 1.5, 0, 0]
      };
    }
  },

  /* 打哈欠 */
  yawn: {
    dur: 3.6,
    morphs: { aa: 0.55, blink: 0.5, happy: 0.15 },
    pose(t) {
      const a = Math.sin(t * Math.PI);
      return {
        head: [-a * 12, 0, 0],
        neck: [-a * 4, 0, 0],
        chest: [-a * 3, 0, 0],
        leftLowerArm: [-a * 20, 0, 0],
        rightLowerArm: [-a * 20, 0, 0]
      };
    },
    armSwing: { left: 10, right: 10 }
  },

  /* 探头凑近看你 */
  peek: {
    dur: 3.0,
    pose(t) {
      const a = Math.sin(t * Math.PI);
      return {
        spine: [a * 4, 0, 0],
        chest: [a * 3, 0, 0],
        neck: [a * 3, 0, 0],
        head: [-a * 6, a * 4, a * 5]
      };
    }
  },

  /* 双手前后轻晃 */
  swayHands: {
    dur: 4.2,
    pose(t) {
      const a = Math.sin(t * Math.PI * 2) * Math.sin(t * Math.PI);
      return {
        head: [0, a * 3, a * 2],
        leftLowerArm: [-Math.abs(a) * 14, 0, 0],
        rightLowerArm: [-Math.abs(a) * 14, 0, 0],
        chest: [0, a * 2, 0]
      };
    }
  }
};

/* ============================ 躺姿 / 坐姿库（预研，暂不接 seat） ============================
 * 现状问题：坐窗口只有一套静态躺姿（hips z=88 + 双腿伸直），坐姿也只有 4 组死角度，
 * 中间没有任何"活"的运动，所以看着像块板。这里按身体关系重做一套，8 组：
 *   正躺 / 仰躺摊开 / 仰躺晃腿 / 侧躺撑头 / 侧蜷 + 坐边晃腿 / 抱膝摇 / 后撑一条腿垂。
 *
 * 设计依据（都是本文件里已经验证过的轴向，不靠猜）：
 *   1) 躺下必须转髋：normalized hips 的 Z 轴是屏幕平面内的旋转，+88 → 头朝左、面朝镜头（seatPose 的躺姿同源）。
 *      侧躺留 76~82 给肩肘让支撑余量，正躺才用 88~90。
 *   2) 躺着的腿不能伸直贴死：膝盖常驻 10~35° 屈曲，脚踝放松（foot 取负 = 脚尖朝外），否则一条直线一眼假。
 *   3) 长驻姿态自带低频运动：呼吸 ≈5s 一拍、晃腿 ≈7s 一轮、重心轻晃 ≈8~10s 一次，全部用 sin(2πkt) 收尾，
 *      t=0 与 t=1 姿态重合，可以直接 loop。
 *   4) 每条带 anchor（接触骨骼 / 抬升量 / 头朝向），留给后面接 seat 定位用；现在没有任何代码消费它。
 *
 * 注意：这些只挂到动作库上，不进 IDLE_POOL，seatPose() / SIT_POSES 一行没动。
 */
const POSE_LIB = {
  /* 1. 正躺：笔直躺着，双手放身侧，只有呼吸起伏 */
  lieStraight: {
    dur: 32,
    anchor: { bone: 'hips', liftM: 0.13, head: 'left' },
    pose(t) {
      const br = Math.sin(t * Math.PI * 12);          // 6 拍 / 32s ≈ 5.3s 一次呼吸
      return {
        hips: [0, 0, 88],
        spine: [-2 + br * 1.2, 0, 0],
        chest: [br * 1.0, 0, 0],
        neck: [-1, 0, -2],
        head: [-5 + br * 0.6, 0, -3],
        leftUpperLeg: [-7, 0, 3], rightUpperLeg: [-5, 0, -3],
        leftLowerLeg: [12, 0, 0], rightLowerLeg: [10, 0, 0],
        leftFoot: [-8, 0, 0], rightFoot: [-8, 0, 0],
        leftLowerArm: [-6, 0, 0], rightLowerArm: [-6, 0, 0]
      };
    },
    armSwing: { left: 2, right: 2 },
    armRaise: { left: 8, right: 6 }
  },

  /* 2. 仰躺摊开：大字型，一手一腿摊着，另一条膝盖支起来 */
  lieSprawl: {
    dur: 34,
    anchor: { bone: 'hips', liftM: 0.13, head: 'left' },
    morphs: { relaxed: 0.35 },
    pose(t) {
      const br = Math.sin(t * Math.PI * 12);
      const drift = Math.sin(t * Math.PI * 4);        // ≈8.5s 一次轻微翻身
      return {
        hips: [0, 0, 90],
        spine: [-1 + br * 1.2, 0, drift * 1.0],
        chest: [br * 1.0, 0, drift * 0.8],
        neck: [0, 5, -2],
        head: [-4 + br * 0.5, 6 + drift * 3, -4],
        leftUpperLeg: [-10, 0, 7], rightUpperLeg: [4, 0, -9],
        leftLowerLeg: [16, 0, 0], rightLowerLeg: [30 + br * 2, 0, 0],
        leftFoot: [-9, 0, 0], rightFoot: [6, 0, 0],
        leftLowerArm: [-8, 0, 0], rightLowerArm: [-10, 0, 0]
      };
    },
    armSwing: { left: -4, right: 6 },
    armRaise: { left: 52, right: 38 }
  },

  /* 3. 仰躺晃腿：两条腿交替摆动，脚踝跟着放松晃 */
  lieKick: {
    dur: 22,
    anchor: { bone: 'hips', liftM: 0.13, head: 'left' },
    pose(t) {
      const p = t * Math.PI * 6;                      // 3 轮 / 22s ≈ 7.3s 一轮
      const l = Math.sin(p), r = Math.sin(p + Math.PI);
      const br = Math.sin(t * Math.PI * 12);
      return {
        hips: [0, 0, 87],
        spine: [-2 + br, 0, 0],
        chest: [br * 0.8, 0, l * 1.2],
        neck: [0, -2, 0],
        head: [-5, -5 + l * 2, -2],
        leftUpperLeg: [-16 + l * 16, 0, 4],
        rightUpperLeg: [-16 + r * 16, 0, -4],
        leftLowerLeg: [20 + Math.max(0, l) * 28, 0, 0],
        rightLowerLeg: [20 + Math.max(0, r) * 28, 0, 0],
        leftFoot: [-4 - l * 10, 0, 0],
        rightFoot: [-4 - r * 10, 0, 0],
        leftLowerArm: [-10, 0, 0], rightLowerArm: [-10, 0, 0]
      };
    },
    armSwing: { left: -6, right: 4 },
    armRaise: { left: 26, right: 20 }
  },

  /* 4. 侧躺撑头：近头侧那只手肘撑起来托着头，另一只手搭在腰上，双腿叠着微屈 */
  liePropHead: {
    dur: 30,
    anchor: { bone: 'hips', liftM: 0.16, head: 'left' },
    morphs: { relaxed: 0.3 },
    pose(t) {
      const br = Math.sin(t * Math.PI * 12);
      const tilt = Math.sin(t * Math.PI * 3);         // ≈10s 一次重心轻晃
      return {
        hips: [0, 0, 76],
        spine: [-8 + br * 1.0, 0, 4],
        chest: [-4 + br * 0.8, 0, 3],
        neck: [-2, 4, -3],
        head: [-4 + tilt * 1.5, 6, -6],
        leftUpperLeg: [-44, 0, 6], rightUpperLeg: [-34, 0, -2],
        leftLowerLeg: [58, 0, 0], rightLowerLeg: [46, 0, 0],
        leftFoot: [-10, 0, 0], rightFoot: [-12, 0, 0],
        /* 撑头手（模型右手，屏幕左侧那只）：上臂外展撑住，肘收回把掌根送到脸侧 */
        rightLowerArm: [-118 + br * 2, 0, -8],
        /* 另一只手搭在腰胯上 */
        leftLowerArm: [-48, 0, 0]
      };
    },
    armSwing: { left: 10, right: -14 },
    armRaise: { left: 12, right: 64 }
  },

  /* 5. 侧蜷：缩成一团，膝盖收到胸前，呼吸放慢（以后接睡眠用得上） */
  lieCurl: {
    dur: 26,
    anchor: { bone: 'hips', liftM: 0.12, head: 'left' },
    pose(t) {
      const br = Math.sin(t * Math.PI * 8);           // ≈6.5s 一次呼吸
      return {
        hips: [0, 0, 80],
        spine: [10 + br * 0.8, 0, 2],
        chest: [8 + br * 0.6, 0, 1],
        neck: [6, 4, -2],
        head: [8 + br * 0.4, 6, -4],
        leftUpperLeg: [-76, 0, 4], rightUpperLeg: [-66, 0, -2],
        leftLowerLeg: [86, 0, 0], rightLowerLeg: [74, 0, 0],
        leftFoot: [-14, 0, 0], rightFoot: [-14, 0, 0],
        leftLowerArm: [-62, 0, 0], rightLowerArm: [-70, 0, 0]
      };
    },
    armSwing: { left: 14, right: 16 },
    armRaise: { left: 4, right: 4 }
  },

  /* 6. 坐边晃腿：手撑在身后，双腿垂下去前后晃，脚跟放松 */
  sitEdgeSwing: {
    dur: 24,
    anchor: { bone: 'hips', liftM: 0.05, head: 'front' },
    pose(t) {
      const p = t * Math.PI * 6;                      // 3 轮 / 24s ≈ 8s 一轮
      const l = Math.sin(p), r = Math.sin(p + Math.PI);
      const br = Math.sin(t * Math.PI * 12);
      return {
        spine: [-4 + br * 1.0, 0, 0],
        chest: [-2 + br * 0.8, 0, 0],
        neck: [0, 3, 0],
        head: [-2, 5 + l * 2, 2],
        leftUpperLeg: [-84 + l * 16, 0, 3],
        rightUpperLeg: [-84 + r * 16, 0, -3],
        leftLowerLeg: [84 - l * 22, 0, 0],
        rightLowerLeg: [84 - r * 22, 0, 0],
        leftFoot: [-6 - l * 10, 0, 0],
        rightFoot: [-6 - r * 10, 0, 0],
        leftLowerArm: [-10, 0, 0], rightLowerArm: [-10, 0, 0]
      };
    },
    armSwing: { left: -26, right: -26 },
    armRaise: { left: 12, right: 12 }
  },

  /* 7. 抱膝摇：抱着膝盖前后轻摇 */
  sitKneesHug: {
    dur: 20,
    anchor: { bone: 'hips', liftM: 0.05, head: 'front' },
    pose(t) {
      const rock = Math.sin(t * Math.PI * 4);         // 5s 一次前后摇
      const br = Math.sin(t * Math.PI * 8);
      return {
        hips: [4 + rock * 2.5, 0, 0],
        spine: [10 + rock * 3, 0, 0],
        chest: [7 + rock * 2 + br * 0.8, 0, 0],
        neck: [3, 0, 0],
        head: [4 + rock * 1.5, 0, 1],
        leftUpperLeg: [-104, 0, 4], rightUpperLeg: [-104, 0, -4],
        leftLowerLeg: [112, 0, 0], rightLowerLeg: [112, 0, 0],
        leftFoot: [4, 0, 0], rightFoot: [4, 0, 0],
        leftLowerArm: [-54, 0, 0], rightLowerArm: [-54, 0, 0]
      };
    },
    armSwing: { left: 24, right: 24 },
    armRaise: { left: 6, right: 6 }
  },

  /* 8. 后撑坐：两条胳膊撑在身后，一条腿屈着踩边，另一条垂下来晃 */
  sitLeanBack: {
    dur: 28,
    anchor: { bone: 'hips', liftM: 0.06, head: 'front' },
    pose(t) {
      const br = Math.sin(t * Math.PI * 12);
      const sw = Math.sin(t * Math.PI * 4);           // ≈7s 一次晃腿
      return {
        spine: [-9 + br * 1.0, 0, 0],
        chest: [-5 + br * 0.8, 0, 0],
        neck: [2, -3, 0],
        head: [0, -5, 3],
        leftUpperLeg: [-70, 0, 8],
        leftLowerLeg: [44, 0, 0],
        leftFoot: [-12, 0, 0],
        rightUpperLeg: [-88 + sw * 10, 0, -3],
        rightLowerLeg: [88 - sw * 12, 0, 0],
        rightFoot: [-4 - sw * 8, 0, 0],
        leftLowerArm: [-14, 0, 0], rightLowerArm: [-14, 0, 0]
      };
    },
    armSwing: { left: -34, right: -30 },
    armRaise: { left: 16, right: 14 }
  }
};
Object.assign(ACTIONS, POSE_LIB);
const POSE_LIB_NAMES = Object.keys(POSE_LIB);

/* 19 组待机：原版 totalIdleAnimations = 18 组（PET_IDLE / PET_IDLE_2..15 / NON_1 / CUSTOM_DANCE），
 * 仓库那堆 Unity 肌肉曲线没法直接转（见 .me 说明），这里按同样的「件数 + 12s 间隔 + 3s 过渡」补齐 */
const IDLE_POOL = [
  'lookAround', 'tiltHead', 'sway', 'breatheDeep', 'nod',
  'shakeHead', 'stretch', 'bounce', 'handsBack', 'lookUp', 'shrug',
  'wave', 'think', 'hum', 'fixHair', 'lookDown', 'yawn', 'peek', 'swayHands'
];

/* ============================ 拖拽惯性 / 漫步 / 触摸 ============================ */
/* 对应 Mate-Engine：AvatarSwayController（2.6Hz、阻尼0.35、最大25°→这里收敛到15°）
 * 与 AvatarLocomotionController（200px/s、250-550px 一段、10s 决策）。 */
const sway = {
  x: 0, xv: 0, z: 0, zv: 0,     // 当前倾角与角速度
  vel: { x: 0, y: 0 }           // 光标速度（像素/帧）
};
const SWAY_MAX_Z = 15, SWAY_MAX_X = 8;

function springStep(cur, vel, target, freq, damping, dt) {
  const w = Math.max(0.01, freq) * 2 * Math.PI;
  const acc = w * w * (target - cur) - 2 * damping * w * vel;
  const v = vel + acc * dt;
  return [cur + v * dt, v];
}

function updateSway(dt) {
  const targetZ = clamp(sway.vel.x * 0.25, -SWAY_MAX_Z, SWAY_MAX_Z);
  const targetX = clamp(sway.vel.y * 0.15, -SWAY_MAX_X, SWAY_MAX_X);
  const draggingNow = dragging;
  if (!draggingNow) { sway.vel.x *= Math.exp(-8 * dt); sway.vel.y *= Math.exp(-8 * dt); }
  [sway.z, sway.zv] = springStep(sway.z, sway.zv, draggingNow ? targetZ : 0, 2.6, 0.35, dt);
  [sway.x, sway.xv] = springStep(sway.x, sway.xv, draggingNow ? targetX : 0, 2.6, 0.35, dt);
  if (Math.abs(sway.vel.x) < 0.5) sway.vel.x = 0;
  if (Math.abs(sway.vel.y) < 0.5) sway.vel.y = 0;
}

/* 桌面漫步：由主进程真正挪窗口，这里只管姿态与决策 */
/* 朝向：走动时侧身（±90°），中键拖动可自由转视角 */
const facing = { cur: 0, target: 0, from: 0, t: 1, dur: 0.42 };

let baseYaw = 0;
let yawSign = 1;
let orbiting = false;

function updateFacing(dt) {
  if (facing.t < 1) {
    facing.t = Math.min(1, facing.t + dt / Math.max(0.05, facing.dur));
    const x = facing.t;
    // easeInOutCubic：起止都是零角速度，不会有「猛一扭头」
    const e = x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
    facing.cur = facing.from + (facing.target - facing.from) * e;
  }
  if (!vrm) return;
  vrm.scene.rotation.y = baseYaw + yawSign * facing.cur;
}

/* 定长缓动转身：返回的 Promise 在转到目标角度后 resolve（用于「先转身再迈步」） */
function turnTo(target, dur = 0.42) {
  if (Math.abs(facing.target - target) < 1e-4 && facing.t >= 1) return Promise.resolve();
  facing.from = facing.cur;
  facing.target = target;
  facing.t = 0;
  facing.dur = dur;
  return new Promise((res) => {
    const iv = setInterval(() => {
      if (facing.t >= 1) { clearInterval(iv); res(); }
    }, 16);
    setTimeout(() => { clearInterval(iv); res(); }, dur * 1000 + 400);
  });
}

/* 世界坐标系走动：
 * dist（米）是唯一真相 —— 窗口位置和步态相位都由它推导，所以不可能各走各的。
 */
const LEG_SWING_DEG = 18;   // 大腿摆动幅度（度）：越小步幅越收敛
const WALK_DUTY = 0.6;      // 支撑相占一个步态循环的比例
const walk = {
  on: false, dir: 1, enabled: true,
  dist: 0, meters: 0, speed: 0.78,        // 米/秒
  stride: 0.8,                            // 一个完整左右步循环前进的米数（载入时按腿长算）
  offset: 0, startOffset: 0, maxOffset: 0.6,   // 窗内位移（米）：0 = 窗口正中
  phase: 0, phase0: 0, fade: 1, token: 0, nextAt: 8 + Math.random() * 6
};

/* 模型当前世界参考点：所有「米↔像素」「像素→世界」的换算都以它为准。
 * camTarget 是加载时按包围盒算死的常量，模型被 walk/pull 挪走之后它仍停在原地，
 * 继续拿它当基准，尺子（pxPerMeter）和光标求交平面就都留在原点那一套坐标上 ——
 * 居中时恰好重合所以看不出来，一挪开误差就随位移增长。
 * 取 hips：跟模型走，且姿态变化时波动最小。 */
/* 模型相对「原点」的世界位移（walk.offset + handPull.shift + peek.shift 全算在内）。
 * 所有像素侧的换算（感应圈、像素↔米）都要先减掉它，把模型当成还在原点，
 * 这样窗口中心的手感逐像素不变，模型挪到哪都只是同一套公式平移到哪。 */
const _modelBase = new THREE.Vector3();   // 加载完成时 vrm.scene.position
const _modelOfs = new THREE.Vector3();
const _ofsPrev = new THREE.Vector3();
let _ofsReady = false;
function modelWorldOffset() {
  if (!vrm) return _modelOfs.set(0, 0, 0);
  return _modelOfs.copy(vrm.scene.position).sub(_modelBase);
}
/* 每帧刷一次（顺便供 debug 读） */
function refreshModelOfs() {
  const o = modelWorldOffset();
  if (!_ofsReady) { _ofsPrev.copy(o); _ofsReady = true; }
  _ofsPrev.copy(o);
  return o;
}

/* 每米对应多少 CSS 像素：把模型深度处相距 1m 的两点投影到屏幕。
 * 基准固定用 camTarget（= 模型加载时的中心，相当于「模型在原点」的那套坐标）：
 * 模型被 walk/pull 挪走后，这里不做补偿 —— 位移的抵消统一放在下面的原点帧换算里
 * （measureFoot/measureHand 先减掉模型世界位移再比像素），这样居中手感逐像素不变。 */
function pxPerMeter() {
  camera.updateMatrixWorld();
  const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
  const a = camTarget.clone().project(camera);
  const b = camTarget.clone().add(right).project(camera);
  const px = Math.abs(b.x - a.x) * 0.5 * window.innerWidth;
  return px > 1 ? px : 200;
}

/* 模型位移在屏幕上的像素量：投影「原点帧中心」与「平移后的中心」两点求差。
 * 感应圈测量时把光标减去这个量，等价于把模型当成还在原点。 */
const _ofsPx = { x: 0, y: 0 };
function modelOffsetPx() {
  camera.updateMatrixWorld();
  const a = camTarget.clone().project(camera);
  const b = camTarget.clone().add(modelWorldOffset()).project(camera);
  _ofsPx.x = (b.x - a.x) * 0.5 * window.innerWidth;
  _ofsPx.y = -(b.y - a.y) * 0.5 * window.innerHeight;
  return _ofsPx;
}

function beginStopping() {
  walk.token++;
  if (!walk.on) return;
  walk.on = false;
  walk.nextAt = 10 + Math.random() * 8;
  turnTo(0, 0.6);          // 停下时慢慢转回正面，腿同时收势
}

function stopWalk() {
  if (!walk.on) return;
  beginStopping();
  try { window.pet.walkStop(); } catch (_) {}
}

/* 窗内可走的最大半幅（米）：窗口左右各留 150px 给裙摆/头发，模型不会贴边被切 */
function walkMaxOffset() {
  const halfPx = window.innerWidth * 0.5 - 150;
  return Math.max(0.12, halfPx / pxPerMeter());
}

/* 窗口在自己这一侧还能挪多少像素（被拉走用）：到边就返回 0 → 上层切「死顶」姿态。
 * 用最近一次 bounds/工作区缓存，125ms 一刷；真正的钳制在主进程里再做一次。 */
function pullWinRoom() {
  const b = seat.bounds, area = seat.area;
  if (!b || !area) return null;
  return (handPull.dir || 1) > 0
    ? Math.max(0, (area.x + area.width) - (b.x + b.width))
    : Math.max(0, b.x - area.x);
}

/* 模型在窗口内的横向像素范围（拉拽夹「窗内位移」用）。
 * 只按手掌夹会出事：手不是身上最外侧的点，拉反方向时身体会被推出窗口 ——
 * 透明窗外面不画东西，看着就是「模型突然没了」。 */
const PULL_EXTENT_BONES = ['head', 'chest', 'spine', 'hips', 'leftHand', 'rightHand',
  'leftFoot', 'rightFoot', 'leftShoulder', 'rightShoulder'];
function modelExtentPx() {
  let min = Infinity, max = -Infinity;
  for (const k of PULL_EXTENT_BONES) {
    const p = boneScreen(k);
    if (!p) continue;
    if (p.x < min) min = p.x;
    if (p.x > max) max = p.x;
  }
  return min < max ? { min, max } : null;
}

async function startWalk(dir, meters) {
  if (seat.mode || peek.on) return null;
  if (!state.ready) return null;
  resetOrbit();          // 走动时视角先归位，看的是标准侧身
  const token = ++walk.token;
  let r = null;
  try { r = await window.pet.walkBegin(dir, meters); } catch (_) {}
  if (!r || !r.ok) return null;

  walk.maxOffset = walkMaxOffset();
  walk.startOffset = walk.offset;

  // 朝空间大的一侧走：快到边就往回，不在窗口边上空推
  let d = dir < 0 ? -1 : 1;
  const roomPos = walk.maxOffset - walk.startOffset;
  const roomNeg = walk.maxOffset + walk.startOffset;
  const room = d > 0 ? roomPos : roomNeg;
  if (room < 0.12) d = -d;
  walk.dir = d;

  const roomNow = d > 0 ? walk.maxOffset - walk.startOffset : walk.maxOffset + walk.startOffset;
  walk.dist = 0;
  walk.meters = Math.min(Number(meters) || 0.6, Math.max(0.15, roomNow));
  walk.phase0 = Math.PI * WALK_DUTY;   // 从支撑相中点起步：腿角为 0，渐入时不会先反向一下
  walk.phase = walk.phase0;
  walk.fade = 0;   // 起步从「站着」平滑长到满幅度，避免腿一帧跳到摆幅端
  // 先原地转身，转到位才迈第一步：避免「边扭边滑」
  await turnTo(walk.dir > 0 ? Math.PI / 2 : -Math.PI / 2, 0.6);
  if (walk.token !== token) return null;   // 转身期间被打断（拖拽/停止）就作废
  walk.on = true;
  return { ok: true, dir: walk.dir, meters: walk.meters };
}

/* 窗内位移：模型自己在窗口里平移，不再动整个窗口
 * —— 位移与姿态同一个渲染时钟，重影和抖动都不存在 */
function applyWalkOffset() {
  if (!vrm) return;
  // 藏身时的探头位移（世界米）叠在走路位移上，两者不会同时用
  if (!peek.on && peek.shift) {
    peek.shift *= 0.88;
    if (Math.abs(peek.shift) < 0.002) peek.shift = 0;
  }
  // 被拉走的窗内位移单算一条：它和自动漫步互斥（拉拽期间 updateWalk 停手），
  // 但松手后模型要留在被拉到的地方，所以不能并进 walk.offset。
  vrm.scene.position.x = walk.offset + (Number.isFinite(handPull.shift) ? handPull.shift : 0)
    + (peek.on ? (peek.shift || 0) : 0);
}

function updateWalk(dt) {
  // 步态幅度：走动时 0→1 淡入，停下时 1→0 淡出（避免腿瞬间跳到摆幅端/弹回站姿）
  walk.fade = walk.on ? Math.min(1, walk.fade + dt / 0.25) : Math.max(0, walk.fade - dt / 0.28);

  if (walk.on) {
    // 最后 0.3m 线性减速，别撞墙式急停
    const remain = walk.meters - walk.dist;
    const sp = walk.speed * (remain < 0.3 ? Math.max(0.18, remain / 0.3) : 1);
    walk.dist += sp * dt;

    walk.offset = walk.startOffset + walk.dir * walk.dist;
    const lim = walk.maxOffset || 0.6;
    if (walk.offset > lim) { walk.offset = lim; walk.dist = walk.meters; }
    if (walk.offset < -lim) { walk.offset = -lim; walk.dist = walk.meters; }
    applyWalkOffset();

    // 步态相位由走过的米数推导，落地瞬间必然对齐
    walk.phase = (Math.PI * 2) * walk.dist / Math.max(0.2, walk.stride) + walk.phase0;

    if (walk.dist >= walk.meters) stopWalk();
    return;
  }

  if (settings.walk === false || walk.enabled === false) return;
  if (seat.mode || peek.on || animActive() || handPull.active) return;   // 坐着 / 贴着边 / 播主动画 / 正被拉时不迈步
  if (!state.ready || dragging || panelOpen()) return;
  walk.nextAt -= dt;
  if (walk.nextAt <= 0) {
    walk.nextAt = 10 + Math.random() * 8;
    // 朝窗内空间更大的一侧走
    const dir = walk.offset > walkMaxOffset() * 0.5 ? -1 : (walk.offset < -walkMaxOffset() * 0.5 ? 1 : (Math.random() < 0.5 ? -1 : 1));
    startWalk(dir, 0.3 + Math.random() * 0.45);   // 0.3–0.75m 一段
  }
}

window.pet.onWalkEnd && window.pet.onWalkEnd(() => { beginStopping(); });

/* 触摸热区：对应 PetVoiceReactionHandler 的骨骼热区（半径按骨骼缩放） */
const REGIONS = [
  { id: 'head', key: 'head', off: [0, 0.06, 0], r: 0.14, act: 'pat', morph: ['happy', 0.85], cd: 1.4, lines: ['唔…被摸头了', '再摸一下～'], pat: true },
  { id: 'face', key: 'head', off: [0, -0.02, 0.09], r: 0.08, act: 'tiltHead', morph: ['happy', 0.6], cd: 1.6, lines: ['脸上有什么吗？'] },
  { id: 'chest', key: 'chest', off: [0, 0.06, 0.08], r: 0.12, act: 'shakeHead', morph: ['sad', 0.45], cd: 2.2, lines: ['呀！别乱碰'] },
  { id: 'leftHand', key: 'leftHand', off: [0, 0, 0], r: 0.08, act: 'nod', morph: ['happy', 0.5], cd: 1.8, lines: ['握手～'] },
  { id: 'rightHand', key: 'rightHand', off: [0, 0, 0], r: 0.08, act: 'nod', morph: ['happy', 0.5], cd: 1.8, lines: ['握手～'] }
];

const touch = {
  inside: null,                       // 当前停留的热区 id
  cooldown: new Map(),                // id -> 到期时间
  morph: null,                        // {name, weight, until}
  patAccum: 0, patLastAngle: null, patLast: new THREE.Vector2(), patMoves: 0, patRev: 0, patLastDir: null
};

function regionCenter(r) {
  const n = NORM.get(r.key) || resolveBone(r.key)?.node;
  if (!n) return null;
  const p = n.getWorldPosition(new THREE.Vector3());
  if (r.off) p.add(new THREE.Vector3(r.off[0], r.off[1], r.off[2]));
  return p;
}

function resetPat() {
  touch.patAccum = 0; touch.patLastAngle = null;
  touch.patLast.set(0, 0); touch.patMoves = 0; touch.patRev = 0; touch.patLastDir = null;
}

function consumePat(center) {
  const now = performance.now();
  if (!touch.patLastAngle) {
    touch.patLastAngle = Math.atan2(pointerWorld.y - center.y, pointerWorld.x - center.x) * 180 / Math.PI;
    touch.patLast.set(pointerWorld.x, pointerWorld.y);
    return false;
  }
  const dx = pointerWorld.x - touch.patLast.x;
  const dy = pointerWorld.y - touch.patLast.y;
  const dist = Math.hypot(dx, dy);
  if (dist > 0.002) {
    const ang = Math.atan2(pointerWorld.y - center.y, pointerWorld.x - center.x) * 180 / Math.PI;
    let d = ang - touch.patLastAngle;
    while (d > 180) d -= 360;
    while (d < -180) d += 360;
    touch.patAccum += Math.abs(d);
    touch.patLastAngle = ang;
    touch.patLast.set(pointerWorld.x, pointerWorld.y);
    touch.patMoves += dist;
    const dir = Math.sign(dx);
    if (dir !== 0 && touch.patLastDir !== null && dir !== touch.patLastDir) touch.patRev++;
    if (dir !== 0) touch.patLastDir = dir;
  }
  const circleOK = touch.patAccum >= 540;
  const wiggleOK = touch.patMoves >= 0.45 && touch.patRev >= 3;
  if (circleOK || wiggleOK) { resetPat(); return true; }
  return false;
}

function triggerRegion(r) {
  const now = performance.now();
  // 防连打：鼠标快速划过相邻热区（头→脸→胸）时只认第一个，避免动作被连续打断
  if (now - (touch.lastTriggerAt || 0) < 260) return false;
  const until = touch.cooldown.get(r.id) || 0;
  if (now < until) return false;
  touch.lastTriggerAt = now;
  touch.cooldown.set(r.id, now + Math.max(600, r.cd * 1000));
  if (r.act && ACTIONS[r.act]) startAction(r.act);
  if (r.morph) touch.morph = { name: r.morph[0], weight: r.morph[1], at: now, until: now + 1800 };
  if (r.lines && r.lines.length) say(r.lines[Math.floor(Math.random() * r.lines.length)], 2200);
  return true;
}

/* 热区的屏幕投影：中心 2D 像素 + 半径换算成像素。
 * 直接比屏幕距离，避免「射线与某深度平面求交」带来的深度误差（热区只有 8–14cm，很敏感）。 */
function regionScreen(c, r) {
  const q = c.clone().project(camera);
  const x = (q.x * 0.5 + 0.5) * window.innerWidth;
  const y = (-q.y * 0.5 + 0.5) * window.innerHeight;
  const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).multiplyScalar(r);
  const q2 = c.clone().add(right).project(camera);
  const x2 = (q2.x * 0.5 + 0.5) * window.innerWidth;
  return { x, y, rad: Math.max(12, Math.abs(x2 - x)) };
}

function updateRegions() {
  if (!state.ready || !vrm) return;
  if (panelOpen() || dragging || !hoverPoint.inside) { touch.inside = null; resetPat(); return; }

  let nearest = null, nearestD = Infinity, nearestC = null;
  for (const r of REGIONS) {
    const c = regionCenter(r);
    if (!c) continue;
    const s = regionScreen(c, r.r);
    const d = Math.hypot(hoverPoint.x - s.x, hoverPoint.y - s.y);
    if (d < s.rad && d < nearestD) { nearest = r; nearestD = d; nearestC = c; }
  }

  if (nearest && nearest.id !== touch.inside) {
    touch.inside = nearest.id;
    resetPat();
    triggerRegion(nearest);
  } else if (!nearest) {
    touch.inside = null;
    resetPat();
  } else if (nearest.pat && nearestC) {
    // 停在头上时，转圈 540° 或来回蹭 3 次再触发一次摸头
    if (consumePat(nearestC)) {
      if (ACTIONS.pat) startAction('pat');
      say('好舒服…', 2000);
    }
  }
}

/* ============================ 待机大脑 ============================ */
const brain = { current: null, fading: [], nextAt: 0 };   // fading: 正在淡出的动作层（可多层并存）

function pickIdleAction() {
  const pool = IDLE_POOL.filter((n) => n !== brain.current?.name);
  return pool[Math.floor(Math.random() * pool.length)];
}

function startAction(name) {
  const def = ACTIONS[name];
  if (!def) return false;
  // 同名不打断自己；不同名则把旧动作推进「淡出队列」，避免姿态硬切。
  // 用队列而不是单个 prev：连续快切时更早的淡出层不能被直接丢弃，否则又会瞬跳。
  // 同名但已经播起来了（超过 0.12s）也要走淡出队列：否则 t 归零会让姿态直接跳回起点。
  if (brain.current && (brain.current.name !== name || brain.current.t > 0.12)) {
    brain.fading.push({
      name: brain.current.name,
      t: brain.current.t,          // 从它当前播放到的时刻继续，不能归零，否则姿态会瞬跳
      dur: brain.current.dur,
      w0: brain.current.weight != null ? brain.current.weight : 1
    });
    if (brain.fading.length > 4) brain.fading.shift();   // 极端连打下只留最近几层
  }
  brain.current = { name, t: 0, dur: def.dur, weight: 0 };
  return true;
}

/* ============================ 呼吸 / 眨眼 ============================ */
const base = { t: 0, blinkTimer: 2 + Math.random() * 3, blinkPhase: -1 };

/* 合成一帧的生命层姿态：返回 {pose: Map<key,[x,y,z]>, armSwing, morphs, hipBob} */
/* 平滑后的视线与重心（避免光标轮询带来的一跳一跳） */
const lookSm = { yaw: 0, pitch: 0, spine: 0 };
let spineShift = 0;

/* 调试：按帧记录动作层角度，定位姿态瞬跳（桥命令 trace.start / trace.get） */
let traceBuf = null;
/* 临时代码：藏身过程逐帧记录模型骨骼在屏幕中的真实绝对位置，用于还原观感现象 */
let peekTrace = [];
/* ============================ 坐窗口 / 任务栏 / 屏幕边缘挂 ============================
 * 对照 Mate-Engine AvatarWindowHandler.cs 的真实参数：
 *   探测半径 24px、必须按住 ≥1s 才允许吸附、坐姿随机轮换、脱开冷却 0.3s、
 *   拖拽时 15Hz / 空闲时 8Hz 枚举窗口、吸附用 0.12s 缓动。
 * 我们是 460x820 的透明浮窗，坐上去 = 把窗口挪到「髋骨正好压在目标上边缘」的坐标；
 * 姿态是 normalized 骨骼上的加法层，权重独立，坐上去期间走路与待机动作被压住。
 */
const SEAT = {
  barBandUp: 90,      // 坐窗口 / 任务栏统一用「髋」当探针：髋在沿上方多少以内才算靠近
  barBandDown: 26,    // 髋已经压到沿下一点也认
  hangInnerPx: 56,    // 依靠内带（髋距竖边 ≤ 此值归藏身，不依靠）—— 与 PEEK.band 对齐
  hangOuterPx: 80,    // 依靠外带：hangInnerPx < 髋距竖边 ≤ hangOuterPx 才触发依靠
  handPalmRatio: 0.30, // 手腕→掌外沿距离 / 前臂骨长：落位时把手掌外侧推到边线上，消除手腕贴边留下的一掌空隙
  holdMs: 400,        // 拖拽时按住的判定（松手时用于「粘住」）
  dragSnapMs: 220,    // 拖拽中在带内稳住这么久就自动吸附，不用松手
  autoHoldMs: 800,    // 没拖拽时，髋停在边缘附近多久自己坐下
  cooldownMs: 300,    // 脱开冷却
  liftM: 0.05,        // 髋骨比坐面高多少（米）—— 髋骨在骨盆中心，臀底大约在它下面 5cm
  /* 躺姿：髋骨比边沿高多少 = 髋骨到「贴着沿的那一面」的距离，按当前模型的实测取值，
   * 不能拍脑袋给：给大了整只人悬在沿上空一截（13cm 时后背离沿还差 3cm）。
   * 数值来自 tools/_body_radius.mjs（直接读 VRM 网格 + 蒙皮分部位），涂山小玉实测：
   *   髋骨 z=0，后背表面 z=-0.098，侧腰 |x|=0.12（单位米，模型 1.6m 高）。
   * 换模型先跑一遍那个脚本再改这里。 */
  lieLiftM: 0.10,     // 正躺（后背贴沿）
  lieSideLiftM: 0.12, // 侧躺（压在肩/侧腰上，撑头那套）
  lieAfterMs: 60000
};

const seat = {
  mode: null,        // null | 'window' | 'taskbar' | 'edgeL' | 'edgeR'
  lying: false,
  w: 0,              // 姿态权重 0..1
  poseIdx: 0,
  target: null,      // 目标矩形
  edge: null,        // 吸附点（屏幕坐标）
  candidate: null,
  holdFrom: 0,
  cooldownUntil: 0,
  nextScanAt: 0,
  rects: [],
  bounds: null,
  area: null,
  positioned: true,
  autoFrom: 0,
  snooze: false,
  readyAt: 0,
  warnAt: 0,
  hintAt: 0,
  hwnd: null,
  rel: { dx: 0 },
  lastRect: null,
  miss: 0,
  geomAt: 0,
  debug: null,
  sitAt: 0
};

/* 4 套坐姿：legs = [大腿角, 小腿角, 脚踝角]（度，X 轴正方向为「向后」，所以大腿前抬取负） */
const SIT_POSES = [
  { legs: [[-82, 82, -6], [-82, 82, -6]], spine: 3, armSwing: 8, head: [0, 0, 0], raise: 0 },   // 并腿悬垂
  { legs: [[-78, 70, -4], [-58, 100, -10]], spine: 2, armSwing: 10, head: [0, -6, 0], raise: 0 }, // 一条腿晃
  { legs: [[-104, 112, 4], [-104, 112, 4]], spine: 10, armSwing: 34, head: [0, 4, 0], raise: 0 }, // 抱膝
  { legs: [[-80, 62, -6], [-74, 78, -6]], spine: 4, armSwing: 6, head: [0, 8, 4], raise: 0 }      // 侧身撑边
];

/* ============================ 坐/躺时播动作库里的真片子 ============================
 * 以前坐窗口只有 SIT_POSES 这四组死角度（加一层加法权重），人也像块板。
 * 现在坐上去直接播动作库（bvh_src）里的 srcquat 片段：走的是和动作面板同一条
 * 流式覆盖通道（state.stream → applyStreamOverrides，写在 raw 骨骼上），
 * 所以腿部/手臂/呼吸/晃腿全都是片子给的，代码里不再维护角度。
 *
 * 分工：
 *   - 坐着（window / taskbar）→ sit 那三套
 *   - 坐久了躺下（settings.lieWhileSit）→ lie 那两套
 *   - 屏幕边缘挂（edgeL/edgeR）→ 仍旧用 seatPose() 的死角度（要有一只手指着边） */
const SEAT_CLIPS = {
  sit: ['sit_edge_swing_normal', 'sit_knees_hug_normal', 'sit_lean_back_normal'],
  lie: ['lie_sprawl_normal', 'lie_prop_head_normal']
};

const seatClip = {
  name: null,     // 当前该用的片子（乐观占位，载入中就已经生效，防止和死角度来回打）
  playing: null,  // 真正在流式通道里播的（载入失败时回退到它）
  kind: null,     // 'sit' | 'lie'
  token: 0
};

/* 起一套：先乐观占位（防止异步载入那几百毫秒里死角度和片子来回打），载入失败再退回 */
async function seatClipStart(kind) {
  const list = SEAT_CLIPS[kind] || [];
  if (!list.length) return false;
  const name = list[Math.floor(Math.random() * list.length)];
  const tok = ++seatClip.token;
  const prev = state.stream;
  seatClip.name = name;
  seatClip.kind = kind;
  let data;
  try {
    data = await fetchAnimData(name);
  } catch (e) {
    if (tok === seatClip.token) { seatClip.name = seatClip.playing; seatClip.kind = kind; }
    console.warn('[seat] clip 载入失败，回退 SIT_POSES 死角度：' + name, e);
    return false;
  }
  if (tok !== seatClip.token || !seat.mode) return false;   // 载入期间站起来了，作废
  if (prev && prev === state.stream) {
    /* 坐 → 躺换片子：先把旧片子按权重淡出（硬切会从躺姿弹回静息再起新姿） */
    streamFade.w = 1;
    streamFade.dur = 0.3;
    await new Promise((r) => setTimeout(r, 330));
    if (tok !== seatClip.token || !seat.mode) return false;
    clearStreamNow();
  }
  state.stream = newStream({
    stream_data: {
      format: data.format || 'quat',
      params: data.params,
      values: data.values,
      interval: data.interval_ms || (1000 / (data.fps || 30)),
      repeat: true,          // 坐着就一直循环
      fade_ms: 260           // 从静息缓进来，别硬切
    }
  });
  resetStreamFade();
  seatClip.playing = name;
  applySeatPosition(200);    // 片子的髋位和静息不同，落位后重新锚一次
  console.log('[seat] clip ' + name);
  return true;
}

/* 收一套：交给 streamFade 权重退场（别硬 stop，硬 stop 会弹回绑定姿势） */
function seatClipStop() {
  seatClip.token++;
  seatClip.name = null;
  seatClip.playing = null;
  seatClip.kind = null;
  if (state.stream) { streamFade.w = 1; streamFade.dur = 0.45; }
}

let seatGeomBusy = false;
async function refreshSeatGeom() {
  if (seatGeomBusy || typeof window.pet?.winRects !== 'function') return;
  seatGeomBusy = true;
  try {
    const [b, r] = await Promise.all([window.pet.windowBounds(), window.pet.winRects()]);
    if (b && b.bounds) { seat.bounds = b.bounds; seat.area = b.workArea; }
    if (r && Array.isArray(r.wins)) seat.rects = r.wins;
  } catch (_) {
  } finally {
    seatGeomBusy = false;
  }
}

/* 骨骼世界坐标 → 窗口内 CSS 像素（坐姿定位全靠这个锚点） */
const _seatV = new THREE.Vector3();
function boneScreen(bone) {
  const n = NORM.get(bone);
  if (!n) return null;
  n.getWorldPosition(_seatV).project(camera);
  return { x: (_seatV.x * 0.5 + 0.5) * window.innerWidth, y: (-_seatV.y * 0.5 + 0.5) * window.innerHeight };
}

/* 找吸附点：其它窗口上边缘 > 任务栏 > 屏幕左右边缘
 * 坐窗口 / 任务栏统一用「髋」当探针，与落位锚点 hips 对齐：
 * 髋进到沿上方 barBandUp 内（或已经压到沿下 barBandDown）才算靠近。 */
function feetScreen() {
  let best = null;
  for (const k of ['leftFoot', 'rightFoot']) {
    const p = boneScreen(k);
    if (!p) continue;
    if (!best || p.y > best.y) best = p;   // 屏幕 y 向下，取更低的那只脚
  }
  return best;
}

function findSeatCandidate(band) {
  const b = seat.bounds, area = seat.area;
  if (!b || !area) return null;
  const up = band != null ? band : SEAT.barBandUp;
  const down = band != null ? band : SEAT.barBandDown;
  const hip = boneScreen('hips');
  if (!hip) return null;
  const hx = b.x + hip.x;
  const hy = b.y + hip.y + 0.05 * pxPerMeter();   // 髋骨 → 臀底
  seat.debug = { sx: Math.round(hx), sy: Math.round(hy), up, down, rects: seat.rects.length, nearest: null };

  let best = null;
  let bestD = Infinity;
  for (const r of seat.rects) {
    if (hx < r.x + 12 || hx > r.x + r.w - 12) continue;
    const d = hy - r.y;                      // 正数 = 髋在边沿下方
    if (d < -up || d > down) continue;
    if (Math.abs(d) < bestD) {
      bestD = Math.abs(d);
      best = { mode: 'window', target: r, edgeX: clamp(hx, r.x + 48, r.x + r.w - 48), edgeY: r.y, dist: Math.round(d) };
    }
  }
  if (seat.debug) seat.debug.nearest = best ? best.dist : seat.debug.nearest;
  if (best) return best;

  /* 任务栏：同一髋点压到栏判定带内即认。 */
  const barY = area.y + area.height;
  const db = hy - barY;
  if (db >= -SEAT.barBandUp && db <= SEAT.barBandDown && hx > area.x && hx < area.x + area.width) {
    return { mode: 'taskbar', target: { x: area.x, y: barY, w: area.width, h: 0 }, edgeX: clamp(hx, area.x + 48, area.x + area.width - 48), edgeY: barY, dist: Math.round(db) };
  }

  // 竖边依靠（edgeL/edgeR）：髋距竖边落在 (hangInnerPx, hangOuterPx] 环带内才靠。
  // ≤hangInnerPx 归藏身（peek 管），两者靠距离带分区互斥，不再做开关硬互斥。
  // 探针用髋；屏边与窗口左右竖边同一套姿态，窗口边带 hwnd 跟随窗口移动。
  if (settings.edgeHang !== false) {
    const inner = SEAT.hangInnerPx, outer = SEAT.hangOuterPx;
    const top = b.y, bottom = b.y + window.innerHeight;
    let bestWin = null, bestWinD = Infinity;
    for (const r of seat.rects) {
      if (bottom < r.y + 40 || top > r.y + r.h - 40) continue;   // 纵向要有交叠，否则是脚下/头顶的窗口
      const dL = hx - r.x, dR = (r.x + r.w) - hx;
      if (dL > inner && dL <= outer && dL < bestWinD) {
        bestWinD = dL;
        bestWin = { mode: 'edgeL', target: r, edgeX: r.x, edgeY: r.y, dist: Math.round(dL) };
      } else if (dR > inner && dR <= outer && dR < bestWinD) {
        bestWinD = dR;
        bestWin = { mode: 'edgeR', target: r, edgeX: r.x + r.w, edgeY: r.y, dist: Math.round(dR) };
      }
    }
    if (bestWin) return bestWin;

    const dL = hx - area.x, dR = area.x + area.width - hx;
    if (dL > inner && dL <= outer) return { mode: 'edgeL', target: { x: area.x, y: area.y, w: 0, h: area.height }, edgeX: area.x, edgeY: area.y, dist: Math.round(dL) };
    if (dR > inner && dR <= outer) return { mode: 'edgeR', target: { x: area.x + area.width, y: area.y, w: 0, h: area.height }, edgeX: area.x + area.width, edgeY: area.y, dist: Math.round(dR) };
  }
  return null;
}

function seatPose() {
  /* mode 已清空（起身/拉开）但 seat.w 还在淡出：这段时间不叠任何姿态，
     否则会落到下面的 SIT_POSES 坐姿兜底，看着像「从坐姿起身回站姿」。 */
  if (!seat.mode) return { bones: [], armSwing: 0, armRaise: { left: 0, right: 0 } };
  /* 坐着/躺着且片子已经接上：姿态全由流式覆盖层负责，这里只留空层，
     不然加法层会和片子抢同一批骨骼（片子写在 raw，加法层写在 normalized） */
  if (seatClip.name && (seat.mode === 'window' || seat.mode === 'taskbar')) {
    return { bones: [], armSwing: 0, armRaise: { left: 0, right: 0 } };
  }
  if (seat.mode === 'edgeL' || seat.mode === 'edgeR') {
    // 依靠：身体向边线侧倾斜靠（不是正立），靠边那只手抓边沿，远侧手自然下垂。
    // 模型面朝观众，所以屏幕左边那只手是模型的「右手」。
    // lean 绕 Z：负值往 +X 倒，故 edgeL（左倒）取正、edgeR（右倒）取负。
    const near = seat.mode === 'edgeL' ? 'right' : 'left';
    const far = near === 'left' ? 'right' : 'left';
    const lean = seat.mode === 'edgeL' ? 12 : -12;
    const hipsRoll = lean * 0.18;
    return {
      bones: [
        ['hips', 0, 0, hipsRoll],
        ['spine', 0, 0, lean * 0.38],
        ['chest', 0, 0, lean * 0.28],
        ['neck', 0, 0, lean * 0.10],
        ['head', 0, 0, lean * 0.06],
        ['leftUpperLeg', near === 'left' ? -6 : -2, 0, -hipsRoll],
        ['rightUpperLeg', near === 'right' ? -6 : -2, 0, -hipsRoll],
        ['leftLowerLeg', near === 'left' ? 12 : 8, 0, 0],
        ['rightLowerLeg', near === 'right' ? 12 : 8, 0, 0],
        ['leftFoot', 0, 0, 0],
        ['rightFoot', 0, 0, 0]
      ],
      armSwing: -20,
      armRaise: { [near]: 120, [far]: 6 }
    };
  }
  if (seat.lying) {
    // 躺姿：髋绕 Z 转 88° → 身体横过来、头朝屏幕左。
    // 手臂不要再抬（armRaise 绕世界 Z，躺下之后那是往屏幕上方掀），
    // 抬 1° 就和大腿错开一条线 —— 归零后大臂自然顺着身体轴线铺开，
    // 和同侧大腿落在同一条直线上。腿也收到接近伸直，膝盖只留一点点松。
    return {
      bones: [
        ['hips', 0, 0, 88],
        ['leftUpperLeg', -2, 0, 0], ['rightUpperLeg', -1, 0, 0],
        ['leftLowerLeg', 7, 0, 0], ['rightLowerLeg', 6, 0, 0],
        ['leftFoot', -5, 0, 0], ['rightFoot', -5, 0, 0],
        ['spine', 0, 0, -3], ['chest', 0, 0, -2], ['neck', 0, 0, -2], ['head', 0, 0, -5],
        ['leftLowerArm', 6, 0, 0], ['rightLowerArm', 6, 0, 0]
      ],
      armSwing: 0,
      armRaise: { left: 0, right: 0 }
    };
  }
  const P = SIT_POSES[seat.poseIdx % SIT_POSES.length];
  const leg = (side, i) => {
    const l = P.legs[i];
    return [[side + 'UpperLeg', l[0], 0, 0], [side + 'LowerLeg', l[1], 0, 0], [side + 'Foot', l[2], 0, 0]];
  };
  return {
    bones: [
      ...leg('left', 0), ...leg('right', 1),
      ['spine', P.spine, 0, 0], ['chest', P.spine * 0.4, 0, 0],
      ['neck', P.head[0] * 0.4, P.head[1] * 0.4, P.head[2] * 0.4],
      ['head', P.head[0] - 3, P.head[1], P.head[2]]
    ],
    armSwing: P.armSwing,
    armRaise: { left: P.raise || 0, right: P.raise || 0 }
  };
}

/* 躺姿落位高度：按当前躺的那套片子取「髋骨 → 贴沿那一面」的距离
 *   lie_sprawl（仰躺，后背朝下）→ lieLiftM
 *   lie_prop_head（侧躺撑头，右侧朝下）→ lieSideLiftM
 * 片子还没接上（载入中/回退死角度）时按仰躺给，死角度那套是纯 roll 的侧躺，
 * 差 2cm 属于过渡帧，落位很快会重锚一次。 */
function seatLieLift() {
  const name = seatClip.playing || seatClip.name || '';
  return /prop_head|curl/.test(name) ? SEAT.lieSideLiftM : SEAT.lieLiftM;
}

/* 把窗口挪到「锚点落在吸附点」的位置 */
function applySeatPosition(ms) {
  const b = seat.bounds;
  const onEdge = seat.mode === 'edgeL' || seat.mode === 'edgeR';
  const h = boneScreen(seat.mode === 'edgeL' ? 'rightHand' : seat.mode === 'edgeR' ? 'leftHand' : 'hips');
  if (!b || !h || !seat.edge) return;
  const ppm = pxPerMeter();
  const liftPx = SEAT.liftM * ppm + (Number(settings.seatLiftPx) || 0);   // 正数 = 坐得更高
  let tx, ty;
  if (onEdge) {
    // 手腕骨骼钉在边线上时，手掌/手指还留在屏内一侧，看着离边一拳。
    // 按前臂长比例把手掌外沿推到边线上：手腕退回屏内一个掌宽（side=-1 左边，+1 右边）。
    const side = seat.mode === 'edgeL' ? -1 : 1;
    const forearm = state.forearmLen || 0.26;          // 测不到时按普通前臂长兜底
    const palmPx = forearm * SEAT.handPalmRatio * ppm;
    tx = seat.edge.x - h.x - side * palmPx;
    ty = seat.hwnd != null ? seat.edge.y - h.y : b.y;   // 窗口竖边跟随窗口纵向，屏边保持原位
  } else if (seat.lying) {
    tx = (seat.edge.x + 0.35 * ppm) - h.x;   // 头朝左躺，身体沿边沿铺开，重心右移
    ty = (seat.edge.y - seatLieLift() * ppm - (Number(settings.lieLiftPx) || 0)) - h.y;
  } else {
    tx = seat.edge.x - h.x;
    ty = (seat.edge.y - liftPx) - h.y;
  }
  try {
    // 跟随（ms=0）必须直给；真正的落座才用缓动，距离越远过渡越久
    const dist = Math.hypot(tx - b.x, ty - b.y);
    const useMs = ms <= 0 ? 0 : Math.round(clamp(ms + dist * 0.28, ms, 380));
    window.pet.seatMove(Math.round(tx), Math.round(ty), useMs);
  } catch (_) {}
}

function seatSnap(cand) {
  if (Date.now() < seat.cooldownUntil) return;
  seat.mode = cand.mode;
  seat.lying = false;
  seat.target = cand.target;
  seat.edge = { x: cand.edgeX, y: cand.edgeY };
  /* 记住坐的是哪个窗口（hwnd）以及坐点在窗口内的相对位置，窗口挪动时跟着走 */
  seat.hwnd = cand.target.id != null ? cand.target.id : null;
  /* 坐到别的窗口上：临时摘全局置顶，压到该窗口上一层（任务栏/边缘挂不摘顶） */
  if (cand.mode === 'window' && seat.hwnd) { try { window.pet.pinAttach(seat.hwnd); } catch (_) {} }
  seat.rel = { dx: cand.edgeX - (Number(cand.target.x) || 0) };
  seat.lastRect = { x: cand.target.x, y: cand.target.y, w: cand.target.w, h: cand.target.h };
  seat.miss = 0;
  seat.poseIdx = Math.floor(Math.random() * SIT_POSES.length);
  seat.w = 0;
  seat.sitAt = performance.now();
  seat.candidate = null;
  seat.holdFrom = 0;
  stopWalk();
  if (brain.current) { brain.current = null; brain.fading.length = 0; }
  // 边缘挂要等抬手姿势到位后才知道手在哪，所以延后定位；坐/躺锚在髋骨上，可以立刻定位
  seat.positioned = !(cand.mode === 'edgeL' || cand.mode === 'edgeR');
  if (seat.positioned) applySeatPosition(120);
  /* 坐下：动作库里挑一套坐姿来播；边缘挂不接（那套要一只手抓住边沿） */
  if (seat.positioned) seatClipStart('sit');
  console.log('[seat] sit ' + cand.mode + ' pose=' + seat.poseIdx);
}

function seatStand(reason) {
  if (!seat.mode) return;
  console.log('[seat] stand (' + (reason || '') + ')');
  try { window.pet.pinDetach(); } catch (_) {}
  seat.mode = null;
  seat.lying = false;
  seat.candidate = null;
  seat.target = null;
  seat.edge = null;
  seat.holdFrom = 0;
  seat.autoFrom = 0;
  seatClipStop();                      // 片子按权重退场，退回静息
  seat.snooze = true;                  // 刚站起来别立刻又被同一个边缘吸回去
  seat.cooldownUntil = Date.now() + SEAT.cooldownMs;
  seat.positioned = true;
}

/* 拖动到一半就吸附时，把「拖拽」状态一起收掉，否则窗口会继续跟着鼠标跑、和吸附打架 */
function dropDrag() {
  dragging = false;
  dragMoved = 0;
  lastScreen = null;
  document.body.style.cursor = 'default';
}

/* 跟随：目标窗口挪了就按相对坐点重新落位。
 * 推送模式下这里每 30ms 被叫一次，所以位移必须「直给」（ms=0），不再做缓动——
 * 缓动叠在高频小位移上就是拖尾的全部来源。 */
function syncSeatToTarget() {
  const isWin = seat.mode === 'window';
  const isEdgeWin = (seat.mode === 'edgeL' || seat.mode === 'edgeR') && seat.hwnd != null;
  if (!isWin && !isEdgeWin) return false;
  const r = seat.hwnd != null ? seat.rects.find((x) => x.id === seat.hwnd) : null;
  if (!r) {
    if (seat.rects.length && ++seat.miss >= 6) seatStand('target-gone');   // 30ms 一帧，6 帧≈180ms
    return false;
  }
  seat.miss = 0;
  const moved = !seat.lastRect || Math.abs(r.x - seat.lastRect.x) > 0.5 ||
    Math.abs(r.y - seat.lastRect.y) > 0.5 || Math.abs(r.w - seat.lastRect.w) > 0.5;
  if (!moved) return false;
  seat.lastRect = { x: r.x, y: r.y, w: r.w, h: r.h };
  seat.target = r;
  if (isEdgeWin) {
    seat.edge = { x: seat.mode === 'edgeL' ? r.x : r.x + r.w, y: r.y };
  } else {
    seat.rel.dx = clamp(seat.rel.dx, 48, Math.max(48, r.w - 48));   // 窗口变窄时坐点别跑出边界
    seat.edge = { x: clamp(r.x + seat.rel.dx, r.x + 48, r.x + r.w - 48), y: r.y };
  }
  applySeatPosition(0);
  return true;
}

/* 主进程推到就立刻跟（比自己轮询少一整个节拍） */
if (typeof window.pet?.onWinRects === 'function') {
  window.pet.onWinRects((r) => {
    if (!r || !Array.isArray(r.wins)) return;
    seat.rects = r.wins;
    seat.geomAt = performance.now();
    syncSeatToTarget();
    // 藏身在窗口边缘时，窗口一动就要立刻跟（推送 30ms 一拍，比轮询快得多）
    syncPeekToTarget();
    if (seat.mode === 'taskbar' && seat.area) {
      const barY = seat.area.y + seat.area.height;
      if (Math.abs(barY - seat.edge.y) > 0.5) { seat.edge.y = barY; applySeatPosition(0); }
    }
  });
}

/* ============================ 贴边藏身 / 露头 / 抓边 ============================
 * 屏幕左右边缘是真能藏的：把身子挪到屏外，只留一只手抓着边、半个脑袋露着，
 * 过一会儿冒头（露头），再缩回去。窗口左右边框只能「贴」——我们是覆盖层，
 * 挡不住别的窗口，所以做成贴着边框抓握、朝窗口里探头。
 * 定位锚点同样用髋，位移一律直给（peek 的位移量小，缓动只会显得黏）。
 */
const PEEK = {
  idleMs: 2200,        // 靠在边上站这么久才开始藏
  hideMs: [4500, 9000],// 藏多久冒一次头
  outMs: 1600,         // 露头停多久
  band: 56,            // 髋离边多少以内算「靠在边上」
};
const _pkC = new THREE.Vector3();

const peek = {
  on: false,
  stage: 'in',         // 'in' 缩进去 → 'grip' 伸手抓边 → 'peek' 探头 → 'out' 探出身
  side: -1,            // -1 左、+1 右
  anchorX: 0,
  screen: true,        // true=屏幕边缘（能真藏），false=窗口边框（只能贴）
  hwnd: null,
  w: 0,                // 整体权重
  gripW: 0,            // 手前伸抓边的权重 0..1
  headW: 0,            // 探头（前倾+扭脸）的权重 0..1
  outW: 0,             // 探出身（比探头再多折一点）0..1
  adj: { left: 0, right: 0 },   // 伺服角：把两只手拉到同一条竖线上
  adjAt: 0,
  adjSign: 1,
  lastE: 0,
  badCount: 0,
  cmdX: null,          // 最近一次设定的窗口 x（伺服用它算误差，避免读到滞后的 bounds）
  stageAt: 0,
  nextAt: 0,
  nearFrom: 0,
  cooldownUntil: 0,
  positioned: false,
  checked: false,
  half: 0,
  yaw: 0,
  posAt: 0,
  debug: null
};

/* 半身宽（px）：拿两肩的投影距离估，估不出来给个 110 */
function bodyHalfPx() {
  const l = boneScreen('leftShoulder'), r = boneScreen('rightShoulder');
  const d = l && r ? Math.abs(l.x - r.x) : 0;
  return d > 10 ? d * 0.75 : 110;
}

/* 藏身不能依赖 sit 那套几何缓存（settings.windowSit 关掉时它根本不刷新），
 * 拿不到就用浏览器给的屏幕坐标兜底 —— 否则表现就是「点了没反应、没吸附」。 */
function peekBounds() {
  return seat.bounds || { x: window.screenX, y: window.screenY, w: window.innerWidth, h: window.innerHeight };
}
function peekArea() {
  if (seat.area) return seat.area;
  const s = window.screen || {};
  return { x: 0, y: 0, width: s.availWidth || window.innerWidth, height: s.availHeight || window.innerHeight };
}
function findPeekAnchor() {
  const b = peekBounds(), area = peekArea(), hip = boneScreen('hips');
  if (!b || !area || !hip) return null;
  const hx = b.x + hip.x;
  const top = b.y, bottom = b.y + window.innerHeight;
  if (hx - area.x <= PEEK.band) return { side: -1, anchorX: area.x, screen: true, hwnd: null, dist: Math.round(hx - area.x) };
  if (area.x + area.width - hx <= PEEK.band) return { side: 1, anchorX: area.x + area.width, screen: true, hwnd: null, dist: Math.round(area.x + area.width - hx) };
  // 头顶要整颗落在窗口上沿以下：站在窗口「右上角」时上半身会露在窗口上方，
  // 那种位置不该藏（露出来的那截没东西挡，看着就是站在窗口角上）
  const hd = boneScreen('head');
  const ppm0 = pxPerMeterNow() || 260;
  const headTop = hd ? b.y + hd.y - 0.10 * ppm0 : top;
  let best = null, bestD = PEEK.band;
  for (const r of seat.rects) {
    if (bottom < r.y + 40 || top > r.y + r.h - 40) continue;   // 竖直方向要有交叠，否则是「脚下的窗口」
    if (headTop < r.y + 8) continue;                            // 头顶在窗口上沿之上 = 上半身会露出来
    const dL = Math.abs(hx - r.x);
    if (dL < bestD) { bestD = dL; best = { side: -1, anchorX: r.x, screen: false, hwnd: r.id != null ? r.id : null, dist: Math.round(dL) }; }
    const dR = Math.abs(hx - (r.x + r.w));
    if (dR < bestD) { bestD = dR; best = { side: 1, anchorX: r.x + r.w, screen: false, hwnd: r.id != null ? r.id : null, dist: Math.round(dR) }; }
  }
  return best;
}

/* 贴着窗口时锚点要跟着窗口跑 —— 和坐窗口（syncSeatToTarget）同一套：
 * 每来一拍窗口矩形 → 用矩形重算绝对落位 → ms=0 直给。
 * 不做增量记账：增量一旦有一次没落地就会一直差下去，绝对重算永远收敛。 */
function syncPeekToTarget() {
  if (!peek.on || peek.screen || peek.hwnd == null) return false;
  const r = seat.rects.find((x) => x.id === peek.hwnd);
  if (!r) {
    // 目标窗口关掉了/枚举器断了
    if (!peek.missAt) {
      peek.missAt = performance.now();
      console.log('[peek] target missing hwnd=' + peek.hwnd + ' rects=' + seat.rects.length);
    } else if (performance.now() - peek.missAt > 600) peekStop('target-gone');
    return false;
  }
  peek.missAt = 0;
  const ax = peek.side > 0 ? r.x + r.w : r.x;
  // 上下也跟着：保持「我比窗口顶边低多少」这个差值不变
  const wantY = peek.relY != null ? Math.round(r.y + peek.relY) : null;
  const movedX = Math.abs(ax - peek.anchorX) > 0.5;
  const movedY = wantY != null && (peek.cmdY == null || Math.abs(wantY - peek.cmdY) > 0.5);
  peek.anchorX = ax;
  peek.cmdY = wantY != null ? wantY : peek.cmdY;

  // 窗口边缘：裁剪已经定死了「边线在窗口里的位置」，所以这里【只能整体平移】，
  // 绝不能再按头去重新落位 —— 按头重算会让窗口相对目标窗口滑一段，
  // 裁剪区却还留在原地，露出来的那条就跑到目标窗口里面去了（这就是「裁剪线偏移」）。
  if (peek.offX != null) {
    // 主进程已经在逐拍跟了，这里只更新参考值，不再 setPosition（两处都动会互相打架）
    return false;
  }

  // 裁剪还没量（offX 未知）：这时窗口还在按头定位，交给 applyPeekPosition
  if (!movedX && !movedY && peek.cmdX != null) return false;
  applyPeekPosition(0);
  if (peek.cmdX != null && performance.now() - (peek.followAt || 0) > 500) {
    peek.followAt = performance.now();
    console.log('[peek] follow ax=' + Math.round(ax) + ' tx=' + peek.cmdX + ' ty=' + (peek.cmdY == null ? '?' : peek.cmdY) + ' ' + (peek.stage || ''));
  }
  return true;
}

/* 把窗口裁成「露在目标窗口外面那一条」（SetWindowRgn）。
 *   形状外的部分不绘制（被那个窗口挡住的身体真的没了），也不收鼠标 —— 点击落到下面的窗口上；
 *   形状内的头/手照常命中，所以露出来的部分还能点、还能拖。
 *
 * 只在「藏身姿态定型」那一刻算一次：主进程用当时的 getBounds() 把目标窗口边缘换算成局部区域。
 * 之后窗口整体跟着目标窗口平移（左右上下都跟），两者相对位置恒定，
 * 局部裁剪区就一直是准的 —— 不需要、也不该在移动过程中重算。
 * 屏幕边缘是显示器真裁切，不用形状。 */
function peekShape() {
  if (!window.pet || typeof window.pet.shape !== 'function') return;
  if (!peek.on || peek.screen || peek.hwnd == null) {
    if (!peek.shapeOn) return;
    peek.shapeOn = false;
    peek.shapeKey = '';
    try { window.pet.shape(); } catch (_) {}
    console.log('[peek] shape reset');
    return;
  }
  const r = seat.rects.find((x) => x.id === peek.hwnd);
  if (!r) return;
  peek.shapeOn = true;
  peek.shapeAt = performance.now();
  peek.shapeKey = Math.round(r.w) + 'x' + Math.round(r.h);
  const y0 = peek.cmdY != null ? peek.cmdY : Math.round(peekBounds().y);
  if (peek.relY == null) peek.relY = Math.round(y0 - r.y);   // 记下「我比窗口顶边低多少」，之后上下跟着走
  // 不再为了「脚踩任务栏」把窗口上下挪：那等于把整只人往下拽，裁出来的下沿跟着偏，
  // 而且模型本来没露到窗口下方时，根本不需要动高度。
  return peekShapeApply(r);
}

/* 模型最下面的像素（窗口内局部坐标）。主进程只在「模型真的垂到目标窗口下沿以下」时
 * 才加那条水平裁剪线；人整个在窗口上方时加横线纯属多余，还会把身子横切一刀。 */
function peekBottomLocal() {
  const b = peekBounds();
  if (!b) return null;
  let maxY = -Infinity;
  for (const k of ['leftFoot', 'rightFoot', 'leftLowerLeg', 'rightLowerLeg', 'hips']) {
    const p = boneScreen(k);
    if (p && p.y > maxY) maxY = p.y;
  }
  if (maxY === -Infinity) return null;
  return Math.round(maxY + 24);      // 脚骨在脚踝，往下补 24px 才是鞋底
}

function peekShapeApply(r) {
  try {
    const bot = peekBottomLocal();
    const p = window.pet.shape({ cut: { x: r.x, y: r.y, w: r.w, h: r.h }, side: peek.side, slack: 0, bot });
    // slack=0：边线严格压在目标窗口边缘上，不留余量（留 8px 会有一小条露进对方窗口里）
    // bot：模型下沿在窗口里的位置 —— 只有它比目标窗口下沿更低时才需要第二条横线
    // 边线在窗口里的位置，必须用主进程裁剪时那同一份 bounds 算，
    // 否则模型对齐的是旧坐标、裁剪用的是新坐标，就是「裁剪位置不准」的来源
    if (p && typeof p.then === 'function') {
      p.then((res) => {
        // 主进程没真正设上区域（比如 rgn.exe 挂了）：撤销「已裁」标记，500ms 后重试，
        // 否则一次失败就永久认为自己裁好了
        if (!res || !res.ok || !res.rects) {
          peek.shapeOn = false;
          peek.shapeSize = '';
          peek.shapeDirty = true;
          peek.shapeReadyAt = performance.now() + 500;
          return;
        }
        if (!res.bounds || !peek.on || peek.screen !== false) return;
        peek.cutOk = true;
        peek.edgeLocal = peek.anchorX - res.bounds.x;
        // 记下「窗口相对目标窗口边缘」的固定位移：之后跟随只按这个位移整体平移，
        // 裁剪区（窗口内局部坐标）就不会再和真实边线错开
        peek.offX = res.bounds.x - peek.anchorX;
        if (res.cut) {
          peek.offY = res.bounds.y - res.cut.y;
          peek.relY = peek.offY;
        }
        peek.cmdX = res.bounds.x;
        if (res.bounds.y != null) peek.cmdY = res.bounds.y;
        // 交给主进程做逐拍跟随：省掉「矩形→渲染帧→IPC→setPosition」这一整段延迟
        if (window.pet.peekFollow) {
          try {
            window.pet.peekFollow({ hwnd: peek.hwnd, side: peek.side, offX: peek.offX, offY: peek.offY });
          } catch (_) {}
        }
        console.log('[peek] edgeLocal=' + Math.round(peek.edgeLocal) + ' offX=' + Math.round(peek.offX));
      }).catch(() => {
        peek.shapeOn = false;
        peek.shapeSize = '';
        peek.shapeDirty = true;
      });
    }
  } catch (_) {}
}

/* 藏身时的几何命中：露出来的头/手给一个圆形热区，不靠像素读回。
 * 被目标窗口盖住的那一侧返回 false —— 那里的点击本来就该交给下面那个窗口。 */
function peekHitAt(x, y) {
  if (!peek.on || peek.stage === 'in' || !peek.positioned) return false;
  const ppm = pxPerMeterNow() || 260;
  const rh = Math.max(46, 0.22 * ppm);
  const rw = Math.max(30, 0.13 * ppm);
  const near = (bone, r) => {
    const p = boneScreen(bone);
    if (!p) return false;
    const dx = x - p.x, dy = y - p.y;
    return dx * dx + dy * dy <= r * r;
  };
  if (!(near('head', rh) || near('leftHand', rw) || near('rightHand', rw) ||
        near('hips', Math.max(52, 0.3 * ppm)) || near('leftFoot', 0.16 * ppm) || near('rightFoot', 0.16 * ppm))) return false;
  if (!peek.screen && peek.hwnd != null) {
    const r = seat.rects.find((q) => q.id === peek.hwnd);
    if (r) {
      const sx = window.screenX + x, sy = window.screenY + y;
      if (sx >= r.x && sx <= r.x + r.w && sy >= r.y && sy <= r.y + r.h) return false;
    }
  }
  return true;
}

/* 定位：按阶段换锚点 ——
 *   in  ：按髋，整个人退到边外（这时什么都看不见，才叫「先躲进去」）
 *   grip：按头，头心落到边线内侧一点点，身子还在边外 —— 伸手抓边发生在这里
 *   peek：仍按头，头探得更进来一点
 *   out ：按头，头再往里挪一大截
 * 手不再参与定位：手是 IK 直接打到边线上的（见 peekArms），
 * 用「手位反推窗口」会把手差/臂长误差全部算到窗口上，越校正越飘。 */
function applyPeekPosition(ms) {
  const b = peekBounds();
  if (!b) return;
  const inward = peekInward();
  // y 不再重复取 bounds：藏身期间不换高度，取第一次定下的 cmdY，
  // 免得缓存 bounds 过期时每跟一拍就把窗口上下拽一下
  const ty = peek.cmdY != null ? peek.cmdY : b.y;
  const ppm = pxPerMeterNow() || 260;
  let anchorPx;
  if (peek.stage === 'in') {
    // 先把人整个停在边线外侧（髋在边外 34cm），
    // 之后由 peekWorldShift 在世界坐标里把人「推」进去 —— 裁剪在她开始往里挪之前就上好
    const hp = boneScreen('hips');
    if (!hp) return;
    anchorPx = hp.x - inward * 0.34 * ppm;
  } else {
    const hd = boneScreen('head');
    if (!hd) return;
    anchorPx = hd.x - inward * peekInsetM() * ppm;   // 头心落在边线内侧
  }
  const tx = Math.round(peek.anchorX - anchorPx);
  const _gx = peek.stage === 'in' ? (boneScreen('hips') || {}).x : (boneScreen('head') || {}).x;
  const _distM = peek.stage === 'in' ? 0.34 : peekInsetM();
  if (performance.now() - (peek.posDbgAt || 0) > 300) {
    peek.posDbgAt = performance.now();
    console.log('[peek] pos stage=' + peek.stage + ' screen=' + peek.screen + ' anchorX=' + Math.round(peek.anchorX) + ' b.x=' + Math.round(b.x) + ' gx=' + Math.round(_gx || 0) + ' boneAbs=' + Math.round(b.x + (_gx || 0)) + ' tx=' + tx + ' inward=' + inward + ' dist=' + _distM.toFixed(2) + ' wantAbs=' + Math.round(peek.anchorX - inward * _distM * ppm));
  }
  // 屏边对齐窗边：in 阶段不提前置 edgeLocal/cutOk，模型不在窗内横移出屏，
  // 退出只靠窗口摆位 + 显示器真裁切；放行标记推迟到 grip 定位时再置（见 updatePeek）。
  peek.cmdX = tx;
  peek.cmdY = Math.round(ty);
  try { window.pet.seatMove(tx, Math.round(ty), ms == null ? 320 : ms); } catch (_) {}
}

/* 逐帧伺服：只干一件事 —— 把「头」钉在边线内侧固定的内缩量上。
 * 探头过程中重心会变，头会自己往屏内/屏外飘，这里每 50ms 拉一次。 */
function peekServo(now) {
  if (peek.stage === 'in' || !peek.positioned) return;
  if (now < (peek.adjAt || 0)) return;
  peek.adjAt = now + 33;
  const b = peekBounds();
  const hd = boneScreen('head');
  if (!b || !hd) return;
  const inward = peekInward();
  const inset = peekInsetM() * (pxPerMeterNow() || 260);
  const want = Math.round(peek.anchorX - (hd.x - inward * inset));
  const cur = peek.cmdX != null ? peek.cmdX : Math.round(b.x);
  // 姿态引起的小偏差由伺服纠正，1px 死区
  if (Math.abs(want - cur) > 1) {
    peek.cmdX = want;
    peek.servoAt = now;
    // 我们自己动了 = 相对目标的裁剪位置变了，等这一轮稳下来要重量一次
    if (peek.shapeOn) peek.shapeDirty = true;
    try { window.pet.seatMove(want, Math.round(peek.cmdY != null ? peek.cmdY : b.y), 0); } catch (_) {}
  }
}

/* ---- 窗口边藏身：探头不再挪窗口，改成在窗口里横移模型 ----
 * 窗口只在 grip 定位时落位一次，之后只跟目标窗口一起平移；
 * 裁剪区相对窗口是死的，所以全程不需要重算，也就不会「越算越偏」。
 * 判据用窗口内坐标（edgeLocal 来自主进程裁剪时用的同一份 bounds），
 * 与窗口当前在哪完全无关，所以窗口怎么动都不会带偏。 */
function peekHeadInsetM() {
  // 'in' 阶段整只人缩到边线外侧：0.15m 已足够（头半宽 0.09m，离边线 0.15 就整个看不见了），
  // 再深只是白跑一趟，回程也更远
  if (peek.stage === 'in') return -0.15;
  return peekInsetM();                        // out / grip / peek 与手臂用的边线同一份
}

function dbgShiftGate(reason, now, extra) {
  if (now - (peek.gateAt || 0) < 200) return;
  peek.gateAt = now;
  console.log('[peek] shift-gate ' + reason + ' stage=' + peek.stage + ' positioned=' + peek.positioned + ' screen=' + peek.screen + (extra != null ? ' wait=' + extra + 'ms' : ''));
}

function peekWorldShift() {
  const dbgNow0 = performance.now();
  if (peek.edgeLocal == null) { dbgShiftGate('edgeLocal-null', dbgNow0); return; }
  if (!peek.lockAt || dbgNow0 < peek.lockAt) { dbgShiftGate('lockAt', dbgNow0, Math.round(peek.lockAt - dbgNow0)); return; }
  // 裁剪没落地之前，一步都不许往里挪 —— 否则会先有一瞬间「整只人压在窗口上」
  if (!peek.cutOk) { dbgShiftGate('cutOk', dbgNow0); return; }
  const hd = boneScreen('head');
  if (!hd) return;
  const ppm = pxPerMeterNow() || 260;
  const insetM = peekHeadInsetM();
  const want = peek.edgeLocal + peekInward() * insetM * ppm;
  const errM = (want - hd.x) / ppm;
  const cap = 0.005;   // 屏边/窗边统一限速：5mm/帧（≈0.3 m/s），以窗边为标准
  const step = Math.max(-cap, Math.min(cap, errM * 0.32));
  const dbgNow = performance.now();
  if (dbgNow - (peek.dbgAt || 0) > 120) { peek.dbgAt = dbgNow; console.log('[peek] shift stage=' + peek.stage + ' positioned=' + peek.positioned + ' inset=' + insetM.toFixed(3) + ' edgeLocal=' + peek.edgeLocal + ' want=' + Math.round(want) + ' hd=' + Math.round(hd.x) + ' errM=' + errM.toFixed(3) + ' step=' + step.toFixed(3) + ' cap=' + cap.toFixed(3) + ' shift=' + (peek.shift || 0).toFixed(3) + ' cutOk=' + peek.cutOk); }
  // 限速：一次最多走 5mm（≈0.3 m/s），否则 0.2 米的位移两帧就冲完了，看着像瞬移
  peek.shift = Math.max(-0.75, Math.min(0.75, (peek.shift || 0) + step));
}

/* 临时代码：逐帧采样模型骨骼的屏幕绝对坐标（窗 bounds + 骨局部坐标） */
const PEEK_TRACE_BONES = ['head', 'hips', 'leftHand', 'rightHand', 'leftFoot', 'rightFoot'];
function samplePeekTrace() {
  const b = peekBounds();
  if (!b) return;
  if (peekTrace.length && peekTrace[peekTrace.length - 1].stage !== peek.stage) dumpPeekTrace('stage->' + peek.stage);
  const rec = { t: Math.round(performance.now()), stage: peek.stage, shift: +(peek.shift || 0).toFixed(3), cmdX: peek.cmdX, bx: Math.round(b.x), by: Math.round(b.y), p: {} };
  for (const k of PEEK_TRACE_BONES) {
    const p = boneScreen(k);
    rec.p[k] = p ? [Math.round(b.x + p.x), Math.round(b.y + p.y)] : null;
  }
  peekTrace.push(rec);
  if (peekTrace.length > 1500) peekTrace.shift();
}
function dumpPeekTrace(reason) {
  if (!peekTrace.length) return;
  console.log('[peek] trace-dump n=' + peekTrace.length + ' reason=' + reason);
  for (const r of peekTrace) {
    const f = (v) => v ? v[0] + ',' + v[1] : '-';
    console.log('[peek] tr ' + r.t + ' ' + r.stage + ' shift=' + r.shift + ' cmdX=' + r.cmdX + ' b=' + r.bx + ',' + r.by +
      ' H=' + f(r.p.head) + ' P=' + f(r.p.hips) + ' LH=' + f(r.p.leftHand) + ' RH=' + f(r.p.rightHand) +
      ' LF=' + f(r.p.leftFoot) + ' RF=' + f(r.p.rightFoot));
  }
  peekTrace = [];
}

/* ---- 抓边的手：直接把两只手 IK 到边线上 ----
 * 目标点全部按「头骨的世界坐标 + 横向内缩量」推出来，不走屏幕投影：
 * 投影一旦碰上缩放/轨道角，像素→世界就会算到别处，手看着就「没伸出来」。
 * 边线 = 头心往外 insetM 的那条竖线（insetM 由头的内缩像素按 px/米 换算），
 * 于是两只手自然落在边线上、一上一下、都在身体前面 12cm。 */
function boneWorld(k) {
  const n = NORM.get(k);
  if (!n) return null;
  n.updateWorldMatrix(true, false);
  return n.getWorldPosition(new THREE.Vector3());
}

/* 探头方向（+1 = 头往 +X 露）：两种边缘是反的 ——
 *   屏幕边缘：窗口外面就是屏幕外，身体挪出去会被真裁掉，所以「身子在屏外、头往屏内探」
 *   窗口边缘：没有任何东西能挡住我们，身体压在窗口内侧、头往窗口外的空地探，才像「躲在窗口后面」
 */
function peekInward() {
  return (peek.screen === false ? peek.side : -peek.side);
}

/* 靠边抓手：窗边按靠边侧选；屏边交叉对标 —— 右屏边对标左窗边用左手，左屏边对标右窗边用右手 */
function peekNearHand() {
  if (peek.screen) return peek.side < 0 ? 'right' : 'left';
  return peek.side < 0 ? 'left' : 'right';
}

/* 头心离边线的距离（米）。不用「半身宽」换算：这个模型两肩骨离得很近，
 * 按肩宽算出来的内缩量只有 10 来像素，半张脸还在屏外。改成固定米数更好控。
 * 屏幕边缘要小得多：那边是真裁切，「藏没藏住」全靠这个数 ——
 * 0.15 米时两肩还整个在屏里（看着就是「站在边上用手撑」），
 * 压到 0.06 米才是「肩压在边线上、胸以下全在屏外」，只露一颗头和两只手。 */
function peekInsetM() {
  const depth = Number(settings.peekDepth) || 0;   // 正数=藏更靠外、露出更少
  const base = peek.stage === 'out' ? 0.26 : 0.15;  // 屏边/窗边统一内缩基准
  return Math.max(0.04, base - depth);
}

/* 像素/米：拿头到髋的屏幕距离比世界距离，跟相机视野无关 */
function pxPerMeterNow() {
  const hd = boneScreen('head'), hp = boneScreen('hips');
  const hw = boneWorld('head'), pw = boneWorld('hips');
  if (!hd || !hp || !hw || !pw) return 0;
  const dpx = Math.abs(hd.y - hp.y);
  const dm = Math.abs(hw.y - pw.y);
  return dm > 0.02 ? dpx / dm : 0;
}

/* 掌面摆正：手指朝下（沿边线），掌心的法线水平朝边外 —— 手掌平面与竖边线平行。
 * hintX：掌心朝向的世界横向方向（-1 左 / +1 右）。 */
function orientPalm(side, w, hintX) {
  const n = NORM.get(side + 'Hand');
  if (!n || w <= 0.02) return;
  n.updateWorldMatrix(true, true);
  const q = n.getWorldQuaternion(new THREE.Quaternion());
  const curY = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
  const curZ = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
  const down = new THREE.Vector3(0, -1, 0);
  const qa = new THREE.Quaternion().setFromUnitVectors(curY, down);
  const q1 = qa.clone().multiply(q);
  const nz = curZ.applyQuaternion(qa).normalize();
  const hint = new THREE.Vector3(hintX != null ? hintX : peek.side, 0, 0);   // 掌心朝边外
  const p1 = nz.addScaledVector(down, -nz.dot(down));
  const p2 = hint.addScaledVector(down, -hint.dot(down));
  let q2 = q1;
  if (p1.lengthSq() > 1e-6 && p2.lengthSq() > 1e-6) {
    p1.normalize(); p2.normalize();
    let ang = Math.acos(clamp(p1.dot(p2), -1, 1));
    if (new THREE.Vector3().crossVectors(p1, p2).dot(down) < 0) ang = -ang;
    q2 = new THREE.Quaternion().setFromAxisAngle(down, ang).multiply(q1);
  }
  q2.slerp(q, 1 - w);                                      // 按权重混回原朝向
  const pq = n.parent.getWorldQuaternion(new THREE.Quaternion());
  n.quaternion.copy(pq.clone().invert().multiply(q2)).normalize();
  n.updateWorldMatrix(false, true);
}

function peekArms(w) {
  if (!vrm || !NORM.get('leftHand') || w <= 0.02) return;
  const hw = boneWorld('head'), nw = boneWorld('neck'), cw = boneWorld('chest');
  if (!hw || !nw || !cw) return;
  const ppm = pxPerMeterNow();
  if (ppm < 20) return;
  const inward = peekInward();
  const insetM = peekInsetM();                        // 头心到边线的距离（米）
  const x = hw.x - inward * insetM;                   // 边线
  const upY = nw.y - 0.08;                            // 上手：下巴下方一点
  const fwd = camera.getWorldDirection(_pkC).normalize().multiplyScalar(-0.10);
  const tUp = new THREE.Vector3(x, upY, cw.z).add(fwd);
  const near = peekNearHand();                         // 靠边那只手抓边
  const far = near === 'left' ? 'right' : 'left';      // 靠里那只对侧手
  solveArm(near, tUp, w, vrm, NORM, true);
  orientPalm(near, w);
  // 靠里这只手同样补 IK：目标收在肩前下方略前伸，复用夹中线/肘选外侧解，
  // 避免身体 roll 后前臂、手掌压进躯干（不再只靠保底 swing/raise）。
  const farUp = NORM.get(far + 'UpperArm');
  const fs = farUp ? farUp.getWorldPosition(new THREE.Vector3()) : cw;
  const tFar = new THREE.Vector3(fs.x, fs.y - 0.06, fs.z).add(fwd);
  solveArm(far, tFar, w, vrm, NORM, false);
  // 诊断：手到底落没落在边线上（每 0.8s 一行）
  if (performance.now() - (peek.logAt || 0) > 800) {
    peek.logAt = performance.now();
    const l = boneScreen('leftHand'), r = boneScreen('rightHand');
    const edgePx = peek.anchorX - (peekBounds() || {}).x;
    // 头/髋相对边线的像素（正 = 在屏内）。屏幕边缘靠这两个数判断「藏没藏住」
    const hd = boneScreen('head'), hp2 = boneScreen('hips'), ch = boneScreen('chest');
    const rel = (p) => (p ? (p.x - edgePx).toFixed(0) : '-');
    console.log('[peek] arms w=' + w.toFixed(2) + ' edge=' + (edgePx || 0).toFixed(0) +
      ' gap=' + (ppm || 0).toFixed(0) + 'px/m L=' + (l ? l.x.toFixed(0) + ',' + l.y.toFixed(0) : '-') +
      ' R=' + (r ? r.x.toFixed(0) + ',' + r.y.toFixed(0) : '-') +
      ' H=' + rel(hd) + ' C=' + rel(ch) + ' P=' + rel(hp2));
  }
}

/* ---- 依靠抓边：只有靠边那只手 IK 到竖边线上 ----
 * 远侧手不抓边，自然垂在身侧（否则手臂横过躯干会从后背穿出）。
 * 推法同 peekArms；身体站在边内侧，手向边外伸到边线，insetM 为头心到边线水平距离（米）。 */
function seatEdgeArms(w) {
  if (!vrm || !NORM.get('leftHand') || w <= 0.02) return;
  const hw = boneWorld('head'), cw = boneWorld('chest');
  if (!hw || !cw) return;
  const outward = seat.mode === 'edgeL' ? -1 : 1;          // 伸手朝边外的世界横向
  const near = seat.mode === 'edgeL' ? 'right' : 'left';  // 靠边那只手扶边
  const insetM = 0.12;                                     // 头心 → 边线水平距离（米）
  const x = hw.x + outward * insetM;
  const upY = cw.y - 0.02;                                 // 抓手：肩胸高度，自然搭向边线
  const fwd = camera.getWorldDirection(_pkC).normalize().multiplyScalar(-0.10);
  const tUp = new THREE.Vector3(x, upY, cw.z).add(fwd);
  solveArm(near, tUp, w, vrm, NORM, true);
  // 手掌不强制摆正：IK 只定手的位置，手腕/掌面保留模型自然朝向
}

/* 藏身姿势：身体和屏幕平行（正面朝观众），整身歪向屏内一侧把头露出去。
 * 手不在这里摆 —— 由 peekArms 的 IK 直接打到边线上，一上一下、都在身体前面，
 * 因此不会出现「手高过头」或两只手前后错开。 */
function peekPose() {
  const inward = peekInward();
  const hw = peek.headW;          // 探头
  const ow = peek.outW || 0;      // 再探出去一点
  // 绕 Z：负值 = 往 +X 倒。倾角由髋部起手（46% 在髋），实测这样
  // 「头 39px 内、胸刚好压在边线上、髋 26px 在屏外」，才像躲起来的
  const total = (10 + 38 * hw + 8 * ow) * -inward;
  const roll = (k) => total * k;
  const g = peek.gripW;
  const near = peekNearHand();
  const far = near === 'left' ? 'right' : 'left';
  // 腿：髋倾斜会让一侧脚高、一侧脚低（±1cm），
  //   ① 腿根绕 Z 反向抵消髋倾斜 → 腿保持竖直、脚掌水平，不会随着歪身翘起来
  //   ② 靠近边线那条腿的大腿前压一点、膝盖微屈，重心落在这条腿上，像「站累了靠着墙」
  const hipsRoll = roll(0.18);
  const legTilt = -14 * hw;
  const legBend = 13 * hw;
  const legFoot = -(legTilt + legBend);      // 脚掌回平
  // 手臂的保底摆位：先让两条胳膊往前抬起来（万一 IK 没跑到，也是「手伸出来」而不是垂着），
  // IK 会把它们再精确打到边线上
  const raise = { left: 0, right: 0 };
  raise[near] = 30 * g;
  raise[far] = 12 * g;
  return {
    bones: [
      ['hips', 0, 0, hipsRoll],
      ['spine', 0, 0, roll(0.38)],
      ['chest', 0, 0, roll(0.28)],
      ['neck', 0, 0, roll(0.10)],
      ['head', 3 * hw, 0, roll(0.06)],
      ['leftUpperLeg', near === 'left' ? legTilt : 0, 0, -hipsRoll],
      ['rightUpperLeg', near === 'right' ? legTilt : 0, 0, -hipsRoll],
      ['leftLowerLeg', near === 'left' ? legBend : 0, 0, 0],
      ['rightLowerLeg', near === 'right' ? legBend : 0, 0, 0],
      ['leftFoot', near === 'left' ? legFoot : 0, 0, 0],
      ['rightFoot', near === 'right' ? legFoot : 0, 0, 0]
    ],
    armSwing: -45 * g,                       // 往前抬手（世界 X），保底
    armRaise: raise                          // 手臂最终位置交给 IK
  };
}

function peekStart(anchor) {
  if (Date.now() < peek.cooldownUntil) return false;
  if (seat.mode) seatStand('peek');   // 清掉残留坐姿/靠位，避免藏身后被 interrupt 判定打断
  peek.on = true;
  peekTrace = [];
  peek.stage = 'in';                        // 先缩进去
  peek.side = anchor.side;
  peek.anchorX = anchor.anchorX;
  peek.screen = anchor.screen;
  peek.hwnd = anchor.hwnd;
  /* 贴窗口边藏身：摘全局置顶并压到该窗口上一层；屏幕边藏身不走这条 */
  if (!anchor.screen && anchor.hwnd != null) { try { window.pet.pinAttach(anchor.hwnd); } catch (_) {} }
  peek.missAt = 0;
  peek.w = 0;
  peek.gripW = 0;
  peek.headW = 0;
  peek.outW = 0;
  peek.adj.left = 0;
  peek.adj.right = 0;
  peek.adjSign = 1;
  peek.lastE = 0;
  peek.badCount = 0;
  peek.cmdX = null;
  peek.cmdY = null;
  peek.positioned = false;
  peek.missAt = 0;
  peek.zAt = 0;
  peek.shapeStage = '';
  peek.shapeDirty = false;
  peek.shapeReadyAt = 0;
  peek.shapeSize = '';
  peek.servoAt = 0;
  peek.relY = null;
  peek.shift = 0;                           // 窗口内的横移量（米）
  peek.edgeLocal = null;                    // 边线在窗口里的 x（来自裁剪时那份 bounds）
  peek.offX = null;                         // 窗口相对目标边线的固定位移（裁剪那一刻定下）
  peek.offY = null;
  peek.cutOk = false;                       // 裁剪真的设上了才允许模型往里挪
  peek.shapeAt = 0;
  if (window.pet && window.pet.peekFollow) { try { window.pet.peekFollow({ off: true }); } catch (_) {} }
  peek.lockAt = 0;
  peek.shapeKey = '';
  peek.shapeOn = false;
  peek.checked = false;
  peek.half = bodyHalfPx();                 // 半身宽必须在正面站姿下量，侧身之后量不准
  peek.yaw = 0;                             // 身体与屏幕平行，不侧身
  peek.stageAt = performance.now() + 560;   // 缩出去这一段，屏边/窗口边统一时长
  peek.posAt = 0;
  peek.nearFrom = 0;
  stopWalk();
  if (brain.current) { brain.current = null; brain.fading.length = 0; }
  turnTo(0, 0.35);
  // 现在就记下「我比目标窗口顶边低多少」，上下跟随从第一帧就能用（不必等裁剪算完）
  if (!anchor.screen && anchor.hwnd != null) {
    const r0 = seat.rects.find((x) => x.id === anchor.hwnd);
    const b0 = peekBounds();
    if (r0 && b0) peek.relY = Math.round(b0.y - r0.y);
  }
  // 第一步：整体退到边线外。屏边没有裁剪兜底，瞬时落位(ms=0)；窗口边 420ms 缓动由裁剪即时藏住
  applyPeekPosition(420);
  // 窗口落稳立刻裁上；屏边是显示器真裁切、不需要回执，不在此覆盖 cutOk
  peek.shapeOn = false;
  if (!anchor.screen) peek.cutOk = false;
  peek.shapeDirty = true;
  peek.shapeReadyAt = performance.now() + 470;
  console.log('[peek] in side=' + anchor.side + ' screen=' + anchor.screen);
  return true;
}

/* 无条件撤掉裁剪：不依赖本地的 shapeOn 标记。
 * 只要主进程那边还留着 cut，窗口就一直被裁着人看不见，这个 reset 必须发。 */
function peekShapeClear() {
  peek.shapeOn = false;
  peek.shapeKey = '';
  peek.shapeSize = '';
  peek.shapeDirty = false;
  peek.cutOk = false;          // 裁剪已经没了，别再让跟随逻辑以为边上还压着
  if (!window.pet || typeof window.pet.shape !== 'function') return;
  if (window.pet.peekFollow) { try { window.pet.peekFollow({ off: true }); } catch (_) {} }
  // 复位失败 = 窗口一直裁在「露出来的那一条」上，人看得见却整片点不着（鼠标穿透）。
  // 主进程自己会补一次，这里兜底再来一次。
  try {
    const p = window.pet.shape();
    if (p && typeof p.then === 'function') {
      p.then((res) => {
        if (res && res.ok) return;
        setTimeout(() => {
          if (peek.on) return;
          try { window.pet.shape(); } catch (_) {}
          console.log('[peek] shape reset retry');
        }, 500);
      }).catch(() => {});
    }
  } catch (_) {}
}

function peekStop(reason) {
  if (!peek.on) return;
  console.log('[peek] stop (' + (reason || '') + ')');
  try { window.pet.pinDetach(); } catch (_) {}
  peek.zAt = 0;
  peek.on = false;
  peekShapeClear();               // 先关形状再出来，否则人会被裁在边外看不见
  peek.shift = 0;                 // 探头位移当场归零（窗口外的位移没有意义了）
  peek.w = 0;
  peek.gripW = 0;
  peek.headW = 0;
  peek.outW = 0;
  peek.adj.left = 0;
  peek.adj.right = 0;
  peek.cmdX = null;
  peek.positioned = false;
  peek.stage = 'in';
  peek.nearFrom = 0;
  peek.cooldownUntil = Date.now() + 1200;
  turnTo(0, 0.5);   // 出来就转回正面
  dumpPeekTrace(reason);
}

async function peekToggle(side) {
  if (peek.on) { peekStop('menu'); peekCooldownClear(); return 'stop'; }
  if (settings.peekEdges === false) return 'off';   // 藏身总开关关闭时，菜单/命令不再触发藏身
  await refreshSeatGeom();
  let a = side != null ? null : findPeekAnchor();
  // 不在边上就往最近的屏幕边靠拢：直接按比例算一个，别让用户先把人拖过去
  if (!a) {
    const b = peekBounds(), area = peekArea();
    if (!b || !area) return 'none';
    const s = side != null ? side : (() => {
      const mid = b.x + window.innerWidth / 2;
      return mid - area.x <= area.x + area.width - mid ? -1 : 1;
    })();
    a = s < 0 ? { side: -1, anchorX: area.x, screen: true, hwnd: null } : { side: 1, anchorX: area.x + area.width, screen: true, hwnd: null };
  }
  if (seat.mode) seatStand('peek');
  peekCooldownClear();
  peekStart(a);
  return 'hide';
}

function peekCooldownClear() { peek.cooldownUntil = 0; }

/* 诊断：头 / 双手 / 髋 相对边线的水平偏移（正数 = 在屏幕内侧）。
 * 藏身（grip/peek）时应该是 两只手都 ≈ 0、head 明显为正、hips 明显为负。 */
function peekProbe() {
  const b = peekBounds();
  if (!b || !peek.on) return null;
  const rel = (bone) => {
    const p = boneScreen(bone);
    return p ? Math.round(b.x + p.x - peek.anchorX) : null;
  };
  return {
    stage: peek.stage,
    head: rel('head'), leftHand: rel('leftHand'), rightHand: rel('rightHand'), hips: rel('hips'),
    handDx: (rel('rightHand') != null && rel('leftHand') != null) ? rel('rightHand') - rel('leftHand') : null,
    handGapY: (() => {
      const l = boneScreen('leftHand'), r = boneScreen('rightHand'), hd = boneScreen('head');
      if (!l || !r || !hd) return null;
      return { dy: Math.round(Math.max(l.y, r.y) - Math.min(l.y, r.y)), headAbove: Math.round(hd.y - Math.min(l.y, r.y)) };
    })(),
    adj: { left: +(peek.adj.left || 0).toFixed(1), right: +(peek.adj.right || 0).toFixed(1) }
  };
}

function updatePeek(dt, now) {
  const on = settings.peekEdges !== false;
  if (!peek.on && peek.shapeOn) peekShapeClear();   // 兜底：任何路径没走 peekStop 也要把形状撤掉
  if (!on) { if (peek.on) peekStop('off'); peek.w = 0; return; }

  const tgt = peek.on ? 1 : 0;
  peek.w += (tgt - peek.w) * Math.min(1, dt / 0.20);
  if (Math.abs(tgt - peek.w) < 0.005) peek.w = tgt;
  if (!on) return;

  if (peek.on) {
    // 坐上别的地方 / 打开【设置面板】：立刻出来。右键菜单、模型库、动画库打开不算，
    // 不能把藏身打断（dragging 不判 —— 右键菜单后 drag 状态可能还挂着）
    const settingsOpen = panel.classList.contains('show');
    if (seat.mode || settingsOpen) {
      console.log('[peek] interrupt reason seat=' + seat.mode + ' panel=' + settingsOpen + ' ctx=' + ctxmenu.classList.contains('show') + ' drag=' + dragging);
      peekStop('interrupt'); return;
    }
    syncPeekToTarget();
    samplePeekTrace();

    // 裁剪只在「姿态/窗口位置稳下来」之后量：阶段变了 / 我们自己被伺服挪过 / 目标改了尺寸。
    // 纯跟随（左右上下一起平移）不重算 —— 相对位置没变，重算只会越算越偏。
    // 'in' 阶段也要量：窗口按边线摆好（约 420ms 缓动）就先裁上，
    // 等 grip 才裁的话，她已经被窗口挪着「往里走」了一段才被挡住，看着就是裁剪晚了一拍。
    if (!peek.screen && peek.hwnd != null) {
      const r = seat.rects.find((x) => x.id === peek.hwnd);
      const sizeKey = r ? Math.round(r.w) + 'x' + Math.round(r.h) : '';
      if (!peek.shapeOn) {
        // 只在「还没排上」时排一次：否则每帧都往后推，永远等不到
        if (!peek.shapeDirty) {
          peek.shapeDirty = true;
          peek.shapeReadyAt = now + 40;      // 不等姿态缓动：裁剪要在「人还在边线外」时就上
        }
      } else if (sizeKey && sizeKey !== peek.shapeSize) {
        peek.shapeSize = sizeKey;           // 记「已经看到了哪个尺寸」，别每帧重排计时器
        peek.shapeDirty = true;
        peek.shapeReadyAt = now + 40;
      }
      // 伺服还在拉扯（每 33ms 可能挪 1~2px）时不要量，量了就是量在中间态
      const quiet = now - (peek.servoAt || 0) > 200;
      // 定位那一下还在缓动时不能量：量在中间态，边线坐标就永远是错的
      const settled = now >= (peek.lockAt || 0);
      if (peek.shapeDirty && quiet && settled && now >= (peek.shapeReadyAt || 0)) {
        peek.shapeDirty = false;
        peek.shapeSize = sizeKey;           // 记下这次量的是哪个尺寸，别下一帧又当成「尺寸变了」
        peekShape();
      }
    }

    // 兜底：裁剪标记挂上了、但区域一直没真正落地（IPC 丢了 / rgn 失败），
    // 那就过 900ms 强制重量一次 —— 否则这一整段藏身都会是「没有裁剪、人整只露在外面」
    if (peek.shapeOn && !peek.cutOk && peek.shapeAt && now - peek.shapeAt > 900) {
      peek.shapeAt = now;
      peek.shapeDirty = true;
      peek.shapeReadyAt = now + 60;
      console.log('[peek] shape retry');
    }

    // 三段姿态权重：先伸手（gripW）→ 再探头（headW）→ 探出身（outW）
    const gT = peek.stage === 'in' ? 0 : 1;
    const hT = peek.stage === 'peek' || peek.stage === 'out' ? 1 : 0;
    const oT = peek.stage === 'out' ? 1 : 0;
    peek.gripW += (gT - peek.gripW) * Math.min(1, dt / 0.26);
    peek.headW += (hT - peek.headW) * Math.min(1, dt / 0.30);
    peek.outW += (oT - peek.outW) * Math.min(1, dt / 0.35);

    // 屏幕边缘和窗口边缘用同一套：窗口摆好就再也不动，探头全靠模型自己横移
    peekWorldShift();

    // 窗口只摆一次：'in' 那一刻按边线摆好并裁上，之后她自己靠 peekWorldShift 挪，
    // 窗口一动都不动 —— 裁剪线是窗口内局部坐标，窗口不动，线就永远钉在目标窗口边缘上，
    // 既不会「往里挪的时候还没裁」，也不会有「挪完再重算差一截」。
    if (peek.stage === 'grip' && peek.posAt && now >= peek.posAt) {
      peek.posAt = 0;
      peek.positioned = true;
      if (!peek.screen) {
        peek.lockAt = now + 60;   // 裁剪已就位，手一伸出去就可以开始往里挪
      } else {
        // 屏边无裁剪回执：grip 定位时再自己算局部列并放行，与窗边同一时机
        const bb = peekBounds();
        if (bb) {
          peek.edgeLocal = Math.round(peek.anchorX - bb.x);
          peek.cutOk = true;
          peek.lockAt = now + 60;
        }
      }
    }

    if (now >= peek.stageAt) {
      if (peek.stage === 'in') {
        peek.stage = 'grip';
        peek.posAt = now + 260;               // 等手臂伸出来再定位
        peek.stageAt = now + 900;
        console.log('[peek] grip');
      } else if (peek.stage === 'grip') {
        peek.stage = 'peek';
        peek.stageAt = now + PEEK.hideMs[0] + Math.random() * (PEEK.hideMs[1] - PEEK.hideMs[0]);
        console.log('[peek] peek');
      } else if (peek.stage === 'peek') {
        peek.stage = 'out';
        peek.stageAt = now + PEEK.outMs;
        if (Math.random() < 0.35) say('……', 800);
        console.log('[peek] out');
      } else {
        peek.stage = 'peek';
        peek.stageAt = now + PEEK.hideMs[0] + Math.random() * (PEEK.hideMs[1] - PEEK.hideMs[0]);
        if (peek.screen) applyPeekPosition(320);   // 屏幕边缘：探出去还是要挪窗口
        console.log('[peek] peek');
      }
    }
    return;
  }

  // 没在藏：靠在边上站一会儿就自己藏起来
  if (dragging || seat.mode || panelOpen() || walk.on || animActive()) { peek.nearFrom = 0; return; }
  const a = findPeekAnchor();
  peek.debug = a;
  if (!a) { peek.nearFrom = 0; return; }
  if (!peek.nearFrom) peek.nearFrom = now;
  else if (now - peek.nearFrom >= PEEK.idleMs) { peek.nearFrom = 0; peekStart(a); }
}

/* 右键菜单 / 桥命令的兜底入口：附近找不到就直接说，找得到就坐 */
function seatTry(force) {
  if (!state.ready) return 'not-ready';
  if (seat.mode) { seatStand('menu'); return 'stand'; }
  if (peek.on) peekStop('sit');
  refreshSeatGeom();
  const c = findSeatCandidate(force ? 340 : undefined);
  if (!c) { say('这附近没有可以坐的地方', 1600); return 'none'; }
  seatSnap(c);
  return 'sit';
}

function updateSeat(dt, now) {
  const on = settings.windowSit !== false;
  if (!on && seat.mode) seatStand('off');

  const tgt = seat.mode ? 1 : 0;
  seat.w += (tgt - seat.w) * Math.min(1, dt / 0.22);
  if (Math.abs(tgt - seat.w) < 0.005) seat.w = tgt;
  if (!on) return;

  if (now >= seat.nextScanAt) {
    // 坐着的时候要跟着窗口走，扫描频率提到 ~14Hz；拖拽/被拉走 15Hz；平时 8Hz
    seat.nextScanAt = now + (seat.mode ? 200 : (dragging || handPull.active) ? 66 : 125);   // 坐着时矩形靠推送，这里只刷 bounds/area
    refreshSeatGeom();
  }
  // 一条矩形都拿不到，八成是枚举器没起来（脚本编码坏了会直接退出）
  if (!seat.rects.length && now - seat.warnAt > 5000) {
    seat.warnAt = now;
    console.warn('[seat] 没有窗口矩形，检查 pet.log 里的 [rects] 行');
  }

  if (seat.mode) {
    if (!seat.positioned && seat.w > 0.85) { seat.positioned = true; applySeatPosition(200); }
    // 跟随的主路径是主进程推送（onWinRects），这里只做兜底：推送断了也还能跟
    syncSeatToTarget();
    if (seat.mode === 'taskbar' && seat.area) {
      const barY = seat.area.y + seat.area.height;
      if (Math.abs(barY - seat.edge.y) > 0.5) { seat.edge.y = barY; applySeatPosition(80); }
    }
    if (settings.lieWhileSit && !seat.lying && !animActive() && (seat.mode === 'window' || seat.mode === 'taskbar') &&
        performance.now() - seat.sitAt > SEAT.lieAfterMs) {
      seat.lying = true;
      applySeatPosition(420);
      seatClipStart('lie');            // 躺下：换成躺姿片子
    }
    return;
  }

  // 贴在边上藏着的时候别再判定坐，否则会自己坐下把「藏身」打断
  if (peek.on) { seat.candidate = null; seat.holdFrom = 0; seat.autoFrom = 0; return; }

  // 播主动画期间不吸附新座位/边缘，避免坐姿片打断表演
  if (animActive()) { seat.candidate = null; seat.holdFrom = 0; seat.autoFrom = 0; return; }

  if (dragging && Date.now() >= seat.cooldownUntil) {
    seat.candidate = findSeatCandidate();
    if (!seat.candidate) {
      seat.holdFrom = 0;
      seat.autoFrom = 0;
    } else if (!seat.holdFrom) {
      seat.holdFrom = Date.now();
      console.log('[seat] candidate ' + seat.candidate.mode + ' d=' + seat.candidate.dist);
      const hintLine = (seat.candidate.mode === 'edgeL' || seat.candidate.mode === 'edgeR') ? '靠着这儿歇会儿' : '就坐这儿';
      if (now - (seat.hintAt || 0) > 1500) { seat.hintAt = now; say(hintLine, 700); }
    } else if (Date.now() - seat.holdFrom >= SEAT.dragSnapMs) {
      // 拖拽中在带内稳住就磁吸上去，不用松手 —— 原版那种「拖到位再撒手」命中率太低
      const c = seat.candidate;
      dropDrag();
      seatSnap(c);
    }
  } else if (!dragging && Date.now() >= seat.cooldownUntil && !panelOpen()) {
    // 不拖也认：髋停在边缘附近一小会儿就自己坐下（正在迈步时不打断）
    const c = findSeatCandidate();
    seat.candidate = c;
    seat.holdFrom = 0;
    if (seat.snooze && !c) seat.snooze = false;   // 离开边缘才解除「刚站起来」的屏蔽
    // 自动坐只认「别的窗口上边缘」：任务栏是默认站位，上去就自动坐会像卡住了
    const auto = c && c.mode === 'window' && !seat.snooze && !walk.on && walk.fade < 0.01;
    if (!seat.readyAt) seat.readyAt = now + 4000;  // 刚起来/刚加载先给 4s 缓冲
    if (auto && now > seat.readyAt) {
      if (!seat.autoFrom) seat.autoFrom = Date.now();
      else if (Date.now() - seat.autoFrom >= SEAT.autoHoldMs) { seat.autoFrom = 0; seatSnap(c); }
    } else {
      seat.autoFrom = 0;
    }
  } else {
    seat.candidate = null;
    seat.holdFrom = 0;
    seat.autoFrom = 0;
  }
}

function recordTrace(life) {
  if (!traceBuf || !life) return;
  const g = (k) => { const v = life.pose.get(k) || [0, 0, 0]; return [+v[0].toFixed(2), +v[1].toFixed(2), +v[2].toFixed(2)]; };
  traceBuf.push({
    t: Math.round(performance.now()),
    head: g('head'), neck: g('neck'), spine: g('spine'),
    w: brain.current ? +(brain.current.weight || 0).toFixed(2) : null,
    cur: brain.current ? brain.current.name : null,
    layers: brain.fading.map((a) => a.name + ':' + (+(a.weight || 0).toFixed(2)) + '@' + a.t.toFixed(2)),
    pw: brain.fading.length ? +(brain.fading[0].weight || 0).toFixed(2) : null,
    pn: brain.fading.length
  });
  if (traceBuf.length > 600) traceBuf.shift();
}

function composeLife(dt) {
  spineShift = 0;
  base.t += dt;
  brain.nextAt -= dt;

  // 容器每帧复用：这两个 Map 和里面的 [x,y,z] 只在「当帧」被 applyLife / recordTrace 读完，
  // 之前每帧新建 2 个 Map + 几十个数组，在 700MB+ 堆上就是持续的 GC 抖动。
  lifePose.clear();
  lifeMorphs.clear();
  lifePoseN = 0;
  const pose = lifePose;
  const add = (k, x = 0, y = 0, z = 0, w = 1) => {
    let c = pose.get(k);
    if (!c) {
      c = lifePosePool[lifePoseN] || (lifePosePool[lifePoseN] = [0, 0, 0]);
      lifePoseN++;
      c[0] = 0; c[1] = 0; c[2] = 0;
      pose.set(k, c);
    }
    c[0] += x * w; c[1] += y * w; c[2] += z * w;
  };
  const morphs = lifeMorphs;

  /* 1) 呼吸（最底层，永远在） */
  const br = Math.sin(base.t * 1.7);
  add('spine', br * 2.4);
  add('chest', br * 1.6);
  add('neck', -br * 0.9);
  add('head', -br * 0.6);
  add('leftShoulder', 0, 0, br * 1.4);
  add('rightShoulder', 0, 0, -br * 1.4);

  /* 2) 重心左右缓移 + 头轻微摆动（让人一直在"动"）
   * 只动脊柱以上：髋与腿完全不动，脚才钉得住 */
  const sw = Math.sin(base.t * 0.42);
  add('spine', 0, 0, sw * 2.4);
  add('chest', 0, 0, sw * 1.8);
  add('upperChest', 0, 0, sw * 1.2);
  add('head', sw * 1.0, sw * 1.8, sw * 1.2);
  spineShift = sw * 0.006;   // 上身整体横移，脚不动，读起来就是站着换重心

  /* 3) 手臂自然摆动（在 normalized 空间，基准是"自然下垂"） */
  const armPhase = Math.sin(base.t * 0.62);
  const armSwing = lifeArm.swing;
  armSwing.left = armPhase * 4.2;
  armSwing.right = -armPhase * 4.2;
  const armRaise = lifeArm.raise;   // 抬臂（坐窗口抓边用），绕世界 Z 轴
  armRaise.left = 0;
  armRaise.right = 0;
  add('leftLowerArm', -Math.abs(armPhase) * 2.5, 0, 0);
  add('rightLowerArm', -Math.abs(armPhase) * 2.5, 0, 0);

  /* 4) 待机 / 交互动作：新动作进来时，旧动作不硬切，而是按同一时长淡出，
   *    两段姿态叠加过渡 —— 硬切会先弹回静止姿再进新动作，看起来就是「切换不顺」 */
  const actFade = clamp(settings.transitionMs * 0.55 / 1000, 0.18, 0.6);
  const playAction = (a, isOut) => {
    const def = ACTIONS[a.name];
    if (!def) return;
    a.t += dt;
    let w;
    if (isOut) {
      // t 是动作自身的播放时刻（用来采样姿态），fadeT 是「淡出已走了多久」，两者必须分开：
      // 混用会让已经播了很久的动作一进队列就算成淡出大半，权重瞬间掉到接近 0（表现为瞬跳）
      a.fadeT = (a.fadeT || 0) + dt;
      w = clamp((a.w0 != null ? a.w0 : 1) * (1 - a.fadeT / actFade), 0, 1);
    } else {
      /* 起势 / 收势用两套时长，再取较小值：
       * 收势必须比起势慢 —— 动作末段 sin 包络本来就归零，若权重也一起快速归零，
       * 观感是「动作先僵住、再一跳落回静息」；给一段更长的缓收，才是「缓缓收回」。
       * 上限压到动作时长的一半，避免短动作的起势与收势窗口重叠、权重在中间掉坑。 */
      const fadeOut = clamp(Math.min(settings.transitionMs / 1000, def.dur * 0.5), 0.35, 1.2);
      const restT = def.dur - a.t;
      const wIn = a.t < actFade ? smooth(a.t / actFade) : 1;
      const wOut = restT < fadeOut ? smooth(Math.max(0, restT / fadeOut)) : 1;
      w = clamp(Math.min(wIn, wOut), 0, 1);
    }
    a.weight = w;
    const target = def.pose(clamp(a.t / def.dur, 0, 1)) || {};
    for (const [bone, r] of Object.entries(target)) add(bone, r[0], r[1], r[2], w);
    if (def.armSwing) {
      armSwing.left += def.armSwing.left * w;
      armSwing.right += def.armSwing.right * w;
    }
    /* 抬臂（外展）：以前只有 seat / peek 层用，动作库要用「躺开手 / 撑头」必须能自己抬，
       缺这段时 armRaise 恒为 0，上臂角度会被 ARM_BASE 覆盖掉，手永远贴在身侧 */
    if (def.armRaise) {
      armRaise.left += def.armRaise.left * w;
      armRaise.right += def.armRaise.right * w;
    }
    if (def.morphs) for (const [k, v] of Object.entries(def.morphs)) morphs.set(k, v * w);
  };

  for (let i = brain.fading.length - 1; i >= 0; i--) {
    const a = brain.fading[i];
    playAction(a, true);
    if ((a.fadeT || 0) >= actFade + 0.05) brain.fading.splice(i, 1);
  }
  if (brain.current) {
    playAction(brain.current, false);
    const curDef = ACTIONS[brain.current.name];
    if (curDef && brain.current.t >= curDef.dur) brain.current = null;
  }
  if (!brain.current && brain.nextAt <= 0 && settings.idleInterval > 0 && !seat.mode && !peek.on) {
    startAction(pickIdleAction());
    brain.nextAt = settings.idleInterval * (0.65 + Math.random() * 0.7);
  }

  /* 5) 视线跟随（头 ±45°/±30°）+ 脊柱跟随鼠标横向位置
   * 一律走一阶低通：光标轮询是 33ms 一跳，裸用会一抖一抖
   * 藏身时不跟光标：这时必须整张脸正对观众（探头是「从墙后看人」，不是去看鼠标） */
  if (settings.followMouse && !peek.on) {
    const la = lookAtPose();
    if (la) {
      const k = 1 - Math.exp(-dt / 0.18);
      // 限速：光标跳变或切换焦点时不要甩头
      const maxStep = 200 * dt;
      lookSm.yaw += clamp((la.yaw - lookSm.yaw) * k, -maxStep, maxStep);
      lookSm.pitch += clamp((la.pitch - lookSm.pitch) * k, -maxStep, maxStep);
      // 死区：已经对正时彻底归零，避免在 0 附近来回抖
      if (Math.abs(lookSm.yaw) < 0.35) lookSm.yaw = 0;
      if (Math.abs(lookSm.pitch) < 0.35) lookSm.pitch = 0;
      add('head', lookSm.pitch * 0.6, lookSm.yaw * 0.65, 0);
      add('neck', lookSm.pitch * 0.3, lookSm.yaw * 0.3, 0);
      const nx = clamp((la.nx + 1) / 2, 0, 1);
      lookSm.spine += (lerp(-15, 15, nx) * 0.8 - lookSm.spine) * k * 0.8;
      add('spine', 0, lookSm.spine, 0);
      add('chest', 0, lookSm.spine * 0.8, 0);
      add('upperChest', 0, lookSm.spine * 0.6, 0);
    }
  }

  /* 6) 拖拽惯性：上身反向滞后（髋与腿不动，布料/头发靠上身运动带） */
  if (Math.abs(sway.x) > 0.01 || Math.abs(sway.z) > 0.01) {
    add('spine', sway.x * 0.55, 0, sway.z * 0.55);
    add('chest', sway.x * 0.3, 0, sway.z * 0.3);
    add('upperChest', sway.x * 0.15, 0, sway.z * 0.15);
    armSwing.left -= sway.z * 0.5;
    armSwing.right -= sway.z * 0.5;
    spineShift += -sway.z * 0.0009;
  }

  /* 7) 桌面漫步：支撑相走线性锯齿，脚才不会「飘」
   * 正弦摆动时脚在支撑段是弧线、速度不均匀 → 和匀速平移的窗口必然错开；
   * 改成支撑相腿角线性倒转（脚相对身体匀速后移，正好抵消身体前移），
   * 摆动相用 smoothstep 抬起前送，落地瞬间再回到支撑相起点。 */
  if (walk.on || walk.fade > 0.002) {
    const A = LEG_SWING_DEG;
    const fade = walk.fade;                       // 起步渐入、停下渐出
    const frac = (u) => u - Math.floor(u);

    const DUTY = WALK_DUTY;   // 支撑相占比，与 stride 反算共用同一个值

    const legCurve = (u) => {                     // 返回大腿角（度）
      u = frac(u);
      if (u < DUTY) return A * (1 - 2 * u / DUTY);              // 支撑相：+A → -A 线性
      const v = (u - DUTY) / (1 - DUTY);
      const e = v * v * (3 - 2 * v);                            // 摆动相：smoothstep -A → +A
      return A * (-1 + 2 * e);
    };
    const swingWave = (u) => {                    // 抬腿量 0..1（只用于屈膝）
      u = frac(u);
      if (u < DUTY) return 0;
      return Math.sin(Math.PI * (u - DUTY) / (1 - DUTY));
    };

    const p = walk.phase / (Math.PI * 2);
    // 取反：腿的旋转轴正方向与窗口前进方向相反，不取反会「脚往后退、人往前走」
    const aL = -legCurve(p) * fade;
    const aR = -legCurve(p + 0.5) * fade;
    const swL = swingWave(p) * fade;
    const swR = swingWave(p + 0.5) * fade;

    add('leftUpperLeg', aL, 0, 0);
    add('rightUpperLeg', aR, 0, 0);
    add('leftLowerLeg', swL * 26, 0, 0);          // 只有摆动腿屈膝
    add('rightLowerLeg', swR * 26, 0, 0);
    // 踝角抵消大腿角，支撑相脚掌基本水平贴地；摆动相再补一点脚尖下压
    add('leftFoot', -aL * 0.85 + swL * 6, 0, 0);
    add('rightFoot', -aR * 0.85 + swR * 6, 0, 0);
    add('spine', Math.abs(aL) * 0.05, 0, 0);
    add('chest', 0, (aL - aR) * 0.15, 0);         // 上身反向轻扭
    armSwing.left += -aL * 0.5;
    armSwing.right += -aR * 0.5;
  }

  /* 8) 坐窗口 / 任务栏 / 边缘挂：独立权重的姿态层，压在最上面
   *    走路与待机在上面已被压住（brain 不排新动作、step 也停了），这里只需叠姿态 */
  if (seat.w > 0.001) {
    const sp = seatPose();
    for (const [bone, x, y, z] of sp.bones) add(bone, x, y, z, seat.w);
    armSwing.left += sp.armSwing * seat.w;
    armSwing.right += sp.armSwing * seat.w;
    armRaise.left += sp.armRaise.left * seat.w;
    armRaise.right += sp.armRaise.right * seat.w;
  }

  /* 9) 贴边藏身 / 抓边：和坐姿互斥（坐上去时 peek 会自己停） */
  if (peek.w > 0.001) {
    const pp = peekPose();
    for (const [bone, x, y, z] of pp.bones) add(bone, x, y, z, peek.w);
    armSwing.left += pp.armSwing * peek.w;
    armSwing.right += pp.armSwing * peek.w;
    armRaise.left += pp.armRaise.left * peek.w;
    armRaise.right += pp.armRaise.right * peek.w;
  }

  /* 10) 被拉走：手顶到横向极限后光标继续外推，人被拽着走（手部 IK 在之后覆盖，不打架）
   *    drag   —— 身体顺着力倒，腿被拖着踉跄走，步态相位由位移米数推
   *    resist —— 反向倾身、前腿屈后腿蹬，轻微挣扎
   *    max    —— 窗口也贴到屏幕边，挣扎幅度加大 */
  const pullW = handPull.w;
  if (pullW > 0.001) {
    const pdir = handPull.dir;
    const pStage = handPull.stage;
    const resisted = pStage === 'resist' || pStage === 'max';
    const strain = clamp((handPull.resistT || 0) / 0.5, 0, 1);
    const jitter = Math.sin(base.t * 9.3) * (pStage === 'max' ? 1.0 : 0.55) * strain;

    if (!resisted) {
      // 顺着力倒：Z 轴负值往 +X 倒，所以往右拉（dir=+1）取负
      const lean = -pdir * (6 + 7 * clamp(handPull.travel / 0.5, 0, 1));
      add('hips', 0, 0, lean * 0.18, pullW);
      add('spine', 3, 0, lean * 0.50, pullW);
      add('chest', 1.5, 0, lean * 0.34, pullW);
      add('upperChest', 0, 0, lean * 0.22, pullW);
      add('neck', -1, 0, -lean * 0.30, pullW);
      add('head', -2, 0, -lean * 0.20, pullW);

      // 被动拖行：步幅比走路小得多，摆动腿只是被带起来，不是主动迈
      const ph = handPull.travel / 0.5;
      const wave = (u) => Math.sin(u * Math.PI * 2);
      const aL = -wave(ph) * 11;
      const aR = -wave(ph + 0.5) * 11;
      const liftL = Math.max(0, wave(ph)) * 16;
      const liftR = Math.max(0, wave(ph + 0.5)) * 16;
      add('leftUpperLeg', aL, 0, 0, pullW);
      add('rightUpperLeg', aR, 0, 0, pullW);
      add('leftLowerLeg', liftL, 0, 0, pullW);
      add('rightLowerLeg', liftR, 0, 0, pullW);
      add('leftFoot', -aL * 0.8 - liftL * 0.25, 0, 0, pullW);
      add('rightFoot', -aR * 0.8 - liftR * 0.25, 0, 0, pullW);
    } else {
      // 反向抵抗：往后坐，前腿屈、后腿蹬直撑地
      const lean = pdir * (8 + 6 * strain);
      add('hips', 0, 0, lean * 0.10, pullW);
      add('spine', -2, 0, lean * 0.45, pullW);
      add('chest', -1.5, 0, lean * 0.32, pullW);
      add('upperChest', 0, 0, lean * 0.20, pullW);
      add('neck', 2, 0, -lean * 0.25, pullW);
      add('head', 3, 0, -lean * 0.18, pullW);

      const near = handPull.side === 'right' ? 'right' : 'left';
      const far = near === 'right' ? 'left' : 'right';
      add(near + 'UpperLeg', -15, 0, 0, pullW);   // 被拉那只手同侧的腿在前
      add(near + 'LowerLeg', 24, 0, 0, pullW);
      add(near + 'Foot', 12, 0, 0, pullW);
      add(far + 'UpperLeg', 16, 0, 0, pullW);     // 另一条腿往后蹬直
      add(far + 'LowerLeg', 6, 0, 0, pullW);
      add(far + 'Foot', -16, 0, 0, pullW);

      // 顶不住的那点抖：上身和撑地的后脚同时
      add('spine', 0, 0, jitter * 0.6, pullW);
      add('chest', 0, 0, jitter * 0.35, pullW);
      add(far + 'Foot', 0, 0, jitter * 0.8, pullW);

      // 空着的那只手往后甩，撑平衡
      armSwing[far] += -pdir * 14 * pullW;
      armRaise[far] += 16 * pullW;
    }
  }

  return lifeObj;
}

/* composeLife 的每帧复用容器（只活一帧，applyLife / recordTrace 同帧读完） */
const lifePose = new Map();
const lifeMorphs = new Map();
const lifePosePool = [];     // [x,y,z] 小数组池，按出现顺序复用
let lifePoseN = 0;
const lifeArm = { swing: { left: 0, right: 0 }, raise: { left: 0, right: 0 } };
const lifeObj = { pose: lifePose, morphs: lifeMorphs, armSwing: lifeArm.swing, armRaise: lifeArm.raise };

/* ============================ 视线 ============================ */
const pointerWorld = new THREE.Vector3(0, 1.4, 0);
const pointerNDC = new THREE.Vector2(0, 0);
const _camQ = new THREE.Quaternion();
const _lookRef = new THREE.Vector3();
let lookRefLocal = null;   // 头骨在「静止姿态」下的 scene 局部位置，作为视线参考点
let lastPointerAt = 0;

function lookAtPose() {
  if (!vrm) return null;
  const head = NORM.get('head') || resolveBone('head')?.node;
  if (!head) return null;
  // 参考点必须固定：若用头的实时世界位置，转头会移动参考点，目标角度跟着变，
  // 形成「看哪→头动→目标变」的正反馈 —— 表现就是正面时头偏、光标不动时头抖。
  if (!lookRefLocal) {
    lookRefLocal = vrm.scene.worldToLocal(head.getWorldPosition(new THREE.Vector3()));
  }
  // 用屏幕空间夹角：光标相对「头部像素位置」的偏移 ÷ 焦距。
  // 3D 平面求交会把光标落到模型腰部高度，导致正面也一直低头、且一动就撞满角度上限。
  const hp = vrm.scene.localToWorld(_lookRef.copy(lookRefLocal)).project(camera);
  const hx = (hp.x * 0.5 + 0.5) * window.innerWidth;
  const hy = (-hp.y * 0.5 + 0.5) * window.innerHeight;
  const focal = (window.innerHeight / 2) / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const dx = hoverPoint.x - hx;
  const dy = hoverPoint.y - hy;
  const yaw = clamp(THREE.MathUtils.radToDeg(Math.atan2(dx, focal)), -45, 45);
  // 低头量按几何算会到 10° 左右，观感偏"驼"；压到 75% 更自然
  const pitch = clamp(THREE.MathUtils.radToDeg(Math.atan2(dy, focal)), -30, 30) * 0.75;
  // 上半身扭转也按「相对头部」的横向偏移，模型走位后才不会一直拧着看
  const nx = clamp(dx / (window.innerWidth * 0.5), -1, 1);
  return { yaw, pitch, nx };
}

/* ============================ 收势（动作播完回静息） ============================
 * 三件事必须同时满足，少一个就会「不顺滑」：
 *   1) 起点必须是片子真正的末帧 —— 不能先 stop 再往回淡：three.js 解绑动作会
 *      restoreOriginalState()，把骨骼写回「绑定那一刻」的旧快照，不是末帧；
 *   2) 混合要写在 mixer.update() 之后、vrm.update() 之前 —— 写在之前会被片子盖回去，
 *      写在渲染之后这一帧就已经露出旧快照了；
 *   3) 不能在 mixer.update() 里同步 stop（finished 回调就在里面），那样这一帧会用旧快照渲染。
 * 所以：片子结束那一帧把整套 normalized 姿态拍下来当起点，之后每帧在 mixer 之后
 * 按 smoothstep slerp 到「当帧算出来的静息姿态」（呼吸/视线都是活的，不是死目标），
 * 混合走完才真正释放动作。 */
const ret = { w: 0, dur: 0, src: null, srcHips: null, act: null, clip: null,
  idle: new Map(), idleHips: new THREE.Vector3() };
let pendingAnimEnd = false;        // finished 只置位，统一在循环顶部处理
let pendingActionRelease = false;  // 收势走完才真正 stop 动作

function startReturn(dur) {
  if (!vrm || !NORM.size) return false;
  const src = new Map();
  for (const [k, n] of NORM) src.set(k, n.quaternion.clone());
  const hn = NORM.get('hips');
  ret.src = src;
  ret.srcHips = hn ? hn.position.clone() : null;
  ret.act = anim.action;
  ret.clip = anim.clip;
  ret.w = 0;
  ret.dur = Math.max(0.2, dur || 0.55);
  return true;
}

function clearReturn() {
  ret.src = null;
  ret.srcHips = null;
  ret.act = null;
  ret.clip = null;
  ret.w = 0;
  ret.dur = 0;
  pendingActionRelease = false;
}

/* applyLife 末尾调用：记下「本帧算出来的静息姿态」作为收势目标 */
function snapshotIdlePose() {
  if (ret.dur <= 0) return;
  for (const [k, n] of NORM) {
    let q = ret.idle.get(k);
    if (!q) { q = new THREE.Quaternion(); ret.idle.set(k, q); }
    q.copy(n.quaternion);
  }
  const hn = NORM.get('hips');
  if (hn) ret.idleHips.copy(hn.position);
}

/* mixer.update() 之后调用：把片子给的姿态平滑收回静息 */
function applyReturn(dt) {
  if (ret.dur <= 0 || !ret.src) return;
  ret.w = Math.min(1, ret.w + dt / ret.dur);
  const e = smooth(ret.w);
  for (const [k, src] of ret.src) {
    const n = NORM.get(k);
    const tq = ret.idle.get(k);
    if (!n || !tq) continue;
    n.quaternion.copy(src).slerp(tq, e);
  }
  const hn = NORM.get('hips');
  if (hn && ret.srcHips) hn.position.lerpVectors(ret.srcHips, ret.idleHips, e);
  if (ret.w >= 1) {
    ret.src = null; ret.srcHips = null; ret.dur = 0; ret.w = 0;
    pendingActionRelease = true;   // 循环顶部再释放，别在渲染前动骨骼
  }
}

/* ============================ 应用姿态 ============================ */
/* applyLife 每帧复用容器（原先每帧 new 一个 Set + 十来个四元数/向量） */
const touchedSet = new Set();
const _armPq = new THREE.Quaternion();
const _armPqInv = new THREE.Quaternion();
const _armDq = new THREE.Quaternion();
const _armQ = new THREE.Quaternion();
const _armLz = new THREE.Quaternion();
const _raiseQ = new THREE.Quaternion();
const _axisX = new THREE.Vector3(1, 0, 0);
const _axisZ = new THREE.Vector3(0, 0, 1);

function applyLife(life, blink) {
  const { pose, armSwing, morphs } = life;
  const touched = touchedSet;
  touched.clear();

  for (const [key, e] of pose) {
    const n = NORM.get(key);
    const rest = NORM_REST.get(key);
    if (!n || !rest) continue;
    n.quaternion.copy(rest).multiply(quatFromDeg(e[0], e[1], e[2]));
    touched.add(key);
  }

  // 手臂：基准（自然下垂）+ 绕世界 X 轴前后摆（局部轴可能是手臂自身方向，会变成"拧"，所以换算到世界轴）
  // 抬臂（armRaise）绕世界 Z 轴：左臂 +Z 抬向外侧，右臂取反，正数=抬高
  // 临时量全部走模块级容器：原先每条手臂每帧要 new 6 个对象的开销
  for (const side of ['left', 'right']) {
    const key = side + 'UpperArm';
    const n = NORM.get(key);
    const baseQ = ARM_BASE.get(side);
    if (!n || !baseQ) continue;
    const swing = armSwing[side] || 0;
    const parent = n.parent || vrm.scene;
    const pq = parent.getWorldQuaternion(_armPq);
    const pqInv = _armPqInv.copy(pq).invert();
    const dq = _armDq.setFromAxisAngle(_axisX, THREE.MathUtils.degToRad(swing));
    const localDelta = _armQ.copy(pqInv).multiply(dq).multiply(pq);
    let q = localDelta.multiply(baseQ);
    const raise = (life.armRaise && life.armRaise[side]) || 0;
    if (raise) {
      _raiseQ.setFromAxisAngle(_axisZ, THREE.MathUtils.degToRad(raise * (side === 'left' ? 1 : -1)));
      const lz = _armLz.copy(pqInv).multiply(_raiseQ).multiply(pq);
      q = lz.multiply(q);
    }
    n.quaternion.copy(q);
  }

  // 髋部位置永远回到静息：任何上下浮动都会把双脚带离地面
  const hips = NORM.get('hips');
  const hipsRest = NORM_POS.get('hips');
  if (hips && hipsRest) hips.position.copy(hipsRest);

  // 重心横移放在脊柱上：上身动、脚不动（spineShift 由 composeLife 算好）
  const spine = NORM.get('spine');
  const spineRest = NORM_POS.get('spine');
  if (spine && spineRest) spine.position.set(spineRest.x + (spineShift || 0), spineRest.y, spineRest.z);

  // 没被任何来源碰到的 normalized 骨骼回静息，避免上一帧残留
  for (const [key, n] of NORM) {
    if (touched.has(key) || key === 'leftUpperArm' || key === 'rightUpperArm') continue;
    const rest = NORM_REST.get(key);
    if (rest && !pose.has(key)) n.quaternion.copy(rest);
  }

  // 收势：先把「本帧算出来的静息姿态」存成目标（mixer 之后再拿它做混合）
  snapshotIdlePose();

  const em = vrm?.expressionManager;
  if (em) {
    // 触摸表情做包络：0.18s 淡入 / 0.26s 淡出，别一进热区就「啪」地满表情再突然消失
    let touchV = 0;
    if (touch.morph) {
      const nowMs = performance.now();
      const left = touch.morph.until - nowMs;
      if (left <= 0) touch.morph = null;
      else {
        const fadeIn = clamp((nowMs - (touch.morph.at || 0)) / 180, 0, 1);
        const fadeOut = clamp(left / 260, 0, 1);
        touchV = touch.morph.weight * Math.min(fadeIn, fadeOut);
      }
    }
    for (const name of ['happy', 'sad', 'relaxed', 'aa', 'blink', 'lookUp', 'lookDown', 'lookLeft', 'lookRight']) {
      let v = 0;
      if (morphs.has(name)) v = clamp(morphs.get(name), 0, 1);
      if (name === 'blink') v = Math.max(v, blink);
      if (touchV > 0 && touch.morph && name === touch.morph.name) v = Math.max(v, touchV);
      em.setValue(name, v);
    }
  }
}

/* 外部流式覆盖：写在 raw 骨骼上，必须在 vrm.update() 之后调用
 * form='quat' 时 slot.q 直接是四元数（restQ * q）；form='euler' 时是旧的欧拉角度
 *
 * 收尾（streamMix）：四元数不能往 identity 上插值 —— identity 是绑定姿势（T-pose），
 * 那样动作结束会被拽成 T-pose 再弹回静息，比硬切还难看。这里改成在 raw 骨骼上做叠加：
 * vrm.update() 已经把静息姿态写进 raw 骨骼，我们按权重把流式姿态 slerp 上去，
 * 权重从 1 降到 0 就是「流式姿态慢慢退场、静息姿态原样留下」，目标永远是活的静息。 */
function applyStreamOverrides() {
  const mix = streamFade.dur > 0 ? streamFade.w : 1;
  for (const [boneName, slot] of state.overrides) {
    const b = resolveBone(boneName);
    if (!b) continue;
    // 目标四元数 = restQ * delta
    if (slot.q) _qs1.set(slot.q[0], slot.q[1], slot.q[2], slot.q[3]);
    else _qs1.copy(quatFromDeg(slot.r[0], slot.r[1], slot.r[2]));
    _qs1.premultiply(b.restQ);
    if (mix >= 1) b.node.quaternion.copy(_qs1);
    else b.node.quaternion.slerp(_qs1, mix);
    if (slot.p[0] || slot.p[1] || slot.p[2]) {
      _v.set(slot.p[0], slot.p[1], slot.p[2]).add(b.restP);
      if (mix >= 1) b.node.position.copy(_v);
      else b.node.position.lerp(_v, mix);
    }
    if (slot.s[0] !== 1 || slot.s[1] !== 1 || slot.s[2] !== 1) {
      _v.set(b.restS.x * slot.s[0], b.restS.y * slot.s[1], b.restS.z * slot.s[2]);
      if (mix >= 1) b.node.scale.copy(_v);
      else b.node.scale.lerp(_v, mix);
    }
  }
}

/* ============================ 流式动作 ============================ */
/* 流式动作的收尾权重：1 = 完全用流式姿态，0 = 完全交还静息（见 applyStreamOverrides） */
const streamFade = { w: 1, dur: 0 };

function updateStreamFade(dt) {
  if (streamFade.dur <= 0) return;
  streamFade.w = Math.max(0, streamFade.w - dt / streamFade.dur);
  if (streamFade.w <= 0) {
    streamFade.w = 1;
    streamFade.dur = 0;
    clearStreamNow();
  }
}

function resetStreamFade() {
  streamFade.w = 1;
  streamFade.dur = 0;
}

function newStream(payload) {
  const sd = payload.stream_data || {};
  const fmt = String(sd.format || payload.format || 'euler');
  return {
    form: fmt === 'quat' ? 'quat' : 'euler',
    params: sd.params || payload.params || [],
    frames: (sd.values || payload.values || []).map((r) => r.slice()),
    interval: Math.max(8, sd.interval || 33),
    speed: clamp(Number(sd.speed ?? 1) || 1, 0.1, 4),   // 帧推进倍速（1 = 原速）
    repeat: !!(sd.repeat ?? false),
    fade: Math.max(0, sd.fade_ms ?? 150),
    startedAt: performance.now()
  };
}

/* updateStream 的每帧复用容器 */
const _os0 = new Map(), _os1 = new Map(), _ms0 = new Map(), _ms1 = new Map();
const slotPool = [];
let slotPoolN = 0;

function buildOverrides(st, values, out, morphOut) {
  if (!values) return;
  for (let i = 0; i < st.params.length; i++) {
    const ch = String(st.params[i]);
    const v = values[i];
    if (v == null) continue;
    if (ch.startsWith('morph:')) { morphOut.set(ch.slice(6), v); continue; }
    const parts = ch.split('.');
    if (parts.length < 3) continue;
    const bone = parts[0], kind = parts[1], axis = 'xyz'.indexOf(parts[2].toLowerCase());
    if (axis < 0) continue;
    let slot = out.get(bone);
    if (!slot) {
      slot = slotPool[slotPoolN] || (slotPool[slotPoolN] = { r: [0, 0, 0], p: [0, 0, 0], s: [1, 1, 1] });
      slotPoolN++;
      slot.r[0] = 0; slot.r[1] = 0; slot.r[2] = 0;
      slot.p[0] = 0; slot.p[1] = 0; slot.p[2] = 0;
      slot.s[0] = 1; slot.s[1] = 1; slot.s[2] = 1;
      out.set(bone, slot);
    }
    if (kind === 'rotation' || kind === 'world') slot.r[axis] = v;
    else if (kind === 'translation' || kind === 'position') slot.p[axis] = v;
    else if (kind === 'scale') slot.s[axis] = v;
  }
}

function updateStream(now) {
  state.overrides.clear();
  state.streamMorphs.clear();
  // 临时容器复用（每帧新建 4 个 Map + 每个骨骼 3 个数组，是流式播放时的主要垃圾来源）
  _os0.clear(); _os1.clear(); _ms0.clear(); _ms1.clear();
  slotPoolN = 0;
  const st = state.stream;
  if (!st || !Array.isArray(st.frames) || st.frames.length === 0) return;

  // speed 只缩放帧推进，不改 interval：倍速播放时帧间隔等效变短
  const raw = (now - st.startedAt) * (st.speed || 1) / st.interval;
  const n = st.frames.length;
  let i0 = Math.floor(raw);
  let frac = raw - i0;
  if (!Number.isFinite(i0)) i0 = 0;     // 时间/间隔算出 NaN 时别让帧索引整个塌掉
  frac = Number.isFinite(frac) ? frac : 0;
  const o0 = _os0, o1 = _os1, m0 = _ms0, m1 = _ms1;

  if (st.form === 'quat') {
    /* 四元数通道：直接 slerp，淡入是 slerp(静止, 目标, w)
     * 旧写法「欧拉分量 × w」等价于在欧拉空间里插值，遇到万向锁会整圈扫，这才是动作突变的来源 */
    let f0, f1;
    if (st.repeat) {
      i0 = ((i0 % n) + n) % n;
      f0 = st.frames[i0];
      f1 = st.frames[(i0 + 1) % n];
    } else {
      if (i0 >= n - 1) { i0 = n - 1; frac = 0; }
      f0 = st.frames[i0];
      f1 = st.frames[Math.min(i0 + 1, n - 1)];
    }
    const w = clamp((now - st.startedAt) / Math.max(1, st.fade), 0, 1);
    const names = st.params;
    if (!Array.isArray(names) || !f0) {
      // 只报一次，别每帧刷屏；同时保住渲染循环不被一个坏流打断
      if (!updateStream._warned) {
        updateStream._warned = true;
        console.warn('[stream] 四元数帧取不到，已跳过', {
          form: st.form, n, i0, raw: String(raw), repeat: st.repeat,
          interval: st.interval, startedAt: st.startedAt, now,
          paramsType: Array.isArray(names) ? names.length : typeof names,
          frame0: f0 ? f0.length : String(f0)
        });
      }
      return;
    }
    /* 每根骨的步长：默认 4（四元数 xyzw）；带位移的流（MPL 的 world move / path circle）
     * 是 7（xyzw + 平移 xyz 米）。按帧长除以骨骼数反推，老的 4 步长流完全不受影响 */
    const stride = names.length ? Math.max(4, Math.round(f0.length / names.length)) : 4;
    const hasPos = stride >= 7;
    const len = Math.min(names.length, Math.floor(f0.length / stride));
    for (let i = 0; i < len; i++) {
      const k = i * stride;
      _qs0.set(f0[k], f0[k + 1], f0[k + 2], f0[k + 3]);
      _qs1.set(f1[k], f1[k + 1], f1[k + 2], f1[k + 3]);
      if (_qs0.dot(_qs1) < 0) _qs1.set(-_qs1.x, -_qs1.y, -_qs1.z, -_qs1.w);
      _qsO.copy(_qs0).slerp(_qs1, clamp(frac, 0, 1));
      if (w < 1) { _qsF.copy(_qsO); _qsO.copy(Q_IDENT).slerp(_qsF, w); }
      let p = null;
      if (hasPos) {
        const t = clamp(frac, 0, 1);
        p = [
          lerp(f0[k + 4] || 0, f1[k + 4] || 0, t) * w,
          lerp(f0[k + 5] || 0, f1[k + 5] || 0, t) * w,
          lerp(f0[k + 6] || 0, f1[k + 6] || 0, t) * w
        ];
      }
      state.overrides.set(names[i], { q: [_qsO.x, _qsO.y, _qsO.z, _qsO.w], p: p || [0, 0, 0], s: [1, 1, 1] });
    }
    return;
  }

  if (st.repeat) {
    i0 = ((i0 % n) + n) % n;
    buildOverrides(st, st.frames[(i0 + 1) % n], o1, m1);
  } else {
    if (i0 >= n - 1) { i0 = n - 1; frac = 0; } else buildOverrides(st, st.frames[i0 + 1], o1, m1);
  }
  buildOverrides(st, st.frames[i0], o0, m0);

  const w = clamp((now - st.startedAt) / Math.max(1, st.fade), 0, 1);
  for (const [name, a] of o0) {
    const b = o1.get(name) || a;
    const slot = { r: [0, 0, 0], p: [0, 0, 0], s: [1, 1, 1] };
    for (let k = 0; k < 3; k++) {
      slot.r[k] = lerp(a.r[k], b.r[k], frac) * w;
      slot.p[k] = lerp(a.p[k], b.p[k], frac) * w;
      slot.s[k] = lerp(a.s[k], b.s[k], frac) * w + (1 - w);
    }
    state.overrides.set(name, slot);
  }
  for (const [k, v] of m0) state.streamMorphs.set(k, lerp(v, m1.get(k) ?? v, frac) * w);
}

/* ============================ 载入模型 ============================ */
async function loadModel() {
  lookRefLocal = null;
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));
  const gltf = await loader.loadAsync('/model/model.vrm');
  vrm = gltf.userData.vrm;
  if (!vrm) throw new Error('不是有效的 VRM 文件');

  const metaVersion = vrm.meta?.metaVersion || '0';
  if (metaVersion !== '1') vrm.scene.rotation.y = Math.PI;
  baseYaw = vrm.scene.rotation.y;
  yawSign = Math.abs(Math.atan2(Math.sin(baseYaw), Math.cos(baseYaw))) > 1 ? -1 : 1;
  facing.cur = facing.target = 0;

  BONES.clear();
  ALIAS.clear();
  vrm.scene.traverse((o) => {
    if (o.isBone) BONES.set(o.name, { name: o.name, node: o, restQ: o.quaternion.clone(), restP: o.position.clone(), restS: o.scale.clone() });
  });
  if (vrm.humanoid) {
    // toes 也要进别名表，否则动作里的脚趾轨道会被 resolveBone 丢掉
    for (const k of HUMAN_BONES.concat(['leftToes', 'rightToes'])) {
      const node = vrm.humanoid.getRawBoneNode?.(k) || vrm.humanoid.getNormalizedBoneNode?.(k);
      if (node) ALIAS.set(k, node.name);
    }
  }

  scene.add(vrm.scene);
  mixer = new THREE.AnimationMixer(vrm.scene);

  // 脚落到 y=0，再重新量一次包围盒（取景要用偏移后的坐标）
  const box0 = new THREE.Box3().setFromObject(vrm.scene);
  vrm.scene.position.y -= box0.min.y;
  _modelBase.copy(vrm.scene.position);   // 原点基准：此后 scene.position 的变化都算「位移」
  const box = new THREE.Box3().setFromObject(vrm.scene);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());

  camTarget.set(center.x, size.y * 0.56, center.z);
  camDist = (size.y * 0.62) / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  applyZoom(settings.scale);

  // 绑定姿态快照：给 MPL 语义轴标定用（bone.rest 只读命令）。
  // 必须在这里采：模型尚未被 applyLife 摆过，且脚已落到 y=0。
  RESTW.clear();
  vrm.scene.updateMatrixWorld(true);
  for (const [k, rawName] of ALIAS) {
    const b = BONES.get(rawName);
    if (!b) continue;
    const q = b.node.getWorldQuaternion(new THREE.Quaternion());
    const p = b.node.getWorldPosition(new THREE.Vector3());
    RESTW.set(k, { q: [q.x, q.y, q.z, q.w], p: [p.x, p.y, p.z] });
  }

  // 碰撞体自校准：作者手摆的碰撞体和真实肉芯经常差一倍，这里按蒙皮实测重标半径。
  // 只改内存里的 shape.radius，不动模型文件；settings.calibrateColliders=false 可关。
  if (settings.calibrateColliders !== false) {
    try {
      const res = calibrateColliders(vrm, { strength: settings.calibrateStrength ?? 1 });
      console.log(summarizeCalibration(res));
    } catch (e) {
      console.warn('[calib] 校准失败，保留原碰撞体', e);
    }
  }

  // 裙摆解算：挂载时筛出"根部在胯下、整体朝下"的链，之后每帧接管它们
  try {
    const sres = skirtPass.attach(vrm, settings.skirtOptions || {});
    skirtPass.setEnabled(settings.skirtPass !== false);
    console.log(`[skirt] ${sres.ok ? `接管 ${sres.chains} 条链 / ${sres.joints} 个关节 / ${sres.colliders} 个身体碰撞体` : '未找到裙链：' + sres.reason}`);
  } catch (e) {
    console.warn('[skirt] 挂载失败', e);
  }

  // normalized 骨骼表：生命周期由 vrm.update 内部驱动，我们只写姿态
  NORM.clear();
  NORM_REST.clear();
  ARM_BASE.clear();
  clearReturn();                // 换模型后旧的收势快照指向已废弃骨骼，必须清掉
  if (vrm.humanoid) {
    for (const k of HUMAN_BONES) {
      const node = vrm.humanoid.getNormalizedBoneNode?.(k);
      if (!node) continue;
      NORM.set(k, node);
      NORM_REST.set(k, node.quaternion.clone());
      if (k === 'hips' || k === 'spine') NORM_POS.set(k, node.position.clone());
    }
    ARM_BASE.set('left', computeArmBase('leftUpperArm', 'leftLowerArm', -1));
    ARM_BASE.set('right', computeArmBase('rightUpperArm', 'rightLowerArm', 1));
    for (const side of ['left', 'right']) {
      const n = NORM.get(side + 'UpperArm');
      const q = ARM_BASE.get(side);
      if (n && q) n.quaternion.copy(q);
    }
  }

  // raw 骨骼表：坐姿片覆盖 raw 之后，follow 直接在这些节点上叠加 IK
  RAW_NODES.clear();
  for (const k of NORM.keys()) {
    const b = resolveBone(k);
    if (b) RAW_NODES.set(k, b.node);
  }

  state.ready = true;
  state.modelName = (vrm.meta?.title || vrm.meta?.name || 'vrm');
  state.metaVersion = metaVersion;
  state.bones = BONES.size;
  state.arms = ARM_BASE.get('left') ? 'ok' : 'none';

  // 动作自匹配：此刻 raw 骨骼还是文件里的静息值，正好拿来做重定向基准
  buildSelfMatch();
  motionLayer.reset();
  handFollow.reset();
  handPull.reset();
  footFollow.reset();
  try { anim.cache.clear(); } catch (_) {}

  // 步长由一个腿摆循环实际能跨出的距离决定：stride = 4 × 腿长 × sin(摆幅)
  try {
    scene.updateMatrixWorld(true);
    const hip = NORM.get('hips');
    const foot = NORM.get('leftFoot');
    if (hip && foot) {
      const legLen = hip.getWorldPosition(new THREE.Vector3()).distanceTo(foot.getWorldPosition(new THREE.Vector3()));
      // 支撑相里脚相对身体后移 2·L·sinA，这段时间身体必须正好前进同样距离才不会打滑
      walk.stride = clamp(2 * legLen * Math.sin(THREE.MathUtils.degToRad(LEG_SWING_DEG)) / WALK_DUTY, 0.4, 1.6);
    }
    // 前臂骨长（两侧平均）：边缘挂贴边补偿按它的比例算，换模型自适应
    let armSum = 0, armN = 0;
    for (const side of ['left', 'right']) {
      const lo = NORM.get(side + 'LowerArm');
      const hd = NORM.get(side + 'Hand');
      if (lo && hd) { armSum += lo.getWorldPosition(new THREE.Vector3()).distanceTo(hd.getWorldPosition(new THREE.Vector3())); armN++; }
    }
    state.forearmLen = armN ? armSum / armN : 0;
  } catch (_) {}

  vrm.humanoid?.update?.();
  brain.nextAt = settings.idleInterval;
  return { model: state.modelName, bones: BONES.size, meta: metaVersion, arms: state.arms };
}

/* 相机取景：以模型中心为轨道中心的球面相机（对齐 model3d_control 的手感）
 * 缩放 = 改变轨道半径，绝不动模型 scale（动 scale 会把 springbone 拉飞） */
const camTarget = new THREE.Vector3(0, 0.9, 0);
let camDist = 3;
let zoomScale = 1;
/* yawDeg：水平环绕；pitchDeg：俯仰环绕。默认 0/0 = 正对模型 */
const orbit = { yawDeg: 0, pitchDeg: 0 };
const ORBIT_SENS = 0.4;   // 度/像素，和 model3d_control 一致

function applyCamera() {
  const s = clamp(Number(zoomScale) || 1, 0.35, 2.5);
  const d = Math.max(camDist / s, camDist * 0.55);
  const yaw = THREE.MathUtils.degToRad(orbit.yawDeg);
  const pitch = THREE.MathUtils.degToRad(orbit.pitchDeg);
  const cp = Math.cos(pitch);
  camera.position.set(
    camTarget.x + Math.sin(yaw) * cp * d,
    camTarget.y + Math.sin(pitch) * d,
    camTarget.z + Math.cos(yaw) * cp * d
  );
  camera.lookAt(camTarget);
  camera.updateProjectionMatrix();
}

function applyZoom(scale) {
  zoomScale = clamp(Number(scale) || 1, 0.35, 2.5);
  applyCamera();
}

/* 只复位轨道角（走动时用，保留用户的缩放） */
function resetOrbit() {
  orbit.yawDeg = 0;
  orbit.pitchDeg = 0;
  applyCamera();
}

/* 重置视角：轨道角与缩放都回到默认 */
function resetView() {
  orbit.yawDeg = 0;
  orbit.pitchDeg = 0;
  zoomScale = settings.scale || 1;
  wheelScale = zoomScale;
  applyCamera();
  setScaleLabel(zoomScale);
}

/* 计算「手臂自然下垂」的四元数：把 上臂→下臂 的方向转到世界向下，
 * 再换算回该骨骼父空间的局部旋转，跟模型自身的初始朝向无关。 */
function computeArmBase(upperKey, lowerKey, side) {
  const u = NORM.get(upperKey);
  const l = NORM.get(lowerKey);
  if (!u || !l) return null;
  u.updateWorldMatrix(true, true);
  const up = u.getWorldPosition(new THREE.Vector3());
  const lo = l.getWorldPosition(new THREE.Vector3());
  const cur = lo.sub(up).normalize();

  // 用当前（T/A 姿态）手臂朝向判断这侧在世界的哪一边，避免 VRM0/VRM1 镜像差异
  const sx = Math.sign(cur.x) || side;
  const target = new THREE.Vector3(0.34 * sx, -1, 0.12).normalize();
  const delta = new THREE.Quaternion().setFromUnitVectors(cur, target);

  const parentQ = u.parent.getWorldQuaternion(new THREE.Quaternion());
  const localDelta = parentQ.clone().invert().multiply(delta).multiply(parentQ);
  return u.quaternion.clone().premultiply(localDelta).normalize();
}

/* ============================ 渲染循环 ============================ */
let lastFrame = performance.now();
let acc = 0;

/* ---- vrm.update(dt) 拆两段 ----
 * three-vrm 的 vrm.update() 一次做完三件事：
 *   ① humanoid.update()     把 normalized 骨骼写进 raw（姿态成立）
 *   ② springBoneManager.update(dt)  用【当前】raw 骨骼给头发/裙子算碰撞
 *   ③ materials / nodeConstraint
 *
 * 问题：坐姿分支的手/脚 IK 写在 vrm.update() 之后，于是弹簧拿的是【上一帧】的腿算碰撞，
 * 腿一动裙子就慢一帧穿过去。同理流式覆盖、motionLayer 也都压在 update 之后。
 *
 * 现在拆开：姿态段照旧在前（IK 需要 raw 已写好），物理段挪到全部骨骼写完之后。
 * 开关 settings.springLate，关掉即完全还原旧行为。
 */
function updatePosePhase(dt) {
  if (!vrm.humanoid) { vrm.update(dt); return false; }
  vrm.humanoid.update();
  vrm.lookAt?.update?.(dt);
  vrm.expressionManager?.update?.();
  vrm.nodeConstraintManager?.update?.();
  return true;
}

function updatePhysicsPhase(dt) {
  vrm.springBoneManager?.update?.(dt);
  // 裙链在弹簧之后被接管：弹簧已经把头发/飘带算完，裙子由我们重算并覆盖旋转
  if (settings.skirtPass !== false) skirtPass.update(dt, true);
  vrm.materials?.forEach?.((m) => m.update?.(dt));
}

function loop(now) {
  requestAnimationFrame(loop);
  const dtRaw = clock.getDelta();

  // 帧率上限：用累加器，别把余量丢掉（丢余量会让动画时间比真实时间慢）
  // 容差 1ms：60Hz 屏上 V-Sync 每帧 dtRaw 在 16.6~16.7ms 之间抖，严格比较会把这一帧
  // 整帧丢掉、下一帧累积到 33ms —— 帧率在 60/30 之间打摆，观感就是「一动一卡」。
  const minDt = 1000 / Math.max(15, settings.fpsLimit);
  const FRAME_EPS = 1.0;
  acc += dtRaw * 1000;
  if (acc + FRAME_EPS < minDt) return;
  const dt = Math.min(acc / 1000, 0.05);
  acc = 0;

  if (state.ready) {
    // 动画结束 / 收势收尾都在帧首处理：不能放在 mixer.update() 里同步 stop
    if (pendingAnimEnd) { pendingAnimEnd = false; stopAnim(); }
    if (pendingActionRelease) { pendingActionRelease = false; releaseHeld(); }
    // 眨眼
    base.blinkTimer -= dt;
    if (base.blinkTimer <= 0) { base.blinkPhase = 0; base.blinkTimer = 2.6 + Math.random() * 3.6; }
    let blink = 0;
    if (base.blinkPhase >= 0) {
      base.blinkPhase += dt / 0.12;
      blink = Math.sin(Math.min(Math.PI, base.blinkPhase * Math.PI));
      if (base.blinkPhase >= 1) base.blinkPhase = -1;
    }

    updateStream(now);
    updateSway(dt);
    updateWalk(dt);
    updateFacing(dt);
    updateSeat(dt, now);
    updatePeek(dt, now);
    applyWalkOffset();                 // 走路/藏身共用的模型横移，每帧都要落到 vrm.scene 上
    if (state.life !== false) {
      const life = composeLife(dt);
      applyLife(life, blink);
      recordTrace(life);
    }
    mixer?.update(dt);
    // 收势层必须盖在 mixer 之后：片子给的姿态在这里被平滑收回静息
    if (state.life !== false) applyReturn(dt);
    /* 世界矩阵快照：applyWalkOffset 已经改过 vrm.scene.position，这里统一刷新一次，
     * 之后到本帧结束 scene.matrixWorld 不再变化。
     * 否则脚部跟随里 restW（可及盒基准，用 scene.matrixWorld）与 Hp/Ap（髋/踝世界位，
     * solveLeg 内部会再刷一次矩阵）取自不同时刻 —— 模型位移越大，两者差得越多，
     * 可及盒整体错位。居中不动时差为 0，所以以前一直没暴露。 */
    vrm.scene.updateMatrixWorld(true);
    refreshModelOfs();     // 本帧模型相对原点的世界位移（像素侧换算要用它抵消）
    const ofsNow = modelWorldOffset();
    const ofsPxNow = modelOffsetPx();
    // 坐姿（窗口/任务栏，含躺姿）与站立分两条轨：
    // 站立：follow 写 normalized，vrm.update 前施加（原路径）。
    // 坐姿：坐姿片在 applyStreamOverrides 里覆盖 raw，follow 必须后置到它之后、直接写 raw。
    const seated = seat.mode === 'window' || seat.mode === 'taskbar';
    if (!seated) {
      // 脚部跟随：腿 IK + 重心平衡，排在手部跟随之前 —— 平衡会动肩，先动肩再由手臂 IK 对准光标。
      // 走路/藏身/挂边/被拉走时腿的姿态由步态接管，这里停手，免得两套角度打架。
      footFollow.apply(dt, {
        enabled: settings.footFollow !== false,
        vrm,
        nodes: NORM,
        camera,
        pointer: hoverPoint,
        pointerWorld: hoverPoint.inside ? pointerWorld : null,
        blocked: dragging || orbiting || panelOpen()
          || walk.on || walk.fade > 0.02
          || seat.mode === 'edgeL' || seat.mode === 'edgeR'
          || peek.on || animActive() || handPull.active,
        seated: false,
        rawBones: false,
        originOffset: ofsNow,
        originOffsetPx: ofsPxNow
      });
      const hf = handFollow.apply(dt, {
        enabled: settings.handFollow !== false,
        vrm,
        nodes: NORM,
        camera,
        pointer: hoverPoint,
        pointerWorld: hoverPoint.inside ? pointerWorld : null,
        blocked: dragging || orbiting || panelOpen() || animActive(),
        // 拉拽期间必须锁死这只手：窗口在动，光标的位置一直在变，按普通释放圈会中途脱锁
        pullLock: handPull.active ? handPull.side : null,
        // 手臂保持水平：拉拽权重直接进 IK 目标（松开时光标回跟）
        levelW: handPull.armW,
        levelDir: handPull.dir,
        originOffset: ofsNow,
        originOffsetPx: ofsPxNow
      });
      // 被拉走：手顶到横向极限后光标继续外推 → 先在窗内被拽着走，顶到窗边再挪窗口
      const wasPulling = handPull.active;
      const ppmNow = pxPerMeter();
      handPull.update(dt, {
        enabled: settings.handFollow !== false && settings.pullByHand !== false
          && !seated && !peek.on && !seat.mode && !animActive() && !panelOpen() && !orbiting,
        info: hf,
        cursor: (hoverPoint.inside || handPull.active) ? hoverPoint : null,
        cursorGX: hoverPoint.gx,
        ppm: ppmNow,
        innerW: window.innerWidth,
        reservePx: Math.max(170, 0.55 * ppmNow),
        extentPx: modelExtentPx(),
        bodyPx: (boneScreen('hips') || {}).x,
        winRoomPx: pullWinRoom(),
        moveWindow: (dx) => { try { window.pet.pullMove(dx); } catch (_) {} }
      });
      if (handPull.active && !wasPulling) stopWalk();
      // 拉拽一旦成立就接手所有位移：把可能还挂着的窗口拖拽掐掉，免得两边同时推
      if (handPull.active && dragging) { dragging = false; lastScreen = null; }
    }
    // 藏身抓边：两只手直接 IK 到边线上（必须压在 handFollow 之后、vrm.update 之前）
    if (peek.on && peek.gripW > 0.02) peekArms(peek.gripW);
    // 依靠抓边：两手 IK 到竖边线（与藏身同一后置位置，压在 handFollow 之后）
    if ((seat.mode === 'edgeL' || seat.mode === 'edgeR') && seat.w > 0.02) seatEdgeArms(seat.w);
    const springLate = settings.springLate !== false;
    let physicsDone = false;
    if (!springLate) {
      vrm.update(dt);          // 旧行为：一次做完姿态 + 物理
      physicsDone = true;
    } else if (!updatePosePhase(dt)) {
      physicsDone = true;      // 异常模型：内部已回落成完整 update，别再算一次物理
    }
    updateStreamFade(dt);
    applyStreamOverrides();
    // 坐姿后置轨：片子落 raw 之后，follow 直接在 raw 骨骼上叠加手/脚 IK；
    // 骨盆倾倒、躯干配重已在 follow 内部按 seated 跳过。
    if (seated) {
      footFollow.apply(dt, {
        enabled: settings.footFollow !== false,
        vrm,
        nodes: RAW_NODES,
        camera,
        pointer: hoverPoint,
        pointerWorld: hoverPoint.inside ? pointerWorld : null,
        blocked: dragging || orbiting || panelOpen() || animActive(),
        seated: true,
        rawBones: true,
        originOffset: ofsNow,
        originOffsetPx: ofsPxNow
      });
      handFollow.apply(dt, {
        enabled: settings.handFollow !== false,
        vrm,
        nodes: RAW_NODES,
        camera,
        pointer: hoverPoint,
        pointerWorld: hoverPoint.inside ? pointerWorld : null,
        blocked: dragging || orbiting || panelOpen() || animActive(),
        seated: true,
        lying: seat.lying === true,
        originOffset: ofsNow,
        originOffsetPx: ofsPxNow
      });
      // 坐下/躺下不会有拉拽：这里显式关掉，让姿态权重退干净，别把站立时的拉拽姿势留在身上
      handPull.update(dt, { enabled: false });
    }
    // 补充层必须压在流式覆盖之后：那里会把 applyLife 写的视线整个盖掉
    motionLayer.apply(dt, {
      enabled: settings.motionLayer !== false,
      bones: state.overrides,
      resolve: resolveBone,
      look: settings.followMouse && !peek.on ? lookSm : null,
      lookScale: animActive() ? 0.35 : 1,
      t: now / 1000
    });
    // 物理段：所有骨骼（normalized / raw / 流式 / IK / 补充层）都写完之后再算头发裙子
    if (springLate && !physicsDone) updatePhysicsPhase(dt);
    updateRegions();
    updateBubblePosition();
  }

  // 命中探测：渲染前挂请求，渲染后读像素（此时帧缓冲还没被提交）
  // 浮层开着也要探测：浮层以外的透明区要靠像素判定继续穿透
  // 节流：readPixels 是同步 GPU 回读（会强制刷管线），每帧一次正是「鼠标压上去就卡」的元凶。
  // 常态 33Hz 足够；进入窗口 / 浮层状态变化 / 按下抬起这些切换点仍然立刻探一次。
  if (!hoverPoint.inside) probeWasInside = false;
  if (state.ready && !probeRequest && hoverPoint.inside) {
    const forceProbe = !probeWasInside || hoverPoint.dirty || probeWasDown !== pointerDown;
    if (forceProbe || now - probeLastAt >= PROBE_INTERVAL) {
      probeRequest = { x: hoverPoint.x, y: hoverPoint.y };
      probeWasInside = true;
      probeWasDown = pointerDown;
      probeLastAt = now;
    }
  }
  renderer.render(scene, camera);

  if (coverageRequest) {
    const req = coverageRequest;
    coverageRequest = null;
    try { req.resolve(sampleCoverage(req.step)); } catch (_) { req.resolve(null); }
  }

  if (probeRequest) {
    const { x, y, res } = probeRequest;
    probeRequest = null;
    let alpha = 0;
    try {
      const gl = renderer.getContext();
      const dpr = renderer.getPixelRatio();
      const px = clamp(Math.round(x * dpr), 0, Math.round(renderer.domElement.width) - 1);
      const py = clamp(Math.round((window.innerHeight - y) * dpr), 0, Math.round(renderer.domElement.height) - 1);
      gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, probeBuf);
      alpha = probeBuf[3];
    } catch (e) {
      alpha = 0;
    }
    // 滞回 + 连续两帧一致才改判定：边缘半透明像素不会让窗口在「可点/穿透」之间来回跳
    const thr = hovering ? 3 : 16;
    const raw = alpha > thr;
    if (raw !== hovering) {
      hitPending++;
      if (hitPending >= 2) { hovering = raw; hitPending = 0; }
    } else {
      hitPending = 0;
    }
    const hit = hovering;
    if (res) res({ alpha, hit });
    // 藏身时被别的窗口盖住：像素探测偶尔读不到（窗口被遮挡时合成暂停），
    // 露出来的头/手就点不着。这里用骨骼屏幕位置兜一层，几何判定不吃遮挡影响。
    const peekHit = peek.on ? peekHitAt(x, y) : false;
    const clickable = hit || peekHit;
    // 只在状态翻转时打一行（定位「穿透/可点」来回打摆用）：带 alpha 便于区分是像素变了还是分支走错了
    if (window.__probeDbg && (raw !== __dbgRaw || clickable !== __dbgCap)) {
      __dbgRaw = raw; __dbgCap = clickable;
      console.log('[probe] a=' + alpha + ' raw=' + raw + ' hit=' + hit + ' pend=' + hitPending
        + ' cap=' + clickable + ' x=' + Math.round(x) + ',' + Math.round(y)
        + ' hv=' + (hovering ? 1 : 0) + ' peek=' + (peekHit ? 1 : 0)
        + ' ph=' + hoverPoint.x + ',' + hoverPoint.y);
    }
    // 浮层按「点」判定，不按「开」判定：只有光标真的落在浮层元素上才接管鼠标，
    // 浮层以外的透明区必须继续穿透（整窗接管会挡住底下所有窗口的点击）
    const overlayHit = overlayHitAt(x, y);
    document.body.style.cursor = overlayHit ? 'default' : (clickable ? 'grab' : 'default');
    // pointerDown：按下期间不许松手，否则滑杆拖到边缘一出去就断
    const capture = clickable || overlayHit || pointerDown || handPull.active;
    // dirty = 浮层关掉 / 松手之后强制补发一次：这时两侧状态可能已经失步，
    // 只靠「状态发生变化」永远补不回来
    sendCapture(capture);
  } else if (!state.ready && hoverPoint.inside) {
    // 模型还没就绪（载入中）时没有像素可探，但浮层照样要能点
    // 必须显式判 !state.ready：探测被节流跳过的那些帧 probeRequest 也是 null，
    // 不慎走进这里就会发出「浮层没开 → 穿透」，和上一帧的 CLICKABLE 来回打摆。
    sendCapture(overlayHitAt(hoverPoint.x, hoverPoint.y) || pointerDown);
  }
}

/* 把穿透状态发给主进程；状态没变就不发（dirty 时强制补发一次） */
function sendCapture(capture) {
  ignoring = !capture;              // 调试输出用：窗口当前是否在忽略鼠标
  if (capture === lastCaptureSent && !hoverPoint.dirty) return;
  lastCaptureSent = capture;
  hoverPoint.dirty = false;
  window.pet.reportHit(capture);
}

/* ============================ 鼠标 ============================ */
let ignoring = true;
let hovering = false;
let dragging = false;
let dragMoved = 0;
let pointerDown = false;   // 鼠标按下期间恒接管：滑杆/拖拽不能因为光标出界被切穿透
let lastScreen = null;
let wheelScale = settings.scale;

/* 命中判定：不再依赖 raycast（蒙皮网格 + 透明材质下不可靠），
 * 改成渲染后读 1 像素的 alpha —— 只在模型真正有像素的地方接管鼠标。 */
let probeRequest = null;   // {x, y, res?}
let coverageRequest = null; // {step, resolve} 整帧 alpha 采样请求（面板避让模型用）
/* 临时诊断：命中判定的翻转日志（只在 raw/cap 变化时打一行），定位打完即删 */
window.__probeDbg = true;
let __dbgRaw = null, __dbgCap = null;
/* 像素探测节流：readPixels 是同步 GPU 回读，每帧一次会把渲染管线反复掐断 */
const PROBE_INTERVAL = 30;   // ms，约 33Hz
let probeLastAt = -1e9;
let probeWasInside = false;
let probeWasDown = false;
const probeBuf = new Uint8Array(4);   // 复用，别每帧 new
const hoverPoint = { x: -1, y: -1, inside: false, dirty: false };
let lastCaptureSent = null;
let hitPending = 0;
let hoverSeen = 0;

/* 主进程 30Hz 上报全局光标位置（不依赖 mousemove 转发） */
window.pet.onHoverPoint((p) => {
  hoverSeen++;
  hoverPoint.x = p.x;
  hoverPoint.y = p.y;
  hoverPoint.inside = !!p.inside;
  // 屏幕坐标（拉拽算位移用：窗口自己一动，局部坐标就整体跳，不能拿来当位移零点）
  hoverPoint.gx = typeof p.gx === 'number' ? p.gx : null;
  // 被拉走时光标可能被手「带」到窗口外一点：这时也要更新世界点，
  // 否则手掌的目标点会停在旧位置，残差算出来是错的
  if (p.inside || handPull.active) updatePointerWorld(p.x, p.y);
  // 只有这里知道「光标已经出了窗口」。离开时不主动放行，主进程会一直停在 CLICKABLE，
  // 之后再从透明角落进来就得等两帧才能纠正 —— 当场放掉。
  // 拖拽/旋转/按住鼠标/被拉走期间绝不能放行：一旦切成穿透，后续 mousemove/mouseup 就收不到。
  if (!p.inside && !dragging && !orbiting && !pointerDown && !handPull.active && lastCaptureSent !== false) {
    hovering = false;
    hitPending = 0;
    sendCapture(false);
  }
});

/* 浮层是否开着（设置面板 / 右键菜单 / 模型库 / 动画库） */
function overlayOpen() {
  return panelOpen()
    || ctxmenu.classList.contains('show')
    || modellib.classList.contains('show')
    || animlib.classList.contains('show');
}

/* 这个点是否真的落在浮层上（elementFromPoint 连带圆角、内边距一起算准）。
 * 浮层开着 ≠ 整窗接管：浮层以外的透明区必须继续穿透，否则底下所有窗口都点不着。 */
function overlayHitAt(x, y) {
  if (!overlayOpen()) return false;
  const el = document.elementFromPoint(x, y);
  return !!(el && el.closest && el.closest('#panel, #modellib, #animlib, #ctxmenu'));
}

/* 浮层状态变化后：下一帧按当前落点重算一次穿透状态（不再整窗接管） */
function markOverlayChanged() {
  hoverPoint.dirty = true;
  if (overlayHitAt(hoverPoint.x, hoverPoint.y)) sendCapture(true);
}

function probeAt(x, y) {
  return new Promise((res) => { probeRequest = { x, y, res }; });
}

function runProbe() {
  if (!probeRequest || !state.ready) return;
  const { x, y, res } = probeRequest;
  probeRequest = null;
  let alpha = 0;
  try {
    const gl = renderer.getContext();
    const dpr = renderer.getPixelRatio();
    const px = clamp(Math.round(x * dpr), 0, Math.round(renderer.domElement.width) - 1);
    const py = clamp(Math.round((window.innerHeight - y) * dpr), 0, Math.round(renderer.domElement.height) - 1);
    gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, probeBuf);
    alpha = probeBuf[3];
  } catch (e) {
    alpha = 0;
  }
  const hit = alpha > 8;
  if (res) res({ alpha, hit });
  return hit;
}

/* 光标 → 世界点：求交平面必须过「模型当前所在的深度」。
 * 平面固定钉在加载时的原点（camTarget）时，模型被 walk/pull/peek 挪走后，
 * 同一个屏幕像素拿到的世界点会整体偏离模型 —— 手的 IK 目标跟着偏，
 * 观感就是「手不在光标下、跑到模型侧面或背后」。
 * 平面随模型一起平移后，屏幕上任意一点都稳定落在「模型面前、与模型同深度」
 * 的那一面上，手就始终贴着屏幕平面跟光标走。
 * 像素↔米（pxPerMeter）仍以 camTarget 为基准，居中手感不变。 */
function updatePointerWorld(clientX, clientY) {
  pointerNDC.x = (clientX / window.innerWidth) * 2 - 1;
  pointerNDC.y = -(clientY / window.innerHeight) * 2 + 1;
  const v = new THREE.Vector3(pointerNDC.x, pointerNDC.y, 0.5).unproject(camera);
  const dir = v.sub(camera.position).normalize();
  const fwd = camera.getWorldDirection(new THREE.Vector3());
  const denom = dir.dot(fwd);
  const planeP = camTarget.clone();
  if (vrm) planeP.add(modelWorldOffset());
  const t = Math.abs(denom) > 1e-3 ? planeP.sub(camera.position).dot(fwd) / denom : 5;
  pointerWorld.copy(camera.position).add(dir.multiplyScalar(Math.max(0.2, t)));
  // 这里必须是世界坐标：拉手/踩脚/撸头的消费方都会自己 worldToLocal。
  // 以前按 walk.offset 再减一次是重复补偿（漫步时会偏半个身位），拉拽位移更是完全没算。
  lastPointerAt = performance.now();
}

window.addEventListener('mousemove', (e) => {
  if (orbiting && lastScreen) {
    const dx = e.screenX - lastScreen.x, dy = e.screenY - lastScreen.y;
    // 与 model3d_control 一致：绕模型中心轨道旋转，0.4°/px，右拖模型左转
    orbit.yawDeg -= dx * ORBIT_SENS;
    orbit.pitchDeg = clamp(orbit.pitchDeg + dy * ORBIT_SENS, -89, 89);
    applyCamera();
    lastScreen = { x: e.screenX, y: e.screenY };
    return;
  }
  if (dragging && lastScreen) {
    const dx = e.screenX - lastScreen.x, dy = e.screenY - lastScreen.y;
    dragMoved += Math.abs(dx) + Math.abs(dy);
    sway.vel.x = dx;
    sway.vel.y = dy;
    window.pet.dragWindow(dx, dy);
    lastScreen = { x: e.screenX, y: e.screenY };
    return;
  }
  updatePointerWorld(e.clientX, e.clientY);
  hoverPoint.x = e.clientX;
  hoverPoint.y = e.clientY;
  hoverPoint.inside = true;
});

window.addEventListener('mouseleave', () => {
  hoverPoint.inside = false;
});

window.addEventListener('mousedown', (e) => {
  pointerDown = true;   // 按下期间恒接管，滑杆/选择框拖到界外也不会突然穿透
  // 菜单 / 模型库 / 动画库 / 设置面板上的点击只交给它们自己，不进入拖拽
  if (e.target.closest('#ctxmenu, #modellib, #animlib, #panel')) return;
  if (ctxmenu.classList.contains('show')) { closeCtx(); return; }
  // 模型库/动画库点模型不关：库关不关由它自己的「关闭」决定，
  // 否则想边看库边捏模型（拖动/摸头）就做不到
  if (e.button === 1) {
    // 中键：自由旋转模型视角（不移动窗口）
    e.preventDefault();
    orbiting = true;
    lastScreen = { x: e.screenX, y: e.screenY };
    document.body.style.cursor = 'grabbing';
    return;
  }
  if (e.button !== 0) return;
  updatePointerWorld(e.clientX, e.clientY);
  if (!hovering && !panelOpen()) return;
  /* 正在被拉走：左键不接拖窗。
   * 拉拽是「光标顶到极限还在推」触发的，不需要按键；这时候再按下多半是想加速拽，
   * 若照旧进拖窗链路，窗口会被两套位移同时推，手感直接翻倍。 */
  if (handPull.active) { lastScreen = null; return; }
  // 被抓住就停下脚步
  stopWalk();
  if (seat.mode) seatStand('drag');   // 坐着的状态一拖就下来，别拖着坐姿跑
  if (peek.on) peekStop('drag');       // 左键拖拽可以打断藏身（右键已在上方 button 拦截）
  seat.holdFrom = 0;
  dragging = true;
  dragMoved = 0;
  lastScreen = { x: e.screenX, y: e.screenY };
});

window.addEventListener('mouseup', () => {
  pointerDown = false;
  if (orbiting) { orbiting = false; lastScreen = null; document.body.style.cursor = 'default'; return; }
  if (dragging && !peek.on && dragMoved < 4) {
    // 点一下没拖动 = 摸头
    startAction('pat');
  }
  // 拖到窗口上边缘附近松手就坐（对应原版 holdSeconds：停够 400ms 的话，
// 松手时人已经抖出探测带也照样认，手感是「粘」的）
  if (dragging && !peek.on && seat.candidate) {
    const held = seat.holdFrom && Date.now() - seat.holdFrom >= SEAT.holdMs;
    const cached = seat.candidate;
    refreshSeatGeom().then(() => {
      const c = findSeatCandidate() || (held ? cached : null);
      if (c) seatSnap(c);
    });
  }
  dragging = false;
  lastScreen = null;
  hoverPoint.dirty = true;
});

window.addEventListener('wheel', (e) => {
  // 菜单 / 模型库 / 设置面板上的滚轮留给它们自己滚动，绝不动模型
  if (e.target.closest('#ctxmenu, #modellib, #animlib, #panel')) return;
  // 有面板开着时，窗口里其它位置滚轮也不缩放，避免误操作把模型滚小
  if (panelOpen()) return;
  if (!hovering) return;
  wheelScale = clamp(wheelScale - e.deltaY * 0.001, 0.5, 2.0);
  applyZoom(wheelScale);
  setScaleLabel(wheelScale);
  e.preventDefault();
}, { passive: false });

window.addEventListener('contextmenu', (e) => {
  if (!hovering && !panelOpen()) return;
  e.preventDefault();
  if (ctxmenu.classList.contains('show') || e.target.closest('#ctxmenu, #modellib, #animlib, #panel')) { closeCtx(); return; }
  openCtx(e.clientX, e.clientY);
});

/* ============================ 右键菜单 ============================ */
let ctxAt = { x: 0, y: 0 };   // 右键落点，动画库面板要贴着它出现

/* ---- 可显示范围（页面坐标） ----
 * 窗口会被「走动 / 藏身跟随 / 坐窗口」挪到屏幕边上，那时有一大截露在屏幕外。
 * 只夹在窗口内（innerWidth/innerHeight）的话，菜单照样会跑到屏幕外面看不见，
 * 所以再夹一层「屏幕工作区 ∩ 窗口」。窗口几乎整块在屏幕外时退回纯窗口范围，
 * 不然上下界会反过来把菜单挤成 0 宽。 */
let uiEnv = null, uiEnvAt = 0, uiEnvPending = null;

function refreshUiEnv() {
  if (uiEnvPending) return uiEnvPending;
  const p = (window.pet && window.pet.uiBounds) ? window.pet.uiBounds() : Promise.resolve(null);
  uiEnvPending = Promise.resolve(p).catch(() => null).then((env) => {
    uiEnvPending = null;
    if (env && env.win && env.area) { uiEnv = env; uiEnvAt = performance.now(); }
    return uiEnv;
  });
  return uiEnvPending;
}

function visibleLimit() {
  const pad = 6;
  const win = { l: pad, t: pad, r: window.innerWidth - pad, b: window.innerHeight - pad };
  const e = uiEnv;
  if (!e || performance.now() - uiEnvAt > 2000) return win;
  // 屏幕工作区 → 窗口内页面坐标
  const l = Math.max(win.l, e.area.x - e.win.x + pad);
  const t = Math.max(win.t, e.area.y - e.win.y + pad);
  const r = Math.min(win.r, e.area.x + e.area.width - e.win.x - pad);
  const b = Math.min(win.b, e.area.y + e.area.height - e.win.y - pad);
  if (r - l < 48 || b - t < 48) return win;
  return { l, t, r, b };
}

/* ---- 「高一点 / 低一点」按当前模型状态显示 ----
 * 以前这两项写死在 HTML 里，站着也照常摆着；现在开菜单时按身体状态决定：
 *   坐着（窗口/任务栏）→ 坐高/坐低，靠边挂着 → 挂高/挂低，躺着 → 抬高/放低，
 *   站着 → 整项收起。调的是同一个 settings.seatLiftPx，任何吸附状态都即时重锚。 */
const LIFT_ITEMS = Array.from(ctxmenu.querySelectorAll('.mi[data-act="lift-up"], .mi[data-act="lift-down"]'));
const DEPTH_ITEMS = Array.from(ctxmenu.querySelectorAll('.mi[data-act="peek-deep"], .mi[data-act="peek-shallow"]'));

function bodyState() {
  if (!seat.mode) return 'stand';
  if (seat.mode === 'edgeL' || seat.mode === 'edgeR') return 'hang';
  if (seat.lying) return 'lie';
  return 'sit';
}

function syncLiftMenu() {
  const st = bodyState();
  const on = st !== 'stand';
  // 躺姿与坐姿高度独立：躺读写 lieLiftPx，坐/靠读写 seatLiftPx
  const px = Number(st === 'lie' ? settings.lieLiftPx : settings.seatLiftPx) || 0;
  const cur = px ? ' · 当前 ' + (px > 0 ? '+' : '−') + Math.abs(px) + 'px' : '';
  const word = st === 'hang' ? ['挂高一点', '挂低一点']
    : st === 'lie' ? ['抬高一点', '放低一点']
      : ['坐高一点', '坐低一点'];
  for (const el of LIFT_ITEMS) {
    const up = el.dataset.act === 'lift-up';
    el.style.display = on ? '' : 'none';
    el.textContent = word[up ? 0 : 1] + '（' + (up ? '+' : '−') + '6px）' + cur;
  }
}

/* 藏身深度：只在藏身中显示，调 settings.peekDepth（米，正数藏更深） */
function syncDepthMenu() {
  const on = peek.on;
  const d = Number(settings.peekDepth) || 0;
  const cur = d ? ' · 当前 ' + (d > 0 ? '+' : '−') + Math.round(Math.abs(d) * 100) + 'cm' : '';
  for (const el of DEPTH_ITEMS) {
    const deep = el.dataset.act === 'peek-deep';
    el.style.display = on ? '' : 'none';
    el.textContent = (deep ? '躲深一点' : '躲浅一点') + '（' + (deep ? '+' : '−') + '）' + cur;
  }
}

function openCtx(x, y) {
  ctxAt = { x, y };
  syncLiftMenu();            // 先按状态改好菜单项，再显示量尺寸
  syncDepthMenu();
  ctxmenu.classList.add('show');
  // 先显示再量尺寸，才能把菜单夹在窗口内
  const r = ctxmenu.getBoundingClientRect();
  const put = (lim) => {
    ctxmenu.style.left = Math.round(clamp(x, lim.l, Math.max(lim.l, lim.r - r.width))) + 'px';
    ctxmenu.style.top = Math.round(clamp(y, lim.t, Math.max(lim.t, lim.b - r.height))) + 'px';
  };
  put(visibleLimit());                       // 缓存值先摆一次，避免等 IPC 时闪在旧位置
  refreshUiEnv().then(() => put(visibleLimit()));   // 拿到真实窗口/屏幕矩形后再校正
  markOverlayChanged();                     // 菜单要能点：只接管菜单那一块，别的地方照旧穿透
}

function closeCtx() {
  ctxmenu.classList.remove('show');
  markOverlayChanged();   // 菜单没了：这块该穿透就穿透，该接管的（模型/面板）重新算
}

// 透明区已经是真穿透了：点到桌面别的窗口时本窗口收不到 mousedown，
// 靠失焦把右键菜单收掉，不然菜单会一直挂在那儿
window.addEventListener('blur', () => {
  // 失焦时鼠标多半已经在别的窗口上：按住的标记不清掉会一直卡着「恒接管」
  pointerDown = false;
  if (ctxmenu.classList.contains('show')) closeCtx();
});

ctxmenu.addEventListener('click', (e) => {
  const it = e.target.closest('.mi');
  if (!it) return;
  const act = it.dataset.act;
  closeCtx();
  if (act === 'lib') openModelLib();
  else if (act === 'anim') openAnimLib(ctxAt.x, ctxAt.y);
  else if (act === 'settings') togglePanel();
  else if (act === 'view') { resetView(); say('视角已重置', 1200); }
  else if (act === 'sit') seatTry(true);
  else if (act === 'peek') peekToggle();
  else if (act === 'peek-deep' || act === 'peek-shallow') {
    const d = act === 'peek-deep' ? 0.03 : -0.03;
    settings.peekDepth = clamp((Number(settings.peekDepth) || 0) + d, -0.15, 0.15);
    window.pet.saveSettings({ ...settings });
    const dd = settings.peekDepth;
    console.log('[peek] depth set -> ' + dd + ' on=' + peek.on + ' screen=' + peek.screen + ' stage=' + peek.stage);
    say((dd >= 0 ? '+' : '−') + Math.round(Math.abs(dd) * 100) + 'cm', 900);
  }
  else if (act === 'lift-up' || act === 'lift-down') {
    const d = act === 'lift-up' ? 6 : -6;
    const lie = bodyState() === 'lie';
    const key = lie ? 'lieLiftPx' : 'seatLiftPx';
    settings[key] = clamp((Number(settings[key]) || 0) + d, -60, 60);
    window.pet.saveSettings({ ...settings });
    if (seat.mode) applySeatPosition(0);
    say((settings[key] >= 0 ? '+' : '−') + Math.abs(settings[key]) + 'px', 900);
  }
  else if (act === 'quit') window.pet.quit();
});

/* ============================ 模型库 ============================ */
const libListEl = document.getElementById('lib-list');
const libDirEl = document.getElementById('lib-dir');
const libHintEl = document.getElementById('lib-hint');
let libLoadedOnce = false;

/* 顶部提示条：模型路径失效 / 托盘直接打开时给一句话交代 */
function setLibHint(text) {
  if (!libHintEl) return;
  libHintEl.textContent = text || '';
  libHintEl.hidden = !text;
}

async function openModelLib(hint, forceScan) {
  panel.classList.remove('show');   // 两个面板同一位置，别叠在一起
  animlib.classList.remove('show');
  modellib.classList.add('show');
  markOverlayChanged();             // 模型库要能点：只接管库那一块，别的地方照旧穿透
  setLibHint(hint || '');
  if (forceScan || !libLoadedOnce) {
    libLoadedOnce = true;
    await scanLib();
  }
}

function closeModelLib() {
  modellib.classList.remove('show');
  markOverlayChanged();   // 库没了：这块该穿透就穿透，该接管的重新算
}

function fmtSize(n) {
  if (!n) return '';
  if (n > 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

function renderLib(r) {
  libListEl.textContent = '';
  if (!r || !r.ok) {
    const d = document.createElement('div');
    d.className = 'lib-empty';
    d.textContent = (r && r.error) || '扫描失败';
    libListEl.appendChild(d);
    return;
  }
  libDirEl.textContent = r.dir || '';
  libDirEl.title = r.dir || '';
  const items = r.items || [];
  if (!items.length) {
    const d = document.createElement('div');
    d.className = 'lib-empty';
    d.textContent = '这个文件夹里没有 .vrm 模型';
    libListEl.appendChild(d);
    return;
  }
  for (const it of items) {
    const b = document.createElement('div');
    b.className = 'lib-item' + (it.current ? ' active' : '');
    const name = document.createElement('b');
    name.textContent = it.name;
    const meta = document.createElement('i');
    const rel = it.dir && r.dir && it.dir !== r.dir ? it.dir.slice(r.dir.length + 1) + ' / ' : '';
    meta.textContent = rel + fmtSize(it.size);
    b.appendChild(name);
    b.appendChild(meta);
    b.title = it.path;
    b.addEventListener('click', (e) => { e.stopPropagation(); switchModel(it); });
    libListEl.appendChild(b);
  }
}

async function scanLib(dir) {
  libListEl.textContent = '';
  const d = document.createElement('div');
  d.className = 'lib-empty';
  d.textContent = '扫描中…';
  libListEl.appendChild(d);
  const r = await window.pet.modelLibScan(dir);
  renderLib(r);
  return r;
}

async function switchModel(it) {
  const r = await window.pet.modelSet(it.path);
  if (!r || !r.ok) { say('切换失败：' + ((r && r.error) || '未知错误'), 2600); return; }
  say('正在切换到「' + it.name + '」…', 6000);
  // 让气泡现一帧再重载，视觉上有个交代
  setTimeout(() => window.pet.reload(), 280);
}

document.getElementById('lib-pick').addEventListener('click', async (e) => {
  e.stopPropagation();
  const r = await window.pet.modelLibPick();
  if (r && r.canceled) return;
  renderLib(r);
});

document.getElementById('lib-rescan').addEventListener('click', async (e) => {
  e.stopPropagation();
  await scanLib();
});

document.getElementById('lib-close').addEventListener('click', (e) => {
  e.stopPropagation();
  closeModelLib();
});

/* 托盘「模型库…」：桌宠窗口可能正藏在屏幕边上，主进程会先把它挪回可见区再通知这里 */
if (window.pet.onOpenModelLib) {
  window.pet.onOpenModelLib(() => {
    openModelLib('', true);
  });
}

document.getElementById('panel-close').addEventListener('click', (e) => {
  e.stopPropagation();
  panel.classList.remove('show');
  markOverlayChanged();   // 面板没了：这块该穿透就穿透
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'm' || e.key === 'M') togglePanel();
  if (e.key === 'Escape') { panel.classList.remove('show'); closeCtx(); closeModelLib(); closeAnimLib(); }
});

/* ============================ 说话气泡 ============================ */
const bubble = document.getElementById('bubble');
let bubbleUntil = 0;

function say(text, ms = 3200) {
  if (!text) return;
  bubble.textContent = text;
  bubble.classList.add('show');
  bubbleUntil = performance.now() + ms;
}

function updateBubblePosition() {
  if (performance.now() > bubbleUntil && bubble.classList.contains('show')) bubble.classList.remove('show');
  if (!bubble.classList.contains('show') || !vrm) return;
  const head = resolveBone('head');
  if (!head) return;
  const p = head.node.getWorldPosition(new THREE.Vector3());
  p.y += 0.28;
  p.project(camera);
  const x = (p.x * 0.5 + 0.5) * window.innerWidth;
  const y = (-p.y * 0.5 + 0.5) * window.innerHeight;
  bubble.style.left = clamp(x, 60, window.innerWidth - 60) + 'px';
  bubble.style.top = clamp(y, 40, window.innerHeight - 20) + 'px';
}

/* ============================ 设置面板 ============================ */
const ui = {
  scale: document.getElementById('s-scale'),
  idle: document.getElementById('s-idle'),
  fade: document.getElementById('s-fade'),
  fps: document.getElementById('s-fps'),
  top: document.getElementById('s-top'),
  follow: document.getElementById('s-follow'),
  hand: document.getElementById('s-handfollow'),
  pull: document.getElementById('s-pullbyhand'),
  foot: document.getElementById('s-footfollow'),
  walk: document.getElementById('s-walk'),
  sit: document.getElementById('s-sit'),
  hang: document.getElementById('s-hang'),
  lie: document.getElementById('s-lie'),
  peek: document.getElementById('s-peek'),
  model: document.getElementById('s-model'),
  userroot: document.getElementById('s-userroot')
};
const labels = {
  scale: document.getElementById('v-scale'),
  idle: document.getElementById('v-idle'),
  fade: document.getElementById('v-fade'),
  fps: document.getElementById('v-fps')
};

function setScaleLabel(v) { if (labels.scale) labels.scale.textContent = Number(v).toFixed(2); }

/* ---------------- 用户数据：位置显示 / 打开 / 迁移 ---------------- */
async function refreshUserData() {
  if (!ui.userroot || !window.pet.userdataInfo) return;
  try {
    const i = await window.pet.userdataInfo();
    ui.userroot.value = i.root || '';
    ui.userroot.title = (i.root || '') + (i.mplCount != null ? '  ·  mpl ' + i.mplCount + ' 个脚本' : '');
  } catch (_) {}
}

const btnUserOpen = document.getElementById('b-userdata-open');
if (btnUserOpen) {
  btnUserOpen.addEventListener('click', async () => {
    const r = await window.pet.userdataOpen();
    if (!r || !r.ok) say('打不开目录：' + ((r && r.error) || '未知错误'), 2200);
  });
}

const btnUserMigrate = document.getElementById('b-userdata-migrate');
if (btnUserMigrate) {
  btnUserMigrate.addEventListener('click', async () => {
    btnUserMigrate.disabled = true;
    try {
      const r = await window.pet.userdataMigrate();
      if (!r) return;
      if (r.canceled) return;
      if (!r.ok) { say('迁移失败：' + (r.error || '未知错误'), 3000); return; }
      say(`已迁移到 ${r.root}（脚本 ${r.mpl} 个）· 重启后生效`, 5200);
      if (ui.userroot) { ui.userroot.value = r.root; ui.userroot.title = r.root + '（重启后生效）'; }
    } finally {
      btnUserMigrate.disabled = false;
    }
  });
}

function togglePanel() {
  panel.classList.toggle('show');
  if (panel.classList.contains('show')) {
    // 面板只在它自己那块接管鼠标，面板以外的透明区照常穿透
    syncUi();
  }
  markOverlayChanged();   // 开/关都要重算：开则立刻接管面板，关则按当前命中放行
}

function syncUi() {
  ui.scale.value = wheelScale;
  ui.idle.value = settings.idleInterval;
  ui.fade.value = settings.transitionMs;
  ui.fps.value = settings.fpsLimit;
  ui.top.checked = settings.alwaysOnTop;
  ui.follow.checked = settings.followMouse;
  if (ui.hand) ui.hand.checked = settings.handFollow !== false;
  if (ui.pull) ui.pull.checked = settings.pullByHand !== false;
  syncPullRow();
  if (ui.foot) ui.foot.checked = settings.footFollow !== false;
  if (ui.walk) ui.walk.checked = settings.walk !== false;
  if (ui.sit) ui.sit.checked = settings.windowSit !== false;
  if (ui.hang) ui.hang.checked = settings.edgeHang !== false;
  if (ui.lie) ui.lie.checked = settings.lieWhileSit === true;
  syncLieRow();
  if (ui.peek) ui.peek.checked = settings.peekEdges !== false;
  ui.model.value = settings.model || '';
  refreshUserData();
  setScaleLabel(wheelScale);
  labels.idle.textContent = settings.idleInterval + 's';
  labels.fade.textContent = settings.transitionMs + 'ms';
  labels.fps.textContent = String(settings.fpsLimit);
}

ui.scale.addEventListener('input', () => {
  wheelScale = Number(ui.scale.value);
  applyZoom(wheelScale);
  setScaleLabel(wheelScale);
});
ui.idle.addEventListener('input', () => {
  settings.idleInterval = Number(ui.idle.value);
  labels.idle.textContent = settings.idleInterval + 's';
});
ui.fade.addEventListener('input', () => {
  settings.transitionMs = Number(ui.fade.value);
  labels.fade.textContent = settings.transitionMs + 'ms';
});
ui.fps.addEventListener('input', () => {
  settings.fpsLimit = Number(ui.fps.value);
  labels.fps.textContent = String(settings.fpsLimit);
});

/* 从属选项（缩进的子项）：上游没勾就整行置灰、不可点（缩进见 .row.sub） */
function syncSubRow(rowId, on) {
  const row = document.getElementById(rowId);
  if (row) row.classList.toggle('off', !on);
}
function syncPullRow() {
  const on = ui.hand ? ui.hand.checked : settings.handFollow !== false;
  syncSubRow('row-pullbyhand', on);
  if (ui.pull) ui.pull.tabIndex = on ? 0 : -1;
}
function syncLieRow() {
  const on = ui.sit ? ui.sit.checked : settings.windowSit !== false;
  syncSubRow('row-lie', on);
  if (ui.lie) ui.lie.tabIndex = on ? 0 : -1;
}
if (ui.hand) ui.hand.addEventListener('change', () => {
  syncPullRow();
  // 关掉上游就顺手把拉拽状态清干净，别留着那截窗内位移
  if (!ui.hand.checked) handPull.reset();
});
if (ui.sit) ui.sit.addEventListener('change', syncLieRow);

document.getElementById('b-apply').addEventListener('click', async () => {
  settings.scale = wheelScale;
  settings.alwaysOnTop = ui.top.checked;
  settings.followMouse = ui.follow.checked;
  settings.handFollow = ui.hand ? ui.hand.checked : settings.handFollow;
  if (ui.pull) settings.pullByHand = ui.pull.checked;
  settings.footFollow = ui.foot ? ui.foot.checked : settings.footFollow;
  settings.walk = ui.walk ? ui.walk.checked : settings.walk;
  if (ui.sit) settings.windowSit = ui.sit.checked;
  if (ui.hang) settings.edgeHang = ui.hang.checked;
  if (ui.lie) settings.lieWhileSit = ui.lie.checked;
  if (ui.peek) settings.peekEdges = ui.peek.checked;
  const modelChanged = ui.model.value && ui.model.value !== settings.model;
  settings.model = ui.model.value || settings.model;
  await window.pet.saveSettings({ ...settings, model: settings.model });
  if (modelChanged) window.pet.reload();
  else say('设置已保存', 1400);
});

document.getElementById('b-view').addEventListener('click', () => {
  resetView();
  say('视角已重置', 1200);
});

document.getElementById('b-reset').addEventListener('click', async () => {
  settings = { ...DEFAULT_SETTINGS, model: settings.model };
  wheelScale = settings.scale;
  applyZoom(wheelScale);
  syncUi();
  await window.pet.saveSettings(settings);
});

document.getElementById('b-quit').addEventListener('click', () => window.pet.quit());

/* ============================ 动画库 ============================ */
/* 帧数据来自主进程静态服务 /anims/（目录见 settings.animDir），
 * 播放直接复用流式覆盖 state.stream，不改动任何骨骼动画逻辑。 */
const animListEl = document.getElementById('anim-list');
const animCountEl = document.getElementById('v-anim');
const animBtnLoop = document.getElementById('b-anim-loop');
const animBtnStop = document.getElementById('b-anim-stop');
const animBtnReload = document.getElementById('b-anim-reload');

const ANIM_NICE = {
  bow: '鞠躬', bye: '再见', byebye: '挥手告别', call: '招手', dash: '冲刺',
  dance_long: '长舞蹈', dance_short: '舞蹈', guide: '引路', kick: '踢腿', punch: '出拳',
  raise_both_hands: '双手举起', raise_right_hand: '举手', respond: '应答', run: '跑步', slash: '挥砍',
  walk: '走路', walk_back: '后退', walk_left: '左走', walk_right: '右走',
  walk_turn_left: '左转身', walk_turn_right: '右转身',
  wave_both_hands: '双手挥', wave_left_hand: '左手挥', wave_right_hand: '右手挥',
  // VRMA
  angry: '生气', blush: '脸红', clapping: '鼓掌', goodbye: '再见', jump: '跳一下', lookaround: '张望',
  relax: '放松', sad: '难过', sleepy: '犯困', surprised: '惊讶', thinking: '思考',
  vrma_01: '全身展示', vrma_02: '打招呼', vrma_03: '剪刀手', different_pose: '换姿势',
  'three-vrm-test': '测试片'
};

const anim = {
  source: 'bvh',            // 'bvh' | 'vrma' | 'mpl'
  index: { bvh: null, vrma: null, mpl: null },
  dirs: { bvh: '', vrma: '', mpl: '' },
  err: { bvh: null, vrma: null, mpl: null },
  current: null, curSource: null, loop: false,
  speed: 1,                 // 播放倍速（动画库滑杆），只管动画库点播
  nextAtMs: null, nextFn: null, nextPad: 0,   // 已排的片内事件（切段/片尾），改倍速要重排
  cache: new Map(),         // BVH 帧数据
  clipCache: new Map(),     // VRMA AnimationClip
  action: null, clip: null, timer: null, token: 0, walkWas: true, finHandler: null
};

/* 是否正在播「主动画」（动画库点播 / 外部推流）。坐姿片、躺姿片走同一流式通道，
 * 由 seatClip.playing 标识，不算主动画。主动画期间骨骼由片子主导，跟随与吸附行为让位。 */
function animActive() {
  if (anim.current || anim.action) return true;
  if (state.stream && !seatClip.playing) return true;
  return false;
}

/* VRMA 用独立的 loader（插件只对 .vrma 起作用，混进模型那个 loader 也没问题，
 * 但分开更干净，模型重载时不会互相影响） */
const vrmaLoader = new GLTFLoader();
vrmaLoader.register((parser) => new VRMAnimationLoaderPlugin(parser));

function animLabel(name) {
  const k = String(name).replace(/_normal$/, '');
  return ANIM_NICE[k.toLowerCase()] || k.replace(/_/g, ' ');
}

function animItems() {
  return anim.index[anim.source] || [];
}

function renderAnimList() {
  if (!animListEl) return;
  animListEl.textContent = '';
  const items = animItems();
  const err = anim.err[anim.source];
  if (!items.length) {
    const d = document.createElement('div');
    d.className = 'anim-empty';
    d.textContent = err ? '读取失败：' + (err.message || err)
      : (anim.source === 'vrma' ? '还没有 .vrma 文件'
        : anim.source === 'mpl' ? '还没有 .mpl 脚本' : '动画库为空');
    animListEl.appendChild(d);
    if (animCountEl) animCountEl.textContent = '0 个';
    return;
  }
  for (const it of items) {
    const key = it.id || it.name;
    const on = anim.current === key && anim.curSource === anim.source;
    const b = document.createElement('div');
    b.className = 'anim-item' + (on ? ' active' : '');
    b.textContent = animLabel(key) + (it.loop ? ' ∞' : '');
    const bits = [key, ((it.duration_ms || 0) / 1000).toFixed(1) + 's'];
    if (it.loop) bits.push('尾段无限循环');
    if (it.repeat) bits.push('内含 repeat 段');
    if (it.bones) bits.push(it.bones + '骨');
    if (it.poses) bits.push(it.poses + '姿势');
    if (it.frames) bits.push(it.frames + '帧');
    if (it.expressions) bits.push('表情' + it.expressions);
    b.title = bits.join('  ·  ');
    b.addEventListener('click', (e) => { e.stopPropagation(); playAnim(key); });
    animListEl.appendChild(b);
  }
  if (animCountEl) animCountEl.textContent = items.length + ' 个';
}

async function loadAnimIndex(force) {
  const q = force ? '?t=' + Date.now() : '';
  const grab = async (url, key) => {
    try {
      const r = await fetch(url + q, { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      anim.index[key] = j.items || [];
      anim.dirs[key] = j.dir || '';
      anim.err[key] = null;
    } catch (e) {
      anim.index[key] = [];
      anim.err[key] = e;
    }
  };
  await Promise.all([grab('/anims/index.json', 'bvh'), grab('/vrma/index.json', 'vrma'), grab('/mpl/index.json', 'mpl')]);
  updateDirLabels();
  renderAnimList();
}

/* ---------------- 面板开合 / 目录选择 ---------------- */
const alibDirBvh = document.getElementById('alib-dir-bvh');
const alibDirVrma = document.getElementById('alib-dir-vrma');
const alibDirMpl = document.getElementById('alib-dir-mpl');

function updateDirLabels() {
  if (alibDirBvh) { alibDirBvh.textContent = anim.dirs.bvh || '未选择'; alibDirBvh.title = anim.dirs.bvh || ''; }
  if (alibDirVrma) { alibDirVrma.textContent = anim.dirs.vrma || '未选择'; alibDirVrma.title = anim.dirs.vrma || ''; }
  if (alibDirMpl) { alibDirMpl.textContent = anim.dirs.mpl || '未选择'; alibDirMpl.title = anim.dirs.mpl || ''; }
}

/* 整帧读一次 alpha，降采样成占据网格：用来判断面板会不会压住模型。
 * 单次 readPixels（约 1.5MB）比逐像素探测快两个数量级。 */
function sampleCoverage(step) {
  const gl = renderer.getContext();
  const W = renderer.domElement.width;
  const H = renderer.domElement.height;
  const buf = new Uint8Array(W * H * 4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  const dpr = renderer.getPixelRatio();
  const cellPx = Math.max(2, Math.round(step * dpr));
  const cols = Math.ceil(W / cellPx);
  const rows = Math.ceil(H / cellPx);
  const grid = new Uint8Array(cols * rows);
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const px = Math.min(W - 1, gx * cellPx + (cellPx >> 1));
      // readPixels 是上下颠倒的，换算成「屏幕 y 向下」
      const rowFromBottom = rows - 1 - gy;
      const py = Math.min(H - 1, rowFromBottom * cellPx + (cellPx >> 1));
      grid[gy * cols + gx] = buf[(py * W + px) * 4 + 3] > 8 ? 1 : 0;
    }
  }
  return { grid, cols, rows, cell: step };
}

function requestCoverage(step = 16) {
  return new Promise((resolve) => { coverageRequest = { step, resolve }; });
}

/* rect 内被模型占住的格子比例（0~1） */
function coverageRatio(cov, x, y, w, h) {
  if (!cov || !cov.cols) return 0;
  const c = cov.cell;
  const gx0 = clamp(Math.floor(x / c), 0, cov.cols - 1);
  const gx1 = clamp(Math.ceil((x + w) / c), 0, cov.cols - 1);
  const gy0 = clamp(Math.floor(y / c), 0, cov.rows - 1);
  const gy1 = clamp(Math.ceil((y + h) / c), 0, cov.rows - 1);
  let hit = 0, total = 0;
  for (let gy = gy0; gy <= gy1; gy++) {
    for (let gx = gx0; gx <= gx1; gx++) {
      total++;
      if (cov.grid[gy * cov.cols + gx]) hit++;
    }
  }
  return total ? hit / total : 0;
}

/* 贴着鼠标落点摆，压模型越少越优先，其次才是离鼠标近 */
function pickAnimPos(mx, my, w, h, cov) {
  const W = window.innerWidth;
  const H = window.innerHeight;
  const pad = 8, off = 12;
  const cands = [
    [mx + off, my + off],
    [mx - w - off, my + off],
    [mx + off, my - h - off],
    [mx - w - off, my - h - off],
    [mx + off, my - h / 2],
    [mx - w - off, my - h / 2],
    [W - w - pad, H - h - pad],
    [pad, H - h - pad],
    [W - w - pad, pad],
    [pad, pad]
  ];
  let best = null;
  for (const [cx, cy] of cands) {
    const x = clamp(cx, pad, Math.max(pad, W - w - pad));
    const y = clamp(cy, pad, Math.max(pad, H - h - pad));
    const cover = coverageRatio(cov, x, y, w, h);
    const dx = Math.max(0, x - mx, mx - (x + w));
    const dy = Math.max(0, y - my, my - (y + h));
    const dist = Math.hypot(dx, dy);
    const score = cover + (dist / (W + H)) * 0.35;
    if (!best || score < best.score - 1e-6) best = { x, y, score, cover, dist };
  }
  return best;
}

async function openAnimLib(mx, my) {
  panel.classList.remove('show');
  modellib.classList.remove('show');
  markOverlayChanged();             // 关掉的浮层要按当前落点重算（这里通常落回穿透）

  // 先隐形上屏量尺寸（隐藏只影响绘制，不影响布局）
  animlib.style.visibility = 'hidden';
  animlib.classList.add('show');
  const rect = animlib.getBoundingClientRect();
  const anchor = {
    x: Number.isFinite(mx) ? mx : window.innerWidth * 0.5,
    y: Number.isFinite(my) ? my : window.innerHeight * 0.5
  };
  // 模型没渲染时别把面板吊死：400ms 拿不到采样就按「无遮挡」处理
  const cov = await Promise.race([
    requestCoverage(16),
    new Promise((res) => setTimeout(() => res(null), 400))
  ]);
  const pos = pickAnimPos(anchor.x, anchor.y, rect.width, rect.height, cov);
  await refreshUiEnv();   // 窗口被走到屏幕边上时，动画库同样不能挂到屏幕外
  const lim = visibleLimit();
  if (animlib.dataset.moved === '1') {
    // 用户自己拖过位置了：尊重它，只保证还在窗口里（别再按模型位置重算）
    const keep = clampPanelPos(animlib, parseFloat(animlib.style.left) || 0, parseFloat(animlib.style.top) || 0);
    animlib.style.left = Math.round(keep.l) + 'px';
    animlib.style.top = Math.round(keep.t) + 'px';
  } else {
    animlib.style.left = Math.round(clamp(pos.x, lim.l, Math.max(lim.l, lim.r - rect.width))) + 'px';
    animlib.style.top = Math.round(clamp(pos.y, lim.t, Math.max(lim.t, lim.b - rect.height))) + 'px';
  }
  animlib.style.visibility = '';
  markOverlayChanged();   // 库已经摆好位置：光标若正落在它身上，立刻接管这一块

  updateDirLabels();
  await loadAnimIndex(true);
}

function closeAnimLib() {
  animlib.classList.remove('show');
  markOverlayChanged();   // 库没了：这块该穿透就穿透，该接管的重新算
}

async function fetchAnimData(name) {
  if (anim.cache.has(name)) return anim.cache.get(name);
  const r = await fetch('/anims/' + encodeURIComponent(name) + '.json', { cache: 'no-store' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  // 模型无关动作（srcquat）在这里现算成当前模型的帧数据，结果进缓存，只算一次
  await new Promise((res) => setTimeout(res, 0));   // 让载入提示先画出来，长动作重定向不闷帧
  const data = adaptAnim(j);
  if (!data || !Array.isArray(data.params) || !Array.isArray(data.values)) throw new Error('帧数据格式不对');
  anim.cache.set(name, data);
  return data;
}

/* 收尾：从末帧缓出到静止姿（旧方案，已改用 streamFade 权重退场 —— 见 applyStreamOverrides）
 * 这个函数把四元数往 identity 插值，而 identity 是绑定姿势（T-pose），
 * 现在只在没有别的退场手段时才会用到，正常播放路径已不再调用。
 * 用 (1-t)² 的减速曲线 + 360ms：线性归零在尾巴上会「突然停住」 */
function fadeOutStream(prev) {
  const last = prev.frames[prev.frames.length - 1];
  if (!last) return null;
  const n = 18, rows = [];
  const isQuat = prev.form === 'quat';
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const k = 1 - Math.pow(1 - t, 2);
    if (isQuat) {
      /* 四元数通道：slerp 到静止姿，等价于沿最短弧收回
       * 步长和播放端一致：4 = 纯四元数，7 = 四元数 + 平移（MPL 的 world move） */
      const stride = prev.params && prev.params.length
        ? Math.max(4, Math.round(last.length / prev.params.length)) : 4;
      const row = new Array(last.length);
      for (let j = 0; j + 3 < last.length; j += stride) {
        _qs0.set(last[j], last[j + 1], last[j + 2], last[j + 3]);
        _qsO.copy(Q_IDENT).slerp(_qs0, 1 - k);
        row[j] = +_qsO.x.toFixed(6); row[j + 1] = +_qsO.y.toFixed(6);
        row[j + 2] = +_qsO.z.toFixed(6); row[j + 3] = +_qsO.w.toFixed(6);
        for (let q = 4; q < stride; q++) row[j + q] = +(last[j + q] || 0) * (1 - k);
      }
      rows.push(row);
    } else {
      rows.push(last.map((v) => (typeof v === 'number' ? v * (1 - k) : v)));
    }
  }
  return newStream({
    stream_data: { format: prev.form, params: prev.params, values: rows, interval: 20, repeat: false, fade_ms: 0 }
  });
}

function clearStreamNow() {
  state.stream = null;
  state.overrides.clear();
  state.streamMorphs.clear();
}

/* ---------------- VRMA ---------------- */
async function loadVrmaClip(name) {
  if (anim.clipCache.has(name)) return anim.clipCache.get(name);
  if (!vrm) throw new Error('模型还没加载');
  const gltf = await vrmaLoader.loadAsync('/vrma/' + encodeURIComponent(name) + '.vrma');
  const va = (gltf.userData.vrmAnimations || [])[0];
  if (!va) throw new Error('文件里没有 VRM Animation');
  const clip = createVRMAnimationClip(va, vrm);
  // hips 位移只留竖直分量：横向位移会让桌宠在窗口里飘走（桌宠不走地面位移）
  const hips = vrm.humanoid.getNormalizedBoneNode('hips');
  if (hips) {
    for (const tr of clip.tracks) {
      if (tr.name === hips.name + '.position' && tr.values.length >= 3) {
        for (let i = 0; i < tr.values.length; i += 3) { tr.values[i] = 0; tr.values[i + 2] = 0; }
      }
    }
  }
  anim.clipCache.set(name, clip);
  return clip;
}

function detachFin() {
  if (anim.finHandler && mixer) { try { mixer.removeEventListener('finished', anim.finHandler); } catch (_) {} }
  anim.finHandler = null;
}

/* 真正放开动作（绑定归还骨骼）。只允许在帧首调用：解绑会 restoreOriginalState()
 * 把骨骼写回旧快照，紧接着 applyLife 就会用本帧姿态盖掉，看不到那一帧。 */
function releaseAction() {
  const act = anim.action;
  const clip = anim.clip;
  anim.action = null;
  anim.clip = null;
  detachFin();
  if (!act) return;
  try { act.stop(); } catch (_) {}
  if (mixer && clip) { try { mixer.uncacheClip(clip); } catch (_) {} }
}

/* 释放「收势期间被保住」的那个动作 */
function releaseHeld() {
  const act = ret.act;
  const clip = ret.clip;
  ret.act = null;
  ret.clip = null;
  if (!act) return;
  if (anim.action === act) { anim.action = null; anim.clip = null; detachFin(); }
  try { act.stop(); } catch (_) {}
  if (mixer && clip) { try { mixer.uncacheClip(clip); } catch (_) {} }
}

/* 切换动画用：立刻放手，新动画马上盖上来（不做收势） */
function stopAction() {
  clearReturn();
  releaseAction();
}

/* ---------------- 倍速 ---------------- */
const ANIM_SPEED_MIN = 0.25, ANIM_SPEED_MAX = 2.5;

/* 当前这一遍已经走过的「片内时间」毫秒：不受倍速影响，用来重排定时器。
 * 流式（BVH/MPL）取时间轴，VRMA 取 action.time。 */
function animMediaElapsed() {
  const st = state.stream;
  if (st && anim.current) {
    const passed = performance.now() - st.startedAt;
    return Math.max(0, passed) * (st.speed || 1);
  }
  const act = anim.action;
  if (act && anim.clip) return Math.max(0, act.time * 1000);
  return 0;
}

/* 片内时间走到 atMs 时执行 fn（切段 / 片尾）。
 * 倍速变了就按「剩余片内时间 ÷ 新倍速」重排，动画不会被卡在末帧干等。 */
function armAnimEvent(tok, atMs, fn, pad = 0) {
  clearTimeout(anim.timer);
  anim.nextAtMs = atMs;
  anim.nextFn = fn;
  anim.nextPad = pad;
  const remain = Math.max(0, atMs - animMediaElapsed());
  anim.timer = setTimeout(() => {
    if (tok !== anim.token) return;
    anim.nextAtMs = null;
    anim.nextFn = null;
    fn();
  }, remain / (anim.speed || 1) + pad);
}

/* 改倍速：当下的片内进度不跳（先按旧倍速结算已走过的时间），在播的定时器跟着重排 */
function setAnimSpeed(v) {
  const sp = clamp(Number(v) || 1, ANIM_SPEED_MIN, ANIM_SPEED_MAX);
  const old = anim.speed || 1;
  anim.speed = sp;

  const st = state.stream;
  if (st && anim.current && !seatClip.playing) {
    const now = performance.now();
    const passed = Math.max(0, now - st.startedAt);
    // 片内进度 = passed * old；换成新倍速后要走过 passed*old/sp 才算同一处
    st.startedAt = now - passed * (old / sp);
    st.speed = sp;
  }
  if (anim.action) anim.action.timeScale = sp;   // VRMA：mixer 自己按 timeScale 推进

  if (anim.nextAtMs != null && anim.nextFn) armAnimEvent(anim.token, anim.nextAtMs, anim.nextFn, anim.nextPad);
  return sp;
}

/* ---------------- 播放 ---------------- */
function beginAnimCommon() {
  anim.token++;
  clearTimeout(anim.timer);
  anim.nextAtMs = null;
  anim.nextFn = null;
  detachFin();
  clearReturn();                // 新动画从干净姿态起步，别和上一段收势打架
  // 播放期间关掉自主走动，否则会一边跳舞一边横移
  anim.walkWas = walk.enabled !== false;
  if (walk.on) stopWalk();
  walk.enabled = false;
  // 开播前先离开坐姿/躺姿/藏身：主动画和坐姿片共用流式通道，叠在一起会互相盖帧
  if (seat.mode) seatStand('anim');
  if (peek.on) peekStop('anim');
}

async function playAnim(name) {
  if (anim.current === name && anim.curSource === anim.source) return stopAnim();
  if (anim.source === 'mpl') return playMpl(name);
  return anim.source === 'vrma' ? playVrma(name) : playBvh(name);
}

/* MPL：脚本在渲染端跑不了，先让主进程编译成 euler 帧（/mpl/compile），
 * 拿到后走和 BVH 完全相同的流式通道，收势/循环/停止都不用另写。 */
async function playMpl(name) {
  let data;
  try {
    const r = await fetch('/mpl/compile?name=' + encodeURIComponent(name), { cache: 'no-store' });
    const j = await r.json().catch(() => null);
    if (!j) throw new Error('HTTP ' + r.status);
    if (!j.ok) throw new Error(j.error || '编译失败');
    data = j;
  } catch (e) {
    say('MPL 编译失败：' + (e.message || e), 2600);
    return { ok: false, error: String((e && e.message) || e) };
  }
  beginAnimCommon();
  stopAction();
  anim.current = name;
  anim.curSource = 'mpl';
  resetStreamFade();
  clearStreamNow();

  const interval = data.interval_ms || 33;
  const put = (values, repeat) => {
    state.stream = newStream({
      stream_data: { format: data.format || 'euler', params: data.params, values, interval, repeat, fade_ms: 200, speed: anim.speed }
    });
  };
  const tok = anim.token;

  if (data.loop && data.loop.from_ms > 0) {
    /* 脚本自带 loop 段：先放前缀，到 from_ms 切成尾段并 repeat。
     * 尾段必须挂在最后（编译器已强制），所以这里只是「切一次」，不会回到前缀。 */
    const i0 = Math.max(1, Math.min(data.values.length - 1, Math.round(data.loop.from_ms / interval)));
    put(data.values.slice(0, i0), false);
    armAnimEvent(tok, i0 * interval, () => put(data.values.slice(i0), true));
    renderAnimList();
    return { ok: true, source: 'mpl', name, frames: data.values.length, duration_ms: data.duration_ms, bones: data.bones, loop_from: data.loop.from_ms };
  }

  if (data.loop) {
    // from_ms 为 0：整条就是循环段
    put(data.values, true);
    renderAnimList();
    return { ok: true, source: 'mpl', name, frames: data.values.length, duration_ms: data.duration_ms, bones: data.bones, loop_from: 0 };
  }

  put(data.values, anim.loop);
  const durMs = interval * data.values.length;
  if (!anim.loop) {
    armAnimEvent(tok, durMs, () => { pendingAnimEnd = true; }, 120);
  }
  renderAnimList();
  return { ok: true, source: 'mpl', name, frames: data.values.length, duration_ms: Math.round(durMs), bones: data.bones, loop: anim.loop };
}

async function playBvh(name) {
  let data;
  try {
    data = await fetchAnimData(name);
  } catch (e) {
    say('动画载入失败：' + name, 2400);
    return { ok: false, error: String(e && e.message || e) };
  }
  beginAnimCommon();
  stopAction();                 // 两种动画互斥（交接，不做收势）
  anim.current = name;
  anim.curSource = 'bvh';
  resetStreamFade();
  clearStreamNow();
  state.stream = newStream({
    stream_data: {
      format: data.format || 'euler',
      params: data.params,
      values: data.values,
      interval: data.interval_ms || (1000 / (data.fps || 30)),
      repeat: anim.loop,
      fade_ms: 200,
      speed: anim.speed
    }
  });
  const durMs = (data.interval_ms || 33) * data.values.length;
  if (!anim.loop) {
    const tok = anim.token;
    armAnimEvent(tok, durMs, () => { pendingAnimEnd = true; }, 120);
  }
  renderAnimList();
  return { ok: true, source: 'bvh', name, frames: data.values.length, duration_ms: Math.round(durMs), loop: anim.loop };
}

async function playVrma(name) {
  if (!vrm || !mixer) { say('模型还没加载完', 1600); return { ok: false, error: 'not ready' }; }
  let clip;
  try {
    clip = await loadVrmaClip(name);
  } catch (e) {
    say('VRMA 载入失败：' + name, 2400);
    return { ok: false, error: String(e && e.message || e) };
  }
  beginAnimCommon();
  resetStreamFade();
  clearStreamNow();             // 两种动画互斥
  stopAction();

  const act = mixer.clipAction(clip);
  act.reset();
  act.timeScale = anim.speed;     // 倍速直接交给 mixer，进度不跳
  act.setLoop(anim.loop ? THREE.LoopRepeat : THREE.LoopOnce, anim.loop ? Infinity : 1);
  act.clampWhenFinished = true;   // 末帧保持住，交给收势层往下接，不要一拍就弹回
  act.fadeIn(0.25).play();
  anim.action = act;
  anim.clip = clip;
  anim.current = name;
  anim.curSource = 'vrma';

  if (!anim.loop) {
    const tok = anim.token;
    // finished 只在回调里置位：它是从 mixer.update() 里发出来的，
    // 在这里同步 stop 会让当前这一帧渲染出解绑后的旧快照（画面闪一下）。
    anim.finHandler = (e) => {
      if (e.action !== act) return;
      detachFin();
      if (tok === anim.token && anim.current) pendingAnimEnd = true;
    };
    mixer.addEventListener('finished', anim.finHandler);
    // 兜底：万一 finished 没触发，也在片尾后收势（片内时间 ÷ 倍速）
    armAnimEvent(tok, clip.duration * 1000, () => { pendingAnimEnd = true; }, 400);
  }
  renderAnimList();
  return { ok: true, source: 'vrma', name, duration_ms: Math.round(clip.duration * 1000), tracks: clip.tracks.length, loop: anim.loop };
}

function stopAnim() {
  anim.token++;
  clearTimeout(anim.timer);
  anim.nextAtMs = null;
  anim.nextFn = null;
  const had = !!anim.current;
  anim.current = null;
  anim.curSource = null;
  // VRMA：动作先别放，保持末帧，交给收势层一帧一帧接回静息；
  // BVH（走流式覆盖）没有 mixer 动作，交给下面的 streamFade 权重退场。
  if (anim.action) {
    if (!startReturn(0.55)) releaseAction();
  } else {
    releaseAction();
  }
  if (state.stream) {
    // 流式动作：权重在 applyStreamOverrides 里 1→0，退场后自动 clearStreamNow
    streamFade.w = 1;
    streamFade.dur = 0.45;
  }
  if (anim.walkWas !== undefined) walk.enabled = anim.walkWas;
  renderAnimList();
  return { ok: true, was: had };
}

/* ---------------- 控件 ---------------- */
const animTabs = [...document.querySelectorAll('.anim-tab')];
function switchSource(src) {
  anim.source = src;
  for (const t of animTabs) t.classList.toggle('on', t.dataset.src === src);
  renderAnimList();
}
for (const t of animTabs) {
  t.addEventListener('click', (e) => { e.stopPropagation(); switchSource(t.dataset.src); });
  t.addEventListener('mousedown', (e) => e.stopPropagation());
}

/* 选动画库目录：改的是主进程 settings.animDir / vrmaDir / mplDir，选完就地刷新清单 */
for (const [id, kind] of [['alib-pick-bvh', 'bvh'], ['alib-pick-vrma', 'vrma'], ['alib-pick-mpl', 'mpl']]) {
  const btn = document.getElementById(id);
  if (!btn) continue;
  btn.addEventListener('mousedown', (e) => e.stopPropagation());
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!window.pet.animLibPick) return;
    btn.disabled = true;
    try {
      const r = await window.pet.animLibPick(kind);
      if (r && r.ok) {
        anim.index[kind] = r.items || [];
        anim.dirs[kind] = r.dir || '';
        anim.err[kind] = null;
        anim.cache.clear();
        anim.clipCache.clear();
        switchSource(kind);
        updateDirLabels();
        say(`已切到${kind === 'vrma' ? ' VRMA ' : kind === 'mpl' ? ' MPL ' : ' BVH '}目录：${(r.items || []).length} 个`, 1800);
      } else if (r && !r.canceled) {
        say('目录切换失败：' + (r.error || '未知错误'), 2000);
      }
    } finally {
      btn.disabled = false;
    }
  });
}

/* MPL 目录默认在用户数据目录里（<USER_ROOT>/mpl），点上面的「MPL 目录」可以换；
 * 这里只保证切到 MPL 页时清单是新的 */
const alibClose = document.getElementById('alib-close');
if (alibClose) alibClose.addEventListener('click', (e) => { e.stopPropagation(); closeAnimLib(); });

/* ---------------- 倍速滑杆 ---------------- */
const animSpeedEl = document.getElementById('s-anim-speed');
const animSpeedVal = document.getElementById('v-anim-speed');
function syncAnimSpeedUi() {
  if (animSpeedVal) animSpeedVal.textContent = anim.speed.toFixed(2) + '×';
  if (animSpeedEl && Math.abs(parseFloat(animSpeedEl.value) - anim.speed) > 1e-6) animSpeedEl.value = String(anim.speed);
}
if (animSpeedEl) {
  animSpeedEl.value = String(anim.speed);
  syncAnimSpeedUi();
  // 滑杆自己吃事件：别让窗口 mousedown 当成拖模型，也别让拖动中断
  for (const ev of ['mousedown', 'pointerdown', 'click', 'dblclick']) {
    animSpeedEl.addEventListener(ev, (e) => e.stopPropagation());
  }
  const applySpeed = () => {
    setAnimSpeed(parseFloat(animSpeedEl.value));
    syncAnimSpeedUi();
  };
  animSpeedEl.addEventListener('input', applySpeed);
  animSpeedEl.addEventListener('change', () => {
    applySpeed();
    say('播放速度 ' + anim.speed.toFixed(2) + '×', 900);
  });
  // 双击回原速：试动作时最常回到的地方
  animSpeedEl.addEventListener('dblclick', () => {
    setAnimSpeed(1);
    syncAnimSpeedUi();
    say('播放速度 1.00×', 900);
  });
}

if (animBtnStop) animBtnStop.addEventListener('click', () => { stopAnim(); say('动作已停', 900); });
// 点动画库不要触发窗口拖动/摸头（窗口的 mousedown 会冒泡到 dragging 逻辑）
if (animListEl) animListEl.addEventListener('mousedown', (e) => e.stopPropagation());
for (const b of [animBtnLoop, animBtnStop, animBtnReload]) {
  if (b) b.addEventListener('mousedown', (e) => e.stopPropagation());
}
if (animBtnReload) animBtnReload.addEventListener('click', async () => {
  anim.cache.clear();
  anim.clipCache.clear();
  await loadAnimIndex(true);
  say('动画库已刷新', 1100);
});
if (animBtnLoop) animBtnLoop.addEventListener('click', () => {
  anim.loop = !anim.loop;
  animBtnLoop.classList.toggle('on', anim.loop);
  if (anim.current) {
    // 切换循环立刻生效：重播当前动画
    const cur = anim.current, src = anim.curSource;
    anim.current = null;
    stopAction();
    clearStreamNow();
    if (src === 'vrma') playVrma(cur); else if (src === 'mpl') playMpl(cur); else playBvh(cur);
  }
  say(anim.loop ? '循环播放：开' : '循环播放：关', 1000);
});

/* 面板第一次打开时拉清单（loadAnimIndex 定义在下方，靠函数提升 + 调用时机在事件里） */

/* ============================ 桥命令 ============================ */
window.pet.onCommand(async (msg) => {
  const reply = (ok, result, error) => window.pet.reply({ id: msg.id, ok, result, error });
  try {
    switch (msg.cmd) {
      case 'sys.info':
        return reply(true, {
          model: state.modelName, metaVersion: state.metaVersion, bones: state.bones,
          ready: state.ready, streaming: !!state.stream, frames: state.stream ? state.stream.frames.length : 0,
          actions: Object.keys(ACTIONS)
        });

      case 'bone.list':
        return reply(true, { total: BONES.size, aliases: [...ALIAS.keys()], bones: [...BONES.keys()].slice(0, msg.limit || 400) });

      /* 只读：绑定姿态下每根 humanoid 骨的世界朝向/位置，给 MPL 语义轴标定用 */
      case 'bone.rest': {
        const bones = {};
        for (const [k, v] of RESTW) {
          bones[k] = { q: v.q.map((n) => +n.toFixed(6)), p: v.p.map((n) => +n.toFixed(6)) };
        }
        return reply(true, { model: state.modelName, hipsY: RESTW.get('hips') ? +RESTW.get('hips').p[1].toFixed(4) : null, bones });
      }

      case 'state.get':
        return reply(true, {
          streaming: !!state.stream,
          params: state.stream ? state.stream.params : [],
          frames: state.stream ? state.stream.frames.length : 0,
          action: brain.current ? brain.current.name : null,
          settings
        });

      /* 调试：按帧记录动作层角度，用来定位姿态瞬跳 */
      case 'trace.start':
        traceBuf = [];
        return reply(true, { ok: true });

      case 'trace.get':
        return reply(true, { frames: traceBuf ? traceBuf.slice(-(msg.n || 200)) : null });

      case 'start_stream':
        state.stream = newStream(msg);
        return reply(true, { params: state.stream.params.length, frames: state.stream.frames.length });

      case 'append_frames': {
        if (!state.stream) return reply(false, null, 'no active stream');
        const rows = msg.values || msg.values_only || [];
        if (Array.isArray(rows) && rows.length && Array.isArray(rows[0])) for (const r of rows) state.stream.frames.push(r.slice());
        if (msg.eof) state.stream.repeat = false;
        return reply(true, { frames: state.stream.frames.length });
      }

      case 'stop_stream':
        state.stream = null;
        state.overrides.clear();
        state.streamMorphs.clear();
        return reply(true, { ok: true });

      case 'action.list':
        return reply(true, { actions: Object.keys(ACTIONS), idlePool: IDLE_POOL, poseLib: POSE_LIB_NAMES });

      case 'action.play': {
        const name = msg.name || msg.action;
        if (!ACTIONS[name]) return reply(false, null, 'unknown action: ' + name + '; available: ' + Object.keys(ACTIONS).join(','));
        startAction(name);
        return reply(true, { action: name, dur: ACTIONS[name].dur });
      }

      case 'say':
        say(msg.text || msg.message || '', msg.duration_ms || 3200);
        return reply(true, { ok: true });

      case 'anim.list': {
        if (!anim.index.bvh && !anim.index.vrma) await loadAnimIndex();
        return reply(true, {
          loop: anim.loop, source: anim.source, current: anim.current,
          bvh: { dir: anim.dirs.bvh, items: anim.index.bvh || [] },
          vrma: { dir: anim.dirs.vrma, items: anim.index.vrma || [] },
          mpl: { dir: anim.dirs.mpl, items: anim.index.mpl || [] }
        });
      }

      case 'anim.play': {
        if (msg.source === 'bvh' || msg.source === 'vrma' || msg.source === 'mpl') switchSource(msg.source);
        if (msg.source === 'mpl' && !anim.index.mpl) await loadAnimIndex();
        const r = await playAnim(msg.name || msg.anim);
        return reply(!!r && r.ok !== false, r, r && r.error);
      }

      case 'anim.stop':
        return reply(true, stopAnim());

      case 'hit.probe': {
        const nx = msg.x ?? 0.5, ny = msg.y ?? 0.5;
        const r = await probeAt(nx * window.innerWidth, ny * window.innerHeight);
        return reply(true, { ...r, ignoring, hovering, panelOpen: panelOpen(), hoverSeen, captures: lastCaptureSent });
      }

      case 'life.enable': {
        state.life = msg.on !== false;
        if (!state.life) {
          clearReturn();
          for (const [k, n] of NORM) { const r = NORM_REST.get(k); if (r) n.quaternion.copy(r); }
        }
        return reply(true, { life: state.life });
      }

      case 'bone.sample': {
        const name = msg.name || 'head';
        const n = NORM.get(name) || resolveBone(name)?.node;
        if (!n) return reply(false, null, 'bone not found: ' + name);
        const wp = n.getWorldPosition(new THREE.Vector3());
        return reply(true, {
          name, x: +wp.x.toFixed(5), y: +wp.y.toFixed(5), z: +wp.z.toFixed(5),
          action: brain.current ? brain.current.name : null, t: +base.t.toFixed(2)
        });
      }

      case 'walk.enable': {
        walk.enabled = msg.on !== false;
        if (!walk.enabled && walk.on) { walk.on = false; window.pet.walkStop?.(); }
        return reply(true, { walk: walk.enabled });
      }

      case 'walk.now': {
        const dir = Number(msg.dir) < 0 ? -1 : 1;
        const meters = Number(msg.meters) || (Number(msg.pixels) ? Number(msg.pixels) / pxPerMeter() : 0.8);
        const r = await startWalk(dir, meters);
        return reply(!!r, r || null, r ? null : 'walk not started');
      }

      case 'region.list': {
        const proj = (v) => { const q = v.clone().project(camera); return [Math.round((q.x * 0.5 + 0.5) * window.innerWidth), Math.round((-q.y * 0.5 + 0.5) * window.innerHeight)]; };
        return reply(true, {
          regions: REGIONS.map((r) => { const c = regionCenter(r); return { id: r.id, bone: r.key, radius: r.r, screen: c ? proj(c) : null }; }),
          inside: touch.inside,
          dbg: { dragging, panel: panelOpen(), hoverInside: hoverPoint.inside, pw: [+pointerWorld.x.toFixed(2), +pointerWorld.y.toFixed(2), +pointerWorld.z.toFixed(2)], bubble: bubble.className + '|' + (bubble.textContent || '').slice(0, 12) }
        });
      }

      /* 脚部跟随诊断：只读，打印吸附侧 / 目标 / 夹取点 / 实际脚位 */
      case 'foot.debug':
        return reply(true, footFollow.debug());

      /* 临时：可及盒开关（off:true 关闭位置/中线夹取），用于对照定位 */
      case 'foot.box':
        return reply(true, { boxOff: footFollow.setBox(msg.off !== false) });

      /* 临时：手部可及盒开关（off:true 关闭位置夹取，改由肩 ROM 兜底） */
      case 'hand.box':
        return reply(true, { boxOff: handFollow.setBox(msg.off !== false) });

      case 'hand.debug':
        return reply(true, handFollow.debug());

      case 'view.get':
        return reply(true, { sceneYaw: vrm ? +vrm.scene.rotation.y.toFixed(3) : null, orbitYaw: +orbit.yawDeg.toFixed(2), orbitPitch: +orbit.pitchDeg.toFixed(2), zoom: +zoomScale.toFixed(2), facing: +facing.cur.toFixed(3), walking: walk.on, dir: walk.dir, dist: +walk.dist.toFixed(3), meters: walk.meters, stride: +walk.stride.toFixed(3), phase: +walk.phase.toFixed(2), pxPerMeter: +pxPerMeter().toFixed(1), fade: +walk.fade.toFixed(2), offset: +walk.offset.toFixed(3), look: [+lookSm.yaw.toFixed(2), +lookSm.pitch.toFixed(2)], legX: NORM.get('leftUpperLeg') ? +(NORM.get('leftUpperLeg').rotation.x * 180 / Math.PI).toFixed(1) : null, pull: { on: handPull.active, w: +handPull.w.toFixed(2), armW: +handPull.armW.toFixed(2), cool: +handPull.cool.toFixed(2), dir: handPull.dir, stage: handPull.stage, shift: +handPull.shift.toFixed(3), travel: +handPull.travel.toFixed(3) } });

      case 'view.reset':
        resetView();
        return reply(true, { orbitYaw: 0, orbitPitch: 0, zoom: zoomScale });

      case 'view.set': {
        if (msg.yaw != null) orbit.yawDeg = Number(msg.yaw);
        if (msg.pitch != null) orbit.pitchDeg = clamp(Number(msg.pitch), -89, 89);
        if (msg.zoom != null) zoomScale = clamp(Number(msg.zoom), 0.35, 2.5);
        if (msg.scene) vrm && (vrm.scene.rotation.y = baseYaw + yawSign * Number(msg.scene));
        applyCamera();
        return reply(true, { orbitYaw: orbit.yawDeg, orbitPitch: orbit.pitchDeg, zoom: zoomScale });
      }

      case 'touch.sim': {
        // 调试：把指针世界坐标临时放到某个热区中心，走一遍触发链路
        const rid = msg.region || msg.name || msg.id;
        const r = REGIONS.find((x) => x.id === rid);
        if (!r) return reply(false, null, 'unknown region: ' + rid);
        const c = regionCenter(r);
        if (!c) return reply(false, null, 'bone not found: ' + r.key);
        pointerWorld.copy(c);
        const ok = triggerRegion(r);
        return reply(true, { id: r.id, triggered: ok });
      }

      case 'expression.set': {
        const em = vrm?.expressionManager;
        if (!em) return reply(false, null, 'no expression manager');
        if (!em.getExpression(msg.name)) {
          return reply(false, null, 'expression not found: ' + msg.name + '; available: ' + em.expressions.map((x) => x.expressionName).join(','));
        }
        em.setValue(msg.name, msg.weight ?? 1);
        return reply(true, { name: msg.name, weight: msg.weight ?? 1 });
      }

      case 'expression.list':
        return reply(true, { expressions: vrm?.expressionManager ? vrm.expressionManager.expressions.map((x) => x.expressionName) : [] });

      case 'setting.get':
        return reply(true, settings);

      /* 坐窗口诊断：一条命令就能看到锚点算到哪、窗口矩形拿到几条、当前候选是什么 */
      case 'seat.state':
        return reply(true, {
          mode: seat.mode, lying: seat.lying, pose: seat.poseIdx, w: +seat.w.toFixed(2),
          clip: seatClip.name, clipPlaying: seatClip.playing, clipKind: seatClip.kind,
          stream: state.stream ? { form: state.stream.form, frames: state.stream.frames.length, repeat: state.stream.repeat } : null,
          hwnd: seat.hwnd, rel: seat.rel,
          bounds: seat.bounds, area: seat.area, rects: seat.rects.length,
          rectIds: (seat.rects || []).map((x) => x.id),
          candidate: seat.candidate ? { mode: seat.candidate.mode, dist: seat.candidate.dist } : null,
          debug: seat.debug,
          liftPx: Number(settings.seatLiftPx) || 0,
          lieLiftPx: Number(settings.lieLiftPx) || 0,
          lieLift: +seatLieLift().toFixed(3),
          peek: { on: peek.on, stage: peek.stage, side: peek.side, screen: peek.screen, anchorX: peek.anchorX, w: +peek.w.toFixed(2), anchor: peek.debug, probe: peekProbe(),
      positioned: peek.positioned, shapeOn: peek.shapeOn, shapeKey: peek.shapeKey, shapeSize: peek.shapeSize, shapeDirty: peek.shapeDirty,
      edgeLocal: peek.edgeLocal, shift: peek.shift, lockAt: peek.lockAt, relY: peek.relY, hwnd: peek.hwnd, cmdX: peek.cmdX, cmdY: peek.cmdY,
      cutOk: peek.cutOk, shapeAt: peek.shapeAt, offX: peek.offX, offY: peek.offY,
      feet: feetScreen(), floorY: seat.area ? seat.area.y + seat.area.height : null }
        });
      case 'peek.toggle':
        return reply(true, { result: await peekToggle(msg.side) });
      case 'peek.stop':
        peekStop('cmd');
        return reply(true, { ok: true });
      case 'peek.force': {
        // 调试/联调用：指定某个窗口的某条竖边强制藏身，绕开「附近有没有边」的判定
        await refreshSeatGeom();
        const r = (seat.rects || []).find((x) => String(x.id) === String(msg.hwnd));
        if (!r) return reply(false, null, 'no such rect');
        const sd = Number(msg.side) < 0 ? -1 : 1;
        const a = { side: sd, anchorX: sd < 0 ? r.x : r.x + r.w, screen: false, hwnd: r.id, dist: 0 };
        if (seat.mode) seatStand('peek');
        peekCooldownClear();
        peekStart(a);
        return reply(true, { anchor: a });
      }
      case 'seat.lift': {
        settings.seatLiftPx = clamp(Number(msg.px) || 0, -60, 60);
        window.pet.saveSettings({ ...settings });
        if (seat.mode) applySeatPosition(0);
        return reply(true, { liftPx: settings.seatLiftPx });
      }
      case 'seat.try':
        return reply(true, { result: seatTry(true) });
      case 'seat.stand':
        seatStand('cmd');
        return reply(true, { ok: true });

      case 'setting.set': {
        const patch = msg.settings || msg;
        Object.assign(settings, {
          scale: Number(patch.scale ?? settings.scale),
          idleInterval: Number(patch.idleInterval ?? settings.idleInterval),
          transitionMs: Number(patch.transitionMs ?? settings.transitionMs),
          fpsLimit: Number(patch.fpsLimit ?? settings.fpsLimit),
          alwaysOnTop: !!(patch.alwaysOnTop ?? settings.alwaysOnTop),
          followMouse: !!(patch.followMouse ?? settings.followMouse),
          handFollow: !!(patch.handFollow ?? settings.handFollow),
          pullByHand: !!(patch.pullByHand ?? settings.pullByHand),
          footFollow: !!(patch.footFollow ?? settings.footFollow),
          walk: !!(patch.walk ?? settings.walk),
          windowSit: !!(patch.windowSit ?? settings.windowSit),
          edgeHang: !!(patch.edgeHang ?? settings.edgeHang),
          lieWhileSit: !!(patch.lieWhileSit ?? settings.lieWhileSit),
          seatLiftPx: Number(patch.seatLiftPx ?? settings.seatLiftPx) || 0,
          lieLiftPx: Number(patch.lieLiftPx ?? settings.lieLiftPx) || 0,
          peekDepth: Number(patch.peekDepth ?? settings.peekDepth) || 0,
          peekEdges: !!(patch.peekEdges ?? settings.peekEdges)
        });
        wheelScale = settings.scale;
        applyZoom(settings.scale);
        await window.pet.saveSettings(settings);
        syncUi();
        return reply(true, settings);
      }

      case 'speak':
        return reply(false, null, 'speak 未接线：等 TTS 通道接上后启用');

      default:
        return reply(false, null, 'unknown cmd: ' + msg.cmd);
    }
  } catch (e) {
    return reply(false, null, String(e && e.message || e));
  }
});

/* ============================ 启动 ============================ */
(async () => {
  resize();
  settings = { ...DEFAULT_SETTINGS, ...(await window.pet.getSettings()) };
  wheelScale = settings.scale;
  requestAnimationFrame(loop);

  /* 缓存的模型路径失效（文件被删/改名/换盘）时别去碰 404：
     直接提示一句，并把模型库弹出来让用户当场选一个 */
  let st = null;
  try { st = await window.pet.modelStatus(); } catch (_) {}
  if (st && st.missing) {
    console.warn('MODEL MISSING', st.reason, st.model);
    say('模型文件找不到了，请从模型库选一个', 9000);
    await openModelLib(
      '上次用的模型用不了了（' + st.reason + '）：' + (st.model || '（空）')
      + '\n在下面点一个 .vrm 就能切换，或点「选择文件夹」换个目录。'
    );
    return;
  }

  try {
    const info = await loadModel();
    console.log('MODEL READY', JSON.stringify(info));
    startAction('greet');
  } catch (e) {
    console.error('MODEL FAILED', e && e.message);
    say('模型加载失败：' + (e && e.message), 6000);
  }
})();

/* ---------------- 面板拖动 ----------------
 * 三个面板（设置 / 模型库 / 动画库）都能按住标题栏拖到别处：
 * 位置只在本窗口内（窗口是固定大小的，拖出去就等于点不到）。 */
let panelDrag = null;

function clampPanelPos(el, l, t) {
  const w = el.offsetWidth || 0, h = el.offsetHeight || 0;
  return {
    l: clamp(l, 0, Math.max(0, window.innerWidth - w)),
    t: clamp(t, 0, Math.max(0, window.innerHeight - h))
  };
}

function makePanelDraggable(el) {
  const header = el.querySelector('h1, h2');
  if (!header) return;
  header.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    // 标题右边的「关闭」等控件不算把手
    if (e.target.closest('span, button, input, a')) return;
    const r = el.getBoundingClientRect();
    el.style.right = 'auto';   // 默认是 right 定位，不归零的话光改 left 会被 right 压住
    el.style.left = Math.round(r.left) + 'px';
    el.style.top = Math.round(r.top) + 'px';
    el.dataset.moved = '1';
    panelDrag = { el, dx: e.clientX - r.left, dy: e.clientY - r.top };
    pointerDown = true;        // 拖动期间保持接管，光标蹭出面板也不断
    e.preventDefault();
    e.stopPropagation();       // 别让全局那份当成拖模型
  });
}

window.addEventListener('mousemove', (e) => {
  if (!panelDrag) return;
  const p = clampPanelPos(panelDrag.el, e.clientX - panelDrag.dx, e.clientY - panelDrag.dy);
  panelDrag.el.style.left = Math.round(p.l) + 'px';
  panelDrag.el.style.top = Math.round(p.t) + 'px';
});

window.addEventListener('mouseup', () => { panelDrag = null; });

makePanelDraggable(panel);
makePanelDraggable(modellib);
makePanelDraggable(animlib);


















