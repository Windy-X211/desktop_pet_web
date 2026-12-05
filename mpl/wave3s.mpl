// wave3s.mpl —— 3 秒「抬手挥手打招呼 + 轻点头」（agent 模式产出，用来验证 AI 自己写 MPL 这条路）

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

// 抬手：左臂举到头侧，前臂向上折起
@pose raise {
  hips bend forward 0;
  spine bend forward 0;
  chest turn left 4;
  neck bend forward 0;
  head turn left 6, bend backward 4;
  arm_l sway up 74, bend forward 10;
  arm_r sway down 52, bend forward 4;
  elbow_l bend forward 52;
  elbow_r bend forward 10;
  leg_l bend forward 0;
  leg_r bend forward 0;
  knee_l bend backward 0;
  knee_r bend backward 0;
  ankle_l bend backward 0;
  ankle_r bend backward 0;
}

// 挥出去
@pose wave_out {
  hips bend forward 0;
  spine bend forward 0;
  chest turn left 4;
  neck bend forward 0;
  head turn left 6, bend backward 4;
  arm_l sway up 74, bend forward 4;
  arm_r sway down 52, bend forward 4;
  elbow_l bend forward 26;
  elbow_r bend forward 10;
  leg_l bend forward 0;
  leg_r bend forward 0;
  knee_l bend backward 0;
  knee_r bend backward 0;
  ankle_l bend backward 0;
  ankle_r bend backward 0;
}

// 收回来
@pose wave_in {
  hips bend forward 0;
  spine bend forward 0;
  chest turn left 4;
  neck bend forward 0;
  head turn left 6, bend backward 2;
  arm_l sway up 74, bend forward 16;
  arm_r sway down 52, bend forward 4;
  elbow_l bend forward 66;
  elbow_r bend forward 10;
  leg_l bend forward 0;
  leg_r bend forward 0;
  knee_l bend backward 0;
  knee_r bend backward 0;
  ankle_l bend backward 0;
  ankle_r bend backward 0;
}

// 收手 + 低头点一下
@pose nod {
  hips bend forward 0;
  spine bend forward 2;
  chest bend forward 2;
  neck bend forward 8;
  head bend forward 10;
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

@animation wave {
  0.00: stand;
  0.50: raise;
  0.75: wave_out;
  1.00: wave_in;
  1.25: wave_out;
  1.50: wave_in;
  1.75: raise;
  2.20: nod;
  2.45: stand;
}

main { wave; }