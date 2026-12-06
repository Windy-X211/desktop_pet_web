// situp.mpl —— 仰卧起坐：先躺下 → 水平停一下 → 一口气抬起来 → 落回水平 → 一直循环
//
// 关键点：起身过程中**不设中间关键帧**。编译器在每两个关键帧之间做 ease-in-out，
// 中间多放一个 curl 会让上身走到半路速度归零（看着像「抬一半停住、然后往下往上」）。
// 所以整个起身只用 lying → sit_up 一段，靠 1.2~1.6 的重复 lying 做「水平停顿」。
//
// 躺下：hips 后折 90°（躯干横躺、胸口朝上），髋沉到贴地高度；
//       双脚用 foot_l/r pin forward 钉在身前地面，膝盖由腿部 IK 自动屈起踩住地面。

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
  1.2: lying;          // 躺到水平
  1.6: lying;          // 在水平位置停 0.4 秒
  2.6: sit_up;         // 一口气抬到坐直（中间没有停顿的关键帧）
  3.6: lying;          // 落回水平
  loop 1.2..3.6;       // 之后一直循环「水平停顿 → 起 → 落」（2.4 秒一次）
}

main { situp; }
