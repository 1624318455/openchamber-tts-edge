# openchamber-tts-edge

OpenChamber 扩展：用 Edge TTS 朗读助手回复。

侧边栏点击「Edge 朗读」图标进入设置面板。朗读/停止在助手回复的 `•••` 菜单里，Work Status 面板中有常驻迷你播放器。

## 安装

OpenChamber → 设置 → 扩展 → 「文件夹、ZIP 或 URL」填入：

```
https://github.com/1624318455/openchamber-tts-edge.git
```

安装时批准：

- **运行本地服务**：合成进程在 OpenChamber 所在机器上运行，使用你的用户权限。
- **读取后台回复**：自动朗读需要每轮回复正文。
- **消息菜单动作**：在助手消息上显示「朗读这条」「停止朗读」。

设置保存在扩展数据目录，更新后保留，卸载时删除。

## 功能

- 24 个 Edge 音色（普通话、东北话、陕西话、台湾、粤语、英语、日语、韩语、法语、俄语）。
- 语速 / 音调 / 音量 / 播放倍速调节，改动即保存并有 toast 反馈；试听按钮有加载状态；一键恢复默认。
- **自动朗读**：面板里打开开关后，每轮助手回复结束自动朗读（sessionEvents + 回复正文）。
- 消息 `•••` 菜单：「朗读这条」「停止朗读」，后台执行，不打开面板。
- Work Status 常驻迷你播放器：状态、第 x/y 段进度、最近朗读文本、停止按钮。
- **连接池**：一条长驻 WSS socket 复用整段回复的所有句子，不再每句重新握手（移植自 dsh-plugin-tts 的 `EDGE_POOL_SRC`）。
- **渐进播放**：先合成 2 段预热并立刻开播，其余段落边播边合成；`ffplay` 从 stdin 流式拼接；面板/工作区显示「第 x/y 段 · 边播边合成」。
- **硬化分句**：URL、邮箱、小数（3.14）、版本号（v2.0.1）作为原子 token 保护，硬切滑到语义边界，末尾孤儿块合并。
- **音频缓存**：文本+音色+参数 sha256 为 key，磁盘 LRU（60 条 / 200 MB / 2 小时），重播不重新合成；service 提供 `/cache-info`、`/cache-clear`。
- 面板预览用 base64 文本通道，兼容不支持 panel/service 字节传输的 OpenChamber 版本。
- Markdown 清洗后朗读，保留链接文字。

## 边界

- 文本会发送给微软 Edge TTS 在线端点合成；不上传到本地第三方。
- 朗读声音在**运行 OpenChamber 的机器**上播放：`ffplay` 可用时流式播放；没有 `ffplay` 时回退 `afplay -r`，回退模式只能播放预热的前 2 段。远程实例会在服务器端出声。
- OpenChamber 自带的 Voice Mode 也提供消息播放按钮和浏览器 / OpenAI / Say 等引擎；本扩展的价值是 Edge 音色、连接池和自动朗读。
- 扩展 SDK 不提供“消息气泡下方按钮”插槽，因此朗读/停止放在消息 `•••` 菜单，Work Status 里提供常驻播放控制。
- 需要 Node.js 22+（OpenChamber 宿主运行时提供）。
- 其他 TTS 后端（RVC / Index-TTS2 / Breeze / CosyVoice / GPT-SoVITS / Google Cloud）尚未接入。
- 高亮跟随需要访问聊天 DOM，沙箱面板做不到，未实现。

## 开发

```sh
npm install
npm run build   # 生成 panel / background / status / service 的 IIFE 与自包含 JS（需提交）
npm run check   # 校验 manifest 与产物
npm test        # 模块契约测试 + service HTTP 契约测试（/speak 需要网络可用）
```

源码在 `src/`，`panel/main.js`、`background/main.js`、`status/main.js`、`service/main.js` 是 esbuild 产物。Edge worker 与连接池实现移植自 [dsh-plugin-tts](https://github.com/1624318455/dsh-plugin-tts) 的 `lib/index.mjs`（MIT），已改为扩展内本地服务。

## 许可

MIT
