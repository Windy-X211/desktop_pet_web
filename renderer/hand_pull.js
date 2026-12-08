/* ============================ 被拉走 ============================
 * 手跟随把光标「吸」到手上之后，光标继续往外推，手会先顶到横向极限（hand_follow 的
 * SIDE_LIMIT 夹取）—— 这时候再推，就是「拉」。
 *
 * 判定量只有屏幕像素残差：光标比手掌领先多少像素。
 *   残差 > 0  = 光标在手的右边（往右拉）
 *   残差 < 0  = 光标在手的左边（往左拉）
 *
 * 方向是「锁侧」的：手在哪一侧伸平，就只能往那一侧拉。左臂伸直了只能往左拖，
 * 右臂伸直了只能往右拖；光标反向往回收不是「反向拖」，而是松手。
 *
 * 三级递进：
 *   1) drag   窗内还有地方：模型自己在窗里横移，人被拽着踉跄走；
 *   2) resist 顶到窗边（整只模型都要留出不被窗口切掉的距离）：换成抵抗姿态，窗口跟着光标平移；
 *   3) max    窗口也贴到屏幕工作区边：死顶，只加挣扎幅度。
 *
 * 触发必须满足「推不动」：手骨在屏幕上几乎不动（真的被夹住了），
 * 且光标还在走、残差超过 0.06m。光标快速划过时手骨仍在跟，不会被误判成拉。
 */

const TRIG_M = 0.06;    // 残差超过这么远（米）才触发拉拽
const REL_M = 0.04;     // 松手时残差要回到这么近（米）
const BACK_M = 0.06;    // 光标反方向退回来这么远（米）= 松手（不反向拖模型）
const STILL_S = 0.12;   // 手「推不动」至少持续这么久（秒）
const IDLE_S = 0.30;    // 光标停住这么久 = 松手（残差已经很小）
const HARD_IDLE_S = 0.80; // 光标停再久也直接松手（死顶时残差一直很大）
const SHIFT_LIMIT_M = 0.45;  // 窗内位移上限：再远手臂就够不到光标了（臂长约 0.42m）
const PX_MOVE = 1.2;    // 手骨一帧动超过这么多像素就不算「卡住」

export function createHandPull() {
  const P = {
    active: false,
    w: 0,              // 姿态权重 0..1（进快出慢）
    armW: 0,           // 「手臂保持水平」权重（回落更快，避免被误判成卡住）
    cool: 0,           // 松手后的冷却（秒），期间不重新触发
    dir: 1,            // +1 往右拉，-1 往左拉
    side: null,        // 被拉住的那只手
    stage: 'idle',     // 'drag' | 'resist' | 'max'
    fadeStage: null,   // 松手后要淡出的那个阶段（姿态不能瞬间抽走）
    shift: 0,          // 窗内位移（米，沿模型 X）
    travel: 0,         // 本次拉拽累计位移（米），驱动拖行步态
    resistT: 0,        // 进入抵抗后持续了多久（秒），幅度渐强
    atLimit: false,    // 窗内已经顶满（阶段滞回用，防止 drag/resist 每帧互跳）
    still: 0,
    lastHandPx: null,
    lastCursor: null,
    peakX: null,       // 本次拉拽中光标沿拉动方向到过的最远位置（判「往回收」）
    originGX: null,    // 触发点的光标屏幕坐标（位移指令的零点，跟窗口位置无关）
    backlog: 0,        // 触发时手被落下的那一截（像素），慢慢补
    extraPx: 0,        // 补欠账累计出来的额外目标位移
    movedPx: 0,        // 本次拉拽已经实挪掉的像素（窗内位移 + 窗口平移）
    cursorAt: 0,
    lastReason: ''
  };

  /* 手在身体中心的哪一侧（屏幕像素）：手伸到哪侧，就只能往那侧拉。
   * 用屏幕相对位置而不是骨骼左右名，模型转身也不会反。 */
  function sideDirOf(handPx, bodyPx, ppm) {
    if (bodyPx == null || !Number.isFinite(bodyPx) || !Number.isFinite(handPx)) return 0;
    const d = handPx - bodyPx;
    if (Math.abs(d) < 0.10 * ppm) return 0;   // 手还在身前，分不出侧
    return d > 0 ? 1 : -1;
  }

  function begin(dir, side) {
    P.active = true;
    P.dir = dir;
    P.side = side;
    P.stage = 'drag';
    P.fadeStage = null;
    P.cool = 0;
    P.travel = 0;
    P.resistT = 0;
    P.still = 0;
    P.lastHandPx = null;
    P.peakX = null;
    P.originGX = null;
    P.backlog = 0;
    P.extraPx = 0;
    P.movedPx = 0;
    P.cursorAt = performance.now();
    P.atLimit = false;
  }

  function finish(reason) {
    if (!P.active) return;
    P.active = false;
    /* 松手不要立刻抽掉姿态：把最后一帧的阶段和 resistT 冻住，让姿态按 w 的
     * 衰减慢慢化回静息。否则抵抗姿态会在 w 还是 1 的时候瞬间切成 drag 再消失，
     * 看上去就是「突然弹回站立」。 */
    P.fadeStage = P.stage;
    P.stage = 'idle';
    P.cool = 0.45;
    P.still = 0;
    P.lastHandPx = null;
    P.peakX = null;
    P.originGX = null;
    P.backlog = 0;
    P.extraPx = 0;
    P.movedPx = 0;
    P.atLimit = false;
    P.lastReason = reason;
  }

  function reset() {
    finish('reset');
    P.w = 0;
    P.armW = 0;
    P.cool = 0;
    P.fadeStage = null;
    P.shift = 0;
    P.travel = 0;
    P.dir = 1;
    P.side = null;
  }

  /* ctx: {
   *   enabled,                 总开关（手跟随开、站立、非坐姿/藏身/播片/面板/轨道）
   *   info,                    hand_follow.apply() 的返回值 { side, weight, hand:{x,y} }
   *   cursor,                  { x, y } 光标在窗口内的像素坐标（拉拽期间出窗也算）
   *   ppm,                     每米像素
   *   innerW, reservePx,       窗口宽、手离窗边要留的像素
   *   winRoomPx,               窗口在自己这一侧还能往拉动方向挪多少像素（null = 未知）
   *   moveWindow(dx)           把这个像素量交给主进程挪窗口
   * } */
  function update(dt, ctx) {
    const info = ctx.info;
    const cursor = ctx.cursor;
    const side = info ? info.side : null;
    const hw = info ? (info.weight || 0) : 0;
    const handPx = info && info.hand ? info.hand.x : null;
    const ppm = Math.max(20, ctx.ppm || 260);

    // 光标是否还在动（松手判定要用）
    if (cursor) {
      const lc = P.lastCursor;
      if (!lc || Math.abs(cursor.x - lc.x) > 1 || Math.abs(cursor.y - lc.y) > 1) {
        P.cursorAt = performance.now();
      }
      P.lastCursor = { x: cursor.x, y: cursor.y };
    }

    // 姿态权重：进快出慢（松手后约 0.5s 化回静息，太快就是「弹回去」）
    const want = P.active ? 1 : 0;
    const rate = dt / (want > P.w ? 0.16 : 0.50);
    const step = Math.sign(want - P.w) * Math.min(Math.abs(want - P.w), rate);
    P.w = Math.min(1, Math.max(0, P.w + step));
    if (!P.active && P.w <= 0.02 && P.fadeStage) P.fadeStage = null;

    /* 手臂「保持水平」另算一条更快的回落：姿态可以慢慢化，但胳膊不能一直横着 ——
     * 手被硬钉在水平位置、又几乎不动，正好长得跟「推到极限卡住」一模一样，
     * 下一帧就会被当成新的一次拉拽（自己拉自己一小段）。 */
    const armTgt = P.active ? 1 : 0;
    const armRate = dt / (armTgt > P.armW ? 0.16 : 0.22);
    P.armW = Math.min(1, Math.max(0, P.armW + Math.sign(armTgt - P.armW) * Math.min(Math.abs(armTgt - P.armW), armRate)));

    if (P.cool > 0) P.cool = Math.max(0, P.cool - dt);

    if (ctx.enabled === false) { finish('off'); return P; }

    /* 窗内位移上限（不归零，只是不许多停）：手臂就这么长，模型被留在离光标
     * 0.9m 的地方时手根本够不着，看着就是「手和鼠标隔着老远」。超了就用
     * 0.6 m/s 收回来一点，收一小段就走，不会走回原位。 */
    const capM = Math.min(SHIFT_LIMIT_M, ((ctx.innerW || 900) * 0.5 - 24) / ppm);
    if (Math.abs(P.shift) > capM) {
      const k = Math.min(Math.abs(P.shift) - capM, Math.max(0.02, 0.6 * dt));
      P.shift -= Math.sign(P.shift) * k;
    }

    /* 兜底自救：模型整个被挪到窗口外（异常/历史残留）时慢慢回中。
     * 透明窗外面不画东西 —— 这时屏幕上就是「模型突然消失」，必须能自己走回来。 */
    if (!P.active && P.shift !== 0 && ctx.extentPx) {
      const off = ctx.extentPx.max < 8 || ctx.extentPx.min > (ctx.innerW || 0) - 8;
      if (off) {
        P.shift *= Math.exp(-dt * 2.5);
        if (Math.abs(P.shift) < 0.004) P.shift = 0;
      }
    }

    if (!side || hw < 0.5 || handPx == null || !cursor) { finish('lost'); return P; }

    /* ---- 未激活：等「推不动」 ---- */
    if (!P.active) {
      /* 上一次拉拽还没化完（w/armW 仍在回落）时不能算「推不动」：
       * 这会儿手臂是被拉拽逻辑钉在水平位的，静止是假的。 */
      const settling = P.w > 0.03 || P.armW > 0.05 || P.cool > 0;
      if (P.lastHandPx != null && Math.abs(handPx - P.lastHandPx) <= PX_MOVE && !settling) P.still += dt;
      else P.still = 0;
      P.lastHandPx = handPx;

      const residual = cursor.x - handPx;
      const trigPx = Math.max(TRIG_M * ppm, 14);
      // 光标还得是在「推」着走（刚动过）：手贴着极限不动、光标也停着的话不算拉
      const pushing = performance.now() - P.cursorAt < 250;
      /* 只在「手已经伸到自己那一侧、光标还在更外侧」时才触发：
       * 手往左伸平就只能往左拉，光标跑到手的另一侧不算拉 —— 否则会出现
       * 手在左边、模型却被往右拖着走。 */
      const sideDir = sideDirOf(handPx, ctx.bodyPx, ppm);
      if (pushing && sideDir && Math.sign(residual) === sideDir && hw >= 0.9
          && !settling && P.still >= STILL_S && Math.abs(residual) > trigPx) {
        begin(sideDir, side);
      }
      return P;
    }

    /* ---- 已激活：只往锁定方向挪，绝不反向 ---- */
    const residual = cursor.x - handPx;
    const backPx = Math.max(BACK_M * ppm, 18);
    const idleSec = (performance.now() - P.cursorAt) / 1000;
    /* 位移一律按「屏幕坐标」算，不按窗口内坐标：窗口一挪，光标在窗口里的坐标
     * 就整体跳一下；按局部坐标算等于把窗口自己的位移又当成用户拉动。
     * 拿不到屏幕坐标（旧版主进程 / 调试注入）就整套退回残差口径 ——
     * 两套坐标混用会出现「零点在局部、读数在全局」的千像素级暴跳。 */
    const gxOk = ctx.cursorGX != null;
    const cx = gxOk ? ctx.cursorGX : cursor.x;
    if (!gxOk) { P.originGX = null; P.movedPx = 0; P.extraPx = 0; }

    if (gxOk && P.originGX == null) {
      P.originGX = cx;
      /* 触发前光标已经领先手掌一截（判定要求先领先 0.06m）。这一截算「欠账」，
       * 只按 0.26 m/s 慢慢补，不能第一时间就窜过去。 */
      P.backlog = Math.min(Math.max(0, residual * P.dir), 0.15 * ppm);
    }
    if (P.peakX == null) P.peakX = cx;
    if ((cx - P.peakX) * P.dir > 0) P.peakX = cx;

    if (idleSec > (P.stage === 'max' ? HARD_IDLE_S : IDLE_S)) { finish('idle'); return P; }
    // 光标往回收了一段 = 松手。模型不跟着回退（回退会变成「被反向拖走」）
    if ((P.peakX - cx) * P.dir > backPx) { finish('back'); return P; }

    /* 目标位移是「从触发点起光标总共走了多远」这个绝对量，必须减掉已经挪掉的部分，
     * 才是这一帧真正还要挪多少。把绝对量当增量用（每帧都按总量再走一遍）就会
     * 越拉越快 —— 拉一丁点模型就横跨桌面。 */
    let wantPx;
    if (gxOk) {
      const totalPx = Math.max(0, (cx - P.originGX) * P.dir);
      if (P.backlog > 0.5) {
        const step = Math.min(P.backlog, Math.max(0, 180 * dt));
        P.extraPx += step;
        P.backlog -= step;
      }
      wantPx = Math.max(0, totalPx + P.extraPx - P.movedPx);
    } else {
      wantPx = Math.max(0, residual * P.dir);
    }
    /* 每帧最多挪这么多：光标被瞬间甩到很远时限速，没挪完的下一帧接着挪。 */
    const capPx = Math.max(26, 1500 * dt);
    if (wantPx > capPx) wantPx = capPx;

    if (wantPx > 0.4) {
      /* 窗内还能挪多少：按模型在窗口里的实际横向范围夹，不是只夹手掌 ——
       * 手不是身上最外侧的点，按手掌算会把身体推出窗口（透明窗外面不画东西，
       * 看着就是「模型突然没了」）。extent 拿不到时退回手掌口径。 */
      const ext = ctx.extentPx;
      const reserve = ctx.reservePx || 0;
      const roomRaw = ext
        ? (P.dir > 0 ? ctx.innerW - reserve - ext.max : ext.min - reserve)
        : (P.dir > 0 ? ctx.innerW - reserve - handPx : handPx - reserve);
      /* 一臂上限也要算进「窗内还能挪多少」：否则位移顶到 capM 后每帧
       * 加了又被夹回来（等于没动），但 usePx 把这截记成「已挪」，
       * leftPx 恒为 0 —— 窗口永远不动，卡在半路，脚还在空转。 */
      const roomShift = Math.max(0, (P.dir > 0 ? capM - P.shift : capM + P.shift)) * ppm;
      const roomPx = Math.min(roomRaw, roomShift);
      const usePx = Math.max(0, Math.min(wantPx, roomPx));
      if (usePx > 0.05) {
        const dM = (P.dir * usePx) / ppm;
        P.shift += dM;
        P.travel += Math.abs(dM);
        P.movedPx += usePx;
      }
      // 兜底：不下许把模型挪出窗口一半以上，也不许超过一臂（否则手够不到光标）
      P.shift = Math.max(-capM, Math.min(capM, P.shift));

      const leftPx = wantPx - usePx;   // 窗内挪不动的部分交给窗口
      /* 阶段滞回：窗内极限一到，窗口就把残差吃掉，下一帧 leftPx 又变回 0 ——
       * 若按 leftPx 直接判阶段，就会 drag↔resist 每帧来回跳，姿态跟着闪（看着就是抖）。
       * 所以顶到极限后锁住，等窗内真的让出空间才回 drag。 */
      if (leftPx > 0.6 || roomPx < 6) P.atLimit = true;
      else if (roomPx > 16 && leftPx <= 0.6) P.atLimit = false;

      if (!P.atLimit) {
        P.stage = 'drag';
        P.resistT = 0;
      } else {
        const room = ctx.winRoomPx == null ? Infinity : Math.max(0, ctx.winRoomPx);
        const mv = Math.min(leftPx, room);
        if (mv > 0.4) {
          if (ctx.moveWindow) ctx.moveWindow(P.dir * mv);
          P.movedPx += mv;
          P.stage = 'resist';
        } else if (room <= 0.4) {
          P.stage = 'max';
        }
        P.resistT += dt;
      }
    } else if (P.atLimit && P.stage !== 'drag') {
      // 空格帧（光标没再往外推）也要保持抵抗姿态，别在 drag/resist 之间抽搐
      P.resistT += dt;
    }
    return P;
  }

  return {
    update, reset,
    get active() { return P.active; },
    get w() { return P.w; },
    get armW() { return P.armW; },
    get cool() { return P.cool; },
    get dir() { return P.dir; },
    get side() { return P.side; },
    get stage() { return P.active ? P.stage : (P.fadeStage || 'idle'); },
    get shift() { return P.shift; },
    get travel() { return P.travel; },
    get resistT() { return P.resistT; },
    get reason() { return P.lastReason; }
  };
}