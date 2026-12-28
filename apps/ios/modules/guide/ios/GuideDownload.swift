import Foundation

/** URLSession unpacks an answer labelled gzip itself. Its callback bytes are then unpacked ones,
    bounded as such, and only its headers say how many are on the wire. */
final class GuideDownload: NSObject, URLSessionDataDelegate, URLSessionTaskDelegate {
  private let job: GuideJob
  private let file: URL
  private let disk: GuideDisk
  private let encoding: String
  private let done = DispatchSemaphore(value: 0)
  private var handle: FileHandle?
  private var count: Int64 = 0
  private var limit = GuideBudget.body
  private var failure: String?
  private var redirect: String?
  private var status = 0
  private init(job: GuideJob, file: URL, disk: GuideDisk, encoding: String) { self.job = job; self.file = file; self.disk = disk; self.encoding = encoding }
  /** Asks for a guide compressed. URLSession can't read all that servers call gzip: not plain text, and of
      a gzip in several parts only the first. Only then the guide is asked for once more, uncompressed. */
  static func fetch(job: GuideJob, file: URL, disk: GuideDisk, _ address: String, _ headers: [String: String]) throws -> String? {
    do { return try GuideDownload(job: job, file: file, disk: disk, encoding: "gzip").run(address, headers) }
    catch let error as GuideFailure where error.code == "gzip" {
      return try GuideDownload(job: job, file: file, disk: disk, encoding: "identity").run(address, headers)
    }
  }
  private func run(_ address: String, _ headers: [String: String]) throws -> String? {
    guard let url = URL(string: address), ["http", "https"].contains(url.scheme ?? "") else { throw GuideFailure("redirect") }
    try job.check()
    handle = try disk.open(file)
    defer { try? handle?.close(); try? FileManager.default.removeItem(at: file) }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.urlCache = nil; configuration.httpCookieStorage = nil
    configuration.urlCredentialStorage = nil; configuration.httpShouldSetCookies = false
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.timeoutIntervalForRequest = 180; configuration.timeoutIntervalForResource = 180
    let queue = OperationQueue(); queue.maxConcurrentOperationCount = 1; queue.qualityOfService = .utility
    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
    defer { session.invalidateAndCancel() }
    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
    request.setValue(encoding, forHTTPHeaderField: "Accept-Encoding")
    request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
    let task = session.dataTask(with: request); job.setTask(task); task.resume()
    while done.wait(timeout: .now() + 0.05) == .timedOut {
      do { try job.check() } catch { task.cancel(); done.wait(); throw error }
    }
    try job.check()
    if let failure = failure { throw GuideFailure(failure) }
    if let redirect = redirect { return redirect }
    if status == 401 || status == 403 { throw GuideFailure("login") }
    guard (200...299).contains(status) else { throw GuideFailure("http") }
    try handle?.synchronize(); try handle?.close(); handle = nil
    if limit == GuideBudget.plain, try !whole() { throw GuideFailure("gzip") }
    // Caller moves the complete spool before this object's defer removes its old name.
    try FileManager.default.moveItem(at: file, to: file.appendingPathExtension("closed"))
    return nil
  }
  /** Whether an answer URLSession unpacked holds a guide's end, or is a .gz file of its own. URLSession
      reports no error for a gzip that ends early or goes on in another part. */
  private func whole() throws -> Bool {
    let saved = try FileHandle(forReadingFrom: file); defer { try? saved.close() }
    if try saved.read(upToCount: 2) == Data([31, 139]) { return true }
    try saved.seek(toOffset: UInt64(max(0, count - 65536)))
    return try saved.readToEnd()?.range(of: Data("</tv".utf8)) != nil
  }
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    // Location stays private. The hop closes; JS alone decides the next address.
    let location = response.value(forHTTPHeaderField: "Location")
    if let location = location, location.utf8.count <= 8192 { redirect = location }
    else { failure = "redirect" }
    status = response.statusCode
    completionHandler(nil)
  }
  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    let http = response as? HTTPURLResponse
    status = http?.statusCode ?? 0
    if redirect != nil || !(200...299).contains(status) { completionHandler(.cancel); return }
    // Read from the header: expectedContentLength is unknown for an answer URLSession unpacks.
    let wire = Int64(http?.value(forHTTPHeaderField: "Content-Length") ?? "") ?? 0
    if wire > GuideBudget.body { failure = "body"; completionHandler(.cancel); return }
    let encoding = http?.value(forHTTPHeaderField: "Content-Encoding")?.lowercased()
    if encoding == "gzip" || encoding == "x-gzip" { limit = GuideBudget.plain }
    completionHandler(.allow)
  }
  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    do {
      try job.check()
      count += Int64(data.count)
      if count > limit { throw GuideFailure("body") }
      // No async work queue that retains callback Data without backpressure.
      for offset in stride(from: 0, to: data.count, by: 65536) {
        guard let handle = handle else { throw GuideFailure("disk") }
        try disk.write(data.subdata(in: offset..<min(data.count, offset + 65536)), to: file, handle: handle)
      }
    } catch let error as GuideFailure { failure = error.code; dataTask.cancel() }
    catch { failure = "disk"; dataTask.cancel() }
  }
  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    // The status is still 0 when nothing of the answer could be read, or none came.
    if let error = error, failure == nil, redirect == nil, status == 0 || (200...299).contains(status) {
      failure = (error as? URLError)?.code == .cannotDecodeRawData ? "gzip" : "network"
    }
    done.signal()
  }
}
