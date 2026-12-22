import SwiftUI

struct WeekStrip: View {
    let board: Board
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var size
    private var p: Palette { scheme.colors }

    var body: some View {
        if !size.isAccessibilitySize {
            TimelineView(.everyMinute) { tick in
                ViewThatFits(in: .horizontal) {
                    strip(now: tick.date)
                    ScrollView(.horizontal) { strip(now: tick.date) }.scrollIndicators(.hidden)
                }
            }
        }
    }

    private func strip(now: Date) -> some View {
        HStack(spacing: 0) {
            ForEach(Japan.week(board.date), id: \.self) { day in
                let selected = board.date == day
                let today = Japan.day(now) == day
                let active = selected || today
                Button { board.show(day) } label: {
                    VStack(spacing: 5) {
                        Text(Japan.label(day, "EEE")).font(.caption.weight(.medium))
                            .foregroundStyle(Color(hex: active ? p.blue : p.note))
                        Text(Japan.label(day, "d"))
                            .font(.body.weight(.semibold).monospacedDigit())
                            .foregroundStyle(Color(hex: selected ? p.onBlue : active ? p.blue : p.ink))
                            .frame(minWidth: 36, minHeight: 36)
                            .background(selected ? Color(hex: p.blue) : .clear, in: Circle())
                            .overlay {
                                if today && !selected { Circle().stroke(Color(hex: p.blue), lineWidth: 1.5) }
                            }
                    }
                    .frame(minWidth: 44, maxWidth: .infinity, minHeight: 64)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Japan.label(day, "M月d日EEEE") + (today ? "、今日" : ""))
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .padding(.horizontal, 5)
    }
}

struct StatusPicker: View {
    let board: Board
    var weekly = false
    var body: some View {
        let entries = weekly ? board.weeklyAppointments : board.appointments
        Picker("予約の状態", selection: Binding(get: { board.filter }, set: { board.choose($0) })) {
            ForEach(ScheduleFilter.allCases, id: \.self) { filter in
                let count = entries.filter(filter.includes).count
                Text("\(filter.rawValue) \(count)").tag(filter)
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
    }
}

struct StatusLabel: View {
    let state: BookingState
    var short = false
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = scheme.colors
        let values: (String, Int, Int) = switch state {
        case .confirmed: ("checkmark.circle.fill", p.onSelection, p.selection)
        case .pending: ("clock.fill", p.onAmber, p.amber)
        case .external: ("calendar", p.onGreen, p.green)
        }
        HStack(spacing: 4) {
            if !short { Image(systemName: values.0).accessibilityHidden(true) }
            Text(state.rawValue)
        }
            .fixedSize(horizontal: true, vertical: false)
            .font(.caption.weight(.semibold))
            .foregroundStyle(Color(hex: values.1))
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(Color(hex: values.2), in: Capsule())
    }
}

struct Agenda: View {
    let board: Board
    let showSelection: Bool
    let compact: Bool
    let open: (Entry) -> Void

    var body: some View {
        let visible = board.visible
        if visible.isEmpty {
            ContentUnavailableView {
                Label(board.filter == .all ? "この日の予定はありません" : "\(board.filter.rawValue)の予約はありません",
                      systemImage: "calendar")
            } actions: {
                if board.filter != .all {
                    Button("すべて表示") { board.choose(.all) }
                } else if board.date != Japan.day(.now) {
                    Button("今日に戻る") { board.show(.now) }
                }
            }
            .frame(maxHeight: .infinity)
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(visible) { item in
                            Button { open(item) } label: {
                                AgendaRow(item: item, selected: showSelection && item.id == board.selection, compact: compact)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel([item.timeRange, item.state.rawValue, item.title, item.customer]
                                .joined(separator: "、"))
                            .accessibilityHint("予定の詳細を開きます")
                            .accessibilityAddTraits(showSelection && item.id == board.selection ? .isSelected : [])
                            .id(item.id)
                            Divider().padding(.leading, 16)
                        }
                    }
                    .padding(.bottom, 12)
                }
                .onChange(of: board.selection) {
                    if let selection = board.selection, showSelection {
                        proxy.scrollTo(selection)
                    }
                }
                .onChange(of: visible.map(\.id), initial: true) {
                    if showSelection, let selection = board.selection {
                        proxy.scrollTo(selection)
                    } else if let first = visible.first {
                        proxy.scrollTo(first.id, anchor: .top)
                    }
                }
            }
        }
    }
}

private struct AgendaRow: View {
    let item: Entry
    let selected: Bool
    let compact: Bool
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var size
    private var p: Palette { scheme.colors }
    private var bar: Int {
        switch item.state {
        case .confirmed: p.blue
        case .pending: p.onAmber
        case .external: p.onGreen
        }
    }

    var body: some View {
        HStack(spacing: 9) {
            if !size.isAccessibilitySize {
                VStack(alignment: .trailing, spacing: 7) {
                    Text(Japan.time(item.minute)).font(.body.weight(.semibold))
                    Text(Japan.time(item.end)).font(.subheadline).foregroundStyle(Color(hex: p.note))
                }
                .monospacedDigit()
                Capsule().fill(Color(hex: bar)).frame(width: 4)
            }
            VStack(alignment: .leading, spacing: 6) {
                if size.isAccessibilitySize {
                    Text(item.timeRange).font(.headline).monospacedDigit()
                }
                Text(item.title).font(.body.weight(.semibold))
                Text(item.customer).font(.subheadline).foregroundStyle(Color(hex: p.note))
                if size.isAccessibilitySize { StatusLabel(state: item.state) }
            }
            Spacer(minLength: 0)
            if !size.isAccessibilitySize {
                StatusLabel(state: item.state, short: compact || size > .large)
                Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(Color(hex: p.note))
            }
        }
        .padding(.vertical, 15)
        .padding(.horizontal, 16)
        .frame(minHeight: 76)
        .background(Color(hex: selected ? p.selection : p.surface))
        .contentShape(Rectangle())
    }
}
