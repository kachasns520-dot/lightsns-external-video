# LightSNS 外部视频模块（lightsns-external-video）

给 [LightSNS](https://lightsns.com/docs)（Rust 版，01972）用的外部视频 gadget 模块：在帖子/信息流中直接解析并播放 B站（bilibili）和 YouTube 链接，保留原有 MP4/M3U8 本地视频播放。包含电脑端（`lightsns-pc-gadget-external-video`）和移动端（`lightsns-mb-gadget-external-video`）两套模块，后端共用同一份 Rust/WASM 核心逻辑。

当前版本：**1.3.89**（manifest 版本）。

## 功能

- 发布/编辑外部视频帖时自动解析 B站、YouTube 链接，写入 `video_provider`、`video_external_id`、`video_embed_url` 等 meta；支持 `b23.tv` 短链、`youtu.be`、Shorts、直播、`?p=2` 分 P 等。
- 自动抓取 B站视频页 / YouTube oEmbed 的标题与封面，抓不到时回退默认封面，不影响播放。
- 前台通过模块 `resolve` 接口按帖子返回外部视频信息，前端挂载 B站/YouTube 原生 iframe 播放器。
- 详情接口、视频流接口、推荐接口统一清空外部视频的原生 `video_play_url`，避免原生播放器报错；页面上的普通 MP4/M3U8 视频完全不受影响。
- 移动端视频流：播放器只占视频画面那一块（横屏 16:9，竖屏最多约七成屏幕高，居中显示），屏幕其余区域交回 LightSNS 原生滑动；iframe 保持原样可交互，外层仍套纵向滚动容器，Chrome 内核下在视频画面上拖动也能靠滚动接力切换上下条（详见下方限制）。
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
- 移动端视频流里，iframe 上拖动是否能被外层接收取决于浏览器和播放器是否拦截触摸：
  - 视频画面外的区域（横屏视频上下黑边、竖屏视频上下留白、右侧操作栏等）始终走 LightSNS 原生滑动，所有浏览器都可上下滑；
  - Chrome / Android Chrome 内核下，视频画面内拖动也支持滚动接力；
  - iOS Safari 不会把 iframe 上的拖动滚动传给父容器，需要在视频画面外的区域上下滑；
  - 播放器自身拦截触摸时（部分播放器播放中）同样需要在视频外滑动。
  需要全平台在视频画面上任意位置都能滑时，只能在「遮挡 iframe 的手势层 + 接口控制播放」和「把 iframe 限制在视频画面内、外围留给原生滑动」之间取舍。
- 核心 `video-feed-core.js` 的资源带长期缓存（`immutable`），模块侧不依赖修改核心脚本；切换使用 `.ls-vf-slider` 上的等效触摸事件驱动核心原有 `_slideNext/_slidePrev`。
