use std::collections::HashMap;
use std::io::Read;
use base64::Engine as _;
use serde_json::{json, Value};

pub struct Ctx<'a> {
    pub platform: &'a str,
    pub module_id: &'a str,
}

const OWNER: &str = "lightsns-external-video";
const EDIT_SLOT: &str = "edit.settings.extra_html";
const UA_DESKTOP: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

const LEGACY_HOOKS: &[&str] = &[
    "post.published",
    "post.edited",
    "lightsns.external_video.cover.refresh",
    "publish.settings.extra_html",
    "edit.settings.extra_html",
    "mb.home.widgets",
    "pc.sns.modules",
    "comment.toolbar.extra_html",
];

const OUR_HOOKS: &[&str] = &[
    "api.post.publish-video",
    "api.post.edit",
    "api.pc.detail.video",
    "api.video-feed.detail",
    "api.feed.video",
    "api.pc.detail.video-recommend",
    "api.mb.detail.video-recommend",
];

struct External {
    provider: &'static str,
    id: String,
    page: u32,
    canonical: String,
    embed_url: String,
    embed_title: &'static str,
}

pub fn handle<F>(event: &str, input: &Value, ctx: &Ctx, host: &F) -> Result<Value, String>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    match event {
        "install" | "update" | "enable" => {
            register(ctx, host);
            Ok(Value::Null)
        }
        "disable" | "uninstall" => {
            unregister(ctx, host);
            Ok(Value::Null)
        }
        "slot.html" => slot_html(input, ctx, host),
        "resolve" => action_resolve(input, ctx, host),
        "api.post.publish-video" | "api.post.edit" => api_after_write(input, ctx, host),
        "api.pc.detail.video" | "api.video-feed.detail" => api_rewrite_detail(input, ctx, host),
        "api.feed.video" | "api.pc.detail.video-recommend" | "api.mb.detail.video-recommend" => {
            api_rewrite_feed(input, ctx, host)
        }
        _ => Ok(Value::Null),
    }
}

fn slot_name(platform: &str) -> &'static str {
    if platform == "mobile" {
        "mb.global.body_end_html"
    } else {
        "pc.global.body_end_html"
    }
}

fn register<F>(ctx: &Ctx, host: &F)
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    for legacy in LEGACY_HOOKS {
        let _ = host("hook.off", &json!({ "hook": legacy }));
    }
    for hook in OUR_HOOKS {
        if let Err(e) = host("hook.on", &json!({ "hook": hook })) {
            log_warn(host, "外部视频 hook.on 失败", &format!("{}: {}", hook, e));
        }
    }
    for slot in [slot_name(ctx.platform), EDIT_SLOT] {
        if let Err(e) = host("slot.on", &json!({ "slot": slot })) {
            log_warn(host, "外部视频 slot.on 失败", &format!("{}: {}", slot, e));
        }
    }
}

fn unregister<F>(ctx: &Ctx, host: &F)
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    for hook in OUR_HOOKS {
        let _ = host("hook.off", &json!({ "hook": hook }));
    }
    for slot in [slot_name(ctx.platform), EDIT_SLOT] {
        let _ = host("slot.off", &json!({ "slot": slot }));
    }
    for legacy in LEGACY_HOOKS {
        let _ = host("hook.off", &json!({ "hook": legacy }));
    }
}

fn log_warn<F>(host: &F, message: &str, detail: &str)
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    let _ = host(
        "log.write",
        &json!({
            "level": "warn",
            "message": message,
            "extra": { "detail": detail }
        }),
    );
}

fn escape_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for c in raw.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

fn slot_html<F>(input: &Value, ctx: &Ctx, host: &F) -> Result<Value, String>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    let requested: Vec<&str> = input
        .get("slots")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut map = serde_json::Map::new();
    let mine = slot_name(ctx.platform);
    if requested.iter().any(|s| *s == mine) {
        map.insert(
            mine.to_string(),
            Value::String(
                "<div class=\"lightsns-external-video-root\" hidden aria-hidden=\"true\"></div>"
                    .to_string(),
            ),
        );
    }
    if requested.iter().any(|s| *s == EDIT_SLOT) {
        let context = input.get("context").cloned().unwrap_or_else(|| json!({}));
        let platform = context.get("platform").and_then(Value::as_str).unwrap_or("");
        let platform_match = platform == ctx.platform
            || (ctx.platform == "mobile" && (platform == "mb" || platform == "mobile"));
        if platform_match {
            if let Some(post_id) = context
                .get("post_id")
                .and_then(Value::as_u64)
                .filter(|v| *v > 0)
            {
                if let Some(meta) = fetch_meta(host, post_id) {
                    if let Some(ext) = ext_for_meta(&meta, host) {
                        let provider = if ext.provider == "youtube" { "YouTube" } else { "B站" };
                        let url = escape_html(&ext.canonical);
                        let title = meta_str(&meta, "video_external_title");
                        let title_html = if title.is_empty() {
                            String::new()
                        } else {
                            format!("<br><span>视频标题：{}</span>", escape_html(&title))
                        };
                        let html = format!(
                            "<div class=\"ls-form-item lightsns-external-video-field\"><label>{} 外链视频</label><p class=\"ls-form-desc\">当前视频通过 {} 嵌入播放：<a href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\">{}</a>{}</p></div>",
                            provider, provider, url, url, title_html
                        );
                        map.insert(EDIT_SLOT.to_string(), Value::String(html));
                    }
                }
            }
        }
    }
    Ok(Value::Object(map))
}

fn push_id(ids: &mut Vec<u64>, raw: &str) {
    let s = raw.trim();
    if let Ok(v) = s.parse::<u64>() {
        if v > 0 && !ids.contains(&v) {
            ids.push(v);
        }
    }
}

fn collect_ids(params: &Value) -> Vec<u64> {
    let mut ids: Vec<u64> = Vec::new();
    if let Some(v) = params.get("post_ids") {
        match v {
            Value::String(s) => {
                for p in s.split(',') {
                    push_id(&mut ids, p);
                }
            }
            Value::Array(a) => {
                for x in a {
                    match x {
                        Value::String(s) => push_id(&mut ids, s),
                        Value::Number(n) => {
                            if let Some(u) = n.as_u64() {
                                push_id(&mut ids, &u.to_string());
                            }
                        }
                        _ => {}
                    }
                }
            }
            Value::Number(n) => {
                if let Some(u) = n.as_u64() {
                    push_id(&mut ids, &u.to_string());
                }
            }
            _ => {}
        }
    }
    if let Some(v) = params.get("post_id") {
        match v {
            Value::String(s) => push_id(&mut ids, s),
            Value::Number(n) => {
                if let Some(u) = n.as_u64() {
                    push_id(&mut ids, &u.to_string());
                }
            }
            _ => {}
        }
    }
    ids.truncate(100);
    ids
}

fn meta_from_row(row: &Value) -> Value {
    let raw = row.get("meta").and_then(Value::as_str).unwrap_or("");
    if raw.is_empty() {
        return json!({});
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(v) if v.is_object() => v,
        _ => json!({}),
    }
}

fn meta_str(meta: &Value, key: &str) -> String {
    match meta.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => {
            if *b {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        _ => String::new(),
    }
}

fn meta_u64(meta: &Value, key: &str) -> u64 {
    match meta.get(key) {
        Some(Value::Number(n)) => n.as_u64().unwrap_or(0),
        Some(Value::String(s)) => s.parse().unwrap_or(0),
        _ => 0,
    }
}

fn valid_yt_id(s: &str) -> bool {
    s.len() == 11
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn valid_bili_id(s: &str) -> bool {
    if let Some(rest) = s.strip_prefix("BV") {
        (8..=14).contains(&rest.len()) && rest.chars().all(|c| c.is_ascii_alphanumeric())
    } else if let Some(rest) = s.strip_prefix("av") {
        !rest.is_empty()
            && rest.len() <= 20
            && rest.chars().all(|c| c.is_ascii_digit())
            && !rest.starts_with('0')
    } else {
        false
    }
}

fn is_url_char(c: char) -> bool {
    c.is_ascii_graphic() && !matches!(c, '<' | '>' | '"' | '\'')
}

/// 从一段分享文案里取出链接（没有协议头的裸 BV 号原样返回）。
fn extract_url_token(raw: &str) -> &str {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    let mut start: Option<usize> = lower.find("https://").or_else(|| lower.find("http://"));
    if start.is_none() {
        for marker in ["bilibili.com", "b23.tv", "youtu.be", "youtube.com", "youtube-nocookie.com"] {
            if let Some(p) = lower.find(marker) {
                start = Some(match start {
                    Some(s) => s.min(p),
                    None => p,
                });
            }
        }
    }
    if let Some(s) = start {
        let rest = &trimmed[s..];
        let end = rest
            .char_indices()
            .find(|(_, c)| !is_url_char(*c))
            .map(|(i, _)| i)
            .unwrap_or(rest.len());
        let token = &rest[..end];
        token.trim_end_matches(|c: char| matches!(c, ',' | '.' | ';' | '!' | ')' | ']' | '}'))
    } else {
        trimmed.trim_end_matches(|c: char| matches!(c, ',' | '.' | ';' | '!' | ')' | ']' | '}'))
    }
}

fn query_get(raw: &str, name: &str) -> Option<String> {
    let q = raw.split_once('?')?.1;
    let q = q.split('#').next().unwrap_or(q);
    for pair in q.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k.eq_ignore_ascii_case(name) {
            let v = v.trim();
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

fn parse_bilibili(raw: &str, lower: &str) -> Option<External> {
    let mut id = String::new();
    if let Some(pos) = lower.find("/video/") {
        let rest = &raw[pos + 7..];
        let end = rest
            .find(|c| c == '/' || c == '?' || c == '#' || !is_url_char(c))
            .unwrap_or(rest.len());
        id = rest[..end].trim().to_string();
    } else if lower.starts_with("bv") || lower.starts_with("av") {
        id = raw.trim().to_string();
    }
    if !valid_bili_id(&id) {
        if let Some(v) = query_get(raw, "bvid") {
            id = v;
        } else if let Some(v) = query_get(raw, "aid") {
            id = format!("av{}", v);
        }
    }
    if !valid_bili_id(&id) {
        return None;
    }
    let page = query_get(raw, "p")
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|p| *p >= 1 && *p <= 999)
        .unwrap_or(1);
    let (canonical, embed_url) = if let Some(rest) = id.strip_prefix("BV") {
        (
            format!("https://www.bilibili.com/video/BV{}", rest),
            format!(
                "https://player.bilibili.com/player.html?bvid=BV{}&page={}&high_quality=1&danmaku=0&poster=0&muted=false",
                rest, page
            ),
        )
    } else {
        let num = id.trim_start_matches("av");
        (
            format!("https://www.bilibili.com/video/av{}", num),
            format!(
                "https://player.bilibili.com/player.html?aid={}&page={}&high_quality=1&danmaku=0&poster=0&muted=false",
                num, page
            ),
        )
    };
    Some(External {
        provider: "bilibili",
        id,
        page,
        canonical,
        embed_url,
        embed_title: "B站视频播放器",
    })
}

fn parse_youtube(raw: &str, lower: &str) -> Option<External> {
    let mut id = String::new();
    if let Some(pos) = lower.find("youtu.be/") {
        let rest = &raw[pos + 9..];
        let end = rest
            .find(|c| c == '/' || c == '?' || c == '#' || !is_url_char(c))
            .unwrap_or(rest.len());
        id = rest[..end].to_string();
    }
    if id.is_empty() {
        if let Some(v) = query_get(raw, "v") {
            id = v;
        }
    }
    if id.is_empty() {
        for marker in ["/embed/", "/shorts/", "/live/"] {
            if let Some(pos) = lower.find(marker) {
                let rest = &raw[pos + marker.len()..];
                let end = rest
                    .find(|c| c == '/' || c == '?' || c == '#' || !is_url_char(c))
                    .unwrap_or(rest.len());
                id = rest[..end].to_string();
                break;
            }
        }
    }
    if let Some(p) = id.find(|c| c == '?' || c == '#' || c == '&' || c == '/' || !is_url_char(c)) {
        id.truncate(p);
    }
    if !valid_yt_id(&id) {
        return None;
    }
    Some(External {
        provider: "youtube",
        id: id.clone(),
        page: 1,
        canonical: format!("https://www.youtube.com/watch?v={}", id),
        embed_url: format!("https://www.youtube-nocookie.com/embed/{}?rel=0", id),
        embed_title: "YouTube 视频播放器",
    })
}

fn parse_external_url(raw: &str) -> Option<External> {
    let token = extract_url_token(raw);
    if token.is_empty() {
        return None;
    }
    let lower = token.to_ascii_lowercase();
    if lower.contains("bilibili.com") || lower.starts_with("bv") || lower.starts_with("av") {
        if let Some(ext) = parse_bilibili(token, &lower) {
            return Some(ext);
        }
    }
    if lower.contains("youtu.be")
        || lower.contains("youtube.com")
        || lower.contains("youtube-nocookie.com")
    {
        if let Some(ext) = parse_youtube(token, &lower) {
            return Some(ext);
        }
    }
    None
}

fn extract_b23_token(raw: &str) -> Option<String> {
    let token = extract_url_token(raw);
    let lower = token.to_ascii_lowercase();
    let pos = lower.find("b23.tv/")?;
    let rest = &token[pos + 7..];
    let end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        .unwrap_or(rest.len());
    let t = &rest[..end];
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

fn resolve_external<F>(raw: &str, host: &F) -> Option<External>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    if let Some(ext) = parse_external_url(raw) {
        return Some(ext);
    }
    let token = extract_b23_token(raw)?;
    let short_url = format!("https://b23.tv/{}", token);
    let request = json!({
        "url": short_url,
        "method": "GET",
        "follow_redirects": true,
        "timeout_ms": 8000,
        "max_bytes": 262144,
        "headers": { "User-Agent": UA_DESKTOP }
    });
    if let Ok(resp) = host("http.safe_fetch", &request) {
        if let Some(final_url) = resp.get("url").and_then(Value::as_str) {
            if let Some(ext) = parse_external_url(final_url) {
                return Some(ext);
            }
        }
        if let Some(location) = resp.pointer("/headers/location").and_then(Value::as_str) {
            if let Some(ext) = parse_external_url(location) {
                return Some(ext);
            }
        }
    }
    let request = json!({
        "url": short_url,
        "method": "GET",
        "timeout_ms": 8000,
        "headers": { "User-Agent": UA_DESKTOP }
    });
    if let Ok(resp) = host("http.fetch", &request) {
        if let Some(location) = resp.pointer("/headers/location").and_then(Value::as_str) {
            if let Some(ext) = parse_external_url(location) {
                return Some(ext);
            }
        }
    }
    None
}

fn external_from_meta(meta: &Value) -> Option<External> {
    let provider = meta_str(meta, "video_provider");
    let id = meta_str(meta, "video_external_id");
    let page = meta_u64(meta, "video_external_page").max(1) as u32;
    if provider == "bilibili" && valid_bili_id(&id) {
        let canonical = {
            let u = meta_str(meta, "video_original_url");
            if u.is_empty() {
                format!("https://www.bilibili.com/video/{}", id)
            } else {
                u
            }
        };
        let embed_url = if let Some(rest) = id.strip_prefix("BV") {
            format!(
                "https://player.bilibili.com/player.html?bvid=BV{}&page={}&high_quality=1&danmaku=0&poster=0&muted=false",
                rest, page
            )
        } else {
            format!(
                "https://player.bilibili.com/player.html?aid={}&page={}&high_quality=1&danmaku=0&poster=0&muted=false",
                id.trim_start_matches("av"), page
            )
        };
        return Some(External {
            provider: "bilibili",
            id,
            page,
            canonical,
            embed_url,
            embed_title: "B站视频播放器",
        });
    }
    if provider == "youtube" && valid_yt_id(&id) {
        return Some(External {
            provider: "youtube",
            id: id.clone(),
            page: 1,
            canonical: format!("https://www.youtube.com/watch?v={}", id),
            embed_url: format!("https://www.youtube-nocookie.com/embed/{}?rel=0", id),
            embed_title: "YouTube 视频播放器",
        });
    }
    None
}

fn fallback_cover(ctx: &Ctx, provider: &str) -> String {
    let p = if provider == "youtube" {
        "youtube"
    } else {
        "bilibili"
    };
    format!(
        "/module/{}/gadget/{}/frontend/assets/covers/{}.svg",
        ctx.platform, ctx.module_id, p
    )
}

fn maybe_gunzip(mut bytes: Vec<u8>) -> Vec<u8> {
    if bytes.len() > 2 && bytes[0] == 0x1f && bytes[1] == 0x8b {
        let mut dec = flate2::read::GzDecoder::new(&bytes[..]);
        let mut out = Vec::new();
        if dec.read_to_end(&mut out).is_ok() {
            return out;
        }
        return bytes;
    }
    bytes
}

fn fetch_text<F>(host: &F, url: &str, headers: Value, timeout_ms: u64) -> Option<(u64, String)>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    let req = json!({
        "url": url,
        "timeout_ms": timeout_ms,
        "response_encoding": "base64",
        "headers": headers
    });
    let resp = host("http.fetch", &req).ok()?;
    let status = resp.get("status").and_then(Value::as_u64).unwrap_or(0);
    let body = resp.get("body").and_then(Value::as_str).unwrap_or("");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(body)
        .ok()?;
    let bytes = maybe_gunzip(bytes);
    Some((status, String::from_utf8_lossy(&bytes).into_owned()))
}

fn percent_encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 2);
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{:02X}", b));
        }
    }
    out
}

fn download_cover<F>(ext: &External, host: &F, url: &str) -> Option<String>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    let req = json!({
        "url": url,
        "response_encoding": "base64",
        "timeout_ms": 10000,
        "headers": { "User-Agent": UA_DESKTOP, "Referer": "https://www.bilibili.com/" }
    });
    let resp = host("http.fetch", &req).ok()?;
    if resp.get("status").and_then(Value::as_u64) != Some(200) {
        return None;
    }
    let body = resp.get("body").and_then(Value::as_str)?;
    if body.len() < 500 {
        return None;
    }
    let info = host("site.info", &json!({})).ok()?;
    let uploads = info.pointer("/paths/uploads").and_then(Value::as_str)?;
    if uploads.is_empty() {
        return None;
    }
    let fname = format!("{}-{}.jpg", ext.provider, ext.id);
    let path = format!(
        "{}/lightsns-external-video/{}",
        uploads.trim_end_matches('/'),
        fname
    );
    let write = json!({ "path": path, "content": body, "encoding": "base64" });
    host("fs.write", &write).ok()?;
    Some(format!("/uploads/lightsns-external-video/{}", fname))
}

fn clean_bili_title(raw: &str) -> Option<String> {
    let mut t = raw.trim();
    for suffix in ["_哔哩哔哩_bilibili", "_哔哩哔哩", " - 哔哩哔哩"] {
        if let Some(stripped) = t.strip_suffix(suffix) {
            t = stripped.trim();
        }
    }
    if t.is_empty() || t.contains("视频去哪了呢") || t.contains("出错啦") {
        return None;
    }
    Some(t.chars().take(160).collect())
}

fn parse_bili_html(body: &str) -> (Option<String>, Option<String>) {
    let mut title = None;
    if let Some(pos) = body.find("og:title\" content=\"") {
        let rest = &body[pos + 19..];
        if let Some(end) = rest.find('"') {
            title = clean_bili_title(&rest[..end]);
        }
    }
    if title.is_none() {
        if let Some(pos) = body.find("<title>") {
            let rest = &body[pos + 7..];
            if let Some(end) = rest.find("</title>") {
                title = clean_bili_title(&rest[..end]);
            }
        }
    }
    let mut pic: Option<String> = None;
    if let Some(pos) = body.find("\"pic\":\"") {
        let rest = &body[pos + 7..];
        if let Some(end) = rest.find('"') {
            let raw = rest[..end]
                .replace("\\u002F", "/")
                .replace("\\/", "/")
                .replace("\\u002f", "/");
            let mut url = raw.trim().to_string();
            if url.starts_with("//") {
                url = format!("https:{}", url);
            } else if url.starts_with("http://") {
                url = format!("https://{}", &url[7..]);
            }
            if !url.is_empty() && !url.to_ascii_lowercase().contains("transparent") {
                pic = Some(url);
            }
        }
    }
    if pic.is_none() {
        if let Some(pos) = body.find("og:image\" content=\"") {
            let rest = &body[pos + 19..];
            if let Some(end) = rest.find('"') {
                let mut url = rest[..end].trim().to_string();
                if url.starts_with("//") {
                    url = format!("https:{}", url);
                } else if url.starts_with("http://") {
                    url = format!("https://{}", &url[7..]);
                }
                if !url.is_empty() && !url.to_ascii_lowercase().contains("transparent") {
                    pic = Some(url);
                }
            }
        }
    }
    (title, pic)
}

fn fetch_remote_meta<F>(
    ext: &External,
    host: &F,
    need_title: bool,
    need_cover: bool,
) -> (Option<String>, Option<String>)
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    let mut title: Option<String> = None;
    let mut cover: Option<String> = None;
    if ext.provider == "youtube" {
        if need_title {
            let watch = format!("https://www.youtube.com/watch?v={}", ext.id);
            let oembed = format!(
                "https://www.youtube.com/oembed?format=json&url={}",
                percent_encode(&watch)
            );
            if let Some((status, body)) = fetch_text(
                host,
                &oembed,
                json!({ "User-Agent": UA_DESKTOP }),
                6000,
            ) {
                if status == 200 {
                    if let Ok(v) = serde_json::from_str::<Value>(&body) {
                        if let Some(t) = v.get("title").and_then(Value::as_str) {
                            let t = t.trim();
                            if !t.is_empty() {
                                title = Some(t.chars().take(160).collect());
                            }
                        }
                    }
                }
            }
        }
        if need_cover {
            let url = format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", ext.id);
            cover = download_cover(ext, host, &url);
        }
    } else if ext.provider == "bilibili" {
        if need_title || need_cover {
            let page = if ext.canonical.ends_with('/') {
                ext.canonical.clone()
            } else {
                format!("{}/", ext.canonical)
            };
            if let Some((status, body)) = fetch_text(
                host,
                &page,
                json!({
                    "User-Agent": UA_DESKTOP,
                    "Referer": "https://www.bilibili.com/"
                }),
                8000,
            ) {
                if status == 200 {
                    let (t, pic) = parse_bili_html(&body);
                    if need_title {
                        title = t;
                    }
                    if need_cover {
                        if let Some(pic_url) = pic {
                            cover = download_cover(ext, host, &pic_url);
                        }
                    }
                }
            }
        }
    }
    (title, cover)
}

fn set_meta<F>(host: &F, post_id: u64, key: &str, value: Value) -> Result<(), String>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    host(
        "meta.set",
        &json!({
            "kind": "post",
            "id": post_id,
            "key": key,
            "value": value
        }),
    )
    .map(|_| ())
}

fn sync_post<F>(post_id: u64, ctx: &Ctx, host: &F) -> Result<(), String>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    let prefix = host("db.prefix", &json!({}))?
        .as_str()
        .unwrap_or("")
        .to_string();
    let rows = host(
        "db.query",
        &json!({
            "sql": format!("SELECT post_type, meta FROM {}posts WHERE ID = ? LIMIT 1", prefix),
            "params": [post_id]
        }),
    )?;
    let row = match rows.get(0) {
        Some(r) => r,
        None => return Ok(()),
    };
    if row.get("post_type").and_then(Value::as_str) != Some("video") {
        return Ok(());
    }
    let meta = meta_from_row(row);
    let url = meta_str(&meta, "video_url");
    let trimmed = url.trim().to_string();
    let had_owner = meta_str(&meta, "video_external_owner") == OWNER;
    let existing_cover = meta_str(&meta, "cover");
    let existing_title = meta_str(&meta, "video_external_title");

    let mut ext: Option<External> = None;

    if !trimmed.is_empty() {
        if let Some(parsed) = resolve_external(&trimmed, host) {
            ext = Some(parsed);
        } else if had_owner {
            let clears: &[(&str, Value)] = &[
                ("video_player_type", json!("")),
                ("video_external_owner", json!("")),
                ("video_provider", json!("")),
                ("video_external_id", json!("")),
                ("video_external_page", json!(0)),
                ("video_original_url", json!("")),
                ("video_cover_source", json!("")),
                ("video_external_title", json!("")),
            ];
            for (k, v) in clears {
                let _ = set_meta(host, post_id, k, v.clone());
            }
            if existing_cover.starts_with("/uploads/lightsns-external-video/")
                || existing_cover.starts_with("/module/")
            {
                let _ = set_meta(host, post_id, "cover", json!(""));
            }
            return Ok(());
        }
    } else if had_owner {
        ext = external_from_meta(&meta);
    }

    let parsed = match ext {
        Some(e) => e,
        None => return Ok(()),
    };

    let cover_ok = !existing_cover.is_empty() && !existing_cover.starts_with("/module/");
    let need_title = existing_title.is_empty();
    let need_cover = !cover_ok;

    if trimmed.is_empty() {
        // 已有外部视频（编辑标题/正文触发）：只在封面/标题失效时补一次。
        if !need_title && !need_cover {
            return Ok(());
        }
        let (new_title, new_cover) = fetch_remote_meta(&parsed, host, need_title, need_cover);
        if let Some(t) = new_title {
            let _ = set_meta(host, post_id, "video_external_title", json!(t));
        }
        if need_cover {
            let (cover, source) = match new_cover {
                Some(c) => (c, parsed.provider.to_string()),
                None => (
                    fallback_cover(ctx, parsed.provider),
                    format!("{}_fallback", parsed.provider),
                ),
            };
            let _ = set_meta(host, post_id, "cover", json!(cover));
            let _ = set_meta(host, post_id, "video_cover_source", json!(source));
        }
        return Ok(());
    }

    let (new_title, new_cover) = fetch_remote_meta(&parsed, host, need_title, need_cover);

    let title = if !need_title {
        existing_title
    } else {
        new_title.unwrap_or_default()
    };

    let (cover, source) = if cover_ok {
        (
            existing_cover.clone(),
            {
                let s = meta_str(&meta, "video_cover_source");
                if s.is_empty() {
                    parsed.provider.to_string()
                } else {
                    s
                }
            },
        )
    } else if let Some(c) = new_cover {
        (c, parsed.provider.to_string())
    } else {
        (
            fallback_cover(ctx, parsed.provider),
            format!("{}_fallback", parsed.provider),
        )
    };

    set_meta(host, post_id, "video_url", json!(""))?;
    set_meta(host, post_id, "video_type", json!("online"))?;
    set_meta(host, post_id, "video_player_type", json!("embed"))?;
    set_meta(host, post_id, "video_external_owner", json!(OWNER))?;
    set_meta(host, post_id, "video_provider", json!(parsed.provider))?;
    set_meta(host, post_id, "video_external_id", json!(parsed.id))?;
    set_meta(host, post_id, "video_external_page", json!(parsed.page))?;
    set_meta(host, post_id, "video_original_url", json!(parsed.canonical))?;
    set_meta(host, post_id, "video_is_hls", json!("0"))?;
    set_meta(host, post_id, "duration", json!(0))?;
    set_meta(host, post_id, "video_width", json!(16))?;
    set_meta(host, post_id, "video_height", json!(9))?;
    set_meta(host, post_id, "cover", json!(cover))?;
    set_meta(host, post_id, "video_cover_source", json!(source))?;
    if !title.is_empty() {
        set_meta(host, post_id, "video_external_title", json!(title))?;
    }
    Ok(())
}

fn fetch_meta<F>(host: &F, post_id: u64) -> Option<Value>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    let prefix = host("db.prefix", &json!({}))
        .ok()?
        .as_str()
        .unwrap_or("")
        .to_string();
    let rows = host(
        "db.query",
        &json!({
            "sql": format!("SELECT post_type, meta FROM {}posts WHERE ID = ? LIMIT 1", prefix),
            "params": [post_id]
        }),
    )
    .ok()?;
    let row = rows.get(0)?;
    if row.get("post_type").and_then(Value::as_str) != Some("video") {
        return None;
    }
    Some(meta_from_row(row))
}

fn ext_for_meta<F>(meta: &Value, host: &F) -> Option<External>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    external_from_meta(meta).or_else(|| {
        let u = meta_str(meta, "video_url");
        if u.trim().is_empty() {
            None
        } else {
            resolve_external(u.trim(), host)
        }
    })
}

fn pick_cover(meta: &Value, ext: &External, ctx: &Ctx) -> String {
    let existing = meta_str(meta, "cover");
    if !existing.is_empty() && !existing.starts_with("/module/") {
        existing
    } else {
        fallback_cover(ctx, ext.provider)
    }
}

fn pick_embed_title(meta: &Value, ext: &External) -> String {
    let t = meta_str(meta, "video_external_title");
    if t.is_empty() {
        ext.embed_title.to_string()
    } else {
        t
    }
}

fn api_rewrite_detail<F>(input: &Value, ctx: &Ctx, host: &F) -> Result<Value, String>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    let mut body = input.get("value").cloned().unwrap_or(Value::Null);
    if body.get("code").and_then(Value::as_i64) != Some(1) {
        return Ok(Value::Null);
    }
    let pid = body
        .pointer("/data/post_id")
        .and_then(Value::as_u64)
        .or_else(|| {
            body.pointer("/data/post_id")
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<u64>().ok())
        });
    let pid = match pid {
        Some(v) => v,
        None => return Ok(Value::Null),
    };
    let meta = match fetch_meta(host, pid) {
        Some(m) => m,
        None => return Ok(Value::Null),
    };
    let ext = match ext_for_meta(&meta, host) {
        Some(e) => e,
        None => return Ok(Value::Null),
    };
    let cover = pick_cover(&meta, &ext, ctx);
    if let Some(obj) = body.pointer_mut("/data").and_then(Value::as_object_mut) {
        obj.insert("video_play_url".to_string(), json!(""));
        obj.insert("video_url".to_string(), json!(""));
        obj.insert("video_is_hls".to_string(), json!(false));
        obj.insert("video_is_flv".to_string(), json!(false));
        obj.insert("cover".to_string(), json!(cover));
    }
    Ok(body)
}

fn api_rewrite_feed<F>(input: &Value, ctx: &Ctx, host: &F) -> Result<Value, String>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    let mut body = input.get("value").cloned().unwrap_or(Value::Null);
    if body.get("code").and_then(Value::as_i64) != Some(1) {
        return Ok(Value::Null);
    }
    let list_paths = ["/data/list", "/data/items"];
    let mut list_path = "";
    for p in list_paths {
        if body.pointer(p).and_then(Value::as_array).is_some() {
            list_path = p;
            break;
        }
    }
    if list_path.is_empty() {
        return Ok(Value::Null);
    }
    let items = body
        .pointer(list_path)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut ids: Vec<u64> = Vec::new();
    for item in &items {
        if let Some(id) = item.get("post_id").and_then(Value::as_u64) {
            if !ids.contains(&id) && ids.len() < 100 {
                ids.push(id);
            }
        }
    }
    if ids.is_empty() {
        return Ok(Value::Null);
    }
    let prefix = match host("db.prefix", &json!({}))
        .ok()
        .and_then(|v| v.as_str().map(|s| s.to_string()))
    {
        Some(p) => p,
        None => return Ok(Value::Null),
    };
    let placeholders = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT ID AS id, post_type, meta FROM {}posts WHERE ID IN ({})",
        prefix, placeholders
    );
    let sql_params: Vec<Value> = ids.iter().map(|i| json!(i)).collect();
    let rows = match host("db.query", &json!({ "sql": sql, "params": sql_params })) {
        Ok(r) => r,
        Err(_) => return Ok(Value::Null),
    };
    let mut metas: HashMap<u64, Value> = HashMap::new();
    if let Some(arr) = rows.as_array() {
        for r in arr {
            if r.get("post_type").and_then(Value::as_str) != Some("video") {
                continue;
            }
            if let Some(id) = r.get("id").and_then(Value::as_u64) {
                metas.insert(id, meta_from_row(r));
            }
        }
    }
    let mut changed = false;
    if let Some(arr) = body.pointer_mut(list_path).and_then(Value::as_array_mut) {
        for item in arr.iter_mut() {
            let pid = match item.get("post_id").and_then(Value::as_u64) {
                Some(v) => v,
                None => continue,
            };
            let meta = match metas.get(&pid) {
                Some(m) => m,
                None => continue,
            };
            let ext = match ext_for_meta(meta, host) {
                Some(e) => e,
                None => continue,
            };
            if let Some(obj) = item.as_object_mut() {
                let cover = pick_cover(meta, &ext, ctx);
                obj.insert("video_play_url".to_string(), json!(""));
                obj.insert("video_url".to_string(), json!(""));
                obj.insert("video_is_hls".to_string(), json!(false));
                obj.insert("video_is_flv".to_string(), json!(false));
                obj.insert("cover".to_string(), json!(cover));
                changed = true;
            }
        }
    }
    if changed {
        Ok(body)
    } else {
        Ok(Value::Null)
    }
}

fn api_after_write<F>(input: &Value, ctx: &Ctx, host: &F) -> Result<Value, String>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    let value = input.get("value").cloned().unwrap_or(Value::Null);
    if value.get("code").and_then(Value::as_i64) != Some(1) {
        return Ok(Value::Null);
    }
    let pid = value
        .pointer("/data/post_id")
        .and_then(Value::as_u64)
        .or_else(|| {
            value
                .pointer("/data/post_id")
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<u64>().ok())
        });
    if let Some(post_id) = pid {
        if let Err(e) = sync_post(post_id, ctx, host) {
            log_warn(host, "外部视频同步失败", &e);
        }
    }
    Ok(Value::Null)
}

fn action_resolve<F>(input: &Value, ctx: &Ctx, host: &F) -> Result<Value, String>
where
    F: Fn(&str, &Value) -> Result<Value, String>,
{
    let user_id = input.get("user_id").and_then(Value::as_u64).unwrap_or(0);
    let params = input.get("params").cloned().unwrap_or_else(|| json!({}));
    let ids = collect_ids(&params);
    if ids.is_empty() {
        return Ok(json!({ "items": [] }));
    }
    let prefix = host("db.prefix", &json!({}))?
        .as_str()
        .unwrap_or("")
        .to_string();
    let placeholders = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT ID AS id, post_type, meta FROM {}posts WHERE ID IN ({})",
        prefix, placeholders
    );
    let sql_params: Vec<Value> = ids.iter().map(|i| json!(i)).collect();
    let rows = host("db.query", &json!({ "sql": sql, "params": sql_params }))?;
    let mut by_id: HashMap<u64, Value> = HashMap::new();
    if let Some(arr) = rows.as_array() {
        for r in arr {
            if let Some(id) = r.get("id").and_then(Value::as_u64) {
                by_id.insert(id, r.clone());
            }
        }
    }

    let mut items: Vec<Value> = Vec::new();
    for id in ids {
        let row = match by_id.get(&id) {
            Some(r) => r,
            None => continue,
        };
        let meta = meta_from_row(row);
        let ext = match ext_for_meta(&meta, host) {
            Some(e) => e,
            None => continue,
        };
        let existing_cover = meta_str(&meta, "cover");
        let cover = if !existing_cover.is_empty() && !existing_cover.starts_with("/module/") {
            existing_cover
        } else {
            fallback_cover(ctx, ext.provider)
        };
        let title = pick_embed_title(&meta, &ext);
        let allowed = host(
            "post.access.check",
            &json!({ "post_id": id, "user_id": user_id }),
        )
        .ok()
        .and_then(|v| v.get("allowed").and_then(Value::as_bool))
        .unwrap_or(true);
        if !allowed {
            items.push(json!({
                "post_id": id,
                "external": true,
                "can_play": false,
                "provider": ext.provider,
                "cover": fallback_cover(ctx, ext.provider)
            }));
        } else {
            items.push(json!({
                "post_id": id,
                "external": true,
                "can_play": true,
                "provider": ext.provider,
                "cover": cover,
                "video_embed_url": ext.embed_url,
                "video_embed_title": title,
                "video_external_id": ext.id,
                "video_external_page": ext.page
            }));
        }
    }
    Ok(json!({ "items": items }))
}
