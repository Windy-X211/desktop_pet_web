# 穿模审计 · 镇海

- `E:\vrm模型\镇海_20261205_001\镇海.vrm`
- VRM 1 · 骨骼 522 · 蒙皮网格 29 · 耗时 16.5s
- springBone：224 关节 / 51 链 / **158 碰撞体**
- 布料顶点：发 16336 / 裙 37163 / 其他 7030

## 链条 → 挂载的碰撞体部位

| 链 | 关节数 | 碰撞体组 | 覆盖部位 |
| --- | --- | --- | --- |
| hairA2 | 1 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairB3 | 1 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairC4 | 1 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairD1 | 1 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairE1 | 5 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairF1 | 5 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairG1 | 4 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairH2 | 1 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairI3 | 1 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairJ4 | 1 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairL4 | 1 | 1 | chest,head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,spine,右手捩,右腕捩,左手捩,左腕捩 |
| hairN4 | 1 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairO4 | 1 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairP4 | 1 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| hairQ4 | 1 | 1 | head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,liusu_A1,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,右手捩,右腕捩,左手捩,左腕捩 |
| liusu_B1 | 5 | 1 | chest,hairB2,hairI2,hairK4,hairK5,hairL3,hairM4,hairM5,head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,spine,右手捩,右腕捩,左手捩,左腕捩 |
| liusu_C1 | 5 | 1 | chest,hairB2,hairI2,hairK4,hairK5,hairL3,hairM4,hairM5,head,hips,leftFoot,leftHand,leftLowerLeg,leftShoulder,leftUpperLeg,neck,rightFoot,rightHand,rightLowerLeg,rightShoulder,rightUpperLeg,spine,右手捩,右腕捩,左手捩,左腕捩 |

## 姿态 × 穿透（uncovered=该部位没挂到这条链上；covered=挂了仍穿）

| 姿态 | 裙穿透 | 最深 | 主穿部位 | 未覆盖/已覆盖 | 发穿透 | 最深 | 主穿部位 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| rest 静息 | 18.7% (6968) | 10.2cm | rightUpperLeg | 6100/868 | 0% (2) | 0.5cm | head |
| walk 行走前摆45° | 27.5% (10202) | 10.8cm | leftUpperLeg | 8146/2056 | 0% (2) | 0.5cm | head |
| sit 屈髋90°直腿 | 46.1% (17121) | 7.5cm | leftUpperLeg | 16363/758 | 0% (2) | 0.5cm | head |
| sit 屈髋+屈膝90° | 46.1% (17121) | 7.5cm | leftUpperLeg | 16363/758 | 0% (2) | 0.5cm | head |
| cross 双腿内收交叉 | 24.7% (9172) | 10.7cm | leftUpperLeg | 8216/956 | 0% (2) | 0.5cm | head |
| kneeUp 高抬膝110° | 48.4% (17980) | 10.2cm | leftUpperLeg | 17248/732 | 0% (2) | 0.5cm | head |
| armsCross 双臂抱胸 | 18.7% (6968) | 10.2cm | rightUpperLeg | 6100/868 | 0% (2) | 0.5cm | head |
| headDown 低头35°+转头40° | 17.3% (6443) | 10.2cm | leftUpperLeg | 5575/868 | 0% (2) | 0.5cm | head |
| twist 扭转30°+屈髋60° | 23.4% (8694) | 10.9cm | rightUpperLeg | 6239/2455 | 0% (2) | 0.5cm | head |