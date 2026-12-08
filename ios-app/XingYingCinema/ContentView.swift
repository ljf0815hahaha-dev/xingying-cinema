import SwiftUI

struct PlayTarget: Identifiable, Hashable {
    let id: String
    let episode: Int
}

struct ContentView: View {
    @State private var homeData: HomeResponse?
    @State private var isLoading = true
    @State private var errorMsg: String?

    @State private var searchText = ""
    @State private var searchResults: SearchResponse?
    @State private var isSearching = false

    @State private var activePlay: PlayTarget?
    @ObservedObject private var history = HistoryStore.shared

    private let columns = [
        GridItem(.adaptive(minimum: 108, maximum: 160), spacing: 12)
    ]

    var body: some View {
        NavigationStack {
            ZStack {
                Color(red: 0.03, green: 0.04, blue: 0.06).ignoresSafeArea()

                ScrollView {
                    VStack(alignment: .leading, spacing: 22) {
                        // 搜索栏
                        searchBar

                        if let sr = searchResults {
                            searchResultSection(sr)
                        } else if isLoading {
                            ProgressView("正在连接星影聚合...")
                                .tint(.orange)
                                .frame(maxWidth: .infinity)
                                .padding(.top, 80)
                        } else if let err = errorMsg {
                            VStack(spacing: 12) {
                                Text("加载失败：\(err)").foregroundColor(.gray)
                                Button("重试") { Task { await loadHome() } }
                                    .buttonStyle(.borderedProminent)
                                    .tint(.orange)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.top, 60)
                        } else if let data = homeData {
                            homeSections(data)
                        }
                    }
                    .padding(16)
                }
                .refreshable {
                    await loadHome()
                }
            }
            .navigationTitle("万能的小王宝宝")
            .navigationBarTitleDisplayMode(.inline)
            .fullScreenCover(item: $activePlay) { target in
                NativeTheaterView(vodId: target.id, initialEpisode: target.episode)
            }
        }
        .task {
            await loadHome()
        }
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundColor(.gray)
            TextField("搜索片名、动漫、综艺（如：仙逆）", text: $searchText)
                .textFieldStyle(.plain)
                .foregroundColor(.white)
                .submitLabel(.search)
                .onSubmit { Task { await doSearch() } }

            if !searchText.isEmpty {
                Button {
                    searchText = ""
                    searchResults = nil
                } label: {
                    Image(systemName: "xmark.circle.fill").foregroundColor(.gray)
                }
            }

            Button("搜索") {
                Task { await doSearch() }
            }
            .font(.system(size: 13, weight: .bold))
            .foregroundColor(.black)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(Color.orange)
            .clipShape(Capsule())
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(Color.white.opacity(0.08))
        .cornerRadius(99)
    }

    @ViewBuilder
    private func homeSections(_ data: HomeResponse) -> some View {
        // 继续观看
        if !history.items.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("继续观看").font(.headline.bold()).foregroundColor(.white)
                    Spacer()
                    Button("清空") { history.clear() }
                        .font(.caption).foregroundColor(.gray)
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 12) {
                        ForEach(history.items) { item in
                            Button {
                                activePlay = PlayTarget(id: item.id, episode: item.episode)
                            } label: {
                                HStack(spacing: 10) {
                                    PosterImage(url: CinemaAPI.shared.posterURL(item.pic))
                                        .frame(width: 44, height: 60)
                                        .cornerRadius(7)
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(item.name)
                                            .font(.system(size: 13, weight: .semibold))
                                            .foregroundColor(.white)
                                            .lineLimit(1)
                                        Text("看到 \(item.episodeTitle)")
                                            .font(.caption2)
                                            .foregroundColor(.orange)
                                            .lineLimit(1)
                                    }
                                }
                                .padding(8)
                                .frame(width: 210, alignment: .leading)
                                .background(Color.white.opacity(0.07))
                                .cornerRadius(12)
                            }
                        }
                    }
                }
            }
        }

        // 热搜词条
        if let hot = data.hotSearch, !hot.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    Text("热搜").font(.caption.bold()).foregroundColor(.orange)
                    ForEach(hot) { item in
                        Button(item.vod_name) {
                            activePlay = PlayTarget(id: "dd:\(item.vod_id)", episode: 1)
                        }
                        .font(.caption)
                        .foregroundColor(.white.opacity(0.85))
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(Color.white.opacity(0.08))
                        .clipShape(Capsule())
                    }
                }
            }
        }

        // 4 分类网格
        ForEach(data.categories) { cat in
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Rectangle().fill(Color.orange).frame(width: 4, height: 16).cornerRadius(2)
                    Text(cat.name).font(.headline.bold()).foregroundColor(.white)
                    Spacer()
                }
                LazyVGrid(columns: columns, spacing: 14) {
                    ForEach(cat.videos) { v in
                        VodCardView(title: v.vod_name, pic: v.vod_pic, remark: v.vod_remarks) {
                            activePlay = PlayTarget(id: v.compositeId, episode: 1)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func searchResultSection(_ sr: SearchResponse) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("“\(sr.wd)” 共 \(sr.total) 条结果")
                    .font(.headline.bold())
                    .foregroundColor(.white)
                Spacer()
                Button("返回首页") {
                    searchResults = nil
                    searchText = ""
                }
                .font(.caption).foregroundColor(.orange)
            }
            if isSearching {
                ProgressView().tint(.orange)
            } else {
                LazyVGrid(columns: columns, spacing: 14) {
                    ForEach(sr.items) { item in
                        VodCardView(title: item.name, pic: item.pic, remark: item.remarks) {
                            activePlay = PlayTarget(id: item.id, episode: 1)
                        }
                    }
                }
            }
        }
    }

    private func loadHome() async {
        isLoading = true
        errorMsg = nil
        do {
            let res = try await CinemaAPI.shared.fetchHome()
            homeData = res
            let topIds = (res.recommend ?? []).prefix(5).map { "\($0.vod_id)" }
            CinemaAPI.shared.prefetch(ids: topIds)
        } catch {
            errorMsg = error.localizedDescription
        }
        isLoading = false
    }

    private func doSearch() async {
        let wd = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !wd.isEmpty else { return }
        isSearching = true
        do {
            let res = try await CinemaAPI.shared.search(keyword: wd)
            searchResults = res
            CinemaAPI.shared.prefetch(ids: res.items.prefix(4).map(\.id))
        } catch {
            errorMsg = error.localizedDescription
        }
        isSearching = false
    }
}

struct VodCardView: View {
    let title: String
    let pic: String?
    let remark: String?
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            VStack(alignment: .leading, spacing: 6) {
                ZStack(alignment: .bottomTrailing) {
                    PosterImage(url: CinemaAPI.shared.posterURL(pic))
                        .aspectRatio(2 / 3, contentMode: .fill)
                        .clipped()
                        .cornerRadius(10)

                    if let r = remark, !r.isEmpty {
                        Text(r)
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundColor(.yellow)
                            .lineLimit(1)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 3)
                            .background(Color.black.opacity(0.78))
                            .cornerRadius(5)
                            .padding(5)
                    }
                }

                Text(title)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundColor(.white)
                    .lineLimit(1)
            }
        }
        .buttonStyle(.plain)
    }
}

struct PosterImage: View {
    let url: URL?

    var body: some View {
        AsyncImage(url: url) { phase in
            switch phase {
            case .success(let image):
                image.resizable().scaledToFill()
            default:
                Color(red: 0.11, green: 0.14, blue: 0.21)
            }
        }
    }
}
