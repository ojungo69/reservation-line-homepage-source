import Foundation
import Observation

enum ScheduleFilter: String, CaseIterable {
    case all = "すべて", pending = "承認待ち", confirmed = "確定"

    func includes(_ entry: Entry) -> Bool {
        switch self {
        case .all: true
        case .pending: entry.state == .pending
        case .confirmed: entry.state == .confirmed
        }
    }
}

@Observable
final class Board {
    private(set) var diary: Diary
    private(set) var access: Access
    private(set) var date: Date
    private(set) var filter = ScheduleFilter.all
    private(set) var selection: UUID?

    init(role: Role, today: Date = .now) {
        diary = Diary(today: today)
        access = Access(role: role)
        date = Japan.day(today)
        selectDefault()
    }

    var appointments: [Entry] { diary.items(on: date, for: access) }
    var weeklyAppointments: [Entry] {
        Japan.week(date).flatMap { diary.items(on: $0, for: access) }
    }
    var visible: [Entry] { appointments.filter(filter.includes) }
    var detail: Entry? { visible.first { $0.id == selection } }

    private func selectDefault() {
        let entries = visible
        selection = (entries.first { $0.state == .pending } ?? entries.first)?.id
    }

    func select(_ id: UUID) {
        selection = visible.first { $0.id == id }?.id
    }

    func show(_ day: Date) {
        date = Japan.day(day)
        selectDefault()
    }

    func choose(_ value: ScheduleFilter) {
        filter = value
        selection = detail?.id
    }

    func switchTo(_ role: Role, branch: Branch = .garden) {
        access = Access(role: role, selected: branch)
        filter = .all
        selectDefault()
    }

    func reset(today: Date = .now) {
        diary = Diary(today: today)
        date = Japan.day(today)
        filter = .all
        selectDefault()
    }

    func approve(_ id: UUID) throws {
        try diary.approve(id, as: access)
        if filter == .pending { filter = .all }
        selection = id
    }

    func save(existing: Entry?, guest: Guest, service: Service, day: Date, minute: Int) throws {
        let id: UUID
        if let existing {
            id = existing.id
            try diary.move(id, to: day, minute: minute, as: access)
        } else {
            id = try diary.create(guest, service, on: day, minute: minute, as: access)
        }
        filter = .all
        date = Japan.day(day)
        selection = id
    }
}
