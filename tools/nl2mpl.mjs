// nl2mpl.mjs —— 自然语言 → MPL → 校验 → （可选）直接播放
//
//   node tools/nl2mpl.mjs "做一个挥手打招呼的三秒动画" --out mpl/wave.mpl
//   node tools/nl2mpl.mjs "..." --api ollama --base http://127.0.0.1:11434 --model qwen2.5:7b --play
//   node tools/nl2mpl.mjs "..." --api openai --base https://api.openai.com/v1 --key sk-xxx --model gpt-4o-mini
//   node tools/nl2mpl.mjs --check mpl/burpee.mpl        # 只校验，不生成
//
// 设计：模型只负责产出 MPL 文本，语法/几何校验交给 mpl2stream 的 --dump（同一套解析器，
// 不会出现"两套规则"）。校验失败时把编译器原文错误回喂给模型重试，最多 --tries 次。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/* ------------------------------------------------------------------ 参数 */

const argv = process.argv.slice(2);
const arg = (k, d = null) => {
  const i = argv.indexOf('--' + k);
  return i < 0 ? d : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true);
};
const PROMPT = argv[0] && !argv[0].startsWith('--') ? argv[0] : null;
const CHECK = arg('check');
const OUT = arg('out');
const API = arg('api', 'ollama');
const BASE = arg('base', API === 'openai' ? 'https://api.openai.com/v1' : 'http://127.0.0.1:11434');
const KEY = arg('key', process.env.OPENAI_API_KEY || '');
const MODEL = arg('model', API === 'openai' ? 'gpt-4o-mini' : 'qwen2.5:7b');
const TRIES = Number(arg('tries', 3));
const PORT = Number(arg('port', 8765));
const PLAY = !!arg('play');
const SHOW = !!arg('show');

if (!PROMPT && !CHECK) {
  console.error('用法: node tools/nl2mpl.mjs "<自然语言描述>" [--out mpl/x.mpl] [--api ollama|openai] [--model m] [--tries 3] [--play]');
  console.error('      node tools/nl2mpl.mjs --check mpl/burpee.mpl');
  process.exit(1);
}

/* --------------------------------------------------------------- 提示词 */
/* 只写编译器真正支持的语法，别把 PoPo 的 MMD 词汇混进来。 */

const SYSTEM = `你是 MPL（Motion Pose Language）的编译器前端。把用户的中文动作描述翻译成 MPL 脚本，只输出脚本本身，不要解释、不要 Markdown 代码块。

MPL 语法（严格按此，没有别的语句）：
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

/* ------------------------------------------------------------ 模型调用 */

async function chat(messages) {
  if (API === 'openai') {
    const r = await fetch(BASE.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY },
      body: JSON.stringify({ model: MODEL, messages, temperature: 0.3 }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} ${await r.text()}`);
    const j = await r.json();
    return j.choices?.[0]?.message?.content ?? '';
  }
  const r = await fetch(BASE.replace(/\/$/, '') + '/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, stream: false, options: { temperature: 0.3 } }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${await r.text()}`);
  const j = await r.json();
  return j.message?.content ?? '';
}

/* --------------------------------------------------------------- 校验 */

function run(cmd, args) {
  return new Promise((res) => {
    const p = spawn(cmd, args, { cwd: process.cwd() });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => res({ code, out }));
    p.on('error', (e) => res({ code: -1, out: String(e) }));
  });
}

/** 用编译器的 --dump 校验：语法 + 几何可达性 */
async function validate(file) {
  const r = await run(process.execPath, ['tools/mpl2stream.mjs', '--file', file, '--dump', '--port', String(PORT)]);
  const offline = r.code !== 0 && /ECONNREFUSED|connect|WebSocket/i.test(r.out);
  if (offline) return { ok: true, warn: '模型未启动，只做了语法校验（几何可达性未检查）', raw: r.out };
  if (r.code !== 0) return { ok: false, err: r.out.slice(-1200) };

  const bad = [];
  for (const line of r.out.split(/\r?\n/)) {
    const m = line.match(/欠=(\d+)mm/);
    if (m && Number(m[1]) > 15) bad.push(line.trim());
    if (/reach=1\.0[1-9]/.test(line)) bad.push(line.trim());
  }
  if (bad.length) {
    return { ok: false, err: '以下关节够不到目标（欠得太多，说明姿势数值不合理）：\n' + bad.join('\n') };
  }
  return { ok: true, raw: r.out };
}

const strip = (t) =>
  String(t).replace(/^\s*```[a-zA-Z]*\s*/m, '').replace(/```\s*$/m, '').trim();

/* ------------------------------------------------------------------ 主流程 */

if (CHECK) {
  const v = await validate(CHECK);
  console.log(v.ok ? `[nl2mpl] OK ${CHECK}${v.warn ? '  · ' + v.warn : ''}` : `[nl2mpl] FAIL ${CHECK}\n${v.err}`);
  process.exit(v.ok ? 0 : 2);
}

const outFile = OUT || path.join('mpl', 'gen_' + Date.now() + '.mpl');
const messages = [
  { role: 'system', content: SYSTEM },
  { role: 'user', content: PROMPT },
];

let last = null;
for (let i = 1; i <= TRIES; i++) {
  process.stdout.write(`[nl2mpl] 第 ${i}/${TRIES} 次生成（${API}:${MODEL}）… `);
  let text;
  try {
    text = strip(await chat(messages));
  } catch (e) {
    console.log('调用失败');
    console.error(String(e.message || e));
    process.exit(1);
  }
  if (!/^@pose|^\/\//m.test(text)) {
    console.log('输出不像 MPL');
    last = '输出必须以 @pose 开头，不要任何解释文字或代码块标记。';
    messages.push({ role: 'assistant', content: text }, { role: 'user', content: last });
    continue;
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, text + '\n', 'utf8');
  const v = await validate(outFile);
  if (v.ok) {
    console.log('通过');
    console.log(`[nl2mpl] 已写入 ${outFile}${v.warn ? '  · ' + v.warn : ''}`);
    if (SHOW || !PLAY) console.log('\n' + text + '\n');
    if (PLAY) {
      const p = await run(process.execPath, ['tools/mpl2stream.mjs', '--file', outFile, '--play', '--fade', '0', '--port', String(PORT)]);
      console.log(p.out.trim());
    }
    process.exit(0);
  }
  console.log('校验失败');
  last = v.err;
  messages.push({ role: 'assistant', content: text },
    { role: 'user', content: '刚才的脚本没通过编译器校验，错误如下。请修正后重新输出完整脚本（只输出脚本）：\n' + last });
}

console.error(`[nl2mpl] ${TRIES} 次都失败，最后一份留在 ${outFile}\n${last}`);
process.exit(2);