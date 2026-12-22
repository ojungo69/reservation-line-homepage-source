import Foundation

enum Japan {
    static let calendar: Calendar = {
        var value = Calendar(identifier: .gregorian)
        value.locale = Locale(identifier: "ja_JP")
        value.timeZone = TimeZone(identifier: "Asia/Tokyo")!
        value.firstWeekday = 2
        return value
    }()

    static func day(_ date: Date) -> Date { calendar.startOfDay(for: date) }

    static func add(_ count: Int, to date: Date) -> Date {
        calendar.date(byAdding: .day, value: count, to: day(date))!
    }

    static func week(_ date: Date) -> [Date] {
        let offset = (calendar.component(.weekday, from: date) + 5) % 7
        return (0..<7).map { add($0 - offset, to: date) }
    }

    static func label(_ date: Date, _ format: String) -> String {
        let formatter = DateFormatter()
        formatter.locale = calendar.locale
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = format
        return formatter.string(from: date)
    }

    static func time(_ minute: Int) -> String {
        String(format: "%02d:%02d", minute / 60, minute % 60)
    }
}

enum Branch: String, CaseIterable {
    case garden = "青葉店", park = "公園前店", west = "西口店", bay = "海岸通り店"
}

enum Role: String, CaseIterable {
    case personal = "個人用", reception = "店舗受付", office = "本部"
}

/// Only a preview of possible roles. No sign-in or connection to the real service.
struct Access: Equatable {
    let role: Role
    var selected: Branch = .garden
    var branch: Branch { role == .office ? selected : .garden }
    var canEdit: Bool { role != .personal }
}

enum Guest: String, CaseIterable {
    case aoi = "藤野 葵", mio = "小森 美緒", haru = "葉山 春", sora = "水野 空"
    case yui = "花井 結衣", kei = "南 圭", rin = "森岡 凛", rio = "月島 莉央"
}

enum Service: String, CaseIterable {
    case facial = "フェイシャル", hair = "部分脱毛", body = "ボディケア"
    case full = "全身脱毛", head = "ヘッドスパ"
    var duration: Int {
        switch self {
        case .hair, .head: 30
        case .facial, .body: 60
        case .full: 90
        }
    }
}

enum BookingState: String, CaseIterable {
    case pending = "承認待ち", confirmed = "確定", external = "外部予定"
}

struct Entry: Identifiable, Equatable {
    let id = UUID()
    let number: Int
    let branch: Branch
    var day: Date
    var minute: Int
    let service: Service?
    var guest: Guest?
    var state: BookingState
    var duration: Int { service?.duration ?? 60 }
    var end: Int { minute + duration }
    var timeRange: String { "\(Japan.time(minute)) – \(Japan.time(end))" }
    var title: String { service?.rawValue ?? "休憩・予約不可" }
    var reference: String { "受付 " + String(format: "%03d", number) }
    var customer: String {
        guard state != .external else { return "外部カレンダー" }
        return guest.map { $0.rawValue + " 様" } ?? reference
    }
}

enum DiaryError: String, Error {
    case forbidden = "この表示では変更できません。"
    case fixed = "この予定は操作できません。"
    case overlap = "その時間には別の予定があります。"
    case time = "営業時間内の30分単位の時刻を選んでください。"
}

struct Diary {
    private var records: [Entry] = []

    // A different mix on each day, including busy mornings and long open afternoons.
    private static let schedules: [[(Int, Service?, BookingState)]] = [
        [(600, .facial, .confirmed), (690, .hair, .confirmed), (750, nil, .external),
         (840, .full, .pending), (960, .body, .confirmed), (1080, .head, .pending)],
        [(660, .full, .pending), (780, .body, .confirmed), (870, nil, .external),
         (1020, .facial, .confirmed)],
        [(600, .hair, .confirmed), (630, .body, .confirmed), (720, nil, .external),
         (810, .head, .confirmed), (900, .facial, .pending), (990, .full, .confirmed)],
        [(630, .full, .confirmed), (750, .head, .pending), (810, nil, .external),
         (930, .body, .confirmed), (1080, .hair, .confirmed)],
        [(600, .body, .pending), (720, .facial, .confirmed), (810, .hair, .confirmed),
         (960, .full, .confirmed)],
        [(660, .facial, .confirmed), (750, nil, .external), (840, .body, .confirmed),
         (900, .hair, .pending), (990, .head, .confirmed), (1050, .facial, .confirmed)],
        [(600, .full, .confirmed), (720, .body, .pending), (870, .facial, .confirmed),
         (990, nil, .external), (1080, .head, .confirmed)]
    ]

    init(today: Date = .now) {
        for (shop, branch) in Branch.allCases.enumerated() {
            for offset in -6...7 {
                let day = Japan.add(offset, to: today)
                let sample = Self.schedules[(offset + 7 + shop) % Self.schedules.count]
                for (n, item) in sample.enumerated() {
                    let guest = Guest.allCases[(n + shop + abs(offset)) % Guest.allCases.count]
                    records.append(Entry(number: records.count + 1, branch: branch, day: day,
                                         minute: item.0, service: item.1, guest: item.1 == nil ? nil : guest,
                                         state: item.2))
                }
            }
        }
    }

    func items(on date: Date, for access: Access) -> [Entry] {
        let day = Japan.day(date)
        return records.filter { $0.branch == access.branch && $0.day == day }
            .map { item in
                var visible = item
                if !access.canEdit { visible.guest = nil }
                return visible
            }
            .sorted { $0.minute < $1.minute }
    }

    private static let slots = Array(stride(from: 600, to: 1140, by: 30))

    func openings(on date: Date, service: Service, as access: Access, excluding id: UUID? = nil) -> [Int] {
        guard access.canEdit else { return [] }
        let busy = items(on: date, for: access).filter { $0.id != id }
        return Self.slots.filter { start in
            let finish = start + service.duration
            return finish <= 1140 && !busy.contains { $0.minute < finish && $0.end > start }
        }
    }

    private func check(_ minute: Int, service: Service, on date: Date,
                       as access: Access, excluding id: UUID? = nil) throws {
        guard access.canEdit else { throw DiaryError.forbidden }
        guard Self.slots.contains(minute), minute + service.duration <= 1140 else { throw DiaryError.time }
        guard openings(on: date, service: service, as: access, excluding: id).contains(minute)
        else { throw DiaryError.overlap }
    }

    private func index(_ id: UUID, as access: Access) throws -> Int {
        guard access.canEdit, let i = records.firstIndex(where: { $0.id == id && $0.branch == access.branch })
        else { throw DiaryError.forbidden }
        guard records[i].state != .external else { throw DiaryError.fixed }
        return i
    }

    mutating func approve(_ id: UUID, as access: Access) throws {
        let i = try index(id, as: access)
        guard records[i].state == .pending else { throw DiaryError.fixed }
        records[i].state = .confirmed
    }

    mutating func create(_ guest: Guest, _ service: Service, on date: Date,
                         minute: Int, as access: Access) throws -> UUID {
        try check(minute, service: service, on: date, as: access)
        let item = Entry(number: records.count + 1, branch: access.branch, day: Japan.day(date),
                         minute: minute, service: service, guest: guest, state: .confirmed)
        records.append(item)
        return item.id
    }

    mutating func move(_ id: UUID, to date: Date, minute: Int, as access: Access) throws {
        let i = try index(id, as: access)
        guard let service = records[i].service else { throw DiaryError.fixed }
        try check(minute, service: service, on: date, as: access, excluding: id)
        records[i].day = Japan.day(date)
        records[i].minute = minute
    }
}
