import CryptoKit
import Foundation
import Observation
import UserNotifications

// Native projection of packages/mailbox-client/src/watch.ts's auth-ready/list/live
// lifecycle. The desk approved the Swift projection instead of embedding XState.
enum ConnectionState: String { case stopped, acquiring, waiting, authenticating, catchingUp, live, retrying }
enum SendOutcome: Equatable, Sendable { case confirmed, notConfirmed, refused(String) }
enum ConnectionEvent { case start, held, leaseReady, socketReady, notice, caughtUp, lost, background }
func nextState(_ state: ConnectionState, _ event: ConnectionEvent) -> ConnectionState {
    switch (state, event) {
    case (_, .background): return .stopped
    case (.stopped, .start), (.retrying, .start), (.waiting, .start): return .acquiring
    case (.acquiring, .held): return .waiting
    case (.acquiring, .leaseReady): return .authenticating
    case (.authenticating, .socketReady), (.live, .notice): return .catchingUp
    case (.catchingUp, .caughtUp): return .live
    case (.acquiring, .lost), (.waiting, .lost), (.authenticating, .lost), (.catchingUp, .lost), (.live, .lost): return .retrying
    default: return state
    }
}
func inboxFile(messages: [MailItem], copies: [CarbonCopy], preferences: [String: ThreadPreferences], cursor: InboxCursor) -> Value {
    var fields: [String: Value] = ["messages": .array(messages.map(\.wire)), "copies": .array(copies.map(\.wire)), "preferences": .map(preferences.mapValues(\.wire))]
    if cursor.through != nil { fields["paging"] = cursor.wire }
    return .map(fields)
}
struct MailItem: Identifiable {
    let id: String
    let message: Value
    let sender: String
    let text: String
    var receipt: String
    let replyTo: Value?
    let outgoingTo: String?
    var admissionSeq: Int64?
    var threadPeer: String { outgoingTo ?? sender }
    func record() throws -> DeskRecord? {
        guard let bytes = text.data(using: .utf8), let value = try? Value.json(bytes) else { return nil }
        return try DeskRecord.decode(value)
    }
    var wire: Value {
        var fields: [String: Value] = ["id": .string(id), "message": message, "sender": .string(sender), "text": .string(text), "receipt": .string(receipt)]
        if let replyTo { fields["replyTo"] = replyTo }
        if let outgoingTo { fields["outgoingTo"] = .string(outgoingTo) }
        if let admissionSeq { fields["admissionSeq"] = .int(admissionSeq) }
        return .map(fields)
    }
    init(id: String, message: Value, sender: String, text: String, receipt: String, replyTo: Value? = nil, outgoingTo: String? = nil, admissionSeq: Int64? = nil) { self.id = id; self.message = message; self.sender = sender; self.text = text; self.receipt = receipt; self.replyTo = replyTo; self.outgoingTo = outgoingTo; self.admissionSeq = admissionSeq }
    init(_ value: Value) throws {
        self.init(id: try value.required("id").text, message: try value.required("message"), sender: try value.required("sender").text, text: try value.required("text").text, receipt: try value.required("receipt").text, replyTo: value["replyTo"], outgoingTo: try value["outgoingTo"]?.text, admissionSeq: try value["admissionSeq"]?.number)
        _ = try record()
        if let replyTo { _ = try replyTo.required("senderDid").text; _ = try replyTo.required("messageId").text }
    }
}
func mergeInboxHistory(_ messages: inout [MailItem], ids: Set<String>) {
    let history = messages.filter { ids.contains($0.id) }.sorted { ($0.admissionSeq ?? 0) < ($1.admissionSeq ?? 0) }
    messages.removeAll { ids.contains($0.id) }
    for row in history {
        let seq = row.admissionSeq ?? 0
        let after = messages.lastIndex { item in item.admissionSeq.map { $0 <= seq } ?? false }
        messages.insert(row, at: after.map { $0 + 1 } ?? 0)
    }
}

@MainActor @Observable
final class InboxStore {
    private(set) var state: ConnectionState = .stopped
    private(set) var identity: PhoneIdentity?
    private(set) var traffic: TrafficStore?
    private(set) var messages: [MailItem] = []
    private(set) var copies: [CarbonCopy] = []
    private var pins = PeerPins()
    var peers: [String: DIDDocument] { pins.documents }
    var peerChanges: [String: DIDDocument] { pins.changes }
    private(set) var presentation = InboxPresentation<String>()
    private var presentationPreferences: [String: ThreadPreferences] = [:]
    private(set) var lastError: String?
    private(set) var sending = false
    private(set) var hasPendingSend = false
    private(set) var lastSend: String?
    private var client: Mailbox?
    private var lease: Lease?
    private var run: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?
    private var generation: UInt64 = 0
    private var cursor = InboxCursor()
    private var historyTask: Task<Void, Never>?
    var hasOlder: Bool { cursor.before != nil }
    private(set) var loadingOlder = false
    var pushDevice: PushDevice? { didSet { if oldValue != pushDevice { registerPush() } } }
    private var registeredDevice: PushDevice?
    private var leasedGeneration: UInt64?
    private var pushTask: Task<Void, Never>?
    private(set) var pushStatus: String?
    private var pending: Value?
    var pendingAnswerThread: String? { try? pending?["threadId"]?.text }
    var hasPendingApproval: Bool { pending?["approvalAction"] != nil }
    func canRetryApproval(_ target: ApprovalReplyTarget) -> Bool {
        guard let action = try? pending?["approvalAction"]?.text else { return false }
        return action.utf8.elementsEqual(target.action.utf8) && pending?["reply"]?["replyTo"] == target.mail.message
            && pending?["reply"]?["outgoingTo"] == .string(target.mail.sender)
    }
    var composeNotice: String {
        if pendingAnswerThread != nil { return "A sealed answer is saved. Open its desk item to retry." }
        if hasPendingApproval { return "A signed reply is saved. Open the original approval ask to retry." }
        if hasPendingSend { return "Saved send pending. Retry uses the same envelope, not this draft." }
        return "Signed plaintext from this phone. Not encrypted."
    }
    func answerDelivery(for id: String, failed: Bool = false) -> DeskAnswerDelivery? {
        DeskAnswerDelivery.project(pending: pendingAnswerThread == id, failed: failed, preferences: preferences[id])
    }
    private var lastTid: UInt64 = 0
    private var storageScope: String?
    private(set) var previousSession: LeaseWait?
    var waitingMessage: String? { previousSession?.message(at: now) }
    var syncNotice: String? { presentation.syncNotice(state: state, hasError: lastError != nil) }
    private(set) var preferences: [String: ThreadPreferences] = [:]
    private(set) var now = Date()
    private var snoozeTimer: Task<Void, Never>?
    var threads: [InboxThread] { (try? inboxThreads(messages, preferences: preferences)) ?? [] }
    var presentedThreads: [InboxThread] {
        let shown = Set(presentation.visible)
        return ((try? inboxThreads(messages.filter { shown.contains($0.id) }, preferences: presentationPreferences)) ?? []).reversed()
    }
    var phoneDid: String? {
        #if DEBUG
        identity?.did ?? previewPhone
        #else
        identity?.did
        #endif
    }
    var conversations: [Conversation] {
        conversationList(phone: phoneDid, messages: messages, threads: threads, preferences: preferences, traffic: traffic?.journal.messages ?? [])
    }
    var agents: AgentDirectory {
        #if DEBUG
        let known = Array(peers.keys) + previewPeers
        #else
        let known = Array(peers.keys)
        #endif
        return AgentDirectory(phone: phoneDid, known: known, conversations: conversations)
    }
    var callsignsBySender: [String: String] { callsigns(messages: messages, traffic: traffic?.journal.messages ?? []) }
    func revealNew() { presentationPreferences = preferences; presentation.reveal(messages.reversed().map(\.id)) }
    func refresh() { stop(); start() }
    func acceptPeerChange(_ did: String) {
        guard let document = peerChanges[did] else { return }
        importPeers((try? document.value.jsonData()) ?? Data())
    }

    #if DEBUG
    private var previewPhone: String?
    private var previewPeers: [String] = []
    // Launch-only UI harness: synthetic mail and peers, no identity, mailbox or local files.
    init(preview phone: String, peers: [String], messages: [MailItem], live: Bool = false, savedSend: Value? = nil) {
        previewPhone = phone; previewPeers = peers; self.messages = messages; presentation.finish(messages.reversed().map(\.id))
        if live { state = .live }
        pending = savedSend; hasPendingSend = savedSend != nil
    }
    func replaceBenchmarkMessages(_ rows: [MailItem]) {
        messages = rows
        presentation.finish(rows.reversed().map(\.id))
    }
    #endif
    init() {
        do {
            let configuration = try ClientConfiguration.load()
            storageScope = Self.scope(did: configuration.did, audience: configuration.audience)
            let id = try PhoneIdentity(did: configuration.did)
            identity = id; let mailbox = Mailbox(configuration: configuration, identity: id); client = mailbox
            traffic = TrafficStore(transport: mailbox.trafficTransport())
            if let data = try readLocal("peers.json") { try installPeers(data, save: false, explicit: true) }
            if let url = Bundle.main.url(forResource: "PeerDocuments.private", withExtension: "json") { try installPeers(Data(contentsOf: url), save: false) }
            if let data = try readLocal("outbox.json") { pending = try Value.json(data); hasPendingSend = true }
            if let data = try readLocal("inbox.json") {
                let saved = try Value.json(data)
                messages = try saved.required("messages").list().map(MailItem.init)
                preferences = try saved.required("preferences").object().mapValues(ThreadPreferences.init)
                copies = try saved["copies"]?.list().map(CarbonCopy.init) ?? []
                cursor = try InboxCursor(saved)
                resumePresentation()
            } else {
                // A fresh transport has no local threads to remind about. Retire
                // previous-network reminders without deleting its stored inbox.
                let notifications = UNUserNotificationCenter.current()
                notifications.removeAllPendingNotificationRequests(); notifications.removeAllDeliveredNotifications()
            }
        } catch { client = nil; lastError = error.localizedDescription }
    }
    var publicDocument: String? {
        guard let identity, let data = try? identity.document.jsonData() else { return nil }
        return String(decoding: data, as: UTF8.self)
    }
    static func scope(did: String, audience: String) -> String {
        SHA256.hash(data: Data((did + "\n" + audience).utf8)).map { String(format: "%02x", $0) }.joined()
    }
    private func directory() throws -> URL {
        let dir = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent("RatKing", isDirectory: true)
        guard let storageScope else { throw ProtocolError.invalid("Missing local transport scope") }
        return try ProtectedLocalStore(directory: dir.appendingPathComponent(storageScope, isDirectory: true)).directory
    }
    private func readLocal(_ name: String) throws -> Data? {
        try ProtectedLocalStore(directory: directory()).read(name)
    }
    private func writeLocal(_ name: String, _ bytes: Data) throws { try ProtectedLocalStore(directory: directory()).write(name, bytes: bytes) }
    func importPeers(_ bytes: Data) { do { try installPeers(bytes, save: true, explicit: true); lastError = nil } catch { lastError = error.localizedDescription } }
    private func installPeers(_ bytes: Data, save: Bool, explicit: Bool = false) throws {
        guard bytes.count <= 200_000 else { throw ProtocolError.invalid("Peer document file too large") }
        let value = try Value.json(bytes)
        let docs: [Value]; if case let .array(a) = value { docs = a } else { docs = [value] }
        var updated = pins
        for doc in docs {
            if explicit { try updated.accept(doc) }
            else if let did = try? DIDDocument(doc).did, updated.documents[did] == nil { try updated.observe(doc) }
        }
        if save { try writeLocal("peers.json", Value.array(updated.documents.values.map(\.value)).jsonData()) }
        pins = updated
    }
    private func refreshPeer(_ did: String, client: Mailbox, token: UInt64) async throws {
        let response = try await client.call("mailbox.getPeerDocument", params: ["did": did]); try current(token)
        var updated = pins
        do { try updated.observe(response.required("document"), expected: did) }
        catch { pins = updated; throw error }
        try writeLocal("peers.json", Value.array(updated.documents.values.map(\.value)).jsonData())
        pins = updated
    }
    private func move(_ event: ConnectionEvent) { state = nextState(state, event) }
    private func current(_ token: UInt64) throws { try Task.checkCancellation(); guard generation == token else { throw CancellationError() } }
    func start() {
        guard run == nil, let client else { return }
        now = Date(); armSnoozeTimer(); resumePresentation()
        generation &+= 1; let token = generation
        run = Task { [weak self] in await self?.connect(client, token: token) }
    }
    func stop() {
        traffic?.stop()
        generation &+= 1; run?.cancel(); run = nil
        historyTask?.cancel(); historyTask = nil; loadingOlder = false
        pushTask?.cancel(); pushTask = nil
        snoozeTimer?.cancel(); snoozeTimer = nil
        socket?.cancel(with: .goingAway, reason: nil); socket = nil
        previousSession = nil; move(.background)
        // Lease expires within five minutes. Retain its fence for a fast foreground
        // resume; no unowned background task or operator credential is needed.
    }
    private func resumePresentation() {
        if presentation.visible.isEmpty { presentationPreferences = preferences }
        presentation.resume(messages.reversed().map(\.id))
    }
    private func connect(_ client: Mailbox, token: UInt64) async {
        var delay = 1
        while !Task.isCancelled, generation == token {
            do {
                resumePresentation(); move(.start)
                let acquired: Lease
                if let previous = lease, previous.expiresAt > Date() {
                    acquired = try await client.renew(previous)
                } else { acquired = try await client.acquire() }
                try current(token); lease = acquired; leasedGeneration = token
                let lease = acquired
                move(.leaseReady)
                registerPush()
                let ws = try client.socket(lease); socket = ws; ws.resume()
                try await client.authenticate(ws)
                // Ready barrier comes before the first list; JWT is never in URL.
                _ = try await client.notice(ws); try current(token); move(.socketReady)
                try await catchUp(client, lease: lease, token: token); try current(token)
                if presentation.loading { presentationPreferences = preferences }
                presentation.settle(messages.reversed().map(\.id)); move(.caughtUp)
                lastError = nil; delay = 1
                try await withThrowingTaskGroup(of: Void.self) { group in
                    group.addTask { [weak self] in
                        while !Task.isCancelled {
                            try await Task.sleep(for: .seconds(120))
                            try await self?.renew(client, token: token)
                        }
                    }
                    group.addTask { [weak self] in
                        while !Task.isCancelled {
                            _ = try await client.notice(ws)
                            try await self?.update(client, token: token)
                        }
                    }
                    do { _ = try await group.next(); group.cancelAll() }
                    catch { ws.cancel(with: .goingAway, reason: nil); group.cancelAll(); throw error }
                }
            } catch {
                guard generation == token, !Task.isCancelled else { return }
                socket?.cancel(with: .goingAway, reason: nil); socket = nil
                historyTask?.cancel()
                await historyTask?.value
                guard generation == token, !Task.isCancelled else { return }
                if let held = error as? XRPCError, held.isLeaseHeld, state == .acquiring {
                    do {
                        let prior = try await client.resolveOwnLease(); try current(token)
                        lease = nil; lastError = nil; move(.held)
                        let wait = LeaseWait(until: prior.expiresAt); previousSession = wait
                        while wait.remaining(at: Date()) > 0 {
                            try current(token); now = Date()
                            try await Task.sleep(for: .seconds(max(0.01, min(1, prior.expiresAt.timeIntervalSinceNow))))
                        }
                        try current(token); previousSession = nil; now = Date(); continue
                    } catch {
                        guard generation == token, !Task.isCancelled else { return }
                        previousSession = nil
                        if let missing = error as? XRPCError, missing.code == "LeaseNotFound" { move(.lost); continue }
                        lastError = "LEASE LOOKUP: " + error.localizedDescription
                    }
                } else { lastError = state.rawValue.uppercased() + ": " + error.localizedDescription }
                if let rpc = error as? XRPCError, rpc.status == 403 {
                    move(.background); run = nil; return
                }
                move(.lost)
                if let error = error as? XRPCError, error.code == "LeaseMismatch" { lease = nil }
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }; delay = min(delay * 2, 30)
            }
        }
    }
    private func renew(_ client: Mailbox, token: UInt64) async throws {
        try current(token); guard let lease else { throw ProtocolError.invalid("Missing lease") }
        let renewed = try await client.renew(lease); try current(token); self.lease = renewed
        registerPush()
    }
    private func registerPush() {
        guard let client, let lease, lease.expiresAt > Date(), leasedGeneration == generation, run != nil, let device = pushDevice,
              device != registeredDevice, pushTask == nil else { return }
        let token = generation
        pushStatus = "Registering for push…"
        pushTask = Task {
            do {
                try await client.register(device)
                try current(token)
                registeredDevice = device
                pushStatus = "Push registered. Delivery depends on the server."
            } catch {
                if token == generation, !Task.isCancelled { pushStatus = "Push registration failed. Will retry on lease renewal." }
            }
            if token == generation, !Task.isCancelled {
                pushTask = nil
                if device != pushDevice { registerPush() }
            }
        }
    }
    private func update(_ client: Mailbox, token: UInt64) async throws {
        try current(token); guard let lease else { throw ProtocolError.invalid("Missing lease") }
        move(.notice)
        await historyTask?.value
        try current(token)
        try await catchUp(client, lease: lease, token: token); try current(token)
        presentation.update(messages.reversed().map(\.id)); move(.caughtUp)
    }
    private func catchUp(_ client: Mailbox, lease: Lease, token: UInt64) async throws {
        try await syncInbox(from: cursor, list: { request in
            let page = try await client.inboxPage(request); try current(token); return page
        }, commit: { request, events, next in
            try await applyPage(events, cursor: next, client: client, lease: lease, token: token, snapshot: !request.isForward)
            if presentation.loading { presentationPreferences = preferences; presentation.finish(messages.reversed().map(\.id)) }
            else { presentation.update(messages.reversed().map(\.id)) }
        })
    }
    func loadOlder() {
        guard let before = cursor.before else { return }
        loadHistory(before: before)
    }
    private func loadHistory(before: Int64, target: PushTap? = nil) {
        guard state == .live, historyTask == nil, let client, let lease else { return }
        let token = generation
        loadingOlder = true
        historyTask = Task {
            defer { if token == generation { loadingOlder = false; historyTask = nil } }
            do {
                let page = try await client.inboxPage(.older(before), limit: target == nil ? InboxRead.size : 1)
                try current(token)
                guard page.latest >= (cursor.through ?? 0) else { throw ProtocolError.invalid("Mailbox reset. Refresh to reload recent mail.") }
                let events = try page.events.reversed().filter { event in
                    guard let target else { return true }
                    return try event.required("seq").number == target.seq && event.required("receipt").required("message").required("messageId").text == target.messageId
                }
                var next = cursor
                if target == nil { next.before = page.next }
                try await applyPage(events, cursor: next, client: client, lease: lease, token: token, snapshot: true, history: true)
                if target == nil {
                    presentation.addHistory(try events.map { try eventMailID($0) }, in: messages.reversed().map(\.id))
                }
                if let target, route(for: target) == nil { lastError = "Notification message is no longer available." }
            } catch {
                if token == generation, !Task.isCancelled { lastError = error.localizedDescription }
            }
        }
    }
    func loadPushTarget(_ target: PushTap) {
        if let seq = target.seq { loadHistory(before: seq + 1, target: target) }
    }
    func route(for target: PushTap) -> ChatRoute? {
        let matches = messages.filter { $0.outgoingTo == nil && $0.message["messageId"] == .string(target.messageId) }
        let candidates = target.seq == nil ? matches : matches.filter { $0.admissionSeq == target.seq }
        guard candidates.count == 1, let item = candidates.first,
              let thread = threads.first(where: { $0.mailIds.contains(item.id) }) else { return nil }
        return thread.itemId == nil ? .conversation(item.sender, focus: false) : .desk(thread.id)
    }
    private func applyPage(_ events: [Value], cursor next: InboxCursor, client: Mailbox, lease: Lease, token: UInt64, snapshot: Bool, history: Bool = false) async throws {
        guard !events.isEmpty || next != cursor else { return }
        let historicalIDs = history ? Set(try events.map { try eventMailID($0) }) : []
        for event in events {
            try current(token)
            try await process(event, client: client, lease: lease, token: token, snapshot: snapshot, history: history)
            presentation.loaded(presentation.progress + 1)
        }
        try current(token)
        if history { mergeInboxHistory(&messages, ids: historicalIDs) }
        try saveInbox(at: next)
        cursor = next
        if !events.isEmpty { now = Date(); armSnoozeTimer(); cancelClosedNotifications() }
    }
    private func process(_ event: Value, client: Mailbox, lease: Lease, token: UInt64, snapshot: Bool, history: Bool) async throws {
        let receipt = try event.required("receipt"), message = try receipt.required("message")
        let sender = try message.required("senderDid").text, tid = try message.required("messageId").text
        let id = sender + "/" + tid, status = try receipt.required("state").text
        let kind = event["$type"]
        guard kind == .string(Mailbox.namespace + "defs#messageEvent") || kind == .string(Mailbox.namespace + "defs#receiptEvent") else { throw ProtocolError.invalid("Unknown mailbox event") }
        let admission = kind == .string(Mailbox.namespace + "defs#messageEvent") ? try event.required("seq").number : nil
        if let index = messages.firstIndex(where: { $0.id == id }) {
            if snapshot || admission == nil { messages[index].receipt = status }
            if let admission { messages[index].admissionSeq = admission }
        }
        if sender == phoneDid, snapshot || admission == nil,
           let key = preferences.first(where: { $0.value.outgoingRef?["messageId"] == .string(tid) && $0.value.outgoingRef?["senderDid"] == .string(sender) })?.key {
            preferences[key]?.answerReceipt = status
        }
        if let index = copies.firstIndex(where: { $0.id == id }) {
            if snapshot || admission == nil { copies[index].receipt = status }
            try await receiveCopy(copies[index], client: client, lease: lease, token: token)
            return
        }
        guard let envelope = event["envelope"] else {
            guard event["$type"] == .string(Mailbox.namespace + "defs#receiptEvent") else { throw ProtocolError.invalid("Unknown mailbox event") }; return
        }
        guard event["$type"] == .string(Mailbox.namespace + "defs#messageEvent") else { throw ProtocolError.invalid("Unknown mailbox event") }
        guard messages.allSatisfy({ $0.id != id }) else { return }
        let aad = try envelope.required("aad")
        guard aad["senderDid"] == .string(sender), aad["messageId"] == .string(tid) else { throw ProtocolError.invalid("Receipt/envelope mismatch") }
        let unknown = peers[sender] == nil
        if unknown { try await refreshPeer(sender, client: client, token: token) }
        func open() throws -> Value {
            guard peerChanges[sender] == nil else { throw ProtocolError.invalid("Peer document changed. Accept in Identity before verifying.") }
            return try Envelope.open(envelope, did: client.identity.did, keyId: client.identity.encryptionId, key: client.identity.encryption) { did, id in
                guard let peer = peers[did] else { throw ProtocolError.invalid("Sender document unavailable") }; return try peer.signingKey(id)
            }
        }
        let payload: Value
        do { payload = try open() }
        catch {
            guard !unknown else { throw error }
            try await refreshPeer(sender, client: client, token: token)
            payload = try open()
        }
        let routed = try OpenedPhoneMessage.route(payload, message: message,
            time: receipt["time"].flatMap { try? $0.text } ?? ISO8601DateFormatter.fractional.string(from: Date()), receipt: status)
        let item: MailItem
        switch routed {
        case let .copy(copy):
            copies.append(copy)
            try await receiveCopy(copy, client: client, lease: lease, token: token)
            return
        case let .mail(mail): item = mail
        }
        let text = item.text
        _ = try item.record()
        _ = try inboxThreadAddress(item, messages: messages, preferences: preferences)
        var displayed = status
        if status == "accepted" || status == "queued" {
            do {
                let delivered = try await client.transition("deliver", message: message, lease: lease); try current(token)
                displayed = try delivered.required("state").text
            } catch let error as XRPCError where error.code == "InvalidTransition" {
                // Admission events are immutable; the current message may already
                // be acked/expired. Its later receipt event supplies the real state.
                // Never offer ACK for this unresolved historical state.
                displayed = "historical"
            }
        }
        try current(token)
        let received = MailItem(id: id, message: message, sender: sender, text: text, receipt: displayed, replyTo: payload["replyTo"], admissionSeq: admission)
        let address = try inboxThreadAddress(received, messages: messages, preferences: preferences)
        if history { messages.append(received); return }
        guard try appendInboxMessage(received, messages: &messages, preferences: &preferences) else { return }
        let threadId = try inboxThreadKey(sender: sender, project: address.project, itemId: address.itemId)
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [threadId]); center.removeDeliveredNotifications(withIdentifiers: [threadId])
    }
    private func receiveCopy(_ copy: CarbonCopy, client: Mailbox, lease: Lease, token: UInt64) async throws {
        // Both transitions address only the independently sealed copy. Ack means
        // received by this phone, never that the primary recipient read it.
        var status = copy.receipt
        do {
            status = try await copy.receive { operation, message in
                let receipt = try await client.transition(operation, message: message, lease: lease); try current(token)
                return try receipt.required("state").text
            }
        } catch let error as XRPCError where error.code == "InvalidTransition" {
            status = "historical" // Later receipt events establish the real copy state.
        }
        if let index = copies.firstIndex(where: { $0.id == copy.id }) { copies[index].receipt = status }
    }
    func acknowledge(_ item: MailItem) async {
        guard state == .live, let client, let lease else { return }; let token = generation
        do {
            let receipt = try await client.transition("ack", message: item.message, lease: lease); try current(token)
            if let i = messages.firstIndex(where: { $0.id == item.id }) { messages[i].receipt = try receipt.required("state").text; try saveInbox() }
        } catch { if generation == token { lastError = error.localizedDescription } }
    }
    private func savePreferences(_ prefs: ThreadPreferences, for id: String) throws {
        let previous = preferences[id]; preferences[id] = prefs
        do { try saveInbox(); presentationPreferences[id] = prefs } catch { preferences[id] = previous; throw error }
    }
    private func saveInbox(at next: InboxCursor? = nil) throws {
        try writeLocal("inbox.json", inboxFile(messages: messages, copies: copies, preferences: preferences, cursor: next ?? cursor).jsonData())
    }
    func archive(_ thread: InboxThread) async {
        guard state == .live else { return }
        for item in messages.filter({ thread.mailIds.contains($0.id) && $0.outgoingTo == nil && $0.receipt == "delivered" }) {
            await acknowledge(item)
            guard messages.first(where: { $0.id == item.id })?.receipt == "acked" else { return }
        }
        do {
            guard state == .live, threads.first(where: { $0.id == thread.id })?.mailIds == thread.mailIds else { return }
            var prefs = preferences[thread.id] ?? ThreadPreferences(); prefs.archived = true; prefs.snoozedUntil = nil
            try savePreferences(prefs, for: thread.id)
            UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [thread.id])
        } catch { lastError = error.localizedDescription }
    }
    func restore(_ thread: InboxThread) {
        do {
            var prefs = preferences[thread.id] ?? ThreadPreferences(); prefs.archived = false
            try savePreferences(prefs, for: thread.id)
        } catch { lastError = error.localizedDescription }
    }
    func snooze(_ thread: InboxThread, choice: SnoozeChoice) async {
        guard thread.state == .open || thread.state == .sent else { return }
        do {
            let center = UNUserNotificationCenter.current()
            guard try await center.requestAuthorization(options: [.alert, .sound]) else { throw ProtocolError.invalid("Allow notifications to snooze with a reminder") }
            guard let current = threads.first(where: { $0.id == thread.id }), current.mailIds == thread.mailIds, current.state == .open || current.state == .sent else { return }
            let until = choice.date(from: Date())
            let content = UNMutableNotificationContent(); content.title = "Rat King"; content.body = "A snoozed thread is ready."; content.sound = .default
            try await center.add(UNNotificationRequest(identifier: thread.id, content: content, trigger: UNTimeIntervalNotificationTrigger(timeInterval: max(1, until.timeIntervalSinceNow), repeats: false)))
            guard threads.first(where: { $0.id == thread.id })?.mailIds == thread.mailIds else { center.removePendingNotificationRequests(withIdentifiers: [thread.id]); return }
            var prefs = preferences[thread.id] ?? ThreadPreferences(); prefs.snoozedUntil = until
            try savePreferences(prefs, for: thread.id); now = Date(); armSnoozeTimer()
        } catch {
            UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [thread.id]); lastError = error.localizedDescription
        }
    }
    private func cancelClosedNotifications() {
        let closed = threads.filter { $0.state == .resolved || $0.state == .superseded }.map(\.id)
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: closed); center.removeDeliveredNotifications(withIdentifiers: closed)
    }
    private func armSnoozeTimer() {
        snoozeTimer?.cancel()
        guard let next = threads.compactMap(\.snoozedUntil).filter({ $0 > now }).min() else { return }
        snoozeTimer = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(max(0, next.timeIntervalSinceNow))) } catch { return }
            guard let self else { return }; self.now = Date(); self.armSnoozeTimer()
        }
    }
    private func tid() -> String {
        let timestamp = UInt64(Date().timeIntervalSince1970 * 1_000_000)
        var value = (timestamp << 10) | UInt64(UInt16.random(in: 0..<1024))
        if value <= lastTid { value = lastTid + 1 }; lastTid = value
        let alphabet = Array("234567abcdefghijklmnopqrstuvwxyz"); var result = ""
        for _ in 0..<13 { result.insert(alphabet[Int(value & 31)], at: result.startIndex); value >>= 5 }; return result
    }
    // New messages and replies carry a one-line summary inside the signed payload.
    func send(to did: String, text: String, summary: String = "") async {
        guard !hasPendingSend else { return }
        await sendBytes(to: did, bytes: outgoing(text, summary: summary), plaintext: true)
    }
    @discardableResult func reply(to item: MailItem, text: String, summary: String = "") async -> SendOutcome {
        if ApprovalReplyTarget(item) != nil { return .refused("Open the approval ask to review your reply.") }
        guard item.outgoingTo == nil, !hasPendingSend else { return .notConfirmed }
        return await sendBytes(to: item.sender, bytes: outgoing(text, summary: summary), replyTo: item.message, plaintext: true)
    }
    func approvalSendBlock(_ target: ApprovalReplyTarget, retry: Bool) -> String? {
        if state != .live { return "Phone is not connected." }
        if sending { return "Another send is in progress." }
        if hasPendingSend, !(retry && canRetryApproval(target)) { return composeNotice }
        if retry, !canRetryApproval(target) { return "The saved reply changed. Reopen the original approval ask." }
        return nil
    }
    func sendApproval(_ target: ApprovalReplyTarget, retry: Bool) async -> SendOutcome {
        if let reason = approvalSendBlock(target, retry: retry) { return .refused(reason) }
        if retry { return await sendBytes(to: "", bytes: Data()) }
        return await sendBytes(to: target.mail.sender, bytes: outgoing("yes", summary: "yes"),
            replyTo: target.mail.message, plaintext: true, approvalAction: target.action)
    }
    private func outgoing(_ text: String, summary: String) -> Data {
        guard !text.isEmpty, let did = client?.identity.did else { return Data(text.utf8) }
        return Data(MessageText.outgoing(body: text, summary: summary, senderDid: did).utf8)
    }
    func answer(_ thread: InboxThread, values: [String: String], rows: [String: [String]], note: String) async -> String? {
        guard state == .live, !sending, !hasPendingSend, let currentThread = threads.first(where: { $0.id == thread.id }), currentThread.state == .open, let card = currentThread.card, let tid = currentThread.cardTid else { return "Answer can’t be sent right now." }
        lastError = nil
        do {
            let record = try DeskRecord.answer(card: card, inReplyTo: tid, values: values, rows: rows, note: note)
            await sendBytes(to: thread.sender, bytes: try record.jsonData(), threadId: thread.id)
        } catch { lastError = error.localizedDescription }
        return lastError
    }
    @discardableResult func retryPendingSend(answering threadId: String? = nil) async -> SendOutcome {
        if hasPendingApproval { return .refused(composeNotice) }
        guard hasPendingSend, pendingAnswerThread == threadId else { return .notConfirmed }
        return await sendBytes(to: "", bytes: Data())
    }
    @discardableResult private func sendBytes(to did: String, bytes: Data, threadId: String? = nil, replyTo: Value? = nil, plaintext: Bool = false, approvalAction: String? = nil) async -> SendOutcome {
        guard state == .live, !sending, let client, let lease else { return .notConfirmed }
        lastError = nil
        sending = true; defer { sending = false }; let token = generation
        do {
            if pending == nil {
                guard bytes.count <= 60_000, !bytes.isEmpty, did.hasPrefix("did:") else { throw ProtocolError.invalid("Select a peer and enter a message (up to 60 KB)") }
                try await refreshPeer(did, client: client, token: token)
                guard let peer = peers[did], peerChanges[did] == nil else { throw ProtocolError.invalid("Peer document needs acceptance in Identity") }
                let (id, key) = try peer.encryptionKey(), messageId = tid()
                var fields: [String: Value] = ["version": .int(1), "suite": plaintext ? Envelope.plaintextSuite : Envelope.suite, "aad": .map(["senderDid": .string(client.identity.did), "recipientDid": .string(did), "recipientKeyId": .string(id), "messageId": .string(messageId)]), "body": .bytes(bytes)]
                if let replyTo { fields["replyTo"] = replyTo }
                let payload = Value.map(fields)
                let sealed = try Envelope.seal(payload: payload, signingKeyId: client.identity.signingId, sign: client.identity.sign, recipient: key)
                var saved: [String: Value] = ["envelope": sealed]
                if let approvalAction { saved["approvalAction"] = .string(approvalAction) }
                if let threadId { saved["threadId"] = .string(threadId); saved["answer"] = try Value.json(bytes) }
                // Replies and new messages keep a local copy so the conversation shows them.
                if threadId == nil {
                    let ref: Value = .map(["senderDid": .string(client.identity.did), "messageId": .string(messageId)])
                    saved["reply"] = MailItem(id: client.identity.did + "/" + messageId, message: ref, sender: client.identity.did, text: String(decoding: bytes, as: UTF8.self), receipt: "accepted", replyTo: replyTo, outgoingTo: did).wire
                }
                let entry = Value.map(saved)
                try writeLocal("outbox.json", entry.jsonData()); pending = entry; hasPendingSend = true
            }
            guard let pending else { return .notConfirmed }
            // Legacy encrypted outbox entries remain retryable after upgrade.
            var body = lease.fence; body["envelope"] = pending["envelope"] ?? pending
            let receipt = try await client.call("mailbox.send", body: .map(body)).required("receipt"); try current(token)
            let accepted = try receipt.required("state").text
            guard ["accepted", "queued", "delivered", "acked"].contains(accepted) else { throw ProtocolError.invalid("Send not admitted: " + accepted) }
            if let target = try pending["threadId"]?.text {
                var prefs = preferences[target] ?? ThreadPreferences(); prefs.state = threadState(prefs.state, .answered); prefs.answer = pending["answer"]; prefs.answerReceipt = accepted
                let aad = try (pending["envelope"] ?? pending).required("aad")
                prefs.outgoingRef = .map(["senderDid": try aad.required("senderDid"), "messageId": try aad.required("messageId")])
                try savePreferences(prefs, for: target)
            }
            if let reply = pending["reply"] {
                var item = try MailItem(reply); item.receipt = accepted
                try appendInboxMessage(item, messages: &messages, preferences: &preferences); try saveInbox()
                let address = try inboxThreadAddress(item, messages: messages, preferences: preferences)
                let threadKey = try inboxThreadKey(sender: item.threadPeer, project: address.project, itemId: address.itemId)
                let center = UNUserNotificationCenter.current()
                center.removePendingNotificationRequests(withIdentifiers: [threadKey]); center.removeDeliveredNotifications(withIdentifiers: [threadKey])
                now = Date(); armSnoozeTimer()
                presentation.showLocal(item.id)
            }
            try FileManager.default.removeItem(at: directory().appendingPathComponent("outbox.json"))
            self.pending = nil; hasPendingSend = false; lastSend = try receipt.required("state").text; lastError = nil
            return .confirmed
        } catch {
            if generation == token { lastError = error.localizedDescription }
            return .notConfirmed
        }
    }
}
