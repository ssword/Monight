//! Native macOS Smart Zoom (two-finger double tap) hook.
//!
//! WKWebView does not deliver smart-magnify to page scripts, so a local
//! NSEvent monitor on the main window catches it, emits the tap location as a
//! `smart-zoom` event and swallows the event so WebKit never applies its own
//! page magnification. macOS only delivers the event while the reader's
//! "Smart zoom" trackpad setting is on.

use serde::Serialize;

/// Tap location in webview viewport CSS pixels, top-left origin.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct SmartZoomPoint {
    pub x: f64,
    pub y: f64,
}

/// Converts a point in the webview's own coordinate space to a top-left-origin
/// viewport point. `flipped` is the view's `isFlipped` (WKWebView is flipped).
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn viewport_point(x: f64, y: f64, view_height: f64, flipped: bool) -> SmartZoomPoint {
    SmartZoomPoint {
        x,
        y: if flipped { y } else { view_height - y },
    }
}

#[cfg(target_os = "macos")]
pub fn install(app: &tauri::AppHandle) {
    use tauri::Manager;

    // Tauri builds the windows in tauri.conf.json before the setup hook runs,
    // so "main" exists here; a miss means the config changed.
    let Some(window) = app.get_webview_window("main") else {
        eprintln!("Smart Zoom hook unavailable: no \"main\" window at setup");
        return;
    };
    let handle = app.clone();
    if let Err(error) = window.with_webview(move |webview| {
        // SAFETY: `with_webview` runs this closure on the main thread with the
        // window's live WKWebView and NSWindow pointers.
        unsafe { install_monitor(handle, webview.inner(), webview.ns_window()) };
    }) {
        eprintln!("Smart Zoom hook unavailable: {error}");
    }
}

/// # Safety
/// Must run on the main thread. `webview` must point to the main window's
/// WKWebView and `ns_window` to its NSWindow, both alive for the app's run.
#[cfg(target_os = "macos")]
unsafe fn install_monitor(
    app: tauri::AppHandle,
    webview: *mut std::ffi::c_void,
    ns_window: *mut std::ffi::c_void,
) {
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSEvent, NSEventMask, NSView};
    use std::ptr::{null_mut, NonNull};
    use tauri::Emitter;

    let block = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        let Some(mtm) = MainThreadMarker::new() else {
            return event.as_ptr();
        };
        // SAFETY: AppKit passes a valid NSEvent for the duration of the call.
        let event_ref = unsafe { event.as_ref() };
        let in_main_window = event_ref.window(mtm).is_some_and(|window| {
            Retained::as_ptr(&window).cast::<std::ffi::c_void>() == ns_window.cast_const()
        });
        if !in_main_window {
            return event.as_ptr();
        }

        // SAFETY: `webview` is the main window's WKWebView (an NSView).
        let view = unsafe { &*webview.cast::<NSView>() };
        let local = view.convertPoint_fromView(event_ref.locationInWindow(), None);
        let point = viewport_point(
            local.x,
            local.y,
            view.bounds().size.height,
            view.isFlipped(),
        );
        if let Err(error) = app.emit_to("main", "smart-zoom", point) {
            eprintln!("Smart Zoom event failed: {error}");
        }
        // Swallow the event so WebKit's own page magnification never runs.
        null_mut()
    });

    // SAFETY: the block returns either the event it was given or null.
    let monitor = unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::SmartMagnify, &block)
    };
    // The monitor lives for the whole app run.
    std::mem::forget(monitor);
    std::mem::forget(block);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flipped_views_keep_their_top_left_origin() {
        assert_eq!(
            viewport_point(10.0, 20.0, 600.0, true),
            SmartZoomPoint { x: 10.0, y: 20.0 }
        );
    }

    #[test]
    fn unflipped_views_are_converted_to_a_top_left_origin() {
        assert_eq!(
            viewport_point(10.0, 20.0, 600.0, false),
            SmartZoomPoint { x: 10.0, y: 580.0 }
        );
    }
}
