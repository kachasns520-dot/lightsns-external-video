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

    function createFrame(item) {
        var frame = document.createElement('iframe');
        frame.className = 'ls-external-video-frame';
        frame.title = item.video_embed_title || '视频播放器';
        frame.loading = 'lazy';
        frame.allowFullscreen = true;
        frame.referrerPolicy = 'strict-origin-when-cross-origin';
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
        frame.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture; fullscreen');
        frame.src = item.video_embed_url;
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
        var entry = { container: container, overlay: overlay, hidden: hidden, loadTimer: null };

        // 加载失败/超时兜底：显示重新加载/打开原帖，避免一直露着底层锁头或空白。
        var fallbackUrl = '';
        if (item.video_external_jump_url) {
            fallbackUrl = item.video_external_jump_url;
        } else if (item.video_external_id) {
            if (item.provider === 'youtube') {
                fallbackUrl = 'https://www.youtube.com/watch?v=' + encodeURIComponent(item.video_external_id);
            } else if (item.provider === 'bilibili') {
                fallbackUrl = 'https://www.bilibili.com/video/' + encodeURIComponent(item.video_external_id);
                var page = parseInt(item.video_external_page || 1, 10);
                if (page > 1) fallbackUrl += '?p=' + page;
            }
        }
        var fallback = document.createElement('div');
        fallback.className = 'ls-external-video-fallback';
        fallback.innerHTML = '<div class="ls-external-video-fallback-box"><div class="ls-external-video-fallback-text">视频加载失败</div><div class="ls-external-video-fallback-actions"><button type="button" class="ls-external-video-fallback-btn ls-external-video-fallback-retry">重新加载</button><button type="button" class="ls-external-video-fallback-btn ls-external-video-fallback-open">打开原帖</button></div></div>';
        overlay.appendChild(fallback);
        var btnRetry = fallback.querySelector('.ls-external-video-fallback-retry');
        var btnOpen = fallback.querySelector('.ls-external-video-fallback-open');
        if (!fallbackUrl) btnOpen.style.display = 'none';
        var showFallback = function () { fallback.classList.add('is-show'); };
        var hideFallback = function () { fallback.classList.remove('is-show'); };
        var frameLoaded = false;
        var armLoadTimer = function () {
            if (entry.loadTimer) window.clearTimeout(entry.loadTimer);
            entry.loadTimer = window.setTimeout(function () {
                entry.loadTimer = null;
                if (frameLoaded || !overlay.isConnected) return;
                var r = container.getBoundingClientRect();
                var vh = window.innerHeight || document.documentElement.clientHeight || 0;
                if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh) showFallback();
            }, 12000);
        };
        frame.addEventListener('load', function () {
            frameLoaded = true;
            if (entry.loadTimer) { window.clearTimeout(entry.loadTimer); entry.loadTimer = null; }
            hideFallback();
        });
        frame.addEventListener('error', function () {
            frameLoaded = true;
            if (entry.loadTimer) { window.clearTimeout(entry.loadTimer); entry.loadTimer = null; }
            showFallback();
        });
        var retry = function (e) {
            if (e) { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); }
            hideFallback();
            frameLoaded = false;
            frame.removeAttribute('src');
            frame.setAttribute('src', item.video_embed_url);
            armLoadTimer();
        };
        var openPage = function (e) {
            if (e) { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); }
            if (!fallbackUrl) return;
            window.open(fallbackUrl, '_blank', 'noopener,noreferrer');
        };
        var bindButton = function (btn, fn) {
            var lastTouch = 0;
            btn.addEventListener('touchend', function (e) { lastTouch = Date.now(); fn(e); }, { passive: false });
            btn.addEventListener('click', function (e) { if (Date.now() - lastTouch < 700) return; fn(e); });
        };
        bindButton(btnRetry, retry);
        bindButton(btnOpen, openPage);
        if (item.video_embed_url) armLoadTimer();

        // 移动视频流：iframe 会吃掉滑屏手势，顶部留一条透明热区让原生滚动接手。
        var strip = null;
        if (isMobile && container.classList.contains('ls-vf-player')) {
            strip = document.createElement('div');
            strip.className = 'ls-external-video-swipe-strip';
            overlay.appendChild(strip);
        }

        container.appendChild(overlay);
        mounted.push(entry);
        watchVisibility(container);
    }

    function unmountPlayer(container) {
        for (var i = 0; i < mounted.length; i += 1) {
            var entry = mounted[i];
            if (entry.container !== container) continue;
            mounted.splice(i, 1);
            if (visibilityObserver) visibilityObserver.unobserve(container);
            if (entry.loadTimer) {
                window.clearTimeout(entry.loadTimer);
                entry.loadTimer = null;
            }
            if (entry.overlay && entry.overlay.parentNode) {
                entry.overlay.parentNode.removeChild(entry.overlay);
            }
            entry.hidden.forEach(function (pair) {
                pair[0].style.display = pair[1];
            });
            container.classList.remove('ls-external-video-active');
            container.style.aspectRatio = '';
            // 清掉已挂载标记：滑走销毁 / slot 复用后还能重新挂载。
            container.removeAttribute('data-lsev-post-id');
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
    var isVideoPagePath = function (p) {
        return p === '/video-feed' || p.indexOf('/video-feed/') === 0 || /^\/video(\/|$)/.test(p);
    };
    window.setInterval(function () {
        if (window.location.pathname !== lastPath) {
            var prevPath = lastPath;
            lastPath = window.location.pathname;
            // 视频流上下滑时核心会把 /video/xxx 改成 /video/yyy，这不是离开视频页，
            // 不能 unmountAll，否则新条会短暂露出底部锁头。
            if (!(isVideoPagePath(prevPath) && isVideoPagePath(lastPath))) {
                unmountAll();
            }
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

    var swipeTipShown = false;
    function maybeShowSwipeTip() {
        if (swipeTipShown || !isMobile) return;
        try {
            if (window.sessionStorage && window.sessionStorage.getItem('lsevSwipeTipShown') === '1') {
                swipeTipShown = true;
                return;
            }
        } catch (e) {}
        var vf = document.querySelector('.ls-vf-container');
        if (!vf || !vf.querySelector('.ls-external-video-active')) return;
        var activePlayer = vf.querySelector('.ls-external-video-active');
        var actions = vf.querySelector('.ls-vf-actions');
        var bottom = vf.querySelector('.ls-vf-bottom');
        var stripEl = activePlayer ? activePlayer.querySelector('.ls-external-video-swipe-strip') : null;
        var vr = vf.getBoundingClientRect();
        var areaCount = 0;
        var layer = document.createElement('div');
        layer.className = 'ls-external-video-hint-layer';
        var label = document.createElement('div');
        label.className = 'ls-external-video-hint-text';
        label.textContent = '↕ 高亮区域可以上下滑动切换视频';
        layer.appendChild(label);
        var addArea = function (el, region) {
            if (!el) return;
            var r = el.getBoundingClientRect();
            if (r.width < 8 || r.height < 8) return;
            var pad = region === 'top' ? 4 : 8;
            var d = document.createElement('div');
            d.className = 'ls-external-video-hint-area';
            d.setAttribute('data-region', region);
            d.style.left = Math.max(0, r.left - vr.left - pad) + 'px';
            d.style.top = Math.max(0, r.top - vr.top - pad) + 'px';
            d.style.width = Math.min(vr.width, r.width + pad * 2) + 'px';
            d.style.height = Math.min(vr.height, r.height + pad * 2) + 'px';
            layer.appendChild(d);
            areaCount += 1;
        };
        addArea(stripEl, 'top');
        addArea(actions, 'right');
        addArea(bottom, 'bottom');
        if (!areaCount) return;
        swipeTipShown = true;
        try { window.sessionStorage.setItem('lsevSwipeTipShown', '1'); } catch (e) {}
        vf.appendChild(layer);
        var hidden = false;
        var hide = function () {
            if (hidden) return;
            hidden = true;
            layer.classList.add('is-hide');
            document.removeEventListener('touchstart', hide, true);
            window.setTimeout(function () {
                if (layer.parentNode) layer.parentNode.removeChild(layer);
            }, 260);
        };
        document.addEventListener('touchstart', hide, true);
        window.setTimeout(hide, 2800);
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
        maybeShowSwipeTip();
    }

    scan(document.documentElement);
    // 视频流切条后补挂当前条：用同一个定时器合并补扫，避免滑得急时露出锁头，
    // 也减少重复扫描。
    var scanPending = 0;
    var scheduleScan = function (delay) {
        if (scanPending) window.clearTimeout(scanPending);
        scanPending = window.setTimeout(function () {
            scanPending = 0;
            scan(document.documentElement);
        }, delay);
    };
    var rescanAfterSwipe = function () { scheduleScan(480); };
    document.addEventListener('touchend', rescanAfterSwipe, true);
    document.addEventListener('touchcancel', rescanAfterSwipe, true);
    // transitionend 兜底（放在冒泡阶段，确保核心已切完当前条）。
    document.addEventListener('transitionend', function (e) {
        if (e.target && e.target.classList && e.target.classList.contains('ls-vf-slider')) {
            scheduleScan(0);
        }
    }, false);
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
