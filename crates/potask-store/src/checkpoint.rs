//! Coalesce checkpoint requests without waiting for the disk under the writer lock.
use super::{Result, connect};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc::{SyncSender, sync_channel},
    },
    thread::{self, JoinHandle},
};

const INTERVAL: usize = 32;

pub(super) struct Worker {
    writes: AtomicUsize,
    pending: Option<SyncSender<()>>,
    thread: Option<JoinHandle<()>>,
}

impl Worker {
    pub(super) fn start(root: &Path) -> Result<Self> {
        let db = connect(root, false)?;
        let (pending, wake) = sync_channel(1);
        let thread = thread::Builder::new()
            .name("potask-wal".into())
            .spawn(move || {
                while wake.recv().is_ok() {
                    // PASSIVE never waits for readers. A pinned snapshot may leave
                    // part of the WAL for the next pass. Commit durability is FULL.
                    if db
                        .query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |r| r.get::<_, i64>(0))
                        .is_err()
                    {
                        eprintln!("Не удалось выполнить фоновую контрольную точку SQLite.");
                    }
                }
            })?;
        Ok(Self {
            writes: AtomicUsize::new(0),
            pending: Some(pending),
            thread: Some(thread),
        })
    }

    pub(super) fn committed(&self) {
        if self.writes.fetch_add(1, Ordering::Relaxed) % INTERVAL == INTERVAL - 1
            && let Some(pending) = &self.pending
        {
            let _ = pending.try_send(());
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        drop(self.pending.take());
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;
    use std::sync::Arc;

    #[test]
    fn checkpoint_keeps_snapshot_and_durable_writes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        Store::init(root, "setup").unwrap();
        let mut store = Store::open(root).unwrap();
        store.checkpoint = Some(Arc::new(Worker::start(root).unwrap()));
        let reader = connect(root, false).unwrap();
        reader
            .execute_batch("CREATE TABLE probe(n INTEGER); BEGIN")
            .unwrap();
        let rows = |db: &rusqlite::Connection| {
            db.query_row("SELECT count(*) FROM probe", [], |r| r.get::<_, usize>(0))
                .unwrap()
        };
        assert_eq!(rows(&reader), 0);
        for _ in 0..INTERVAL * 2 {
            store
                .with_db(true, |db| {
                    let setting = |key| {
                        db.pragma_query_value(None, key, |r| r.get::<_, i64>(0))
                            .unwrap()
                    };
                    assert_eq!(setting("synchronous"), 2);
                    assert_eq!(setting("wal_autocheckpoint"), 8192);
                    db.execute("INSERT INTO probe VALUES(1)", [])?;
                    Ok(())
                })
                .unwrap();
        }
        drop(store.checkpoint.take());
        assert_eq!(rows(&reader), 0);
        reader.execute_batch("COMMIT").unwrap();
        assert_eq!(rows(&reader), INTERVAL * 2);
        // Drain one unpinned checkpoint while both connections are still open.
        // A copy of the main file alone now includes every row, independently
        // of SQLite's automatic last-close checkpoint.
        let worker = Worker::start(root).unwrap();
        for _ in 0..INTERVAL {
            worker.committed();
        }
        drop(worker);
        let snapshot = root.join("probe.db");
        std::fs::copy(root.join("potask.db"), &snapshot).unwrap();
        assert_eq!(
            rows(&rusqlite::Connection::open(snapshot).unwrap()),
            INTERVAL * 2
        );
        drop(store);
        drop(reader);
        assert_eq!(rows(&connect(root, false).unwrap()), INTERVAL * 2);
    }
}
