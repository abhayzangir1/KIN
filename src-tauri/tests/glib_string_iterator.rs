#![cfg(target_os = "linux")]

use glib::variant::ToVariant;

#[test]
fn reads_string_array_from_both_ends() {
    let value = vec!["local", "café", "", "desktop"].to_variant();
    let mut strings = value.array_iter_str().expect("string array variant");

    assert_eq!(strings.next(), Some("local"));
    assert_eq!(strings.next_back(), Some("desktop"));
    assert_eq!(strings.next(), Some("café"));
    assert_eq!(strings.next_back(), Some(""));
    assert_eq!(strings.next(), None);
    assert_eq!(strings.next_back(), None);
}
