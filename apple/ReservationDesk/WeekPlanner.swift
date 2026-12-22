import SwiftUI

/// The sample ledger has one resource per shop and no overlapping bookings.
struct WeekPlanner: View {
    let board: Board
    let open: (Entry) -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    private var palette: Palette { scheme == .dark ? .dark : .light }
    private var rule: Color {
        Color(hex: contrast == .increased ? palette.edge : (scheme == .dark ? 0x444746 : 0xDADCE0))
    }

    private let axis: CGFloat = 68
    private let hour: CGFloat = 88
    private var length: CGFloat { 9 * hour }

    var body: some View {
        TimelineView(.everyMinute) { tick in
            grid(now: tick.date)
        }
    }

    private func grid(now: Date) -> some View {
        let days = Japan.week(board.date)
        return ScrollView(.vertical) {
            LazyVStack(spacing: 0, pinnedViews: .sectionHeaders) {
                Section {
                    HStack(spacing: 0) {
                        hours
                        ForEach(days, id: \.self) { day in
                            column(day, now: now)
                        }
                    }
                } header: {
                    HStack(spacing: 0) {
                        Text("日本時間")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(Color(hex: palette.note))
                            .frame(width: axis)
                        ForEach(days, id: \.self) { day in
                            dateButton(day, now: now)
                        }
                    }
                    .background(Color(hex: palette.surface))
                    .overlay(alignment: .bottom) { rule.frame(height: 1) }
                }
            }
        }
        .background(Color(hex: palette.surface))
    }

    private func dateButton(_ date: Date, now: Date) -> some View {
        let today = date == Japan.day(now)
        let selected = date == board.date
        let fg = selected || today ? palette.blue : palette.note
        return Button {
            board.show(date)
        } label: {
            VStack(spacing: 3) {
                Text(Japan.label(date, "EEE"))
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Color(hex: fg))
                Text(Japan.label(date, "d"))
                    .font(.system(size: 20, weight: selected || today ? .semibold : .regular))
                    .foregroundStyle(Color(hex: today ? palette.onBlue : (selected ? palette.blue : palette.ink)))
                    .frame(width: 35, height: 35)
                    .background { if today { Circle().fill(Color(hex: palette.blue)) } }
                    .overlay {
                        if selected && !today { Circle().strokeBorder(Color(hex: palette.blue), lineWidth: 2) }
                    }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 7)
            .background(Color(hex: selected ? palette.canvas : palette.surface))
            .overlay(alignment: .bottom) {
                if selected { Color(hex: palette.blue).frame(height: 3).padding(.bottom, 1) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel((today ? "今日、" : "") + Japan.label(date, "M月d日EEEE"))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var hours: some View {
        ZStack(alignment: .topTrailing) {
            Color.clear
            ForEach(10...19, id: \.self) { h in
                Text(Japan.time(h * 60))
                    .font(.system(size: 12, weight: .medium).monospacedDigit())
                    .foregroundStyle(Color(hex: palette.note))
                    .frame(height: 24)
                    .padding(.trailing, 10)
                    .offset(y: CGFloat(h - 10) * hour)
            }
        }
        .frame(width: axis, height: length + 24)
        .accessibilityHidden(true)
    }

    private func column(_ day: Date, now: Date) -> some View {
        let items = board.diary.items(on: day, for: board.access).filter(board.filter.includes)
        return Color(hex: day == board.date ? palette.canvas : palette.surface)
            .frame(maxWidth: .infinity)
            .frame(height: length)
            .overlay {
                Canvas { context, size in
                    for step in 0...18 {
                        let y = CGFloat(step) * hour / 2
                        var path = Path()
                        path.move(to: CGPoint(x: 0, y: y + 0.5))
                        path.addLine(to: CGPoint(x: size.width, y: y + 0.5))
                        let style = StrokeStyle(lineWidth: 1, dash: step.isMultiple(of: 2) ? [] : [2, 4])
                        context.stroke(path, with: .color(rule), style: style)
                    }
                }
                .allowsHitTesting(false)
            }
            .overlay(alignment: .leading) { rule.frame(width: 1) }
            .overlay(alignment: .top) {
                ZStack(alignment: .top) {
                    Color.clear.allowsHitTesting(false)
                    ForEach(items) { entry in
                        WeekEvent(entry: entry, selected: entry.id == board.selection, palette: palette) {
                            open(entry)
                        }
                        .frame(height: CGFloat(entry.duration) * hour / 60)
                        .padding(.horizontal, 3)
                        .offset(y: CGFloat(entry.minute - 600) * hour / 60)
                    }
                }
            }
            .overlay(alignment: .topLeading) {
                if day == Japan.day(now) { currentTime(now, among: items) }
            }
    }

    private func currentTime(_ now: Date, among entries: [Entry]) -> some View {
        Group {
            let parts = Japan.calendar.dateComponents([.hour, .minute], from: now)
            let minutes = (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
            if (600..<1140).contains(minutes) {
                let occupied = entries.contains { $0.minute <= minutes && $0.end > minutes }
                let accent = Color(hex: scheme == .dark ? 0xF2B8B5 : 0xB3261E)
                // Keep the line off occupied labels; the dot stays visible in the gutter.
                ZStack(alignment: .leading) {
                    if !occupied {
                        Rectangle().fill(accent).frame(height: 2)
                            .padding(.vertical, 1)
                            .background(Color(hex: palette.surface))
                    }
                    Circle().fill(accent).frame(width: 8, height: 8)
                        .overlay { Circle().stroke(Color(hex: palette.surface), lineWidth: 1) }
                        .offset(x: -4)
                }
                .offset(y: CGFloat(minutes - 600) * hour / 60 - 4)
            }
        }
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }
}

private struct WeekEvent: View {
    let entry: Entry
    let selected: Bool
    let palette: Palette
    let open: () -> Void

    private var colors: (background: Int, text: Int) {
        switch entry.state {
        case .confirmed: (palette.blue, palette.onBlue)
        case .pending: (palette.amber, palette.onAmber)
        case .external: (palette.green, palette.onGreen)
        }
    }

    var body: some View {
        let short = entry.duration == 30
        let name = entry.state == .external || entry.guest == nil ? entry.title : entry.customer
        let secondary = entry.state == .external || entry.guest == nil ? entry.customer : entry.title
        let shape = RoundedRectangle(cornerRadius: 6, style: .continuous)
        Button(action: open) {
            VStack(alignment: .leading, spacing: short ? 1 : 3) {
                HStack(spacing: 3) {
                    Text(short ? Japan.time(entry.minute) : entry.timeRange)
                        .monospacedDigit()
                    Spacer(minLength: 0)
                    if short { Text(entry.state.rawValue).fontWeight(.semibold) }
                }
                .font(.system(size: 12))
                Text(name).font(.system(size: 14, weight: .semibold))
                if !short {
                    Text(secondary).font(.system(size: 12))
                    Spacer(minLength: 0)
                    Text(entry.state.rawValue).font(.system(size: 12, weight: .semibold))
                }
            }
            .lineLimit(1)
            .foregroundStyle(Color(hex: colors.text))
            .padding(.horizontal, 7)
            .padding(.vertical, short ? 3 : 6)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .background(shape.fill(Color(hex: colors.background)))
            .overlay {
                if selected {
                    shape.strokeBorder(Color(hex: palette.onSelection), lineWidth: 2)
                        .overlay(shape.inset(by: 2).strokeBorder(Color(hex: palette.surface), lineWidth: 1))
                } else if entry.state != .confirmed {
                    shape.strokeBorder(Color(hex: colors.text), lineWidth: 1)
                }
            }
            .padding(.vertical, 1)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel([Japan.label(entry.day, "M月d日EEEE"), entry.timeRange, entry.customer,
                             entry.title, entry.state.rawValue].joined(separator: "、"))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .help([entry.timeRange, entry.customer, entry.title, entry.state.rawValue].joined(separator: "  "))
    }
}
