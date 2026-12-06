// repeat_loop_test.mpl —— 验证 repeat / loop 两条时间轴指令
// 0.0 站 → 0.5 举手 → 1.5 举手（同一姿势，重复 3 次挥手）→ 2.5 站 → 2.8 起跳 →
// 3.3 起跳（同一姿势，之后无限循环）

@pose stand {
  hips bend forward 0; spine bend forward 0; chest bend forward 0; neck bend forward 0; head bend forward 0;
  arm_l sway down 52, bend forward 4; arm_r sway down 52, bend forward 4;
  elbow_l bend forward 10; elbow_r bend forward 10;
  leg_l bend forward 0; leg_r bend forward 0; knee_l bend backward 0; knee_r bend backward 0;
  ankle_l bend backward 0; ankle_r bend backward 0;
}

@pose wave_a {
  hips bend forward 0; spine bend forward 2; chest bend forward 2; neck bend forward 0; head bend backward 4;
  arm_l sway up 70, bend forward 6; arm_r sway down 52, bend forward 4;
  elbow_l bend forward 30; elbow_r bend forward 10;
  leg_l bend forward 0; leg_r bend forward 0; knee_l bend backward 0; knee_r bend backward 0;
  ankle_l bend backward 0; ankle_r bend backward 0;
}

@pose wave_b {
  hips bend forward 0; spine bend forward 2; chest bend forward 2; neck bend forward 0; head bend backward 4;
  arm_l sway up 70, bend forward 6, turn left 20; arm_r sway down 52, bend forward 4;
  elbow_l bend forward 30; elbow_r bend forward 10;
  leg_l bend forward 0; leg_r bend forward 0; knee_l bend backward 0; knee_r bend backward 0;
  ankle_l bend backward 0; ankle_r bend backward 0;
}

@pose crouch {
  hips move down 0.12, bend forward 8;
  spine bend forward 6; chest bend forward 4; neck bend forward 2; head bend forward 4;
  arm_l sway down 52, bend forward 16; arm_r sway down 52, bend forward 16;
  elbow_l bend forward 20; elbow_r bend forward 20;
  leg_l bend forward 26; leg_r bend forward 26; knee_l bend backward 48; knee_r bend backward 48;
  ankle_l bend forward 12; ankle_r bend forward 12;
}

@pose hop {
  ground off;
  hips move up 0.10, bend forward -4;
  spine bend backward 4; chest bend backward 3; neck bend backward 2; head bend backward 8;
  arm_l sway down 40, bend forward 6; arm_r sway down 40, bend forward 6;
  elbow_l bend forward 14; elbow_r bend forward 14;
  leg_l bend forward 6; leg_r bend forward 6; knee_l bend backward 10; knee_r bend backward 10;
  ankle_l bend forward 18; ankle_r bend forward 18;
}

@animation demo {
  0.0: stand;
  0.5: wave_a;
  0.8: wave_b;
  1.1: wave_a;
  1.4: wave_b;
  1.5: wave_a;
  repeat 0.5..1.5 3;
  2.5: stand;
  2.8: crouch;
  3.1: hop;
  3.3: crouch;
  loop 2.8..3.3;
}

main { demo; }