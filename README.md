# Desktop Pet Web

> **AgentCluster 插件**：本目录已按 Dify 最小插件规范接入，`manifest.yaml` / `tool.yaml` / `tool.py` 三件套齐全。
> 智能体调 `desktop_pet_web(action="launch")` 即拉起桌宠，`status` 查进程与桥，其余 action 直接驱动动作/表情/台词。
> 自包含：`node_modules`（含 electron.exe）已随目录落盘，不需要联网也不需要 npm install。
>
> 启动命令（等价于插件里的 launch）：
> ```
> cd /d "E:\appdata\AgentCluster\plugins\desktop_pet_web"
> set "PET_WS_PORT=8765" && set "PET_TCP_PORT=8766"
> node_modules\electron\dist\electron.exe . --no-sandbox
> ```
> 也可以直接双击 `启动桌宠.bat`。端口被占用时 tool.py 会自动挪到空闲端口，不会顶掉你自己开着的实例。

Web 引擎（Electron + three.js）实现的独立桌宠，按 Mate-Engine 的功能形态做，
但不碰 Mate-Engine 一个字节，也不带 Qwen 那套本地大模型。

AI 侧（AgentCluster）通过 WS/TCP 发送流式骨骼数据即可驱动它做动作、改表情、说话。

- 渲染：three.js r187 + `@pixiv/three-vrm` 3.6（VRM 0.x / 1.0 都吃）
- 窗口：透明、无边框、置顶、点击穿透（只在模型像素上拦截鼠标）
- 协议：`ws://127.0.0.1:8765` + 裸 TCP `127.0.0.1:8766`（JSON-lines），与 `model3d_control` 对齐
- 已验证：涂山小玉 1.02（VRM 1.0，600 骨骼）加载正常，流式通道、动作、表情、字幕全部返回 ok

## 启动

双击 `启动桌宠.bat`，或：

```bash
npm start
```

## 桌宠行为（对照 Mate-Engine）

| Mate-Engine | 这里的实现 |
| --- | --- |
| 右键头像 / M 打开设置 | 右键桌宠或按 M 唤出设置面板 |
| Avatar Size | 面板「角色大小」+ 滚轮直接缩放 |
| Animation Change Time | 面板「待机动作间隔」 |
| Animation Transition Time | 面板「动作过渡」 |
| FPS Limit | 面板「帧率上限」（15–144） |
| Avatar Always In Front | 面板「始终置顶」 |
| Head Follows Mouse | 面板「视线跟随鼠标」（头 ±45°/±30°，脖子 0.3 衰减，脊柱 ±15° 跟随、胸 0.8 / 上胸 0.6） |
| 拖动 / 摸头 | 左键拖动移动窗口；轻点一下 = 摸头（点头 + 眯眼笑） |
| Avatar Sway（拖拽摇摆） | 按光标速度做弹簧：2.6Hz、阻尼 0.35、最大 ±15°/±8°（原版 25°，这里收敛） |
| 触摸分区 | 5 个骨骼热区：头 / 脸 / 胸 / 左手 / 右手，进入即触发动作 + 表情 + 台词，各有冷却 |
| 撸头手势 | 停在头上转圈累计 540°，或来回蹭 ≥3 次并移动 0.45 世界单位，触发一次摸头 |
| 自动漫步 | 空闲时随机一段 250–550px、200px/s 左右走，桌面边自动停；被抓住立即停；起步前自动复位视角 |
| 中键转视角 | 以模型中心为轨道中心（对齐 model3d_control）：0.4°/px，右拖模型左转，pitch ±89°；面板「重置视角」或 `view.reset` 归位 |
| 待机动作 | 10 套程序化动作轮换：看四周 / 歪头 / 摆腰 / 深呼吸 / 点头 / 摇头 / 伸展 / 小跳 / 背手 / 抬头，外加耸肩 |
| 说话气泡 | `say` 命令，或在设置保存时给反馈；气泡跟随头部投影定位 |
| 启动动画 | 载入完成后自动 `greet`（前倾 + 笑） |

设置写在 `settings.json`（与 `config.json` 分开，一个是模型/端口，一个是用户偏好）。

## 协议

| 命令 | 说明 |
| --- | --- |
| `ping` | 连通性 |
| `sys.info` | 模型名、骨骼数、VRM 版本、当前动作、可用动作列表 |
| `bone.list` | 600 根真实骨骼 + 19 个人形别名 |
| `state.get` | 流状态、帧数、当前动作、设置快照 |
| `start_stream` | `{stream_data:{interval,params,values,repeat,fade_ms}}` |
| `append_frames` | `{values:[[...]], eof:false}` |
| `stop_stream` | 停止并回 rest |
| `action.list` / `action.play` | `{name:"greet"}`，动作名见下表 |
| `expression.set` / `expression.list` | 表情权重，0–1 |
| `say` | `{text:"…", duration_ms:4000}` 说话气泡 |
| `setting.get` / `setting.set` | 读写用户设置（会落盘并立即生效） |
| `walk.enable` | `{on:true/false}` 开关自动漫步 |
| `walk.now` | `{dir:-1\|1, pixels:400, speed:200}` 立刻走一段（也用于自检） |
| `region.list` / `touch.sim` | 触摸热区清单 / `{region:"head"}` 模拟触发某个热区 |
| `window.bounds` | 窗口与工作区矩形 |
| `view.get` / `view.set` / `view.reset` | 轨道视角查询 / 设置 `{yaw,pitch,zoom}` / 重置 |
| `sys.shutdown` | 退出 |

通道格式：`<骨名>.rotation.x|y|z`（角度）、`<骨名>.translation.*`、`<骨名>.scale.*`、`morph:<表情名>`。
骨名可写真实骨骼名，也可写人形别名（`head.rotation.y`）。

可用动作：`idle` `lookAround` `tiltHead` `nod` `shakeHead` `sway` `breatheDeep` `stretch` `pat` `greet` `bounce` `handsBack` `lookUp` `shrug`。

```json
{"cmd":"start_stream","stream_data":{
  "interval":40,
  "params":["head.rotation.y","head.rotation.z","morph:happy"],
  "values":[[20,5,0.5],[0,0,0],[-20,-5,0.5],[0,0,0]],
  "repeat":true,"fade_ms":200}}
```

## 自检

```bash
node test-client.js
```

依次跑 `ping → sys.info → bone.list → action.list → expression.list → setting.get → say → action.play → start_stream → state.get → stop_stream`。

## 目录

```
main.js            主进程：窗口、静态服务、设置读写、WS/TCP 桥、RPC 转发
preload.js         contextBridge，只暴露必要 API
renderer/index.html  importmap + 画布 + 设置面板 + 气泡
renderer/pet.js    three.js 舞台、VRM 加载、姿态合成、动作/待机大脑、交互
config.json        模型与窗口/端口
settings.json      用户偏好（自动生成）
test-client.js     协议自检
pet.log            运行日志（含渲染进程 console）
```

## 命中判定（为什么能点到）

不依赖 `Raycaster`：蒙皮网格 + 透明材质下 raycast 经常判不中，表现就是「模型看得见但点不到」。
现在改成**渲染后读 1 像素 alpha**：每帧在指针位置 `readPixels`，alpha > 8 才接管鼠标，
其余区域 `setIgnoreMouseEvents(true, {forward:true})` 完全穿透。

调试用 `hit.probe`（`{x:0.5,y:0.4}` 归一化坐标）返回该点的 `alpha` / `hit` / 当前 `ignoring`，
可以快速确认桌宠哪块区域可点。

## 已知限制

- `speak`（TTS + 口型）还没接，目前只有 `say` 字幕；下一步做
- 动作是程序化姿态（头/颈/胸/腰），没有手臂大动作 —— 不同模型手臂轴向不一致，容易炸模，等做「轴向标定」再加
- 本机 Electron 默认 userData 路径会让 Chromium 直接崩，代码里已强制指到 `./userdata`，不要删
- `--no-sandbox` 是这台机器的必要参数（不带就静默退出）
- 窗口坐在别的窗口标题栏上（Mate-Engine 的 window sitting）还没做，需要 Win32 前台窗口几何，属于下一步