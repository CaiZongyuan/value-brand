//! SQLite concurrency engine: 1 dedicated WAL writer + async PASSIVE checkpointer + read-only WAL pool.
use std::{
    ops::{Deref, DerefMut},
    path::{Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex, MutexGuard,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use rusqlite::{Connection, OpenFlags};
use tokio::sync::Notify;

use crate::{ApiError, INTERNAL_ERROR};

pub(crate) const READ_POOL_SIZE: usize = 6;
pub(crate) const CHECKPOINT_WRITE_THRESHOLD: u64 = 512;
pub(crate) const CHECKPOINT_INTERVAL: Duration = Duration::from_secs(15);

pub(crate) struct ReadPool {
    available: Mutex<Vec<Connection>>,
    ready: Condvar,
}

impl ReadPool {
    fn open(path: &Path, size: usize) -> rusqlite::Result<Self> {
        let mut connections = Vec::with_capacity(size);
        for _ in 0..size {
            let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            conn.execute_batch("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;")?;
            connections.push(conn);
        }
        Ok(Self {
            available: Mutex::new(connections),
            ready: Condvar::new(),
        })
    }

    fn checkout(&self) -> Result<Connection, ApiError> {
        let mut guard = self.available.lock().map_err(|_| INTERNAL_ERROR)?;
        loop {
            if let Some(conn) = guard.pop() {
                return Ok(conn);
            }
            guard = self.ready.wait(guard).map_err(|_| INTERNAL_ERROR)?;
        }
    }

    fn checkin(&self, conn: Connection) {
        if let Ok(mut guard) = self.available.lock() {
            guard.push(conn);
            self.ready.notify_one();
        }
    }
}

struct Inner {
    path: Option<PathBuf>,
    writer: Arc<Mutex<Connection>>,
    readers: Option<ReadPool>,
    writable: bool,
    write_counter: AtomicU64,
    checkpoint_notify: Arc<Notify>,
}

impl Drop for Inner {
    fn drop(&mut self) {
        // Wake any background checkpoint task immediately so it observes Weak::upgrade() == None.
        self.checkpoint_notify.notify_one();
    }
}

#[derive(Clone)]
pub(crate) struct Database {
    inner: Arc<Inner>,
}

pub(crate) enum ReadGuard<'a> {
    Single(MutexGuard<'a, Connection>),
    Pooled {
        pool: &'a ReadPool,
        conn: Option<Connection>,
    },
}

impl Deref for ReadGuard<'_> {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        match self {
            Self::Single(guard) => guard,
            Self::Pooled { conn, .. } => conn.as_ref().expect("pooled connection present"),
        }
    }
}

impl DerefMut for ReadGuard<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        match self {
            Self::Single(guard) => guard,
            Self::Pooled { conn, .. } => conn.as_mut().expect("pooled connection present"),
        }
    }
}

impl Drop for ReadGuard<'_> {
    fn drop(&mut self) {
        if let Self::Pooled { pool, conn } = self
            && let Some(conn) = conn.take()
        {
            pool.checkin(conn);
        }
    }
}

pub(crate) struct WriteGuard<'a> {
    db: &'a Database,
    guard: MutexGuard<'a, Connection>,
    changes_before: u64,
}

impl Deref for WriteGuard<'_> {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        &self.guard
    }
}

impl DerefMut for WriteGuard<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.guard
    }
}

impl Drop for WriteGuard<'_> {
    fn drop(&mut self) {
        if self.guard.total_changes() != self.changes_before {
            self.db.note_write();
        }
    }
}

impl Database {
    /// Open a pinned read-only snapshot connection (used by offline replay).
    pub(crate) fn open_read_only_snapshot(path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        // Pin one read transaction for the entire offline replay, including authorization.
        conn.execute_batch("PRAGMA query_only = ON; BEGIN")?;
        Ok(Self::from_single(conn, None, false))
    }

    /// Open a file-backed WAL database with 1 dedicated writer + async PASSIVE checkpointer + RO pool.
    pub(crate) fn open_writable(path: &Path) -> rusqlite::Result<Self> {
        let writer = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        if writer.is_readonly("main")? {
            return Err(rusqlite::Error::InvalidPath(path.into()));
        }
        writer.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA wal_autocheckpoint = 0;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )?;
        let readers = ReadPool::open(path, READ_POOL_SIZE)?;
        let inner = Arc::new(Inner {
            path: Some(path.to_path_buf()),
            writer: Arc::new(Mutex::new(writer)),
            readers: Some(readers),
            writable: true,
            write_counter: AtomicU64::new(0),
            checkpoint_notify: Arc::new(Notify::new()),
        });
        spawn_checkpointer(&inner);
        Ok(Self { inner })
    }

    /// Wrap an existing single connection (primarily in-memory DBs in unit tests).
    #[cfg(test)]
    pub(crate) fn from_connection(conn: Connection) -> Self {
        let writable = !conn.is_readonly("main").unwrap_or(true);
        Self::from_single(conn, None, writable)
    }

    fn from_single(conn: Connection, path: Option<PathBuf>, writable: bool) -> Self {
        Self {
            inner: Arc::new(Inner {
                path,
                writer: Arc::new(Mutex::new(conn)),
                readers: None,
                writable,
                write_counter: AtomicU64::new(0),
                checkpoint_notify: Arc::new(Notify::new()),
            }),
        }
    }

    pub(crate) fn read(&self) -> Result<ReadGuard<'_>, ApiError> {
        if let Some(pool) = &self.inner.readers {
            Ok(ReadGuard::Pooled {
                pool,
                conn: Some(pool.checkout()?),
            })
        } else {
            Ok(ReadGuard::Single(
                self.inner.writer.lock().map_err(|_| INTERNAL_ERROR)?,
            ))
        }
    }

    pub(crate) fn write(&self) -> Result<WriteGuard<'_>, ApiError> {
        let guard = self.inner.writer.lock().map_err(|_| INTERNAL_ERROR)?;
        let changes_before = guard.total_changes();
        Ok(WriteGuard {
            db: self,
            guard,
            changes_before,
        })
    }

    /// Direct handle to the writer mutex (for maintenance tasks and legacy single-connection tests).
    pub(crate) fn writer(&self) -> &Arc<Mutex<Connection>> {
        &self.inner.writer
    }

    pub(crate) fn path(&self) -> Option<&Path> {
        self.inner.path.as_deref()
    }

    pub(crate) fn is_writable(&self) -> bool {
        self.inner.writable
    }

    #[cfg(test)]
    pub(crate) fn write_count(&self) -> u64 {
        self.inner.write_counter.load(Ordering::Relaxed)
    }

    fn note_write(&self) {
        let count = self.inner.write_counter.fetch_add(1, Ordering::Relaxed) + 1;
        if count.is_multiple_of(CHECKPOINT_WRITE_THRESHOLD) {
            self.inner.checkpoint_notify.notify_one();
        }
    }
}

fn spawn_checkpointer(inner: &Arc<Inner>) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let weak = Arc::downgrade(inner);
    let notify = inner.checkpoint_notify.clone();
    handle.spawn(async move {
        loop {
            tokio::select! {
                _ = notify.notified() => {}
                _ = tokio::time::sleep(CHECKPOINT_INTERVAL) => {}
            }
            let Some(inner) = weak.upgrade() else {
                return;
            };
            let writer = inner.writer.clone();
            let _ = tokio::task::spawn_blocking(move || {
                // Use try_lock so periodic checkpoints never block an active writer;
                // if the writer is momentarily busy, the next threshold/interval will checkpoint.
                if let Ok(conn) = writer.try_lock() {
                    let _ = conn.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()));
                }
            })
            .await;
        }
    });
}
