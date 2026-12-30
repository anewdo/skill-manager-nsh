mod api;
pub mod core;

use nsh_core::prelude::*;

#[native_module("skills-manager-nsh-native")]
fn native(registry: &mut Registry) {
    registry.module::<api::native::AppNative>();
    registry.module::<api::http::HttpNative>();
    registry.module::<api::sources::SourcesNative>();
    registry.module::<api::sources::LocalSourceNative>();
    registry.module::<api::fs::FsNative>();
    registry.module::<api::store::StoreNative>();
    registry.module::<api::agents::AgentsNative>();
    registry.module::<api::tasks::TasksNative>();
    registry.module::<api::library::LibraryNative>();
    registry.module::<api::metadata::MetadataNative>();
    registry.module::<api::git::GitNative>();
    registry.module::<api::presets::PresetsNative>();
    registry
        .class::<api::artifacts::StagedSkill>()
        .class::<api::artifacts::RepositorySnapshot>()
        .class::<api::artifacts::PreparedUrlRoot>()
        .class::<api::artifacts::ExtractedArchive>();
}
