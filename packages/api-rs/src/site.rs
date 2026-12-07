//! What the server sends besides the API: security headers on every response,
//! the dashboard build in production, and a landing page otherwise.

use std::path::{Component, Path, PathBuf};

use axum::http::header::{HeaderName, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};

const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; \
     style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";

/// Add the security headers. `https` says the request came through an HTTPS proxy.
pub fn add_security_headers(headers: &mut HeaderMap, production: bool, https: bool) {
    let mut set = |name: &'static str, value: &'static str| {
        headers.insert(HeaderName::from_static(name), HeaderValue::from_static(value));
    };

    set("x-content-type-options", "nosniff");
    set("x-frame-options", "DENY");
    set("x-xss-protection", "1; mode=block");
    set("referrer-policy", "strict-origin-when-cross-origin");

    if production {
        set("content-security-policy", CONTENT_SECURITY_POLICY);

        if https {
            set("strict-transport-security", "max-age=31536000; includeSubDomains");
        }
    }
}

/// Where the dashboard build is: `DASHBOARD_DIR`, or `packages/dashboard/dist`
/// next to this crate's sources.
pub fn dashboard_dir() -> PathBuf {
    match std::env::var("DASHBOARD_DIR") {
        Ok(dir) if !dir.is_empty() => PathBuf::from(dir),
        _ => Path::new(env!("CARGO_MANIFEST_DIR")).join("../dashboard/dist"),
    }
}

/// The media type of a file, spelled as Bun spells it for the same file.
fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|ext| ext.to_str()).unwrap_or("") {
        "html" => "text/html;charset=utf-8",
        "js" | "mjs" => "text/javascript;charset=utf-8",
        "css" => "text/css;charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Undo percent-encoding. None if it is malformed or does not decode to UTF-8.
fn percent_decode(path: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(path.len());
    let mut rest = path.as_bytes();

    while let Some((&byte, tail)) = rest.split_first() {
        if byte == b'%' {
            let hex = std::str::from_utf8(tail.get(..2)?).ok()?;

            bytes.push(u8::from_str_radix(hex, 16).ok()?);
            rest = &tail[2..];
        } else {
            bytes.push(byte);
            rest = tail;
        }
    }

    String::from_utf8(bytes).ok()
}

/// The file a URL path names inside `root`, or None if it tries to leave it.
/// The path is decoded first, so an encoded `..` is caught like a plain one.
fn resolve(root: &Path, url_path: &str) -> Option<PathBuf> {
    let decoded = percent_decode(url_path)?;

    if decoded.contains(['\\', '\0']) {
        return None;
    }

    let relative = Path::new(decoded.trim_start_matches('/'));

    relative
        .components()
        .all(|part| matches!(part, Component::Normal(_)))
        .then(|| root.join(relative))
}

async fn send_file(path: &Path) -> Option<Response> {
    let bytes = tokio::fs::read(path).await.ok()?;

    Some(([(CONTENT_TYPE, content_type(path))], bytes).into_response())
}

/// Serve a file of the dashboard build. A path that is not a file and has no
/// extension is a client-side route, so it gets `index.html`.
pub async fn serve_dashboard(root: &Path, url_path: &str) -> Response {
    let index = root.join("index.html");
    let not_found = || {
        (
            StatusCode::NOT_FOUND,
            [(CONTENT_TYPE, "text/plain; charset=UTF-8")],
            "404 Not Found",
        )
            .into_response()
    };

    if url_path == "/" {
        return send_file(&index).await.unwrap_or_else(not_found);
    }

    let Some(file) = resolve(root, url_path) else {
        return not_found();
    };

    if let Some(response) = send_file(&file).await {
        return response;
    }

    if url_path.contains('.') {
        return not_found();
    }

    send_file(&index).await.unwrap_or_else(not_found)
}

/// The page at `/` when no dashboard build is served. Byte for byte the Bun server's.
pub fn landing_page(production: bool, port: u16) -> Response {
    let hint = if production {
        "<p>Dashboard not built yet. Run <code>bun run build</code> or use <code>bun run dev</code> for development.</p>"
    } else {
        "<p><strong>Development mode:</strong> Use <a href=\"http://localhost:4001\">http://localhost:4001</a> for the dashboard (with hot reload).</p>"
    };

    let html = format!(
        r#"
      <!DOCTYPE html>
      <html>
        <head><title>Abbacchio API</title></head>
        <body style="font-family: system-ui; padding: 2rem; max-width: 600px; margin: 0 auto;">
          <h1>Abbacchio API</h1>
          <p><em>Real-time log viewer for Pino, Winston, Bunyan, and more</em></p>
          {hint}
          <h2>API Endpoints</h2>
          <ul>
            <li><code>POST /api/logs</code> - Ingest standard logs</li>
            <li><code>POST /v1/logs</code> - Ingest OTLP JSON logs</li>
            <li><code>POST /v1/metrics</code> - Ingest OTLP JSON metrics</li>
            <li><code>POST /v1/traces</code> - Ingest OTLP JSON traces</li>
            <li><code>GET /api/logs</code> - Get buffered logs</li>
            <li><code>DELETE /api/logs</code> - Clear logs</li>
            <li><code>GET /api/metrics</code> - Get buffered metrics</li>
            <li><code>GET /api/traces</code> - Get buffered traces</li>
            <li><code>GET /api/channels</code> - List channels</li>
            <li><code>GET /api/stats</code> - Server statistics</li>
            <li><code>POST /api/sql</code> - Execute SQL queries</li>
          </ul>
          <h2>Test</h2>
          <pre>curl -X POST http://localhost:{port}/api/logs \
  -H "Content-Type: application/json" \
  -d '{{"level":30,"msg":"Hello from curl"}}'</pre>
        </body>
      </html>
    "#
    );

    ([(CONTENT_TYPE, "text/html; charset=UTF-8")], html).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_url_path_cannot_leave_the_dashboard_directory() {
        let root = Path::new("/srv/dist");

        assert_eq!(
            resolve(root, "/assets/app.js"),
            Some(PathBuf::from("/srv/dist/assets/app.js"))
        );
        assert_eq!(resolve(root, "/../secret"), None);
        assert_eq!(resolve(root, "/assets/../../secret"), None);
        assert_eq!(resolve(root, "/%2e%2e/secret"), None);
        assert_eq!(resolve(root, "/a%5c..%5csecret"), None);
        assert_eq!(resolve(root, "/bad%zz"), None);
        assert_eq!(
            resolve(root, "/my%20file.txt"),
            Some(PathBuf::from("/srv/dist/my file.txt"))
        );
        assert_eq!(
            resolve(root, "//etc/passwd"),
            Some(PathBuf::from("/srv/dist/etc/passwd"))
        );
    }

    #[tokio::test]
    async fn serves_files_and_falls_back_to_the_index_for_client_routes() {
        let root = std::env::temp_dir().join(format!("abbacchio-site-{}", crate::model::next_id()));

        std::fs::create_dir_all(root.join("assets")).unwrap();
        std::fs::write(root.join("index.html"), "<html>index</html>").unwrap();
        std::fs::write(root.join("assets/app.js"), "console.log(1)").unwrap();

        let body = |response: Response| async move {
            let status = response.status();
            let kind = response
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_owned();
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();

            (status, kind, String::from_utf8_lossy(&bytes).into_owned())
        };

        let (status, kind, text) = body(serve_dashboard(&root, "/assets/app.js").await).await;

        assert_eq!(
            (status, kind.as_str(), text.as_str()),
            (StatusCode::OK, "text/javascript;charset=utf-8", "console.log(1)")
        );

        assert_eq!(body(serve_dashboard(&root, "/").await).await.2, "<html>index</html>");
        assert_eq!(
            body(serve_dashboard(&root, "/channel/web").await).await.2,
            "<html>index</html>"
        );
        assert_eq!(
            body(serve_dashboard(&root, "/missing.png").await).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            body(serve_dashboard(&root, "/../index.html").await).await.0,
            StatusCode::NOT_FOUND
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn production_adds_the_content_policy_and_https_adds_hsts() {
        let mut dev = HeaderMap::new();
        let mut prod = HeaderMap::new();

        add_security_headers(&mut dev, false, true);
        add_security_headers(&mut prod, true, true);

        assert_eq!(dev.get("x-frame-options").unwrap(), "DENY");
        assert!(dev.get("content-security-policy").is_none());
        assert!(prod.get("content-security-policy").is_some());
        assert!(prod.get("strict-transport-security").is_some());
    }
}
