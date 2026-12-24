# Why this copy exists

This is tiny_http 0.12.0 from crates.io (MIT or Apache-2.0) with one condition changed, and a test for it, in `src/util/task_pool.rs`.

The app's local server uses it. When a browser opens several connections at once, tiny_http 0.12.0 can leave one of them unread until another connection closes. On the first launch that kept the app on "Loading…" (Issue #120).

- Upstream report: https://github.com/tiny-http/tiny-http/issues/295
- Upstream fix, not released yet: https://github.com/tiny-http/tiny-http/pull/291

`benches`, `examples`, `tests`, and the development dependencies are left out. Everything else is unchanged.

Run the test from `desktop/src-tauri` with `cargo test -p tiny_http --lib task_pool`. The Windows Desktop workflow runs it too.

When a release of tiny_http includes the fix, delete this folder, the `[patch.crates-io]` entry in `desktop/src-tauri/Cargo.toml`, and that workflow step.
