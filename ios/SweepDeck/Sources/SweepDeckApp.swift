import SwiftUI
import UIKit
import WebKit

private let widgetHosts: [String] = [
    "viralsweep.com", "gleam.io", "woobox.com", "shortstack.com", "secondstreetapp.com",
    "promosimple.com", "wyng.com", "rafflecopter.com", "airbaton.net", "dja.com",
    "eprize.com", "mardenkane.com", "fooji.com", "typeform.com", "jotform.com",
]

private func isSafeHTTPURL(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(), (scheme == "https" || scheme == "http"),
          let host = url.host, !host.isEmpty else { return false }
    return true
}

private func sameOrigin(_ lhs: URL?, _ rhs: URL?) -> Bool {
    guard let a = lhs, let b = rhs else { return false }
    let aScheme = a.scheme?.lowercased()
    let bScheme = b.scheme?.lowercased()
    let aPort = a.port ?? (aScheme == "https" ? 443 : 80)
    let bPort = b.port ?? (bScheme == "https" ? 443 : 80)
    return aScheme == bScheme && a.host?.lowercased() == b.host?.lowercased() && aPort == bPort
}

private func cleanHostName(_ raw: String) -> String {
    raw.lowercased().replacingOccurrences(of: "^www\\.", with: "", options: .regularExpression)
}

private func hostMatchesAllowed(_ host: String, allowedHost: String) -> Bool {
    let clean = cleanHostName(host)
    guard !clean.isEmpty else { return false }
    let expected = cleanHostName(allowedHost)
    if !expected.isEmpty && (clean == expected || clean.hasSuffix(".\(expected)")) { return true }
    return widgetHosts.contains { w in clean == w || clean.hasSuffix(".\(w)") }
}

struct SweepTarget: Identifiable {
    let id: Int
    let url: URL
    let platform: String
    let title: String
}

/// Prevents WKUserContentController from strongly retaining view coordinators.
final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}

/// Forwards messages from the persistent warm Instagram WKWebView to the active sheet coordinator.
final class ForwardScriptHandler: NSObject, WKScriptMessageHandler {
    weak var active: WKScriptMessageHandler?
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        active?.userContentController(controller, didReceive: message)
    }
}

private func isInstagramTarget(platform: String, url: URL) -> Bool {
    let host = cleanHostName(url.host ?? "")
    return platform == "instagram" || host == "instagram.com" || host.hasSuffix(".instagram.com")
}

// Native WebKit content blocker: strips third-party ad networks, programmatic bidders,
// trackers, and ad containers in C++ before first paint. First-party sponsor pages,
// forms, and captchas (reCAPTCHA, hCaptcha, Turnstile) are never blocked.
private let trackerBlockRulesJSON = """
[
  {
    "trigger": {
      "url-filter": "^https?://([^/]+\\\\.)?(googletagmanager\\\\.com|google-analytics\\\\.com|doubleclick\\\\.net|googlesyndication\\\\.com|googleadservices\\\\.com|adservice\\\\.google\\\\.com|imasdk\\\\.googleapis\\\\.com|2mdn\\\\.net|connect\\\\.facebook\\\\.net|analytics\\\\.tiktok\\\\.com|bat\\\\.bing\\\\.com|snap\\\\.licdn\\\\.com|static\\\\.hotjar\\\\.com|criteo\\\\.com|criteo\\\\.net|taboola\\\\.com|outbrain\\\\.com|clarity\\\\.ms|fullstory\\\\.com|quantserve\\\\.com|adroll\\\\.com|scorecardresearch\\\\.com|newrelic\\\\.com|nr-data\\\\.net|amazon-adsystem\\\\.com|adnxs\\\\.com|rubiconproject\\\\.com|pubmatic\\\\.com|openx\\\\.net|casalemedia\\\\.com|indexww\\\\.com|33across\\\\.com|sharethrough\\\\.com|triplelift\\\\.com|lijit\\\\.com|sovrn\\\\.com|smartadserver\\\\.com|media\\\\.net|bidswitch\\\\.net|adsrvr\\\\.org|rlcdn\\\\.com|crwdcntrl\\\\.net|demdex\\\\.net|bluekai\\\\.com|krxd\\\\.net|exelator\\\\.com|lotame\\\\.com|mediavine\\\\.com|adthrive\\\\.com|cafemedia\\\\.com|raptive\\\\.com|ezoic\\\\.net|ezodn\\\\.com|freestar\\\\.com|nitropay\\\\.com|mgid\\\\.com|revcontent\\\\.com|zergnet\\\\.com|connatix\\\\.com|gumgum\\\\.com|yieldmo\\\\.com|teads\\\\.tv|spotxchange\\\\.com|springserve\\\\.com|moatads\\\\.com|doubleverify\\\\.com|adsafeprotected\\\\.com|serving-sys\\\\.com|flashtalking\\\\.com|innovid\\\\.com|popads\\\\.net|popcash\\\\.net|propellerads\\\\.com)/",
      "load-type": ["third-party"]
    },
    "action": { "type": "block" }
  },
  {
    "trigger": { "url-filter": ".*" },
    "action": {
      "type": "css-display-none",
      "selector": "ins.adsbygoogle, [id^='google_ads_iframe'], [id^='div-gpt-ad'], [data-ad-slot], [data-google-query-id], .OUTBRAIN, [id^='taboola-'], [class*='adthrive'], [class*='raptive-'], [class*='mv-ad-'], [id^='mediavine-'], [id^='ezoic-pub-ad'], .ezoic-ad, [class*='sticky-ad'], [id*='sticky-ad']"
    }
  },
  {
    "trigger": {
      "url-filter": "^https?://([^/]+\\\\.)?instagram\\\\.com/(logging/|ajax/bz|api/v1/logging/|logging_client_events)"
    },
    "action": { "type": "block" }
  }
]
"""

final class AppModel: ObservableObject {
    @Published var serverURL: String
    @Published var apiToken: String
    @Published var showSettings: Bool
    @Published var realm: String = UserDefaults.standard.string(forKey: "sweepdeck_realm") ?? "web"
    @Published var openIgInNativeApp: Bool = UserDefaults.standard.object(forKey: "sweepdeck_ig_native_app") as? Bool ?? false
    @Published var activeSweep: SweepTarget?
    @Published var autofillScript: String = ""
    @Published var recipes: [String: Any] = [:]
    @Published var profile: [String: Any]

    let sharedProcessPool = WKProcessPool()
    var trackerRuleList: WKContentRuleList?
    weak var deckWebView: WKWebView?
    private var warmIgWebView: WKWebView?
    private let igScriptProxy = ForwardScriptHandler()

    init() {
        let savedURL = KeychainStore.get("server_url") ?? ""
        self.serverURL = savedURL
        self.apiToken = KeychainStore.get("api_token") ?? ""
        self.profile = KeychainStore.getJSONObject("profile_json")
        self.showSettings = savedURL.isEmpty
        if let bundled = Bundle.main.url(forResource: "autofill", withExtension: "js"),
           let src = try? String(contentsOf: bundled, encoding: .utf8) {
            self.autofillScript = src
        }
        WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: "sweepdeck-adblock-v3",
            encodedContentRuleList: trackerBlockRulesJSON
        ) { [weak self] list, _ in
            DispatchQueue.main.async { self?.trackerRuleList = list }
        }
    }

    func acquireIgWebView(coordinator: WKNavigationDelegate & WKScriptMessageHandler) -> WKWebView {
        igScriptProxy.active = coordinator
        if let existing = warmIgWebView {
            existing.navigationDelegate = coordinator
            return existing
        }
        let cfg = WKWebViewConfiguration()
        cfg.processPool = sharedProcessPool
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = .all
        let ucc = WKUserContentController()
        if let rules = trackerRuleList { ucc.add(rules) }
        ucc.add(igScriptProxy, contentWorld: .defaultClient, name: "sweepdeck")
        if !autofillScript.isEmpty {
            ucc.addUserScript(WKUserScript(
                source: autofillScript,
                injectionTime: .atDocumentEnd,
                forMainFrameOnly: false,
                in: .defaultClient
            ))
        }
        cfg.userContentController = ucc
        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.allowsBackForwardNavigationGestures = true
        wv.navigationDelegate = coordinator
        warmIgWebView = wv
        return wv
    }

    func releaseIgWebView(_ webView: WKWebView) {
        if warmIgWebView === webView {
            webView.navigationDelegate = nil
            igScriptProxy.active = nil
        }
    }

    var normalizedBaseURL: URL? {
        let trimmed = serverURL.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !trimmed.isEmpty, let url = URL(string: trimmed), isSafeHTTPURL(url) else { return nil }
        return url
    }

    func saveSettings(url: String, token: String) {
        let clean = url.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let cleanToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        serverURL = clean
        apiToken = cleanToken
        KeychainStore.set(clean, for: "server_url")
        KeychainStore.set(cleanToken, for: "api_token")
        showSettings = false
        Task { await refreshRemoteAssets() }
    }

    func saveProfile(_ newProfile: [String: Any]) {
        profile = newProfile
        KeychainStore.setJSONObject(newProfile, for: "profile_json")
    }

    @MainActor
    func refreshRemoteAssets() async {
        guard let base = normalizedBaseURL else { return }
        if let scriptURL = URL(string: "\(base.absoluteString)/autofill.js") {
            var req = URLRequest(url: scriptURL)
            req.cachePolicy = .reloadIgnoringLocalCacheData
            if let (data, resp) = try? await URLSession.shared.data(for: req),
               let http = resp as? HTTPURLResponse, http.statusCode == 200,
               let src = String(data: data, encoding: .utf8), src.contains("__sweepdeckAutofill") {
                self.autofillScript = src
            }
        }
        if let recURL = URL(string: "\(base.absoluteString)/api/recipes") {
            var req = URLRequest(url: recURL)
            if !apiToken.isEmpty {
                req.setValue("Bearer \(apiToken)", forHTTPHeaderField: "Authorization")
            }
            if let (data, resp) = try? await URLSession.shared.data(for: req),
               let http = resp as? HTTPURLResponse, http.statusCode == 200,
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let map = obj["recipes"] as? [String: Any] {
                self.recipes = map
            }
        }
    }

    func sendToDeck(_ payload: [String: Any]) {
        guard let expectedOrigin = normalizedBaseURL else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, let wv = self.deckWebView, sameOrigin(wv.url, expectedOrigin) else { return }
            wv.callAsyncJavaScript(
                "window.__sweepdeckNativeReceive && window.__sweepdeckNativeReceive(payload);",
                arguments: ["payload": payload],
                in: nil,
                in: .page,
                completionHandler: nil
            )
        }
    }

    func setRealm(_ next: String) {
        let clean = next == "instagram" ? "instagram" : "web"
        realm = clean
        UserDefaults.standard.set(clean, forKey: "sweepdeck_realm")
        sendToDeck(["type": "setRealm", "realm": clean])
    }

    func setOpenIgInNativeApp(_ enabled: Bool) {
        openIgInNativeApp = enabled
        UserDefaults.standard.set(enabled, forKey: "sweepdeck_ig_native_app")
    }

    func markEntered(sweepId: Int) {
        DispatchQueue.main.async { [weak self] in
            self?.activeSweep = nil
            self?.sendToDeck(["type": "entered", "sweepId": sweepId])
        }
    }
}

@main
struct SweepDeckApp: App {
    @StateObject private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            RootView(model: model)
                .preferredColorScheme(.dark)
        }
    }
}

struct RootView: View {
    @ObservedObject var model: AppModel

    var body: some View {
        NavigationStack {
            Group {
                if let url = model.normalizedBaseURL, !model.showSettings {
                    DeckWebView(url: url, model: model)
                        .ignoresSafeArea(edges: .bottom)
                        .task { await model.refreshRemoteAssets() }
                } else {
                    SettingsView(model: model)
                }
            }
            .navigationTitle(model.showSettings ? "Settings" : "SweepDeck")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if !model.showSettings && model.normalizedBaseURL != nil {
                        Button {
                            model.deckWebView?.reloadFromOrigin()
                            Task { await model.refreshRemoteAssets() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                }
                ToolbarItem(placement: .principal) {
                    if !model.showSettings && model.normalizedBaseURL != nil {
                        Picker("Mode", selection: Binding(
                            get: { model.realm },
                            set: { model.setRealm($0) }
                        )) {
                            Text("Web").tag("web")
                            Text("Instagram").tag("instagram")
                        }
                        .pickerStyle(.segmented)
                        .frame(width: 190)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        model.showSettings.toggle()
                    } label: {
                        Image(systemName: model.showSettings ? "xmark.circle" : "gearshape")
                    }
                }
            }
        }
        .tint(model.realm == "instagram" ? .pink : .green)
        .sheet(item: $model.activeSweep) { sweep in
            SponsorBrowserSheet(sweep: sweep, model: model)
        }
    }
}

struct SettingsView: View {
    @ObservedObject var model: AppModel
    @State private var urlInput: String = ""
    @State private var tokenInput: String = ""
    @State private var testStatus: String = ""
    @State private var testing = false

    var body: some View {
        Form {
            Section(header: Text("SweepDeck Server"), footer: Text("Enter your Cloudflare Worker URL (https://sweepdeck.<account>.workers.dev) and API token. Saved in iPhone Keychain only.")) {
                TextField("https://sweepdeck.example.workers.dev", text: $urlInput)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                SecureField("API Passphrase / Token", text: $tokenInput)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            }

            Section(header: Text("Instagram"), footer: Text("Copies your random comment + tags and opens the post directly in the native Instagram app (zero web lag). Turn off to use the in-app browser.")) {
                Toggle("Open in Instagram App", isOn: Binding(
                    get: { model.openIgInNativeApp },
                    set: { model.setOpenIgInNativeApp($0) }
                ))
            }

            Section {
                Button(testing ? "Checking..." : "Test Connection") {
                    Task { await testConnection() }
                }
                .disabled(testing || urlInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                if !testStatus.isEmpty {
                    Text(testStatus).font(.footnote).foregroundStyle(.secondary)
                }

                Button("Save & Open Deck") {
                    model.saveSettings(url: urlInput, token: tokenInput)
                }
                .buttonStyle(.borderedProminent)
                .disabled(urlInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .onAppear {
            urlInput = model.serverURL
            tokenInput = model.apiToken
        }
    }

    @MainActor
    private func testConnection() async {
        testing = true
        defer { testing = false }
        let base = urlInput.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(base)/api/stats") else {
            testStatus = "Invalid URL"
            return
        }
        var req = URLRequest(url: url)
        let tok = tokenInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if !tok.isEmpty { req.setValue("Bearer \(tok)", forHTTPHeaderField: "Authorization") }
        do {
            let (_, resp) = try await URLSession.shared.data(for: req)
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            testStatus = code == 200 ? "Connected! Ready to swipe." : (code == 401 ? "Server reachable, but token was rejected (401)." : "Server returned HTTP \(code).")
        } catch {
            testStatus = "Could not reach server: \(error.localizedDescription)"
        }
    }
}

struct DeckWebView: UIViewRepresentable {
    let url: URL
    @ObservedObject var model: AppModel

    func makeCoordinator() -> Coordinator { Coordinator(model: model, deckOrigin: url) }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.processPool = model.sharedProcessPool
        cfg.allowsInlineMediaPlayback = true
        let ucc = WKUserContentController()
        ucc.add(WeakScriptHandler(context.coordinator), name: "sweepdeck")
        ucc.addUserScript(WKUserScript(
            source: "window.__SWEEPDECK_NATIVE__ = true;",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        cfg.userContentController = ucc

        let webView = WKWebView(frame: .zero, configuration: cfg)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 11/255, green: 16/255, blue: 32/255, alpha: 1)
        model.deckWebView = webView
        context.coordinator.lastLoadedURL = url
        webView.load(URLRequest(url: url))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.deckOrigin = url
        if context.coordinator.lastLoadedURL != url {
            context.coordinator.lastLoadedURL = url
            webView.load(URLRequest(url: url))
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        let model: AppModel
        var deckOrigin: URL
        var lastLoadedURL: URL?

        init(model: AppModel, deckOrigin: URL) {
            self.model = model
            self.deckOrigin = deckOrigin
        }

        // Keep only the configured SweepDeck origin inside DeckWebView; external links open in Safari.
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard navigationAction.targetFrame?.isMainFrame ?? true else {
                decisionHandler(.allow)
                return
            }
            if let dest = navigationAction.request.url, sameOrigin(dest, deckOrigin) {
                decisionHandler(.allow)
            } else {
                if let dest = navigationAction.request.url, isSafeHTTPURL(dest) {
                    UIApplication.shared.open(dest)
                }
                decisionHandler(.cancel)
            }
        }

        // Handle target="_blank" links (Direct Link / Official Rules) by opening Safari.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let dest = navigationAction.request.url, isSafeHTTPURL(dest) {
                UIApplication.shared.open(dest)
            }
            return nil
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard sameOrigin(webView.url, deckOrigin) else { return }
            model.sendToDeck([
                "type": "ready",
                "apiToken": model.apiToken,
                "profile": model.profile,
                "realm": model.realm,
                "nativeRealmSwitcher": true,
            ])
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            // Only accept bridge commands from the verified SweepDeck main-frame origin.
            guard message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.host.lowercased() == deckOrigin.host?.lowercased(),
                  message.frameInfo.securityOrigin.protocol.lowercased() == deckOrigin.scheme?.lowercased(),
                  let body = message.body as? [String: Any],
                  let type = body["type"] as? String else { return }
            if type == "saveProfile", let prof = body["profile"] as? [String: Any] {
                DispatchQueue.main.async { self.model.saveProfile(prof) }
            } else if type == "open", let sweep = body["sweep"] as? [String: Any],
                      let urlStr = sweep["url"] as? String,
                      let targetURL = URL(string: urlStr),
                      isSafeHTTPURL(targetURL) {
                if let prof = body["profile"] as? [String: Any] {
                    DispatchQueue.main.async { self.model.saveProfile(prof) }
                }
                let id = (sweep["id"] as? Int) ?? Int((sweep["id"] as? Double) ?? 0)
                let platform = (sweep["platform"] as? String) ?? "generic"
                let title = (sweep["title"] as? String) ?? targetURL.host ?? "Sweepstakes"
                let isIg = isInstagramTarget(platform: platform, url: targetURL)
                let igComment = ((body["profile"] as? [String: Any])?["igComment"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                DispatchQueue.main.async {
                    if isIg && !igComment.isEmpty {
                        UIPasteboard.general.string = igComment
                    }
                    if isIg && self.model.openIgInNativeApp {
                        UIApplication.shared.open(targetURL, options: [.universalLinksOnly: true]) { opened in
                            if !opened {
                                DispatchQueue.main.async {
                                    self.model.activeSweep = SweepTarget(id: id, url: targetURL, platform: platform, title: title)
                                }
                            }
                        }
                    } else {
                        self.model.activeSweep = SweepTarget(id: id, url: targetURL, platform: platform, title: title)
                    }
                }
            }
        }
    }
}

struct SponsorBrowserSheet: View {
    let sweep: SweepTarget
    @ObservedObject var model: AppModel
    @State private var currentURL: URL
    @State private var loadProgress: Double = 0.05
    @State private var refillNonce = 0

    init(sweep: SweepTarget, model: AppModel) {
        self.sweep = sweep
        self.model = model
        _currentURL = State(initialValue: sweep.url)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if loadProgress < 1.0 {
                    ProgressView(value: loadProgress)
                        .progressViewStyle(.linear)
                        .tint(.accentColor)
                }
                SponsorWebView(sweep: sweep, model: model, currentURL: $currentURL, loadProgress: $loadProgress, refillNonce: refillNonce)
                    .ignoresSafeArea(edges: .bottom)
            }
            .navigationTitle(sweep.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Close") { model.activeSweep = nil }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button("Re-fill") { refillNonce += 1 }
                    Button {
                        if isSafeHTTPURL(currentURL) { UIApplication.shared.open(currentURL) }
                    } label: {
                        Image(systemName: "safari")
                    }
                    Button("Entered") {
                        model.markEntered(sweepId: sweep.id)
                    }
                    .fontWeight(.semibold)
                }
            }
        }
    }
}

private func buildFillPayload(sweep: SweepTarget, host: String, profile: [String: Any], recipes: [String: Any]) -> [String: Any] {
    let clean = cleanHostName(host)
    var payload: [String: Any] = [
        "sweep": ["id": sweep.id, "url": sweep.url.absoluteString, "platform": sweep.platform, "title": sweep.title],
        "allowedHost": clean,
        "widgetHosts": widgetHosts,
        "profile": profile,
    ]
    if let recipe = recipes[clean] {
        payload["recipe"] = recipe
    }
    return payload
}

struct SponsorWebView: UIViewRepresentable {
    let sweep: SweepTarget
    @ObservedObject var model: AppModel
    @Binding var currentURL: URL
    @Binding var loadProgress: Double
    let refillNonce: Int

    func makeCoordinator() -> Coordinator { Coordinator(sweep: sweep, model: model, currentURL: $currentURL, loadProgress: $loadProgress) }

    func makeUIView(context: Context) -> WKWebView {
        if isInstagramTarget(platform: sweep.platform, url: sweep.url) {
            let webView = model.acquireIgWebView(coordinator: context.coordinator)
            context.coordinator.attach(webView)
            if webView.url != sweep.url {
                webView.load(URLRequest(url: sweep.url))
            } else {
                context.coordinator.fillAllVerifiedFrames(forceCurrentHost: true)
            }
            return webView
        }

        let cfg = WKWebViewConfiguration()
        cfg.processPool = model.sharedProcessPool
        cfg.allowsInlineMediaPlayback = true
        let ucc = WKUserContentController()
        if let rules = model.trackerRuleList {
            ucc.add(rules)
        }
        // Run autofill and its message bridge in WKContentWorld.defaultClient (isolated from page JS).
        // Profile PII is never embedded in a WKUserScript; Swift dispatches it only to verified frames.
        ucc.add(WeakScriptHandler(context.coordinator), contentWorld: .defaultClient, name: "sweepdeck")

        if !model.autofillScript.isEmpty {
            ucc.addUserScript(WKUserScript(
                source: model.autofillScript,
                injectionTime: .atDocumentEnd,
                forMainFrameOnly: false,
                in: .defaultClient
            ))
        }
        cfg.userContentController = ucc

        let webView = WKWebView(frame: .zero, configuration: cfg)
        webView.allowsBackForwardNavigationGestures = true
        webView.navigationDelegate = context.coordinator
        context.coordinator.attach(webView)
        webView.load(URLRequest(url: sweep.url))
        return webView
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.model.releaseIgWebView(webView)
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        if context.coordinator.lastRefillNonce != refillNonce {
            context.coordinator.lastRefillNonce = refillNonce
            context.coordinator.fillAllVerifiedFrames(forceCurrentHost: true)
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        let sweep: SweepTarget
        let model: AppModel
        @Binding var currentURL: URL
        @Binding var loadProgress: Double
        weak var webView: WKWebView?
        private var progressObs: NSKeyValueObservation?
        var lastRefillNonce = 0
        var allowedHost: String
        var lockedLandingHost = false
        var verifiedFrames: [String: WKFrameInfo] = [:]

        init(sweep: SweepTarget, model: AppModel, currentURL: Binding<URL>, loadProgress: Binding<Double>) {
            self.sweep = sweep
            self.model = model
            self._currentURL = currentURL
            self._loadProgress = loadProgress
            self.allowedHost = cleanHostName(sweep.url.host ?? "")
        }

        func attach(_ wv: WKWebView) {
            self.webView = wv
            progressObs = wv.observe(\.estimatedProgress, options: [.new]) { [weak self] view, _ in
                let p = max(0.05, view.estimatedProgress)
                DispatchQueue.main.async { self?.loadProgress = p }
            }
        }

        deinit {
            progressObs?.invalidate()
        }

        private func frameKey(_ info: WKFrameInfo) -> String {
            "\(info.isMainFrame ? "main" : "sub")|\(info.securityOrigin.protocol)|\(info.securityOrigin.host)|\(info.securityOrigin.port)|\(info.request.url?.absoluteString ?? "")"
        }

        private func fillFrame(_ frameInfo: WKFrameInfo) {
            guard let wv = webView else { return }
            let frameHost = frameInfo.securityOrigin.host
            guard hostMatchesAllowed(frameHost, allowedHost: allowedHost) else { return }
            let payload = buildFillPayload(
                sweep: sweep,
                host: allowedHost,
                profile: model.profile,
                recipes: model.recipes
            )
            wv.callAsyncJavaScript(
                "return window.__sweepdeckAutofill ? window.__sweepdeckAutofill.runFill(payload) : null;",
                arguments: ["payload": payload],
                in: frameInfo,
                in: .defaultClient,
                completionHandler: nil
            )
        }

        func fillAllVerifiedFrames(forceCurrentHost: Bool) {
            guard let wv = webView else { return }
            if forceCurrentHost, let h = wv.url?.host, !h.isEmpty {
                allowedHost = cleanHostName(h)
            }
            if verifiedFrames.isEmpty {
                let payload = buildFillPayload(
                    sweep: sweep,
                    host: allowedHost,
                    profile: model.profile,
                    recipes: model.recipes
                )
                wv.callAsyncJavaScript(
                    "return window.__sweepdeckAutofill ? window.__sweepdeckAutofill.runFill(payload) : null;",
                    arguments: ["payload": payload],
                    in: nil,
                    in: .defaultClient,
                    completionHandler: nil
                )
                return
            }
            for frame in verifiedFrames.values {
                fillFrame(frame)
            }
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            verifiedFrames.removeAll()
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard let u = webView.url else { return }
            DispatchQueue.main.async { self.currentURL = u }
            // Allow a single initial redirect (e.g. shortener -> sponsor landing host).
            if !lockedLandingHost {
                lockedLandingHost = true
                let landed = cleanHostName(u.host ?? "")
                if !landed.isEmpty { allowedHost = landed }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                    self?.fillAllVerifiedFrames(forceCurrentHost: false)
                }
            }
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let body = message.body as? [String: Any],
                  let type = body["type"] as? String else { return }
            let originHost = message.frameInfo.securityOrigin.host

            if type == "SWEEPDECK_FRAME_READY" {
                // Allow initial main-frame redirect host once before locking.
                if message.frameInfo.isMainFrame && !lockedLandingHost && !originHost.isEmpty {
                    allowedHost = cleanHostName(originHost)
                    lockedLandingHost = true
                }
                guard hostMatchesAllowed(originHost, allowedHost: allowedHost) else { return }
                verifiedFrames[frameKey(message.frameInfo)] = message.frameInfo
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { [weak self] in
                    self?.fillFrame(message.frameInfo)
                }
            } else if type == "SWEEPDECK_SUBMITTED" {
                guard hostMatchesAllowed(originHost, allowedHost: allowedHost) else { return }
                model.markEntered(sweepId: sweep.id)
            } else if type == "SWEEPDECK_REFILL" {
                fillAllVerifiedFrames(forceCurrentHost: true)
            }
        }
    }
}
