import SwiftUI
import AVFoundation
import MediaPlayer

// MARK: - AVPlayerLayer UIViewRepresentable (纯原生硬解渲染，无任何 Safari 控件)

final class PlayerSurfaceView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
    var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
}

struct AVPlayerView: UIViewRepresentable {
    let player: AVPlayer

    func makeUIView(context: Context) -> PlayerSurfaceView {
        let view = PlayerSurfaceView()
        view.backgroundColor = .black
        view.playerLayer.videoGravity = .resizeAspect
        view.playerLayer.player = player
        return view
    }

    func updateUIView(_ uiView: PlayerSurfaceView, context: Context) {
        if uiView.playerLayer.player !== player {
            uiView.playerLayer.player = player
        }
    }
}

// MARK: - 系统音量调节器（iOS 原生 MPVolumeView 真实调节硬件音量）

final class SystemVolumeController {
    private let volumeView = MPVolumeView(frame: CGRect(x: -2000, y: -2000, width: 1, height: 1))
    private var slider: UISlider?

    init() {
        volumeView.alpha = 0.01
        if let window = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .flatMap({ $0.windows })
            .first {
            window.addSubview(volumeView)
        }
        slider = volumeView.subviews.compactMap { $0 as? UISlider }.first
    }

    var currentVolume: Float {
        AVAudioSession.sharedInstance().outputVolume
    }

    func setVolume(_ value: Float) {
        let clamped = max(0, min(1, value))
        if slider == nil {
            slider = volumeView.subviews.compactMap { $0 as? UISlider }.first
        }
        DispatchQueue.main.async {
            self.slider?.setValue(clamped, animated: false)
        }
    }
}

// MARK: - 播放器状态管理

@MainActor
final class CinemaPlayerViewModel: ObservableObject {
    let vodId: String
    @Published var detail: DetailResponse?
    @Published var currentSource: SourceItem?
    @Published var currentEpisode: Int
    @Published var currentSourceLabel: String = ""
    @Published var currentEpisodeTitle: String = ""

    @Published var isLoading = true
    @Published var loadingText = "正在获取影片详情..."
    @Published var errorMessage: String?

    @Published var isPlaying = false
    @Published var currentTime: Double = 0
    @Published var duration: Double = 0
    @Published var playbackRate: Float = 1.0
    @Published var isHolding2x = false
    @Published var autoNext = true

    let player = AVPlayer()
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?

    init(vodId: String, initialEpisode: Int = 1) {
        self.vodId = vodId
        self.currentEpisode = max(1, initialEpisode)
        configureAudioSession()
        attachObservers()
    }

    deinit {
        if let obs = timeObserver {
            player.removeTimeObserver(obs)
        }
        if let end = endObserver {
            NotificationCenter.default.removeObserver(end)
        }
    }

    private func configureAudioSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .moviePlayback, options: [])
        try? session.setActive(true)
    }

    private func attachObservers() {
        let interval = CMTime(seconds: 0.5, preferredTimescale: 600)
        timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            guard let self else { return }
            Task { @MainActor in
                let sec = CMTimeGetSeconds(time)
                if sec.isFinite && sec >= 0 {
                    self.currentTime = sec
                }
                if let dur = self.player.currentItem?.duration {
                    let d = CMTimeGetSeconds(dur)
                    if d.isFinite && d > 0 {
                        self.duration = d
                    }
                }
                self.isPlaying = self.player.timeControlStatus == .playing
            }
        }

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            Task { @MainActor in
                if self.autoNext {
                    await self.playNextEpisode()
                }
            }
        }
    }

    func loadInitial() async {
        isLoading = true
        errorMessage = nil
        loadingText = "正在加载详情与线路..."
        do {
            let det = try await CinemaAPI.shared.fetchDetail(id: vodId)
            self.detail = det
            self.currentSource = det.sources.first
            await playEpisode(currentEpisode, explicitSource: nil)
        } catch {
            self.isLoading = false
            self.errorMessage = "详情加载失败：\(error.localizedDescription)"
        }
    }

    func playEpisode(_ ep: Int, explicitSource: String?) async {
        currentEpisode = ep
        isLoading = true
        errorMessage = nil
        loadingText = explicitSource != nil
            ? "正在解析线路 [\(explicitSource!)] 第 \(ep) 集..."
            : "HTTP/2 极速抢跑解析第 \(ep) 集..."

        do {
            let res = try await CinemaAPI.shared.fetchPlay(id: vodId, episode: ep, source: explicitSource)
            guard res.ok, let url = res.streamURL else {
                isLoading = false
                errorMessage = res.reason ?? res.hint ?? res.error ?? "当前线路暂不可播"
                return
            }

            if let srcKey = res.source, let matched = detail?.sources.first(where: { $0.source == srcKey }) {
                currentSource = matched
            }
            currentSourceLabel = res.label ?? res.source ?? ""
            currentEpisodeTitle = res.episode ?? "第\(ep)集"

            // 原生 AVPlayer 直接挂起播（附带标准 UA）
            let headers = ["User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15"]
            let asset = AVURLAsset(url: url, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
            let item = AVPlayerItem(asset: asset)
            item.preferredForwardBufferDuration = 12
            player.replaceCurrentItem(with: item)
            player.play()
            player.rate = playbackRate
            isLoading = false
            isPlaying = true

            if let det = detail {
                HistoryStore.shared.save(
                    id: det.id,
                    name: det.name,
                    pic: det.pic ?? "",
                    episode: ep,
                    episodeTitle: currentEpisodeTitle
                )
            }

            // 后台预取下一集
            let totalEps = currentSource?.resolvedEpisodes.count ?? 0
            if totalEps > ep {
                CinemaAPI.shared.prefetch(ids: [vodId], episode: ep + 1)
            }
        } catch {
            isLoading = false
            errorMessage = "请求播放失败：\(error.localizedDescription)"
        }
    }

    func playNextEpisode() async {
        let total = currentSource?.resolvedEpisodes.count ?? 0
        guard currentEpisode < total else { return }
        await playEpisode(currentEpisode + 1, explicitSource: currentSource?.source)
    }

    func togglePlay() {
        if player.timeControlStatus == .playing {
            player.pause()
            isPlaying = false
        } else {
            player.play()
            player.rate = playbackRate
            isPlaying = true
        }
    }

    func seek(to seconds: Double) {
        guard duration > 0 else { return }
        let clamped = max(0, min(duration - 0.5, seconds))
        let cm = CMTime(seconds: clamped, preferredTimescale: 600)
        player.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero)
        currentTime = clamped
    }

    func cycleSpeed() {
        let steps: [Float] = [1.0, 1.25, 1.5, 2.0, 0.75]
        let idx = steps.firstIndex(of: playbackRate) ?? 0
        playbackRate = steps[(idx + 1) % steps.count]
        if player.timeControlStatus == .playing {
            player.rate = playbackRate
        }
    }

    func setHold2x(_ active: Bool) {
        isHolding2x = active
        if active {
            if player.timeControlStatus != .playing {
                player.play()
            }
            player.rate = 2.0
        } else if player.timeControlStatus == .playing {
            player.rate = playbackRate
        }
    }

    func stop() {
        player.pause()
        player.replaceCurrentItem(with: nil)
    }
}

// MARK: - 原生影院播放视图（真横屏全屏 + 长按 2x + 滑动调进度/亮度/音量 + 选集/线路抽屉）

struct NativeTheaterView: View {
    @Environment(\.dismiss) private var dismiss
    @StateObject private var vm: CinemaPlayerViewModel

    @State private var isFullscreen = false
    @State private var showControls = true
    @State private var drawerMode: DrawerMode? = nil
    @State private var gestureHUD: String? = nil
    @State private var isScrubbingBar = false
    @State private var scrubPreviewTime: Double = 0

    @State private var dragStartTime: Double = 0
    @State private var dragStartBright: CGFloat = 0.5
    @State private var dragStartVol: Float = 0.5
    @State private var activeDrag: DragKind = .none

    private let volumeCtrl = SystemVolumeController()

    enum DrawerMode { case episodes, sources }
    enum DragKind { case none, seek, brightness, volume }

    init(vodId: String, initialEpisode: Int = 1) {
        _vm = StateObject(wrappedValue: CinemaPlayerViewModel(vodId: vodId, initialEpisode: initialEpisode))
    }

    var body: some View {
        ZStack {
            Color(red: 0.03, green: 0.04, blue: 0.06).ignoresSafeArea()

            if isFullscreen {
                playerStage
                    .ignoresSafeArea()
            } else {
                VStack(spacing: 0) {
                    playerStage
                        .aspectRatio(16 / 9, contentMode: .fit)
                        .background(Color.black)

                    detailAndControlsBelow
                }
            }
        }
        .navigationBarHidden(true)
        .statusBarHidden(isFullscreen)
        .persistentSystemOverlays(isFullscreen ? .hidden : .automatic)
        .task {
            await vm.loadInitial()
        }
        .onDisappear {
            setOrientation(landscape: false)
            vm.stop()
        }
    }

    // MARK: - 播放器舞台（含全部手势 + 自定义控制条 + 抽屉）

    private var playerStage: some View {
        GeometryReader { geo in
            ZStack {
                AVPlayerView(player: vm.player)

                // 手势响应层
                Color.clear
                    .contentShape(Rectangle())
                    .onTapGesture(count: 2) {
                        vm.togglePlay()
                        flashHUD(vm.isPlaying ? "▶ 继续播放" : "⏸ 已暂停")
                    }
                    .onTapGesture(count: 1) {
                        if drawerMode != nil {
                            withAnimation(.easeOut(duration: 0.2)) { drawerMode = nil }
                        } else {
                            withAnimation(.easeOut(duration: 0.2)) { showControls.toggle() }
                        }
                    }
                    .onLongPressGesture(minimumDuration: 0.35, maximumDistance: 20, pressing: { pressing in
                        vm.setHold2x(pressing)
                    }, perform: {})
                    .gesture(
                        DragGesture(minimumDistance: 12)
                            .onChanged { value in
                                handleDragChanged(value, size: geo.size)
                            }
                            .onEnded { value in
                                handleDragEnded(value)
                            }
                    )

                // 顶部 2x 快进胶囊
                if vm.isHolding2x {
                    VStack {
                        Text("⚡ 2.0x 倍速快进中")
                            .font(.system(size: 13, weight: .bold))
                            .foregroundColor(.yellow)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 6)
                            .background(Color.black.opacity(0.8))
                            .clipShape(Capsule())
                            .padding(.top, 16)
                        Spacer()
                    }
                }

                // 中央手势 HUD（进度/亮度/音量）
                if let hud = gestureHUD {
                    Text(hud)
                        .font(.system(size: 15, weight: .bold))
                        .foregroundColor(.white)
                        .padding(.horizontal, 18)
                        .padding(.vertical, 10)
                        .background(Color.black.opacity(0.82))
                        .cornerRadius(12)
                }

                // 控制栏（顶 + 底）
                if showControls && drawerMode == nil {
                    VStack {
                        topHUD
                        Spacer()
                        bottomHUD
                    }
                    .transition(.opacity)
                }

                // 加载遮罩
                if vm.isLoading {
                    VStack(spacing: 12) {
                        ProgressView().tint(.orange).scaleEffect(1.2)
                        Text(vm.loadingText)
                            .font(.system(size: 13))
                            .foregroundColor(.white.opacity(0.85))
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Color.black.opacity(0.75))
                }

                // 错误遮罩
                if let err = vm.errorMessage {
                    VStack(spacing: 12) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 28))
                            .foregroundColor(.orange)
                        Text(err)
                            .font(.system(size: 13))
                            .foregroundColor(.white)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)
                        HStack(spacing: 12) {
                            Button("重试") {
                                Task { await vm.playEpisode(vm.currentEpisode, explicitSource: nil) }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.orange)

                            Button("切线路") {
                                drawerMode = .sources
                            }
                            .buttonStyle(.bordered)
                            .tint(.white)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Color.black.opacity(0.85))
                }

                // 右侧滑出抽屉（全屏选集 / 切线路）
                if let mode = drawerMode {
                    HStack(spacing: 0) {
                        Color.black.opacity(0.35)
                            .onTapGesture {
                                withAnimation { drawerMode = nil }
                            }
                        drawerPanel(mode: mode)
                            .frame(width: min(320, geo.size.width * 0.72))
                    }
                    .transition(.move(edge: .trailing))
                }
            }
        }
    }

    private var topHUD: some View {
        HStack(spacing: 10) {
            Button {
                if isFullscreen {
                    toggleFullscreen()
                } else {
                    dismiss()
                }
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 16, weight: .bold))
                    .foregroundColor(.white)
                    .frame(width: 34, height: 34)
                    .background(Color.black.opacity(0.45))
                    .clipShape(Circle())
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(vm.detail?.name ?? "加载中...")
                    .font(.system(size: 15, weight: .bold))
                    .foregroundColor(.white)
                    .lineLimit(1)
                if !vm.currentEpisodeTitle.isEmpty {
                    Text("\(vm.currentEpisodeTitle) · \(vm.currentSourceLabel)")
                        .font(.system(size: 11.5))
                        .foregroundColor(.orange)
                        .lineLimit(1)
                }
            }
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.top, isFullscreen ? 14 : 10)
        .padding(.bottom, 18)
        .background(
            LinearGradient(colors: [.black.opacity(0.8), .clear], startPoint: .top, endPoint: .bottom)
        )
    }

    private var bottomHUD: some View {
        VStack(spacing: 8) {
            // 进度条（松手才 seek，绝不卡顿）
            Slider(
                value: Binding(
                    get: { isScrubbingBar ? scrubPreviewTime : vm.currentTime },
                    set: { newVal in
                        scrubPreviewTime = newVal
                        gestureHUD = "\(formatSeconds(newVal)) / \(formatSeconds(vm.duration))"
                    }
                ),
                in: 0...max(1, vm.duration),
                onEditingChanged: { editing in
                    isScrubbingBar = editing
                    if !editing {
                        vm.seek(to: scrubPreviewTime)
                        gestureHUD = nil
                    }
                }
            )
            .tint(.orange)

            HStack(spacing: 12) {
                Button {
                    vm.togglePlay()
                } label: {
                    Image(systemName: vm.isPlaying ? "pause.fill" : "play.fill")
                        .font(.system(size: 17))
                        .foregroundColor(.white)
                }

                Button {
                    Task { await vm.playNextEpisode() }
                } label: {
                    Image(systemName: "forward.end.fill")
                        .font(.system(size: 15))
                        .foregroundColor(.white)
                }

                Text("\(formatSeconds(vm.currentTime)) / \(formatSeconds(vm.duration))")
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundColor(.white.opacity(0.85))

                Spacer()

                Button("\(String(format: "%.2g", vm.playbackRate))x") {
                    vm.cycleSpeed()
                    flashHUD("倍速 \(String(format: "%.2g", vm.playbackRate))x")
                }
                .font(.system(size: 12, weight: .semibold))
                .foregroundColor(.white)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(Color.white.opacity(0.15))
                .clipShape(Capsule())

                Button("线路") {
                    withAnimation { drawerMode = .sources }
                }
                .font(.system(size: 12, weight: .semibold))
                .foregroundColor(.white)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(Color.white.opacity(0.15))
                .clipShape(Capsule())

                Button("选集") {
                    withAnimation { drawerMode = .episodes }
                }
                .font(.system(size: 12, weight: .bold))
                .foregroundColor(.black)
                .padding(.horizontal, 11)
                .padding(.vertical, 5)
                .background(Color.orange)
                .clipShape(Capsule())

                Button {
                    toggleFullscreen()
                } label: {
                    Image(systemName: isFullscreen ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 15, weight: .bold))
                        .foregroundColor(.white)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.bottom, isFullscreen ? 16 : 10)
        .padding(.top, 16)
        .background(
            LinearGradient(colors: [.clear, .black.opacity(0.88)], startPoint: .top, endPoint: .bottom)
        )
    }

    // MARK: - 抽屉（全屏也能直接选集/切线路）

    private func drawerPanel(mode: DrawerMode) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(mode == .episodes ? "选择剧集" : "切换播放线路")
                    .font(.system(size: 15, weight: .bold))
                    .foregroundColor(.white)
                Spacer()
                Button {
                    withAnimation { drawerMode = nil }
                } label: {
                    Image(systemName: "xmark")
                        .foregroundColor(.white)
                        .padding(6)
                        .background(Color.white.opacity(0.12))
                        .clipShape(Circle())
                }
            }
            .padding(14)
            Divider().background(Color.white.opacity(0.12))

            ScrollView {
                if mode == .episodes {
                    episodeListView(inDrawer: true)
                        .padding(12)
                } else {
                    VStack(spacing: 8) {
                        ForEach(vm.detail?.sources ?? []) { src in
                            let active = vm.currentSource?.source == src.source
                            Button {
                                drawerMode = nil
                                vm.currentSource = src
                                Task { await vm.playEpisode(vm.currentEpisode, explicitSource: src.source) }
                            } label: {
                                HStack {
                                    Text(src.name)
                                        .font(.system(size: 13.5, weight: .semibold))
                                    Spacer()
                                    Text(src.cooling == true ? "冷却中" : (src.quality ?? ""))
                                        .font(.system(size: 11.5))
                                        .opacity(0.75)
                                }
                                .foregroundColor(active ? .black : .white)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                                .background(active ? Color.orange : Color.white.opacity(0.08))
                                .cornerRadius(10)
                            }
                        }
                    }
                    .padding(12)
                }
            }
        }
        .background(.ultraThinMaterial)
    }

    // MARK: - 竖屏下方详情 + 线路 + 选集

    private var detailAndControlsBelow: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if let det = vm.detail {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(det.name)
                                .font(.title3.bold())
                                .foregroundColor(.white)
                            Spacer()
                            if let r = det.remarks, !r.isEmpty {
                                Text(r)
                                    .font(.caption.bold())
                                    .foregroundColor(.orange)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(Color.orange.opacity(0.16))
                                    .clipShape(Capsule())
                            }
                        }
                        if let content = det.content?.strippingHTML, !content.isEmpty {
                            Text(content)
                                .font(.footnote)
                                .foregroundColor(.gray)
                                .lineLimit(3)
                        }
                    }

                    // 线路条
                    VStack(alignment: .leading, spacing: 8) {
                        Text("播放线路 (\(det.sources.count))")
                            .font(.subheadline.bold())
                            .foregroundColor(.white)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(det.sources) { src in
                                    let active = vm.currentSource?.source == src.source
                                    Button {
                                        vm.currentSource = src
                                        Task { await vm.playEpisode(vm.currentEpisode, explicitSource: src.source) }
                                    } label: {
                                        Text("\(src.name) \(src.cooling == true ? "·冷" : "")")
                                            .font(.system(size: 12.5, weight: .semibold))
                                            .foregroundColor(active ? .black : .white)
                                            .padding(.horizontal, 12)
                                            .padding(.vertical, 7)
                                            .background(active ? Color.orange : Color.white.opacity(0.1))
                                            .cornerRadius(10)
                                    }
                                }
                            }
                        }
                    }

                    // 选集列表（自动区分常规剧集网格 vs 综艺宽卡片）
                    VStack(alignment: .leading, spacing: 10) {
                        Text("选集 (\(vm.currentSource?.resolvedEpisodes.count ?? 0))")
                            .font(.subheadline.bold())
                            .foregroundColor(.white)
                        episodeListView(inDrawer: false)
                    }
                }
            }
            .padding(16)
        }
    }

    @ViewBuilder
    private func episodeListView(inDrawer: Bool) -> some View {
        let eps = vm.currentSource?.resolvedEpisodes ?? []
        let isLong = eps.prefix(12).filter { $0.title.count > 6 }.count >= max(1, min(eps.count, 12) / 3)

        if isLong {
            LazyVStack(spacing: 8) {
                ForEach(eps) { ep in
                    let active = ep.episode == vm.currentEpisode
                    let parts = ep.title.splitDateAndTitle
                    Button {
                        drawerMode = nil
                        Task { await vm.playEpisode(ep.episode, explicitSource: vm.currentSource?.source) }
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            if let date = parts.date {
                                Text(date)
                                    .font(.caption2)
                                    .foregroundColor(active ? .black.opacity(0.7) : .gray)
                            }
                            Text(parts.main)
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundColor(active ? .black : .white)
                                .multilineTextAlignment(.leading)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(active ? Color.orange : Color.white.opacity(0.08))
                        .cornerRadius(10)
                    }
                }
            }
        } else {
            let cols = Array(repeating: GridItem(.flexible(), spacing: 8), count: inDrawer ? 3 : 4)
            LazyVGrid(columns: cols, spacing: 8) {
                ForEach(eps) { ep in
                    let active = ep.episode == vm.currentEpisode
                    Button {
                        drawerMode = nil
                        Task { await vm.playEpisode(ep.episode, explicitSource: vm.currentSource?.source) }
                    } label: {
                        Text(ep.title)
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundColor(active ? .black : .white)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 9)
                            .background(active ? Color.orange : Color.white.opacity(0.08))
                            .cornerRadius(9)
                    }
                }
            }
        }
    }

    // MARK: - 手势处理

    private func handleDragChanged(_ value: DragGesture.Value, size: CGSize) {
        let dx = value.translation.width
        let dy = value.translation.height

        if activeDrag == .none {
            if abs(dx) >= abs(dy) {
                activeDrag = .seek
                dragStartTime = vm.currentTime
            } else if value.startLocation.x < size.width / 2 {
                activeDrag = .brightness
                dragStartBright = UIScreen.main.brightness
            } else {
                activeDrag = .volume
                dragStartVol = volumeCtrl.currentVolume
            }
        }

        switch activeDrag {
        case .seek:
            guard vm.duration > 0 else { return }
            let delta = Double(dx / max(1, size.width)) * min(180, max(60, vm.duration * 0.25))
            let target = max(0, min(vm.duration, dragStartTime + delta))
            scrubPreviewTime = target
            let sign = delta >= 0 ? "+" : ""
            gestureHUD = "\(delta >= 0 ? "⏩" : "⏪") \(formatSeconds(target)) / \(formatSeconds(vm.duration)) (\(sign)\(Int(delta))s)"
        case .brightness:
            let nextB = max(0.05, min(1.0, dragStartBright - dy / max(1, size.height)))
            UIScreen.main.brightness = nextB
            gestureHUD = "☀️ 亮度 \(Int(nextB * 100))%"
        case .volume:
            let nextV = max(0.0, min(1.0, dragStartVol - Float(dy / max(1, size.height))))
            volumeCtrl.setVolume(nextV)
            gestureHUD = "🔊 音量 \(Int(nextV * 100))%"
        case .none:
            break
        }
    }

    private func handleDragEnded(_ value: DragGesture.Value) {
        if activeDrag == .seek {
            vm.seek(to: scrubPreviewTime)
        }
        activeDrag = .none
        gestureHUD = nil
    }

    private func flashHUD(_ text: String) {
        gestureHUD = text
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) {
            if gestureHUD == text { gestureHUD = nil }
        }
    }

    // MARK: - 原生真横屏切换

    private func toggleFullscreen() {
        isFullscreen.toggle()
        setOrientation(landscape: isFullscreen)
    }

    private func setOrientation(landscape: Bool) {
        AppDelegate.orientationLock = landscape ? .landscape : .portrait
        guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene else { return }
        if #available(iOS 16.0, *) {
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: landscape ? .landscapeRight : .portrait)) { _ in }
        }
    }
}
