import SwiftUI

struct Detail: View {
    let board: Board
    let entry: Entry
    let standalone: Bool
    var requestMove: ((Entry) -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var askApproval = false
    @State private var editing: Entry?
    @State private var error: String?
    private var p: Palette { scheme.colors }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(entry.state == .external ? "予定の詳細" : "予約の詳細").font(.headline)
                Spacer()
                if standalone {
                    Button("閉じる") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                        .frame(minHeight: 44)
                }
            }
            .padding(.horizontal, 24)
            .padding(.vertical, standalone ? 8 : 18)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    HStack {
                        StatusLabel(state: entry.state)
                        Spacer()
                        if entry.guest != nil {
                            Text(entry.reference).font(.subheadline.monospacedDigit())
                                .foregroundStyle(Color(hex: p.note))
                        }
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Text(entry.title).font(.title2.bold())
                        Text(entry.customer).font(.headline).foregroundStyle(Color(hex: p.note))
                    }
                    Divider()
                    info("calendar", Japan.label(entry.day, "yyyy年M月d日（E）"))
                    info("clock", "\(entry.timeRange)（\(entry.duration)分）")
                    info("storefront", entry.branch.rawValue)
                    Divider()
                    if let error { Text(error).foregroundStyle(Color(hex: p.onAmber)) }
                    if entry.state == .external {
                        info("lock", "外部予定の時間は予約できません。")
                    } else if !board.access.canEdit {
                        info("eye", "個人用では氏名を伏せています。閲覧のみ可能です。")
                    } else {
                        if entry.state == .pending {
                            Button { askApproval = true } label: {
                                Label("予約を承認", systemImage: "checkmark")
                                    .font(.headline)
                                    .frame(maxWidth: .infinity, minHeight: 38)
                                    #if os(iOS)
                                    // iOS keeps this label white even on the light blue used in dark mode.
                                    .foregroundStyle(Color(hex: p.onBlue))
                                    #endif
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(Color(hex: p.blue))
                        }
                        Button {
                            if let requestMove { requestMove(entry) }
                            else { editing = entry }
                        } label: {
                            Label("日時を変更", systemImage: "calendar.badge.clock")
                                .frame(maxWidth: .infinity, minHeight: 38)
                        }
                        .buttonStyle(.bordered)
                    }
                    Text("デモ用の架空データです。お客様に通知は届きません。")
                        .font(.footnote)
                        .foregroundStyle(Color(hex: p.note))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(24)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .background(Color(hex: p.canvas))
        #if os(macOS)
        .frame(width: standalone ? 414 : nil, height: standalone ? 540 : nil)
        #endif
        .sheet(item: $editing) { item in Editor(board: board, existing: item) }
        .alert("この予約を承認しますか？", isPresented: $askApproval) {
            Button("キャンセル", role: .cancel) {}
            Button("承認する") {
                do {
                    try board.approve(entry.id)
                } catch {
                    self.error = (error as? DiaryError)?.rawValue ?? "承認できませんでした。"
                }
            }
        } message: {
            Text("\(entry.customer)　\(Japan.label(entry.day, "M月d日")) \(entry.timeRange)\n\(entry.title)\nデモの予約だけを確定します。")
        }
    }

    private func info(_ icon: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Image(systemName: icon).frame(width: 20).foregroundStyle(Color(hex: p.note)).accessibilityHidden(true)
            Text(value).fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct Editor: View {
    let board: Board
    let existing: Entry?
    @State private var guest: Guest
    @State private var service: Service
    @State private var day: Date
    @State private var minute: Int?
    @State private var error: String?
    @State private var discard = false
    @ScaledMetric(relativeTo: .body) private var slotWidth: CGFloat = 78
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    private var p: Palette { scheme.colors }

    init(board: Board, existing: Entry? = nil) {
        self.board = board
        self.existing = existing
        _day = State(initialValue: existing?.day ?? board.date)
        _service = State(initialValue: existing?.service ?? .facial)
        _guest = State(initialValue: existing?.guest ?? .aoi)
    }

    private var openings: [Int] {
        board.diary.openings(on: day, service: service, as: board.access, excluding: existing?.id)
            .filter { day != existing?.day || $0 != existing?.minute }
    }

    private var changed: Bool {
        minute != nil || day != (existing?.day ?? board.date) ||
            guest != (existing?.guest ?? .aoi) || service != (existing?.service ?? .facial)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Button("キャンセル", role: .cancel) {
                    if changed { discard = true } else { dismiss() }
                }
                .keyboardShortcut(.cancelAction)
                Spacer()
                if !type.isAccessibilitySize {
                    Text(existing == nil ? "予約を追加" : "日時を変更").font(.headline)
                }
                Spacer()
                Button("保存") { save() }
                    .keyboardShortcut(.defaultAction)
                    .buttonStyle(.borderedProminent)
                    .disabled(minute == nil)
            }
            .padding(18)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if type.isAccessibilitySize {
                        Text(existing == nil ? "予約を追加" : "日時を変更").font(.headline)
                    }
                    Label(board.access.branch.rawValue + "・デモ", systemImage: "storefront")
                        .foregroundStyle(Color(hex: p.note))
                    if let existing {
                        Text(existing.customer + "　" + existing.title).font(.headline)
                        Text("変更前　" + Japan.label(existing.day, "M月d日") + " " + existing.timeRange)
                    } else {
                        Picker("お客様（架空）", selection: $guest) {
                            ForEach(Guest.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                        }
                        Picker("メニュー", selection: $service) {
                            ForEach(Service.allCases, id: \.self) { item in
                                Text("\(item.rawValue)（\(item.duration)分）").tag(item)
                            }
                        }
                        .onChange(of: service) { minute = nil }
                    }
                    Divider()
                    DatePicker("予約日", selection: $day, displayedComponents: .date)
                        .onChange(of: day) { minute = nil }
                    Text("開始時刻を選択").font(.headline)
                    if openings.isEmpty {
                        Text("空き時間がありません。別の日を選んでください。")
                    } else {
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: slotWidth), spacing: 8)], spacing: 8) {
                            ForEach(openings, id: \.self) { slot in
                                let selected = slot == minute
                                Button { minute = slot } label: {
                                    Text(Japan.time(slot))
                                        .font(.body.weight(.medium).monospacedDigit())
                                        .frame(maxWidth: .infinity, minHeight: 44)
                                        .foregroundStyle(Color(hex: selected ? p.onBlue : p.onSelection))
                                        .background(Color(hex: selected ? p.blue : p.selection),
                                                    in: RoundedRectangle(cornerRadius: 10))
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(selected ? .isSelected : [])
                            }
                        }
                    }
                    if let minute {
                        Text(Japan.label(day, "M月d日（E） ") + Japan.time(minute) + " – " + Japan.time(minute + service.duration))
                            .font(.headline).monospacedDigit()
                    }
                    if let error { Text(error).foregroundStyle(Color(hex: p.onAmber)) }
                    Text("保存してもこのデモだけに反映されます。")
                        .font(.footnote).foregroundStyle(Color(hex: p.note))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(22)
            }
        }
        .interactiveDismissDisabled(changed)
        #if os(macOS)
        .frame(width: 436, height: 540)
        #endif
        .alert("変更を破棄しますか？", isPresented: $discard) {
            Button("編集に戻る", role: .cancel) {}
            Button("破棄する", role: .destructive) { dismiss() }
        }
    }

    private func save() {
        guard let minute else { return }
        do {
            try board.save(existing: existing, guest: guest, service: service, day: day, minute: minute)
            dismiss()
        } catch {
            self.error = (error as? DiaryError)?.rawValue ?? "保存できませんでした。"
        }
    }
}
