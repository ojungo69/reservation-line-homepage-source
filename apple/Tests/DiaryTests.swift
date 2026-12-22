import Foundation
import Testing
@testable import DeskCore

struct DiaryTests {
    let day = Japan.calendar.date(from: DateComponents(year: 2026, month: 12, day: 31))!
    let desk = Access(role: .reception)
    let phone = Access(role: .personal, selected: .park)
    let other = Access(role: .office, selected: .park)

    @Test func japanDayAndWeek() {
        let after = Japan.add(1, to: day)
        #expect(Japan.label(after, "yyyy-MM-dd") == "2027-01-01")
        #expect(Japan.label(day, "EEEE") == "木曜日")
        #expect(Japan.label(Japan.week(day)[0], "EEE") == "月")
        #expect(Japan.week(day).count == 7)
        #expect(Japan.day(after.addingTimeInterval(-1)) == day)
    }

    @Test func privatePhoneIsReadOnlyAndAnonymous() throws {
        var diary = Diary(today: day)
        let visible = diary.items(on: day, for: phone)
        let pending = try #require(visible.first { $0.state == .pending })
        #expect(phone.branch == desk.branch)
        #expect(visible.allSatisfy { $0.branch == desk.branch && $0.guest == nil })
        #expect(diary.items(on: day, for: desk).contains { $0.guest != nil })
        #expect(throws: DiaryError.forbidden) { try diary.approve(pending.id, as: phone) }
        #expect(throws: DiaryError.forbidden) {
            try diary.move(pending.id, to: day, minute: 600, as: phone)
        }
        #expect(throws: DiaryError.forbidden) {
            try diary.create(.aoi, .facial, on: day, minute: 600, as: phone)
        }
        #expect(diary.items(on: day, for: phone) == visible)
    }

    @Test func scopeAndStateTransitions() throws {
        var diary = Diary(today: day)
        let ours = diary.items(on: day, for: desk)
        let pending = try #require(ours.first { $0.state == .pending })
        let blocked = try #require(ours.first { $0.state == .external })
        #expect(throws: DiaryError.forbidden) { try diary.approve(pending.id, as: other) }
        #expect(throws: DiaryError.forbidden) { try diary.move(pending.id, to: day, minute: 600, as: other) }
        #expect(throws: DiaryError.fixed) { try diary.move(blocked.id, to: day, minute: 600, as: desk) }
        #expect(throws: DiaryError.fixed) { try diary.approve(blocked.id, as: desk) }
        try diary.approve(pending.id, as: desk)
        #expect(throws: DiaryError.fixed) { try diary.approve(pending.id, as: desk) }
        let updated = diary.items(on: day, for: desk).first { $0.id == pending.id }
        #expect(updated?.state == .confirmed)
        for branch in Branch.allCases {
            let access = Access(role: .office, selected: branch)
            let items = diary.items(on: day, for: access)
            #expect(!items.isEmpty)
            #expect(items.allSatisfy { $0.branch == branch })
        }
        #expect(Branch.allCases.count == 4)
    }

    @Test func slotBoundariesAndAtomicMove() throws {
        var diary = Diary(today: day)
        let blank = Japan.add(14, to: day)
        #expect(diary.items(on: blank, for: desk).isEmpty)
        for minute in [-30, 570, 601, 1110, 1140, Int.max] {
            #expect(throws: DiaryError.time) {
                try diary.create(.aoi, .facial, on: blank, minute: minute, as: desk)
            }
        }
        let one = try diary.create(.aoi, .facial, on: blank, minute: 600, as: desk)
        #expect(throws: DiaryError.overlap) {
            try diary.create(.aoi, .facial, on: blank, minute: 630, as: desk)
        }
        let two = try diary.create(.aoi, .facial, on: blank, minute: 660, as: desk)
        _ = try diary.create(.aoi, .facial, on: blank, minute: 600, as: other)
        #expect(diary.openings(on: blank, service: .facial, as: desk, excluding: one).contains(600))
        #expect(!diary.openings(on: blank, service: .facial, as: desk).contains(600))
        #expect(throws: DiaryError.overlap) { try diary.move(two, to: blank, minute: 630, as: desk) }
        #expect(diary.items(on: blank, for: desk).map(\.minute) == [600, 660])
        let next = Japan.add(1, to: blank)
        try diary.move(two, to: next, minute: 1080, as: desk)
        #expect(diary.items(on: next, for: desk).first?.id == two)
        #expect(diary.items(on: blank, for: desk).count == 1)
    }

    @Test func externalOccupiesTimeAndResetClearsChanges() throws {
        var diary = Diary(today: day)
        let fixture = diary.items(on: day, for: desk)
        let blocked = try #require(fixture.first { $0.state == .external })
        #expect(throws: DiaryError.overlap) {
            try diary.create(.aoi, .facial, on: day, minute: blocked.minute, as: desk)
        }
        let slot = try #require(diary.openings(on: day, service: .facial, as: desk).first)
        _ = try diary.create(.aoi, .facial, on: day, minute: slot, as: desk)
        #expect(diary.items(on: day, for: desk).count == fixture.count + 1)
        diary = Diary(today: day)
        #expect(diary.items(on: day, for: desk).map(\.minute) == fixture.map(\.minute))
    }
}
