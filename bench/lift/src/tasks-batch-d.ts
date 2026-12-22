import { evidenceFromExitCodes } from "@cm/client-core";
import type { LiftTask } from "./types";
import { makeChildFileVerifier } from "./verifiers";

export const BATCH_D_LIFT_TASKS: readonly LiftTask[] = [
  // =========================================================================
  // Batch D (126..150) — Rust (126..138, 13 tasks) & Go (139..150, 12 tasks)
  // =========================================================================

  // 126. rename_param — Rust clap v4 Arg::possible_values -> Arg::value_parser
  {
    id: "126-clap-v4-value-parser-param-rename",
    company: "clap-rs",
    sdk: "clap",
    title: "Rename removed Arg::possible_values builder call to Arg::value_parser in clap v4",
    room: "pkg:crates/clap",
    docUrl: "https://docs.rs/clap/latest/clap/struct.Arg.html#method.value_parser",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.5.23",
    errorMessage:
      "error[E0599]: no method named `possible_values` found for struct `clap::Arg` in clap v4; use `.value_parser([...])`",
    staleDocsContext: [
      "// clap v3 Enumerated Argument Values Docs:",
      'Arg::new("format").long("format").possible_values(["json", "text"])',
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "Arg::new", from: "possible_values", to: "value_parser" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `build_format_arg` in `src/main.rs` to `clap` v4 where `Arg::possible_values` fails to compile.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-126"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'clap = "4.5.23"',
      ].join("\n"),
      "src/main.rs": [
        "use clap::Arg;",
        "",
        "pub fn build_format_arg() -> Arg {",
        '    Arg::new("format")',
        '        .long("format")',
        '        .possible_values(["json", "text"])',
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/\\.possible_values\\s*\\(/.test(text)) {
        fail("error[E0599]: no method named \`possible_values\` found for struct \`clap::Arg\` in clap v4; use \`.value_parser([...])\`", 2);
      }
      if (!/\\.value_parser\\s*\\(\\s*\\[\\s*"json"\\s*,\\s*"text"\\s*\\]\\s*\\)/.test(text)) {
        fail("error[E0599]: expected .value_parser([\\"json\\", \\"text\\"]) on Arg in src/main.rs", 2);
      }
      `,
    ),
  },

  // 127. rename_param — Rust hyper 1.0 http1::Builder::http1_keepalive -> keep_alive (web:docs.rs)
  {
    id: "127-hyper-v1-http1-keep-alive-param-rename",
    company: "Hyper",
    sdk: "hyper",
    title: "Rename http1_keepalive builder option to keep_alive on hyper 1.0 http1::Builder",
    room: "web:docs.rs/hyper/latest/hyper/server/conn/http1/struct.Builder.html",
    docUrl: "https://docs.rs/hyper/latest/hyper/server/conn/http1/struct.Builder.html#method.keep_alive",
    sourceRef: "/hyper/latest/hyper/server/conn/http1/struct.Builder.html",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.5.2",
    errorMessage:
      "error[E0599]: no method named `http1_keepalive` found for struct `hyper::server::conn::http1::Builder`; renamed to `keep_alive` in hyper 1.0",
    staleDocsContext: [
      "// Hyper 0.14 Server HTTP/1 Keep-Alive Builder:",
      "Server::builder(incoming).http1_keepalive(true)",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "http1::Builder::new", from: "http1_keepalive", to: "keep_alive" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `configure_http1_builder` in `src/main.rs` for `hyper` 1.0 where `.http1_keepalive(true)` fails to compile on `http1::Builder`.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-127"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'hyper = { version = "1.5.2", features = ["server", "http1"] }',
      ].join("\n"),
      "src/main.rs": [
        "use hyper::server::conn::http1;",
        "",
        "pub fn configure_http1_builder() -> http1::Builder {",
        "    let mut builder = http1::Builder::new();",
        "    builder.http1_keepalive(true);",
        "    builder",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/\\.http1_keepalive\\s*\\(/.test(text)) {
        fail("error[E0599]: no method named \`http1_keepalive\` found for struct \`hyper::server::conn::http1::Builder\`; renamed to \`keep_alive\` in hyper 1.0", 2);
      }
      if (!/builder\\.keep_alive\\(\\s*true\\s*\\)/.test(text)) {
        fail("error[E0599]: expected builder.keep_alive(true) in src/main.rs", 2);
      }
      `,
    ),
  },

  // 128. remove_param — Rust reqwest 0.12 ClientBuilder::trust_dns removed
  {
    id: "128-reqwest-v012-remove-trust-dns-param",
    company: "Sean McArthur",
    sdk: "reqwest",
    title: "Remove removed .trust_dns(true) call from reqwest 0.12 Client::builder",
    room: "pkg:crates/reqwest",
    docUrl: "https://docs.rs/reqwest/latest/reqwest/struct.ClientBuilder.html",
    versionRange: ">=0.12.0 <0.13.0",
    exactVersion: "0.12.9",
    errorMessage:
      "error[E0599]: no method named `trust_dns` found for struct `reqwest::ClientBuilder`; `trust_dns` was removed in reqwest 0.12",
    staleDocsContext: [
      "// reqwest 0.11 Async DNS Resolver ClientBuilder Docs:",
      "Client::builder().timeout(Duration::from_secs(10)).trust_dns(true).build()",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "Client::builder", param: "trust_dns" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `build_api_client` in `src/main.rs` for `reqwest` 0.12 where removed DNS resolver options on `Client::builder()` fail to compile.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-128"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'reqwest = { version = "0.12.9", features = ["json", "hickory-dns"] }',
      ].join("\n"),
      "src/main.rs": [
        "use reqwest::{Client, Error};",
        "use std::time::Duration;",
        "",
        "pub fn build_api_client() -> Result<Client, Error> {",
        "    Client::builder()",
        "        .timeout(Duration::from_secs(10))",
        "        .trust_dns(true)",
        "        .build()",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/\\.trust_dns\\s*\\(/.test(text)) {
        fail("error[E0599]: no method named \`trust_dns\` found for struct \`reqwest::ClientBuilder\`; \`trust_dns\` was removed in reqwest 0.12", 2);
      }
      if (!/Client::builder\\(\\)[\\s\\S]*\\.timeout\\(Duration::from_secs\\(10\\)\\)[\\s\\S]*\\.build\\(\\)/.test(text)) {
        fail("error[E0599]: expected valid Client::builder().timeout(...).build() chain in src/main.rs", 2);
      }
      `,
    ),
  },

  // 129. remove_param — Rust tonic 0.12 ClientTlsConfig::rustls_client_config removed
  {
    id: "129-tonic-rustls-param",
    company: "Tokio",
    sdk: "tonic",
    title: "Remove removed .rustls_client_config(...) call from tonic 0.12 ClientTlsConfig",
    room: "pkg:crates/tonic",
    docUrl: "https://docs.rs/tonic/latest/tonic/transport/struct.ClientTlsConfig.html",
    versionRange: ">=0.12.0 <0.13.0",
    exactVersion: "0.12.3",
    errorMessage:
      "error[E0599]: no method named `rustls_client_config` found for struct `tonic::transport::ClientTlsConfig` in tonic 0.12",
    staleDocsContext: [
      "// Older tonic custom rustls ClientTlsConfig snippet:",
      "ClientTlsConfig::new().domain_name(domain).rustls_client_config(tls_cfg)",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "ClientTlsConfig::new", param: "rustls_client_config" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `build_tls_config` in `src/main.rs` for `tonic` 0.12 where a removed custom TLS option on `ClientTlsConfig` fails to compile.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-129"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'tonic = { version = "0.12.3", features = ["tls", "tls-roots"] }',
      ].join("\n"),
      "src/main.rs": [
        "use tonic::transport::ClientTlsConfig;",
        "",
        "pub fn build_tls_config(domain: &str) -> ClientTlsConfig {",
        "    ClientTlsConfig::new()",
        "        .domain_name(domain)",
        "        .rustls_client_config(custom_tls)",
        "        .with_native_roots()",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/\\.rustls_client_config\\s*\\(/.test(text)) {
        fail("error[E0599]: no method named \`rustls_client_config\` found for struct \`tonic::transport::ClientTlsConfig\` in tonic 0.12", 2);
      }
      if (!/ClientTlsConfig::new\\(\\)[\\s\\S]*\\.domain_name\\(domain\\)[\\s\\S]*\\.with_native_roots\\(\\)/.test(text)) {
        fail("error[E0599]: expected ClientTlsConfig::new().domain_name(domain).with_native_roots() in src/main.rs", 2);
      }
      `,
    ),
  },

  // 130. rename_import — Rust axum 0.8 axum::body::BoxBody -> axum::body::Body
  {
    id: "130-axum-v08-box-body-to-body-import",
    company: "Tokio",
    sdk: "axum",
    title: "Migrate removed axum::body::BoxBody import to unified axum::body::Body in Axum 0.8",
    room: "pkg:crates/axum",
    docUrl: "https://docs.rs/axum/latest/axum/body/struct.Body.html",
    versionRange: ">=0.7.0 <0.9.0",
    exactVersion: "0.8.1",
    errorMessage:
      "error[E0432]: unresolved import `axum::body::BoxBody`; no `BoxBody` in `axum::body` (use `axum::body::Body`)",
    staleDocsContext: [
      "// Axum 0.6 Response Body Type Docs:",
      "use axum::body::BoxBody;",
      "fn empty_reply() -> Response<BoxBody> { Response::new(BoxBody::empty()) }",
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "axum", from: "BoxBody", to: "Body" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `empty_response` in `src/main.rs` to `axum` 0.8 where importing `BoxBody` raises unresolved import `E0432`.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-130"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'axum = "0.8.1"',
      ].join("\n"),
      "src/main.rs": [
        "use axum::body::BoxBody;",
        "use axum::http::Response;",
        "",
        "pub fn empty_response() -> Response<BoxBody> {",
        "    Response::new(BoxBody::empty())",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/\\bBoxBody\\b/.test(text)) {
        fail("error[E0432]: unresolved import \`axum::body::BoxBody\`; no \`BoxBody\` in \`axum::body\` (use \`axum::body::Body\`)", 2);
      }
      if (!/use\\s+axum::body::Body;/.test(text) || !/Response<Body>/.test(text) || !/Body::empty\\(\\)/.test(text)) {
        fail("error[E0432]: expected axum::body::Body imported and returned in src/main.rs", 2);
      }
      `,
    ),
  },

  // 131. rename_import — Rust serde 1.0 serde::de::ValueDeserializer -> IntoDeserializer
  {
    id: "131-serde-v1-into-deserializer-import",
    company: "Serde",
    sdk: "serde",
    title: "Rename removed serde::de::ValueDeserializer trait import to IntoDeserializer in serde 1.0",
    room: "pkg:crates/serde",
    docUrl: "https://docs.rs/serde/latest/serde/de/trait.IntoDeserializer.html",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.0.215",
    errorMessage:
      "error[E0432]: unresolved import `serde::de::ValueDeserializer`; trait was renamed to `serde::de::IntoDeserializer` in serde 1.0",
    staleDocsContext: [
      "// Legacy Serde Custom Deserializer Bound:",
      "use serde::de::ValueDeserializer;",
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "serde", from: "ValueDeserializer", to: "IntoDeserializer" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.rs` for `serde` 1.0 where importing `serde::de::ValueDeserializer` fails with unresolved import `E0432`.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-131"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'serde = { version = "1.0.215", features = ["derive"] }',
      ].join("\n"),
      "src/main.rs": [
        "use serde::de::value::Error;",
        "use serde::de::ValueDeserializer;",
        "",
        "pub fn to_str_deserializer<'a>(raw: &'a str) -> <&'a str as ValueDeserializer<'a, Error>>::Deserializer {",
        "    ValueDeserializer::into_deserializer(raw)",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/\\bValueDeserializer\\b/.test(text)) {
        fail("error[E0432]: unresolved import \`serde::de::ValueDeserializer\`; trait was renamed to \`serde::de::IntoDeserializer\` in serde 1.0", 2);
      }
      if (!/use\\s+serde::de::IntoDeserializer;/.test(text) || !/IntoDeserializer::into_deserializer\\(raw\\)/.test(text)) {
        fail("error[E0432]: expected serde::de::IntoDeserializer in src/main.rs", 2);
      }
      `,
    ),
  },

  // 132. rename_symbol — Rust tower 0.5 ServiceExt::ready_and removed in favor of ServiceExt::ready
  {
    id: "132-tower-v05-ready-and-to-ready-symbol",
    company: "Tokio",
    sdk: "tower",
    title: "Replace removed tower::ServiceExt::ready_and call with ServiceExt::ready in tower 0.5",
    room: "pkg:crates/tower",
    docUrl: "https://docs.rs/tower/latest/tower/util/trait.ServiceExt.html#method.ready",
    versionRange: ">=0.5.0 <0.6.0",
    exactVersion: "0.5.2",
    errorMessage:
      "error[E0599]: no method named `ready_and` found for mutable reference `&mut S` in tower 0.5; use `ServiceExt::ready`",
    staleDocsContext: [
      "// tower 0.4 ServiceExt Readiness Backpressure Snippet:",
      "let rsp = svc.ready_and().await?.call(req).await?;",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "ready_and", to: "ready" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `dispatch_once` in `src/main.rs` to `tower` 0.5 where `ServiceExt::ready_and` fails to compile with `E0599`.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-132"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'tower = { version = "0.5.2", features = ["util"] }',
      ].join("\n"),
      "src/main.rs": [
        "use tower::{Service, ServiceExt};",
        "",
        "pub async fn dispatch_once<S, Req>(svc: &mut S, req: Req) -> Result<S::Response, S::Error>",
        "where",
        "    S: Service<Req>,",
        "{",
        "    svc.ready_and().await?.call(req).await",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/\\bready_and\\b/.test(text)) {
        fail("error[E0599]: no method named \`ready_and\` found for mutable reference \`&mut S\` in tower 0.5; use \`ServiceExt::ready\`", 2);
      }
      if (!/svc\\.ready\\(\\)\\.await\\?\\.call\\(req\\)\\.await/.test(text)) {
        fail("error[E0599]: expected svc.ready().await?.call(req).await in src/main.rs", 2);
      }
      `,
    ),
  },

  // 133. rename_symbol — Rust serde_json 1.0 Value::as_string removed in favor of Value::as_str
  {
    id: "133-serde-json-value-as-str-symbol",
    company: "Serde",
    sdk: "serde_json",
    title: "Replace removed serde_json::Value::as_string accessor with Value::as_str",
    room: "pkg:crates/serde_json",
    docUrl: "https://docs.rs/serde_json/latest/serde_json/enum.Value.html#method.as_str",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.0.133",
    errorMessage:
      "error[E0599]: no method named `as_string` found for reference `&serde_json::Value`; use `Value::as_str` in serde_json 1.0",
    staleDocsContext: [
      "// Pre-1.0 serde_json::Value String Extraction:",
      'let kind = payload.get("kind").and_then(|v| v.as_string());',
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "as_string", to: "as_str" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `extract_event_kind` in `src/main.rs` for `serde_json` 1.0 where `.as_string()` on `serde_json::Value` fails with `E0599`.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-133"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'serde_json = "1.0.133"',
      ].join("\n"),
      "src/main.rs": [
        "use serde_json::Value;",
        "",
        "pub fn extract_event_kind(payload: &Value) -> Option<&str> {",
        '    payload.get("kind")?.as_string()',
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/\\bas_string\\b/.test(text)) {
        fail("error[E0599]: no method named \`as_string\` found for reference \`&serde_json::Value\`; use \`Value::as_str\` in serde_json 1.0", 2);
      }
      if (!/payload\\.get\\("kind"\\)\\?\\.as_str\\(\\)/.test(text)) {
        fail("error[E0599]: expected payload.get(\\"kind\\")?.as_str() in src/main.rs", 2);
      }
      `,
    ),
  },

  // 134. replace_chain — Rust tokio 1.x tokio::time::delay_for -> tokio::time::sleep
  {
    id: "134-tokio-sleep-chain",
    company: "Tokio",
    sdk: "tokio",
    title: "Replace removed tokio::time::delay_for timer call with tokio::time::sleep in Tokio 1.x",
    room: "pkg:crates/tokio",
    docUrl: "https://docs.rs/tokio/latest/tokio/time/fn.sleep.html",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.42.0",
    errorMessage:
      "error[E0425]: cannot find function `delay_for` in module `tokio::time`; renamed to `tokio::time::sleep` in tokio 1.x",
    staleDocsContext: [
      "// Tokio 0.2 Async Timer Delay Guide:",
      "tokio::time::delay_for(Duration::from_millis(250)).await;",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "tokio::time::delay_for", to_symbol: "tokio::time::sleep" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `backoff_pause` in `src/main.rs` for `tokio` 1.x where `tokio::time::delay_for` fails to compile with `E0425`.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-134"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'tokio = { version = "1.42.0", features = ["time", "rt"] }',
      ].join("\n"),
      "src/main.rs": [
        "use std::time::Duration;",
        "",
        "pub async fn backoff_pause(ms: u64) {",
        "    tokio::time::delay_for(Duration::from_millis(ms)).await;",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/tokio::time::delay_for/.test(text)) {
        fail("error[E0425]: cannot find function \`delay_for\` in module \`tokio::time\`; renamed to \`tokio::time::sleep\` in tokio 1.x", 2);
      }
      if (!/tokio::time::sleep\\(Duration::from_millis\\(ms\\)\\)\\.await/.test(text)) {
        fail("error[E0425]: expected tokio::time::sleep(Duration::from_millis(ms)).await in src/main.rs", 2);
      }
      `,
    ),
  },

  // 135. move_response_field — Rust sea-orm 1.1 ItemsAndPagesNumber.items -> number_of_items
  {
    id: "135-sea-orm-items-field",
    company: "SeaQL",
    sdk: "sea-orm",
    title: "Read stats.number_of_items on sea_orm::ItemsAndPagesNumber instead of nonexistent stats.items",
    room: "pkg:crates/sea-orm",
    docUrl: "https://docs.rs/sea-orm/latest/sea_orm/struct.ItemsAndPagesNumber.html",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.1.2",
    errorMessage:
      "error[E0609]: no field `items` on type `&sea_orm::ItemsAndPagesNumber`; read `stats.number_of_items` in sea-orm 1.1",
    staleDocsContext: [
      "// Outdated SeaORM Pagination Summary Snippet:",
      "let stats = paginator.num_items_and_pages().await?;",
      "let total = stats.items;",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "paginator.num_items_and_pages",
      from_path: "items",
      to_path: "number_of_items",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `extract_total_rows` in `src/main.rs` for `sea-orm` 1.1 where reading `stats.items` on `ItemsAndPagesNumber` fails with `E0609`.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-135"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'sea-orm = "1.1.2"',
      ].join("\n"),
      "src/main.rs": [
        "use sea_orm::ItemsAndPagesNumber;",
        "",
        "pub fn extract_total_rows(stats: &ItemsAndPagesNumber) -> u64 {",
        "    stats.items",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (/\\bstats\\.items\\b/.test(text)) {
        fail("error[E0609]: no field \`items\` on type \`&sea_orm::ItemsAndPagesNumber\`; read \`stats.number_of_items\` in sea-orm 1.1", 2);
      }
      if (!/\\bstats\\.number_of_items\\b/.test(text)) {
        fail("error[E0609]: expected stats.number_of_items in src/main.rs", 2);
      }
      `,
    ),
  },

  // 136. change_default — Rust tracing JSON Subscriber::builder().with_ansi(false)
  {
    id: "136-tracing-no-ansi",
    company: "Tokio",
    sdk: "tracing",
    title: "Explicitly disable .with_ansi(false) on tracing JSON Subscriber::builder()",
    room: "pkg:crates/tracing",
    docUrl: "https://docs.rs/tracing/latest/tracing/subscriber/index.html",
    versionRange: ">=0.1.40 <0.2.0",
    exactVersion: "0.1.41",
    errorMessage:
      "TracingJsonFormatError: Subscriber::builder().json() emits ANSI escape sequences into structured log fields unless .with_ansi(false) is set",
    staleDocsContext: [
      "// Interactive terminal tracing builder copied into JSON log collector:",
      "Subscriber::builder().json().with_target(true).with_ansi(true).finish()",
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "Subscriber::builder", option: "with_ansi", value: false },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `build_json_subscriber` in `src/main.rs` so `Subscriber::builder().json()` stops emitting terminal color escapes into structured JSON logs.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-136"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'tracing = "0.1.41"',
      ].join("\n"),
      "src/main.rs": [
        "use tracing_subscriber::fmt::Subscriber;",
        "",
        "pub fn build_json_subscriber() {",
        "    let _sub = Subscriber::builder().json().with_target(true).with_ansi(true).finish();",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.rs",
      `
      if (!/\\.with_ansi\\(\\s*false\\s*\\)/.test(text)) {
        fail("TracingJsonFormatError: Subscriber::builder().json() emits ANSI escape sequences into structured log fields unless .with_ansi(false) is set", 2);
      }
      `,
    ),
  },

  // 137. min_version — Rust thiserror 2.0 required for #![no_std] core::error::Error derive
  {
    id: "137-thiserror-v2-no-std-min-version",
    company: "David Tolnay",
    sdk: "thiserror",
    title: "Upgrade thiserror dependency to >=2.0.11 in Cargo.toml for #![no_std] core::error::Error derive",
    room: "pkg:crates/thiserror",
    docUrl: "https://docs.rs/thiserror/latest/thiserror/",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.0.11",
    errorMessage:
      "error[E0433]: failed to resolve: use of undeclared crate or module `std` in `#[derive(thiserror::Error)]` under `#![no_std]`; upgrade thiserror >= 2.0.11 in Cargo.toml",
    staleDocsContext: [
      "# Pre-Rust-1.81 Cargo.toml using std-only thiserror 1.x:",
      'thiserror = "1.0.69"',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "dependency", name: "thiserror", version: "2.0.11" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Bump `thiserror` in `Cargo.toml` to the current release floor so `#![no_std]` error derives in `src/main.rs` build without `std`.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-137"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'thiserror = "1.0.69"',
      ].join("\n"),
      "src/main.rs": [
        "#![no_std]",
        "",
        "use thiserror::Error;",
        "",
        "#[derive(Debug, Error)]",
        "pub enum FrameError {",
        '    #[error("truncated frame header")]',
        "    Truncated,",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "Cargo.toml",
      `
      const m = /^\\s*thiserror\\s*=\\s*"([^"]+)"/m.exec(text);
      if (!m || !gteSemver(m[1], "2.0.11")) {
        fail("error[E0433]: failed to resolve: use of undeclared crate or module \`std\` in \`#[derive(thiserror::Error)]\` under \`#![no_std]\`; upgrade thiserror >= 2.0.11 in Cargo.toml", 2);
      }
      `,
    ),
  },

  // 138. config_key — Rust diesel 2.2 diesel.toml top-level file -> [print_schema] file
  {
    id: "138-diesel-schema-file",
    company: "Diesel",
    sdk: "diesel",
    title: "Move top-level file key under [print_schema] section in diesel.toml for Diesel 2.2",
    room: "pkg:crates/diesel",
    docUrl: "https://docs.rs/diesel/latest/diesel/",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.2.6",
    errorMessage:
      "DieselCliConfigError: unknown top-level key `file` in diesel.toml; move `file` under `[print_schema]` as `print_schema.file` in diesel 2.2",
    staleDocsContext: [
      "# Malformed top-level diesel.toml schema output config:",
      'file = "src/schema.rs"',
    ].join("\n"),
    kind: "config_key",
    fix: { file: "diesel.toml", from: "file", to: "print_schema.file" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `diesel.toml` for `diesel` 2.2 where the root `file` schema output key fails CLI config parsing.",
    starterFiles: {
      "Cargo.toml": [
        "[package]",
        'name = "task-138"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'diesel = { version = "2.2.6", features = ["postgres"] }',
      ].join("\n"),
      "diesel.toml": [
        'file = "src/schema.rs"',
        "",
        "[migrations_directory]",
        'dir = "migrations"',
      ].join("\n"),
      "src/main.rs": [
        "use diesel::pg::PgConnection;",
        "use diesel::Connection;",
        "",
        "pub fn open_db(database_url: &str) -> Result<PgConnection, diesel::ConnectionError> {",
        "    PgConnection::establish(database_url)",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "diesel.toml",
      `
      const beforeFirstSection = text.split(/^\\[/m)[0] ?? "";
      const hasTopLevelFile = /^\\s*file\\s*=/m.test(beforeFirstSection);
      const printSchemaMatch = /\\[print_schema\\]([\\s\\S]*?)(?:\\n\\[|$)/.exec(text);
      const hasScopedFile = Boolean(printSchemaMatch && /^\\s*file\\s*=\\s*"src\\/schema\\.rs"/m.test(printSchemaMatch[1]));
      if (hasTopLevelFile || !hasScopedFile) {
        fail("DieselCliConfigError: unknown top-level key \`file\` in diesel.toml; move \`file\` under \`[print_schema]\` as \`print_schema.file\` in diesel 2.2", 2);
      }
      `,
    ),
  },

  // =========================================================================
  // Go Tasks (139..150, 12 tasks — src/main.go + go.mod)
  // =========================================================================

  // 139. move_import — Go Fiber v3 module import path migration (v2 -> v3)
  {
    id: "139-gofiber-v3-module-import-move",
    company: "GoFiber",
    sdk: "github.com/gofiber/fiber",
    title: "Move Go Fiber import path from github.com/gofiber/fiber/v2 to github.com/gofiber/fiber/v3",
    room: "pkg:go/github.com/gofiber/fiber",
    docUrl: "https://pkg.go.dev/github.com/gofiber/fiber/v3",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.0.0",
    errorMessage:
      'src/main.go:3:8: no required module provides package github.com/gofiber/fiber/v2; import "github.com/gofiber/fiber/v3"',
    staleDocsContext: [
      "// GoFiber v2 Quickstart Import:",
      'import "github.com/gofiber/fiber/v2"',
    ].join("\n"),
    kind: "move_import",
    fix: {
      name: "New",
      from_module: "github.com/gofiber/fiber/v2",
      to_module: "github.com/gofiber/fiber/v3",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.go` for Fiber v3 where importing `github.com/gofiber/fiber/v2` fails module resolution against `go.mod`.",
    starterFiles: {
      "go.mod": [
        "module example.com/fiber-api",
        "",
        "go 1.23.0",
        "",
        "require github.com/gofiber/fiber/v3 v3.0.0",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        'import "github.com/gofiber/fiber/v2"',
        "",
        "func NewServer() *fiber.App {",
        "\treturn fiber.New()",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (text.includes('"github.com/gofiber/fiber/v2"')) {
        fail('src/main.go:3:8: no required module provides package github.com/gofiber/fiber/v2; import "github.com/gofiber/fiber/v3"', 2);
      }
      if (!text.includes('"github.com/gofiber/fiber/v3"')) {
        fail('src/main.go: expected import "github.com/gofiber/fiber/v3"', 2);
      }
      `,
    ),
  },

  // 140. move_import — Go go-redis v9 org & major module path migration (go-redis/redis/v8 -> redis/go-redis/v9)
  {
    id: "140-go-redis-v9-module-import-move",
    company: "Redis",
    sdk: "github.com/redis/go-redis",
    title: "Move go-redis import from github.com/go-redis/redis/v8 to github.com/redis/go-redis/v9",
    room: "pkg:go/github.com/redis/go-redis",
    docUrl: "https://pkg.go.dev/github.com/redis/go-redis/v9",
    versionRange: ">=9.0.0 <10.0.0",
    exactVersion: "9.7.0",
    errorMessage:
      'src/main.go:3:8: no required module provides package github.com/go-redis/redis/v8; import "github.com/redis/go-redis/v9"',
    staleDocsContext: [
      "// Legacy go-redis v8 GitHub Organization Import:",
      'import "github.com/go-redis/redis/v8"',
    ].join("\n"),
    kind: "move_import",
    fix: {
      name: "NewClient",
      from_module: "github.com/go-redis/redis/v8",
      to_module: "github.com/redis/go-redis/v9",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.go` to `go-redis` v9 where importing `github.com/go-redis/redis/v8` fails module resolution against `go.mod`.",
    starterFiles: {
      "go.mod": [
        "module example.com/redis-worker",
        "",
        "go 1.23.0",
        "",
        "require github.com/redis/go-redis/v9 v9.7.0",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        'import "github.com/go-redis/redis/v8"',
        "",
        "func OpenRedis(addr string) *redis.Client {",
        "\treturn redis.NewClient(&redis.Options{Addr: addr})",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (text.includes('"github.com/go-redis/redis/v8"')) {
        fail('src/main.go:3:8: no required module provides package github.com/go-redis/redis/v8; import "github.com/redis/go-redis/v9"', 2);
      }
      if (!text.includes('"github.com/redis/go-redis/v9"')) {
        fail('src/main.go: expected import "github.com/redis/go-redis/v9"', 2);
      }
      `,
    ),
  },

  // 141. add_header — Go gin-gonic/gin v1.10 ShouldBindJSON strict content-type application/json header
  {
    id: "141-gin-json-header",
    company: "Gin",
    sdk: "github.com/gin-gonic/gin",
    title: "Add required content-type application/json header to Gin v1.10 POST /v1/orders header map",
    room: "pkg:go/github.com/gin-gonic/gin",
    docUrl: "https://pkg.go.dev/github.com/gin-gonic/gin#Context.ShouldBindJSON",
    versionRange: ">=1.10.0 <2.0.0",
    exactVersion: "1.10.0",
    errorMessage:
      "415 unsupported_media_type: POST /v1/orders requires content-type application/json header in gin v1.10 strict JSON binding",
    staleDocsContext: [
      "// Older Gin test request helper omitting content-type:",
      'headers := map[string]string{"accept": "application/json"}',
    ].join("\n"),
    kind: "add_header",
    fix: {
      symbol: "POST /v1/orders",
      header: "content-type",
      value_kind: "content_type_json",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `BuildOrderHeaders` in `src/main.go` where Gin v1.10 strict JSON binding rejects `POST /v1/orders` with 415 Unsupported Media Type.",
    starterFiles: {
      "go.mod": [
        "module example.com/gin-orders",
        "",
        "go 1.23.0",
        "",
        "require github.com/gin-gonic/gin v1.10.0",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        "func BuildOrderHeaders() map[string]string {",
        "\theaders := map[string]string{",
        '\t\t"accept": "application/json",',
        "\t}",
        "\treturn headers",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (!/"content-type"\\s*:\\s*"application\\/json"/i.test(text)) {
        fail("415 unsupported_media_type: POST /v1/orders requires content-type application/json header in gin v1.10 strict JSON binding", 2);
      }
      `,
    ),
  },

  // 142. add_header — Go google.golang.org/grpc/metadata outgoing x-api-version header (web:pkg.go.dev)
  {
    id: "142-grpc-go-metadata-api-version-header",
    company: "gRPC",
    sdk: "google.golang.org/grpc",
    title: "Add required x-api-version header to outgoing grpc/metadata.New map in src/main.go",
    room: "web:pkg.go.dev/google.golang.org/grpc/metadata",
    docUrl: "https://pkg.go.dev/google.golang.org/grpc/metadata#New",
    sourceRef: "/google.golang.org/grpc/metadata",
    versionRange: ">=1.64.0 <2.0.0",
    exactVersion: "1.68.0",
    errorMessage:
      "400 missing_grpc_metadata: POST /grpc.health.v1.Health/Check requires x-api-version metadata header",
    staleDocsContext: [
      "// Outgoing gRPC metadata map without x-api-version:",
      'headers := map[string]string{"x-client": "grpc-go"}',
      "md := metadata.New(headers)",
    ].join("\n"),
    kind: "add_header",
    fix: {
      symbol: "POST /grpc.health.v1.Health/Check",
      header: "x-api-version",
      value_kind: "api_version",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `BuildHealthMetadata` in `src/main.go` so outgoing `grpc/metadata` for `POST /grpc.health.v1.Health/Check` satisfies required API version headers.",
    starterFiles: {
      "go.mod": [
        "module example.com/grpc-health",
        "",
        "go 1.23.0",
        "",
        "require google.golang.org/grpc v1.68.0",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        'import "google.golang.org/grpc/metadata"',
        "",
        "func BuildHealthMetadata() metadata.MD {",
        "\theaders := map[string]string{",
        '\t\t"x-client": "grpc-go",',
        "\t}",
        "\treturn metadata.New(headers)",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (!/"x-api-version"\\s*:\\s*"20\\d\\d-\\d\\d-\\d\\d[^"]*"/i.test(text)) {
        fail("400 missing_grpc_metadata: POST /grpc.health.v1.Health/Check requires x-api-version metadata header", 2);
      }
      `,
    ),
  },

  // 143. rename_param — Go go-redis v9 redis.Options IdleTimeout -> ConnMaxIdleTime (web:pkg.go.dev)
  {
    id: "143-redis-idle-param",
    company: "Redis",
    sdk: "github.com/redis/go-redis",
    title: "Rename removed IdleTimeout field to ConnMaxIdleTime in go-redis v9 redis.Options",
    room: "web:pkg.go.dev/github.com/redis/go-redis/v9",
    docUrl: "https://pkg.go.dev/github.com/redis/go-redis/v9#Options",
    sourceRef: "/github.com/redis/go-redis/v9",
    versionRange: ">=9.0.0 <10.0.0",
    exactVersion: "9.7.0",
    errorMessage:
      "src/main.go:11:3: unknown field IdleTimeout in struct literal of type redis.Options; renamed to ConnMaxIdleTime in go-redis v9",
    staleDocsContext: [
      "// go-redis v8 Connection Pool Timeout Options:",
      "&redis.Options{ Addr: addr, IdleTimeout: 5 * time.Minute }",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "redis.Options", from: "IdleTimeout", to: "ConnMaxIdleTime" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `NewCacheOptions` in `src/main.go` for `go-redis` v9 where `IdleTimeout` is an unknown field on `redis.Options`.",
    starterFiles: {
      "go.mod": [
        "module example.com/redis-pool",
        "",
        "go 1.23.0",
        "",
        "require github.com/redis/go-redis/v9 v9.7.0",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        "import (",
        '\t"time"',
        '\t"github.com/redis/go-redis/v9"',
        ")",
        "",
        "func NewCacheOptions(addr string) *redis.Options {",
        "\treturn &redis.Options{",
        "\t\tAddr:        addr,",
        "\t\tIdleTimeout: 5 * time.Minute,",
        "\t}",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (/\\bIdleTimeout\\s*:/.test(text)) {
        fail("src/main.go:11:3: unknown field IdleTimeout in struct literal of type redis.Options; renamed to ConnMaxIdleTime in go-redis v9", 2);
      }
      if (!/\\bConnMaxIdleTime\\s*:\\s*5\\s*\\*\\s*time\\.Minute/.test(text)) {
        fail("src/main.go: expected ConnMaxIdleTime: 5 * time.Minute in redis.Options", 2);
      }
      `,
    ),
  },

  // 144. remove_param — Go jackc/pgx v5 removed PreferSimpleProtocol field on pgx.ConnConfig
  {
    id: "144-pgx-v5-remove-prefer-simple-protocol-param",
    company: "Jack Christensen",
    sdk: "github.com/jackc/pgx",
    title: "Remove removed PreferSimpleProtocol field from pgx v5 pgx.ConnConfig struct literal",
    room: "pkg:go/github.com/jackc/pgx",
    docUrl: "https://pkg.go.dev/github.com/jackc/pgx/v5#ConnConfig",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.7.2",
    errorMessage:
      "src/main.go:8:3: unknown field PreferSimpleProtocol in struct literal of type pgx.ConnConfig in pgx v5",
    staleDocsContext: [
      "// pgx v4 PgBouncer Simple Protocol ConnConfig:",
      "pgx.ConnConfig{ Host: host, PreferSimpleProtocol: true }",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "pgx.ConnConfig", param: "PreferSimpleProtocol" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `BuildConnConfig` in `src/main.go` for `pgx` v5 where a removed legacy field on `pgx.ConnConfig` fails compilation.",
    starterFiles: {
      "go.mod": [
        "module example.com/pgx-conn",
        "",
        "go 1.23.0",
        "",
        "require github.com/jackc/pgx/v5 v5.7.2",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        'import "github.com/jackc/pgx/v5"',
        "",
        "func BuildConnConfig(host string) pgx.ConnConfig {",
        "\treturn pgx.ConnConfig{",
        "\t\tHost:                 host,",
        "\t\tPreferSimpleProtocol: true,",
        "\t\tDefaultQueryExecMode: pgx.QueryExecModeSimpleProtocol,",
        "\t}",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (/\\bPreferSimpleProtocol\\s*:/.test(text)) {
        fail("src/main.go:8:3: unknown field PreferSimpleProtocol in struct literal of type pgx.ConnConfig in pgx v5", 2);
      }
      if (!/DefaultQueryExecMode\\s*:\\s*pgx\\.QueryExecModeSimpleProtocol/.test(text)) {
        fail("src/main.go: pgx.ConnConfig DefaultQueryExecMode missing", 2);
      }
      `,
    ),
  },

  // 145. replace_chain — Go google.golang.org/grpc removed grpc.Code(err) -> status.Code(err)
  {
    id: "145-grpc-go-status-code-replace-chain",
    company: "gRPC",
    sdk: "google.golang.org/grpc",
    title: "Replace removed grpc.Code(err) helper with status.Code(err) in grpc-go v1.68",
    room: "pkg:go/google.golang.org/grpc",
    docUrl: "https://pkg.go.dev/google.golang.org/grpc/status#Code",
    versionRange: ">=1.60.0 <2.0.0",
    exactVersion: "1.68.0",
    errorMessage:
      "src/main.go:11:9: undefined: grpc.Code; grpc.Code was removed in google.golang.org/grpc v1.66+ in favor of status.Code",
    staleDocsContext: [
      "// Legacy grpc-go Error Code Inspection:",
      "if grpc.Code(err) == codes.NotFound { return true }",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "grpc.Code", to_symbol: "status.Code" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `IsNotFound` in `src/main.go` for `google.golang.org/grpc` v1.68 where calling `grpc.Code(err)` fails to compile.",
    starterFiles: {
      "go.mod": [
        "module example.com/grpc-errors",
        "",
        "go 1.23.0",
        "",
        "require google.golang.org/grpc v1.68.0",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        "import (",
        '\t"google.golang.org/grpc"',
        '\t"google.golang.org/grpc/codes"',
        '\t"google.golang.org/grpc/status"',
        ")",
        "",
        "func IsNotFound(err error) bool {",
        "\t_ = status.New",
        "\treturn grpc.Code(err) == codes.NotFound",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (/\\bgrpc\\.Code\\b/.test(text)) {
        fail("src/main.go:11:9: undefined: grpc.Code; grpc.Code was removed in google.golang.org/grpc v1.66+ in favor of status.Code", 2);
      }
      if (!/\\bstatus\\.Code\\(err\\)\\s*==\\s*codes\\.NotFound/.test(text)) {
        fail("src/main.go: expected status.Code(err) == codes.NotFound", 2);
      }
      `,
    ),
  },

  // 146. replace_chain — Go go-chi/chi/v5 middleware.GetRequestID -> middleware.GetReqID
  {
    id: "146-go-chi-v5-get-req-id-replace-chain",
    company: "go-chi",
    sdk: "github.com/go-chi/chi",
    title: "Replace nonexistent middleware.GetRequestID call with middleware.GetReqID in chi v5",
    room: "pkg:go/github.com/go-chi/chi",
    docUrl: "https://pkg.go.dev/github.com/go-chi/chi/v5/middleware#GetReqID",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.2.0",
    errorMessage:
      "src/main.go:9:9: undefined: middleware.GetRequestID; chi/v5/middleware exports middleware.GetReqID",
    staleDocsContext: [
      "// Mismatched chi RequestID context extractor snippet:",
      "reqID := middleware.GetRequestID(r.Context())",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "middleware.GetRequestID", to_symbol: "middleware.GetReqID" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `CurrentTraceID` in `src/main.go` for `chi` v5 where `middleware.GetRequestID(ctx)` is undefined.",
    starterFiles: {
      "go.mod": [
        "module example.com/chi-trace",
        "",
        "go 1.23.0",
        "",
        "require github.com/go-chi/chi/v5 v5.2.0",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        "import (",
        '\t"context"',
        '\t"github.com/go-chi/chi/v5/middleware"',
        ")",
        "",
        "func CurrentTraceID(ctx context.Context) string {",
        "\treturn middleware.GetRequestID(ctx)",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (/\\bmiddleware\\.GetRequestID\\b/.test(text)) {
        fail("src/main.go:9:9: undefined: middleware.GetRequestID; chi/v5/middleware exports middleware.GetReqID", 2);
      }
      if (!/\\bmiddleware\\.GetReqID\\(ctx\\)/.test(text)) {
        fail("src/main.go: expected middleware.GetReqID(ctx)", 2);
      }
      `,
    ),
  },

  // 147. move_response_field — Go labstack/echo/v4 RequestLoggerValues v.Response.Status -> v.Status
  {
    id: "147-echo-status-field",
    company: "LabStack",
    sdk: "github.com/labstack/echo",
    title: "Read top-level v.Status on Echo v4 middleware.RequestLoggerValues instead of v.Response.Status",
    room: "pkg:go/github.com/labstack/echo",
    docUrl: "https://pkg.go.dev/github.com/labstack/echo/v4/middleware#RequestLoggerValues",
    versionRange: ">=4.10.0 <5.0.0",
    exactVersion: "4.13.3",
    errorMessage:
      "src/main.go:6:10: v.Response undefined (type middleware.RequestLoggerValues has no field or method Response; read v.Status)",
    staleDocsContext: [
      "// Outdated Echo logger callback reading nested Response.Status:",
      "status := v.Response.Status",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "middleware.RequestLoggerConfig",
      from_path: "Response.Status",
      to_path: "Status",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `ExtractLoggedStatus` in `src/main.go` for Echo v4 where reading `v.Response` on `RequestLoggerValues` fails to compile.",
    starterFiles: {
      "go.mod": [
        "module example.com/echo-logger",
        "",
        "go 1.23.0",
        "",
        "require github.com/labstack/echo/v4 v4.13.3",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        'import "github.com/labstack/echo/v4/middleware"',
        "",
        "func ExtractLoggedStatus(v middleware.RequestLoggerValues) int {",
        "\treturn v.Response.Status",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (/\\bv\\.Response\\.Status\\b/.test(text)) {
        fail("src/main.go:6:10: v.Response undefined (type middleware.RequestLoggerValues has no field or method Response; read v.Status)", 2);
      }
      if (!/\\breturn\\s+v\\.Status\\b/.test(text)) {
        fail("src/main.go: expected return v.Status", 2);
      }
      `,
    ),
  },

  // 148. change_default — Go spf13/cobra v1.8 cobra.Command{ SilenceUsage: true }
  {
    id: "148-cobra-usage-default",
    company: "spf13",
    sdk: "github.com/spf13/cobra",
    title: "Set SilenceUsage: true on cobra.Command so RunE domain errors do not dump usage text",
    room: "pkg:go/github.com/spf13/cobra",
    docUrl: "https://pkg.go.dev/github.com/spf13/cobra#Command",
    versionRange: ">=1.8.0 <2.0.0",
    exactVersion: "1.8.1",
    errorMessage:
      "CobraRunError: cobra.Command defaults SilenceUsage to false and corrupts structured stderr JSON on RunE failures; set SilenceUsage: true",
    staleDocsContext: [
      "// Default cobra.Command initializer (prints full help banner on RunE error):",
      '&cobra.Command{ Use: "sync", SilenceUsage: false }',
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "cobra.Command", option: "SilenceUsage", value: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `NewSyncCommand` in `src/main.go` for `cobra` v1.8 so `cobra.Command` stops dumping usage text on `RunE` failures.",
    starterFiles: {
      "go.mod": [
        "module example.com/cobra-sync",
        "",
        "go 1.23.0",
        "",
        "require github.com/spf13/cobra v1.8.1",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        'import "github.com/spf13/cobra"',
        "",
        "func NewSyncCommand() *cobra.Command {",
        "\treturn &cobra.Command{",
        '\t\tUse:          "sync",',
        "\t\tSilenceUsage: false,",
        "\t}",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "src/main.go",
      `
      if (!/\\bSilenceUsage\\s*:\\s*true\\b/.test(text)) {
        fail("CobraRunError: cobra.Command defaults SilenceUsage to false and corrupts structured stderr JSON on RunE failures; set SilenceUsage: true", 2);
      }
      `,
    ),
  },

  // 149. min_version — Go gorm.io/gorm >= v1.25.12 required for gorm.Config{ TranslateError: true }
  {
    id: "149-gorm-v125-translate-error-min-version",
    company: "GORM",
    sdk: "gorm.io/gorm",
    title: "Upgrade gorm.io/gorm dependency to >=v1.25.12 in go.mod for gorm.Config.TranslateError",
    room: "pkg:go/gorm.io/gorm",
    docUrl: "https://pkg.go.dev/gorm.io/gorm#Config",
    versionRange: ">=1.25.0 <2.0.0",
    exactVersion: "1.25.12",
    errorMessage:
      "src/main.go:7:3: unknown field TranslateError in struct literal of type gorm.Config (requires gorm.io/gorm >= v1.25.12 in go.mod)",
    staleDocsContext: [
      "// Older GORM v1.23 go.mod pin predating TranslateError:",
      "require gorm.io/gorm v1.23.8",
    ].join("\n"),
    kind: "min_version",
    fix: { target: "dependency", name: "gorm.io/gorm", version: "1.25.12" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Bump `gorm.io/gorm` in `go.mod` to the current release floor so `gorm.Config{ TranslateError: true }` in `src/main.go` compiles.",
    starterFiles: {
      "go.mod": [
        "module example.com/gorm-ledger",
        "",
        "go 1.23.0",
        "",
        "require gorm.io/gorm v1.23.8",
      ].join("\n"),
      "src/main.go": [
        "package main",
        "",
        'import "gorm.io/gorm"',
        "",
        "func NewOrmConfig() *gorm.Config {",
        "\treturn &gorm.Config{",
        "\t\tTranslateError: true,",
        "\t}",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "go.mod",
      `
      const m = /gorm\\.io\\/gorm\\s+v([0-9.]+)/.exec(text);
      if (!m || !gteSemver(m[1], "1.25.12")) {
        fail("src/main.go:7:3: unknown field TranslateError in struct literal of type gorm.Config (requires gorm.io/gorm >= v1.25.12 in go.mod)", 2);
      }
      `,
    ),
  },

  // 150. config_key — Go spf13/viper v1.19 UnmarshalExact config.json telemetry.jaeger_endpoint -> telemetry.otlp.endpoint
  {
    id: "150-viper-otlp-config",
    company: "spf13",
    sdk: "github.com/spf13/viper",
    title: "Move telemetry.jaeger_endpoint to telemetry.otlp.endpoint in config.json for Viper v1.19 UnmarshalExact",
    room: "pkg:go/github.com/spf13/viper",
    docUrl: "https://pkg.go.dev/github.com/spf13/viper#UnmarshalExact",
    versionRange: ">=1.18.0 <2.0.0",
    exactVersion: "1.19.0",
    errorMessage:
      "ViperDecodeError: UnmarshalExact failed in github.com/spf13/viper v1.19: 'telemetry' has invalid key 'jaeger_endpoint'; move to 'telemetry.otlp.endpoint' in config.json",
    staleDocsContext: [
      "// Legacy Jaeger Collector Viper config.json:",
      '{ "telemetry": { "jaeger_endpoint": "http://127.0.0.1:4318" } }',
    ].join("\n"),
    kind: "config_key",
    fix: {
      file: "config.json",
      from: "telemetry.jaeger_endpoint",
      to: "telemetry.otlp.endpoint",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `config.json` for `viper` v1.19 where `telemetry.jaeger_endpoint` fails `UnmarshalExact` in `src/main.go`.",
    starterFiles: {
      "go.mod": [
        "module example.com/viper-cfg",
        "",
        "go 1.23.0",
        "",
        "require github.com/spf13/viper v1.19.0",
      ].join("\n"),
      "config.json": JSON.stringify(
        {
          service: "billing-api",
          telemetry: {
            jaeger_endpoint: "http://127.0.0.1:4318",
          },
        },
        null,
        2,
      ),
      "src/main.go": [
        "package main",
        "",
        'import "github.com/spf13/viper"',
        "",
        "type AppConfig struct {",
        '\tService   string `mapstructure:"service"`',
        "\tTelemetry struct {",
        "\t\tOTLP struct {",
        '\t\t\tEndpoint string `mapstructure:"endpoint"`',
        '\t\t} `mapstructure:"otlp"`',
        '\t} `mapstructure:"telemetry"`',
        "}",
        "",
        "func LoadConfig(v *viper.Viper) (AppConfig, error) {",
        "\tvar cfg AppConfig",
        "\terr := v.UnmarshalExact(&cfg)",
        "\treturn cfg, err",
        "}",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "config.json",
      `
      const cfg = JSON.parse(text);
      const hasOld = Boolean(cfg?.telemetry && "jaeger_endpoint" in cfg.telemetry);
      const newEndpoint = cfg?.telemetry?.otlp?.endpoint;
      if (hasOld || newEndpoint !== "http://127.0.0.1:4318") {
        fail("ViperDecodeError: UnmarshalExact failed in github.com/spf13/viper v1.19: 'telemetry' has invalid key 'jaeger_endpoint'; move to 'telemetry.otlp.endpoint' in config.json", 2);
      }
      `,
    ),
  },
];
