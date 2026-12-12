# Vendored GLib Rust binding

Tauri's Linux GTK3 dependency graph requires `glib` 0.18. KIN selects the vendored `glib` 0.18.5 package via Cargo's `[patch.crates-io]` table.

The source starts from the [crates.io archive](https://static.crates.io/crates/glib/glib-0.18.5.crate) with SHA-256 `233daaf6e83ae6a12a52055f568f9d7cf4671dabb78ff9560ab6da230ce00ee5`. The crate's `LICENSE` and `COPYRIGHT` are included.

The sole source change is in `src/variant_iter.rs`. `VariantStrIter::impl_get` passes a mutable reference for GLib's writable string out-parameter. This is the [Debian 0.18 backport](https://sources.debian.org/patches/rust-glib-0.18/0.18.5-7/0007-glib-fix-UB-in-VariantStrIter-impl_get.patch/) of the [upstream fix](https://github.com/gtk-rs/gtk-rs-core/pull/1343) for [RUSTSEC-2024-0429](https://rustsec.org/advisories/RUSTSEC-2024-0429.html).

CI and the release workflow run the string-iterator regression test on Linux with the release profile and the desktop lockfile. Remove the override when the desktop dependency graph can use a maintained GLib binding with the fix.
