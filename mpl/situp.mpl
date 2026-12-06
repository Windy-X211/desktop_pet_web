// situp.mpl —— 仰卧起坐：先躺下，然后一直循环「起 → 落」
//
// 躺下：hips 后折 90°（躯干横躺、胸口朝上），髋沉到贴地高度；
//       双脚用 foot_l/r pin forward 钉在身前地面，膝盖由腿部 IK 自动屈起踩住地面。
// 起坐：hips 角度从 -90° 收到 0°（躯干立起来），脊柱/胸再补前屈，手够膝。
// 循环：躺下之后的部分放进 loop 段，一直重复；接缝两端都是同一个 lying 姿势。

@pose stand {
  hips bend forward 0; spine bend forward 0; chest bend forward 0; neck bend forward 0; head bend forward 0;
  arm_l sway down 52, bend forward 4; arm_r sway down 52, bend forward 4;
  elbow_l bend forward 10; elbow_r bend forward 10;
  leg_l bend forward 0; leg_r bend forward 0; knee_l bend backward 0; knee_r bend backward 0;
  ankle_l bend backward 0; ankle_r bend backward 0;
}

// 仰卧：背贴地，双膝屈起、脚掌踩在身前地面，双手放在体侧
@pose lying {
  hips move down 0.82, bend backward 90;
  spine bend forward 2; chest bend forward 2; neck bend forward 6; head bend forward 4;
  arm_l sway down 62, bend forward 10; arm_r sway down 62, bend forward 10;
  elbow_l bend forward 14; elbow_r bend forward 14;
  foot_l pin forward 0.42; foot_r pin forward 0.42;
}

// 起坐中段：上背离地约一半，双手前伸
@pose curl {
  hips move down 0.82, bend backward 45;
  spine bend forward 18; chest bend forward 14; neck bend forward 4; head bend forward 6;
  arm_l sway down 34, bend forward 40; arm_r sway down 34, bend forward 40;
  elbow_l bend forward 20; elbow_r bend forward 20;
  foot_l pin forward 0.42; foot_r pin forward 0.42;
}

// 顶点：坐直，双手够到膝盖
@pose sit_up {
  hips move down 0.82, bend backward 0;
  spine bend forward 24; chest bend forward 16; neck bend forward 4; head bend forward 6;
  arm_l sway down 30, bend forward 62; arm_r sway down 30, bend forward 62;
  elbow_l bend forward 16; elbow_r bend forward 16;
  foot_l pin forward 0.42; foot_r pin forward 0.42;
}

@animation situp {
  0.0: stand;
  1.2: lying;          // 躺下
  1.8: curl;           // 起
  2.4: sit_up;
  3.0: curl;           // 落
  3.6: lying;
  loop 1.2..3.6;       // 之后一直循环这一个「起+落」（2.4 秒一次）
}

main { situp; }
