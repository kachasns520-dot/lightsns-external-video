# LightSNS 外部视频模块（lightsns-external-video）

给 [LightSNS](https://lightsns.com/docs)（Rust 版，01972）用的外部视频 gadget 模块：在帖子/信息流中直接解析并播放 B站（bilibili）和 YouTube 链接，保留原有 MP4/M3U8 本地视频播放。包含电脑端（`lightsns-pc-gadget-external-video`）和移动端（`lightsns-mb-gadget-external-video`）两套模块，后端共用同一份 Rust/WASM 核心逻辑。

当前版本：**1.3.94**（manifest 版本）。

## 功能

- 发布/编辑外部视频帖时自动解析 B站、YouTube 链接，写入 `video_provider`、`video_external_id`、`video_embed_url` 等 meta；支持 `b23.tv` 短链、`youtu.be`、Shorts、直播、`?p=2` 分 P 等。
- 自动抓取 B站视频页 / YouTube oEmbed 的标题与封面，抓不到时回退默认封面，不影响播放。
- 前台通过模块 `resolve` 接口按帖子返回外部视频信息，前端挂载 B站/YouTube 原生 iframe 播放器。
- 详情接口、视频流接口、推荐接口统一清空外部视频的原生 `video_play_url`，避免原生播放器报错；页面上的普通 MP4/M3U8 视频完全不受影响。
- 移动端视频流：iframe 保持原样可交互；顶部保留 `.ls-external-video-swipe-strip` 滑动热区，用于上下切换视频（视频主体区域暂不支持滑动）。首次进入视频页（每个会话一次）会让顶部热区、右侧栏和底部区域闪烁三下，并显示「高亮区域可以上下滑动切换视频」提示；右侧框带上下箭头，底部显示「在这里上下滑」；滑走销毁后会自动重新挂载，不再出现底部锁头。
- iframe 加载失败或超过 12 秒未加载完成时显示「视频加载失败」兜底，可重新加载或打开原帖；播放器销毁时会取消 IntersectionObserver 观察并清理定时器。
- PC/移动端发布页的编辑设置槽显示外链与解析标题。

## 目录结构

```text
pc/gadget/lightsns-pc-gadget-external-video/       PC 模块成品（manifest / backend wasm / frontend / catalog）
mobile/gadget/lightsns-mb-gadget-external-video/   移动端模块成品
build/core/                                        共用 Rust 核心（解析、同步 meta、抓封面/标题、API 钩子）
build/pc/                                          PC wasm 包装 crate
build/mb/                                          移动端 wasm 包装 crate
```

## 安装

1. 把 `pc/gadget/lightsns-pc-gadget-external-video` 复制到 LightSNS 部署目录的 `module/pc/gadget/`；
2. 把 `mobile/gadget/lightsns-mb-gadget-external-video` 复制到 `module/mobile/gadget/`；
3. 在后台「模块」里启用两个外部视频模块，然后重启 `lightsns-supervisor`；
4. 确认前台页面加载 `frontend/module.js?v=<manifest 版本>`。

## 编译（可选）

需要 Rust 和 `wasm32-wasip2` target：

```bash
cd build/core && cargo build --release --target wasm32-wasip2
cd ../pc && cargo build --release --target wasm32-wasip2
cd ../mb && cargo build --release --target wasm32-wasip2
```

把对应的 `target/wasm32-wasip2/release/*.wasm` 复制为模块目录下的 `backend/module.wasm`；前端文件位于各模块 `frontend/`。

## 已知限制

- B站外链播放器在部分测试环境/无 Referer 环境下可能显示「视频链接失效」，这是 B站播放器自身行为；站点内正常网络一般可播放。
- 移动端视频流里，跨域 iframe 会接收落在视频主体上的触摸，外层收不到滑动事件；1.3.78 只在 iframe 顶部留了一条滑动热区，视频区主体暂时无法上下滑。
- 后续尝试过的全屏透明手势层、模式按钮、全屏弹层、滚动接力、视频小窗等方案均未作为当前版本保留；当前代码保持 1.3.78 的原始行为。
