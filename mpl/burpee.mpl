// burpee.mpl —— 波比跳（撑地俯卧撑 + 举手跳），5 秒两轮
// B 版：接触点 + 双骨 IK
//
// 语义（本插件 mpl2stream 编译器的约定）：
//   bend forward/backward    矢状面屈伸（正角度 → 骨尖朝角色前方）
//   sway up/down/left/right  冠状面外展 / 侧倾（手臂 sway up = 举手，sway down = 垂手）
//   turn left/right          绕角色竖轴转
//   move up/down/forward/backward  位移，单位米，只对 hips 有意义
//   ground on / off          脚是否踩地（默认 on）
//   foot_l pin backward 0.68 脚踝钉在「身后 0.68 米」的地面上，大腿/小腿由 IK 反解，脚尖自动踮起
//   wrist_l pin floor 0.30   手腕钉在「髋前 0.30 米」的地面上，上臂/前臂由 IK 反解，肘自动弯
// 角度单位：度。
//
// 三条约定：
//   1. 绑定姿态是 T-pose，流一旦覆盖手臂就会回到水平位，所以每个 pose 都必须显式写垂手角
//      （本模型的自然垂手 ≈ sway down 52）。
//   2. 立姿/蹲姿不用写髋高：ground on 且没有自定义脚 pin 时，编译器先反算「脚踝回到绑定高度」
//      的髋位移，再交给腿部 IK 把脚钉回原位；腾空帧才 ground off + 显式 move up。
//   3. 撑地段必须显式写 hips move down——IK 只解四肢，髋高是意图；髋高 + 躯干角度决定肩膀位置，
//      手够不够得着地面由编译器报「欠 xx mm」。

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

// 半蹲：起跳 / 下潜的中间态
@pose half_squat {
  hips bend forward 8;
  spine bend forward 12;
  chest bend forward 10;
  neck bend forward -6;
  head bend backward 8;
  arm_l sway down 45, bend forward 20;
  arm_r sway down 45, bend forward 20;
  elbow_l bend forward 14;
  elbow_r bend forward 14;
  leg_l bend forward 35;
  leg_r bend forward 35;
  knee_l bend backward 60;
  knee_r bend backward 60;
  ankle_l bend backward 12;
  ankle_r bend backward 12;
}

// 撑地蹲：脚在身下，双手落向地面（波比跳下潜的终点）
@pose crouch {
  hips bend forward 12;
  spine bend forward 30;
  chest bend forward 30;
  neck bend forward 0;
  head bend backward 40;
  arm_l sway down 18, bend forward 62;
  arm_r sway down 18, bend forward 62;
  elbow_l bend forward 14;
  elbow_r bend forward 14;
  leg_l bend forward 70;
  leg_r bend forward 70;
  knee_l bend backward 120;
  knee_r bend backward 120;
  ankle_l bend backward 22;
  ankle_r bend backward 22;
}

// 平板支撑（俯卧撑最高点）：躯干靠骨盆前倾压平，脚后移蹬地，手腕钉地
@pose plank {
  hips move down 0.505, bend forward 55;
  spine bend forward 20;
  chest bend forward 15;
  neck bend backward 5;
  head bend backward 45;
  arm_l sway down 52, bend forward 0;
  arm_r sway down 52, bend forward 0;
  elbow_l bend forward 10;
  elbow_r bend forward 10;
  ankle_l bend forward 0;
  ankle_r bend forward 0;
  foot_l pin backward 0.680;
  foot_r pin backward 0.680;
  wrist_l pin floor 0.440;
  wrist_r pin floor 0.440;
}

// 俯卧撑最低点：只有髋再沉 0.115（0.505→0.620），手腕不动 → 肘被 IK 逼弯约 90°
@pose push_down {
  hips move down 0.620, bend forward 55;
  spine bend forward 20;
  chest bend forward 15;
  neck bend backward 5;
  head bend backward 45;
  arm_l sway down 52, bend forward 0;
  arm_r sway down 52, bend forward 0;
  elbow_l bend forward 10;
  elbow_r bend forward 10;
  ankle_l bend forward 0;
  ankle_r bend forward 0;
  foot_l pin backward 0.680;
  foot_r pin backward 0.680;
  wrist_l pin floor 0.440;
  wrist_r pin floor 0.440;
}

// 落地缓冲
@pose land {
  hips bend forward 8;
  spine bend forward 14;
  chest bend forward 12;
  neck bend forward -8;
  head bend backward 12;
  arm_l sway down 38, bend forward 18;
  arm_r sway down 38, bend forward 18;
  elbow_l bend forward 20;
  elbow_r bend forward 20;
  leg_l bend forward 45;
  leg_r bend forward 45;
  knee_l bend backward 80;
  knee_r bend backward 80;
  ankle_l bend backward 16;
  ankle_r bend backward 16;
}

// 举手跳最高点：离地，所以关掉落地校正，直接给髋位移
@pose jump {
  ground off;
  hips move up 0.12, bend forward -4;
  spine bend backward 5;
  chest bend backward 4;
  neck bend backward 2;
  head bend backward 10;
  arm_l sway up 76, bend forward 6;
  arm_r sway up 76, bend forward 6;
  elbow_l bend forward 8;
  elbow_r bend forward 8;
  leg_l bend forward 4;
  leg_r bend forward 4;
  knee_l bend backward 4;
  knee_r bend backward 4;
  ankle_l bend forward 20;
  ankle_r bend forward 20;
}

@animation burpee {
  0.00: stand;
  0.30: half_squat;
  0.62: crouch;
  0.95: plank;
  1.25: push_down;
  1.55: plank;
  1.85: crouch;
  2.12: jump;
  2.45: land;
  2.75: stand;
  3.05: crouch;
  3.38: plank;
  3.68: push_down;
  3.98: plank;
  4.28: crouch;
  4.55: jump;
  4.82: land;
  5.00: stand;
}

main {
  burpee;
}