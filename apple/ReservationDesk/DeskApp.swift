import SwiftUI

@main
struct DeskApp: App {
    var body: some Scene {
        #if os(macOS)
        Window("予約管理デモ", id: "desk") {
            DeskView(role: .office)
                .frame(minWidth: 500, minHeight: 550)
        }
        .defaultSize(width: 1190, height: 830)
        #else
        WindowGroup {
            DeskView(role: UIDevice.current.userInterfaceIdiom == .pad ? .reception : .personal)
        }
        #endif
    }
}

extension Color {
    init(hex: Int) {
        self.init(.sRGB, red: Double(hex >> 16 & 255) / 255,
                  green: Double(hex >> 8 & 255) / 255, blue: Double(hex & 255) / 255)
    }
}

extension ColorScheme {
    var colors: Palette { self == .dark ? .dark : .light }
}

extension Role {
    var symbol: String {
        switch self {
        case .personal: "person"
        case .reception: "storefront"
        case .office: "building.2"
        }
    }
}

enum Presentation: Identifiable {
    case detail(UUID), move(Entry), add, calendar

    var id: String {
        switch self {
        case .detail(let id): id.uuidString
        case .move(let item): "move-" + item.id.uuidString
        case .add: "add"
        case .calendar: "calendar"
        }
    }
}

struct DeskView: View {
    @State private var board: Board
    @State private var prefersWeek = true
    @State private var sheet: Presentation?
    @State private var confirmReset = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var type
    private var colors: Palette { scheme.colors }

    init(role: Role) {
        _board = State(initialValue: Board(role: role))
    }

    var body: some View {
        GeometryReader { proxy in
            let width = proxy.size.width
            let canUseWeek = width >= 1000 && type <= .large
            let week = canUseWeek && prefersWeek
            let split = !week && width >= 750 && !type.isAccessibilitySize
            VStack(spacing: 0) {
                topBar(wide: canUseWeek, compact: width < 405 || type > .large)
                Divider()
                if week {
                    HStack(spacing: 20) {
                        dayNavigation(step: 7)
                        Spacer()
                        StatusPicker(board: board, weekly: true)
                            .frame(maxWidth: 320)
                    }
                    .padding(.horizontal, 24)
                    .padding(.vertical, 8)
                    WeekPlanner(board: board) { entry in
                        board.show(entry.day)
                        open(entry, inSheet: true)
                    }
                } else {
                    HStack(spacing: 0) {
                        VStack(spacing: 0) {
                            dayNavigation(step: 1, compact: width < 375 || type > .large)
                                .padding(.horizontal, width < 500 ? 12 : 24)
                                .padding(.top, 8)
                            if proxy.size.height >= 450 { WeekStrip(board: board) }
                            StatusPicker(board: board)
                                .padding(.horizontal, 16)
                                .padding(.vertical, 12)
                            Divider()
                            Agenda(board: board, showSelection: split, compact: width < 400) {
                                open($0, inSheet: !split)
                            }
                        }
                        .frame(maxWidth: .infinity)
                        if split {
                            Divider()
                            if let item = board.detail {
                                Detail(board: board, entry: item, standalone: false, requestMove: { sheet = .move($0) })
                                    .id(item.id)
                                    .frame(width: min(width * 0.43, 460))
                            } else {
                                ContentUnavailableView("予約が選択されていません", systemImage: "calendar")
                                    .frame(width: min(width * 0.43, 460))
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .background(Color(hex: colors.surface))
        }
        .tint(Color(hex: colors.blue))
        .foregroundStyle(Color(hex: colors.ink))
        .sheet(item: $sheet) { value in
            switch value {
            case let .detail(id):
                if let entry = board.detail, entry.id == id {
                    Detail(board: board, entry: entry, standalone: true)
                        .presentationDetents([.medium, .large])
                }
            case .move(let item): Editor(board: board, existing: item)
            case .add: Editor(board: board)
            case .calendar: DayPicker(board: board)
            }
        }
        .alert("デモの予約を元に戻しますか？", isPresented: $confirmReset) {
            Button("元に戻す", role: .destructive) { board.reset() }
            Button("やめる", role: .cancel) {}
        } message: {
            Text("全店舗の試用中の変更を消して、今日の予約に戻ります。")
        }
        .environment(\.locale, Locale(identifier: "ja_JP"))
        .environment(\.calendar, Japan.calendar)
        .environment(\.timeZone, Japan.calendar.timeZone)
    }

    private func open(_ entry: Entry, inSheet: Bool) {
        board.select(entry.id)
        if inSheet { sheet = .detail(entry.id) }
    }

    private func topBar(wide: Bool, compact: Bool) -> some View {
        HStack(spacing: wide ? 20 : 10) {
            if wide {
                Label("予約管理", systemImage: "calendar")
                    .font(.title3.weight(.bold))
                    .foregroundStyle(Color(hex: colors.blue))
            }
            Group {
                if board.access.role == .office {
                    Menu {
                        Picker("表示する店舗", selection: Binding(get: { board.access.branch },
                                  set: { board.switchTo(.office, branch: $0) })) {
                            ForEach(Branch.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                        }
                    } label: {
                        Label(board.access.branch.rawValue, systemImage: "storefront")
                            .font(.headline)
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize(horizontal: !type.isAccessibilitySize, vertical: true)
                    .accessibilityLabel("店舗を切り替え、" + board.access.branch.rawValue)
                } else {
                    Label(board.access.branch.rawValue, systemImage: "storefront")
                        .font(.headline)
                }
            }
            .labelStyle(AdaptiveLabel(compact: compact))
            .frame(minHeight: 44)
            Spacer(minLength: 0)
            if wide {
                Picker("表示", selection: $prefersWeek) {
                    Text("週").tag(true)
                    Text("一覧").tag(false)
                }
                .labelsHidden().pickerStyle(.segmented).frame(width: 134)
            }
            Menu {
                Section("デモの表示を変更") {
                    Picker("利用者", selection: Binding(get: { board.access.role },
                                                set: { board.switchTo($0) })) {
                        ForEach(Role.allCases, id: \.self) { role in
                            Label(role.rawValue, systemImage: role.symbol).tag(role)
                        }
                    }
                }
                Divider()
                Button("デモを初期化", systemImage: "arrow.counterclockwise") { confirmReset = true }
            } label: {
                Label(type.isAccessibilitySize ? "デモ" : "デモ・" + board.access.role.rawValue, systemImage: board.access.role.symbol)
                    .labelStyle(AdaptiveLabel(compact: compact))
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Color(hex: colors.note))
                    .frame(minHeight: 44)
            }
            .menuStyle(.borderlessButton)
            .fixedSize(horizontal: !type.isAccessibilitySize, vertical: true)
            .accessibilityLabel("デモ・" + board.access.role.rawValue)
            .accessibilityHint("個人用、店舗受付、本部を切り替えます")
            if board.access.canEdit {
                Button {
                    sheet = .add
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "plus").font(.headline)
                        if wide { Text("予約を追加").fontWeight(.semibold) }
                    }
                    .padding(.horizontal, wide ? 14 : 0)
                    .frame(minWidth: 44, minHeight: 40)
                    .foregroundStyle(Color(hex: colors.onBlue))
                    .background(Color(hex: colors.blue), in: Capsule())
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("予約を追加")
                .keyboardShortcut("n", modifiers: .command)
            }
        }
        .padding(.horizontal, wide ? 24 : 16)
        .padding(.vertical, wide ? 10 : 4)
    }

    private var weekTitle: String {
        let days = Japan.week(board.date)
        let from = Japan.label(days[0], "yyyy年M月d日")
        let to = Japan.label(days[6], Japan.calendar.isDate(days[0], equalTo: days[6], toGranularity: .month)
                             ? "d日" : "M月d日")
        return from + " 〜 " + to
    }

    private func dayNavigation(step: Int, compact: Bool = false) -> some View {
        HStack(spacing: 0) {
            Button { sheet = .calendar } label: {
                HStack(spacing: 5) {
                    Text(step == 7 ? weekTitle : Japan.label(board.date, compact ? "M/d（E）" : "M月d日（E）"))
                        .font(compact ? .headline : .title3.bold())
                    Image(systemName: "chevron.down").font(.caption.weight(.bold))
                }
                .frame(minHeight: 44)
            }
            .accessibilityHint("カレンダーから日付を選択します")
            Spacer(minLength: 4)
            Button { board.show(.now) } label: {
                Text("今日").frame(minWidth: 48, minHeight: 44).contentShape(Rectangle())
            }
                .font(.body.weight(.semibold))
                .foregroundStyle(Color(hex: colors.blue))
                .frame(minWidth: 48, minHeight: 44)
                .keyboardShortcut("t", modifiers: .command)
            ForEach([-1, 1], id: \.self) { direction in
                Button {
                    board.show(Japan.add(step * direction, to: board.date))
                } label: {
                    Image(systemName: direction == 1 ? "chevron.right" : "chevron.left")
                        .font(.body.weight(.semibold))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .keyboardShortcut(direction == 1 ? .rightArrow : .leftArrow, modifiers: .command)
                .accessibilityLabel(direction == 1 ? (step == 7 ? "次の週" : "翌日") : (step == 7 ? "前の週" : "前日"))
            }
        }
        .buttonStyle(.plain)
    }
}

private struct AdaptiveLabel: LabelStyle {
    let compact: Bool

    func makeBody(configuration: Configuration) -> some View {
        if compact {
            configuration.title
        } else {
            HStack(spacing: 6) {
                configuration.icon
                configuration.title
            }
        }
    }
}

struct DayPicker: View {
    let board: Board
    @Environment(\.dismiss) private var dismiss
    @State private var date: Date
    init(board: Board) {
        self.board = board
        _date = State(initialValue: board.date)
    }
    var body: some View {
        VStack(spacing: 14) {
            Text("日付を選択").font(.headline)
            #if os(iOS)
            ScrollView {
                DatePicker("日付", selection: $date, displayedComponents: .date)
                    .datePickerStyle(.graphical)
            }
            #else
            DatePicker("日付", selection: $date, displayedComponents: .date)
                .datePickerStyle(.graphical)
            #endif
            HStack {
                Button("キャンセル", role: .cancel) { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Spacer()
                Button("表示する") { board.show(date); dismiss() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(.vertical, 16)
        .padding(.horizontal, 12)
        #if os(macOS)
        .frame(width: 375)
        #endif
    }
}
