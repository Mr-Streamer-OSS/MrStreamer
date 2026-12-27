import Foundation
import SQLite3

extension GuideFixtures {
  /// Reproduces B074: transient/unreadable OS or SQLite errors during restore/attach must keep
  /// intact saved guide files on disk, report the read failure, and recover on retry once readable,
  /// while confirmed absence or corruption still clears the generation and prunes corrupt files.
  static func restorePreservation(_ root: URL, _ base: String, _ now: Double) throws {
    let fm = FileManager.default
    let testRoot = root.appendingPathComponent("b074-restore", isDirectory: true)
    try fm.createDirectory(at: testRoot, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: testRoot) }

    func seed(_ owner: GuideOwner, _ id: String, _ job: String) throws -> String {
      let lease = try owner.attach(id, 1)["lease"] as! String
      try require(owner.begin(lease, job), "b074-begin-" + job)
      let candidate = try value(owner.prepare(lease, job, base + "/plain", [:], [], [], now, now - 86400000, now + 7 * 86400000))["id"] as! String
      let db = try value(owner.publish(lease, job, candidate))["id"] as! String
      owner.finish(job)
      return db
    }

    func verifyReadable(_ owner: GuideOwner, _ id: String, _ db: String, _ label: String) throws {
      let attached = try owner.attach(id, 2)
      let generation = attached["generation"] as? [String: Any]
      try require(generation?["id"] as? String == db, label + "-attach-generation")
      let lease = attached["lease"] as! String
      let job = "verify-" + UUID().uuidString
      try require(owner.begin(lease, job), label + "-begin")
      let listing = try value(owner.query(lease, db, job, ["trusted"], now, "listing", 0, 0, -1))
      let rows = listing["rows"] as! [[String: Any]]
      try require(rows.first?["title"] as? String == "News & weather", label + "-query")
      owner.finish(job)
    }

    func requireUnavailable(_ restored: [[String: Any]], _ id: String, _ label: String) throws {
      let entry = restored.first { $0["subscriptionId"] as? String == id }
      try require(entry?["error"] as? String == "unavailable" && entry?["activation"] == nil, label + "-reported-unavailable")
    }

    func requireAttachThrows(_ owner: GuideOwner, _ id: String, _ label: String) throws {
      do {
        _ = try owner.attach(id, 1)
        throw GuideFailure(label + "-attach-should-fail")
      } catch let failure as GuideFailure {
        try require(failure.code == "disk", label + "-attach-error")
      }
    }

    let initial = try GuideOwner(root: testRoot)
    let dbA = try seed(initial, "provider-a", "seed-a")
    let dbB = try seed(initial, "provider-b", "seed-b")
    let dirA = testRoot.appendingPathComponent("provider-a", isDirectory: true)
    let manifestA = dirA.appendingPathComponent("manifest.json")
    let sqliteA = dirA.appendingPathComponent(dbA + ".sqlite")
    let originalSqlite = try Data(contentsOf: sqliteA)
    let originalManifest = try Data(contentsOf: manifestA)

    // 1. Transient unreadable manifest.json (EACCES): keep intact sqlite/manifest, report error,
    //    keep sibling source working, and recover once readable.
    try fm.setAttributes([.posixPermissions: 0o000], ofItemAtPath: manifestA.path)
    do {
      defer { try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: manifestA.path) }
      let owner = try GuideOwner(root: testRoot)
      let restored = owner.restore(["provider-a", "provider-b"])
      try require(fm.fileExists(atPath: sqliteA.path), "b074-manifest-eacces-kept-sqlite")
      try require(fm.fileExists(atPath: manifestA.path), "b074-manifest-eacces-kept-manifest")
      try requireUnavailable(restored, "provider-a", "b074-manifest-eacces")
      let sibling = restored.first { $0["subscriptionId"] as? String == "provider-b" }?["activation"] as? [String: Any]
      try require((sibling?["generation"] as? [String: Any])?["id"] as? String == dbB, "b074-manifest-eacces-sibling")
      try requireAttachThrows(owner, "provider-a", "b074-manifest-eacces")
      try require(fm.fileExists(atPath: sqliteA.path), "b074-manifest-eacces-attach-kept-sqlite")
    }
    try require(try (Data(contentsOf: sqliteA) == originalSqlite && Data(contentsOf: manifestA) == originalManifest), "b074-manifest-eacces-intact")
    do {
      let recovered = try GuideOwner(root: testRoot)
      try verifyReadable(recovered, "provider-a", dbA, "b074-manifest-eacces-recover-attach")
      let restored = recovered.restore(["provider-a"])
      let gen = (restored.first?["activation"] as? [String: Any])?["generation"] as? [String: Any]
      try require(gen?["id"] as? String == dbA, "b074-manifest-eacces-recover-restore")
    }

    // 2. Transient unreadable .sqlite file (EACCES / SQLITE_CANTOPEN).
    try fm.setAttributes([.posixPermissions: 0o000], ofItemAtPath: sqliteA.path)
    do {
      defer { try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: sqliteA.path) }
      let owner = try GuideOwner(root: testRoot)
      let restored = owner.restore(["provider-a"])
      try require(fm.fileExists(atPath: sqliteA.path), "b074-sqlite-eacces-kept-sqlite")
      try requireUnavailable(restored, "provider-a", "b074-sqlite-eacces")
      try requireAttachThrows(owner, "provider-a", "b074-sqlite-eacces")
    }
    do {
      let recovered = try GuideOwner(root: testRoot)
      try verifyReadable(recovered, "provider-a", dbA, "b074-sqlite-eacces-recover")
    }

    // 3. Transient unreadable source directory (EACCES on dir/revoked and dir/manifest.json).
    try fm.setAttributes([.posixPermissions: 0o000], ofItemAtPath: dirA.path)
    do {
      defer { try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dirA.path) }
      let owner = try GuideOwner(root: testRoot)
      let restored = owner.restore(["provider-a"])
      try requireUnavailable(restored, "provider-a", "b074-dir-eacces")
      try requireAttachThrows(owner, "provider-a", "b074-dir-eacces")
    }
    try require(fm.fileExists(atPath: sqliteA.path), "b074-dir-eacces-kept-sqlite")
    do {
      let recovered = try GuideOwner(root: testRoot)
      let restored = recovered.restore(["provider-a"])
      let gen = (restored.first?["activation"] as? [String: Any])?["generation"] as? [String: Any]
      try require(gen?["id"] as? String == dbA, "b074-dir-eacces-recover")
    }

    // 4. Transient SQLite VFS I/O error (SQLITE_IOERR) during restore/attach.
    do {
      let owner = try GuideOwner(root: testRoot)
      owner.disk.setPolicy { request in
        request.flags & SQLITE_OPEN_READONLY != 0 ? GuideIOLimits(cancel: true) : GuideIOLimits()
      }
      let restored = owner.restore(["provider-a"])
      try require(fm.fileExists(atPath: sqliteA.path), "b074-ioerr-kept-sqlite")
      try requireUnavailable(restored, "provider-a", "b074-ioerr")
      try requireAttachThrows(owner, "provider-a", "b074-ioerr")
      owner.disk.setPolicy(nil)
      try verifyReadable(owner, "provider-a", dbA, "b074-ioerr-recover-attach")
    }

    // 4b. Transient SQLite read error AFTER page 1 during PRAGMA quick_check:
    //     SQLite returns SQLITE_ROW ("Tree 2 page 2: unable to get the page. error code=266")
    //     instead of failing sqlite3_step; VFS read-error tracking must preserve the intact file.
    do {
      let owner = try GuideOwner(root: testRoot)
      var failedPageRead = false
      owner.disk.setReadPolicy { offset, _ in
        if offset >= 4096 { failedPageRead = true; return true }
        return false
      }
      let restored = owner.restore(["provider-a"])
      try require(failedPageRead, "b074-quickcheck-page2-fault-injected")
      try require(fm.fileExists(atPath: sqliteA.path), "b074-quickcheck-page2-kept-sqlite")
      try requireUnavailable(restored, "provider-a", "b074-quickcheck-page2")
      try requireAttachThrows(owner, "provider-a", "b074-quickcheck-page2")
      owner.disk.setReadPolicy(nil)
      try verifyReadable(owner, "provider-a", dbA, "b074-quickcheck-page2-recover-attach")
      let recovered = owner.restore(["provider-a"])
      let gen = (recovered.first?["activation"] as? [String: Any])?["generation"] as? [String: Any]
      try require(gen?["id"] as? String == dbA, "b074-quickcheck-page2-recover-restore")
    }

    // 5. Transient SQLite busy/locked error (SQLITE_BUSY) during restore/attach.
    do {
      var locker: OpaquePointer?
      try require(sqlite3_open_v2(sqliteA.path, &locker, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK, "b074-busy-open")
      defer {
        if let locker = locker {
          _ = sqlite3_exec(locker, "ROLLBACK;", nil, nil, nil)
          sqlite3_close(locker)
        }
      }
      try require(sqlite3_exec(locker, "BEGIN EXCLUSIVE;", nil, nil, nil) == SQLITE_OK, "b074-busy-lock")
      let owner = try GuideOwner(root: testRoot)
      let restored = owner.restore(["provider-a"])
      try require(fm.fileExists(atPath: sqliteA.path), "b074-busy-kept-sqlite")
      try requireUnavailable(restored, "provider-a", "b074-busy")
      try requireAttachThrows(owner, "provider-a", "b074-busy")
      try require(sqlite3_exec(locker, "ROLLBACK;", nil, nil, nil) == SQLITE_OK, "b074-busy-unlock")
      sqlite3_close(locker); locker = nil
      try verifyReadable(owner, "provider-a", dbA, "b074-busy-recover-attach")
    }

    // 6. Transient EMFILE (too many open files) during restore/attach.
    do {
      var savedLimit = rlimit()
      try require(getrlimit(RLIMIT_NOFILE, &savedLimit) == 0, "b074-emfile-getrlimit")
      var fds = [Int32]()
      defer {
        for fd in fds { close(fd) }
        _ = setrlimit(RLIMIT_NOFILE, &savedLimit)
      }
      let lowCap: rlim_t = min(savedLimit.rlim_cur, 128)
      var reduced = rlimit(rlim_cur: lowCap, rlim_max: savedLimit.rlim_max)
      try require(setrlimit(RLIMIT_NOFILE, &reduced) == 0, "b074-emfile-setrlimit")
      while true {
        let fd = open("/dev/null", O_RDONLY)
        if fd < 0 { break }
        fds.append(fd)
      }
      try require(errno == EMFILE, "b074-emfile-reached")
      let owner = try GuideOwner(root: testRoot)
      let restored = owner.restore(["provider-a"])
      try requireUnavailable(restored, "provider-a", "b074-emfile")
      try requireAttachThrows(owner, "provider-a", "b074-emfile")
      for fd in fds { close(fd) }
      fds.removeAll()
      _ = setrlimit(RLIMIT_NOFILE, &savedLimit)
      try require(fm.fileExists(atPath: sqliteA.path), "b074-emfile-kept-sqlite")
      try verifyReadable(owner, "provider-a", dbA, "b074-emfile-recover-attach")
    }

    // 7. Confirmed absence and confirmed corruption STILL clear generation and prune files.
    // 7a. Missing manifest with stray orphan .sqlite and .part.
    do {
      let dir = testRoot.appendingPathComponent("absent-src", isDirectory: true)
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
      let straySqlite = dir.appendingPathComponent("stray.sqlite")
      let strayPart = dir.appendingPathComponent("stray.part")
      try originalSqlite.write(to: straySqlite)
      try Data("part".utf8).write(to: strayPart)
      let owner = try GuideOwner(root: testRoot)
      let restored = owner.restore(["absent-src"], keeping: ["provider-"])
      let activation = restored.first { $0["subscriptionId"] as? String == "absent-src" }?["activation"] as? [String: Any]
      try require(activation?["generation"] is NSNull && !fm.fileExists(atPath: straySqlite.path) && !fm.fileExists(atPath: strayPart.path), "b074-absent-pruned")
    }

    // 7b. Confirmed corrupt manifest JSON.
    do {
      let dir = testRoot.appendingPathComponent("bad-json", isDirectory: true)
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
      try Data("{not-json".utf8).write(to: dir.appendingPathComponent("manifest.json"))
      let orphan = dir.appendingPathComponent("old.sqlite")
      try originalSqlite.write(to: orphan)
      let owner = try GuideOwner(root: testRoot)
      let restored = owner.restore(["bad-json"], keeping: ["provider-"])
      let activation = restored.first { $0["subscriptionId"] as? String == "bad-json" }?["activation"] as? [String: Any]
      try require(activation?["generation"] is NSNull && !fm.fileExists(atPath: orphan.path), "b074-bad-json-pruned")
    }

    // 7c. Confirmed non-SQLite database file (SQLITE_NOTADB).
    do {
      let dir = testRoot.appendingPathComponent("not-a-db", isDirectory: true)
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
      try originalManifest.write(to: dir.appendingPathComponent("manifest.json"))
      let badDb = dir.appendingPathComponent(dbA + ".sqlite")
      try Data("this is not a sqlite database".utf8).write(to: badDb)
      let owner = try GuideOwner(root: testRoot)
      let restored = owner.restore(["not-a-db"], keeping: ["provider-"])
      let activation = restored.first { $0["subscriptionId"] as? String == "not-a-db" }?["activation"] as? [String: Any]
      try require(activation?["generation"] is NSNull && !fm.fileExists(atPath: badDb.path), "b074-notadb-pruned")
    }

    // 7d. Confirmed corrupt SQLite B-tree (SQLITE_CORRUPT / quick_check failure).
    do {
      let dir = testRoot.appendingPathComponent("corrupt-btree", isDirectory: true)
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
      try originalManifest.write(to: dir.appendingPathComponent("manifest.json"))
      var damaged = originalSqlite
      try require(damaged.count >= 4096 * 2, "b074-btree-two-pages")
      // Overwrite page 2 (table B-tree page) while keeping the header and user_version intact.
      for i in 4096..<min(damaged.count, 4096 + 256) { damaged[i] = 0xFF }
      let badDb = dir.appendingPathComponent(dbA + ".sqlite")
      try damaged.write(to: badDb)
      let owner = try GuideOwner(root: testRoot)
      let restored = owner.restore(["corrupt-btree"], keeping: ["provider-"])
      let activation = restored.first { $0["subscriptionId"] as? String == "corrupt-btree" }?["activation"] as? [String: Any]
      try require(activation?["generation"] is NSNull && !fm.fileExists(atPath: badDb.path), "b074-corrupt-btree-pruned")
    }

    // 7e. Confirmed wrong schema user_version.
    do {
      let dir = testRoot.appendingPathComponent("bad-schema", isDirectory: true)
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
      try originalManifest.write(to: dir.appendingPathComponent("manifest.json"))
      let badDb = dir.appendingPathComponent(dbA + ".sqlite")
      try originalSqlite.write(to: badDb)
      var conn: OpaquePointer?
      try require(sqlite3_open_v2(badDb.path, &conn, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK, "b074-schema-open")
      try require(sqlite3_exec(conn, "PRAGMA user_version = 2;", nil, nil, nil) == SQLITE_OK, "b074-schema-set")
      sqlite3_close(conn)
      let owner = try GuideOwner(root: testRoot)
      let restored = owner.restore(["bad-schema"], keeping: ["provider-"])
      let activation = restored.first { $0["subscriptionId"] as? String == "bad-schema" }?["activation"] as? [String: Any]
      try require(activation?["generation"] is NSNull && !fm.fileExists(atPath: badDb.path), "b074-bad-schema-pruned")
    }

    // 7f. Confirmed header corruption returning SQLITE_ERROR (unsupported schema format).
    do {
      let dir = testRoot.appendingPathComponent("bad-format", isDirectory: true)
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
      try originalManifest.write(to: dir.appendingPathComponent("manifest.json"))
      var badFormat = originalSqlite
      try require(badFormat.count >= 100, "b074-format-header-size")
      // Bytes 44..47 are the big-endian schema format number (valid: 1..4). 99 triggers SQLITE_ERROR.
      badFormat[44] = 0; badFormat[45] = 0; badFormat[46] = 0; badFormat[47] = 99
      let badDb = dir.appendingPathComponent(dbA + ".sqlite")
      try badFormat.write(to: badDb)
      let owner = try GuideOwner(root: testRoot)
      let restored = owner.restore(["bad-format"], keeping: ["provider-"])
      let activation = restored.first { $0["subscriptionId"] as? String == "bad-format" }?["activation"] as? [String: Any]
      try require(activation?["generation"] is NSNull && !fm.fileExists(atPath: badDb.path), "b074-bad-format-pruned")
    }

    // 7g. Confirmed truncated database file (SQLITE_IOERR_SHORT_READ must NOT count as transient).
    do {
      let dir = testRoot.appendingPathComponent("truncated-db", isDirectory: true)
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
      try originalManifest.write(to: dir.appendingPathComponent("manifest.json"))
      let badDb = dir.appendingPathComponent(dbA + ".sqlite")
      try originalSqlite.prefix(4096).write(to: badDb)
      let owner = try GuideOwner(root: testRoot)
      let restored = owner.restore(["truncated-db"], keeping: ["provider-"])
      let activation = restored.first { $0["subscriptionId"] as? String == "truncated-db" }?["activation"] as? [String: Any]
      try require(activation?["generation"] is NSNull && !fm.fileExists(atPath: badDb.path), "b074-truncated-pruned")
    }

    print("PASS B074 restore preservation: manifest/sqlite/dir EACCES, VFS IOERR, page-2 quick_check IOERR, SQLITE_BUSY, EMFILE preserve intact guide & recover; absent/corrupt/bad-format/truncated still prune")
  }
}
