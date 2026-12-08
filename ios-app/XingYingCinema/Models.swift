import Foundation

enum AppConfig {
    static let baseURL = "https://luopanpan.cn"
}

// MARK: - API Models

struct HomeResponse: Decodable {
    let categories: [CategoryItem]
    let hotSearch: [HotSearchItem]?
    let recommend: [VideoBrief]?
}

struct CategoryItem: Decodable, Identifiable {
    let id: Int
    let name: String
    let en: String?
    let videos: [VideoBrief]
}

struct HotSearchItem: Decodable, Identifiable {
    let vod_id: Int
    let vod_name: String
    var id: Int { vod_id }
}

struct VideoBrief: Decodable, Identifiable, Hashable {
    let vod_id: Int
    let vod_name: String
    let vod_pic: String?
    let vod_remarks: String?
    var id: Int { vod_id }
    var compositeId: String { "dd:\(vod_id)" }
}

struct SearchResponse: Decodable {
    let wd: String
    let total: Int
    let items: [SearchItem]
}

struct SearchItem: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
    let pic: String?
    let year: String?
    let area: String?
    let remarks: String?
    let type: String?
}

struct DetailResponse: Decodable {
    let id: String
    let name: String
    let pic: String?
    let year: String?
    let area: String?
    let remarks: String?
    let content: String?
    let sources: [SourceItem]
}

struct SourceItem: Decodable, Identifiable, Hashable {
    let source: String
    let name: String
    let episodes: Int
    let decodeStatus: String?
    let quality: String?
    let cooling: Bool?
    let episodeList: [EpisodeItem]?

    var id: String { source }

    var resolvedEpisodes: [EpisodeItem] {
        if let list = episodeList, !list.isEmpty {
            return list
        }
        return (1...max(1, episodes)).map { EpisodeItem(episode: $0, title: "第\($0)集") }
    }
}

struct EpisodeItem: Decodable, Identifiable, Hashable {
    let episode: Int
    let title: String
    var id: Int { episode }
}

struct FastPlayResponse: Decodable {
    let ok: Bool
    let m3u8: String?
    let playUrl: String?
    let source: String?
    let label: String?
    let episode: String?
    let type: String?
    let isMixedContent: Bool?
    let error: String?
    let reason: String?
    let hint: String?

    var streamURL: URL? {
        guard let raw = m3u8, !raw.isEmpty else { return nil }
        if raw.hasPrefix("http://") || raw.hasPrefix("https://") {
            return URL(string: raw)
        }
        return URL(string: AppConfig.baseURL + raw)
    }
}

struct WatchHistoryEntry: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    let pic: String
    let episode: Int
    let episodeTitle: String
    let updatedAt: TimeInterval
}

// MARK: - API Client

final class CinemaAPI {
    static let shared = CinemaAPI()

    private let session: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 20
        cfg.timeoutIntervalForResource = 35
        return URLSession(configuration: cfg)
    }()

    func posterURL(_ raw: String?) -> URL? {
        guard let raw = raw, !raw.isEmpty else { return nil }
        if raw.hasPrefix("https://") {
            return URL(string: raw)
        }
        let encoded = raw.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? raw
        return URL(string: "\(AppConfig.baseURL)/image?url=\(encoded)")
    }

    func fetchHome() async throws -> HomeResponse {
        try await getJSON("/home")
    }

    func search(keyword: String) async throws -> SearchResponse {
        let q = keyword.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? keyword
        return try await getJSON("/search?wd=\(q)&limit=48")
    }

    func fetchDetail(id: String) async throws -> DetailResponse {
        let q = id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? id
        return try await getJSON("/detail?id=\(q)&withEpisodes=1")
    }

    func fetchPlay(id: String, episode: Int, source: String? = nil) async throws -> FastPlayResponse {
        let qId = id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? id
        var path = "/fast/play?id=\(qId)&episode=\(episode)"
        if let src = source, !src.isEmpty {
            let qSrc = src.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? src
            path += "&source=\(qSrc)"
        }
        return try await getJSON(path)
    }

    func prefetch(ids: [String], episode: Int = 1) {
        let clean = ids.map { $0.replacingOccurrences(of: "dd:", with: "") }.filter { !$0.isEmpty }
        guard !clean.isEmpty,
              let url = URL(string: "\(AppConfig.baseURL)/fast/prefetch?ids=\(clean.joined(separator: ","))&episode=\(episode)")
        else { return }
        session.dataTask(with: url).resume()
    }

    private func getJSON<T: Decodable>(_ path: String) async throws -> T {
        guard let url = URL(string: AppConfig.baseURL + path) else {
            throw URLError(.badURL)
        }
        let (data, resp) = try await session.data(from: url)
        if let http = resp as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            throw NSError(domain: "CinemaAPI", code: http.statusCode, userInfo: [
                NSLocalizedDescriptionKey: "服务器返回 HTTP \(http.statusCode)"
            ])
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}

// MARK: - Watch History Store

final class HistoryStore: ObservableObject {
    static let shared = HistoryStore()
    private let key = "xingying_watch_history_v1"

    @Published private(set) var items: [WatchHistoryEntry] = []

    init() {
        load()
    }

    func save(id: String, name: String, pic: String, episode: Int, episodeTitle: String) {
        items.removeAll { $0.id == id }
        items.insert(
            WatchHistoryEntry(
                id: id,
                name: name,
                pic: pic,
                episode: episode,
                episodeTitle: episodeTitle,
                updatedAt: Date().timeIntervalSince1970
            ),
            at: 0
        )
        if items.count > 16 {
            items = Array(items.prefix(16))
        }
        persist()
    }

    func clear() {
        items = []
        persist()
    }

    private func load() {
        guard let data = UserDefaults.standard.data(forKey: key),
              let decoded = try? JSONDecoder().decode([WatchHistoryEntry].self, from: data)
        else { return }
        items = decoded
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(items) {
            UserDefaults.standard.set(data, forKey: key)
        }
    }
}

// MARK: - Helpers

extension String {
    var strippingHTML: String {
        replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// 拆分综艺开头的 8 位日期（如 20261128），返回 (日期, 主题内容)
    var splitDateAndTitle: (date: String?, main: String) {
        let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count > 8 {
            let prefix8 = String(trimmed.prefix(8))
            if prefix8.allSatisfy(\.isNumber) {
                let y = prefix8.prefix(4)
                let m = prefix8.dropFirst(4).prefix(2)
                let d = prefix8.dropFirst(6).prefix(2)
                var rest = String(trimmed.dropFirst(8)).trimmingCharacters(in: CharacterSet(charactersIn: " -_:：()（）"))
                if rest.isEmpty { rest = trimmed }
                return ("\(y)-\(m)-\(d)", rest)
            }
        }
        return (nil, trimmed)
    }
}

func formatSeconds(_ seconds: Double) -> String {
    guard seconds.isFinite && seconds >= 0 else { return "00:00" }
    let total = Int(seconds)
    let h = total / 3600
    let m = (total % 3600) / 60
    let s = total % 60
    if h > 0 {
        return String(format: "%d:%02d:%02d", h, m, s)
    }
    return String(format: "%02d:%02d", m, s)
}
