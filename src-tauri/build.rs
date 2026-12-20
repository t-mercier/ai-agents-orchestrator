fn main() {
  tauri_build::build();

  // Re-run when skills/ or hooks/ change: the binary embeds both (see src/plugin.rs).
  println!("cargo:rerun-if-changed=../skills");
  println!("cargo:rerun-if-changed=../hooks");
  println!("cargo:rerun-if-changed=../agents");
}
