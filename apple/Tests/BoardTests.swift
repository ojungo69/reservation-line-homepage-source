import Foundation
import Testing
@testable import DeskCore

@Test func selectionFollowsScopeAndFilter() throws {
    let board = Board(role: .office)
    let old = try #require(board.detail)
    board.switchTo(.office, branch: .park)
    #expect(board.detail?.branch == .park)
    #expect(board.selection != old.id)
    board.switchTo(.personal)
    let anonymous = try #require(board.detail)
    #expect(anonymous.guest == nil)
    #expect(board.access.branch == .garden)
    board.switchTo(.reception)
    board.choose(.pending)
    #expect(board.visible.allSatisfy { $0.state == .pending })
    let id = try #require(board.selection)
    try board.approve(id)
    #expect(board.detail?.state == .confirmed)
    #expect(board.selection == id)
    board.choose(.pending)
    #expect(board.selection != id)
    board.reset()
    #expect(board.detail?.state == .pending)
    #expect(board.selection != id)
    #expect(throws: DiaryError.forbidden) { try board.approve(id) }
}

@Test func changingDaysAndSaving() throws {
    let board = Board(role: .reception)
    let day = board.date
    let later = Japan.add(15, to: day)
    board.show(later)
    #expect(board.detail == nil)
    try board.save(existing: nil, guest: .aoi, service: .facial, day: later, minute: 600)
    let item = try #require(board.detail)
    let next = Japan.add(1, to: later)
    try board.save(existing: item, guest: .aoi, service: .full, day: next, minute: 690)
    #expect(board.detail?.minute == 690)
    #expect(board.detail?.service == .facial)
    #expect(board.date == next)
    board.show(later)
    #expect(board.visible.isEmpty)
    board.show(day)
    let pending = try #require(board.detail)
    #expect(pending.state == .pending)
    try board.save(existing: pending, guest: .aoi, service: .full, day: later, minute: 600)
    #expect(board.detail?.id == pending.id)
    #expect(board.detail?.state == .pending)
}

@Test func filterKeepsOnlyVisibleSelection() throws {
    let board = Board(role: .reception)
    let later = try #require(board.visible.last { $0.state == .pending })
    #expect(board.selection != later.id)
    board.select(later.id)
    board.choose(.pending)
    #expect(board.selection == later.id)
    board.choose(.confirmed)
    #expect(board.selection == nil)
    board.choose(.all)
    #expect(board.selection == nil)
}

@Test func colorPairs() {
    func luminance(_ rgb: Int) -> Double {
        let linear = [16, 8, 0].map { shift in
            let x = Double((rgb >> shift) & 255) / 255
            return x <= 0.04045 ? x / 12.92 : pow((x + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
    }
    func contrast(_ fg: Int, _ bg: Int) -> Double {
        let x = luminance(fg), y = luminance(bg)
        return (max(x, y) + 0.05) / (min(x, y) + 0.05)
    }
    for p in [Palette.light, Palette.dark] {
        for bg in [p.surface, p.canvas] {
            for fg in [p.ink, p.note, p.blue] { #expect(contrast(fg, bg) >= 4.5) }
            #expect(contrast(p.edge, bg) >= 3)
        }
        for (fg, bg) in [(p.onBlue,p.blue), (p.onSelection,p.selection), (p.onAmber,p.amber),
                         (p.onGreen,p.green), (p.ink,p.selection), (p.note,p.selection)] {
            #expect(contrast(fg, bg) >= 4.5)
        }
    }
}

@Test func weeklyFilterTracksAllDaysAndOnlyCurrentShop() throws {
    let board = Board(role: .office)
    let daily = board.appointments
    let week = board.weeklyAppointments
    #expect(week.count > daily.count)
    #expect(week.allSatisfy { Japan.week(board.date).contains($0.day) })
    #expect(week.map(\.id) == Japan.week(board.date).flatMap { board.diary.items(on: $0, for: board.access) }.map(\.id))
    let before = week.filter(ScheduleFilter.pending.includes).count
    try board.approve(try #require(daily.first { $0.state == .pending }).id)
    #expect(board.weeklyAppointments.filter(ScheduleFilter.pending.includes).count == before - 1)
    board.switchTo(.office, branch: .park)
    #expect(board.weeklyAppointments.allSatisfy { $0.branch == .park })
    board.switchTo(.personal)
    #expect(board.weeklyAppointments.allSatisfy { $0.guest == nil })
    board.show(Japan.add(21, to: board.date))
    #expect(board.weeklyAppointments.isEmpty)
}

@Test func fixturesAreValid() throws {
    let today = Japan.day(.now)
    let ledger = Diary(today: today)
    for branch in Branch.allCases {
        let access = Access(role: .office, selected: branch)
        for offset in -6...7 {
            let items = ledger.items(on: Japan.add(offset, to: today), for: access)
            #expect(items.allSatisfy { $0.minute >= 600 && $0.end <= 1140 && $0.minute % 30 == 0 })
            for (a,b) in zip(items, items.dropFirst()) { #expect(a.end <= b.minute) }
        }
    }
}
