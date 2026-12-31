/**
 * LightSNS 外部视频 · gadget 前端粘合层 v2（Rust/WASM 版）
 *
 * 相比 v1 补回老模块 feed-player 系列的生命周期语义：
 *  - 挂载用「覆盖层」而不是清空容器：封面留在文档流里撑住高度，挂载不再改变卡片高度；
 *  - 滚出视口的播放器立即销毁（交叉观察器），不再滑过去还在放；
 *  - SPA 路由变化 / 页面隐藏时销毁全部播放器，离开 video 页不会继续出声；
 *  - 原生视频流会复用 slot 元素装别的帖子：跟踪每个容器的 post_id，变了就销毁重来；
 *  - 移动视频页在 iframe 顶部留一条滑动热区，上下滑屏切换不被 iframe 吃掉。
 *
 * PC 与移动端共用本文件，平台从 script 地址里识别。
 */
(function (window, document) {
    'use strict';

    // 评论工具栏扩展位会把本脚本带进很多页面，防重入。
    if (window.__lightsnsExternalVideoGlue) {
        return;
    }
    window.__lightsnsExternalVideoGlue = true;

    // jQuery 全局求值时 document.currentScript 为空，回落到按 src 找 script 标签。
    var scriptUrl = '';
    if (document.currentScript && document.currentScript.src) {
        scriptUrl = document.currentScript.src;
    } else {
        var tag = document.querySelector('script[src*="external-video/frontend/module.js"]');
        if (tag) scriptUrl = tag.src;
    }
    // 只取路径部分：站点 canonical 地址与当前访问地址可能不同（多域名/IP 直连），
    // 跨域 fetch 会被 CORS 拦掉，同源相对路径永远安全。
    var moduleBase = '';
    if (scriptUrl) {
        try {
            moduleBase = new URL(scriptUrl).pathname
                .replace(/\/frontend\/module\.js$/, '/');
        } catch (e) {
            moduleBase = '';
        }
    }
    if (!moduleBase) {
        // 最终回落：按平台写死的 canonical 路径（部署时区分 pc/mobile）。
        moduleBase = '/module/mobile/gadget/lightsns-mb-gadget-external-video/'; // __PLATFORM_BASE__
    }
    var isMobile = moduleBase.indexOf('/module/mobile/') !== -1;

    // ---------------------------------------------------------------
    // resolve 批量查询（去抖合并，结果缓存）
    // ---------------------------------------------------------------

    var cache = {};            // post_id -> item|null（null = 已确认非外部视频）
    var queue = [];
    var waiters = {};
    var timer = null;

    function request(url, data) {
        if (window.LS && typeof window.LS.request === 'function') {
            return window.LS.request(url, data, { api_type: 'full' });
        }
        return fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            body: new URLSearchParams(data || {})
        }).then(function (r) { return r.json(); });
    }

    function flush() {
        timer = null;
        if (!queue.length) return;
        var ids = queue.splice(0, 50);
        request(moduleBase + 'resolve', { post_ids: ids.join(',') })
            .then(function (res) {
                var items = res && res.code === 1 && res.data && res.data.items;
                items = Array.isArray(items) ? items : [];
                var seen = {};
                items.forEach(function (item) {
                    var id = String(item.post_id || '');
                    seen[id] = true;
                    cache[id] = item;
                    (waiters[id] || []).forEach(function (cb) { cb(item); });
                    delete waiters[id];
                });
                ids.forEach(function (id) {
                    var key = String(id);
                    if (!seen[key]) {
                        cache[key] = null;
                        (waiters[key] || []).forEach(function (cb) { cb(null); });
                        delete waiters[key];
                    }
                });
            })
            .catch(function () {
                ids.forEach(function (id) {
                    var key = String(id);
                    (waiters[key] || []).forEach(function (cb) { cb(null); });
                    delete waiters[key];
                });
            });
    }

    function resolvePost(postId, cb) {
        var key = String(postId);
        if (key in cache) {
            cb(cache[key]);
            return;
        }
        (waiters[key] = waiters[key] || []).push(cb);
        if (queue.indexOf(postId) === -1) queue.push(postId);
        if (!timer) timer = window.setTimeout(flush, 60);
    }

    // ---------------------------------------------------------------
    // 播放器挂载 / 销毁
    // ---------------------------------------------------------------

    var mounted = []; // [{container, frame, overlay, strip, hidden[]}]

    function embedUrl(url, autoplay) {
        if (!url) return url;
        var out = String(url);
        function add(pair) {
            var name = pair.split('=')[0] + '=';
            if (out.indexOf(name) === -1) {
                out += (out.indexOf('?') === -1 ? '?' : '&') + pair;
            }
        }
        if (out.indexOf('youtube') !== -1) add('playsinline=1');
        if (autoplay) add('autoplay=1');
        return out;
    }

    function createFrame(item) {
        var frame = document.createElement('iframe');
        frame.className = 'ls-external-video-frame';
        frame.title = item.video_embed_title || '视频播放器';
        frame.loading = 'lazy';
        frame.allowFullscreen = true;
        frame.referrerPolicy = 'strict-origin-when-cross-origin';
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
        frame.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture; fullscreen');
        frame.src = embedUrl(item.video_embed_url, false);
        return frame;
    }

    function addJumpButton(overlay, item) {
        if (!item.video_external_jump_url) return;
        var link = document.createElement('a');
        link.className = 'ls-external-video-jump';
        link.href = item.video_external_jump_url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer nofollow';
        link.textContent = '原帖';
        link.addEventListener('click', function (e) { e.stopPropagation(); });
        overlay.appendChild(link);
    }

    function isMounted(container) {
        for (var i = 0; i < mounted.length; i += 1) {
            if (mounted[i].container === container) {
                // 宿主重画容器内容后覆盖层会随之消失，这时允许重新挂载。
                if (mounted[i].overlay && mounted[i].overlay.isConnected) return true;
                unmountPlayer(container);
                return false;
            }
        }
        return false;
    }

    function driveVideoFeed(container, dir) {
        var vf = container.closest('.ls-vf-container');
        if (!vf) return;
        // 新版核心直接带实例方法；老核心（浏览器缓存了旧 core JS）没有，
        // 就向 slider 派发一次触摸滑动，走核心自己的切条逻辑。
        var inst = vf._vfInst;
        if (inst) {
            if (dir > 0) inst.slideNext(); else inst.slidePrev();
            return;
        }
        var slider = vf.querySelector('.ls-vf-slider');
        if (!slider || typeof window.Touch !== 'function' || typeof window.TouchEvent !== 'function') return;
        var rect = slider.getBoundingClientRect();
        var x = rect.left + rect.width / 2;
        var y = rect.top + rect.height / 2;
        var from = dir > 0 ? y + 120 : y - 120;
        var to = dir > 0 ? y - 120 : y + 120;
        var makeTouch = function (yy) {
            return new window.Touch({
                identifier: 1, target: slider, clientX: x, clientY: yy,
                pageX: x, pageY: yy, screenX: x, screenY: yy,
                radiusX: 1, radiusY: 1, force: 1
            });
        };
        try {
            var t0 = makeTouch(from), t1 = makeTouch(to);
            slider.dispatchEvent(new window.TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [t0], targetTouches: [t0], changedTouches: [t0] }));
            slider.dispatchEvent(new window.TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [t1], targetTouches: [t1], changedTouches: [t1] }));
            slider.dispatchEvent(new window.TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [t1] }));
        } catch (e) {}
    }

    function mountPlayer(container, item) {
        if (!container || isMounted(container)) return;
        container.classList.add('ls-external-video-active');

        // 容器没有可用高度时给 16:9，防止挂载后卡片高度塌掉/变化。
        if (container.clientHeight < 50) {
            container.style.aspectRatio = '16 / 9';
        }

        // 只藏原生媒体与播放按钮，封面留在文档流里继续撑高度。
        var hidden = [];
        Array.prototype.slice.call(container.children).forEach(function (child) {
            var tag = child.tagName;
            if (tag === 'VIDEO' || child.classList.contains('ls-play-btn')) {
                hidden.push([child, child.style.display]);
                child.style.display = 'none';
            }
        });

        var overlay = document.createElement('div');
        overlay.className = 'ls-external-video-overlay';

        var frame = createFrame(item);
        overlay.appendChild(frame);
        addJumpButton(overlay, item);

        var mobileVideoFeed = isMobile && container.classList.contains('ls-vf-player');
        var cleanup = null;

        if (mobileVideoFeed) {
            // 移动视频流：播放器只占视频画面那一块（横屏 16:9，竖屏最多七成高），
            // 屏幕其余区域透传给外层，继续走 LightSNS 原来的滑动。iframe 外面仍套
            // 可纵向滚动容器：Chrome 内核下在视频画面上拖动也能靠滚动接力切条。
            overlay.classList.add('ls-external-video-overlay-mobile');

            var box = document.createElement('div');
            box.className = 'ls-external-video-box';
            var scroller = document.createElement('div');
            scroller.className = 'ls-external-video-scroller';
            var scrollBody = document.createElement('div');
            scrollBody.className = 'ls-external-video-scroll-body';
            overlay.removeChild(frame);
            scrollBody.appendChild(frame);
            scroller.appendChild(scrollBody);
            box.appendChild(scroller);
            overlay.appendChild(box);

            var accum = 0, lastTop = 0, home = 0, lockedUntil = 0, resetting = false;
            var resetHome = function () {
                home = Math.round(scroller.clientHeight / 2);
                resetting = true;
                scroller.scrollTop = home;
                resetting = false;
                lastTop = home;
                accum = 0;
            };
            var ratioFor = function () {
                var iw = parseFloat(item.video_width || 0), ih = parseFloat(item.video_height || 0);
                if (iw > 0 && ih > 0) return Math.max(0.3, Math.min(3, iw / ih));
                var img = container.querySelector('img');
                if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
                    var r = img.naturalWidth / img.naturalHeight;
                    if (r < 0.8) return r;
                }
                return 16 / 9;
            };
            var layoutBox = function () {
                if (!box.isConnected) return;
                var cw = container.clientWidth, ch = container.clientHeight;
                if (!cw || !ch) return;
                var ratio = ratioFor();
                var w = cw, h = Math.round(w / ratio);
                var maxH = Math.round(ch * 0.7);
                if (h > maxH) { h = maxH; w = Math.round(h * ratio); }
                if (w > cw) { w = cw; h = Math.round(w / ratio); }
                box.style.width = w + 'px';
                box.style.height = h + 'px';
                box.style.left = Math.round((cw - w) / 2) + 'px';
                box.style.top = Math.round((ch - h) / 2) + 'px';
                resetHome();
            };
            layoutBox();
            requestAnimationFrame(layoutBox);
            var coverImg = container.querySelector('img');
            if (coverImg && !coverImg.complete) {
                coverImg.addEventListener('load', layoutBox, { once: true });
            }
            window.addEventListener('resize', layoutBox);
            cleanup = function () { window.removeEventListener('resize', layoutBox); };

            scroller.addEventListener('scroll', function () {
                var top = scroller.scrollTop;
                if (resetting) { lastTop = top; return; }
                if (!home) resetHome();
                accum += top - lastTop;
                lastTop = top;
                var now = Date.now();
                if (now < lockedUntil) {
                    if (top !== home) {
                        resetting = true;
                        scroller.scrollTop = home;
                        resetting = false;
                        lastTop = home;
                        accum = 0;
                    }
                    return;
                }
                if (Math.abs(accum) < 50) return;
                var dir = accum > 0 ? 1 : -1;
                accum = 0;
                lockedUntil = now + 420;
                resetting = true;
                scroller.scrollTop = home;
                resetting = false;
                lastTop = home;
                driveVideoFeed(container, dir);
            }, { passive: true });
        }

        container.appendChild(overlay);
        mounted.push({ container: container, overlay: overlay, hidden: hidden, cleanup: cleanup });
        watchVisibility(container);
    }

    function unmountPlayer(container) {
        for (var i = 0; i < mounted.length; i += 1) {
            var entry = mounted[i];
            if (entry.container !== container) continue;
            mounted.splice(i, 1);
            if (entry.cleanup) entry.cleanup();
            if (entry.overlay && entry.overlay.parentNode) {
                entry.overlay.parentNode.removeChild(entry.overlay);
            }
            entry.hidden.forEach(function (pair) {
                pair[0].style.display = pair[1];
            });
            container.classList.remove('ls-external-video-active');
            container.style.aspectRatio = '';
            // 清掉已挂载标记：滚回视口 / slot 复用时还能重新挂载。
            container.removeAttribute('data-lsev-post-id');
            container._lsevItem = null;
            return;
        }
    }

    function unmountAll() {
        while (mounted.length) {
            unmountPlayer(mounted[0].container);
        }
    }

    // 滚出视口即销毁（信息流与视频流同样规则）。
    var visibilityObserver = null;
    if ('IntersectionObserver' in window) {
        visibilityObserver = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (entry.intersectionRatio < 0.1) {
                    unmountPlayer(entry.target);
                } else if (!isMounted(entry.target)) {
                    enhancePlayerContainer(entry.target);
                }
            });
        }, { threshold: [0, 0.1] });
    }

    function watchVisibility(container) {
        if (visibilityObserver) visibilityObserver.observe(container);
    }

    // 页面隐藏 / SPA 路由变化：全部销毁，离开 video 页不再出声。
    window.addEventListener('pagehide', unmountAll);
    document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden') unmountAll();
    });
    var lastPath = window.location.pathname;
    window.setInterval(function () {
        if (window.location.pathname !== lastPath) {
            lastPath = window.location.pathname;
            unmountAll();
        }
    }, 500);

    // ---------------------------------------------------------------
    // 信息流卡片：.ls-post-item[data-type="video"] .ls-post-video
    // ---------------------------------------------------------------

    function applyCardCover(box, cover) {
        if (!cover) return;
        var img = box.querySelector('.ls-video-cover');
        if (img && img.getAttribute('src') !== cover) {
            img.setAttribute('src', cover);
        }
        var blur = box.querySelector('.ls-video-blur');
        if (blur && blur.getAttribute('src') !== cover) {
            blur.setAttribute('src', cover);
        }
    }

    function enhanceCard(card) {
        if (!card || card.getAttribute('data-lsev-seen') === '1') return;
        card.setAttribute('data-lsev-seen', '1');
        var postId = card.getAttribute('data-post-id');
        if (!postId) return;
        var box = card.querySelector('.ls-post-video');
        if (!box) return;

        // 锁定/付费卡片交回原生权限流程，不拦截按钮。
        if (card.classList.contains('ls-has-power')) return;

        // 封面缺失时才立即解析；封面正常的话等点击再解析，省掉每张卡片一次请求。
        var coverImg = box.querySelector('.ls-video-cover');
        if (!coverImg || !coverImg.getAttribute('src')) {
            resolvePost(postId, function (item) {
                if (!item || !item.external || item.can_play === false) return;
                applyCardCover(box, item.cover);
            });
        }

        box.addEventListener('click', function (e) {
            if (isMounted(box)) return;
            if (e.target.closest('.ls-external-video-jump')) return;
            if (e.target.closest('.ls-post-power-mask,.ls-power-card,.ls-power-card-btn')) return;
            e.preventDefault();
            e.stopPropagation();
            if (box.getAttribute('data-lsev-busy') === '1') return;
            box.setAttribute('data-lsev-busy', '1');
            var goNative = function () {
                var link = card.getAttribute('data-link') || '';
                if (link) window.location.href = link;
            };
            resolvePost(postId, function (item) {
                box.removeAttribute('data-lsev-busy');
                if (item && item.external && item.can_play !== false) {
                    applyCardCover(box, item.cover);
                    mountPlayer(box, item);
                } else {
                    goNative();
                }
            });
        }, true);
    }

    // ---------------------------------------------------------------
    // 详情页 / 移动视频流：.vd-player（PC）、.ls-vf-player（移动）
    // 原生视频流会复用 slot 装新帖子：按容器记 post_id，变了销毁重来。
    // ---------------------------------------------------------------

    function pageVideoPostId() {
        var m = window.location.pathname.match(/\/video\/(\d+)\/?$/);
        return m ? m[1] : '';
    }

    function containerPostId(container) {
        var holder = container.closest('[data-post-id]');
        var id = holder ? holder.getAttribute('data-post-id') : '';
        if (!id) {
            var vholder = container.closest('[data-vid]');
            if (vholder) id = vholder.getAttribute('data-vid') || '';
        }
        if (!id && window.route && window.route.post_id) {
            id = String(window.route.post_id);
        }
        return id || pageVideoPostId();
    }

    function enhancePlayerContainer(container) {
        if (!container) return;
        // 不在视口里的 slot 先不挂（滑进视口后由观察器 / 周期扫描接手）。
        var rect = container.getBoundingClientRect();
        var vh = window.innerHeight || document.documentElement.clientHeight || 0;
        if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.top >= vh) return;
        var postId = containerPostId(container);
        if (!postId) return;

        // slot 复用检测：post_id 变了，先销毁旧播放器。
        var seen = container.getAttribute('data-lsev-post-id');
        if (seen && seen !== postId) {
            unmountPlayer(container);
            seen = '';
        }
        if (seen === postId && isMounted(container)) return;
        container.setAttribute('data-lsev-post-id', postId);

        resolvePost(postId, function (item) {
            if (!item || !item.external || item.can_play === false) return;
            // 回调到达时 slot 可能又换了帖子，再核一次。
            if (container.getAttribute('data-lsev-post-id') !== postId) return;
            if (item.cover) {
                var img = container.querySelector('img');
                if (img && img.getAttribute('src') !== item.cover) {
                    img.setAttribute('src', item.cover);
                }
                var vitem = container.closest('.vd-video-item');
                if (vitem) {
                    var bg = vitem.querySelector('.vd-bg img');
                    if (bg && bg.getAttribute('src') !== item.cover) {
                        bg.setAttribute('src', item.cover);
                    }
                }
                var video = container.querySelector('video[poster]');
                if (video && video.getAttribute('poster') !== item.cover) {
                    video.setAttribute('poster', item.cover);
                }
            }
            mountPlayer(container, item);
        });
    }

    function scan(root) {
        if (!root || !root.querySelectorAll) return;
        Array.prototype.forEach.call(
            root.querySelectorAll('.ls-post-item[data-type="video"]'),
            enhanceCard
        );
        if (root.nodeType === 1 && root.matches('.ls-post-item[data-type="video"]')) {
            enhanceCard(root);
        }
        Array.prototype.forEach.call(
            root.querySelectorAll('.vd-player, .ls-vf-player'),
            enhancePlayerContainer
        );
        if (root.nodeType === 1 && root.matches('.vd-player, .ls-vf-player')) {
            enhancePlayerContainer(root);
        }
    }

    scan(document.documentElement);
    if (window.MutationObserver && document.documentElement) {
        var observer = new MutationObserver(function (mutations) {
            for (var i = 0; i < mutations.length; i += 1) {
                var added = mutations[i].addedNodes;
                for (var j = 0; j < added.length; j += 1) {
                    if (added[j].nodeType === 1 || added[j].nodeType === 9) {
                        scan(added[j]);
                    }
                }
                // slot 复用时 post_id 属性变化不靠加节点，靠属性变化，周期扫兜底。
            }
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
        // 属性变化（data-post-id 改写）与漏网的 slot 复用：轻量周期重扫。
        window.setInterval(function () { scan(document.documentElement); }, 1500);
    }
}(window, document));
