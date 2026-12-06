// mpl_spec.mjs —— MPL 语言规格的**唯一来源**
//
// 两个地方要用到同一段文字：
//   1. tools/nl2mpl.mjs  —— 喂给外部模型 / 打印 agent 简报
//   2. tool.yaml         —— 工具声明，给"调用本插件的 AI"看
// 改语法只改这里，然后跑 `node tools/mpl_doc.mjs` 把 tool.yaml 里那段重写一遍。
// `node tools/mpl_doc.mjs --check` 用于检查是否已同步（CI / 提交前可用）。

export const HEAD =
  '你是 MPL（Motion Pose Language）的编译器前端。把用户的中文动作描述翻译成 MPL 脚本，只输出脚本本身，不要解释、不要 Markdown 代码块。';

export const SPEC = `MPL 语法（严格按此，没有别的语句）：
@pose <名字> { <语句>; <语句>; }
@animation <名字> { <秒>: <pose名>; <秒>: <pose名>; }
main { <animation名>; }

语句形式：<骨骼> <动作> <方向> <数值>;
- 骨骼别名：hips, spine, chest, neck, head, shoulder_l/r, arm_l/r(上臂), elbow_l/r(前臂), wrist_l/r(手), leg_l/r(大腿), knee_l/r(小腿), ankle_l/r(脚), foot_l/r(同 ankle), toe_l/r, hand_l/r(同 wrist)
- 一段里换骨骼必须写骨骼名；同一骨骼的多个动作可以逗号连接，后续段可省略骨骼名
- 动作：bend（矢状面前后屈伸）、sway（冠状面外展/侧倾）、turn（绕竖轴转）、move（位移，只对 hips，单位米）、reset
- 方向：bend 用 forward/backward；sway 用 up/down/left/right；turn 用 left/right；move 用 up/down/forward/backward
- 独立指令：ground on / ground off（脚是否踩地，默认 on）
- 接触点钉定：foot_l pin backward <米>、wrist_l pin floor <米>（米 = 髋前方距离，手落地用 0.30~0.45）
- 角度单位是度，左右对称骨骼要分别写两行

必须遵守：
1. 角色绑定姿态是 T-pose，所以每个 pose 都要显式写手臂下垂角：arm_l sway down 52, bend forward 4;  arm_r 同理（举手则写 sway up 60~76）
2. 站姿/蹲姿不要写 hips move，编译器会自动反算髋高让脚踩地；只有腾空帧才 ground off + hips move up
3. 撑地姿势要写 hips move down（0.4~0.7）配合 wrist pin，让肩膀降到手臂够得着地面的高度
4. 时间轴第一个关键帧应是自然站姿，最后一帧回到站姿，总时长按用户要求
5. 数值要保守：关节角大多在 0~90 度，膝盖弯曲 0~120，别写超过 150 的数

示例（挥手 2.6 秒）：
@pose stand {
  hips bend forward 0; spine bend forward 0; chest bend forward 0; neck bend forward 0; head bend forward 0;
  arm_l sway down 52, bend forward 4; arm_r sway down 52, bend forward 4;
  elbow_l bend forward 10; elbow_r bend forward 10;
  leg_l bend forward 0; leg_r bend forward 0; knee_l bend backward 0; knee_r bend backward 0;
}
@pose wave_up {
  hips bend forward 0; spine bend forward 2; chest bend forward 2; neck bend forward 0; head bend backward 4;
  arm_l sway up 68, bend forward 6; arm_r sway down 52, bend forward 4;
  elbow_l bend forward 22; elbow_r bend forward 10;
  leg_l bend forward 0; leg_r bend forward 0; knee_l bend backward 0; knee_r bend backward 0;
}
@pose wave_side {
  hips bend forward 0; spine bend forward 2; chest bend forward 2; neck bend forward 0; head bend backward 4;
  arm_l sway up 68, bend forward 6, turn left 18; arm_r sway down 52, bend forward 4;
  elbow_l bend forward 22; elbow_r bend forward 10;
  leg_l bend forward 0; leg_r bend forward 0; knee_l bend backward 0; knee_r bend backward 0;
}
@animation wave {
  0.0: stand; 0.4: wave_up; 0.7: wave_side; 1.0: wave_up; 1.3: wave_side; 1.6: wave_up; 2.0: stand; 2.6: stand;
}
main { wave; }`;

/** 给外部模型的完整 system prompt */
export const SYSTEM = HEAD + '\n\n' + SPEC;