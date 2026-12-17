fn main() {
    let mut attributes = tauri_build::Attributes::new();

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        // tauri-build embeds its Windows app manifest with `rustc-link-arg-bins`, so
        // only the APP binary gets it. The test harness is a separate binary that gets
        // none, binds comctl32 v5, and dies at load with STATUS_ENTRYPOINT_NOT_FOUND
        // (0xc0000139) because v5 has no `TaskDialogIndirect` export — which the
        // tray-icon/muda stack references. Every `cargo test` on Windows fails this way.
        //
        // Suppress tauri-build's manifest and link ours for EVERY target instead
        // (`rustc-link-arg` covers bins + tests). windows-app-manifest.xml is
        // byte-identical to tauri-build's default (comctl32 v6), so the shipped
        // app binary keeps exactly the manifest it had.
        // Upstream: tauri-apps/tauri#13419.
        attributes = attributes
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
        let manifest =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
    }

    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
