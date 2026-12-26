fn main() {
    // Besides cfg and ACL metadata this embeds the Windows icon and the
    // Common Controls v6 manifest required by Tauri's TaskDialogIndirect import.
    tauri_build::build();
}
