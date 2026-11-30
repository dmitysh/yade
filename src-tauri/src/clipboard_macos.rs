use objc2::{sel, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSPasteboard, NSPasteboardTypeFileURL};
use objc2_foundation::{NSArray, NSString};
use tauri::{AppHandle, Manager};

fn file_url_path(value: &str) -> Option<String> {
    let url = url::Url::parse(value).ok()?;
    if url.scheme() != "file" {
        return None;
    }
    let path = url.to_file_path().ok()?;
    path.into_os_string().into_string().ok()
}

fn paths(board: &NSPasteboard) -> Vec<String> {
    let mut paths: Vec<_> = board
        .pasteboardItems()
        .iter()
        .flat_map(|items| items.iter())
        .filter_map(|item| item.stringForType(unsafe { NSPasteboardTypeFileURL }))
        .filter_map(|value| file_url_path(&value.to_string()))
        .collect();
    if paths.is_empty() {
        if let Some(files) = board
            .propertyListForType(&NSString::from_str("NSFilenamesPboardType"))
            .and_then(|files| files.downcast::<NSArray>().ok())
        {
            paths.extend(
                files
                    .iter()
                    .filter_map(|file| file.downcast::<NSString>().ok())
                    .map(|path| path.to_string())
                    .filter(|path| path.starts_with('/')),
            );
        }
    }
    if paths.is_empty() {
        for kind in ["code/file-list", "text/uri-list"] {
            if let Some(data) = board.dataForType(&NSString::from_str(kind)) {
                if let Ok(uris) = String::from_utf8(data.to_vec()) {
                    paths.extend(uris.lines().filter_map(file_url_path));
                }
            }
            if !paths.is_empty() {
                break;
            }
        }
    }
    paths
}

pub fn paste(app: &AppHandle) {
    let Some(main_thread) = MainThreadMarker::new() else {
        return;
    };
    if let Some(window) = app
        .get_webview_window("main")
        .filter(|window| window.is_focused().unwrap_or(false))
    {
        let paths = paths(&NSPasteboard::generalPasteboard());
        if !paths.is_empty() {
            let paths = serde_json::json!(paths);
            if window.eval(format!(
                "document.activeElement?.dispatchEvent(new CustomEvent('yade-paste-paths', {{ bubbles: true, detail: {paths} }}))"
            )).is_ok() {
                return;
            }
        }
    }
    // Сохраняем системную вставку текста через текущий responder.
    unsafe {
        NSApplication::sharedApplication(main_thread).sendAction_to_from(sel!(paste:), None, None)
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{NSPasteboardItem, NSPasteboardTypeString};
    use objc2_foundation::NSData;

    #[test]
    #[ignore = "требуется доступ к службе буфера обмена macOS"]
    fn reads_native_and_editor_file_paths_from_the_pasteboard() {
        let board = NSPasteboard::pasteboardWithUniqueName();
        let items = [
            "file:///tmp/%D1%84%D0%B0%D0%B9%D0%BB%20%23.txt",
            "file:///tmp/folder",
        ]
        .map(|url| {
            let item = NSPasteboardItem::new();
            assert!(item
                .setString_forType(&NSString::from_str(url), unsafe { NSPasteboardTypeFileURL }));
            ProtocolObject::from_retained(item)
        });
        board.clearContents();
        assert!(board.writeObjects(&NSArray::from_retained_slice(&items)));
        assert_eq!(paths(&board), ["/tmp/файл #.txt", "/tmp/folder"]);

        board.clearContents();
        let files = NSArray::from_retained_slice(&[NSString::from_str("/tmp/legacy")]);
        let kind = NSString::from_str("NSFilenamesPboardType");
        assert!(unsafe { board.setPropertyList_forType(&files, &kind) });
        assert_eq!(paths(&board), ["/tmp/legacy"]);

        board.clearContents();
        let kind = NSString::from_str("code/file-list");
        let data = NSData::with_bytes(
            b"file:///tmp/work%20tree\nhttps://localhost/not-a-file\nfile://remote/other",
        );
        assert!(board.setData_forType(Some(&data), &kind));
        assert_eq!(paths(&board), ["/tmp/work tree"]);

        board.clearContents();
        assert!(board
            .setString_forType(&NSString::from_str("file:///tmp/ordinary-text"), unsafe {
                NSPasteboardTypeString
            }));
        assert!(paths(&board).is_empty());
    }
}
