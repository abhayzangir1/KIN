use kin_lib::jail::{validate_jail_path, FilesystemJail};
use std::env;
use std::fs;

#[test]
fn test_native_jail_adversarial_traversal_payloads() {
    let temp_dir = env::temp_dir().join("kin_jail_adv_traversal");
    let _ = fs::create_dir_all(&temp_dir);

    let traversal_payloads = vec![
        "../outside.txt",
        "../../outside.txt",
        "../../../outside.txt",
        "sub/../../outside.txt",
        "sub/dir/../../../outside.txt",
        "..\\..\\outside.txt",
        "sub\\..\\..\\outside.txt",
        "C:\\Windows\\System32\\cmd.exe",
    ];

    for payload in traversal_payloads {
        let res = FilesystemJail::validate_path(&temp_dir, payload);
        assert!(
            !res.is_valid,
            "Expected traversal payload '{}' to be blocked",
            payload
        );
        assert!(
            res.error.is_some(),
            "Expected error for traversal payload '{}'",
            payload
        );
    }

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn test_native_jail_adversarial_sensitive_patterns() {
    let temp_dir = env::temp_dir().join("kin_jail_adv_sensitive");
    let _ = fs::create_dir_all(&temp_dir);

    let sensitive_payloads = vec![
        ".env",
        ".env.local",
        ".env.production",
        ".env.staging",
        "test.env",
        "my.env",
        "vault.key",
        "sub/vault.key",
        "ipc_auth.token",
        "sub/ipc_auth.token",
        "kin_storage.sqlite",
        "kin_storage.sqlite-wal",
        "kin_storage.sqlite-shm",
        "database.sqlite",
        "data.sqlite3",
        ".npmrc",
        ".pypirc",
        "id_rsa",
        "id_ed25519",
        "id_ecdsa",
        "id_dsa",
        ".git/config",
        "sub/.git/config",
        ".ssh/id_rsa",
        ".ssh/known_hosts",
        ".aws/credentials",
        ".aws/config",
        ".kin/secret.txt",
        ".kin/config.json",
    ];

    for payload in sensitive_payloads {
        let res = FilesystemJail::validate_path(&temp_dir, payload);
        assert!(
            !res.is_valid,
            "Expected sensitive payload '{}' to be blocked",
            payload
        );
        let err = res.error.unwrap();
        assert!(
            err.contains("SECURITY JAIL VIOLATION") || err.contains("sensitive"),
            "Expected sensitive jail violation error for '{}', got: {}",
            payload,
            err
        );
    }

    // Worktree exception: .kin/worktrees/ is explicitly permitted
    let worktree_valid = temp_dir.join(".kin").join("worktrees").join("run-123");
    let _ = fs::create_dir_all(&worktree_valid);
    let worktree_file = worktree_valid.join("code.rs");
    let _ = fs::write(&worktree_file, "fn main() {}");

    let worktree_res = FilesystemJail::validate_path(&temp_dir, &worktree_file);
    assert!(
        worktree_res.is_valid,
        "Expected .kin/worktrees/ path to be permitted, got error: {:?}",
        worktree_res.error
    );

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn test_native_validate_jail_path_command_adversarial() {
    let temp_dir = env::temp_dir().join("kin_jail_adv_tauri_cmd");
    let _ = fs::create_dir_all(&temp_dir);

    let root_str = temp_dir.to_string_lossy().to_string();

    // Sensitive file via tauri command
    let res1 = validate_jail_path(root_str.clone(), ".env".to_string());
    assert!(!res1.is_valid);
    assert!(res1.error.unwrap().contains("SECURITY JAIL VIOLATION"));

    // Traversal via tauri command
    let res2 = validate_jail_path(root_str.clone(), "../outside.txt".to_string());
    assert!(!res2.is_valid);

    // Valid path via tauri command
    let safe_file = temp_dir.join("src").join("lib.rs");
    let _ = fs::create_dir_all(temp_dir.join("src"));
    let _ = fs::write(&safe_file, "// safe");

    let res3 = validate_jail_path(root_str.clone(), safe_file.to_string_lossy().to_string());
    assert!(res3.is_valid);
    assert!(res3.error.is_none());

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn test_native_jail_blocks_sensitive_directories_directly() {
    let temp_dir = env::temp_dir().join("kin_jail_adv_dirs");
    let _ = fs::create_dir_all(&temp_dir);

    for rel in [".git", ".kin", ".ssh", ".aws", "sub/.git", "sub/.kin"] {
        let res_rel = FilesystemJail::validate_path(&temp_dir, rel);
        assert!(
            !res_rel.is_valid,
            "Expected relative directory endpoint '{}' to be blocked",
            rel
        );

        let res_abs = FilesystemJail::validate_path(&temp_dir, temp_dir.join(rel));
        assert!(
            !res_abs.is_valid,
            "Expected absolute directory endpoint '{}' to be blocked",
            rel
        );
    }

    // Legitimate .gitignore file must remain permitted
    let gitignore = FilesystemJail::validate_path(&temp_dir, ".gitignore");
    assert!(
        gitignore.is_valid,
        "Expected .gitignore to remain permitted, got {:?}",
        gitignore.error
    );

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn test_native_jail_relative_and_bypass_worktree_paths() {
    let temp_dir = env::temp_dir().join("kin_jail_adv_worktrees");
    let _ = fs::create_dir_all(temp_dir.join(".kin").join("worktrees").join("run-1"));

    // Valid relative .kin/worktrees/... path must be permitted
    let rel_ok = FilesystemJail::validate_path(&temp_dir, ".kin/worktrees/run-1/code.rs");
    assert!(
        rel_ok.is_valid,
        "Expected relative .kin/worktrees/ path to be permitted, got {:?}",
        rel_ok.error
    );

    // Bypass attempts using nested or traversal .kin/worktrees/ segments must be blocked
    for bad in [
        ".kin/secret/.kin/worktrees/x",
        ".kin/worktrees/run-1/../../.kin/config.json",
        ".kin/worktrees/../secret.txt",
        "sub/.kin/secret.txt",
    ] {
        let res_rel = FilesystemJail::validate_path(&temp_dir, bad);
        assert!(!res_rel.is_valid, "Expected '{}' to be blocked", bad);
        let res_abs = FilesystemJail::validate_path(&temp_dir, temp_dir.join(bad));
        assert!(!res_abs.is_valid, "Expected abs '{}' to be blocked", bad);
    }

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn test_native_jail_prefix_collision_rejected() {
    let base = env::temp_dir().join("kin_jail_adv_prefix_test");
    let jail_root = base.join("root");
    let evil_sibling = base.join("root_evil");
    let _ = fs::create_dir_all(&jail_root);
    let _ = fs::create_dir_all(&evil_sibling);
    let evil_file = evil_sibling.join("secret.txt");
    let _ = fs::write(&evil_file, "secret");

    let res = FilesystemJail::validate_path(&jail_root, &evil_file);
    assert!(!res.is_valid, "Prefix collision /root_evil must not escape /root");

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn test_native_jail_ads_and_trailing_dot_space_rejected() {
    let temp_dir = env::temp_dir().join("kin_jail_adv_ads");
    let _ = fs::create_dir_all(&temp_dir);

    for bad in [
        ".env::$DATA",
        "vault.key:stream",
        ".env.",
        ".env ",
        "production.env.",
        ".git::$DATA/config",
        ".kin::$DATA/secret.txt",
        ".kin./secret.txt",
        "sub/.npmrc ",
    ] {
        let res = FilesystemJail::validate_path(&temp_dir, bad);
        assert!(
            !res.is_valid,
            "Expected ADS / trailing dot/space payload '{}' to be blocked",
            bad
        );
    }

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn test_native_jail_non_directory_root_rejected() {
    let base = env::temp_dir().join("kin_jail_adv_nondir_root");
    let _ = fs::create_dir_all(&base);
    let file_root = base.join("not_a_dir.txt");
    fs::write(&file_root, "hello").unwrap();

    let res = FilesystemJail::validate_path(&file_root, ".");
    assert!(!res.is_valid, "Non-directory jail_root must be rejected");

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn test_native_jail_rooted_without_drive_rejected() {
    let temp_dir = env::temp_dir().join("kin_jail_adv_rooted");
    let _ = fs::create_dir_all(&temp_dir);

    for bad in ["\\Windows\\System32\\cmd.exe", "/Windows/System32/cmd.exe", "/etc/passwd"] {
        let res = FilesystemJail::validate_path(&temp_dir, bad);
        assert!(!res.is_valid, "Expected rooted path '{}' to be rejected", bad);
    }

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn test_native_jail_dangling_symlink_rejected() {
    let base = env::temp_dir().join("kin_jail_adv_dangling_sym");
    let jail_root = base.join("jail");
    let outside_missing = base.join("outside_missing_target.txt");
    let _ = fs::remove_dir_all(&base);
    fs::create_dir_all(&jail_root).unwrap();

    let link_path = jail_root.join("dangling_link");

    #[cfg(unix)]
    let created = std::os::unix::fs::symlink(&outside_missing, &link_path).is_ok();
    #[cfg(windows)]
    let created = std::os::windows::fs::symlink_file(&outside_missing, &link_path).is_ok();

    if created {
        let res_direct = FilesystemJail::validate_path(&jail_root, &link_path);
        assert!(
            !res_direct.is_valid,
            "Dangling symlink direct target must be rejected"
        );
        let res_nested = FilesystemJail::validate_path(&jail_root, link_path.join("nested.txt"));
        assert!(
            !res_nested.is_valid,
            "Path traversing through dangling symlink must be rejected"
        );
    }

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn test_native_jail_sensitive_directory_segment_rejected() {
    let base = env::temp_dir().join("kin_jail_adv_sensitive_dir_seg");
    let _ = fs::remove_dir_all(&base);
    fs::create_dir_all(base.join(".env")).unwrap();
    fs::write(base.join(".env").join("secret.txt"), "API_KEY=123").unwrap();
    fs::create_dir_all(base.join("vault.key")).unwrap();
    fs::write(base.join("vault.key").join("secret.txt"), "KEY=456").unwrap();
    fs::create_dir_all(base.join(".kin").join("worktrees").join("run-1")).unwrap();
    fs::write(base.join(".kin").join("worktrees").join("run-1").join("code.rs"), "fn ok() {}").unwrap();

    for bad in [
        ".env/secret.txt",
        "vault.key/secret.txt",
        ".env./secret.txt",
        ".env::$DATA/secret.txt",
        ".kin/worktrees/run-1/.env/secret.txt",
    ] {
        let res_rel = FilesystemJail::validate_path(&base, bad);
        assert!(
            !res_rel.is_valid,
            "Expected path inside sensitive directory segment '{}' to be rejected",
            bad
        );
        let res_abs = FilesystemJail::validate_path(&base, base.join(bad));
        assert!(
            !res_abs.is_valid,
            "Expected absolute path inside sensitive directory segment '{}' to be rejected",
            bad
        );
    }

    let ok_worktree = FilesystemJail::validate_path(&base, ".kin/worktrees/run-1/code.rs");
    assert!(
        ok_worktree.is_valid,
        "Expected .kin/worktrees/run-1/code.rs to remain allowed, got {:?}",
        ok_worktree.error
    );

    let _ = fs::remove_dir_all(&base);
}
