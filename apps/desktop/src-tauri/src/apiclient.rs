use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::Emitter;

/*
 * API 客户端：单次请求 + 压测。
 *
 * 为什么不复用 lib.rs 里的 http_request：那个命令是给「云端数据源」用的代理，
 * 只回 { status, body }，没有响应头、没有耗时、不跟随重定向，
 * 还写死了 30 秒超时与 16MB 上限。接口测试恰恰要看响应头、耗时和跳转链路。
 *
 * 两条硬规则写在这里，改动时别绕过：
 *   1. 压测必须复用同一个 Client（连接池）。每次新建 Client 会把 TLS 握手
 *      算进耗时，测出来的是握手的速度，不是接口的速度。
 *   2. 并发数等于 worker 数量，用「若干个循环各跑各的」而不是「无限 spawn 再拿信号量限流」。
 *      两种写法并发上限相同，但后者会在起跑瞬间创建十万个 task 把内存打爆。
 */

/// 单次响应最多读这么多字节，超出截断并标记。
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

/// 最多跟随多少次重定向。
const MAX_REDIRECTS: usize = 10;

/// 压测时最多保留的耗时样本数（用于分位数）。
///
/// 跑满一分钟高 QPS 接口可能几十万次请求，全存下来既费内存也不必要；
/// 超过这个数量后分位数用样本估算，而 min / max / mean 仍然是全量精确值。
const MAX_LATENCY_SAMPLES: usize = 100_000;

/// 压测时最多记录的「不同错误信息」条数，防止错误信息本身把内存吃满。
const MAX_ERROR_KINDS: usize = 20;

/// 压测进度事件的最小间隔。
///
/// 250ms 是权衡：再密就是屏幕刷新率级别的噪声（React 每帧都要重渲染），
/// 再疏则进度条一顿一顿像卡住了。一秒四条，看起来是连续流动的。
const PROGRESS_INTERVAL_MS: u64 = 250;

fn default_true() -> bool {
    true
}

fn default_timeout() -> u64 {
    30_000
}

/// 全局复用的 HTTP 客户端（连接池在它身上）。
fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            // 重定向自己跟：需要知道跳了几次、最终落到哪个地址
            .redirect(reqwest::redirect::Policy::none())
            .pool_max_idle_per_host(64)
            .tcp_nodelay(true)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeaderInput {
    pub key: String,
    pub value: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

/// multipart 的一个分段。
///
/// kind 为 file 时 value 里是文件内容的 base64 —— 文件字节不进工作区文档，
/// 前端在「发送」这一刻才读进来，用完即弃。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultipartPart {
    pub key: String,
    /// text | file；缺省按 text 处理（旧前端不传时行为不变）
    #[serde(default)]
    pub kind: String,
    /// text 分段是原文；file 分段是文件内容的 base64
    #[serde(default)]
    pub value: String,
    /// 仅 file 分段：文件名
    #[serde(default)]
    pub filename: Option<String>,
    /// 仅 file 分段：MIME；缺省 application/octet-stream
    #[serde(default)]
    pub content_type: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteInput {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: Vec<HeaderInput>,
    #[serde(default)]
    pub body_type: String,
    #[serde(default)]
    pub body: String,
    /// body 的编码：text（默认）或 base64。binary 时是 base64。
    ///
    /// 显式声明而不是让接收方猜 —— 一段合法 base64 同时也是合法文本，
    /// 猜错的后果是把用户上传的文件当成字符串发出去。
    #[serde(default)]
    pub body_encoding: String,
    /// multipart 的分段；其它 bodyType 为空。
    #[serde(default)]
    pub parts: Vec<MultipartPart>,
    #[serde(default = "default_timeout")]
    pub timeout_ms: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestInput {
    #[serde(flatten)]
    pub request: ExecuteInput,
    pub concurrency: u32,
    pub duration_seconds: u32,
    /// 这一轮的标识，原样带进每条进度事件。
    ///
    /// 事件通道是全局的：上一轮压测如果刚结束、事件还在路上，
    /// 没有 runId 就没法判断这条进度是不是自己那一轮的。
    #[serde(default)]
    pub run_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ResponseHeader {
    key: String,
    value: String,
}

#[derive(Debug)]
struct Outcome {
    status: u16,
    status_text: String,
    headers: Vec<ResponseHeader>,
    body: Vec<u8>,
    truncated: bool,
    size_bytes: u64,
    duration_ms: f64,
    final_url: String,
    redirects: u32,
}

fn parse_method(raw: &str) -> Result<reqwest::Method, String> {
    reqwest::Method::from_bytes(raw.trim().to_uppercase().as_bytes())
        .map_err(|_| format!("不支持的请求方法：{raw}"))
}

fn is_binary(headers: &[(String, String)], body: &[u8]) -> bool {
    // 1) 明确的文本类型直接判文本，避免「二进制探测」把中文截断
    if let Some((_, value)) = headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("content-type"))
    {
        let lower = value.to_ascii_lowercase();
        let textual = lower.starts_with("text/")
            || lower.contains("json")
            || lower.contains("xml")
            || lower.contains("javascript")
            || lower.contains("x-www-form-urlencoded")
            || lower.contains("csv")
            || lower.contains("yaml");
        if textual {
            return false;
        }
    }
    // 2) 含 NUL 字节的直接当二进制
    if body.iter().take(8192).any(|byte| *byte == 0) {
        return true;
    }
    // 3) 不是合法 UTF-8 的当二进制
    std::str::from_utf8(body).is_err()
}

/// 请求体的组装结果。
///
/// multipart 不能走 RequestBuilder::body：它要自己算 boundary 并设 content-type，
/// 只能单独带一个 Form 出来，由调用方调 .multipart() 装上。
enum Payload {
    None,
    Text {
        text: String,
        content_type: &'static str,
    },
    Bytes {
        bytes: Vec<u8>,
        content_type: &'static str,
    },
    Multipart(reqwest::multipart::Form),
}

/// 解析一段 base64 请求体。
///
/// 失败时给一句人话：用户看到的应该是「这段内容不是 base64」，
/// 而不是 base64 库里的 Invalid symbol 33, offset 5。
fn decode_base64(raw: &str, what: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD
        .decode(raw.trim())
        .map_err(|_| format!("{what}不是合法的 base64"))
}

/// 把分段列表组装成 multipart 表单。
///
/// text 分段直接作为文本字段；file 分段把 base64 解成字节，
/// 带上文件名与 MIME（缺省 application/octet-stream）——
/// 少了 file_name，服务端只会看到一坨匿名字节，没法当上传文件处理。
fn build_multipart(parts: &[MultipartPart]) -> Result<reqwest::multipart::Form, String> {
    let mut form = reqwest::multipart::Form::new();
    for (index, part) in parts.iter().enumerate() {
        if part.kind == "file" {
            let bytes = decode_base64(&part.value, &format!("第 {} 个文件分段", index + 1))?;
            let mut piece = reqwest::multipart::Part::bytes(bytes);
            if let Some(name) = part.filename.as_ref().filter(|name| !name.is_empty()) {
                piece = piece.file_name(name.clone());
            }
            let mime = part
                .content_type
                .as_deref()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or("application/octet-stream");
            // 缺省值 application/octet-stream 永远合法，走到这个错误只可能是用户手填的 MIME 语法不对
            piece = piece
                .mime_str(mime)
                .map_err(|_| format!("第 {} 个文件分段的 content-type 不合法", index + 1))?;
            form = form.part(part.key.clone(), piece);
        } else {
            form = form.text(part.key.clone(), part.value.clone());
        }
    }
    Ok(form)
}

/// 按 bodyType / bodyEncoding 决定这次要发什么。
///
/// GET / HEAD 不带请求体是 HTTP 语义，不是这里的取舍 —— 调用方负责跳过。
fn build_payload(
    body_type: &str,
    body_encoding: &str,
    body: &str,
    parts: &[MultipartPart],
) -> Result<Payload, String> {
    let encoded_as_base64 = body_encoding.eq_ignore_ascii_case("base64");
    match body_type {
        "none" => Ok(Payload::None),
        "form" => Ok(Payload::Text {
            text: body.to_string(),
            content_type: "application/x-www-form-urlencoded",
        }),
        "text" => Ok(Payload::Text {
            text: body.to_string(),
            content_type: "text/plain; charset=utf-8",
        }),
        "xml" => Ok(Payload::Text {
            text: body.to_string(),
            content_type: "application/xml",
        }),
        "multipart" => Ok(Payload::Multipart(build_multipart(parts)?)),
        // binary：内容按 base64 传来，发出去是原始字节
        "binary" => Ok(Payload::Bytes {
            bytes: decode_base64(body, "请求体")?,
            content_type: "application/octet-stream",
        }),
        // json 是默认：用户可能贴了一段不合法 JSON，原样发出去，让服务端告诉他哪里错
        _ => {
            if encoded_as_base64 {
                // bodyEncoding 是显式声明，哪怕 bodyType 写的是 json 也得按字节发，
                // 否则一段合法 base64 会被当成字符串发出去
                return Ok(Payload::Bytes {
                    bytes: decode_base64(body, "请求体")?,
                    content_type: "application/octet-stream",
                });
            }
            Ok(Payload::Text {
                text: body.to_string(),
                content_type: "application/json",
            })
        }
    }
}

fn build_request(
    method: &reqwest::Method,
    url: reqwest::Url,
    headers: &[HeaderInput],
    body_type: &str,
    body: &str,
    body_encoding: &str,
    parts: &[MultipartPart],
    timeout: Duration,
) -> Result<reqwest::RequestBuilder, String> {
    let mut builder = client().request(method.clone(), url).timeout(timeout);

    // multipart 的 content-type 必须带 boundary，而 boundary 是 Form 自己生成的 ——
    // 用户手写的 content-type 一旦生效就会盖掉它，服务端解析必然失败，所以这里直接不发。
    let multipart = body_type == "multipart";
    let mut has_content_type = false;
    for header in headers.iter().filter(|item| item.enabled) {
        let name = header.key.trim();
        if name.is_empty() {
            continue;
        }
        if name.eq_ignore_ascii_case("content-type") {
            has_content_type = true;
            if multipart {
                continue;
            }
        }
        builder = builder.header(name, header.value.as_str());
    }

    if *method == reqwest::Method::GET || *method == reqwest::Method::HEAD {
        return Ok(builder);
    }

    match build_payload(body_type, body_encoding, body, parts)? {
        Payload::None => {}
        Payload::Text { text, content_type } => {
            if !has_content_type {
                builder = builder.header("content-type", content_type);
            }
            builder = builder.body(text);
        }
        Payload::Bytes {
            bytes,
            content_type,
        } => {
            if !has_content_type {
                builder = builder.header("content-type", content_type);
            }
            builder = builder.body(bytes);
        }
        // boundary 与 content-type 都由 Form 自己带，这里只管挂上去
        Payload::Multipart(form) => {
            builder = builder.multipart(form);
        }
    }

    Ok(builder)
}

/// 发送一次请求，自己跟随重定向并记录跳转次数。
async fn send_once(input: &ExecuteInput) -> Result<Outcome, String> {
    let parsed = reqwest::Url::parse(input.url.trim()).map_err(|_| "地址格式不正确".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("只支持 http 与 https 地址".to_string());
    }

    let timeout = Duration::from_millis(input.timeout_ms.clamp(1000, 120_000));
    let start = Instant::now();

    let mut method = parse_method(&input.method)?;
    let mut url = parsed;
    let mut redirects = 0u32;
    // 跟随重定向时 307/308 要保留请求体，301/302/303 通常改成 GET
    let mut keep_body = true;

    loop {
        let effective_method = if keep_body {
            method.clone()
        } else {
            reqwest::Method::GET
        };
        let effective_body_type = if keep_body { input.body_type.as_str() } else { "none" };
        let effective_body = if keep_body { input.body.as_str() } else { "" };
        // 改写成 GET 之后不该再带分段：那会拼出一个没有 content-type 的空 multipart
        let effective_parts: &[MultipartPart] = if keep_body { &input.parts } else { &[] };

        let builder = build_request(
            &effective_method,
            url.clone(),
            &input.headers,
            effective_body_type,
            effective_body,
            input.body_encoding.as_str(),
            effective_parts,
            timeout,
        )?;

        let mut response = builder
            .send()
            .await
            .map_err(|error| describe_error(&error))?;

        let status = response.status();
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);

        let is_redirect =
            matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) && location.is_some();

        if is_redirect && redirects < MAX_REDIRECTS as u32 {
            let target = location.expect("上面已确认存在");
            url = url
                .join(&target)
                .map_err(|_| format!("重定向地址无法解析：{target}"))?;
            if !matches!(url.scheme(), "http" | "https") {
                return Err("重定向到了非 http(s) 地址，已停止".to_string());
            }
            redirects += 1;

            /*
             * 重定向的方法改写规则（与浏览器一致）：
             *   303 → 改成 GET（HEAD 保持 HEAD）
             *   301/302 → POST 改成 GET，其余方法保留
             *   307/308 → 方法和请求体都原样重发
             * 303 遇到 HEAD 时不改方法：HEAD 本来就没有响应体，
             * 改成 GET 反而会让服务端多做一遍无用功。
             */
            let code = status.as_u16();
            if code == 303 && effective_method != reqwest::Method::HEAD {
                keep_body = false;
                method = reqwest::Method::GET;
            } else if matches!(code, 301 | 302) && effective_method == reqwest::Method::POST {
                keep_body = false;
                method = reqwest::Method::GET;
            }
            continue;
        }

        let mut headers = Vec::new();
        let content_length = response
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok());

        for (name, value) in response.headers().iter() {
            if headers.len() >= 200 {
                break;
            }
            headers.push(ResponseHeader {
                key: name.as_str().to_string(),
                value: value.to_str().unwrap_or("").to_string(),
            });
        }

        let mut body: Vec<u8> = Vec::new();
        let mut truncated = false;

        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    let remaining = MAX_RESPONSE_BYTES.saturating_sub(body.len());
                    if remaining == 0 {
                        truncated = true;
                        break;
                    }
                    if chunk.len() > remaining {
                        body.extend_from_slice(&chunk[..remaining]);
                        truncated = true;
                        break;
                    }
                    body.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(error) => {
                    // 已经拿到响应头，体读到一半断了：保留已读部分并说明
                    truncated = true;
                    log::warn!("读取响应体中断：{error}");
                    break;
                }
            }
        }

        let size_bytes = content_length.unwrap_or(body.len() as u64);

        return Ok(Outcome {
            status: status.as_u16(),
            status_text: status.canonical_reason().unwrap_or("").to_string(),
            headers,
            body,
            truncated,
            size_bytes,
            duration_ms: start.elapsed().as_secs_f64() * 1000.0,
            final_url: url.to_string(),
            redirects,
        });
    }
}

fn describe_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        return "请求超时".to_string();
    }
    if error.is_connect() {
        return "无法连接到服务器（地址或端口不通，或被拒绝）".to_string();
    }
    if error.is_redirect() {
        return "重定向次数过多".to_string();
    }
    if error.is_body() {
        return "读取响应内容失败".to_string();
    }
    format!("请求失败：{error}")
}

/// 单次请求：返回状态码、响应头、正文与耗时。
#[tauri::command]
pub async fn api_execute(input: ExecuteInput) -> Result<serde_json::Value, String> {
    let outcome = send_once(&input).await?;

    let binary = is_binary(
        &outcome
            .headers
            .iter()
            .map(|item| (item.key.clone(), item.value.clone()))
            .collect::<Vec<_>>(),
        &outcome.body,
    );

    let (body, body_encoding) = if binary {
        (
            base64::engine::general_purpose::STANDARD.encode(&outcome.body),
            "base64",
        )
    } else {
        (String::from_utf8_lossy(&outcome.body).to_string(), "text")
    };

    Ok(serde_json::json!({
        "status": outcome.status,
        "statusText": outcome.status_text,
        "headers": outcome.headers,
        "body": body,
        "bodyEncoding": body_encoding,
        "truncated": outcome.truncated,
        "durationMs": outcome.duration_ms,
        "sizeBytes": outcome.size_bytes,
        "finalUrl": outcome.final_url,
        "redirects": outcome.redirects,
    }))
}

/* ---------------- 压测 ---------------- */

#[derive(Default)]
struct Stats {
    total: u64,
    success: u64,
    failed: u64,
    sum_ms: f64,
    min_ms: f64,
    max_ms: f64,
    latencies: Vec<f64>,
    status_counts: HashMap<u16, u64>,
    errors: HashMap<String, u64>,
}

impl Stats {
    fn record(&mut self, elapsed_ms: f64, status: Option<u16>, error: Option<&str>) {
        self.total += 1;
        self.sum_ms += elapsed_ms;
        if self.total == 1 || elapsed_ms < self.min_ms {
            self.min_ms = elapsed_ms;
        }
        if elapsed_ms > self.max_ms {
            self.max_ms = elapsed_ms;
        }
        if self.latencies.len() < MAX_LATENCY_SAMPLES {
            self.latencies.push(elapsed_ms);
        }

        match status {
            // 4xx / 5xx 算失败：压测看的是接口能不能好好服务，不是「有没有响应」
            Some(code) if code >= 400 => {
                self.failed += 1;
                *self.status_counts.entry(code).or_insert(0) += 1;
            }
            Some(code) => {
                self.success += 1;
                *self.status_counts.entry(code).or_insert(0) += 1;
            }
            None => {
                self.failed += 1;
                let key = error.unwrap_or("未知错误");
                if self.errors.len() < MAX_ERROR_KINDS || self.errors.contains_key(key) {
                    *self.errors.entry(key.to_string()).or_insert(0) += 1;
                }
            }
        }
    }
}

fn percentile(sorted: &[f64], ratio: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let index = ((sorted.len() as f64 * ratio).ceil() as usize).saturating_sub(1);
    sorted[index.min(sorted.len() - 1)]
}

/// 固定并发 + 固定时长的压测。
///
/// 跑到一半要报进度：一轮压测最长一分钟，只给一个转圈图标，
/// 用户分不清「还在打」和「已经卡死」。进度走 Tauri 事件（`api-load-progress`），
/// 每 250ms 一条，带 `runId` 供前端认领。
#[tauri::command]
pub async fn api_load_test(
    app: tauri::AppHandle,
    input: LoadTestInput,
) -> Result<serde_json::Value, String> {
    // 先做一次地址与方法校验：参数错了立刻报，别让 200 个 worker 各自报一遍
    let parsed = reqwest::Url::parse(input.request.url.trim())
        .map_err(|_| "地址格式不正确".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("只支持 http 与 https 地址".to_string());
    }
    parse_method(&input.request.method)?;

    let concurrency = input.concurrency.clamp(1, 200);
    let duration = Duration::from_secs(input.duration_seconds.clamp(1, 60) as u64);
    let run_id = input.run_id.clone();
    let total_ms = duration.as_secs_f64() * 1000.0;

    let stats = Arc::new(Mutex::new(Stats::default()));
    let input = Arc::new(input.request);
    let start = Instant::now();
    let deadline = start + duration;

    /*
     * 进度播报。
     *
     * 单独起一个任务定期读统计快照，而不是让每个 worker 各自 emit ——
     * 并发 200 时后者一秒能推几万条事件，前端光是重渲染就卡死了。
     * finished 标志让它在压测结束前停下，而不是干等到下一个 tick。
     */
    let finished = Arc::new(AtomicBool::new(false));
    let ticker = {
        let app = app.clone();
        let stats = Arc::clone(&stats);
        let finished = Arc::clone(&finished);
        let run_id = run_id.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(PROGRESS_INTERVAL_MS));
            // 第一次 tick 立刻返回，跳过它：刚起跑时数字全是 0，推出去只是噪声
            tick.tick().await;
            loop {
                tick.tick().await;
                if finished.load(Ordering::Relaxed) {
                    break;
                }
                let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
                let (total, success, failed) = match stats.lock() {
                    Ok(guard) => (guard.total, guard.success, guard.failed),
                    // 锁中毒说明有 worker panic 了，安静退出，别把错误再放大一遍
                    Err(_) => break,
                };
                let seconds = elapsed_ms / 1000.0;
                let _ = app.emit(
                    "api-load-progress",
                    serde_json::json!({
                        "runId": run_id,
                        "elapsedMs": elapsed_ms.min(total_ms),
                        "totalMs": total_ms,
                        "total": total,
                        "success": success,
                        "failed": failed,
                        "rps": if seconds > 0.0 { total as f64 / seconds } else { 0.0 },
                    }),
                );
            }
        })
    };

    let mut workers = Vec::new();
    for _ in 0..concurrency {
        let stats = Arc::clone(&stats);
        let input = Arc::clone(&input);
        workers.push(tokio::spawn(async move {
            loop {
                if Instant::now() >= deadline {
                    break;
                }
                let sent_at = Instant::now();
                let result = send_once(&input).await;
                let elapsed_ms = sent_at.elapsed().as_secs_f64() * 1000.0;

                let mut guard = match stats.lock() {
                    Ok(guard) => guard,
                    // 锁被毒化（某个 worker panic 了）就停下，别继续往坏状态里写
                    Err(_) => break,
                };
                match result {
                    Ok(outcome) => guard.record(elapsed_ms, Some(outcome.status), None),
                    Err(message) => guard.record(elapsed_ms, None, Some(message.as_str())),
                }
            }
        }));
    }

    for worker in workers {
        let _ = worker.await;
    }

    // 停下来，并补一条「满格」的收尾进度：否则进度条永远差最后一格
    finished.store(true, Ordering::Relaxed);
    ticker.abort();
    if let Ok(guard) = stats.lock() {
        let seconds = start.elapsed().as_secs_f64();
        let _ = app.emit(
            "api-load-progress",
            serde_json::json!({
                "runId": run_id,
                "elapsedMs": total_ms,
                "totalMs": total_ms,
                "total": guard.total,
                "success": guard.success,
                "failed": guard.failed,
                "rps": if seconds > 0.0 { guard.total as f64 / seconds } else { 0.0 },
            }),
        );
    }

    let elapsed = start.elapsed().as_secs_f64();
    let mut stats = match Arc::try_unwrap(stats) {
        Ok(mutex) => mutex.into_inner().unwrap_or_default(),
        Err(shared) => {
            let guard = shared.lock().map_err(|_| "统计结果不可用".to_string())?;
            Stats {
                total: guard.total,
                success: guard.success,
                failed: guard.failed,
                sum_ms: guard.sum_ms,
                min_ms: guard.min_ms,
                max_ms: guard.max_ms,
                latencies: guard.latencies.clone(),
                status_counts: guard.status_counts.clone(),
                errors: guard.errors.clone(),
            }
        }
    };

    stats.latencies.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));

    let mut status_counts = serde_json::Map::new();
    for (code, count) in stats.status_counts.iter() {
        status_counts.insert(code.to_string(), serde_json::json!(count));
    }

    let mut errors: Vec<(String, u64)> = stats.errors.iter().map(|(k, v)| (k.clone(), *v)).collect();
    errors.sort_by(|a, b| b.1.cmp(&a.1));
    errors.truncate(5);

    let duration_ms = elapsed * 1000.0;
    let rps = if elapsed > 0.0 {
        stats.total as f64 / elapsed
    } else {
        0.0
    };
    let mean_ms = if stats.total > 0 {
        stats.sum_ms / stats.total as f64
    } else {
        0.0
    };

    Ok(serde_json::json!({
        "total": stats.total,
        "success": stats.success,
        "failed": stats.failed,
        "rps": rps,
        "minMs": stats.min_ms,
        "maxMs": stats.max_ms,
        "meanMs": mean_ms,
        "p50Ms": percentile(&stats.latencies, 0.50),
        "p90Ms": percentile(&stats.latencies, 0.90),
        "p99Ms": percentile(&stats.latencies, 0.99),
        "durationMs": duration_ms,
        "statusCounts": status_counts,
        "errors": errors
            .into_iter()
            .map(|(message, count)| serde_json::json!({ "message": message, "count": count }))
            .collect::<Vec<_>>(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /*
     * 这些是压测与响应解析里最容易出错、也最难靠肉眼验证的部分：
     * 方法名大小写、二进制判定、分位数取哪一项。全部固化成断言。
     */

    #[test]
    fn parse_method_normalizes_case() {
        assert_eq!(parse_method("get").unwrap(), reqwest::Method::GET);
        assert_eq!(parse_method("  Post ").unwrap(), reqwest::Method::POST);
        assert_eq!(parse_method("DELETE").unwrap(), reqwest::Method::DELETE);
    }

    #[test]
    fn parse_method_rejects_garbage() {
        // 带空格或非 token 字符的方法名必须被拒，而不是悄悄发出去
        assert!(parse_method("GE T").is_err());
        assert!(parse_method("").is_err());
    }

    fn text_type(content_type: &str) -> Vec<(String, String)> {
        vec![("content-type".to_string(), content_type.to_string())]
    }

    #[test]
    fn is_binary_trusts_text_content_type() {
        // 声明是文本就看作文本，哪怕里面有奇怪字节 —— 否则中文会被误判
        let headers = text_type("application/json; charset=utf-8");
        assert!(!is_binary(&headers, "{\"名字\":\"值\"}".as_bytes()));
        assert!(!is_binary(&text_type("text/html"), b"<html></html>"));
        assert!(!is_binary(&text_type("application/xml"), b"<a/>"));
        assert!(!is_binary(&text_type("application/yaml"), b"a: 1"));
    }

    #[test]
    fn is_binary_detects_nul_and_bad_utf8() {
        assert!(is_binary(&text_type("application/octet-stream"), &[0x00, 0x01, 0x02]));
        // 没有 content-type 时靠内容判断
        assert!(is_binary(&[], &[0x00, 0x01]));
        assert!(is_binary(&[], &[0xff, 0xfe, 0xfd]));
    }

    #[test]
    fn is_binary_treats_plain_bytes_as_text() {
        assert!(!is_binary(&[], b"hello"));
        assert!(!is_binary(&[], "中文".as_bytes()));
        assert!(!is_binary(&[], b""));
    }

    #[test]
    fn percentile_picks_expected_rank() {
        let sorted: Vec<f64> = (1..=100).map(|value| value as f64).collect();
        // ceil(n * ratio) - 1：p50 落在第 50 个元素（值 50），不是 49.5
        assert_eq!(percentile(&sorted, 0.50), 50.0);
        assert_eq!(percentile(&sorted, 0.90), 90.0);
        assert_eq!(percentile(&sorted, 0.99), 99.0);
        assert_eq!(percentile(&sorted, 1.0), 100.0);
    }

    #[test]
    fn percentile_handles_tiny_and_empty_samples() {
        assert_eq!(percentile(&[], 0.5), 0.0);
        assert_eq!(percentile(&[7.0], 0.99), 7.0);
        assert_eq!(percentile(&[3.0, 9.0], 0.5), 3.0);
    }

    #[test]
    fn stats_separates_success_from_4xx() {
        let mut stats = Stats::default();
        stats.record(10.0, Some(200), None);
        stats.record(20.0, Some(204), None);
        stats.record(30.0, Some(404), None);
        stats.record(40.0, Some(503), None);

        assert_eq!(stats.total, 4);
        assert_eq!(stats.success, 2);
        assert_eq!(stats.failed, 2);
        // 4xx/5xx 同时进失败计数和状态分布，界面上两个数字都要对
        assert_eq!(stats.status_counts.get(&404), Some(&1));
        assert_eq!(stats.status_counts.get(&503), Some(&1));
        assert_eq!(stats.min_ms, 10.0);
        assert_eq!(stats.max_ms, 40.0);
        assert_eq!(stats.sum_ms, 100.0);
    }

    #[test]
    fn stats_counts_transport_errors_separately() {
        let mut stats = Stats::default();
        stats.record(5.0, None, Some("请求超时"));
        stats.record(6.0, None, Some("请求超时"));
        stats.record(7.0, None, Some("无法连接到服务器"));

        assert_eq!(stats.failed, 3);
        assert_eq!(stats.success, 0);
        assert_eq!(stats.errors.get("请求超时"), Some(&2));
        assert_eq!(stats.errors.get("无法连接到服务器"), Some(&1));
        assert!(stats.status_counts.is_empty());
    }

    #[test]
    fn stats_caps_error_kinds_but_keeps_counting_known_ones() {
        let mut stats = Stats::default();
        for index in 0..(MAX_ERROR_KINDS + 10) {
            stats.record(1.0, None, Some(&format!("错误 {index}")));
        }
        assert_eq!(stats.errors.len(), MAX_ERROR_KINDS);

        // 已经记录过的错误继续累加，不会因为种类满员就丢失
        let known = "错误 0".to_string();
        stats.record(1.0, None, Some(&known));
        assert_eq!(stats.errors.get("错误 0"), Some(&2));
    }

    #[test]
    fn stats_caps_latency_samples() {
        let mut stats = Stats::default();
        for _ in 0..(MAX_LATENCY_SAMPLES + 100) {
            stats.record(1.0, Some(200), None);
        }
        assert_eq!(stats.latencies.len(), MAX_LATENCY_SAMPLES);
        // 但 total / 均值仍是全量精确值
        assert_eq!(stats.total, MAX_LATENCY_SAMPLES as u64 + 100);
    }

    #[test]
    fn default_timeout_is_thirty_seconds() {
        assert_eq!(default_timeout(), 30_000);
    }

    /*
     * 请求体传输：xml / binary / multipart 三种新形态。
     *
     * 前半段用 build_request().build() 直接看构造出来的请求（头与字节），
     * 后半段起一个真的 tiny_http 服务收一次请求 —— multipart 的正文是流，
     * 只有真发出去才能验到 boundary、分段数与文件名。
     */

    fn test_part(key: &str, kind: &str, value: &str) -> MultipartPart {
        MultipartPart {
            key: key.to_string(),
            kind: kind.to_string(),
            value: value.to_string(),
            filename: None,
            content_type: None,
        }
    }

    fn build_for_test(
        method: reqwest::Method,
        body_type: &str,
        body: &str,
        body_encoding: &str,
        parts: &[MultipartPart],
    ) -> Result<reqwest::Request, String> {
        let url = reqwest::Url::parse("http://127.0.0.1:1/probe").expect("固定地址总能解析");
        let builder = build_request(
            &method,
            url,
            &[],
            body_type,
            body,
            body_encoding,
            parts,
            Duration::from_secs(5),
        )?;
        builder
            .build()
            .map_err(|error| format!("构造请求失败：{error}"))
    }

    fn header_of(request: &reqwest::Request, name: &str) -> String {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string()
    }

    fn body_bytes(request: &reqwest::Request) -> Vec<u8> {
        request
            .body()
            .and_then(|body| body.as_bytes())
            .map(|bytes| bytes.to_vec())
            .unwrap_or_default()
    }

    #[test]
    fn xml_body_uses_application_xml() {
        let request = build_for_test(
            reqwest::Method::POST,
            "xml",
            "<note><to>世界</to></note>",
            "text",
            &[],
        )
        .expect("xml 请求体应当能构造出来");

        assert_eq!(header_of(&request, "content-type"), "application/xml");
        // 原文照发，不重新序列化 —— 用户贴的 SOAP 信封要保持一个字节不差
        assert_eq!(
            body_bytes(&request),
            "<note><to>世界</to></note>".as_bytes()
        );
    }

    #[test]
    fn binary_body_is_decoded_from_base64() {
        let raw = [0x00u8, 0x01, 0xff, 0xfe, 0x10];
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw);

        let request = build_for_test(reqwest::Method::POST, "binary", &encoded, "base64", &[])
            .expect("binary 请求体应当能构造出来");

        assert_eq!(
            header_of(&request, "content-type"),
            "application/octet-stream"
        );
        // 发出去的是原始字节，不是那串 base64 文本
        assert_eq!(body_bytes(&request), raw.to_vec());
    }

    #[test]
    fn binary_with_invalid_base64_reports_readable_error() {
        let error = build_for_test(
            reqwest::Method::POST,
            "binary",
            "这不是base64!!!",
            "base64",
            &[],
        )
        .expect_err("非法 base64 必须被拒，而不是把乱码发出去");
        assert!(error.contains("不是合法的 base64"), "实际错误：{error}");
    }

    #[test]
    fn multipart_body_gets_boundary_content_type() {
        let parts = vec![test_part("note", "text", "hi")];
        let request = build_for_test(reqwest::Method::POST, "multipart", "", "text", &parts)
            .expect("构造 multipart 请求");

        let content_type = header_of(&request, "content-type");
        // 缺了 boundary，服务端根本没法切分正文
        assert!(
            content_type.starts_with("multipart/form-data; boundary="),
            "实际 content-type：{content_type}"
        );
    }

    #[test]
    fn get_and_head_never_carry_a_body() {
        // 哪怕前端把 binary 和一堆分段都传过来，GET 也不该带请求体
        let parts = vec![test_part("note", "text", "hi")];
        for method in [reqwest::Method::GET, reqwest::Method::HEAD] {
            let request = build_for_test(method.clone(), "multipart", "IGNORE_ME", "text", &parts)
                .expect("GET/HEAD 不该因为请求体参数报错");
            assert!(request.body().is_none(), "{method} 不该有请求体");
            assert_eq!(header_of(&request, "content-type"), "");
        }
    }

    /// 起一个只收一次请求的本地服务，把 content-type 与原始正文交回来。
    fn spawn_capture_server() -> (String, std::thread::JoinHandle<(String, Vec<u8>)>) {
        let server = tiny_http::Server::http("127.0.0.1:0").expect("起本地测试服务");
        // to_ip() 而不是 match ListenAddr：Unix 变体只在 unix 上存在，
        // match 在 Windows 上会留一个不可达分支
        let addr = server.server_addr().to_ip().expect("测试只跑在 TCP 上");
        let base = format!("http://{addr}");
        let handle = std::thread::spawn(move || {
            let mut request = server
                .recv_timeout(Duration::from_secs(10))
                .expect("收请求失败")
                .expect("十秒内应当收到请求");
            let content_type = request
                .headers()
                .iter()
                .find(|header| header.field.equiv("content-type"))
                .map(|header| header.value.as_str().to_string())
                .unwrap_or_default();
            let mut body = Vec::new();
            std::io::Read::read_to_end(request.as_reader(), &mut body).expect("读请求体");
            request
                .respond(tiny_http::Response::from_string("ok"))
                .expect("回响应");
            (content_type, body)
        });
        (base, handle)
    }

    fn post_to(
        url: String,
        body_type: &str,
        body: &str,
        encoding: &str,
        parts: Vec<MultipartPart>,
    ) -> ExecuteInput {
        ExecuteInput {
            method: "POST".to_string(),
            url,
            headers: Vec::new(),
            body_type: body_type.to_string(),
            body: body.to_string(),
            body_encoding: encoding.to_string(),
            parts,
            timeout_ms: 5_000,
        }
    }

    #[tokio::test]
    async fn multipart_round_trip_keeps_every_part_and_file_name() {
        let (base, handle) = spawn_capture_server();
        let file_bytes = b"hello, file".to_vec();
        let parts = vec![
            test_part("note", "text", "一段说明"),
            MultipartPart {
                key: "upload".to_string(),
                kind: "file".to_string(),
                value: base64::engine::general_purpose::STANDARD.encode(&file_bytes),
                filename: Some("报告.txt".to_string()),
                content_type: Some("text/plain".to_string()),
            },
        ];

        let outcome = send_once(&post_to(
            format!("{base}/upload"),
            "multipart",
            "",
            "text",
            parts,
        ))
        .await
        .expect("multipart 请求应当成功");
        assert_eq!(outcome.status, 200);

        let (content_type, body) = handle.join().expect("服务线程应当正常结束");
        assert!(
            content_type.starts_with("multipart/form-data; boundary="),
            "实际 content-type：{content_type}"
        );

        let text = String::from_utf8_lossy(&body);
        // 两个分段 → 两行 Content-Disposition；少一个就说明某段被吞了
        assert_eq!(
            text.matches("Content-Disposition: form-data").count(),
            2,
            "分段数不对：{text}"
        );
        assert!(text.contains("name=\"note\""), "文本分段的字段名丢了");
        assert!(text.contains("一段说明"), "文本分段的正文丢了");
        assert!(text.contains("name=\"upload\""), "文件分段的字段名丢了");
        // 文件名必须带上：少了它服务端只会看到一坨匿名字节
        assert!(text.contains("filename="), "文件分段缺 filename：{text}");
        assert!(text.contains("报告"), "文件名没带对：{text}");
        // reqwest 渲染分段头时用的是 "Content-Type: "（首字母大写），比对时统一小写
        assert!(
            text.to_lowercase().contains("content-type: text/plain"),
            "文件分段的 mime 丢了：{text}"
        );
        // 正文里应当是原始字节，而不是 base64 文本
        assert!(
            body.windows(file_bytes.len())
                .any(|window| window == file_bytes.as_slice()),
            "文件内容没有按原始字节发出"
        );
        assert!(
            !text.contains("aGVsbG8sIGZpbGU="),
            "文件内容被当成 base64 文本发出去了"
        );
    }

    #[tokio::test]
    async fn xml_round_trip_sends_the_text_as_is() {
        let (base, handle) = spawn_capture_server();
        let payload = "<a>1</a>";

        let outcome = send_once(&post_to(
            format!("{base}/xml"),
            "xml",
            payload,
            "text",
            Vec::new(),
        ))
        .await
        .expect("xml 请求应当成功");
        assert_eq!(outcome.status, 200);

        let (content_type, body) = handle.join().expect("服务线程应当正常结束");
        assert_eq!(content_type, "application/xml");
        assert_eq!(body, payload.as_bytes());
    }

    #[tokio::test]
    async fn binary_round_trip_sends_raw_bytes() {
        let (base, handle) = spawn_capture_server();
        let raw = vec![0x00u8, 0x01, 0x02, 0xff];
        let encoded = base64::engine::general_purpose::STANDARD.encode(&raw);

        let outcome = send_once(&post_to(
            format!("{base}/bin"),
            "binary",
            &encoded,
            "base64",
            Vec::new(),
        ))
        .await
        .expect("binary 请求应当成功");
        assert_eq!(outcome.status, 200);

        let (content_type, body) = handle.join().expect("服务线程应当正常结束");
        assert_eq!(content_type, "application/octet-stream");
        assert_eq!(body, raw);
    }

    #[tokio::test]
    async fn multipart_with_invalid_file_base64_fails_before_sending() {
        let parts = vec![MultipartPart {
            key: "upload".to_string(),
            kind: "file".to_string(),
            value: "@@not-base64@@".to_string(),
            filename: Some("a.bin".to_string()),
            content_type: None,
        }];

        // 地址指向一个不会有人监听的地方：如果它真去发了，错误会是「无法连接」
        let error = send_once(&post_to(
            "http://127.0.0.1:1/upload".to_string(),
            "multipart",
            "",
            "text",
            parts,
        ))
        .await
        .expect_err("非法 base64 必须被拒");
        assert!(error.contains("不是合法的 base64"), "实际错误：{error}");
    }
}
