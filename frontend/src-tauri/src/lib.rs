// TheDorey app shell — shared by desktop (main.rs) and mobile shells.
//
// The app is web-first: the browser build is fully self-contained (web
// storage, WebCodecs recording, direct-to-CDN media). The shell exists to
// add what a browser cannot do:
//  - fs        : real filesystem storage for podcast/recordings downloads
//                (browser builds fall back to OPFS via NativeBridgeService)
//  - dialog    : native folder/file pickers (media library locations)
//  - http      : CORS-free HTTP — catalog requests AND 3rd-party media/
//                feeds that refuse browser CORS (the webview's fetch bridge)
//  - sql       : plugin SQLite kept for compatibility; the recordings index
//                uses the rusqlite Store below
//  - shell     : ffmpeg/ffprobe availability checks + media post-processing
//  - autostart : launch-on-login toggle (desktop)
//  - tuners    : OTA TV/radio hardware control — publishes live HLS
//                playlists the webview subscribes to like any other stream
//
// The desktop app is self-contained: the IPTV/EPG, radio, podcast and RSS
// catalogs ship in the binary (or are collected by the shell), the OTA tuner
// pipeline and DVR scheduler are native, and there is no central API or Java
// client jar any more.

mod artwork_cache;
// One-file backup and restore of the box's user data (About → Connection &
// Storage). No media files and no API keys travel in the file.
mod backup;
// What the app thinks the user would have asked to record: the library's own
// taste, ranked against the stored guide (auto_record).
mod auto_record;
// The car shopper: Auto.dev's listings API, one call per search, key shell-side.
mod car_shopper;
mod car_watch;
mod car_carfax;
mod car_history;
mod car_photos;
mod car_docs;
mod car_enrich;
mod car_vision;
mod car_compare;
mod car_sticker;
mod car_analysis;
mod facebook;
// Twitch: search a channel or a game and play its videos, on the app's OWN
// client credentials (public data — no account, no sign-in). Playback stays
// Twitch's own player.
mod steam;
mod arcgis;
pub mod launcher;
pub mod usb_health;
mod twitch;
// The person's own YouTube account: OAuth on a loopback listener, the Data API
// for search, and playlist writes. Playback stays YouTube's own player.
mod youtube;
// Channels a person follows on THIS box, and the free uploads feed that says
// when one posts something new (local, per profile — no Google account needed).
mod youtube_subs;
mod commands;
// Webview-free command table: the LAN gateway dispatches through it when no
// window exists (server mode). REGENERATE with scripts/gen-command-dispatch.py
mod commands_dispatch;
mod in_app_browser;
mod streaming_window;
mod iptv_catalog;
mod iptv_epg;
// The grocery shelf: Kroger's own catalogue, read with the app's client pair.
mod grocery_history;
mod kroger;
mod live_translate;
mod mcp;
mod media;
mod media_captions;
mod stt_remote;
// AZ 511 (Arizona DOT) traffic cameras and road-weather stations for /world.
mod az511;
mod mapillary;
// The streets `/drive` has already roamed, so a corner drives again without a
// 60-140 s OpenStreetMap query (and a test context does not rebuild it).
mod drive_roads;
// The street's own board: the best score each callsign has reached in the
// room, kept in app-data so an evening survives a restart. The room feeds it
// on every tick and `/drive`'s lobby reads it through `drive_leaderboard`.
mod drive_leaderboard;
// The battle coach: `/drive`'s press hands the local model the state of the
// street and gets one short piece of advice back. Press-driven only, on the
// interactive budget, so a model turn never queues in front of the player.
mod drive_assistant;
// Aircraft at 1090 MHz: the world map's tracker, hearing the same RTL-SDR the
// tuner uses through an external decoder (readsb / dump1090).
mod adsb;
// Reading the SIGINT survey record (`scripts/sigint.py survey`) — the MCP
// `sigint` tool and the `/sigint` page both go through this module, so a signal
// that "appeared" cannot mean two different things depending on who asked.
mod sigint;
// The app's OWN MCP server (the binary re-entered with --mcp-server); public
// because main.rs dispatches to it before Tauri starts.
mod failure_analysis;
pub mod mcp_server;
// Library organizing + recording-failure defects, reached through the MCP
// server's two write tools (mcp_server.rs owns the protocol side).
mod failure_report;
mod library_organize;
mod workers;
// What the shell does after a capture fails, unprompted: diagnose, file a
// defect when the app is at fault, clear the dead capture, reschedule.
mod capture_recovery;
mod hardware_status;
mod ollama;
mod ollama_compat;
mod ollama_lan;
mod ollama_fit;
mod podcast_ai;
mod recording_ai;
mod tts;
// Radio captures → a separate library of tagged songs (never the TV
// recordings index): HD Radio PSD and ICY now-playing timelines are cut into
// per-song files with embedded tags.
mod epg;
mod feed_briefing;
#[cfg(desktop)]
mod lan_server;
mod live_psip;
mod car_vpic;
mod mail_status;
// The street's room. It has no desktop dependency (tokio and serde only), and
// it is public so `bin/room.rs` can serve a street with no window at all: a
// harness that wants to watch the ship fire or the bird dive should not have to
// start a GUI to do it.
pub mod multiplayer;
mod entities;
mod outlets;
mod factcheck;
mod music_library;
#[cfg(all(target_os = "linux", not(mobile)))]
mod native_tuner;
mod podcast_audio_cache;
mod psip;
mod radio_ota;
mod retention;
mod rss_catalog;
// When background work may run: the idle gate and the nightly stamp every
// heavy worker asks before it starts (schedule).
mod schedule;
mod sd_artwork;
mod sd_client;
mod sd_epg;
mod series_sweep;
mod upcoming_guide;
mod store;
mod stream_codec;
mod tuner;
mod vicinity_alerts;
mod weather_forecast;
mod win_tuner;

use std::sync::Arc;
use tauri::Manager;
// Only the tray's stop-a-capture handler reaches for the store through the app.
#[cfg(feature = "desktop")]
use tauri::State;
// Menu + tray exist only in the desktop build: `tray-icon` is a desktop feature
// and a headless service has no StatusNotifier host (and no window) to hang
// either from.
#[cfg(feature = "desktop")]
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
};
use tauri_plugin_sql::{Migration, MigrationKind};

pub use commands::AppState;

// ---- the host runtime ----------------------------------------------------
//
// The backend is written against ONE runtime type; WHICH runtime is a
// compile-time choice (see Cargo.toml `[features]`):
//
//   * desktop / kiosk — `tauri::Wry`: WebKitGTK or WebView2, a real window.
//   * server          — `tauri::test::MockRuntime`: Tauri's own no-op runtime.
//     Every Runtime operation exists (windows, events, IPC, plugin dispatch)
//     and does nothing, which is exactly a headless service: the LAN gateway
//     still round-trips commands and plugin calls through a webview object,
//     while no webview, display, GTK loop or Xvfb exists anywhere.
//
// `crate::AppHandle` and friends carry a default type parameter only when the
// `wry` feature is on, so no module writes `crate::AppHandle` any more — they
// take these aliases and the same source compiles for both binaries.
#[cfg(not(feature = "server"))]
pub type HostRuntime = tauri::Wry;
#[cfg(feature = "server")]
pub type HostRuntime = tauri::test::MockRuntime;

pub type AppHandle = tauri::AppHandle<HostRuntime>;
pub type App = tauri::App<HostRuntime>;
pub type Window = tauri::Window<HostRuntime>;
pub type WebviewWindow = tauri::WebviewWindow<HostRuntime>;
type Builder = tauri::Builder<HostRuntime>;

/// The shell's builder, or the headless one. `Builder::default()` is the Wry
/// runtime, which the server build does not link, so each build names its own.
fn host_builder() -> Builder {
    #[cfg(feature = "server")]
    {
        tauri::test::mock_builder()
    }
    #[cfg(not(feature = "server"))]
    {
        tauri::Builder::default()
    }
}

/// Schema of the local recording index (sqlite:thedorey.db under app-data)
/// via the sql *plugin* — kept so existing web-layer code using the plugin
/// keeps working; the rusqlite Store owns the same file for everything else.
fn recording_index_migrations() -> Vec<Migration> {
    vec![Migration {
        version: 1,
        description: "create recordings index",
        // IF NOT EXISTS: desktops that ran an earlier build created the table
        // ad-hoc from the web layer (no _sqlx_migrations bookkeeping) — the
        // plain form would fail on those and permanently break load().
        sql: "CREATE TABLE IF NOT EXISTS recordings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            file_path TEXT UNIQUE NOT NULL,
            kind TEXT NOT NULL,
            title TEXT,
            channel TEXT,
            started_at TEXT NOT NULL,
            duration_seconds INTEGER,
            size_bytes INTEGER,
            container TEXT
          );
         CREATE INDEX IF NOT EXISTS idx_recordings_started ON recordings(started_at DESC);",
        kind: MigrationKind::Up,
    }]
}

#[cfg(feature = "desktop")]
fn main_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let show = MenuItem::with_id(app, "show", "Open TheDorey", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit TheDorey", true, None::<&str>)?;
    Menu::with_items(app, &[&show, &quit])
}

/// Rebuild the tray menu with a live "Recording now" section: one stop entry
/// per active media session (radio/iptv captures; live tuner playlists are
/// excluded — they die with playback, not from the tray). Menu ids are
/// `media-stop:<session-id>`; the on_menu_event handler parses them.
#[cfg(feature = "desktop")]
fn rebuild_tray_menu(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Open TheDorey", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit TheDorey", true, None::<&str>)?;
    let mut items: Vec<MenuItem<tauri::Wry>> = vec![show];

    let actives = media::sessions().active_snapshots();
    if !actives.is_empty() {
        let header_label = if actives.len() == 1 {
            "Recording now".to_string()
        } else {
            format!("Recording now ({})", actives.len())
        };
        let header = MenuItem::with_id(app, "rec-header", &header_label, false, None::<&str>)?;
        items.push(header);
        for (id, label, started_ms) in actives {
            let mins = (crate::media::now_ms_public() - started_ms) / 60_000;
            let entry_label = format!("⏹ Stop {label} · {mins}m");
            let entry = MenuItem::with_id(
                app,
                &format!("media-stop:{id}"),
                &entry_label,
                true,
                None::<&str>,
            )?;
            items.push(entry);
        }
    }
    items.push(quit);
    let menu = Menu::with_items(
        app,
        &items
            .iter()
            .map(|i| i as &dyn tauri::menu::IsMenuItem<tauri::Wry>)
            .collect::<Vec<_>>(),
    )?;
    if let Some(tray) = app.tray_by_id("thedorey-tray") {
        tray.set_menu(Some(menu))?;
    }
    Ok(())
}

/// The shell's main window: hidden in headless service mode (a hidden window
/// still processes IPC, which is how the LAN gateway reaches the app),
/// fullscreen on a kiosk compositor, and a real exit finalizes captures so
/// ffmpeg writes its trailer before the process goes away.
///
/// DESKTOP build only. The headless service has no window to wire: its webview
/// is the runtime's no-op IPC router and the LAN gateway is its surface.
#[cfg(feature = "desktop")]
fn wire_window(app: &App, quit_store: Arc<store::Store>) {
    let window = app.get_webview_window("main").expect("main window");
    if headless_mode() {
        let _ = window.hide();
        eprintln!("[app] headless service mode: window hidden, tray disabled");
    }
    if kiosk_mode() {
        // The compositor's only client: fill the output. cage already
        // maximizes, but asking keeps the app's own fullscreen state (and its
        // chrome) in step with the screen, and a no-op compositor simply
        // ignores it.
        let _ = window.set_fullscreen(true);
        let _ = window.set_focus();
        eprintln!("[app] kiosk mode: fullscreen on the compositor, tray disabled");
    }
    let handle = app.handle().clone();
    window.on_window_event(move |event| {
        // Real exit (tray Quit): finalize media sessions so ffmpeg writes its
        // trailer before the process goes away.
        if let tauri::WindowEvent::Destroyed = event {
            media::sessions().stop_all(&quit_store, &handle);
        }
        // Close → hide to tray (recordings keep running). The tray menu's Quit
        // is the real exit. Hiding/showing rebuilds the menu so the
        // Recording-now section is always fresh.
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            if let Some(win) = handle.get_webview_window("main") {
                let _ = win.hide();
            }
            let _ = rebuild_tray_menu(&handle);
        }
        if let tauri::WindowEvent::Focused { .. } = event {
            // Returning to the app invalidates the session list a menu rebuild
            // captured; refresh on next reveal instead.
            let _ = rebuild_tray_menu(&handle);
        }
    });
}

/// Window-hidden mode for the DESKTOP binary (`THEDOREY_HEADLESS=1`): the app
/// keeps serving the LAN gateway on :8780 with its window hidden and the tray
/// skipped (a failed tray build aborts setup, and there is no host for one on a
/// bare Xvfb display).
///
/// This is the legacy way to run a display-less box with the desktop build; the
/// shipped headless service does not need it at all —
/// systemd/thedorey-headless.service runs `thedorey-server`, which is the same
/// backend on Tauri's no-op runtime: no webview, no display, no Xvfb, nothing
/// to hide (`cfg!(feature = "server")`).
#[cfg(desktop)]
fn headless_mode() -> bool {
    std::env::var("THEDOREY_HEADLESS").as_deref() == Ok("1")
}

/// Kiosk display mode (`THEDOREY_KIOSK=1`): the app IS the screen — a single
/// fullscreen window on a bare compositor (cage) with no desktop session and
/// no StatusNotifier host, so the tray is skipped for the same reason headless
/// skips it (a failed tray build aborts setup). The difference from headless
/// is the window: kiosk shows it, fullscreen, and never hides it. Everything
/// else — LAN gateway on :8780, recordings, tuners — runs exactly as usual.
#[cfg(desktop)]
fn kiosk_mode() -> bool {
    std::env::var("THEDOREY_KIOSK").as_deref() == Ok("1")
}

/// One instance at a time: a desktop launch while the headless service runs
/// (or vice versa) must not double-bind the LAN gateway or let two reapers
/// fight over the tuners' rtl_fm children. The second process exits at plugin
/// init; the first surfaces its window — unless it has nothing to surface.
#[cfg(desktop)]
fn single_instance(builder: Builder) -> Builder {
    builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if !headless_mode() && has_screen(app) {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }
    }))
}

#[cfg(not(desktop))]
fn single_instance(builder: Builder) -> Builder {
    builder
}

/// Everything both binaries share: the plugins, the startup work and the
/// command table. A LAN browser and the desktop UI call the same commands.
fn configure(builder: Builder) -> Builder {
    builder
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:thedorey.db", recording_index_migrations())
                .build(),
        )
        .setup(setup)
        .invoke_handler(tauri::generate_handler![
            commands::lan_candidates,
            commands::local_asset_base,
            commands::multiplayer_endpoint,
                        commands::drive_leaderboard,
            commands::drive_assistant,
            commands::tuner_available,
            commands::tuner_setup,
            commands::stt_status,
            commands::stt_whisper_install,
            commands::stt_url_get,
            commands::stt_url_set,
            commands::stt_transcribe_audio,
            commands::ollama_status,
            commands::ollama_crash_log,
            commands::ollama_model_fit,
            commands::ollama_model_get,
            commands::ollama_model_set,
            commands::ollama_url_get,
            commands::ollama_url_set,
            commands::ollama_fallback_get,
            commands::ollama_fallback_set,
            commands::ollama_task_model_set,
            commands::ollama_model_unify,
            commands::ollama_lan_status,
            commands::artwork_cache_get,
            commands::artwork_cache_stats,
            commands::recovery_repair_log,
            commands::freed_views_clear,
            commands::deploy_cuts,
            commands::deploy_versions,
            commands::sigint_surveys,
            commands::az511_status,
            commands::az511_key_set,
            commands::az511_cameras,
            commands::az511_weather,
            commands::az511_events,
            commands::az511_signs,
            commands::az511_alerts,
            commands::az511_trips_get,
            commands::az511_trips_set,
            commands::drive_roads_get,
            commands::drive_roads_set,
            commands::az511_route,
            commands::mapillary_status,
            commands::mapillary_token_set,
            commands::mapillary_client_set,
            commands::mapillary_images,
            commands::mapillary_sequence,
            commands::adsb_status,
            commands::adsb_start,
            commands::adsb_stop,
            commands::adsb_aircraft,
            commands::car_search,
            commands::car_key_get,
            commands::car_key_set,
            commands::kroger_status,
            commands::kroger_credentials_set,
            commands::kroger_locations,
            commands::kroger_products,
            commands::kroger_product_detail,
            commands::grocery_purchases,
            commands::grocery_store_adopt,
            commands::grocery_purchase_import,
            commands::grocery_purchase_export,
            commands::grocery_deal_watch,
            commands::grocery_deal_status,
            commands::grocery_deals_set,
            commands::grocery_receipt_import,
            commands::grocery_repair_names,
      commands::kroger_cart_status,
      commands::kroger_cart_begin,
      commands::kroger_cart_add,
      commands::kroger_cart_sign_out,
            commands::car_search_save,
            commands::car_saved_list,
            commands::car_saved_delete,
            commands::car_vpic_makes,
            commands::car_vpic_models,
            commands::car_watch_list,
            commands::car_watch_save,
            commands::car_watch_delete,
            commands::car_watch_listings,
            commands::car_favorite_set,
            commands::car_favorites_list,
            commands::car_watch_run,
            commands::car_watch_ack,
            commands::car_watch_health,
            commands::facebook_status,
            commands::facebook_begin,
            commands::facebook_verify,
            commands::facebook_app_set,
            commands::facebook_sign_in,
            commands::facebook_sign_out,
            commands::youtube_status,
            commands::youtube_client_set,
            commands::youtube_begin,
            commands::youtube_sign_out,
            commands::youtube_search,
            commands::youtube_playlists,
            commands::youtube_playlist_create,
            commands::youtube_playlist_add,
            commands::youtube_playlist_plan,
            // The ANONYMOUS half: an API key searches with no Google account,
            // and what somebody asked for and played is kept on this box.
            commands::youtube_key_set,
            commands::youtube_history,
            commands::youtube_history_clear,
            commands::youtube_history_forget,
            commands::youtube_watch,
            commands::youtube_save,
            commands::youtube_categories,
            commands::youtube_browse,
            commands::youtube_channel_episodes,
            commands::youtube_episode_analyse,
            commands::youtube_episode_analysis,
            commands::youtube_episode_transcribe,
            commands::youtube_subscriptions,
            commands::youtube_subscribe,
            commands::youtube_channel_resolve,
            commands::youtube_unsubscribe,
            commands::youtube_channel_videos,
            commands::youtube_subscriptions_check,
            commands::twitch_status,
            commands::twitch_client_set,
            commands::twitch_device_begin,
            commands::twitch_device_poll,
            commands::twitch_sign_out,
            commands::twitch_search_channels,
            commands::twitch_search_categories,
            commands::twitch_videos,
            commands::twitch_games,
            commands::twitch_top_games,
            commands::twitch_game_stream,
            commands::twitch_follows,
            commands::twitch_follow,
            commands::twitch_unfollow,
            commands::twitch_follows_live,
            // The optional Esri 3D scene on /world. Its key reaches the PAGE
            // because Esri's SDK runs there — the one credential here that
            // does — so About only ever draws whether one is stored.
            commands::arcgis_key_get,
            commands::arcgis_key_for_scene,
            commands::arcgis_key_set,
            commands::steam_key_get,
            commands::steam_key_set,
            commands::steam_game,
            commands::steam_library,
            commands::steam_news,
            commands::steam_openid_begin,
            commands::steam_account,
            commands::steam_sign_out,
            // A desktop game client this box may start (an allowlist, never a
            // page-supplied command) — and close again, because a kiosk's
            // compositor has no Alt-Tab.
            commands::desktop_apps,
            commands::desktop_app_launch,
            commands::desktop_app_stop,
            commands::car_watch_reapply,
            commands::car_specs,
            commands::car_carfax_fetch,
            commands::car_sticker_fetch,
            commands::car_history_get,
            commands::car_history_fetch,
            commands::car_history_key_get,
            commands::car_history_key_set,
            commands::car_photo_get,
            commands::car_photo_data,
            commands::car_photo_fetch,
            commands::car_photo_fetch_all,
            commands::car_photos_backfill,
            commands::car_photos_progress,
            // The documents a person BRINGS (CARFAX report, window sticker) and
            // what their text plus the pictures establish, which a listing never
            // carries: body style, cab, engine, adaptive cruise, leather, CarPlay.
            commands::car_docs_get,
            commands::car_docs_attach,
            commands::car_docs_attach_many,
            commands::car_docs_import,
            commands::car_docs_delete,
            commands::car_enrich_get,
            commands::car_enrich_get_many,
            commands::car_enrich_run,
            commands::car_enrich_running,
            commands::car_vision_get,
            commands::car_vision_run,
            commands::car_vision_backfill,
            commands::car_vision_progress,
            commands::car_compare,
            commands::car_analysis_get,
            commands::car_analysis_run,
            commands::deploy_cut_captures,
            commands::hardware_status,
            commands::mail_status,
            commands::av_status,
            commands::system_status,
            commands::usb_health,
            commands::dongle_reset,
            commands::schedule_status,
            commands::artwork_cache_clear,
            commands::backup_create,
            commands::backup_restore,
            commands::podcast_audio_cached,
            commands::podcast_audio_cache,
            commands::ollama_pull_model,
            commands::ollama_pulling,
            commands::recording_failure_diagnosis,
            commands::recording_transcript_cues,
            commands::recording_transcript_source,
            commands::recording_deploy_cut,
            commands::recording_transcript_language,
            commands::recording_transcript_retry,
            commands::caption_language,
            commands::caption_language_set,
            commands::iptv_capture_cap,
            commands::iptv_capture_cap_set,
            commands::iptv_host_cap,
            commands::iptv_host_cap_set,
            commands::radio_buffer,
            commands::radio_buffer_set,
            commands::artwork_cache_limits,
            commands::artwork_cache_limits_set,
            commands::podcast_audio_limits,
            commands::podcast_audio_limits_set,
            commands::live_lease,
            commands::live_lease_set,
            commands::stt_settings,
            commands::stt_settings_set,
            commands::ota_options,
            commands::ota_options_set,
            commands::workers,
            commands::workers_set,
            commands::tts_speak,
            commands::tts_stop,
            commands::tts_voices,
            commands::ollama_voice_intent,
            commands::recordings_similar,
            commands::ollama_transcript_task,
            commands::ollama_ask_context,
            commands::ollama_summarize_recording,
            commands::ollama_analyze_recording,
            commands::ollama_diagnose_recording,
            commands::ollama_recording_metadata,
            commands::recording_ai_meta_load,
            commands::ollama_transcript_search,
            commands::ollama_recording_thumbnail,
            commands::recording_thumbnail_load,
            commands::mcp_servers_load,
            commands::mcp_servers_save,
            commands::mcp_server_discover,
            commands::mcp_builtin_server,
            commands::ollama_mcp_chat,
            commands::rss_catalog_feeds,
            commands::rss_catalog_categories,
            commands::vicinity_alerts,
            commands::weather_forecast,
            commands::iptv_catalog_countries,
            commands::iptv_catalog_stations,
            commands::iptv_catalog_stations_by_ids,
            commands::iptv_catalog_refresh,
            commands::iptv_epg_refresh,
            commands::iptv_epg_timeline,
            commands::iptv_epg_coverage,
            commands::iptv_epg_availability,
            commands::iptv_epg_candidates,
            commands::iptv_epg_map_set,
            commands::iptv_epg_show_art,
            commands::iptv_epg_forget,
            commands::iptv_epg_last_refresh,
            commands::upcoming_guide,
            commands::radio_subscriptions_list,
            commands::radio_subscription_save,
            commands::radio_subscription_remove,
            commands::win_tuner_available,
            commands::win_tuner_start,
            commands::win_tuner_stop,
            commands::recording_dir,
            commands::recordings_disk_space,
            commands::grant_recording_dir,
            commands::reset_recording_dir,
            commands::recordings_list,
            commands::library_organize,
            commands::library_organize_auto,
            commands::library_organize_auto_set,
            commands::library_organize_auto_run,
            commands::auto_record_status,
            commands::auto_record_mode_set,
            commands::auto_record_run,
            commands::auto_record_accept,
            commands::auto_record_dismiss,
            commands::music_tracks_list,            commands::music_lyrics_get,
            commands::music_lyrics_run,
            commands::music_ads_get,               commands::music_ads_set,
        commands::entities_list,
        commands::entity_briefing,
        commands::entity_movers,
        commands::entity_dossier,
        commands::entity_aliases_list,
        commands::entity_alias_set,
        commands::entity_categories,
        commands::entity_category_set,
        commands::entity_extraction_get,
        commands::entities_stall_reset,
        commands::entities_stall_report,
        commands::entity_extraction_set,
        commands::outlet_profiles_list,
        commands::outlet_rate,
        commands::outlet_sources,
        commands::claim_checks_get,
        commands::claim_check_summary,
        commands::claim_checks_list,
        commands::claim_check_run,
        commands::source_analysis_get,
        commands::source_analysis_by_link,
            commands::music_track_metadata_set,
            commands::music_playlists_list,
            commands::music_playlist_create,
            commands::music_playlist_delete,
            commands::music_playlist_track_set,
            commands::music_library_scan,
            commands::music_library_organize,
            commands::capture_recovery_run,
            commands::recordings_reconcile,
            commands::recording_delete,
            commands::recording_poster_frame,
            commands::radio_record_start,
            commands::iptv_timeshift_start,
            commands::tuner_caption_url,
            commands::tuner_caption_translate,
            commands::tuner_live_start,
            commands::tuner_playlist_url,
            commands::tuner_list,
            commands::tuner_channels_list,
            commands::tuner_scan_run,
            commands::tuner_scan_status,
            commands::tuner_scan_cancel,
            commands::tuner_epg_fetch,
            commands::tuner_live_psip,
            commands::sd_epg_status,
            commands::sd_epg_fetch,
            commands::sd_epg_stations,
            commands::sd_epg_program_detail,
            commands::sd_epg_program_search,
            commands::sd_epg_program_airing,
            commands::sd_artwork_status,
            commands::sd_grab_status,
            commands::sd_link_account,
            commands::sd_grab_now,
            commands::recording_sd_meta_load,
            commands::recording_sd_meta_save,
            commands::recording_sd_meta_load_many,
            commands::tuner_epg_status,
            commands::media_session_alive,
            commands::media_health,
            commands::wiki_cache_get,
            commands::wiki_cache_put,
            commands::favorites_list,
            commands::favorite_set,
            commands::iptv_favorites_set_many,
            commands::favorites_replace,
            commands::radio_ota_dongle_state,
            commands::radio_ota_scan_run,
            commands::radio_ota_scan_status,
            commands::radio_ota_scan_cancel,
            commands::radio_ota_stations_list,
            commands::radio_ota_hd_subchannels,
            commands::radio_ota_station_rename,
            commands::radio_ota_station_lang_set,
            commands::radio_internet_ts_start,
            commands::iptv_ts_start,
            commands::iptv_stream_codecs,
            commands::iptv_stream_codecs_probe,
            commands::radio_ota_station_delete,
            commands::radio_ota_logos_all,
            commands::radio_ota_station_logo_set,
            commands::radio_ota_live_start,
            commands::radio_ota_hd_live_start,
            commands::radio_ota_live_playlist_url,
            commands::radio_caption_url,
            commands::radio_ota_record_start,
            commands::radio_ota_live_record_start,
            commands::radio_internet_st_start,
            commands::radio_ota_hd_record_start,
            commands::radio_recording_transcript,
            commands::recording_transcribe,
            commands::radio_transcript_search,
            commands::media_stop,
            commands::media_keepalive,
            commands::station_mappings_list,
            commands::station_mapping_put,
            commands::station_mapping_delete,
            commands::profiles_list,
            commands::profile_create,
            commands::profile_update,
            commands::profile_delete,
            commands::podcasts_list,
            commands::podcast_sub,
            commands::podcast_unsub,
            commands::feeds_list,
            commands::feed_sub,
            commands::feed_unsub,
            commands::feed_mark_read,
            commands::feed_record_latest,
            commands::feed_briefing_status,
            commands::feed_briefing_locale_set,
            commands::feed_briefing_refresh,
            commands::feed_briefing_narrate,
            commands::feed_summaries,
            commands::feed_summary_refresh,
            commands::feed_articles_list,
            commands::feed_articles_refresh,
            commands::feed_retention_get,
            commands::feed_retention_set,
            commands::tts_rate_get,
            commands::tts_rate_pref_set,
            commands::tts_voice_pref_set,
            commands::podcast_ai_episodes,
            commands::podcast_ai_progress,
            commands::podcast_keep_episodes,
            commands::podcast_keep_episodes_set,
            commands::podcast_keep_override_set,
            commands::podcast_ai_trim_feed,
            commands::podcast_ai_refresh,
            commands::podcast_ai_request,
            commands::open_app_window,
            commands::open_external_url,
            commands::in_app_browser_open,
            commands::in_app_browser_nav,
            commands::streaming_window_open,
            commands::streaming_window_close,
            commands::dvr_schedules_list,
            commands::dvr_schedule_create,
            commands::dvr_schedule_set_status,
            commands::dvr_schedule_delete,
            commands::dvr_schedule_stop_capture,
            commands::dvr_series_list,
            commands::dvr_series_enable,
            commands::dvr_series_set_enabled,
            commands::dvr_series_delete,
            commands::dvr_series_sweep,
            commands::dvr_series_sweep_state,
            commands::remote_key,
            commands::play_recording_on_screen,
            commands::app_navigate,
            commands::app_control_playback,
            commands::play_music_on_screen,
            commands::lan_remote_url,
        ])
}

/// Does this process own a screen the app is actually SHOWN on?
///
/// The server build has a webview object (it is the IPC router the LAN bridge
/// dispatches through) but nothing renders it, so a command that would press a
/// button on the host's display or put a capture on it has nothing to act on —
/// and answering Ok would make the caller look broken instead.
pub(crate) fn has_screen(app: &AppHandle) -> bool {
    !cfg!(feature = "server") && !app.webview_windows().is_empty()
}

#[cfg(desktop)]
fn lan_viewers() -> bool {
    lan_server::has_clients()
}

#[cfg(not(desktop))]
fn lan_viewers() -> bool {
    false
}

/// Somewhere for the app to be SEEN: this process's own window, or a browser
/// connected to the LAN gateway.
///
/// A headless service has no window, but on a browser kiosk its gateway's client
/// IS the screen on the TV — a phone remote pressing buttons and "play this
/// recording" both mean something there. Only when neither exists does a caller
/// have to be told there is no screen.
pub(crate) fn has_viewer(app: &AppHandle) -> bool {
    has_screen(app) || lan_viewers()
}

/// Start the app. Which runtime this produces depends on the build: the shell
/// (a real window) or the headless service (`thedorey-server`).
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    configure(single_instance(host_builder()))
        .run(tauri::generate_context!())
        .expect("error while running TheDorey application");
}

/// Entry point shared by BOTH binaries.
///
/// The app hosts MCP servers by spawning children; its OWN server is the same
/// binary re-entered here, so the built-in tools need no separate install
/// (About → MCP tools adds it with the app's own path). This must run BEFORE
/// Tauri initializes: a second window/engine is exactly what a stdio server
/// must not start.
pub fn main_entry() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|arg| arg == mcp_server::FLAG) {
        if let Err(e) = mcp_server::run_from_args(&args) {
            eprintln!("[mcp-server] {e}");
            std::process::exit(1);
        }
        return;
    }
    #[cfg(all(target_os = "windows", feature = "desktop"))]
    if !headless_mode() {
        // Chromium normally probes Dawn adapters 120 s after startup. That
        // stalls the GPU queue during a drive. Request the probe before play
        // and preserve Wry's defaults and any existing WebView2 arguments.
        const KEY: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
        const FLAG: &str = "--collect-dawn-info-eagerly";
        let mut args = std::env::var_os(KEY).unwrap_or_default();
        if !args.to_string_lossy().split_whitespace().any(|s| s == FLAG) {
            if !args.is_empty() {
                args.push(" ");
            }
            args.push(FLAG);
            std::env::set_var(KEY, args);
        }
    }
    run()
}

fn setup(app: &mut App) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(desktop)]
    {
        // One line of renderer provenance at startup: when playback
        // or rendering looks sluggish, "accelerated (dmabuf)" vs a
        // software path is the first question — see media_health
        // (About → Media health) for the same value at runtime. The
        // server build has no renderer to describe.
        if !headless_mode() && cfg!(feature = "desktop") {
            eprintln!("[app] webview renderer: {}", commands::webview_gpu_state());
        }
        app.handle().plugin(tauri_plugin_shell::init())?;
        app.handle().plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))?;
        app.handle().plugin(tauri_plugin_notification::init())?;
        // Auto-update: signed NSIS swap on Windows; on Linux the
        // updater metadata backs a version check + download prompt
        // (see the web layer's AppUpdateService).
        app.handle()
            .plugin(tauri_plugin_updater::Builder::new().build())?;
        app.handle().plugin(tauri_plugin_process::init())?;

        // The recordings directory defaults to ~/Music/thedorey-recordings;
        // create it and scope it for fs access + the asset protocol
        // (playback of the recorded files) before any webview code runs.
        let dir = commands::current_recording_dir(app.handle());
        commands::scope_recording_dir(app.handle(), &dir);

        // Third-party artwork (station logos, podcast art, posters) is
        // cached on disk so a restart or a LAN page load does not
        // re-download every image; the webview reads it over the asset
        // protocol, which needs this scope before the first <img>.
        if let Ok(art_dir) = artwork_cache::dir(app.handle()) {
            artwork_cache::scope_asset(app.handle(), &art_dir);
        }
        // Playback audio cached for offline re-listening is read the
        // same way (an `<audio>` pointed at an asset:// URL).
        if let Ok(audio_dir) = podcast_audio_cache::dir(app.handle()) {
            podcast_audio_cache::scope_asset(app.handle(), &audio_dir);
        }
        // The seller's pictures a watch keeps are drawn as row thumbnails, so
        // the asset protocol needs this scope before the first <img>.
        if let Ok(data_dir) = app.path().app_data_dir() {
            car_photos::scope_asset(app.handle(), &car_photos::dir(&data_dir));
        }

        // ---- rusqlite Store (DVR, favorites, subscriptions, prefs) ----
        let db_path = app.path().app_data_dir()?.join("thedorey.db");
        let store = Arc::new(store::Store::open(&db_path)?);
        tuner::set_cache_dir(app.path().app_data_dir()?);

        // Restore the About screen's model choice before any AI task
        // runs, so every call in this launch uses the picked model.
        if let Ok(Some(model)) = store.pref_get("ollama_model") {
            crate::ollama::set_preferred_model(Some(&model));
        }
        // The Ollama HOST too: a headless box keeps using the desktop's
        // GPU across restarts. A stored value that no longer validates
        // is ignored (env/default apply) instead of breaking every AI
        // call in this launch.
        if let Ok(Some(host)) = store.pref_get("ollama_host") {
            if let Err(e) = crate::ollama::set_base_url(Some(&host)) {
                eprintln!("[ollama] ignoring stored host '{host}': {e}");
            }
        }
        // A second host for when the primary cannot answer a socket at all —
        // a sleeping desktop or a stopped server otherwise costs every AI
        // pipeline its whole budget before anything reports the outage.
        if let Ok(Some(host)) = store.pref_get(crate::commands::OLLAMA_FALLBACK_HOST_PREF) {
            if let Err(e) = crate::ollama::set_fallback_url(Some(&host)) {
                eprintln!("[ollama] ignoring stored fallback host '{host}': {e}");
            }
        }
        // Caption language: read at startup, because the capture
        // watcher decodes captions without holding the store.
        if let Ok(Some(lang)) = store.pref_get("caption_language") {
            media::set_caption_language(&lang);
        }
        // Spoken-word rate: About's choice, restored here because the briefing
        // narration runs with no webview open (the assistant's own answers read
        // the same process-wide value).
        if let Ok(Some(raw)) = store.pref_get(crate::tts::RATE_PREF) {
            crate::tts::set_rate(raw.trim().parse::<u32>().ok());
        }
        if let Ok(Some(raw)) = store.pref_get("iptv_capture_cap") {
            media::set_iptv_capture_cap_override(raw.trim().parse::<usize>().ok());
        }
        // The per-PROVIDER bound and the radio rewind window: restored here for
        // the same reason the total cap is — the DVR engine and the media
        // registry start before any UI could press a button.
        if let Ok(Some(raw)) = store.pref_get("iptv_host_capture_cap") {
            media::set_host_capture_cap_override(raw.trim().parse::<usize>().ok());
        }
        if let Ok(Some(raw)) = store.pref_get("radio_buffer_min") {
            media::set_radio_buffer_min(raw.trim().parse::<i64>().ok());
        }
        // The two disk caches, the live-view lease and whisper's own settings
        // are all read from a background thread (the cache sweepers, the lease
        // janitor, every STT spawn), so they are restored here as well — a
        // restart must not quietly undo a choice made in About.
        commands::restore_cache_and_media_limits(&store);
        // Speech-to-text host: restored before any transcription can
        // run, so a headless box keeps using the GPU machine's model
        // across restarts. An unusable value is dropped (env/default
        // apply) instead of breaking every transcript.
        if let Ok(Some(host)) = store.pref_get("stt_host") {
            if let Err(e) = crate::stt_remote::set_url(Some(&host)) {
                eprintln!("[stt] ignoring stored host '{host}': {e}");
            }
        }
        // Per-task pins (About's routing rows) narrow that choice for
        // individual jobs; restore them before anything asks for a
        // model, or the first call would use the wrong one. The four TEXT
        // jobs share one choice on the panel now, so a legacy split between
        // them is collapsed here (one model across all four stays) instead of
        // surviving as a hidden second model load.
        crate::ollama::set_task_pins(commands::take_stored_task_pins(&store));
        // A model this machine proved too slow stays marked across a restart
        // (this app restarts for every deploy), so a fresh launch does not pay
        // the whole budget on it a second time.
        crate::ollama::set_too_slow_file(app.path().app_data_dir()?.join("ollama-too-slow.json"));
        // What a switch COSTS, measured by Ollama on a real turn and kept
        // across restarts — About asks the question right after a deploy
        // restarted the app, which is exactly when memory-only data is gone.
        crate::ollama::set_load_times_file(app.path().app_data_dir()?.join("ollama-load-times.json"));
        // The street's own board (best score per callsign) lives beside the
        // other page records, so a room's evenings survive a restart.
        crate::drive_leaderboard::set_file(
            app.path().app_data_dir()?.join("drive-leaderboard.json"),
        );

        // Artwork already downloaded once must not be re-fetched on the
        // next launch; warm the lineups in the background so the first
        // visit shows logos from disk.
        commands::spawn_artwork_warmup(app.handle().clone(), store.clone());

        // Recording retention: evict old captures per prefs before
        // they fill the disk (first pass ~2 min after startup, then
        // every 6 h). Never touches running captures or session
        // work dirs.
        retention::spawn_background_sweeper(store.clone(), dir.clone());

        // A recording with no artwork anywhere (no Schedules Direct
        // art, no guide icon) gets a poster frame from itself — in the
        // background, so the grid never has to extract it on demand.
        commands::spawn_poster_sweeper(store.clone());

        // The background gate's own record, and the bell for work that has
        // waited a whole day for a quiet box (About reads the same record).
        schedule::spawn_watchdog(app.handle().clone(), store.clone());

        // "Coming up" reads the whole 30-day guide on its first visit. That
        // scan is the feature's only slow part, so it is paid here, 20 s after
        // launch, and kept fresh afterwards — the page opens on a built
        // window, and its 7/14-day views are slices of the same one.
        upcoming_guide::spawn_warmer(app.handle().clone(), store.clone());

        // An enabled series rule books its own airings. The IPTV viewer's own
        // sweep only runs while that page is open, so a rule nothing else
        // touches would never be honoured.
        series_sweep::spawn_worker(app.handle().clone(), store.clone());

        // Which lineup streams this engine cannot decode, probed ahead of
        // time so the IPTV grid can say "MPEG-2 → H.264" before the first
        // viewer waits through the conversion. Favourites only, first pass
        // 90 s after launch, then every 12 h; THEDOREY_STREAM_CODECS=0
        // disables it.
        stream_codec::spawn_worker(
            store.clone(),
            app.path().app_data_dir()?,
            app.handle().clone(),
        );

        // The SDR's USB link fails in a way this app cannot fix — the port
        // refuses to re-enable the device, and the tracker then reads `dongle:
        // absent` — but nothing told a person when it came BACK, which is the
        // fact that decides between pressing Start and re-seating the cable.
        // A sysfs read a minute is cheap; the bell is the news.
        adsb::spawn_usb_watcher(app.handle().clone());

        // A live view whose client vanished (a closed browser tab, a crashed
        // page) used to keep its ffmpeg/tuner/dir until the next restart: the
        // player proves it is still watching with `media_keepalive`, and a
        // session nobody has beated for a few minutes is stopped. What it
        // freed is restored from the previous run FIRST — the restart that
        // follows a freed view is exactly when someone asks about it.
        media::init_freed_view_log(&app.path().app_data_dir()?);
        // The forecast's last good read: a refusal after a restart replays it,
        // aged, instead of drawing nothing.
        crate::weather_forecast::init_cache_dir(app.path().app_data_dir()?);
        media::spawn_lease_janitor(store.clone(), app.handle().clone());

        // Ephemeral live-session dirs (live TV / radio HLS buffers) are
        // removed when a session STOPS, so the only ones still on disk came
        // from a previous process (a deploy restart, a crash, the OOM
        // killer) — and nothing else sweeps them, because retention skips
        // every `-media-` scratch dir. Reclaim them before anything tunes.
        media::sweep_abandoned_session_dirs(&dir);

        // Reconcile the recordings library with the directory: a
        // capture whose process died (kill, crash, power loss) was
        // never indexed by its finishing watcher — without this the
        // file exists on disk but never shows in the recordings
        // view. Idempotent; also exposed as a command for manual
        // refreshes.
        match media::reconcile_recordings(&store, &dir) {
            Ok(0) => {}
            Ok(n) => eprintln!("[recordings] reconciled {n} unindexed file(s) from disk"),
            Err(e) => eprintln!("[recordings] reconcile failed: {e}"),
        }

        // Remux fragmented captures into seekable MP4s with a
        // duration. Background: remuxing multi-GB files takes a
        // while, and nothing is recording yet at startup.
        {
            let (store, dir) = (store.clone(), dir.clone());
            std::thread::spawn(move || {
                let n = media::finalize_recordings(&store, &dir);
                if n > 0 {
                    eprintln!("[recordings] finalized {n} fragmented capture(s)");
                }
                // Backfill whisper transcripts for radio captures
                // that never got one (watcher died mid-run, or
                // whisper installed later). AFTER the remux pass so
                // it reads settled seekable files.
                media::backfill_radio_transcripts(&store, &dir);
                // Video captures predating caption transcripts get
                // theirs here (captions only — no whisper, no model),
                // a few per launch on one thread.
                media::backfill_caption_transcripts(&store, &dir);
                // And caption transcripts decoded before the CEA-608
                // residue was stripped get tidied (pure text, every
                // launch, no-op once clean).
                let tidied = media::clean_caption_transcripts(&dir);
                if tidied > 0 {
                    eprintln!("[media] cleaned {tidied} caption transcript(s)");
                }
            });
        }

        // Automatic post-processing: every finished capture gets its
        // transcript, AI tags, summary, analysis and (video) thumbnail
        // with no button pressed — the library only displays them.
        recording_ai::spawn_engine(store.clone(), dir.clone(), app.handle().clone());

        // Radio captures become songs: a separate music library of
        // tagged per-song files cut at each broadcast metadata change
        // (fills in the background, first pass 90 s after launch).
        music_library::spawn_worker(store.clone(), dir.clone(), app.handle().clone());
        entities::spawn_worker(store.clone(), app.handle().clone());
        outlets::spawn_worker(store.clone(), app.handle().clone());
        factcheck::spawn_worker(store.clone(), app.handle().clone());

        // Failed captures recover themselves: diagnose, file a defect
        // when the evidence blames the recorder, clear the dead
        // capture and put the show's next airing back on the schedule
        // (capture_recovery). THEDOREY_CAPTURE_RECOVERY=0 disables it.
        capture_recovery::spawn_worker(
            store.clone(),
            dir.clone(),
            app.path().app_data_dir()?,
            app.handle().clone(),
        );

        // The recordings library tidies itself: a read-only survey
        // every six hours, and a consolidation only when the user
        // opted in (the `library_organize_auto` pref).
        // THEDOREY_LIBRARY_ORGANIZE=0 disables the worker.
        library_organize::spawn_worker(
            store.clone(),
            dir.clone(),
            app.path().app_data_dir()?,
            app.handle().clone(),
        );

        // And the DVR suggests what the library says the user watches:
        // `off` by default, `suggest` waits for a press, `auto` books
        // the strongest few. THEDOREY_AUTO_RECORD=0 disables it.
        auto_record::spawn_worker(
            store.clone(),
            dir.clone(),
            app.path().app_data_dir()?,
            app.handle().clone(),
        );

        // And the car shopper's watches keep looking: one Auto.dev call per
        // watch every few hours (shared with the page's daily budget), every
        // listing stored locally, and a bell when one is new.
        // THEDOREY_CAR_WATCH=0 disables the worker.
        car_watch::spawn_worker(
            store.clone(),
            app.path().app_data_dir()?,
            app.handle().clone(),
        );

        // What the grocery history says is bought often is priced in the
        // background, at the store that sold it, and a bell rings when the
        // shelf is under what was paid. THEDOREY_GROCERY_DEALS=0 disables it,
        // THEDOREY_GROCERY_DEAL_HOURS (default 6) paces it.
        grocery_history::spawn_worker(
            store.clone(),
            app.path().app_data_dir()?,
            app.handle().clone(),
        );

        // And each stored car becomes a PROFILE the local model reads: is this
        // one worth a drive? One car per pass, minutes apart, built only from
        // the facts the box holds.
        // THEDOREY_CAR_ANALYSIS=0 disables the worker.
        car_analysis::spawn_worker(
            store.clone(),
            app.path().app_data_dir()?,
            app.handle().clone(),
        );

        // ---- media sessions (radio/timeshift captures) ----

        // ---- native DVR engine ----
        // Scheduled recordings (dvr_schedules) execute HERE, in the
        // shell: a background thread polls the store and starts
        // native captures at window start; the capture watcher stops
        // them at window end and finalizes the rows. No browser
        // needs to be open — a page reload/close no longer kills a
        // recording or turns it into "missed". The web layer keeps
        // the UI (schedule creation + status display) and still
        // records by itself only where the shell is absent.
        media::set_app_handle_for_background(app.handle().clone());
        media::DvrEngine::spawn(store.clone());

        // Native Schedules Direct capture: launch catch-up + hourly
        // staleness checks (in-app scheduling, no OS task). The
        // thread emits `sd://grab` phase events through the handle.
        sd_client::set_app_handle_for_background(app.handle().clone());
        sd_client::spawn_scheduler();
        // Show artwork for the Coming up grid: one poster per programme in
        // the built guide window, fetched in-app into the SD-artwork sidecar
        // (the old external cron never ran on the media box).
        sd_artwork::spawn_scheduler();

        // Subscribed RSS feeds → local article store, then one Ollama
        // briefing per provider category (the home page's "Today's
        // briefing"). Shell-side so summaries keep arriving with no
        // RSS page open; Ollama down just defers the summaries.
        feed_briefing::spawn_scheduler(store.clone(), app.handle().clone());

        // Model backfill: a task with no installed model downloads its
        // recommended fit (at most two per launch, one at a time).
        ollama_fit::spawn_bootstrap();

        // And keep the text model RESIDENT: on a box that holds one model at a
        // time, the load is the wait a person hears on the first question.
        ollama::spawn_warmup();

        // Subscribed podcasts: newest episodes downloaded locally,
        // transcribed by the embedded whisper batch and summarized by
        // the local model. One episode per stage per tick keeps the
        // CPU modal work in the background.
        podcast_ai::spawn_scheduler(store.clone(), app.handle().clone());

        // Followed YouTube channels: the public uploads feed, polled for every
        // profile that follows something. No key and no quota — the FREE feed is
        // what makes "tell me when they post" affordable on a box that also
        // spends its Data API allowance on searches.
        youtube_subs::spawn_worker(store.clone(), app.handle().clone());

        app.manage(AppState {
            store: store.clone(),
        });

        // ---- LAN web gateway (same UI + IPC for browsers on the LAN) ----
        lan_server::start(app.handle().clone());
        multiplayer::start();

        // ---- tray: close-to-tray keeps recordings running ----
        // Skipped in headless service mode and under the kiosk
        // compositor: no tray host exists on a bare Xvfb display or a
        // cage session, and a failed tray build aborts setup. The whole
        // thing is a DESKTOP-only build (the headless service has no
        // tray and no window at all — see `wire_window`).
        #[cfg(feature = "desktop")]
        if !headless_mode() && !kiosk_mode() {
            let menu = main_menu(app.handle())?;
            let tray = TrayIconBuilder::with_id("thedorey-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("TheDorey")
                .on_menu_event(|app, event| {
                    if event.id() == "quit" {
                        app.exit(0);
                    } else if event.id() == "show" {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    } else if let Some(session_id) =
                        event.id().0.strip_prefix("media-stop:")
                    {
                        // Stop just this capture (clean ffmpeg finalize +
                        // library index); the finished event refreshes the
                        // menu via the webview round-trip.
                        let state: State<AppState> = app.state();
                        let _ = media::sessions().stop(&state.store, Some(app), session_id);
                        let _ = rebuild_tray_menu(app);
                    }
                })
                .build(app)?;
            tray.set_visible(true).ok();
        }

        #[cfg(feature = "desktop")]
        wire_window(app, Arc::clone(&store));
        #[cfg(not(feature = "desktop"))]
        // Nothing renders this process: the LAN gateway on :8780 is its
        // only surface (the webview object it dispatches through is the
        // runtime's no-op one).
        eprintln!("[app] headless service: no webview, no display — LAN gateway only");
    }
    #[cfg(not(desktop))]
    {
        // Mobile shells have no tray; the store is still managed so
        // the commands resolve, backed by a mobile-safe DB path.
        let db_path = app.path().app_data_dir()?.join("thedorey.db");
        let store = Arc::new(store::Store::open(&db_path)?);
        app.manage(AppState { store });
    }

    Ok(())
}
