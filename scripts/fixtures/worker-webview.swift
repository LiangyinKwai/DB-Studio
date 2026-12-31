import Cocoa
import WebKit

// Serve only the generated test page and the workers' production entry
// points and chunks. No HTTP listener or persistent WebView storage.
final class Bridge: NSObject, WKURLSchemeHandler, WKScriptMessageHandler, WKNavigationDelegate {
    private let base = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        .appendingPathComponent("dist/src")
    private let probe = URL(fileURLWithPath: CommandLine.arguments[1])
    private let csp = CommandLine.arguments[2]

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url, url.host == "localhost" else {
            task.didFailWithError(URLError(.badURL))
            return
        }
        let data: Data?
        switch url.path {
        case "/index.html":
            data = Data("<!doctype html><meta charset='utf-8'><script type='module' src='/src/probe.js'></script>".utf8)
        case "/src/probe.js":
            data = try? Data(contentsOf: probe)
        case "/src/import-worker.js", "/src/sql-format-worker.js":
            data = try? Data(contentsOf: base.appendingPathComponent(url.lastPathComponent))
        case "/src/chunks/" + url.lastPathComponent where url.path.hasSuffix(".js"):
            let chunks = base.appendingPathComponent("chunks")
            data = try? Data(contentsOf: chunks.appendingPathComponent(url.lastPathComponent))
        default:
            data = nil
        }
        guard let body = data else {
            print("Missing local resource", url.path)
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        let headers = [
            "Content-Type": url.path == "/index.html" ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
            "Access-Control-Allow-Origin": "tauri://localhost",
            "Content-Security-Policy": csp
        ]
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
        task.didReceive(response)
        task.didReceive(body)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let report = String(describing: message.body)
        print(report)
        exit(report.hasPrefix("PASS ") ? 0 : 1)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        print(error)
        exit(2)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let bridge = Bridge()
let config = WKWebViewConfiguration()
// This headless test has no window. WebKit may suspend inactive pages,
// including the worker handshake and its fallback timer.
if #available(macOS 14.0, *) { config.preferences.inactiveSchedulingPolicy = .none }
config.websiteDataStore = .nonPersistent()
config.setURLSchemeHandler(bridge, forURLScheme: "tauri")
config.userContentController.add(bridge, name: "report")
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 1060, height: 680), configuration: config)
view.navigationDelegate = bridge
DispatchQueue.main.asyncAfter(deadline: .now() + 60) {
    print("WKWebView test timed out. Build the frontend first.")
    exit(3)
}
view.load(URLRequest(url: URL(string: "tauri://localhost/index.html")!))
app.run()
