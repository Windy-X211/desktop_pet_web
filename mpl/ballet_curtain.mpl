// ballet_curtain.mpl —— 芭蕾谢幕礼（curtain call），约 4.2 秒
// 编排：立正 → 二位开臂 → 踮脚三位举臂致意 → 躬身行礼 → 起身 → 三位举臂定格 → 收势
// 语义约定同 burpee.mpl：bend forward/backward 矢状面屈伸；sway up/down 冠状面外展/垂落；
// turn left/right 绕竖轴转；角度单位度；自然垂手 ≈ sway down 52。

// 0. 立正垂手
@pose stand {
  hips bend forward 0;
  spine bend forward 0;
  chest bend forward 0;
  neck bend forward 0;
  head bend forward 0;
  arm_l sway down 52, bend forward 4;
  arm_r sway down 52, bend forward 4;
  elbow_l bend forward 10;
  elbow_r bend forward 10;
  leg_l bend forward 0;
  leg_r bend forward 0;
  knee_l bend backward 0;
  knee_r bend backward 0;
  ankle_l bend backward 0;
  ankle_r bend backward 0;
}

// 1. 二位：双臂侧平打开，挺胸抬头
@pose open {
  hips bend forward 0;
  spine bend backward 2;
  chest bend backward 4;
  neck bend backward 2;
  head bend backward 6;
  arm_l sway up 0, bend forward 0;
  arm_r sway up 0, bend forward 0;
  elbow_l bend forward 8;
  elbow_r bend forward 8;
  leg_l bend forward 0;
  leg_r bend forward 0;
  knee_l bend backward 0;
  knee_r bend backward 0;
  ankle_l bend backward 0;
  ankle_r bend backward 0;
}

// 2. 踮脚 + 三位举臂，抬头向上致意
@pose releve {
  hips bend forward 0;
  spine bend backward 4;
  chest bend backward 4;
  neck bend backward 2;
  head bend backward 10;
  arm_l sway up 78, bend forward 6;
  arm_r sway up 78, bend forward 6;
  elbow_l bend forward 8;
  elbow_r bend forward 8;
  leg_l bend forward 0;
  leg_r bend forward 0;
  knee_l bend backward 0;
  knee_r bend backward 0;
  ankle_l bend forward 22;
  ankle_r bend forward 22;
}

// 3. 躬身行礼：躯干前倾，双臂柔落身前斜下，低头，膝微屈
@pose bow {
  hips bend forward 6;
  spine bend forward 18;
  chest bend forward 16;
  neck bend forward 6;
  head bend forward 14;
  arm_l sway down 24, bend forward 32;
  arm_r sway down 24, bend forward 32;
  elbow_l bend forward 22;
  elbow_r bend forward 22;
  leg_l bend forward 4;
  leg_r bend forward 4;
  knee_l bend backward 12;
  knee_r bend backward 12;
  ankle_l bend forward 8;
  ankle_r bend forward 8;
}

// 4. 起身回直，双臂重新侧开
@pose rise {
  hips bend forward 0;
  spine bend backward 2;
  chest bend backward 3;
  neck bend backward 1;
  head bend backward 4;
  arm_l sway up 0, bend forward 0;
  arm_r sway up 0, bend forward 0;
  elbow_l bend forward 8;
  elbow_r bend forward 8;
  leg_l bend forward 0;
  leg_r bend forward 0;
  knee_l bend backward 0;
  knee_r bend backward 0;
  ankle_l bend backward 0;
  ankle_r bend backward 0;
}

// 5. 三位举臂定格，踮脚，抬头微笑致意
@pose final {
  hips bend forward 0;
  spine bend backward 4;
  chest bend backward 4;
  neck bend backward 2;
  head bend backward 10;
  arm_l sway up 78, bend forward 6;
  arm_r sway up 78, bend forward 6;
  elbow_l bend forward 8;
  elbow_r bend forward 8;
  leg_l bend forward 0;
  leg_r bend forward 0;
  knee_l bend backward 0;
  knee_r bend backward 0;
  ankle_l bend forward 22;
  ankle_r bend forward 22;
}

@animation curtain_call {
  0.00: stand;
  0.70: open;
  1.20: releve;
  1.90: bow;
  2.60: rise;
  3.20: final;
  3.90: stand;
}

main { curtain_call; }
