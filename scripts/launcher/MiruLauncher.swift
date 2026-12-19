import SwiftUI
import AppKit
import Foundation

// MARK: - App metadata

/// Runtime payload bundled inside release builds (Contents/Resources/app).
enum BundleWorkspace {
    static func bundledAppDir() -> String? {
        guard let res = Bundle.main.resourceURL?.appendingPathComponent("app").path else { return nil }
        let fm = FileManager.default
        guard fm.fileExists(atPath: res + "/scripts/deploy.sh"),
              fm.fileExists(atPath: res + "/backend/app/main.py") else { return nil }
        return res
    }

    static var appVersion: String {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "dev"
    }

    /// Install/refresh the bundled runtime into the writable workspace while
    /// preserving user data (data/, logs/, runtime/, models/, .venv/, ~/models).
    static func installIfNeeded() {
        guard let bundleDir = bundledAppDir() else { return }
        let fm = FileManager.default
        let dest = AppInfo.fallbackRoot
        let version = appVersion
        let marker = dest + "/runtime/bundle_version"
        let scriptsOK = fm.fileExists(atPath: dest + "/scripts/deploy.sh")
        let distOK = fm.fileExists(atPath: dest + "/frontend/dist/index.html")
        if scriptsOK, distOK,
           let cur = try? String(contentsOfFile: marker, encoding: .utf8),
           cur.trimmingCharacters(in: .whitespacesAndNewlines) == version {
            return
        }
        try? fm.createDirectory(atPath: dest, withIntermediateDirectories: true)

        func copyTree(_ rel: String) {
            let src = bundleDir + "/" + rel
            guard fm.fileExists(atPath: src) else { return }
            let dst = dest + "/" + rel
            try? fm.removeItem(atPath: dst)
            let parent = (dst as NSString).deletingLastPathComponent
            try? fm.createDirectory(atPath: parent, withIntermediateDirectories: true)
            do {
                try fm.copyItem(atPath: src, toPath: dst)
            } catch {
                // Best effort: leave any previous copy in place.
            }
        }

        copyTree("backend")
        copyTree("scripts")
        copyTree("licenses")
        copyTree("frontend/dist")
        for f in ["LICENSE", "THIRD_PARTY_NOTICES.md"] {
            let src = bundleDir + "/" + f
            if fm.fileExists(atPath: src) {
                let dst = dest + "/" + f
                try? fm.removeItem(atPath: dst)
                try? fm.copyItem(atPath: src, toPath: dst)
            }
        }
        if let files = try? fm.contentsOfDirectory(atPath: dest + "/scripts") {
            for f in files where f.hasSuffix(".sh") || f.hasSuffix(".py") {
                try? fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: dest + "/scripts/" + f)
            }
        }
        try? fm.createDirectory(atPath: dest + "/runtime", withIntermediateDirectories: true)
        try? version.write(toFile: marker, atomically: true, encoding: .utf8)
    }
}

enum AppInfo {
    // Writable workspace used by release builds (and as a last-resort guess
    // when the launcher cannot locate the repository). Override with MIRU_HOME.
    static var fallbackRoot: String {
        let env = ProcessInfo.processInfo.environment
        if let home = env["MIRU_HOME"], !home.isEmpty { return (home as NSString).expandingTildeInPath }
        return (NSHomeDirectory() as NSString).appendingPathComponent("MIRU")
    }
    static let defaultPorts = (splash: 8090, backend: 8788)

    static let resolution: (root: String, bundled: Bool) = {
        let env = ProcessInfo.processInfo.environment
        if let root = env["MIRU_ROOT"], !root.isEmpty { return (root, false) }
        var candidates: [String] = []
        candidates.append(Bundle.main.bundleURL.deletingLastPathComponent().path)
        if let exe = Bundle.main.executableURL {
            var url = exe.deletingLastPathComponent()
            for _ in 0..<6 {
                candidates.append(url.path)
                url = url.deletingLastPathComponent()
            }
        }
        if let cwd = FileManager.default.currentDirectoryPath as String? { candidates.append(cwd) }
        let fm = FileManager.default
        for c in candidates {
            if fm.fileExists(atPath: c + "/scripts/start-model.sh") && fm.fileExists(atPath: c + "/scripts/start-backend.sh") {
                return (c, false)
            }
        }
        if BundleWorkspace.bundledAppDir() != nil {
            BundleWorkspace.installIfNeeded()
            return (fallbackRoot, true)
        }
        return (fallbackRoot, false)
    }()

    static var projectRoot: String { resolution.root }
    static var usesBundledWorkspace: Bool { resolution.bundled }

    static var splashURL: URL { URL(string: "http://127.0.0.1:\(defaultPorts.splash)/health")! }
    static var backendBaseURL: URL { URL(string: "http://127.0.0.1:\(defaultPorts.backend)")! }
    static var pageURL: URL { backendBaseURL }
}

// MARK: - Health probing

struct BackendHealth: Decodable {
    struct LLM: Decodable {
        let ok: Bool?
        let model: String?
        let context_length: Int?
        let vision: Bool?
        let latency_ms: Double?
    }
    struct Service: Decodable {
        let status: String?
        let model: String?
        let error: String?
    }
    let ok: Bool?
    let version: String?
    let llm: LLM?
    let tts: Service?
    let asr: Service?
}

struct ModelsInfoResponse: Decodable {
    struct Item: Decodable {
        let context_length: Int?
        let max_model_len: Int?
    }
    let data: [Item]?
}

enum StatusProbe {
    static func httpData(_ url: URL, timeout: TimeInterval = 1.6) async -> (Data, Int)? {
        var request = URLRequest(url: url)
        request.timeoutInterval = timeout
        request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        let session = URLSession(configuration: config)
        defer { session.finishTasksAndInvalidate() }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { return nil }
            return (data, http.statusCode)
        } catch {
            return nil
        }
    }

    static func splashHealthy() async -> Bool {
        guard let (_, code) = await httpData(AppInfo.splashURL) else { return false }
        return (200..<400).contains(code)
    }

    static func backendHealth() async -> BackendHealth? {
        let url = AppInfo.backendBaseURL.appendingPathComponent("api/health")
        guard let (data, code) = await httpData(url), (200..<400).contains(code) else { return nil }
        return try? JSONDecoder().decode(BackendHealth.self, from: data)
    }

    static func splashContextLength() async -> Int? {
        let url = URL(string: "http://127.0.0.1:\(AppInfo.defaultPorts.splash)/v1/models")!
        guard let (data, code) = await httpData(url), (200..<400).contains(code) else { return nil }
        let info = try? JSONDecoder().decode(ModelsInfoResponse.self, from: data)
        return info?.data?.first?.context_length ?? info?.data?.first?.max_model_len
    }
}

// MARK: - Process helpers

enum ScriptRunner {
    static var extraPathDirs: [String] {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "\(home)/.local/bin",
            "\(home)/.local/share/fnm/aliases/default/bin",
            "\(home)/.volta/bin",
            "\(home)/.nvm/current/bin",
        ]
    }

    static func augmentedEnvironment() -> [String: String] {
        var env = ProcessInfo.processInfo.environment
        let extra = extraPathDirs.joined(separator: ":")
        let current = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        env["PATH"] = extra + ":" + current
        env["MIRU_LAUNCHER"] = "1"
        if AppInfo.usesBundledWorkspace {
            env["MIRU_BUNDLED_FRONTEND"] = "1"
        }
        return env
    }

    /// Blocking stop used when the app is quitting.
    static func stopAllSync(root: String) {
        let script = root + "/scripts/stop.sh"
        guard FileManager.default.fileExists(atPath: script) else { return }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/bash")
        proc.arguments = [script, "all"]
        proc.currentDirectoryURL = URL(fileURLWithPath: root)
        proc.environment = augmentedEnvironment()
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            proc.waitUntilExit()
        } catch {
            /* ignore */
        }
    }
}

// MARK: - Deployment detection

enum DeploymentChecker {
    static func expand(_ raw: String) -> String {
        if raw.hasPrefix("~/") {
            return FileManager.default.homeDirectoryForCurrentUser.path + String(raw.dropFirst(1))
        }
        return raw
    }

    static func commandExists(_ name: String) -> Bool {
        let fm = FileManager.default
        var dirs = ScriptRunner.extraPathDirs
        let envPath = ProcessInfo.processInfo.environment["PATH"] ?? ""
        dirs.append(contentsOf: envPath.split(separator: ":").map(String.init))
        for dir in dirs {
            let path = dir + "/" + name
            if fm.isExecutableFile(atPath: path) { return true }
        }
        return false
    }

    static func missingItems(projectRoot: String) -> [String] {
        let fm = FileManager.default
        let env = ProcessInfo.processInfo.environment
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        var missing: [String] = []

        func require(_ path: String) -> Bool {
            fm.fileExists(atPath: (path as NSString).expandingTildeInPath)
        }
        func requireAll(_ paths: [String]) -> Bool {
            paths.allSatisfy { require($0) }
        }

        if !requireAll([projectRoot + "/.venv/bin/uvicorn"]) {
            missing.append("Python 环境")
        }
        if !requireAll([projectRoot + "/frontend/dist/index.html"]) {
            missing.append("前端构建")
            if !commandExists("node") || !commandExists("npm") {
                missing.append("Node.js")
            }
        }
        let ttsRoot = projectRoot + "/models/tts-qwen3-1.7b-8bit"
        let asrRoot = projectRoot + "/models/asr-qwen3-0.6b-8bit"
        if !requireAll([asrRoot + "/config.json", asrRoot + "/model.safetensors"]) {
            missing.append("ASR 模型")
        }
        if !requireAll([ttsRoot + "/config.json", ttsRoot + "/model.safetensors"]) {
            missing.append("TTS 模型")
        }
        let qwenDir = expand(env["QWEN4_MODEL_DIR"] ?? "\(home)/models/Qwen4-35B-A3B-Uncensored-GGUF")
        let draftDir = expand(env["QWEN4_DRAFT_DIR"] ?? "\(home)/models/Qwen4-35B-A3B-Dflash2")
        let mmproj = expand(env["QWEN4_MMPROJ"] ?? "\(qwenDir)/mmproj-Qwen4-35B-A3B-Uncensored-BF16.gguf")
        let mainModel = "\(qwenDir)/Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf"
        if !requireAll([mainModel, mmproj]) || !requireAll([draftDir + "/config.json", draftDir + "/model.safetensors"]) {
            missing.append("Qwen4 大模型")
        }
        if !commandExists("splash") {
            missing.append("Splash 引擎")
        }
        if !commandExists("ffmpeg") {
            missing.append("ffmpeg")
        }
        return missing
    }
}

// MARK: - View model

@MainActor
final class LauncherViewModel: ObservableObject {
    @Published var splashRunning = false
    @Published var backendRunning = false
    @Published var backendHealth: BackendHealth?
    @Published var splashContextLength: Int?
    @Published var busy = false
    @Published var busyMessage = ""
    @Published var logs: [String] = []
    @Published var deploymentMissing: [String] = []
    @Published var deployProgress: Double?
    @Published var deployStage = ""

    let projectRoot = AppInfo.projectRoot
    static let contextOptions = ["16K", "32K", "64K", "128K", "256K", "512K", "1M"]
    static let maxContextTokens = 1_048_576
    private var lastSplash = false
    private var lastBackend = false
    private var lastMissingKey = ""
    private var lastProgressLogPct = -100
    private var lastProgressLogLabel = ""
    private let timeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss"
        return f
    }()

    init() {
        if AppInfo.usesBundledWorkspace {
            appendLog("MIRU 控制台已就绪（发布版）· 工作目录: \(projectRoot)")
        } else {
            appendLog("MIRU 控制台已就绪 · 项目目录: \(projectRoot)")
        }
        let missing = DeploymentChecker.missingItems(projectRoot: projectRoot)
        deploymentMissing = missing
        lastMissingKey = missing.joined(separator: ",")
        if !missing.isEmpty {
            appendLog("检测到缺少运行组件：\(missing.joined(separator: "、"))；点击「自动部署」或「一键启动」将自动下载模型并部署")
        }
    }

    func appendLog(_ text: String) {
        let clean = text.replacingOccurrences(of: "\r", with: "")
        let stamp = timeFormatter.string(from: Date())
        for line in clean.split(separator: "\n", omittingEmptySubsequences: false) {
            let s = String(line)
            if s.trimmingCharacters(in: .whitespaces).isEmpty { continue }
            logs.append("[\(stamp)] \(s)")
        }
        if logs.count > 500 {
            logs.removeFirst(logs.count - 500)
        }
    }

    func clearLogs() {
        logs.removeAll()
    }

    static func normalizedContextLabel(_ label: String) -> String? {
        let s = label
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .uppercased()
            .replacingOccurrences(of: " ", with: "")
        guard !s.isEmpty, parsedContextTokens(s) != nil else { return nil }
        return s
    }

    /// Parse a context size label: K = 1024, M = 1,000,000 (matching Splash).
    static func parsedContextTokens(_ label: String) -> Int? {
        let s = label
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .uppercased()
            .replacingOccurrences(of: " ", with: "")
        guard !s.isEmpty else { return nil }
        var numberPart = s
        var mult = 1
        if s.hasSuffix("K") {
            numberPart = String(s.dropLast())
            mult = 1024
        } else if s.hasSuffix("M") {
            numberPart = String(s.dropLast())
            mult = 1_000_000
        }
        guard let n = Int(numberPart), n > 0 else { return nil }
        return n * mult
    }

    static func contextTokens(_ label: String) -> Int {
        parsedContextTokens(label) ?? 0
    }

    static func contextValidationMessage(_ label: String) -> String? {
        guard let s = normalizedContextLabel(label), let tokens = parsedContextTokens(s) else {
            return "格式无效，请输入如 512K / 1M / 1048576"
        }
        if tokens < 4096 { return "上下文过小（至少 4K）" }
        if tokens > maxContextTokens { return "超过模型上限 1M（1048576 tokens）" }
        return nil
    }

    private func normalizedContextLabel(_ label: String) -> String {
        LauncherViewModel.normalizedContextLabel(label) ?? "256K"
    }

    private func envForContext(_ label: String) -> [String: String] {
        let clean = normalizedContextLabel(label)
        return [
            "SPLASH_CTX": clean,
            "MIRU_CONTEXT_WINDOW": String(LauncherViewModel.contextTokens(clean)),
        ]
    }

    func refreshStatus() async {
        let b = await StatusProbe.backendHealth()
        let bRunning = b != nil
        var s = false
        if let health = b, let llmOk = health.llm?.ok {
            s = llmOk
        } else {
            s = await StatusProbe.splashHealthy()
        }
        if let ctx = b?.llm?.context_length {
            splashContextLength = ctx
        } else if s {
            if let ctx = await StatusProbe.splashContextLength() {
                splashContextLength = ctx
            }
        } else {
            splashContextLength = nil
        }
        if s != lastSplash {
            lastSplash = s
            appendLog(s ? "模型服务 (Splash) 已就绪" : "模型服务 (Splash) 未运行")
        }
        if bRunning != lastBackend {
            lastBackend = bRunning
            appendLog(bRunning ? "对话后端已就绪 · \(AppInfo.pageURL.absoluteString)" : "对话后端未运行")
        }
        splashRunning = s
        backendRunning = bRunning
        backendHealth = b

        let hadMissing = !deploymentMissing.isEmpty
        let missing = DeploymentChecker.missingItems(projectRoot: projectRoot)
        let key = missing.joined(separator: ",")
        if key != lastMissingKey {
            lastMissingKey = key
            if !missing.isEmpty {
                appendLog("检测到缺少运行组件：\(missing.joined(separator: "、"))")
            } else if hadMissing {
                appendLog("运行环境组件齐全")
            }
        }
        deploymentMissing = missing
    }

    var overallText: String {
        if busy { return busyMessage.isEmpty ? "处理中…" : busyMessage }
        if splashRunning && backendRunning { return "运行中" }
        if splashRunning || backendRunning { return "部分运行" }
        return "已停止"
    }

    var overallRunning: Bool { splashRunning && backendRunning }

    func openPage() {
        NSWorkspace.shared.open(AppInfo.pageURL)
    }

    func revealLogs() {
        let logsDir = URL(fileURLWithPath: projectRoot).appendingPathComponent("logs")
        NSWorkspace.shared.activateFileViewerSelecting([logsDir])
    }

    /// Start services; on a fresh machine with missing components, deploy first
    /// (downloads models with live progress) and then start automatically.
    func startServices(contextLabel: String) {
        guard !busy else { return }
        busy = true
        let missing = DeploymentChecker.missingItems(projectRoot: projectRoot)
        deploymentMissing = missing
        Task {
            if !missing.isEmpty {
                appendLog("检测到尚未部署/缺少组件（\(missing.joined(separator: "、"))），开始自动部署…")
                let ok = await deployFlow(contextLabel: contextLabel)
                if !ok {
                    finishBusy()
                    return
                }
            }
            await startFlow(contextLabel: contextLabel)
        }
    }

    /// Explicit automatic deployment: download models / install deps / build,
    /// then start all services.
    func deployAndStart(contextLabel: String) {
        guard !busy else { return }
        busy = true
        Task {
            let ok = await deployFlow(contextLabel: contextLabel)
            if !ok {
                finishBusy()
                return
            }
            await startFlow(contextLabel: contextLabel)
        }
    }

    func stopServices() {
        guard !busy else { return }
        busy = true
        busyMessage = "正在停止服务…"
        deployProgress = nil
        deployStage = ""
        appendLog("──────── 停止服务 ────────")
        Task {
            let code = await runScript("stop.sh", ["all"])
            await refreshStatus()
            finishBusy()
            if code == 0 {
                appendLog("✓ 服务已停止")
            } else {
                appendLog("停止服务脚本返回 \(code)，请检查进程状态")
            }
        }
    }

    func restartServices(contextLabel: String) {
        guard !busy else { return }
        busy = true
        deployProgress = nil
        deployStage = ""
        let clean = normalizedContextLabel(contextLabel)
        appendLog("──────── 重启服务（上下文 \(clean)） ────────")
        Task {
            busyMessage = "正在停止旧服务…"
            _ = await runScript("stop.sh", ["all"])
            await refreshStatus()
            let missing = DeploymentChecker.missingItems(projectRoot: projectRoot)
            deploymentMissing = missing
            lastMissingKey = missing.joined(separator: ",")
            if !missing.isEmpty {
                appendLog("检测到缺少组件（\(missing.joined(separator: "、"))），先自动部署…")
                let ok = await deployFlow(contextLabel: contextLabel)
                if !ok {
                    finishBusy()
                    return
                }
            }
            await startFlow(contextLabel: contextLabel)
        }
    }

    private func finishBusy() {
        busy = false
        busyMessage = ""
        deployProgress = nil
        deployStage = ""
    }

    /// Runs scripts/deploy.sh with streamed progress; assumes busy == true.
    private func deployFlow(contextLabel: String) async -> Bool {
        deployProgress = 0
        deployStage = "准备自动部署…"
        busyMessage = "准备自动部署…"
        lastProgressLogPct = -100
        lastProgressLogLabel = ""
        appendLog("──────── 自动部署 ────────")
        let code = await runScript("deploy.sh", ["--no-start"], extraEnv: envForContext(contextLabel))
        let missing = DeploymentChecker.missingItems(projectRoot: projectRoot)
        deploymentMissing = missing
        lastMissingKey = missing.joined(separator: ",")
        if code != 0 {
            appendLog("自动部署失败 (exit \(code))，请查看上方日志")
            deployProgress = nil
            deployStage = ""
            return false
        }
        if !missing.isEmpty {
            appendLog("自动部署脚本已结束，但仍缺少：\(missing.joined(separator: "、"))")
            deployProgress = nil
            deployStage = ""
            return false
        }
        deployProgress = 1.0
        busyMessage = "自动部署完成"
        appendLog("✓ 自动部署完成")
        return true
    }

    /// Starts Splash + backend with the selected context window; assumes busy == true.
    private func startFlow(contextLabel: String) async {
        deployProgress = nil
        deployStage = ""
        let clean = normalizedContextLabel(contextLabel)
        let tokens = LauncherViewModel.contextTokens(clean)
        let env = envForContext(clean)
        appendLog("──────── 启动服务（上下文 \(clean)） ────────")

        let runningCtx = splashContextLength ?? backendHealth?.llm?.context_length
        if splashRunning, let current = runningCtx, current != tokens {
            appendLog("模型服务当前上下文为 \(current / 1024)K，与选择的 \(clean) 不同，正在重启全部服务以同步…")
            _ = await runScript("stop.sh", ["all"])
            await refreshStatus()
        } else if backendRunning && !splashRunning {
            appendLog("检测到后端单独运行，先重启后端以同步服务状态…")
            _ = await runScript("stop.sh", ["backend"])
            await refreshStatus()
        }

        busyMessage = "正在启动模型服务（\(clean)）…"
        let modelCode = await runScript("start-model.sh", [], extraEnv: env)
        if modelCode != 0 {
            appendLog("模型服务启动失败 (exit \(modelCode))，请检查 logs/splash.log")
            finishBusy()
            return
        }
        busyMessage = "正在启动对话后端…"
        let backendCode = await runScript(
            "start-backend.sh",
            [],
            extraEnv: ["MIRU_CONTEXT_WINDOW": String(tokens)]
        )
        if backendCode != 0 {
            appendLog("对话后端启动失败 (exit \(backendCode))，请检查 logs/backend.log")
            finishBusy()
            return
        }
        await refreshStatus()
        finishBusy()
        appendLog("✓ 全部服务已启动，页面地址：\(AppInfo.pageURL.absoluteString)")
        let autoOpen = UserDefaults.standard.bool(forKey: "miru.autoOpen")
        if autoOpen && backendRunning {
            openPage()
        }
    }

    /// Handle one output line from a script (progress protocol or regular log).
    private func consumeLine(_ line: String) {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { return }
        if trimmed.hasPrefix("MIRU_PROGRESS ") {
            let rest = trimmed.dropFirst("MIRU_PROGRESS ".count)
            guard let sp = rest.firstIndex(of: " ") else { return }
            let pctStr = String(rest[..<sp])
            let msg = String(rest[rest.index(after: sp)...]).trimmingCharacters(in: .whitespaces)
            guard let pct = Double(pctStr) else { return }
            let clamped = max(0, min(100, pct))
            deployProgress = clamped / 100.0
            if !msg.isEmpty {
                busyMessage = msg
                deployStage = msg
                let label = msg.split(separator: ":").first.map(String.init) ?? msg
                let ipct = Int(clamped)
                if label != lastProgressLogLabel || ipct >= lastProgressLogPct + 5 || (ipct >= 100 && lastProgressLogPct < 100) {
                    lastProgressLogLabel = label
                    lastProgressLogPct = ipct
                    appendLog("[\(ipct)%] \(msg)")
                }
            }
            return
        }
        appendLog(trimmed)
    }

    /// Run one of scripts/*.sh with streamed output.
    private func runScript(
        _ scriptName: String,
        _ args: [String],
        extraEnv: [String: String] = [:]
    ) async -> Int32 {
        let root = projectRoot
        let scriptPath = root + "/scripts/" + scriptName
        guard FileManager.default.fileExists(atPath: scriptPath) else {
            appendLog("找不到脚本：\(scriptPath)")
            return 1
        }
        return await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self else {
                    continuation.resume(returning: 1)
                    return
                }
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: "/bin/bash")
                proc.arguments = [scriptPath] + args
                proc.currentDirectoryURL = URL(fileURLWithPath: root)
                var env = ScriptRunner.augmentedEnvironment()
                for (k, v) in extraEnv { env[k] = v }
                proc.environment = env
                let pipe = Pipe()
                proc.standardOutput = pipe
                proc.standardError = pipe
                let handle = pipe.fileHandleForReading
                let lock = NSLock()
                var buffer: [UInt8] = []

                let emitLines: ([UInt8]) -> Void = { bytes in
                    lock.lock()
                    buffer.append(contentsOf: bytes)
                    var lines: [String] = []
                    var start = 0
                    var i = 0
                    while i < buffer.count {
                        let b = buffer[i]
                        if b == 10 || b == 13 {
                            if i > start {
                                let slice = Array(buffer[start..<i])
                                lines.append(String(decoding: slice, as: UTF8.self))
                            }
                            if b == 13, i + 1 < buffer.count, buffer[i + 1] == 10 {
                                i += 1
                            }
                            start = i + 1
                        }
                        i += 1
                    }
                    if start > 0 {
                        buffer.removeFirst(start)
                    }
                    lock.unlock()
                    if !lines.isEmpty {
                        Task { @MainActor [weak self] in
                            for line in lines { self?.consumeLine(line) }
                        }
                    }
                }

                handle.readabilityHandler = { h in
                    let data = h.availableData
                    if data.isEmpty { return }
                    emitLines([UInt8](data))
                }

                proc.terminationHandler = { p in
                    handle.readabilityHandler = nil
                    let rest = handle.readDataToEndOfFile()
                    if !rest.isEmpty { emitLines([UInt8](rest)) }
                    lock.lock()
                    var trailing = ""
                    if !buffer.isEmpty {
                        trailing = String(decoding: buffer, as: UTF8.self)
                        buffer.removeAll()
                    }
                    lock.unlock()
                    if !trailing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Task { @MainActor [weak self] in self?.consumeLine(trailing) }
                    }
                    let code = p.terminationStatus
                    Task { @MainActor in
                        continuation.resume(returning: code)
                    }
                }

                do {
                    try proc.run()
                } catch {
                    handle.readabilityHandler = nil
                    Task { @MainActor [weak self] in
                        self?.appendLog("执行 \(scriptName) 失败：\(error.localizedDescription)")
                        continuation.resume(returning: 1)
                    }
                }
            }
        }
    }
}

// MARK: - App lifecycle

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        UserDefaults.standard.register(defaults: [
            "miru.autoOpen": true,
            "miru.stopOnQuit": true,
            "miru.contextSize": "256K",
        ])
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let stopOnQuit = UserDefaults.standard.object(forKey: "miru.stopOnQuit") as? Bool ?? true
        if stopOnQuit {
            ScriptRunner.stopAllSync(root: AppInfo.projectRoot)
        }
        return .terminateNow
    }
}

// MARK: - Views

struct ServiceCard: View {
    let title: String
    let subtitle: String
    let badge: String
    let running: Bool
    let lines: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                ZStack {
                    Circle().fill(running ? Color(red: 0.35, green: 0.92, blue: 0.62) : Color.white.opacity(0.22))
                        .frame(width: 9, height: 9)
                    if running {
                        Circle().fill(Color(red: 0.35, green: 0.92, blue: 0.62).opacity(0.28))
                            .frame(width: 18, height: 18)
                    }
                }
                Text(running ? "运行中" : "未运行")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(running ? Color(red: 0.66, green: 1.0, blue: 0.83) : Color.white.opacity(0.5))
                Spacer()
                Text(badge)
                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(Color.white.opacity(0.55))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(Color.white.opacity(0.06)))
            }
            Text(title)
                .font(.system(size: 17, weight: .bold, design: .rounded))
                .foregroundStyle(.white)
            Text(subtitle)
                .font(.system(size: 12))
                .foregroundStyle(Color.white.opacity(0.55))
            Divider().overlay(Color.white.opacity(0.09))
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    Text(line)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(Color.white.opacity(0.72))
                        .lineLimit(2)
                        .minimumScaleFactor(0.75)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .fill(Color.white.opacity(0.045))
                .overlay(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .stroke(
                            LinearGradient(
                                colors: [Color.white.opacity(0.14), Color.white.opacity(0.04)],
                                startPoint: .topLeading, endPoint: .bottomTrailing
                            ),
                            lineWidth: 1
                        )
                )
        )
    }
}

struct PrimaryButtonStyle: ButtonStyle {
    var colors: [Color]
    var disabled: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 14, weight: .semibold, design: .rounded))
            .foregroundStyle(.white.opacity(disabled ? 0.45 : 1))
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .frame(minWidth: 132)
            .background(
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .fill(
                        LinearGradient(
                            colors: colors.map { $0.opacity(disabled ? 0.35 : 1) },
                            startPoint: .topLeading, endPoint: .bottomTrailing
                        )
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 13, style: .continuous)
                            .stroke(Color.white.opacity(0.18), lineWidth: 1)
                    )
            )
            .shadow(color: colors.first?.opacity(disabled ? 0 : 0.35) ?? .clear, radius: 14, x: 0, y: 6)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .opacity(configuration.isPressed ? 0.9 : 1)
    }
}

struct SecondaryButtonStyle: ButtonStyle {
    var disabled: Bool = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13.5, weight: .semibold, design: .rounded))
            .foregroundStyle(.white.opacity(disabled ? 0.4 : 0.92))
            .padding(.horizontal, 18)
            .padding(.vertical, 11)
            .background(
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .fill(Color.white.opacity(configuration.isPressed ? 0.0 : 0.055))
                    .overlay(
                        RoundedRectangle(cornerRadius: 13, style: .continuous)
                            .stroke(Color.white.opacity(0.16), lineWidth: 1)
                    )
            )
            .opacity(disabled ? 0.85 : 1)
    }
}

struct ContentView: View {
    @StateObject private var vm = LauncherViewModel()
    @AppStorage("miru.autoOpen") private var autoOpen = true
    @AppStorage("miru.stopOnQuit") private var stopOnQuit = true
    @AppStorage("miru.contextSize") private var contextSize = "256K"

    private var selectedContextTokens: Int { LauncherViewModel.contextTokens(contextSize) }
    private var contextValidationError: String? {
        LauncherViewModel.contextValidationMessage(contextSize)
    }
    private var runningContextTokens: Int? {
        vm.splashContextLength ?? vm.backendHealth?.llm?.context_length
    }
    private func formatContextTokens(_ t: Int) -> String {
        if t == 1_000_000 { return "1M" }
        if t % 1024 == 0 { return "\(t / 1024)K" }
        return "\(t)"
    }
    private var runningContextLabel: String {
        guard let t = runningContextTokens else { return "—" }
        return formatContextTokens(t)
    }
    private var contextMismatch: Bool {
        guard contextValidationError == nil, let r = runningContextTokens else { return false }
        return r != selectedContextTokens
    }

    private var backendDetailLines: [String] {
        guard let h = vm.backendHealth else {
            return ["服务未启动", "等待启动后显示模型/语音状态"]
        }
        var lines: [String] = []
        if let llm = h.llm {
            let modelShort = (llm.model ?? "LLM").split(separator: "/").last.map(String.init) ?? (llm.model ?? "LLM")
            let ctx = llm.context_length.map { formatContextTokens($0) } ?? "-"
            let state = (llm.ok ?? false) ? "正常" : "异常"
            lines.append("LLM: \(state) · \(modelShort)")
            lines.append("上下文: \(ctx) · 视觉: \((llm.vision ?? false) ? "开" : "关") · \(String(format: "%.0f", llm.latency_ms ?? 0))ms")
        }
        if let tts = h.tts {
            let ready = tts.status == "ready"
            lines.append("TTS: \(ready ? "就绪" : (tts.status ?? "未知"))")
        }
        if let asr = h.asr {
            let ready = asr.status == "ready"
            lines.append("ASR: \(ready ? "就绪" : (asr.status ?? "未知"))")
        }
        lines.append("页面: \(AppInfo.pageURL.absoluteString)")
        return lines
    }

    private var splashDetailLines: [String] {
        var lines: [String] = []
        if vm.splashRunning {
            if let model = vm.backendHealth?.llm?.model {
                lines.append("模型: \(model)")
            } else {
                lines.append("本地大模型推理服务已就绪")
            }
            if let ctx = vm.splashContextLength {
                lines.append("上下文窗口: \(formatContextTokens(ctx))")
            }
            lines.append("端口: 127.0.0.1:\(AppInfo.defaultPorts.splash)")
        } else {
            lines.append("Qwen4 35B 本地推理服务")
            lines.append("端口: 127.0.0.1:\(AppInfo.defaultPorts.splash)")
        }
        return lines
    }

    var body: some View {
        ZStack {
            LinearGradient(
                colors: [
                    Color(red: 0.12, green: 0.075, blue: 0.17),
                    Color(red: 0.075, green: 0.045, blue: 0.11),
                    Color(red: 0.035, green: 0.025, blue: 0.06),
                ],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            .ignoresSafeArea()
            RadialGradient(
                colors: [Color(red: 1.0, green: 0.45, blue: 0.62).opacity(0.12), .clear],
                center: .topTrailing, startRadius: 20, endRadius: 520
            )
            .ignoresSafeArea()

            VStack(alignment: .leading, spacing: 16) {
                header
                HStack(alignment: .top, spacing: 14) {
                    ServiceCard(
                        title: "模型服务 Splash",
                        subtitle: "本地 Qwen4 大模型 · 视觉 / 语音推理入口",
                        badge: ":\(AppInfo.defaultPorts.splash)",
                        running: vm.splashRunning,
                        lines: splashDetailLines
                    )
                    ServiceCard(
                        title: "对话后端",
                        subtitle: "FastAPI 网关 · 同时托管 Web 页面与语音服务",
                        badge: ":\(AppInfo.defaultPorts.backend)",
                        running: vm.backendRunning,
                        lines: backendDetailLines
                    )
                }
                controls
                logPanel
                footer
            }
            .padding(22)
        }
        .frame(minWidth: 820, minHeight: 680)
        .preferredColorScheme(.dark)
        .task {
            await vm.refreshStatus()
            if ProcessInfo.processInfo.environment["MIRU_AUTOSTART"] == "1" && !vm.overallRunning && !vm.busy {
                vm.startServices(contextLabel: contextSize)
            }
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                await vm.refreshStatus()
            }
        }
    }

    private var header: some View {
        HStack(spacing: 14) {
            ZStack {
                Circle()
                    .fill(
                        LinearGradient(
                            colors: [Color(red: 1.0, green: 0.62, blue: 0.76), Color(red: 0.58, green: 0.42, blue: 1.0)],
                            startPoint: .topLeading, endPoint: .bottomTrailing
                        )
                    )
                    .frame(width: 48, height: 48)
                    .shadow(color: Color(red: 1.0, green: 0.5, blue: 0.7).opacity(0.35), radius: 16)
                Image(systemName: "sparkles")
                    .font(.system(size: 21, weight: .semibold))
                    .foregroundStyle(.white)
            }
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Text("MIRU · 镜语")
                        .font(.system(size: 22, weight: .bold, design: .rounded))
                        .foregroundStyle(.white)
                    Text("服务控制台")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Color(red: 1.0, green: 0.78, blue: 0.86).opacity(0.85))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(Color.white.opacity(0.08)))
                }
                Text("一键部署、启动与停止本地服务，并在浏览器中打开页面")
                    .font(.system(size: 12))
                    .foregroundStyle(Color.white.opacity(0.55))
            }
            Spacer()
            HStack(spacing: 7) {
                Circle()
                    .fill(vm.overallRunning ? Color(red: 0.35, green: 0.92, blue: 0.62) : (vm.busy ? Color(red: 1.0, green: 0.78, blue: 0.4) : Color.white.opacity(0.35)))
                    .frame(width: 8, height: 8)
                Text(vm.overallText)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.85))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(Capsule().fill(Color.white.opacity(0.06)).overlay(Capsule().stroke(Color.white.opacity(0.12), lineWidth: 1)))
        }
    }

    private var controls: some View {
        VStack(spacing: 12) {
            HStack(spacing: 10) {
                Button {
                    vm.startServices(contextLabel: contextSize)
                } label: {
                    Label("一键启动", systemImage: "play.fill")
                }
                .buttonStyle(PrimaryButtonStyle(
                    colors: [Color(red: 1.0, green: 0.5, blue: 0.68), Color(red: 0.58, green: 0.4, blue: 0.98)],
                    disabled: vm.busy || vm.overallRunning || contextValidationError != nil
                ))
                .disabled(vm.busy || vm.overallRunning || contextValidationError != nil)

                Button {
                    vm.stopServices()
                } label: {
                    Label("停止服务", systemImage: "stop.fill")
                }
                .buttonStyle(PrimaryButtonStyle(
                    colors: [Color(red: 0.42, green: 0.27, blue: 0.34), Color(red: 0.28, green: 0.2, blue: 0.28)],
                    disabled: vm.busy || (!vm.splashRunning && !vm.backendRunning)
                ))
                .disabled(vm.busy || (!vm.splashRunning && !vm.backendRunning))

                Button {
                    vm.restartServices(contextLabel: contextSize)
                } label: {
                    Label("重启服务", systemImage: "arrow.clockwise")
                }
                .buttonStyle(SecondaryButtonStyle(disabled: vm.busy || (!vm.splashRunning && !vm.backendRunning) || contextValidationError != nil))
                .disabled(vm.busy || (!vm.splashRunning && !vm.backendRunning) || contextValidationError != nil)

                Button {
                    vm.openPage()
                } label: {
                    Label("打开页面", systemImage: "safari")
                }
                .buttonStyle(SecondaryButtonStyle(disabled: !vm.backendRunning))
                .disabled(!vm.backendRunning)

                Spacer()
                if vm.busy {
                    ProgressView().controlSize(.small)
                }
            }
            HStack(spacing: 12) {
                HStack(spacing: 6) {
                    Image(systemName: "slider.horizontal.3")
                        .font(.system(size: 11.5))
                        .foregroundStyle(Color.white.opacity(0.55))
                    Text("上下文窗口")
                        .font(.system(size: 12))
                        .foregroundStyle(Color.white.opacity(0.72))
                    TextField("256K", text: $contextSize)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 11.5, design: .monospaced))
                        .multilineTextAlignment(.center)
                        .frame(width: 78)
                        .help("可选 16K–1M，也可直接输入如 768K、1024K、1048576（模型上限 1048576 tokens）")
                    Menu {
                        ForEach(LauncherViewModel.contextOptions, id: \.self) { opt in
                            Button(opt) { contextSize = opt }
                        }
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(Color.white.opacity(0.65))
                            .frame(width: 22, height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.white.opacity(0.07))
                            )
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .help("预设：16K / 32K / 64K / 128K / 256K / 512K / 1M")
                    if let error = contextValidationError {
                        Text(error)
                            .font(.system(size: 11))
                            .foregroundStyle(Color(red: 1.0, green: 0.48, blue: 0.48))
                            .lineLimit(1)
                    } else if vm.splashRunning {
                        Text("当前运行 \(runningContextLabel)")
                            .font(.system(size: 11.5))
                            .foregroundStyle(Color.white.opacity(0.55))
                        if contextMismatch {
                            Text("重启服务后生效")
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(Color(red: 1.0, green: 0.78, blue: 0.4))
                        }
                    }
                }
                Spacer()
                Button {
                    vm.deployAndStart(contextLabel: contextSize)
                } label: {
                    Label("自动部署", systemImage: "arrow.down.circle")
                }
                .buttonStyle(SecondaryButtonStyle(disabled: vm.busy || vm.overallRunning || contextValidationError != nil))
                .disabled(vm.busy || vm.overallRunning || contextValidationError != nil)
                .help("首次在新机器部署：自动安装依赖、从 HF 镜像下载模型并启动服务")
            }
            if let progress = vm.deployProgress {
                VStack(alignment: .leading, spacing: 5) {
                    ProgressView(value: progress)
                        .progressViewStyle(.linear)
                        .tint(Color(red: 1.0, green: 0.55, blue: 0.72))
                    HStack(alignment: .top, spacing: 8) {
                        Text(vm.deployStage.isEmpty ? vm.busyMessage : vm.deployStage)
                            .font(.system(size: 11.5))
                            .foregroundStyle(Color.white.opacity(0.75))
                            .lineLimit(2)
                        Spacer()
                        Text("\(Int((progress * 100).rounded()))%")
                            .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                            .foregroundStyle(Color.white.opacity(0.8))
                    }
                }
            }
            if !vm.deploymentMissing.isEmpty && !vm.busy {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(Color(red: 1.0, green: 0.78, blue: 0.4))
                    Text("检测到尚未部署 / 缺少：\(vm.deploymentMissing.joined(separator: "、")) · 点击「自动部署」或「一键启动」将自动从 HF 镜像下载模型、安装依赖并启动")
                        .font(.system(size: 11.5))
                        .foregroundStyle(Color(red: 1.0, green: 0.86, blue: 0.62))
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
            }
            HStack(spacing: 20) {
                Toggle("启动完成后自动打开页面", isOn: $autoOpen)
                    .toggleStyle(.checkbox)
                    .font(.system(size: 12))
                    .foregroundStyle(Color.white.opacity(0.7))
                Toggle("退出程序时停止全部服务", isOn: $stopOnQuit)
                    .toggleStyle(.checkbox)
                    .font(.system(size: 12))
                    .foregroundStyle(Color.white.opacity(0.7))
                Spacer()
                Button {
                    vm.revealLogs()
                } label: {
                    Label("日志文件夹", systemImage: "folder")
                        .font(.system(size: 12))
                        .foregroundStyle(Color.white.opacity(0.6))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(16)
        .background(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .fill(Color.white.opacity(0.04))
                .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(Color.white.opacity(0.09), lineWidth: 1))
        )
    }

    private var logPanel: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label("运行日志", systemImage: "terminal")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Color.white.opacity(0.75))
                Spacer()
                Button("清空") { vm.clearLogs() }
                    .buttonStyle(.plain)
                    .font(.system(size: 11))
                    .foregroundStyle(Color.white.opacity(0.45))
            }
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(vm.logs.enumerated()), id: \.offset) { idx, line in
                            Text(line)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(Color.white.opacity(0.72))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .id(idx)
                        }
                    }
                    .padding(10)
                }
                .frame(minHeight: 150, maxHeight: 220)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(Color.black.opacity(0.28))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color.white.opacity(0.07), lineWidth: 1))
                )
                .onChange(of: vm.logs.count) { _, count in
                    if count > 0 {
                        withAnimation(.easeOut(duration: 0.15)) {
                            proxy.scrollTo(count - 1, anchor: .bottom)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var footer: some View {
        HStack {
            Text("项目目录: \(vm.projectRoot)")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(Color.white.opacity(0.32))
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer()
            Text("端口: 模型 \(AppInfo.defaultPorts.splash) · 页面 \(AppInfo.defaultPorts.backend)")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(Color.white.opacity(0.32))
        }
    }
}

@main
struct MiruLauncherApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    init() {
        UserDefaults.standard.register(defaults: [
            "miru.autoOpen": true,
            "miru.stopOnQuit": true,
            "miru.contextSize": "256K",
        ])
    }

    var body: some Scene {
        WindowGroup("MIRU · 镜语 服务控制台") {
            ContentView()
        }
        .windowResizability(.contentMinSize)
        .commands {
            CommandGroup(replacing: .newItem) {}
        }
    }
}
