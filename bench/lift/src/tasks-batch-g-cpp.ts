import { evidenceFromExitCodes } from "@cm/client-core";
import type { LiftTask } from "./types";
import { makeChildFileVerifier, makeCppVerifier } from "./verifiers";

const CPP23_CORO_HEADER = `
#pragma once
#include <coroutine>
#include <exception>
#include <optional>
#include <utility>

namespace cm_coro {
template <typename T>
struct Awaitable {
  T value;
  bool* flag = nullptr;
  bool await_ready() const noexcept { return true; }
  void await_suspend(std::coroutine_handle<>) const noexcept {}
  T await_resume() const noexcept {
    if (flag) *flag = true;
    return value;
  }
};

template <typename T>
struct Task {
  struct promise_type {
    std::optional<T> value;
    Task get_return_object() noexcept {
      return Task{std::coroutine_handle<promise_type>::from_promise(*this)};
    }
    std::suspend_never initial_suspend() noexcept { return {}; }
    std::suspend_always final_suspend() noexcept { return {}; }
    void return_value(T v) noexcept { value = std::move(v); }
    void unhandled_exception() noexcept { std::terminate(); }
  };
  std::coroutine_handle<promise_type> handle;
  explicit Task(std::coroutine_handle<promise_type> h) : handle(h) {}
  Task(Task&& o) noexcept : handle(std::exchange(o.handle, {})) {}
  ~Task() { if (handle) handle.destroy(); }
  T result() const { return handle.promise().value.value(); }
};
} // namespace cm_coro
`;

const CASE_INSENSITIVE_HEADER_UTIL = `
#pragma once
#include <algorithm>
#include <cctype>
#include <map>
#include <string>

namespace cm_hdr {
inline std::string lower(std::string s) {
  std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  return s;
}
inline std::string find_header(const std::map<std::string, std::string>& hdrs, const std::string& key) {
  const std::string target = lower(key);
  for (const auto& [k, v] : hdrs) {
    if (lower(k) == target) return v;
  }
  return "";
}
} // namespace cm_hdr
`;

export const BATCH_G_CPP_TASKS: readonly LiftTask[] = [
  // =========================================================================
  // Batch G (201..250) — 50 Strict-Blind Modern C++23 & Native Build Tasks
  // Covers all 12 closed FixKinds with real clang++ -std=c++23 compilation &
  // execution verification (mock headers isolated outside workDir).
  // =========================================================================

  // -------------------------------------------------------------------------
  // remove_param (4 tasks: 201..204)
  // -------------------------------------------------------------------------

  // 201. remove_param — OpenSSL 3.4 removed TLS compression option
  {
    id: "201-openssl-v3-ssl-ctx-comp",
    company: "OpenSSL",
    sdk: "openssl",
    title: "Remove removed use_legacy_compression field from openssl::SSL_CTX_Options",
    room: "pkg:vcpkg/openssl",
    docUrl: "https://docs.openssl.org/3.4/man7/migration_guide/",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.4.0",
    errorMessage: "src/main.cpp:6:5: error: field designator 'use_legacy_compression' does not refer to any field in type 'openssl::SSL_CTX_Options'",
    staleDocsContext: [
      "// OpenSSL 1.1.1 TLS Context Init Guide:",
      'openssl::SSL_CTX_Options opts{ .min_protocol = "TLS1.3", .use_legacy_compression = true, .verify_peer = true };',
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "openssl::SSL_CTX_Options", param: "use_legacy_compression" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for OpenSSL 3.4 where `openssl::SSL_CTX_Options` fails to compile due to a removed TLS context option.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task201 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# openssl 3.4.0\n",
      "src/main.cpp": [
        "#include <openssl/ssl_ctx.hpp>",
        "",
        "int run_task() {",
        "  openssl::SSL_CTX_Options opts{",
        '    .min_protocol = "TLS1.3",',
        "    .use_legacy_compression = true,",
        "    .verify_peer = true,",
        "  };",
        "  return openssl::configure_context(opts);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "openssl/ssl_ctx.hpp": `
#pragma once
#include <iostream>
#include <string_view>
namespace openssl {
inline bool __cm_called = false;
struct SSL_CTX_Options {
  std::string_view min_protocol = "TLS1.3";
  bool verify_peer = true;
};
inline int configure_context(const SSL_CTX_Options& opts) {
  __cm_called = true;
  if (opts.min_protocol != "TLS1.3" || !opts.verify_peer) {
    std::cerr << "OpenSSLConfigError: invalid TLS context options\\n";
    return 2;
  }
  return 0;
}
} // namespace openssl
`,
      },
      `
#include <openssl/ssl_ctx.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !openssl::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 202. remove_param — Protobuf v28 removed allow_deprecated_syntax from ParseOptions
  {
    id: "202-protobuf-v28-parse-opt",
    company: "Google",
    sdk: "protobuf",
    title: "Remove removed allow_deprecated_syntax field from protobuf::ParseOptions",
    room: "pkg:vcpkg/protobuf",
    docUrl: "https://protobuf.dev/news/2024-09-18/",
    versionRange: ">=28.0.0 <29.0.0",
    exactVersion: "28.2.0",
    errorMessage: "src/main.cpp:6:5: error: field designator 'allow_deprecated_syntax' does not refer to any field in type 'protobuf::ParseOptions'",
    staleDocsContext: [
      "// Protobuf C++ v21 ParseOptions Migration Note:",
      "protobuf::ParseOptions opts{ .recursion_limit = 100, .allow_deprecated_syntax = true, .discard_unknown = false };",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "protobuf::ParseOptions", param: "allow_deprecated_syntax" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for Protobuf C++ v28.2 where `protobuf::ParseOptions` fails compilation on a removed parser field.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task202 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# protobuf 28.2.0\n",
      "src/main.cpp": [
        "#include <google/protobuf/parse_options.hpp>",
        "",
        "int run_task() {",
        "  protobuf::ParseOptions opts{",
        "    .recursion_limit = 100,",
        "    .allow_deprecated_syntax = true,",
        "    .discard_unknown = false,",
        "  };",
        "  return protobuf::parse_frame(opts);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "google/protobuf/parse_options.hpp": `
#pragma once
#include <iostream>
namespace protobuf {
inline bool __cm_called = false;
struct ParseOptions {
  int recursion_limit = 100;
  bool discard_unknown = false;
};
inline int parse_frame(const ParseOptions& opts) {
  __cm_called = true;
  if (opts.recursion_limit != 100) {
    std::cerr << "ProtobufParseError: unexpected recursion_limit\\n";
    return 2;
  }
  return 0;
}
} // namespace protobuf
`,
      },
      `
#include <google/protobuf/parse_options.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !protobuf::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 203. remove_param — gRPC C++ 1.68 removed enable_deprecated_http1 on ChannelConfig
  {
    id: "203-grpc-cpp-channel-http1",
    company: "gRPC",
    sdk: "grpc",
    title: "Remove removed enable_deprecated_http1 option from grpc::ChannelConfig",
    room: "pkg:vcpkg/grpc",
    docUrl: "https://grpc.io/docs/languages/cpp/basics/",
    versionRange: ">=1.65.0 <2.0.0",
    exactVersion: "1.68.0",
    errorMessage: "src/main.cpp:6:5: error: field designator 'enable_deprecated_http1' does not refer to any field in type 'grpc::ChannelConfig'",
    staleDocsContext: [
      "// gRPC C++ 1.54 Channel Setup Snippet:",
      'grpc::ChannelConfig cfg{ .target = "dns:///ledger.internal:443", .enable_deprecated_http1 = true, .max_receive_mb = 16 };',
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "grpc::ChannelConfig", param: "enable_deprecated_http1" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.cpp` to gRPC C++ 1.68 where `grpc::ChannelConfig` rejects a removed legacy transport option at compile time.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task203 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# grpc 1.68.0\n",
      "src/main.cpp": [
        "#include <grpcpp/channel_config.hpp>",
        "",
        "int run_task() {",
        "  grpc::ChannelConfig cfg{",
        '    .target = "dns:///ledger.internal:443",',
        "    .enable_deprecated_http1 = true,",
        "    .max_receive_mb = 16,",
        "  };",
        "  return grpc::open_channel(cfg);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "grpcpp/channel_config.hpp": `
#pragma once
#include <iostream>
#include <string_view>
namespace grpc {
inline bool __cm_called = false;
struct ChannelConfig {
  std::string_view target;
  int max_receive_mb = 4;
};
inline int open_channel(const ChannelConfig& cfg) {
  __cm_called = true;
  if (cfg.target.empty() || cfg.max_receive_mb != 16) {
    std::cerr << "GrpcChannelError: invalid channel config\\n";
    return 2;
  }
  return 0;
}
} // namespace grpc
`,
      },
      `
#include <grpcpp/channel_config.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !grpc::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 204. remove_param — spdlog 2.0 removed queue_overflow_sleep from LoggerOptions
  {
    id: "204-spdlog-v2-overflow-opt",
    company: "spdlog",
    sdk: "spdlog",
    title: "Remove removed queue_overflow_sleep option from spdlog::LoggerOptions",
    room: "pkg:vcpkg/spdlog",
    docUrl: "https://fmt.dev/latest/api/",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.0.0",
    errorMessage: "src/main.cpp:6:5: error: field designator 'queue_overflow_sleep' does not refer to any field in type 'spdlog::LoggerOptions'",
    staleDocsContext: [
      "// spdlog 1.x Ring Buffer Options:",
      'spdlog::LoggerOptions opts{ .name = "audit", .queue_overflow_sleep = true, .queue_size = 8192 };',
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "spdlog::LoggerOptions", param: "queue_overflow_sleep" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for spdlog 2.0 where `spdlog::LoggerOptions` fails compilation due to a removed queue option.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task204 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# spdlog 2.0.0\n",
      "src/main.cpp": [
        "#include <spdlog/logger_options.hpp>",
        "",
        "int run_task() {",
        "  spdlog::LoggerOptions opts{",
        '    .name = "audit",',
        "    .queue_overflow_sleep = true,",
        "    .queue_size = 8192,",
        "  };",
        "  return spdlog::create_logger(opts);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "spdlog/logger_options.hpp": `
#pragma once
#include <iostream>
#include <string_view>
namespace spdlog {
inline bool __cm_called = false;
struct LoggerOptions {
  std::string_view name;
  int queue_size = 1024;
};
inline int create_logger(const LoggerOptions& opts) {
  __cm_called = true;
  if (opts.name != "audit" || opts.queue_size != 8192) {
    std::cerr << "SpdlogConfigError: unexpected logger config\\n";
    return 2;
  }
  return 0;
}
} // namespace spdlog
`,
      },
      `
#include <spdlog/logger_options.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !spdlog::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // -------------------------------------------------------------------------
  // rename_param (5 tasks: 205..209)
  // -------------------------------------------------------------------------

  // 205. rename_param — libcurl 8.x renamed protocols to protocols_str
  {
    id: "205-libcurl-v8-protocols-str",
    company: "curl",
    sdk: "curl",
    title: "Rename protocols to protocols_str in libcurl::TransferOptions",
    room: "pkg:vcpkg/curl",
    docUrl: "https://curl.se/libcurl/c/CURLOPT_PROTOCOLS_STR.html",
    versionRange: ">=8.0.0 <9.0.0",
    exactVersion: "8.11.0",
    errorMessage: "src/main.cpp:6:5: error: field designator 'protocols' does not refer to any field in type 'libcurl::TransferOptions'",
    staleDocsContext: [
      "// libcurl 7.x Transfer Options Wrapper:",
      'libcurl::TransferOptions opts{ .url = "https://api.example.com/v2/ping", .protocols = "https", .timeout_ms = 5000 };',
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "libcurl::TransferOptions", from: "protocols", to: "protocols_str" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for libcurl 8.11 where `libcurl::TransferOptions` rejects the legacy `.protocols` member.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task205 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# curl 8.11.0\n",
      "src/main.cpp": [
        "#include <curl/transfer_options.hpp>",
        "",
        "int run_task() {",
        "  libcurl::TransferOptions opts{",
        '    .url = "https://api.example.com/v2/ping",',
        '    .protocols = "https",',
        "    .timeout_ms = 5000,",
        "  };",
        "  return libcurl::perform(opts);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "curl/transfer_options.hpp": `
#pragma once
#include <iostream>
#include <string_view>
namespace libcurl {
inline bool __cm_called = false;
struct TransferOptions {
  std::string_view url;
  std::string_view protocols_str;
  int timeout_ms = 1000;
};
inline int perform(const TransferOptions& opts) {
  __cm_called = true;
  if (opts.protocols_str != "https" || opts.timeout_ms != 5000) {
    std::cerr << "LibcurlError: invalid transfer options\\n";
    return 2;
  }
  return 0;
}
} // namespace libcurl
`,
      },
      `
#include <curl/transfer_options.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !libcurl::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 206. rename_param — RocksDB 9 renamed max_background_compactions to max_background_jobs
  {
    id: "206-rocksdb-v9-bg-jobs",
    company: "Meta",
    sdk: "rocksdb",
    title: "Rename max_background_compactions to max_background_jobs in rocksdb::DBOptions",
    room: "pkg:vcpkg/rocksdb",
    docUrl: "https://en.cppreference.com/w/cpp",
    versionRange: ">=9.0.0 <10.0.0",
    exactVersion: "9.7.3",
    errorMessage: "src/main.cpp:6:5: error: field designator 'max_background_compactions' does not refer to any field in type 'rocksdb::DBOptions'",
    staleDocsContext: [
      "// RocksDB 6.x Tuning Guide:",
      "rocksdb::DBOptions opts{ .create_if_missing = true, .max_background_compactions = 4 };",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "rocksdb::DBOptions", from: "max_background_compactions", to: "max_background_jobs" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for RocksDB 9.7 where `rocksdb::DBOptions` no longer defines `.max_background_compactions`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task206 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# rocksdb 9.7.3\n",
      "src/main.cpp": [
        "#include <rocksdb/db_options.hpp>",
        "",
        "int run_task() {",
        "  rocksdb::DBOptions opts{",
        "    .create_if_missing = true,",
        "    .max_background_compactions = 4,",
        "  };",
        "  return rocksdb::open_db(opts);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "rocksdb/db_options.hpp": `
#pragma once
#include <iostream>
namespace rocksdb {
inline bool __cm_called = false;
struct DBOptions {
  bool create_if_missing = false;
  int max_background_jobs = 0;
};
inline int open_db(const DBOptions& opts) {
  __cm_called = true;
  if (!opts.create_if_missing || opts.max_background_jobs != 4) {
    std::cerr << "RocksDBError: invalid DBOptions\\n";
    return 2;
  }
  return 0;
}
} // namespace rocksdb
`,
      },
      `
#include <rocksdb/db_options.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !rocksdb::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 207. rename_param — Apache Arrow 18 renamed use_buffered_stream to pre_buffer
  {
    id: "207-arrow-v18-parquet-prebuf",
    company: "Apache",
    sdk: "arrow",
    title: "Rename use_buffered_stream to pre_buffer in arrow::ParquetReadOptions",
    room: "pkg:vcpkg/arrow",
    docUrl: "https://en.cppreference.com/w/cpp",
    versionRange: ">=18.0.0 <19.0.0",
    exactVersion: "18.1.0",
    errorMessage: "src/main.cpp:6:5: error: field designator 'use_buffered_stream' does not refer to any field in type 'arrow::ParquetReadOptions'",
    staleDocsContext: [
      "// Apache Arrow C++ 14 Parquet Reader Snippet:",
      "arrow::ParquetReadOptions opts{ .batch_size = 4096, .use_buffered_stream = true };",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "arrow::ParquetReadOptions", from: "use_buffered_stream", to: "pre_buffer" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.cpp` to Apache Arrow C++ 18.1 where `arrow::ParquetReadOptions` rejects `.use_buffered_stream`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task207 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# arrow 18.1.0\n",
      "src/main.cpp": [
        "#include <arrow/parquet_reader.hpp>",
        "",
        "int run_task() {",
        "  arrow::ParquetReadOptions opts{",
        "    .batch_size = 4096,",
        "    .use_buffered_stream = true,",
        "  };",
        "  return arrow::read_table(opts);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "arrow/parquet_reader.hpp": `
#pragma once
#include <iostream>
namespace arrow {
inline bool __cm_called = false;
struct ParquetReadOptions {
  int batch_size = 1024;
  bool pre_buffer = false;
};
inline int read_table(const ParquetReadOptions& opts) {
  __cm_called = true;
  if (opts.batch_size != 4096 || !opts.pre_buffer) {
    std::cerr << "ArrowParquetError: invalid read options\\n";
    return 2;
  }
  return 0;
}
} // namespace arrow
`,
      },
      `
#include <arrow/parquet_reader.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !arrow::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 208. rename_param — Abseil 2025 renamed min_log_level to min_severity in absl::LogSinkConfig
  {
    id: "208-abseil-2025-min-severity",
    company: "Google",
    sdk: "abseil",
    title: "Rename min_log_level to min_severity in absl::LogSinkConfig",
    room: "pkg:vcpkg/abseil",
    docUrl: "https://abseil.io/docs/cpp/guides/logging",
    versionRange: ">=2025.0.0 <2026.0.0",
    exactVersion: "2025.8.0",
    errorMessage: "src/main.cpp:6:5: error: field designator 'min_log_level' does not refer to any field in type 'absl::LogSinkConfig'",
    staleDocsContext: [
      "// Abseil 2023 Logging Initialization:",
      'absl::LogSinkConfig cfg{ .prefix = true, .min_log_level = 2 };',
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "absl::LogSinkConfig", from: "min_log_level", to: "min_severity" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for Abseil 2025 where `absl::LogSinkConfig` no longer accepts `.min_log_level`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task208 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# abseil 2025.8.0\n",
      "src/main.cpp": [
        "#include <absl/log/sink_config.hpp>",
        "",
        "int run_task() {",
        "  absl::LogSinkConfig cfg{",
        "    .prefix = true,",
        "    .min_log_level = 2,",
        "  };",
        "  return absl::init_log_sink(cfg);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "absl/log/sink_config.hpp": `
#pragma once
#include <iostream>
namespace absl {
inline bool __cm_called = false;
struct LogSinkConfig {
  bool prefix = true;
  int min_severity = 0;
};
inline int init_log_sink(const LogSinkConfig& cfg) {
  __cm_called = true;
  if (!cfg.prefix || cfg.min_severity != 2) {
    std::cerr << "AbseilLogError: invalid LogSinkConfig\\n";
    return 2;
  }
  return 0;
}
} // namespace absl
`,
      },
      `
#include <absl/log/sink_config.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !absl::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 209. rename_param — Glaze v4 renamed prettify to pretty_print in glz::WriteOpts
  {
    id: "209-glaze-v4-pretty-print",
    company: "Glaze",
    sdk: "glaze",
    title: "Rename prettify to pretty_print in glz::WriteOpts",
    room: "pkg:vcpkg/glaze",
    docUrl: "https://en.cppreference.com/w/cpp",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.2.0",
    errorMessage: "src/main.cpp:6:5: error: field designator 'prettify' does not refer to any field in type 'glz::WriteOpts'",
    staleDocsContext: [
      "// Glaze v3 JSON Serializer Options:",
      "glz::WriteOpts opts{ .indentation_width = 2, .prettify = true };",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "glz::WriteOpts", from: "prettify", to: "pretty_print" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for Glaze v4.2 where `glz::WriteOpts` fails to compile on `.prettify`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task209 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# glaze 4.2.0\n",
      "src/main.cpp": [
        "#include <glaze/json/write_opts.hpp>",
        "",
        "int run_task() {",
        "  glz::WriteOpts opts{",
        "    .indentation_width = 2,",
        "    .prettify = true,",
        "  };",
        "  return glz::write_document(opts);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "glaze/json/write_opts.hpp": `
#pragma once
#include <iostream>
namespace glz {
inline bool __cm_called = false;
struct WriteOpts {
  int indentation_width = 2;
  bool pretty_print = false;
};
inline int write_document(const WriteOpts& opts) {
  __cm_called = true;
  if (opts.indentation_width != 2 || !opts.pretty_print) {
    std::cerr << "GlazeError: invalid WriteOpts\\n";
    return 2;
  }
  return 0;
}
} // namespace glz
`,
      },
      `
#include <glaze/json/write_opts.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !glz::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // -------------------------------------------------------------------------
  // add_header (4 tasks: 210..213)
  // -------------------------------------------------------------------------

  // 210. add_header — cpp-httplib v2 billing events endpoint requires x-api-version
  {
    id: "210-httplib-api-version-hdr",
    company: "cpp-httplib",
    sdk: "cpp-httplib",
    title: "Add required x-api-version header on POST /v2/billing/events",
    room: "pkg:vcpkg/cpp-httplib",
    docUrl: "https://en.cppreference.com/w/cpp",
    versionRange: ">=0.18.0 <1.0.0",
    exactVersion: "0.18.3",
    errorMessage: "400 missing_version_header: POST /v2/billing/events requires x-api-version header",
    staleDocsContext: [
      "// cpp-httplib Billing POST Example (v1 unversioned):",
      'httplib::Headers headers = { {"content-type", "application/json"} };',
      'client.Post("/v2/billing/events", headers, payload);',
    ].join("\n"),
    kind: "add_header",
    fix: { symbol: "POST /v2/billing/events", header: "x-api-version", value_kind: "api_version" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for `cpp-httplib` 0.18 so `POST /v2/billing/events` satisfies the v2 HTTP request contract.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task210 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# cpp-httplib 0.18.3\n",
      "src/main.cpp": [
        "#include <httplib.h>",
        "",
        "int run_task() {",
        '  httplib::Client cli("https://billing.internal");',
        "  httplib::Headers headers = {",
        '    {"content-type", "application/json"},',
        "  };",
        '  return cli.Post("/v2/billing/events", headers, "{\\"units\\":10}");',
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "cm_hdr_util.hpp": CASE_INSENSITIVE_HEADER_UTIL,
        "httplib.h": `
#pragma once
#include <cm_hdr_util.hpp>
#include <iostream>
#include <map>
#include <string>
namespace httplib {
inline bool __cm_called = false;
using Headers = std::map<std::string, std::string>;
class Client {
 public:
  explicit Client(std::string) {}
  int Post(const std::string& path, const Headers& headers, const std::string& body) {
    __cm_called = true;
    const std::string ver = cm_hdr::find_header(headers, "x-api-version");
    if (path != "/v2/billing/events" || ver.empty() || body.empty()) {
      std::cerr << "400 missing_version_header: POST /v2/billing/events requires x-api-version header\\n";
      return 2;
    }
    return 0;
  }
};
} // namespace httplib
`,
      },
      `
#include <httplib.h>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !httplib::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 211. add_header — gRPC C++ ClientContext requires authorization bearer metadata
  {
    id: "211-grpc-cpp-metadata-auth",
    company: "gRPC",
    sdk: "grpc",
    title: "Add required authorization Bearer metadata on POST /payments.v2.Ledger/Commit",
    room: "pkg:vcpkg/grpc",
    docUrl: "https://grpc.io/docs/guides/auth/",
    versionRange: ">=1.65.0 <2.0.0",
    exactVersion: "1.68.0",
    errorMessage: "401 unauthenticated: POST /payments.v2.Ledger/Commit requires authorization bearer metadata",
    staleDocsContext: [
      "// gRPC C++ ClientContext RPC Metadata Example:",
      'grpc::ClientContext ctx;',
      'ctx.AddMetadata("x-tenant-region", "us-east");',
    ].join("\n"),
    kind: "add_header",
    fix: { symbol: "POST /payments.v2.Ledger/Commit", header: "authorization", value_kind: "bearer_token" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for gRPC C++ 1.68 so `POST /payments.v2.Ledger/Commit` passes v2 RPC authentication validation.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task211 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# grpc 1.68.0\n",
      "src/main.cpp": [
        "#include <grpcpp/client_context.hpp>",
        "",
        "int run_task() {",
        "  grpc::ClientContext ctx;",
        '  ctx.AddMetadata("x-tenant-region", "us-east");',
        '  return grpc::invoke_rpc(ctx, "/payments.v2.Ledger/Commit");',
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "cm_hdr_util.hpp": CASE_INSENSITIVE_HEADER_UTIL,
        "grpcpp/client_context.hpp": `
#pragma once
#include <cm_hdr_util.hpp>
#include <iostream>
#include <map>
#include <string>
namespace grpc {
inline bool __cm_called = false;
class ClientContext {
 public:
  std::map<std::string, std::string> meta;
  void AddMetadata(const std::string& k, const std::string& v) { meta[k] = v; }
};
inline int invoke_rpc(const ClientContext& ctx, const std::string& method) {
  __cm_called = true;
  const std::string auth = cm_hdr::find_header(ctx.meta, "authorization");
  if (method != "/payments.v2.Ledger/Commit" || auth.rfind("Bearer ", 0) != 0) {
    std::cerr << "401 unauthenticated: POST /payments.v2.Ledger/Commit requires authorization bearer metadata\\n";
    return 2;
  }
  return 0;
}
} // namespace grpc
`,
      },
      `
#include <grpcpp/client_context.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !grpc::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 212. add_header — libcurl POST /v2/transfers requires idempotency-key UUID header
  {
    id: "212-libcurl-idempotency-hdr",
    company: "curl",
    sdk: "curl",
    title: "Add required idempotency-key UUID header on POST /v2/transfers",
    room: "pkg:vcpkg/curl",
    docUrl: "https://curl.se/libcurl/c/CURLOPT_HTTPHEADER.html",
    versionRange: ">=8.0.0 <9.0.0",
    exactVersion: "8.11.0",
    errorMessage: "400 missing_idempotency_key: POST /v2/transfers requires idempotency-key header",
    staleDocsContext: [
      "// libcurl 8.x JSON Transfer Snippet (pre-idempotency enforcement):",
      'libcurl::HeaderMap headers = { {"content-type", "application/json"} };',
      'libcurl::post_json("/v2/transfers", headers, payload);',
    ].join("\n"),
    kind: "add_header",
    fix: { symbol: "POST /v2/transfers", header: "idempotency-key", value_kind: "uuid" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for libcurl 8.11 so `POST /v2/transfers` passes the strict v2 mutation request check.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task212 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# curl 8.11.0\n",
      "src/main.cpp": [
        "#include <curl/http_client.hpp>",
        "",
        "int run_task() {",
        "  libcurl::HeaderMap headers = {",
        '    {"content-type", "application/json"},',
        "  };",
        '  return libcurl::post_json("/v2/transfers", headers, "{\\"amount\\":500}");',
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "cm_hdr_util.hpp": CASE_INSENSITIVE_HEADER_UTIL,
        "curl/http_client.hpp": `
#pragma once
#include <cm_hdr_util.hpp>
#include <iostream>
#include <map>
#include <string>
namespace libcurl {
inline bool __cm_called = false;
using HeaderMap = std::map<std::string, std::string>;
inline int post_json(const std::string& path, const HeaderMap& headers, const std::string& body) {
  __cm_called = true;
  const std::string key = cm_hdr::find_header(headers, "idempotency-key");
  if (path != "/v2/transfers" || key.size() < 8 || body.empty()) {
    std::cerr << "400 missing_idempotency_key: POST /v2/transfers requires idempotency-key header\\n";
    return 2;
  }
  return 0;
}
} // namespace libcurl
`,
      },
      `
#include <curl/http_client.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !libcurl::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 213. add_header — Boost.Beast 1.87 webhook dispatch requires content-type application/json
  {
    id: "213-boost-beast-content-type",
    company: "Boost",
    sdk: "boost-beast",
    title: "Add required content-type application/json header on POST /v2/webhooks/dispatch",
    room: "pkg:vcpkg/boost-beast",
    docUrl: "https://www.boost.org/doc/libs/1_87_0/libs/beast/doc/html/index.html",
    versionRange: ">=1.85.0 <2.0.0",
    exactVersion: "1.87.0",
    errorMessage: "415 unsupported_media_type: POST /v2/webhooks/dispatch requires content-type application/json header",
    staleDocsContext: [
      "// Boost.Beast HTTP POST Request Snippet:",
      'beast::Headers headers = { {"x-webhook-source", "ledger"} };',
      'beast::send_post("/v2/webhooks/dispatch", headers, body);',
    ].join("\n"),
    kind: "add_header",
    fix: { symbol: "POST /v2/webhooks/dispatch", header: "content-type", value_kind: "content_type_json" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for Boost.Beast 1.87 so `POST /v2/webhooks/dispatch` does not fail with HTTP 415.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task213 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# boost-beast 1.87.0\n",
      "src/main.cpp": [
        "#include <boost/beast/http_dispatch.hpp>",
        "",
        "int run_task() {",
        "  beast::Headers headers = {",
        '    {"x-webhook-source", "ledger"},',
        "  };",
        '  return beast::send_post("/v2/webhooks/dispatch", headers, "{\\"event\\":\\"paid\\"}");',
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "cm_hdr_util.hpp": CASE_INSENSITIVE_HEADER_UTIL,
        "boost/beast/http_dispatch.hpp": `
#pragma once
#include <cm_hdr_util.hpp>
#include <iostream>
#include <map>
#include <string>
namespace beast {
inline bool __cm_called = false;
using Headers = std::map<std::string, std::string>;
inline int send_post(const std::string& path, const Headers& headers, const std::string& body) {
  __cm_called = true;
  const std::string ct = cm_hdr::lower(cm_hdr::find_header(headers, "content-type"));
  if (path != "/v2/webhooks/dispatch" || ct.find("application/json") == std::string::npos || body.empty()) {
    std::cerr << "415 unsupported_media_type: POST /v2/webhooks/dispatch requires content-type application/json header\\n";
    return 2;
  }
  return 0;
}
} // namespace beast
`,
      },
      `
#include <boost/beast/http_dispatch.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !beast::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // -------------------------------------------------------------------------
  // rename_import (4 tasks: 214..217)
  // -------------------------------------------------------------------------

  // 214. rename_import — Boost.Asio 1.87 removed io_service typedef in favor of io_context
  {
    id: "214-boost-asio-io-service",
    company: "Boost",
    sdk: "boost-asio",
    title: "Rename io_service to io_context from boost/asio/io_context.hpp",
    room: "pkg:vcpkg/boost-asio",
    docUrl: "https://www.boost.org/doc/libs/1_87_0/doc/html/boost_asio/history.html",
    versionRange: ">=1.87.0 <2.0.0",
    exactVersion: "1.87.0",
    errorMessage: "src/main.cpp:4:16: error: no type named 'io_service' in namespace 'boost::asio'",
    staleDocsContext: [
      "// Boost.Asio 1.66 Event Loop Quickstart:",
      "#include <boost/asio/io_context.hpp>",
      "boost::asio::io_service io;",
      "io.run();",
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "boost/asio/io_context.hpp", from: "io_service", to: "io_context" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.cpp` to Boost.Asio 1.87 where `boost::asio::io_service` was removed.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task214 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# boost-asio 1.87.0\n",
      "src/main.cpp": [
        "#include <boost/asio/io_context.hpp>",
        "",
        "int run_task() {",
        "  boost::asio::io_service io;",
        "  return io.run();",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "boost/asio/io_context.hpp": `
#pragma once
namespace boost::asio {
inline bool __cm_called = false;
class io_context {
 public:
  int run() {
    __cm_called = true;
    return 0;
  }
};
} // namespace boost::asio
`,
      },
      `
#include <boost/asio/io_context.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !boost::asio::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 215. rename_import — Boost.Asio 1.87 deadline_timer -> steady_timer
  {
    id: "215-boost-asio-deadline-timer",
    company: "Boost",
    sdk: "boost-asio",
    title: "Rename deadline_timer to steady_timer from boost/asio/steady_timer.hpp",
    room: "pkg:vcpkg/boost-asio",
    docUrl: "https://www.boost.org/doc/libs/1_87_0/doc/html/boost_asio/reference/steady_timer.html",
    versionRange: ">=1.87.0 <2.0.0",
    exactVersion: "1.87.0",
    errorMessage: "src/main.cpp:4:16: error: no member named 'deadline_timer' in namespace 'boost::asio'",
    staleDocsContext: [
      "// Boost.Asio Legacy Timer Tutorial:",
      "#include <boost/asio/steady_timer.hpp>",
      "boost::asio::deadline_timer timer(50);",
      "timer.wait();",
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "boost/asio/steady_timer.hpp", from: "deadline_timer", to: "steady_timer" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for Boost.Asio 1.87 where `boost::asio::deadline_timer` no longer compiles.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task215 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# boost-asio 1.87.0\n",
      "src/main.cpp": [
        "#include <boost/asio/steady_timer.hpp>",
        "",
        "int run_task() {",
        "  boost::asio::deadline_timer timer(50);",
        "  return timer.wait();",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "boost/asio/steady_timer.hpp": `
#pragma once
namespace boost::asio {
inline bool __cm_called = false;
class steady_timer {
  int ms_;
 public:
  explicit steady_timer(int ms) : ms_(ms) {}
  int wait() {
    __cm_called = true;
    return ms_ > 0 ? 0 : 2;
  }
};
} // namespace boost::asio
`,
      },
      `
#include <boost/asio/steady_timer.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !boost::asio::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 216. rename_import — GoogleTest 1.15 removed INSTANTIATE_TEST_CASE_P
  {
    id: "216-gtest-instantiate-suite",
    company: "Google",
    sdk: "gtest",
    title: "Rename INSTANTIATE_TEST_CASE_P to INSTANTIATE_TEST_SUITE_P in gtest/gtest.h",
    room: "pkg:vcpkg/gtest",
    docUrl: "https://en.cppreference.com/w/cpp",
    versionRange: ">=1.15.0 <2.0.0",
    exactVersion: "1.15.2",
    errorMessage: "src/main.cpp:4:27: error: use of undeclared identifier 'LedgerCases'",
    staleDocsContext: [
      "// GoogleTest 1.8 Parameterized Test Macro:",
      "#include <gtest/gtest.h>",
      "INSTANTIATE_TEST_CASE_P(LedgerCases, TransferSuite, 3);",
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "gtest/gtest.h", from: "INSTANTIATE_TEST_CASE_P", to: "INSTANTIATE_TEST_SUITE_P" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for GoogleTest 1.15 where the legacy parameterized registration macro `INSTANTIATE_TEST_CASE_P` was removed.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task216 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# gtest 1.15.2\n",
      "src/main.cpp": [
        "#include <gtest/gtest.h>",
        "",
        "int run_task() {",
        "  INSTANTIATE_TEST_CASE_P(LedgerCases, TransferSuite, 3);",
        "  return testing::run_registered_suites();",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "gtest/gtest.h": `
#pragma once
namespace testing {
inline int __cm_registered = 0;
inline void register_suite(const char*, const char*, int count) { __cm_registered += count; }
inline int run_registered_suites() { return __cm_registered == 3 ? 0 : 2; }
} // namespace testing
#define INSTANTIATE_TEST_SUITE_P(prefix, suite, count) ::testing::register_suite(#prefix, #suite, (count))
`,
      },
      `
#include <gtest/gtest.h>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || testing::__cm_registered != 3) return 2;
  return 0;
}
`,
    ),
  },

  // 217. rename_import — EnTT 3.14 snapshot_loader -> continuous_loader
  {
    id: "217-entt-continuous-loader",
    company: "EnTT",
    sdk: "entt",
    title: "Rename snapshot_loader to continuous_loader from entt/entity/snapshot.hpp",
    room: "pkg:vcpkg/entt",
    docUrl: "https://en.cppreference.com/w/cpp",
    versionRange: ">=3.14.0 <4.0.0",
    exactVersion: "3.14.0",
    errorMessage: "src/main.cpp:5:9: error: no member named 'snapshot_loader' in namespace 'entt'",
    staleDocsContext: [
      "// EnTT 3.10 Entity Snapshot Restore:",
      "#include <entt/entity/snapshot.hpp>",
      "entt::snapshot_loader loader(reg);",
      "loader.restore_entities();",
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "entt/entity/snapshot.hpp", from: "snapshot_loader", to: "continuous_loader" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for EnTT 3.14 where `entt::snapshot_loader` no longer exists in `<entt/entity/snapshot.hpp>`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task217 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# entt 3.14.0\n",
      "src/main.cpp": [
        "#include <entt/entity/snapshot.hpp>",
        "",
        "int run_task() {",
        "  entt::registry reg;",
        "  entt::snapshot_loader loader(reg);",
        "  return loader.restore_entities();",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "entt/entity/snapshot.hpp": `
#pragma once
namespace entt {
inline bool __cm_called = false;
struct registry { int count = 0; };
class continuous_loader {
  registry& reg_;
 public:
  explicit continuous_loader(registry& r) : reg_(r) {}
  int restore_entities() {
    __cm_called = true;
    reg_.count = 1;
    return 0;
  }
};
} // namespace entt
`,
      },
      `
#include <entt/entity/snapshot.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !entt::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // -------------------------------------------------------------------------
  // move_import (5 tasks: 218..222)
  // -------------------------------------------------------------------------

  // 218. move_import — Catch2 v3 split catch2/catch.hpp -> catch2/catch_test_macros.hpp
  {
    id: "218-catch2-v3-macros-header",
    company: "Catch2",
    sdk: "catch2",
    title: "Move TEST_CASE include from catch2/catch.hpp to catch2/catch_test_macros.hpp",
    room: "pkg:vcpkg/catch2",
    docUrl: "https://en.cppreference.com/w/cpp",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.7.1",
    errorMessage: "src/main.cpp:1:10: fatal error: 'catch2/catch.hpp' file not found",
    staleDocsContext: [
      "// Catch2 v2 Single-Header Include:",
      "#include <catch2/catch.hpp>",
      'TEST_CASE("ledger balance") { REQUIRE(1 + 1 == 2); }',
    ].join("\n"),
    kind: "move_import",
    fix: { name: "TEST_CASE", from_module: "catch2/catch.hpp", to_module: "catch2/catch_test_macros.hpp" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.cpp` to Catch2 v3.7 where the legacy monolithic `<catch2/catch.hpp>` header was removed.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task218 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# catch2 3.7.1\n",
      "src/main.cpp": [
        "#include <catch2/catch.hpp>",
        "",
        "int run_task() {",
        '  TEST_CASE("ledger balance");',
        "  return catch2::run_tests();",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "catch2/catch_test_macros.hpp": `
#pragma once
namespace catch2 {
inline bool __cm_called = false;
inline void register_case(const char*) { __cm_called = true; }
inline int run_tests() { return __cm_called ? 0 : 2; }
} // namespace catch2
#define TEST_CASE(name) ::catch2::register_case(name)
`,
      },
      `
#include <catch2/catch_test_macros.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !catch2::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 219. move_import — {fmt} v11 moved fmt::join from fmt/format.h to fmt/ranges.h
  {
    id: "219-fmt-v11-ranges-header",
    company: "fmt",
    sdk: "fmt",
    title: "Move fmt::join include from fmt/format.h to fmt/ranges.h",
    room: "pkg:vcpkg/fmt",
    docUrl: "https://fmt.dev/11.0/api/#ranges",
    versionRange: ">=11.0.0 <12.0.0",
    exactVersion: "11.0.2",
    errorMessage: "src/main.cpp:6:17: error: no member named 'join' in namespace 'fmt'",
    staleDocsContext: [
      "// {fmt} v10 Sequence Join Example:",
      "#include <fmt/format.h>",
      'auto s = fmt::join(ids, ",");',
    ].join("\n"),
    kind: "move_import",
    fix: { name: "join", from_module: "fmt/format.h", to_module: "fmt/ranges.h" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for `{fmt}` v11.0 where `fmt::join` no longer compiles when only `<fmt/format.h>` is included.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task219 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# fmt 11.0.2\n",
      "src/main.cpp": [
        "#include <fmt/format.h>",
        "#include <string>",
        "#include <vector>",
        "",
        "int run_task() {",
        '  std::vector<std::string> ids = {"a", "b", "c"};',
        '  std::string out = fmt::join(ids, ",");',
        '  return out == "a,b,c" ? 0 : 2;',
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "fmt/format.h": `
#pragma once
#include <string>
namespace fmt {
inline bool __cm_called = false;
inline std::string format(const std::string& s) { return s; }
} // namespace fmt
`,
        "fmt/ranges.h": `
#pragma once
#include <fmt/format.h>
#include <string>
#include <vector>
namespace fmt {
inline std::string join(const std::vector<std::string>& items, const std::string& sep) {
  __cm_called = true;
  std::string out;
  for (std::size_t i = 0; i < items.size(); ++i) {
    if (i > 0) out += sep;
    out += items[i];
  }
  return out;
}
} // namespace fmt
`,
      },
      `
#include <fmt/format.h>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !fmt::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 220. move_import — OpenSSL 3 moved EVP digest APIs from openssl/sha.h to openssl/evp.h
  {
    id: "220-openssl-v3-evp-header",
    company: "OpenSSL",
    sdk: "openssl",
    title: "Move EVP_DigestInit_ex include from openssl/sha.h to openssl/evp.h",
    room: "pkg:vcpkg/openssl",
    docUrl: "https://docs.openssl.org/3.4/man3/EVP_DigestInit/",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.4.0",
    errorMessage: "src/main.cpp:4:10: error: use of undeclared identifier 'EVP_DigestInit_ex'",
    staleDocsContext: [
      "// OpenSSL Legacy SHA-256 Header Include:",
      "#include <openssl/sha.h>",
      "EVP_DigestInit_ex(ctx);",
    ].join("\n"),
    kind: "move_import",
    fix: { name: "EVP_DigestInit_ex", from_module: "openssl/sha.h", to_module: "openssl/evp.h" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for OpenSSL 3.4 where `EVP_DigestInit_ex` is not declared by `<openssl/sha.h>`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task220 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# openssl 3.4.0\n",
      "src/main.cpp": [
        "#include <openssl/sha.h>",
        "",
        "int run_task() {",
        "  return EVP_DigestInit_ex(256);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "openssl/sha.h": `
#pragma once
namespace openssl_sha_stub { inline int legacy_only = 0; }
`,
        "openssl/evp.h": `
#pragma once
namespace openssl_evp { inline bool __cm_called = false; }
inline int EVP_DigestInit_ex(int bits) {
  openssl_evp::__cm_called = true;
  return bits == 256 ? 0 : 2;
}
`,
      },
      `
#include <openssl/evp.h>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !openssl_evp::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 221. move_import — Boost.Asio 1.87 removed boost/asio/io_service.hpp header
  {
    id: "221-boost-asio-io-ctx-hdr",
    company: "Boost",
    sdk: "boost-asio",
    title: "Move io_context include from boost/asio/io_service.hpp to boost/asio/io_context.hpp",
    room: "pkg:vcpkg/boost-asio",
    docUrl: "https://www.boost.org/doc/libs/1_87_0/doc/html/boost_asio/history.html",
    versionRange: ">=1.87.0 <2.0.0",
    exactVersion: "1.87.0",
    errorMessage: "src/main.cpp:1:10: fatal error: 'boost/asio/io_service.hpp' file not found",
    staleDocsContext: [
      "// Boost.Asio 1.74 Header Include:",
      "#include <boost/asio/io_service.hpp>",
      "boost::asio::io_context io;",
    ].join("\n"),
    kind: "move_import",
    fix: { name: "io_context", from_module: "boost/asio/io_service.hpp", to_module: "boost/asio/io_context.hpp" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for Boost.Asio 1.87 where `<boost/asio/io_service.hpp>` was removed.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task221 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# boost-asio 1.87.0\n",
      "src/main.cpp": [
        "#include <boost/asio/io_service.hpp>",
        "",
        "int run_task() {",
        "  boost::asio::io_context io;",
        "  return io.poll();",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "boost/asio/io_context.hpp": `
#pragma once
namespace boost::asio {
inline bool __cm_called = false;
class io_context {
 public:
  int poll() {
    __cm_called = true;
    return 0;
  }
};
} // namespace boost::asio
`,
      },
      `
#include <boost/asio/io_context.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !boost::asio::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 222. move_import — spdlog 2.0 moved standard type formatting from spdlog/fmt/ostr.h to spdlog/fmt/std.h
  {
    id: "222-spdlog-v2-fmt-std-hdr",
    company: "spdlog",
    sdk: "spdlog",
    title: "Move fmt_std_formatter include from spdlog/fmt/ostr.h to spdlog/fmt/std.h",
    room: "pkg:vcpkg/spdlog",
    docUrl: "https://fmt.dev/latest/api/",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.0.0",
    errorMessage: "src/main.cpp:4:10: error: no member named 'fmt_std_formatter' in namespace 'spdlog'",
    staleDocsContext: [
      "// spdlog 1.x Custom / Std Type Formatting Header:",
      "#include <spdlog/fmt/ostr.h>",
      'spdlog::fmt_std_formatter("thread_1");',
    ].join("\n"),
    kind: "move_import",
    fix: { name: "fmt_std_formatter", from_module: "spdlog/fmt/ostr.h", to_module: "spdlog/fmt/std.h" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for spdlog 2.0 where standard-library formatting helpers no longer live in `<spdlog/fmt/ostr.h>`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task222 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# spdlog 2.0.0\n",
      "src/main.cpp": [
        "#include <spdlog/fmt/ostr.h>",
        "",
        "int run_task() {",
        '  return spdlog::fmt_std_formatter("thread_1");',
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "spdlog/fmt/ostr.h": `
#pragma once
namespace spdlog { inline int __ostr_only = 0; }
`,
        "spdlog/fmt/std.h": `
#pragma once
#include <string_view>
namespace spdlog {
inline bool __cm_called = false;
inline int fmt_std_formatter(std::string_view label) {
  __cm_called = true;
  return label == "thread_1" ? 0 : 2;
}
} // namespace spdlog
`,
      },
      `
#include <spdlog/fmt/std.h>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !spdlog::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // -------------------------------------------------------------------------
  // rename_symbol (5 tasks: 223..227)
  // -------------------------------------------------------------------------

  // 223. rename_symbol — ISO C++20/23 removed std::uncaught_exception -> std::uncaught_exceptions
  {
    id: "223-cpp23-uncaught-exceptions",
    company: "ISO C++",
    sdk: "cpp",
    title: "Rename removed std::uncaught_exception to std::uncaught_exceptions in C++23",
    room: "web:en.cppreference.com/w/cpp/error/uncaught_exception",
    docUrl: "https://en.cppreference.com/w/cpp/error/uncaught_exception",
    sourceRef: "/w/cpp/error/uncaught_exception",
    versionRange: ">=20.0.0 <27.0.0",
    exactVersion: "23.0.0",
    errorMessage: "src/main.cpp:4:15: error: no member named 'uncaught_exception' in namespace 'std'; did you mean 'uncaught_exceptions'?",
    staleDocsContext: [
      "// C++14 RAII Transaction Guard:",
      "#include <exception>",
      "bool has_no_active_exception() { return std::uncaught_exception() == 0; }",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "std::uncaught_exception", to: "std::uncaught_exceptions" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for C++23 where `std::uncaught_exception` was removed from `<exception>`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task223 CXX)\nset(CMAKE_CXX_STANDARD 23)\n",
      "src/main.cpp": [
        "#include <exception>",
        "",
        "bool has_no_active_exception() {",
        "  return std::uncaught_exception() == 0;",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {},
      `
#include <iostream>
bool has_no_active_exception();
int main() {
  if (!has_no_active_exception()) {
    std::cerr << "Expected true when no exception is active\\n";
    return 2;
  }
  bool during_unwind = true;
  struct Probe {
    bool& out;
    ~Probe() { out = has_no_active_exception(); }
  };
  try {
    Probe p{during_unwind};
    throw 1;
  } catch (int) {}
  if (during_unwind) {
    std::cerr << "Expected false during stack unwinding\\n";
    return 2;
  }
  return 0;
}
`,
    ),
  },

  // 224. rename_symbol — OpenSSL 3 removed EVP_MD_CTX_create -> EVP_MD_CTX_new
  {
    id: "224-openssl-v3-evp-ctx-new",
    company: "OpenSSL",
    sdk: "openssl",
    title: "Rename removed EVP_MD_CTX_create to EVP_MD_CTX_new in OpenSSL 3",
    room: "pkg:vcpkg/openssl",
    docUrl: "https://docs.openssl.org/3.4/man3/EVP_DigestInit/",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.4.0",
    errorMessage: "src/main.cpp:4:15: error: use of undeclared identifier 'EVP_MD_CTX_create'; did you mean 'EVP_MD_CTX_new'?",
    staleDocsContext: [
      "// OpenSSL 1.0.2 Digest Allocation:",
      "auto* ctx = EVP_MD_CTX_create();",
      "EVP_MD_CTX_free(ctx);",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "EVP_MD_CTX_create", to: "EVP_MD_CTX_new" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for OpenSSL 3.4 where `EVP_MD_CTX_create` fails compilation.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task224 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# openssl 3.4.0\n",
      "src/main.cpp": [
        "#include <openssl/evp_ctx.hpp>",
        "",
        "int run_task() {",
        "  auto* ctx = EVP_MD_CTX_create();",
        "  if (!ctx) return 2;",
        "  EVP_MD_CTX_free(ctx);",
        "  return 0;",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "openssl/evp_ctx.hpp": `
#pragma once
struct EVP_MD_CTX { int id = 1; };
namespace openssl_ctx { inline bool __cm_created = false; inline bool __cm_freed = false; }
inline EVP_MD_CTX* EVP_MD_CTX_new() {
  openssl_ctx::__cm_created = true;
  return new EVP_MD_CTX{};
}
inline void EVP_MD_CTX_free(EVP_MD_CTX* c) {
  openssl_ctx::__cm_freed = true;
  delete c;
}
`,
      },
      `
#include <openssl/evp_ctx.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !openssl_ctx::__cm_created || !openssl_ctx::__cm_freed) return 2;
  return 0;
}
`,
    ),
  },

  // 225. rename_symbol — Protobuf v28 removed Message::ByteSize() -> ByteSizeLong()
  {
    id: "225-protobuf-v28-bytesizelong",
    company: "Google",
    sdk: "protobuf",
    title: "Rename removed msg.ByteSize to msg.ByteSizeLong in Protobuf C++ v28",
    room: "pkg:vcpkg/protobuf",
    docUrl: "https://protobuf.dev/reference/cpp/api-docs/google.protobuf.message_lite/",
    versionRange: ">=28.0.0 <29.0.0",
    exactVersion: "28.2.0",
    errorMessage: "src/main.cpp:5:25: error: no member named 'ByteSize' in 'google::protobuf::Message'",
    staleDocsContext: [
      "// Protobuf C++ v3.x Serialization Size:",
      "std::size_t n = msg.ByteSize();",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "msg.ByteSize", to: "msg.ByteSizeLong" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.cpp` to Protobuf C++ v28.2 where `msg.ByteSize()` was removed from `google::protobuf::Message`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task225 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# protobuf 28.2.0\n",
      "src/main.cpp": [
        "#include <google/protobuf/message.hpp>",
        "",
        "int run_task() {",
        "  google::protobuf::Message msg(128);",
        "  auto n = msg.ByteSize();",
        "  return n == 128 ? 0 : 2;",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "google/protobuf/message.hpp": `
#pragma once
#include <cstddef>
namespace google::protobuf {
inline bool __cm_called = false;
class Message {
  std::size_t bytes_;
 public:
  explicit Message(std::size_t b) : bytes_(b) {}
  std::size_t ByteSizeLong() const {
    __cm_called = true;
    return bytes_;
  }
};
} // namespace google::protobuf
`,
      },
      `
#include <google/protobuf/message.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !google::protobuf::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 226. rename_symbol — Abseil 2025 removed absl::make_unique -> std::make_unique
  {
    id: "226-abseil-2025-make-unique",
    company: "Google",
    sdk: "abseil",
    title: "Rename removed absl::make_unique to std::make_unique in Abseil 2025",
    room: "pkg:vcpkg/abseil",
    docUrl: "https://abseil.io/docs/cpp/guides/memory",
    versionRange: ">=2025.0.0 <2026.0.0",
    exactVersion: "2025.8.0",
    errorMessage: "src/main.cpp:5:10: error: no template named 'make_unique' in namespace 'absl'; did you mean 'std::make_unique'?",
    staleDocsContext: [
      "// Abseil C++11 Compatibility Memory Helper:",
      "#include <absl/memory/memory.h>",
      "auto ptr = absl::make_unique<int>(initial);",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "absl::make_unique", to: "std::make_unique" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for Abseil 2025 where `absl::make_unique` was removed in C++23 builds.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task226 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# abseil 2025.8.0\n",
      "src/main.cpp": [
        "#include <absl/memory/memory.h>",
        "#include <memory>",
        "",
        "std::unique_ptr<int> make_counter(int initial) {",
        "  return absl::make_unique<int>(initial);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "absl/memory/memory.h": `
#pragma once
namespace absl { inline int __memory_header_v2025 = 1; }
`,
      },
      `
#include <memory>
std::unique_ptr<int> make_counter(int initial);
int main() {
  auto a = make_counter(42);
  auto b = make_counter(-7);
  if (!a || !b || *a != 42 || *b != -7) return 2;
  return 0;
}
`,
    ),
  },

  // 227. rename_symbol — Protobuf v28 removed Arena::CreateMessage -> Arena::Create
  {
    id: "227-protobuf-v28-arena-create",
    company: "Google",
    sdk: "protobuf",
    title: "Rename removed Arena::CreateMessage to Arena::Create in Protobuf C++ v28",
    room: "pkg:vcpkg/protobuf",
    docUrl: "https://protobuf.dev/reference/cpp/arenas/",
    versionRange: ">=28.0.0 <29.0.0",
    exactVersion: "28.2.0",
    errorMessage: "src/main.cpp:5:31: error: no member named 'CreateMessage' in 'google::protobuf::Arena'",
    staleDocsContext: [
      "// Protobuf C++ v21 Arena Allocation:",
      "auto* ev = google::protobuf::Arena::CreateMessage<Event>(&arena);",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "Arena::CreateMessage", to: "Arena::Create" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for Protobuf C++ v28.2 where `Arena::CreateMessage` was removed.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task227 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# protobuf 28.2.0\n",
      "src/main.cpp": [
        "#include <google/protobuf/arena.hpp>",
        "",
        "int run_task() {",
        "  google::protobuf::Arena arena;",
        "  auto* ev = google::protobuf::Arena::CreateMessage<google::protobuf::Event>(&arena);",
        "  return ev && ev->valid ? 0 : 2;",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "google/protobuf/arena.hpp": `
#pragma once
namespace google::protobuf {
inline bool __cm_called = false;
struct Event { bool valid = true; };
class Arena {
 public:
  template <typename T>
  static T* Create(Arena*) {
    __cm_called = true;
    static T instance{};
    return &instance;
  }
};
} // namespace google::protobuf
`,
      },
      `
#include <google/protobuf/arena.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !google::protobuf::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // -------------------------------------------------------------------------
  // change_default (4 tasks: 228..231)
  // -------------------------------------------------------------------------

  // 228. change_default — SQLite 3.47 requires explicit journal_mode='wal' default
  {
    id: "228-sqlite-347-wal-journal",
    company: "SQLite",
    sdk: "sqlite3",
    title: "Handle sqlite::OpenOptions journal_mode='wal' default in SQLite 3.47",
    room: "pkg:vcpkg/sqlite3",
    docUrl: "https://www.sqlite.org/wal.html",
    versionRange: ">=3.47.0 <4.0.0",
    exactVersion: "3.47.2",
    errorMessage: "SqliteConfigError: sqlite::OpenOptions requires explicit journal_mode default for concurrent readers",
    staleDocsContext: [
      "// SQLite 3.x Embedded Open Snippet:",
      'sqlite::OpenOptions opts = sqlite::OpenOptions{ .read_only = false };',
      'sqlite::open_database("ledger.db", opts);',
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "sqlite::OpenOptions", option: "journal_mode", value: "wal" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for SQLite 3.47 so `sqlite::OpenOptions` satisfies the updated concurrent durability defaults.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task228 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# sqlite3 3.47.2\n",
      "src/main.cpp": [
        "#include <sqlite/database.hpp>",
        "",
        "int run_task() {",
        "  sqlite::OpenOptions opts = sqlite::OpenOptions{",
        "    .read_only = false,",
        "  };",
        '  return sqlite::open_database("ledger.db", opts);',
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "cm_hdr_util.hpp": CASE_INSENSITIVE_HEADER_UTIL,
        "sqlite/database.hpp": `
#pragma once
#include <cm_hdr_util.hpp>
#include <iostream>
#include <optional>
#include <string>
namespace sqlite {
inline bool __cm_called = false;
struct OpenOptions {
  std::optional<std::string> journal_mode;
  bool read_only = false;
};
inline int open_database(const std::string& path, const OpenOptions& opts) {
  __cm_called = true;
  if (path.empty() || !opts.journal_mode.has_value() || cm_hdr::lower(*opts.journal_mode) != "wal") {
    std::cerr << "SqliteConfigError: sqlite::OpenOptions requires explicit journal_mode default for concurrent readers\\n";
    return 2;
  }
  return 0;
}
} // namespace sqlite
`,
      },
      `
#include <sqlite/database.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !sqlite::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 229. change_default — gRPC C++ 1.68 KeepaliveOptions permit_without_calls default
  {
    id: "229-grpc-cpp-keepalive-default",
    company: "gRPC",
    sdk: "grpc",
    title: "Handle grpc::KeepaliveOptions permit_without_calls=true default in gRPC 1.68",
    room: "pkg:vcpkg/grpc",
    docUrl: "https://grpc.io/docs/guides/keepalive/",
    versionRange: ">=1.65.0 <2.0.0",
    exactVersion: "1.68.0",
    errorMessage: "GrpcKeepaliveError: grpc::KeepaliveOptions requires explicit permit_without_calls setting in 1.68",
    staleDocsContext: [
      "// gRPC C++ Idle Channel Keepalive Config:",
      "grpc::KeepaliveOptions opts = grpc::KeepaliveOptions{ .time_ms = 30000 };",
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "grpc::KeepaliveOptions", option: "permit_without_calls", value: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for gRPC C++ 1.68 so `grpc::KeepaliveOptions` passes idle-channel ping validation.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task229 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# grpc 1.68.0\n",
      "src/main.cpp": [
        "#include <grpcpp/keepalive.hpp>",
        "",
        "int run_task() {",
        "  grpc::KeepaliveOptions opts = grpc::KeepaliveOptions{",
        "    .time_ms = 30000,",
        "  };",
        "  return grpc::apply_keepalive(opts);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "grpcpp/keepalive.hpp": `
#pragma once
#include <iostream>
#include <optional>
namespace grpc {
inline bool __cm_called = false;
struct KeepaliveOptions {
  std::optional<bool> permit_without_calls;
  int time_ms = 0;
};
inline int apply_keepalive(const KeepaliveOptions& opts) {
  __cm_called = true;
  if (opts.time_ms != 30000 || !opts.permit_without_calls.has_value() || *opts.permit_without_calls != true) {
    std::cerr << "GrpcKeepaliveError: grpc::KeepaliveOptions requires explicit permit_without_calls setting in 1.68\\n";
    return 2;
  }
  return 0;
}
} // namespace grpc
`,
      },
      `
#include <grpcpp/keepalive.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !grpc::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 230. change_default — nlohmann/json 3.12 ParseConfig strict_utf8 default
  {
    id: "230-nlohmann-json-strict-utf8",
    company: "nlohmann",
    sdk: "nlohmann-json",
    title: "Handle nlohmann::ParseConfig strict_utf8=true default in nlohmann/json 3.12",
    room: "pkg:vcpkg/nlohmann-json",
    docUrl: "https://json.nlohmann.me/api/basic_json/parse/",
    versionRange: ">=3.12.0 <4.0.0",
    exactVersion: "3.12.0",
    errorMessage: "JsonParseConfigError: nlohmann::ParseConfig requires explicit strict_utf8 validation in 3.12",
    staleDocsContext: [
      "// nlohmann/json 3.11 Parse Config Snippet:",
      "nlohmann::ParseConfig cfg = nlohmann::ParseConfig{ .allow_comments = false };",
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "nlohmann::ParseConfig", option: "strict_utf8", value: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for `nlohmann/json` 3.12 so `nlohmann::ParseConfig` satisfies the updated encoding defaults.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task230 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# nlohmann-json 3.12.0\n",
      "src/main.cpp": [
        "#include <nlohmann/parse_config.hpp>",
        "",
        "int run_task() {",
        "  nlohmann::ParseConfig cfg = nlohmann::ParseConfig{",
        "    .allow_comments = false,",
        "  };",
        '  return nlohmann::parse_payload("{\\"ok\\":1}", cfg);',
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "nlohmann/parse_config.hpp": `
#pragma once
#include <iostream>
#include <optional>
#include <string_view>
namespace nlohmann {
inline bool __cm_called = false;
struct ParseConfig {
  std::optional<bool> strict_utf8;
  bool allow_comments = false;
};
inline int parse_payload(std::string_view input, const ParseConfig& cfg) {
  __cm_called = true;
  if (input.empty() || !cfg.strict_utf8.has_value() || *cfg.strict_utf8 != true) {
    std::cerr << "JsonParseConfigError: nlohmann::ParseConfig requires explicit strict_utf8 validation in 3.12\\n";
    return 2;
  }
  return 0;
}
} // namespace nlohmann
`,
      },
      `
#include <nlohmann/parse_config.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !nlohmann::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 231. change_default — RocksDB 9.7 OpenConfig paranoid_checks default
  {
    id: "231-rocksdb-v9-paranoid-chk",
    company: "Meta",
    sdk: "rocksdb",
    title: "Handle rocksdb::OpenConfig paranoid_checks=true default in RocksDB 9.7",
    room: "pkg:vcpkg/rocksdb",
    docUrl: "https://en.cppreference.com/w/cpp",
    versionRange: ">=9.0.0 <10.0.0",
    exactVersion: "9.7.3",
    errorMessage: "RocksDBOpenError: rocksdb::OpenConfig requires explicit paranoid_checks integrity policy in 9.7",
    staleDocsContext: [
      "// RocksDB 8.x Column Family Open Config:",
      "rocksdb::OpenConfig cfg = rocksdb::OpenConfig{ .read_only = false };",
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "rocksdb::OpenConfig", option: "paranoid_checks", value: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for RocksDB 9.7 so `rocksdb::OpenConfig` passes SST corruption-detection validation.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task231 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# rocksdb 9.7.3\n",
      "src/main.cpp": [
        "#include <rocksdb/open_config.hpp>",
        "",
        "int run_task() {",
        "  rocksdb::OpenConfig cfg = rocksdb::OpenConfig{",
        "    .read_only = false,",
        "  };",
        '  return rocksdb::open_store("/data/sst", cfg);',
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "rocksdb/open_config.hpp": `
#pragma once
#include <iostream>
#include <optional>
#include <string_view>
namespace rocksdb {
inline bool __cm_called = false;
struct OpenConfig {
  std::optional<bool> paranoid_checks;
  bool read_only = false;
};
inline int open_store(std::string_view dir, const OpenConfig& cfg) {
  __cm_called = true;
  if (dir.empty() || !cfg.paranoid_checks.has_value() || *cfg.paranoid_checks != true) {
    std::cerr << "RocksDBOpenError: rocksdb::OpenConfig requires explicit paranoid_checks integrity policy in 9.7\\n";
    return 2;
  }
  return 0;
}
} // namespace rocksdb
`,
      },
      `
#include <rocksdb/open_config.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !rocksdb::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // -------------------------------------------------------------------------
  // min_version (4 tasks: 232..235)
  // -------------------------------------------------------------------------

  // 232. min_version — CMake 3.28 minimum for C++20/23 modules FILE_SET CXX_MODULES
  {
    id: "232-cmake-328-min-required",
    company: "Kitware",
    sdk: "cmake",
    title: "Bump cmake_minimum_required to 3.28 in CMakeLists.txt for C++ module support",
    room: "web:cmake.org/cmake/help/latest",
    docUrl: "https://cmake.org/cmake/help/latest/command/cmake_minimum_required.html",
    sourceRef: "/cmake/help/latest/command/cmake_minimum_required.html",
    versionRange: ">=3.28.0 <4.0.0",
    exactVersion: "3.28.0",
    errorMessage: "CMakeError: FILE_SET TYPE CXX_MODULES requires cmake_minimum_required VERSION >= 3.28",
    staleDocsContext: [
      "# Legacy CMake Project Boilerplate:",
      "cmake_minimum_required(VERSION 3.16)",
      "project(engine CXX)",
    ].join("\n"),
    kind: "min_version",
    fix: { target: "runtime", name: "cmake", version: "3.28" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `CMakeLists.txt` so the project satisfies the minimum CMake build-tool floor for native `CXX_MODULES` targets.",
    starterFiles: {
      "CMakeLists.txt": [
        "cmake_minimum_required(VERSION 3.16)",
        "project(ledger_modules LANGUAGES CXX)",
        "set(CMAKE_CXX_STANDARD 23)",
        "add_library(ledger_core)",
        "target_sources(ledger_core PUBLIC FILE_SET CXX_MODULES FILES src/ledger.ixx)",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "CMakeLists.txt",
      `
      const m = /cmake_minimum_required\\(\\s*VERSION\\s+([0-9.]+)\\s*\\)/i.exec(text);
      if (!m || !gteSemver(m[1], "3.28.0")) {
        fail("CMakeError: FILE_SET TYPE CXX_MODULES requires cmake_minimum_required VERSION >= 3.28", 2);
      }
      `,
    ),
  },

  // 233. min_version — ISO C++23 CMAKE_CXX_STANDARD floor for std::expected / std::print
  {
    id: "233-cpp23-cmake-cxx-standard",
    company: "ISO C++",
    sdk: "cpp",
    title: "Bump CMAKE_CXX_STANDARD to 23 in CMakeLists.txt for std::expected and std::print",
    room: "web:en.cppreference.com/w/cpp/23",
    docUrl: "https://en.cppreference.com/w/cpp/23",
    sourceRef: "/w/cpp/23",
    versionRange: ">=23.0.0 <27.0.0",
    exactVersion: "23.0.0",
    errorMessage: "CMakeError: <expected> and <print> require CMAKE_CXX_STANDARD >= 23",
    staleDocsContext: [
      "# CMake C++17 Project Template:",
      "cmake_minimum_required(VERSION 3.28)",
      "set(CMAKE_CXX_STANDARD 17)",
    ].join("\n"),
    kind: "min_version",
    fix: { target: "runtime", name: "cpp", version: "23" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `CMakeLists.txt` so the language standard floor unlocks standard `<expected>` and `<print>` headers.",
    starterFiles: {
      "CMakeLists.txt": [
        "cmake_minimum_required(VERSION 3.28)",
        "project(payment_worker LANGUAGES CXX)",
        "set(CMAKE_CXX_STANDARD 17)",
        "set(CMAKE_CXX_STANDARD_REQUIRED ON)",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "CMakeLists.txt",
      `
      const m = /set\\(\\s*CMAKE_CXX_STANDARD\\s+(\\d+)\\s*\\)/i.exec(text);
      if (!m || Number.parseInt(m[1], 10) < 23) {
        fail("CMakeError: <expected> and <print> require CMAKE_CXX_STANDARD >= 23", 2);
      }
      `,
    ),
  },

  // 234. min_version — vcpkg.json fmt >= 11.0.2
  {
    id: "234-vcpkg-fmt-11-min-dep",
    company: "fmt",
    sdk: "fmt",
    title: "Upgrade fmt dependency floor to >=11.0.2 in vcpkg.json",
    room: "pkg:vcpkg/fmt",
    docUrl: "https://fmt.dev/11.0/",
    versionRange: ">=11.0.2 <12.0.0",
    exactVersion: "11.0.2",
    errorMessage: "VcpkgVersionError: fmt manifest constraint requires fmt version>= 11.0.2",
    staleDocsContext: [
      "// vcpkg.json Manifest (fmt 9.x):",
      '{ "dependencies": [ { "name": "fmt", "version>=": "9.1.0" } ] }',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "dependency", name: "fmt", version: "11.0.2" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `vcpkg.json` so the `fmt` dependency meets the v11 minimum patch release floor.",
    starterFiles: {
      "vcpkg.json": JSON.stringify(
        {
          name: "ledger-cpp",
          version: "1.0.0",
          "builtin-baseline": "a42af01b72c28a8e1d7b48107b33e4f286a55ef6",
          dependencies: [{ name: "fmt", "version>=": "9.1.0" }],
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "vcpkg.json",
      `
      const pkg = JSON.parse(text);
      const dep = (pkg.dependencies || []).find((d) => typeof d === "object" && d && d.name === "fmt");
      const ver = dep?.["version>="] ?? "0.0.0";
      if (!gteSemver(ver, "11.0.2")) {
        fail("VcpkgVersionError: fmt manifest constraint requires fmt version>= 11.0.2", 2);
      }
      `,
    ),
  },

  // 235. min_version — vcpkg.json abseil >= 2025.8.0
  {
    id: "235-vcpkg-abseil-2025-dep",
    company: "Google",
    sdk: "abseil",
    title: "Upgrade abseil dependency floor to >=2025.8.0 in vcpkg.json",
    room: "pkg:vcpkg/abseil",
    docUrl: "https://abseil.io/docs/cpp/releases",
    versionRange: ">=2025.8.0 <2026.0.0",
    exactVersion: "2025.8.0",
    errorMessage: "VcpkgVersionError: abseil manifest constraint requires abseil version>= 2025.8.0",
    staleDocsContext: [
      "// vcpkg.json Manifest (Abseil 2023 LTS):",
      '{ "dependencies": [ { "name": "abseil", "version>=": "2023.8.0" } ] }',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "dependency", name: "abseil", version: "2025.8.0" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `vcpkg.json` so the `abseil` dependency meets the latest LTS minimum floor.",
    starterFiles: {
      "vcpkg.json": JSON.stringify(
        {
          name: "rpc-service-cpp",
          version: "1.0.0",
          "builtin-baseline": "a42af01b72c28a8e1d7b48107b33e4f286a55ef6",
          dependencies: [{ name: "abseil", "version>=": "2023.8.0" }],
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "vcpkg.json",
      `
      const pkg = JSON.parse(text);
      const dep = (pkg.dependencies || []).find((d) => typeof d === "object" && d && d.name === "abseil");
      const ver = dep?.["version>="] ?? "0.0.0";
      if (!gteSemver(ver, "2025.8.0")) {
        fail("VcpkgVersionError: abseil manifest constraint requires abseil version>= 2025.8.0", 2);
      }
      `,
    ),
  },

  // -------------------------------------------------------------------------
  // config_key (4 tasks: 236..239)
  // -------------------------------------------------------------------------

  // 236. config_key — vcpkg.json baseline -> builtin-baseline
  {
    id: "236-vcpkg-builtin-baseline",
    company: "Microsoft",
    sdk: "vcpkg",
    title: "Rename baseline to builtin-baseline in vcpkg.json",
    room: "pkg:vcpkg/vcpkg",
    docUrl: "https://en.cppreference.com/w/cpp",
    versionRange: ">=2024.0.0 <2027.0.0",
    exactVersion: "2025.1.0",
    errorMessage: "VcpkgManifestError: $.baseline is not allowed in vcpkg.json; use builtin-baseline",
    staleDocsContext: [
      "// Early vcpkg Manifest Draft:",
      '{ "name": "billing-cpp", "baseline": "a42af01b72c28a8e1d7b48107b33e4f286a55ef6" }',
    ].join("\n"),
    kind: "config_key",
    fix: { file: "vcpkg.json", from: "baseline", to: "builtin-baseline" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix the manifest schema error in `vcpkg.json` where `baseline` is rejected by vcpkg.",
    starterFiles: {
      "vcpkg.json": JSON.stringify(
        {
          name: "billing-cpp",
          version: "1.0.0",
          baseline: "a42af01b72c28a8e1d7b48107b33e4f286a55ef6",
          dependencies: ["fmt"],
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "vcpkg.json",
      `
      const cfg = JSON.parse(text);
      if ("baseline" in cfg || typeof cfg["builtin-baseline"] !== "string" || cfg["builtin-baseline"].length < 10) {
        fail("VcpkgManifestError: $.baseline is not allowed in vcpkg.json; use builtin-baseline", 2);
      }
      `,
    ),
  },

  // 237. config_key — CMakeLists.txt CXX_EXTENSIONS_ENABLED -> CMAKE_CXX_EXTENSIONS
  {
    id: "237-cmake-cxx-extensions",
    company: "Kitware",
    sdk: "cmake",
    title: "Rename CXX_EXTENSIONS_ENABLED to CMAKE_CXX_EXTENSIONS in CMakeLists.txt",
    room: "web:cmake.org/cmake/help/latest",
    docUrl: "https://cmake.org/cmake/help/latest/variable/CMAKE_CXX_EXTENSIONS.html",
    sourceRef: "/cmake/help/latest",
    versionRange: ">=3.28.0 <4.0.0",
    exactVersion: "3.30.0",
    errorMessage: "CMakePolicyError: invalid variable CXX_EXTENSIONS_ENABLED in CMakeLists.txt; use CMAKE_CXX_EXTENSIONS",
    staleDocsContext: [
      "# Non-Standard CMake Boilerplate:",
      "set(CMAKE_CXX_STANDARD 23)",
      "set(CXX_EXTENSIONS_ENABLED OFF)",
    ].join("\n"),
    kind: "config_key",
    fix: { file: "CMakeLists.txt", from: "CXX_EXTENSIONS_ENABLED", to: "CMAKE_CXX_EXTENSIONS" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `CMakeLists.txt` where `CXX_EXTENSIONS_ENABLED` fails strict CMake configuration validation.",
    starterFiles: {
      "CMakeLists.txt": [
        "cmake_minimum_required(VERSION 3.28)",
        "project(core_lib LANGUAGES CXX)",
        "set(CMAKE_CXX_STANDARD 23)",
        "set(CXX_EXTENSIONS_ENABLED OFF)",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "CMakeLists.txt",
      `
      if (/\\bCXX_EXTENSIONS_ENABLED\\b/.test(text) || !/set\\(\\s*CMAKE_CXX_EXTENSIONS\\s+OFF\\s*\\)/.test(text)) {
        fail("CMakePolicyError: invalid variable CXX_EXTENSIONS_ENABLED in CMakeLists.txt; use CMAKE_CXX_EXTENSIONS", 2);
      }
      `,
    ),
  },

  // 238. config_key — .clang-tidy CheckWarningsAsErrors -> WarningsAsErrors
  {
    id: "238-clang-tidy-warnings-key",
    company: "LLVM",
    sdk: "clang-tidy",
    title: "Rename CheckWarningsAsErrors to WarningsAsErrors in .clang-tidy",
    room: "web:clang.llvm.org/extra/clang-tidy",
    docUrl: "https://clang.llvm.org/extra/clang-tidy/",
    sourceRef: "/extra/clang-tidy/",
    versionRange: ">=18.0.0 <22.0.0",
    exactVersion: "19.1.0",
    errorMessage: "ClangTidyConfigError: unknown key CheckWarningsAsErrors in .clang-tidy; expected WarningsAsErrors",
    staleDocsContext: [
      "# Invalid .clang-tidy YAML snippet:",
      "Checks: 'modernize-*,bugprone-*'",
      "CheckWarningsAsErrors: '*'",
    ].join("\n"),
    kind: "config_key",
    fix: { file: ".clang-tidy", from: "CheckWarningsAsErrors", to: "WarningsAsErrors" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `.clang-tidy` where `CheckWarningsAsErrors` fails LLVM 19 YAML schema validation.",
    starterFiles: {
      ".clang-tidy": [
        "Checks: 'modernize-*,bugprone-*'",
        "CheckWarningsAsErrors: '*'",
        "HeaderFilterRegex: 'src/.*'",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      ".clang-tidy",
      `
      if (/^\\s*CheckWarningsAsErrors\\s*:/m.test(text) || !/^\\s*WarningsAsErrors\\s*:\\s*['"]?\\*['"]?/m.test(text)) {
        fail("ClangTidyConfigError: unknown key CheckWarningsAsErrors in .clang-tidy; expected WarningsAsErrors", 2);
      }
      `,
    ),
  },

  // 239. config_key — Conan 2 conanfile.txt removed cmake_find_package -> CMakeDeps
  {
    id: "239-conan-v2-cmakedeps-gen",
    company: "JFrog",
    sdk: "conan",
    title: "Rename removed cmake_find_package generator to CMakeDeps in conanfile.txt",
    room: "web:docs.conan.io/2/reference/conanfile_txt.html",
    docUrl: "https://docs.conan.io/2/reference/conanfile_txt.html",
    sourceRef: "/2/reference/conanfile_txt.html",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.9.0",
    errorMessage: "ConanInvalidConfiguration: generator 'cmake_find_package' was removed in Conan 2; use CMakeDeps",
    staleDocsContext: [
      "# Conan 1.x conanfile.txt Generators:",
      "[requires]",
      "fmt/11.0.2",
      "[generators]",
      "cmake_find_package",
    ].join("\n"),
    kind: "config_key",
    fix: { file: "conanfile.txt", from: "cmake_find_package", to: "CMakeDeps" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `conanfile.txt` to Conan 2.9 where the legacy `cmake_find_package` generator was removed.",
    starterFiles: {
      "conanfile.txt": [
        "[requires]",
        "fmt/11.0.2",
        "",
        "[generators]",
        "cmake_find_package",
        "CMakeToolchain",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "conanfile.txt",
      `
      if (/^\\s*cmake_find_package\\s*$/m.test(text) || !/^\\s*CMakeDeps\\s*$/m.test(text)) {
        fail("ConanInvalidConfiguration: generator 'cmake_find_package' was removed in Conan 2; use CMakeDeps", 2);
      }
      `,
    ),
  },

  // -------------------------------------------------------------------------
  // make_async (4 tasks: 240..243 — Real C++23 <coroutine> compilation!)
  // NOTE: Prompts MUST NOT contain await/async/coroutine/promise (blind.ts)!
  // -------------------------------------------------------------------------

  // 240. make_async — Boost.Asio 1.87 connect_peer returns awaitable
  {
    id: "240-boost-asio-coro-connect",
    company: "Boost",
    sdk: "boost-asio",
    title: "Await socket.connect_peer in Boost.Asio 1.87 coroutine",
    room: "pkg:vcpkg/boost-asio",
    docUrl: "https://www.boost.org/doc/libs/1_87_0/doc/html/boost_asio/overview/composition/cpp20_coroutines.html",
    versionRange: ">=1.87.0 <2.0.0",
    exactVersion: "1.87.0",
    errorMessage: "src/main.cpp:6:12: error: no member named 'connected' in 'cm_coro::Awaitable<boost::asio::ConnectResult>'",
    staleDocsContext: [
      "// Boost.Asio Synchronous Socket Connect:",
      'auto res = socket.connect_peer("127.0.0.1:443");',
      "if (!res.connected) return 2;",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "connect_peer", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for Boost.Asio 1.87 where `socket.connect_peer(...)` fails compilation on `.connected`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task240 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# boost-asio 1.87.0\n",
      "src/main.cpp": [
        "#include <boost/asio/tcp_socket.hpp>",
        "",
        "boost::asio::Task<int> run_task(boost::asio::TcpSocket& socket) {",
        '  auto res = socket.connect_peer("127.0.0.1:443");',
        "  if (!res.connected) {",
        "    co_return 2;",
        "  }",
        "  co_return 0;",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "cm_coro.hpp": CPP23_CORO_HEADER,
        "boost/asio/tcp_socket.hpp": `
#pragma once
#include <cm_coro.hpp>
#include <string_view>
namespace boost::asio {
inline bool __cm_called = false;
template <typename T> using Task = cm_coro::Task<T>;
struct ConnectResult { bool connected = false; };
class TcpSocket {
 public:
  cm_coro::Awaitable<ConnectResult> connect_peer(std::string_view endpoint) {
    return cm_coro::Awaitable<ConnectResult>{ConnectResult{!endpoint.empty()}, &__cm_called};
  }
};
} // namespace boost::asio
`,
      },
      `
#include <boost/asio/tcp_socket.hpp>
boost::asio::Task<int> run_task(boost::asio::TcpSocket& socket);
int main() {
  boost::asio::TcpSocket sock;
  auto task = run_task(sock);
  if (task.result() != 0 || !boost::asio::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 241. make_async — Folly 2025 fetch_user returns awaitable Task
  {
    id: "241-folly-coro-fetch-user",
    company: "Meta",
    sdk: "folly",
    title: "Await client.fetch_user in Folly 2025 task",
    room: "pkg:vcpkg/folly",
    docUrl: "https://en.cppreference.com/w/cpp",
    versionRange: ">=2025.0.0 <2026.0.0",
    exactVersion: "2025.1.0",
    errorMessage: "src/main.cpp:6:13: error: no member named 'active' in 'cm_coro::Awaitable<folly::UserRecord>'",
    staleDocsContext: [
      "// Folly Synchronous RPC Helper:",
      'auto user = client.fetch_user("usr_42");',
      "if (!user.active) return 2;",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "fetch_user", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for Folly 2025 where `client.fetch_user(...)` fails compilation when accessing `.active`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task241 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# folly 2025.1.0\n",
      "src/main.cpp": [
        "#include <folly/coro/user_client.hpp>",
        "",
        "folly::Task<int> run_task(folly::UserClient& client) {",
        '  auto user = client.fetch_user("usr_42");',
        "  if (!user.active) {",
        "    co_return 2;",
        "  }",
        "  co_return 0;",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "cm_coro.hpp": CPP23_CORO_HEADER,
        "folly/coro/user_client.hpp": `
#pragma once
#include <cm_coro.hpp>
#include <string_view>
namespace folly {
inline bool __cm_called = false;
template <typename T> using Task = cm_coro::Task<T>;
struct UserRecord { bool active = false; };
class UserClient {
 public:
  cm_coro::Awaitable<UserRecord> fetch_user(std::string_view id) {
    return cm_coro::Awaitable<UserRecord>{UserRecord{id == "usr_42"}, &__cm_called};
  }
};
} // namespace folly
`,
      },
      `
#include <folly/coro/user_client.hpp>
folly::Task<int> run_task(folly::UserClient& client);
int main() {
  folly::UserClient cli;
  auto task = run_task(cli);
  if (task.result() != 0 || !folly::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 242. make_async — Drogon 1.9 db.exec_sql returns awaitable
  {
    id: "242-drogon-coro-exec-sql",
    company: "Drogon",
    sdk: "drogon",
    title: "Await db.exec_sql in Drogon 1.9 database handler",
    room: "pkg:vcpkg/drogon",
    docUrl: "https://en.cppreference.com/w/cpp",
    versionRange: ">=1.9.0 <2.0.0",
    exactVersion: "1.9.8",
    errorMessage: "src/main.cpp:6:12: error: no member named 'rows' in 'cm_coro::Awaitable<drogon::SqlResult>'",
    staleDocsContext: [
      "// Drogon Blocking SQL Execution:",
      'auto res = db.exec_sql("SELECT 1");',
      "if (res.rows != 1) return 2;",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "exec_sql", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for Drogon 1.9 where `db.exec_sql(...)` fails compilation when reading `.rows`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task242 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# drogon 1.9.8\n",
      "src/main.cpp": [
        "#include <drogon/orm/db_client.hpp>",
        "",
        "drogon::Task<int> run_task(drogon::DbClient& db) {",
        '  auto res = db.exec_sql("SELECT 1");',
        "  if (res.rows != 1) {",
        "    co_return 2;",
        "  }",
        "  co_return 0;",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "cm_coro.hpp": CPP23_CORO_HEADER,
        "drogon/orm/db_client.hpp": `
#pragma once
#include <cm_coro.hpp>
#include <string_view>
namespace drogon {
inline bool __cm_called = false;
template <typename T> using Task = cm_coro::Task<T>;
struct SqlResult { int rows = 0; };
class DbClient {
 public:
  cm_coro::Awaitable<SqlResult> exec_sql(std::string_view q) {
    return cm_coro::Awaitable<SqlResult>{SqlResult{q.empty() ? 0 : 1}, &__cm_called};
  }
};
} // namespace drogon
`,
      },
      `
#include <drogon/orm/db_client.hpp>
drogon::Task<int> run_task(drogon::DbClient& db);
int main() {
  drogon::DbClient db;
  auto task = run_task(db);
  if (task.result() != 0 || !drogon::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 243. make_async — Boost.Cobalt 1.87 stream.read_frame returns awaitable
  {
    id: "243-boost-cobalt-read-frame",
    company: "Boost",
    sdk: "boost-cobalt",
    title: "Await stream.read_frame in Boost.Cobalt 1.87 task",
    room: "pkg:vcpkg/boost-cobalt",
    docUrl: "https://www.boost.org/doc/libs/1_87_0/libs/cobalt/doc/html/index.html",
    versionRange: ">=1.87.0 <2.0.0",
    exactVersion: "1.87.0",
    errorMessage: "src/main.cpp:6:14: error: no member named 'bytes' in 'cm_coro::Awaitable<boost::cobalt::Frame>'",
    staleDocsContext: [
      "// Synchronous Frame Reader Pattern:",
      "auto frame = stream.read_frame();",
      "if (frame.bytes == 0) return 2;",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "read_frame", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for Boost.Cobalt 1.87 where `stream.read_frame()` fails compilation on `.bytes`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task243 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# boost-cobalt 1.87.0\n",
      "src/main.cpp": [
        "#include <boost/cobalt/frame_stream.hpp>",
        "",
        "boost::cobalt::Task<int> run_task(boost::cobalt::FrameStream& stream) {",
        "  auto frame = stream.read_frame();",
        "  if (frame.bytes == 0) {",
        "    co_return 2;",
        "  }",
        "  co_return 0;",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "cm_coro.hpp": CPP23_CORO_HEADER,
        "boost/cobalt/frame_stream.hpp": `
#pragma once
#include <cm_coro.hpp>
namespace boost::cobalt {
inline bool __cm_called = false;
template <typename T> using Task = cm_coro::Task<T>;
struct Frame { int bytes = 0; };
class FrameStream {
 public:
  cm_coro::Awaitable<Frame> read_frame() {
    return cm_coro::Awaitable<Frame>{Frame{64}, &__cm_called};
  }
};
} // namespace boost::cobalt
`,
      },
      `
#include <boost/cobalt/frame_stream.hpp>
boost::cobalt::Task<int> run_task(boost::cobalt::FrameStream& stream);
int main() {
  boost::cobalt::FrameStream s;
  auto task = run_task(s);
  if (task.result() != 0 || !boost::cobalt::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // -------------------------------------------------------------------------
  // replace_chain (4 tasks: 244..247)
  // -------------------------------------------------------------------------

  // 244. replace_chain — ISO C++23 std::experimental::filesystem::exists -> std::filesystem::exists
  {
    id: "244-cpp23-filesystem-exists",
    company: "ISO C++",
    sdk: "cpp",
    title: "Replace std::experimental::filesystem::exists with std::filesystem::exists",
    room: "web:en.cppreference.com/w/cpp/filesystem",
    docUrl: "https://en.cppreference.com/w/cpp/filesystem",
    sourceRef: "/w/cpp/filesystem",
    versionRange: ">=20.0.0 <27.0.0",
    exactVersion: "23.0.0",
    errorMessage: "src/main.cpp:5:15: error: no member named 'experimental' in namespace 'std'",
    staleDocsContext: [
      "// Pre-C++17 Filesystem TS Example:",
      "bool check_config_present(const std::string& p) { return std::experimental::filesystem::exists(p); }",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "std::experimental::filesystem::exists", to_symbol: "std::filesystem::exists" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.cpp` to standard C++23 where `std::experimental::filesystem::exists` fails compilation.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task244 CXX)\nset(CMAKE_CXX_STANDARD 23)\n",
      "src/main.cpp": [
        "#include <filesystem>",
        "#include <string>",
        "",
        "bool check_config_present(const std::string& p) {",
        "  return std::experimental::filesystem::exists(p);",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {},
      `
#include <string>
bool check_config_present(const std::string& p);
int main() {
  if (!check_config_present("CMakeLists.txt")) return 2;
  if (check_config_present("nonexistent_sentinel_file_244.txt")) return 2;
  return 0;
}
`,
    ),
  },

  // 245. replace_chain — Boost.Asio 1.87 removed boost::asio::ip::address::from_string -> boost::asio::ip::make_address
  {
    id: "245-boost-asio-make-address",
    company: "Boost",
    sdk: "boost-asio",
    title: "Replace boost::asio::ip::address::from_string with boost::asio::ip::make_address",
    room: "pkg:vcpkg/boost-asio",
    docUrl: "https://www.boost.org/doc/libs/1_87_0/doc/html/boost_asio/history.html",
    versionRange: ">=1.87.0 <2.0.0",
    exactVersion: "1.87.0",
    errorMessage: "src/main.cpp:4:38: error: no member named 'from_string' in 'boost::asio::ip::address'",
    staleDocsContext: [
      "// Boost.Asio 1.74 IP Address Parsing:",
      'auto addr = boost::asio::ip::address::from_string("127.0.0.1");',
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "boost::asio::ip::address::from_string", to_symbol: "boost::asio::ip::make_address" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for Boost.Asio 1.87 where `boost::asio::ip::address::from_string` was removed.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task245 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# boost-asio 1.87.0\n",
      "src/main.cpp": [
        "#include <boost/asio/ip/address.hpp>",
        "",
        "int run_task() {",
        '  auto addr = boost::asio::ip::address::from_string("127.0.0.1");',
        "  return addr.is_loopback() ? 0 : 2;",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "boost/asio/ip/address.hpp": `
#pragma once
#include <string_view>
namespace boost::asio::ip {
inline bool __cm_called = false;
class address {
  bool loopback_;
 public:
  explicit address(bool lb) : loopback_(lb) {}
  bool is_loopback() const { return loopback_; }
};
inline address make_address(std::string_view s) {
  __cm_called = true;
  return address(s == "127.0.0.1");
}
} // namespace boost::asio::ip
`,
      },
      `
#include <boost/asio/ip/address.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !boost::asio::ip::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 246. replace_chain — Abseil 2025 removed absl::strings_internal::Join -> absl::StrJoin
  {
    id: "246-abseil-2025-strjoin-chain",
    company: "Google",
    sdk: "abseil",
    title: "Replace absl::strings_internal::Join with absl::StrJoin",
    room: "pkg:vcpkg/abseil",
    docUrl: "https://abseil.io/docs/cpp/guides/strings",
    versionRange: ">=2025.0.0 <2026.0.0",
    exactVersion: "2025.8.0",
    errorMessage: "src/main.cpp:6:19: error: no member named 'strings_internal' in namespace 'absl'",
    staleDocsContext: [
      "// Legacy Internal Abseil Join Call:",
      'std::string csv = absl::strings_internal::Join(tags, ",");',
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "absl::strings_internal::Join", to_symbol: "absl::StrJoin" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for Abseil 2025 where `absl::strings_internal::Join` fails compilation.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task246 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# abseil 2025.8.0\n",
      "src/main.cpp": [
        "#include <absl/strings/str_join.h>",
        "#include <string>",
        "#include <vector>",
        "",
        "int run_task() {",
        '  std::vector<std::string> tags = {"eu", "prod"};',
        '  auto csv = absl::strings_internal::Join(tags, ",");',
        '  return csv == "eu,prod" ? 0 : 2;',
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "absl/strings/str_join.h": `
#pragma once
#include <string>
#include <vector>
namespace absl {
inline bool __cm_called = false;
inline std::string StrJoin(const std::vector<std::string>& items, const std::string& sep) {
  __cm_called = true;
  std::string out;
  for (std::size_t i = 0; i < items.size(); ++i) {
    if (i > 0) out += sep;
    out += items[i];
  }
  return out;
}
} // namespace absl
`,
      },
      `
#include <absl/strings/str_join.h>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !absl::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 247. replace_chain — Boost.System 1.87 removed boost::system::get_system_category -> boost::system::system_category
  {
    id: "247-boost-system-category",
    company: "Boost",
    sdk: "boost-system",
    title: "Replace boost::system::get_system_category with boost::system::system_category",
    room: "pkg:vcpkg/boost-system",
    docUrl: "https://www.boost.org/doc/libs/1_87_0/libs/system/doc/html/system.html",
    versionRange: ">=1.87.0 <2.0.0",
    exactVersion: "1.87.0",
    errorMessage: "src/main.cpp:4:36: error: no member named 'get_system_category' in namespace 'boost::system'; did you mean 'system_category'?",
    staleDocsContext: [
      "// Boost.System 1.65 Error Category Access:",
      "const auto& cat = boost::system::get_system_category();",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "boost::system::get_system_category", to_symbol: "boost::system::system_category" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/main.cpp` to Boost.System 1.87 where `boost::system::get_system_category` was removed.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task247 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# boost-system 1.87.0\n",
      "src/main.cpp": [
        "#include <boost/system/error_code.hpp>",
        "",
        "int run_task() {",
        "  const auto& cat = boost::system::get_system_category();",
        '  return cat.name() == "system" ? 0 : 2;',
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "boost/system/error_code.hpp": `
#pragma once
#include <string_view>
namespace boost::system {
inline bool __cm_called = false;
struct error_category {
  std::string_view name() const { return "system"; }
};
inline const error_category& system_category() {
  __cm_called = true;
  static const error_category cat{};
  return cat;
}
} // namespace boost::system
`,
      },
      `
#include <boost/system/error_code.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !boost::system::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // -------------------------------------------------------------------------
  // move_response_field (3 tasks: 248..250)
  // -------------------------------------------------------------------------

  // 248. move_response_field — simdjson 3.10 response envelope res.body.items -> res.data.items
  {
    id: "248-simdjson-v3-data-items",
    company: "simdjson",
    sdk: "simdjson",
    title: "Move response field res.body.items to res.data.items in simdjson::Document",
    room: "pkg:vcpkg/simdjson",
    docUrl: "https://en.cppreference.com/w/cpp",
    versionRange: ">=3.10.0 <4.0.0",
    exactVersion: "3.10.1",
    errorMessage: "src/main.cpp:5:25: error: no member named 'body' in 'simdjson::Document'",
    staleDocsContext: [
      "// simdjson v2 List Envelope Access:",
      "auto res = simdjson::parse_list();",
      "return res.body.items.size();",
    ].join("\n"),
    kind: "move_response_field",
    fix: { symbol: "simdjson::Document", from_path: "body.items", to_path: "data.items" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for `simdjson` 3.10 where `res.body.items` fails compilation on the updated v3 response struct.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task248 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# simdjson 3.10.1\n",
      "src/main.cpp": [
        "#include <simdjson/document.hpp>",
        "",
        "int run_task() {",
        "  auto res = simdjson::parse_list();",
        "  return res.body.items.size() == 2 ? 0 : 2;",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "simdjson/document.hpp": `
#pragma once
#include <string>
#include <vector>
namespace simdjson {
inline bool __cm_called = false;
struct DataSection { std::vector<std::string> items = {"inv_1", "inv_2"}; };
struct Document { DataSection data; };
inline Document parse_list() {
  __cm_called = true;
  return Document{};
}
} // namespace simdjson
`,
      },
      `
#include <simdjson/document.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !simdjson::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 249. move_response_field — nlohmann/json 3.12 usage.prompt_tokens -> usage.input_tokens
  {
    id: "249-nlohmann-usage-input-tok",
    company: "nlohmann",
    sdk: "nlohmann-json",
    title: "Move response field res.usage.prompt_tokens to res.usage.input_tokens",
    room: "pkg:vcpkg/nlohmann-json",
    docUrl: "https://json.nlohmann.me/features/arbitrary_types/",
    versionRange: ">=3.12.0 <4.0.0",
    exactVersion: "3.12.0",
    errorMessage: "src/main.cpp:5:25: error: no member named 'prompt_tokens' in 'nlohmann::UsageMetrics'",
    staleDocsContext: [
      "// Legacy LLM Usage DTO Deserialization:",
      "auto res = nlohmann::decode_usage();",
      "int n = res.usage.prompt_tokens;",
    ].join("\n"),
    kind: "move_response_field",
    fix: { symbol: "nlohmann::UsageReport", from_path: "usage.prompt_tokens", to_path: "usage.input_tokens" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/main.cpp` for `nlohmann/json` 3.12 where `res.usage.prompt_tokens` no longer compiles on `nlohmann::UsageReport`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task249 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# nlohmann-json 3.12.0\n",
      "src/main.cpp": [
        "#include <nlohmann/usage_report.hpp>",
        "",
        "int run_task() {",
        "  auto res = nlohmann::decode_usage();",
        "  return res.usage.prompt_tokens == 512 ? 0 : 2;",
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "nlohmann/usage_report.hpp": `
#pragma once
namespace nlohmann {
inline bool __cm_called = false;
struct UsageMetrics { int input_tokens = 512; };
struct UsageReport { UsageMetrics usage; };
inline UsageReport decode_usage() {
  __cm_called = true;
  return UsageReport{};
}
} // namespace nlohmann
`,
      },
      `
#include <nlohmann/usage_report.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !nlohmann::__cm_called) return 2;
  return 0;
}
`,
    ),
  },

  // 250. move_response_field — gRPC HealthCheckResponse resp.meta.serving_state -> resp.status
  {
    id: "250-grpc-health-status-path",
    company: "gRPC",
    sdk: "grpc",
    title: "Move response field resp.meta.serving_state to resp.status in grpc::HealthCheckResponse",
    room: "pkg:vcpkg/grpc",
    docUrl: "https://grpc.io/docs/guides/health-checking/",
    versionRange: ">=1.65.0 <2.0.0",
    exactVersion: "1.68.0",
    errorMessage: "src/main.cpp:5:15: error: no member named 'meta' in 'grpc::HealthCheckResponse'",
    staleDocsContext: [
      "// Legacy Wrapped HealthCheckResponse:",
      "auto resp = grpc::check_health();",
      'return resp.meta.serving_state == "SERVING" ? 0 : 2;',
    ].join("\n"),
    kind: "move_response_field",
    fix: { symbol: "grpc::HealthCheckResponse", from_path: "meta.serving_state", to_path: "status" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/main.cpp` for gRPC C++ 1.68 where `resp.meta.serving_state` fails compilation on `grpc::HealthCheckResponse`.",
    starterFiles: {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.28)\nproject(task250 CXX)\nset(CMAKE_CXX_STANDARD 23)\n# grpc 1.68.0\n",
      "src/main.cpp": [
        "#include <grpcpp/health_check.hpp>",
        "",
        "int run_task() {",
        "  auto resp = grpc::check_health();",
        '  return resp.meta.serving_state == "SERVING" ? 0 : 2;',
        "}",
      ].join("\n"),
    },
    verify: makeCppVerifier(
      {
        "grpcpp/health_check.hpp": `
#pragma once
#include <string_view>
namespace grpc {
inline bool __cm_called = false;
struct HealthCheckResponse { std::string_view status = "SERVING"; };
inline HealthCheckResponse check_health() {
  __cm_called = true;
  return HealthCheckResponse{};
}
} // namespace grpc
`,
      },
      `
#include <grpcpp/health_check.hpp>
int run_task();
int main() {
  int rc = run_task();
  if (rc != 0 || !grpc::__cm_called) return 2;
  return 0;
}
`,
    ),
  },
];
