//! Enterprise Knowledge Base (Rust SQLite 3.55 FTS5 CJK-Bigram + `contentless_delete=1` +
//! Pre-LIMIT ACL JOIN) and Unified File Catalogue (`file_versions`/`file_links`/`file_derivatives`) (ADR 0029).
pub mod chunker;
pub mod cjk;
pub mod routes;
pub mod search;
#[cfg(test)]
mod tests;

pub(crate) use routes::router;
